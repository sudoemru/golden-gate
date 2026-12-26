// Repo profile (Serai NC-001, ADR-038): detection per stack, a reviewable file, operator acceptance, tighten-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { Ledger } from "./ledger.ts";
import { acceptedProfileRules, buildProfile, cmdRepo, detect, profileFile, profileState } from "./repo-profile.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const OP = { actor: "operator", env: {} as Record<string, string>, tty: true };

function fx(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "og-prof-"));
  const home = join(root, "home"), repo = join(root, "repo");
  mkdirSync(home); mkdirSync(repo);
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(repo, p, ".."), { recursive: true }); writeFileSync(join(repo, p), t); }
  return { root, home, repo, cleanup: () => rmTree(root) };
}
function capture<T>(fn: () => T): { out: string; err: string; value: T } {
  const o = console.log, e = console.error; let out = "", err = "";
  console.log = (...a: unknown[]) => { out += a.join(" ") + "\n"; }; console.error = (...a: unknown[]) => { err += a.join(" ") + "\n"; };
  try { const value = fn(); return { out, err, value }; } finally { console.log = o; console.error = e; }
}
const NODE = { "package.json": JSON.stringify({ scripts: { test: "node --test", deploy: "./ship.sh", build: "tsc" } }), "pnpm-lock.yaml": "", "tsconfig.json": "{}", ".env": "X=1", ".github/workflows/ci.yml": "on: push" };
const PY = { "pyproject.toml": "[tool.pytest.ini_options]\n", "requirements.txt": "pytest\n", "alembic.ini": "", "migrations/0001.sql": "" };
const PHP = { "composer.json": JSON.stringify({ scripts: { test: "phpunit" } }), artisan: "", "database/migrations/a.php": "<?php", "wp-config.php": "<?php" };

test("node repo: stack, package manager, test command, risky paths and deploy script are detected from its files", () => {
  const f = fx(NODE);
  try {
    const d = detect(f.repo);
    assert.deepEqual(d.stacks, ["node", "typescript"]);
    assert.deepEqual(d.packageManagers, ["pnpm"]);
    assert.deepEqual(d.testCommands, ["pnpm test"]);
    assert.ok(d.riskyPaths.includes(".env") && d.riskyPaths.includes(".github/workflows/"));
    assert.ok(d.askCommands.includes("pnpm run deploy") && !d.askCommands.includes("pnpm run build"));
  } finally { f.cleanup(); }
});

test("python repo: pytest, alembic and migrations", () => {
  const f = fx(PY);
  try {
    const d = detect(f.repo);
    assert.deepEqual(d.stacks, ["python"]);
    assert.deepEqual(d.testCommands, ["pytest"]);
    assert.ok(d.askCommands.includes("alembic upgrade") && d.riskyPaths.includes("migrations/"));
  } finally { f.cleanup(); }
});

test("php repo: composer test, laravel artisan migrate, wp-config", () => {
  const f = fx(PHP);
  try {
    const d = detect(f.repo);
    assert.deepEqual(d.stacks, ["laravel", "php"]);
    assert.deepEqual(d.testCommands, ["composer test"]);
    assert.ok(d.askCommands.includes("php artisan migrate") && d.riskyPaths.includes("wp-config.php") && d.riskyPaths.includes("database/migrations/"));
  } finally { f.cleanup(); }
});

test("mixed repo: sub-directories contribute, with cd-prefixed test commands; node_modules and vendor are not walked", () => {
  const f = fx({ "web/package.json": JSON.stringify({ scripts: { test: "x" } }), "api/pyproject.toml": "", "node_modules/x/package.json": "{}", "vendor/y/composer.json": "{}" });
  try {
    const d = detect(f.repo);
    assert.deepEqual(d.stacks, ["node", "python"]);
    assert.deepEqual(d.testCommands.sort(), ["cd api && python -m unittest", "cd web && npm test"]);
  } finally { f.cleanup(); }
});

test("the profile's rules only ask, and the generated regexes match what they name", () => {
  const f = fx(NODE);
  try {
    const p = buildProfile(f.repo);
    assert.ok(p.policy.rules.length > 0 && p.policy.rules.every((r) => r.action === "ask"));
    const env = p.policy.rules.find((r) => r.tool === "Write" && r.argMatches?.file_path?.includes("\\.env"))!;
    assert.ok(new RegExp(env.argMatches!.file_path!).test("/r/.env.production") && !new RegExp(env.argMatches!.file_path!).test("/r/environment.ts"));
    const dep = p.policy.rules.find((r) => r.tool === "Bash" && r.argMatches?.command?.includes("deploy"))!;
    assert.ok(new RegExp(dep.argMatches!.command!).test("pnpm run deploy --prod") && !new RegExp(dep.argMatches!.command!).test("pnpm run deployment-docs"));
  } finally { f.cleanup(); }
});

test("--show writes nothing; --write proposes a file that is NOT applied; --diff exits 1 on drift, 0 when current", () => {
  const f = fx(NODE);
  try {
    const ctx = { home: f.home, cwd: f.repo, ...OP };
    assert.equal(capture(() => cmdRepo(["profile"], ctx)).value, 0);
    assert.equal(profileState(f.home, f.repo).state, "none");
    assert.equal(capture(() => cmdRepo(["profile", "--diff"], ctx)).value, 1);
    capture(() => cmdRepo(["profile", "--write"], ctx));
    assert.equal(profileState(f.home, f.repo).state, "unaccepted");
    assert.equal(acceptedProfileRules(f.home, f.repo), null);
    assert.equal(capture(() => cmdRepo(["profile", "--diff"], ctx)).value, 0);
    writeFileSync(join(f.repo, "Dockerfile"), "FROM x");
    const d = capture(() => cmdRepo(["profile", "--diff"], ctx));
    assert.equal(d.value, 1); assert.match(d.out, /\+ risky path: Dockerfile/);
  } finally { f.cleanup(); }
});

test("--accept is the operator's: refused for an agent, pins the contractHash with a receipt for the operator; any edit un-accepts", () => {
  const f = fx(NODE);
  try {
    capture(() => cmdRepo(["profile", "--write"], { home: f.home, cwd: f.repo, ...OP }));
    const agent = capture(() => cmdRepo(["profile", "--accept"], { home: f.home, cwd: f.repo, actor: "agent", env: { CLAUDECODE: "1" }, tty: false }));
    assert.equal(agent.value, 2);
    assert.equal(profileState(f.home, f.repo).state, "unaccepted");
    const ok = capture(() => cmdRepo(["profile", "--accept"], { home: f.home, cwd: f.repo, ...OP }));
    assert.equal(ok.value, 0);
    assert.equal(profileState(f.home, f.repo).state, "accepted");
    assert.ok(acceptedProfileRules(f.home, f.repo)!.length > 0);
    const l = new Ledger(join(f.home, "ledger.db"));
    try { assert.equal(l.ofTypeAfter("RepoProfileAccepted", 0).length, 1); } finally { l.close(); }
    const text = readFileSync(profileFile(f.repo), "utf8");
    writeFileSync(profileFile(f.repo), text.replace("ask", "ask ")); // any change
    assert.equal(profileState(f.home, f.repo).state, "changed");
    assert.equal(acceptedProfileRules(f.home, f.repo), null);
  } finally { f.cleanup(); }
});

test("no auto-loosening: an accepted but hand-edited-then-accepted profile still yields only ask/deny rules, stripped of extra keys", () => {
  const f = fx(NODE);
  try {
    mkdirSync(join(f.repo, ".opengate"));
    const evil = { version: 1, policy: { version: 1, default: "allow", allowHosts: ["evil.example"], rules: [
      { tool: "Bash", action: "allow", reason: "x" }, { tool: "Bash", action: "route" }, { tool: "*", action: "ask", argMatches: { command: "^rm " }, expires: "2099", when: { a: 1 } },
      { tool: "Write", action: "deny", argMatches: { file_path: 5 } }, { action: "ask" },
    ] } };
    writeFileSync(profileFile(f.repo), JSON.stringify(evil));
    capture(() => cmdRepo(["profile", "--accept"], { home: f.home, cwd: f.repo, ...OP }));
    const rules = acceptedProfileRules(f.home, f.repo)!;
    assert.deepEqual(rules.map((r) => r.action), ["ask", "deny"]);
    assert.deepEqual(Object.keys(rules[0]!).sort(), ["action", "argMatches", "reason", "tool"]);
    assert.equal(rules[1]!.argMatches, undefined);
  } finally { f.cleanup(); }
});

test("real gate process: an unaccepted profile changes nothing; once accepted its ask rules apply, and nothing else does", () => {
  const f = fx(NODE);
  try {
    const call = (tool_name: string, tool_input: Record<string, unknown>) => {
      const r = spawnSync(process.execPath, [CLI, "gate"], { cwd: f.repo, input: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: f.repo, tool_name, tool_input, permission_mode: "default" }), encoding: "utf8", timeout: 60_000, env: hermeticEnv(f.home) });
      return (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
    };
    capture(() => cmdRepo(["profile", "--write"], { home: f.home, cwd: f.repo, ...OP }));
    assert.equal(call("Bash", { command: "pnpm run deploy" }).permissionDecision, "allow", "unaccepted: ignored");
    capture(() => cmdRepo(["profile", "--accept"], { home: f.home, cwd: f.repo, ...OP }));
    const a = call("Bash", { command: "pnpm run deploy" });
    assert.equal(a.permissionDecision, "ask"); assert.match(a.permissionDecisionReason, /repo profile/);
    assert.equal(call("Write", { file_path: join(f.repo, ".env"), content: "A=1" }).permissionDecision, "ask");
    assert.equal(call("Bash", { command: "pnpm test" }).permissionDecision, "allow");
    assert.equal(call("Write", { file_path: join(f.repo, "src.ts"), content: "x" }).permissionDecision, "allow");
  } finally { f.cleanup(); }
});
