import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { Ledger } from "./ledger.ts";
import { withBuiltins } from "./policy.ts";
import { runGate } from "./gate.ts";
import { RULES_END, RULES_START, addWorkingRules, removeWorkingRules, withWorkingRules, withoutWorkingRules, workingRulesBlock } from "./working-rules.ts";

const cli = join(import.meta.dirname, "cli.ts");
function sandbox(): { dir: string; home: string; run: (args: string[], cwd?: string, env?: Record<string, string>) => { status: number | null; stdout: string; stderr: string } } {
  const dir = mkdtempSync(join(tmpdir(), "og-starter-init-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const run = (args: string[], cwd = dir, env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], {
      cwd, encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, OPENGATE_HOME: join(dir, "og"), LANG: "C", LC_ALL: "C", OPENGATE_TG_TOKEN: "", OPENGATE_TG_CHAT: "", ...env },
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { dir, home, run };
}
const policyOf = (dir: string) => JSON.parse(readFileSync(join(dir, "og", "policy.json"), "utf8")) as Record<string, unknown>;

test("a FRESH `opengate init` defaults to the starter profile", () => {
  const { dir, run } = sandbox();
  try {
    const r = run(["init", "--harness", "hermes", "--bin", join(dir, "opengate")]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /profile: starter/);
    assert.equal(policyOf(dir).profile, "starter");
    assert.equal(existsSync(join(dir, "CLAUDE.md")), false, "an implicit default never edits the project's files");
  } finally { rmTree(dir); }
});

test("an existing install (policy file) is never changed silently: byte-identical, one hint line", () => {
  const { dir, run } = sandbox();
  try {
    mkdirSync(join(dir, "og"));
    const mine = JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", reason: "mine", argMatches: { command: "zzz" } }] }, null, 2) + "\n";
    writeFileSync(join(dir, "og", "policy.json"), mine);
    const r = run(["init", "--harness", "hermes", "--bin", join(dir, "opengate")]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, "og", "policy.json"), "utf8"), mine);
    assert.match(r.stdout, /opengate init --profile starter` or `opengate profile set starter/);
    assert.doesNotMatch(r.stdout, /profile: starter \(/);
  } finally { rmTree(dir); }
});

test("an existing ledger without a policy file is not fresh either", () => {
  const { dir, run } = sandbox();
  try {
    mkdirSync(join(dir, "og"));
    const l = new Ledger(join(dir, "og", "ledger.db")); l.close();
    const r = run(["init", "--harness", "hermes", "--bin", join(dir, "opengate")]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(join(dir, "og", "policy.json")), false);
    assert.match(r.stdout, /profile set starter/);
  } finally { rmTree(dir); }
});

test("`init --profile starter` opts an existing install in and writes the working rules (EN and TR)", () => {
  const { dir, run } = sandbox();
  try {
    mkdirSync(join(dir, "og"));
    writeFileSync(join(dir, "og", "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [] }));
    const proj = join(dir, "proj"); mkdirSync(proj);
    writeFileSync(join(proj, "CLAUDE.md"), "# My project\nDo not touch X.\n");
    writeFileSync(join(proj, "AGENTS.md"), "agents text");
    const r = run(["init", "--harness", "hermes", "--bin", join(dir, "opengate"), "--profile", "starter", "--lang", "tr"], proj);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(policyOf(dir).profile, "starter");
    for (const f of ["CLAUDE.md", "AGENTS.md"]) assert.match(readFileSync(join(proj, f), "utf8"), /Çalışma kuralları/);
    assert.ok(readFileSync(join(proj, "CLAUDE.md"), "utf8").startsWith("# My project\n\n<!-- opengate:working-rules:start -->"), "block sits right after the title");
    assert.ok(readFileSync(join(proj, "AGENTS.md"), "utf8").startsWith("<!-- opengate:working-rules:start -->"));
    assert.ok(readFileSync(join(proj, "CLAUDE.md"), "utf8").endsWith("\nDo not touch X.\n"));
    const before = readFileSync(join(proj, "CLAUDE.md"), "utf8");
    run(["init", "--harness", "hermes", "--bin", join(dir, "opengate"), "--profile", "starter", "--lang", "tr"], proj);
    assert.equal(readFileSync(join(proj, "CLAUDE.md"), "utf8"), before, "second init: file untouched");
    const rm = run(["rules", "remove"], proj);
    assert.equal(rm.status, 0, rm.stderr);
    assert.equal(readFileSync(join(proj, "CLAUDE.md"), "utf8"), "# My project\nDo not touch X.\n");
    assert.equal(readFileSync(join(proj, "AGENTS.md"), "utf8"), "agents text");
  } finally { rmTree(dir); }
});

test("`profile set starter|standard` and `profile show`", () => {
  const { dir, run } = sandbox();
  try {
    assert.match(run(["profile"]).stdout, /profile: standard/);
    assert.match(run(["profile", "set", "starter"]).stdout, /profile: starter/);
    assert.equal(policyOf(dir).profile, "starter");
    assert.match(run(["profile", "show"]).stdout, /profile: starter/);
    assert.match(run(["profile", "set", "standard"]).stdout, /profile: standard/);
    assert.equal(policyOf(dir).profile, undefined);
    assert.equal(run(["profile", "set", "nonsense"]).status, 2);
  } finally { rmTree(dir); }
});

test("an agent cannot set the profile itself: `profile set` is the gate's own governance (ask)", async () => {
  const p = withBuiltins({ version: 1, default: "allow", rules: [] });
  for (const command of ["opengate profile set starter", "node dist/cli.js profile set starter"]) {
    const o = JSON.parse((await runGate(JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command }, permission_mode: "default" }), { policy: p })).stdout).hookSpecificOutput as { permissionDecision: string };
    assert.equal(o.permissionDecision, "ask", command);
  }
});

test("working rules: marked block, at most 25 lines, EN and TR", () => {
  for (const lang of ["en", "tr"] as const) {
    const b = workingRulesBlock(lang);
    assert.ok(b.startsWith(RULES_START) && b.trimEnd().endsWith(RULES_END));
    assert.ok(b.trimEnd().split("\n").length <= 25, `${lang}: ${b.split("\n").length} lines`);
  }
  assert.match(workingRulesBlock("tr"), /opengate decide/);
});

test("working rules: add is idempotent, remove restores every byte, the user's text is never overwritten", () => {
  for (const original of ["", "a", "a\n", "# Title\n\nbody\n", "# Title\n\nbody\n\n", "no trailing newline\nline2", "x\r\ny\r\n"]) {
    for (const lang of ["en", "tr"] as const) {
      const once = withWorkingRules(original, lang);
      assert.equal(withWorkingRules(once, lang), once, `idempotent ${JSON.stringify(original)}`);
      assert.ok(once.includes(RULES_START) && once.indexOf(RULES_START) <= original.length, "block is on top");
      assert.equal(withoutWorkingRules(once), original, `round trip ${JSON.stringify(original)}`);
    }
  }
  // switching language replaces the block in place, text after it stays
  const mixed = withWorkingRules("top\n", "en") + "\nuser text after\n";
  const tr = withWorkingRules(mixed, "tr");
  assert.match(tr, /Çalışma kuralları/);
  assert.ok(tr.startsWith(RULES_START) && tr.endsWith("\ntop\n\nuser text after\n"));
  assert.equal((tr.match(new RegExp(RULES_START, "g")) ?? []).length, 1);
});

test("working rules on disk: CLAUDE.md created when missing, AGENTS.md only if present; remove deletes nothing else", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-rules-"));
  try {
    assert.deepEqual(addWorkingRules(dir, "en").map((r) => r.action), ["created"]);
    assert.equal(existsSync(join(dir, "AGENTS.md")), false);
    assert.deepEqual(addWorkingRules(dir, "en").map((r) => r.action), ["unchanged"]);
    assert.deepEqual(removeWorkingRules(dir).map((r) => r.action), ["removed"]);
    assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), "");
    assert.deepEqual(removeWorkingRules(dir).map((r) => r.action), ["absent"]);
  } finally { rmTree(dir); }
});

test("the bundled skill carries the same rules", () => {
  const skill = readFileSync(join(import.meta.dirname, "..", "skills", "opengate", "SKILL.md"), "utf8");
  assert.match(skill, /Working rules/);
  assert.match(skill, /one goal per task/i);
});
