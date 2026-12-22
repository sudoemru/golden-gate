import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESSES, ACP_EDITORS } from "./adapters.ts";
import { Ledger } from "./ledger.ts";
import { applyUninstall, insideHome, renderUninstallPlan, uninstallPlan, unwireHooks, unwireMcpServers, unwireProxies, withoutCodexGuidance, type UninstallOptions } from "./uninstall.ts";
import { rmTree } from "./fs.testkit.ts";

const TAILS = ["hook", "session-hint", "closeout", "gate", "mcp", "permission"] as const;
const BIN = "/usr/local/lib/node_modules/@sudoemru/open-gate/dist/cli.js";
const OURS = (tail: string) => `node ${BIN} ${tail}`;
const mine = (c: string): boolean => /open-gate/.test(c);

/**
 * A whole fake account in a temp dir — never the real one. Every path below is built from `home`; the options carry it
 * explicitly, so nothing here can resolve to the account the suite runs as.
 */
function account() {
  const home = mkdtempSync(join(tmpdir(), "og-uninst-"));
  const dataDir = join(home, ".opengate");
  mkdirSync(dataDir, { recursive: true });
  const put = (rel: string, content: unknown): string => {
    const p = join(home, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
    return p;
  };
  const opts: UninstallOptions = { home, dataDir, tails: TAILS, harnesses: HARNESSES.filter((h) => h.name !== "copilot"), acpEditors: ACP_EDITORS };
  return { home, dataDir, put, opts, cleanup: () => rmTree(home) };
}

const claudeSettings = () => ({
  model: "opus",
  hooks: {
    PreToolUse: [
      { matcher: "Bash", hooks: [{ type: "command", command: OURS("gate") }, { type: "command", command: "/home/me/bin/my-own-check.sh" }] },
      { hooks: [{ type: "command", command: "node", args: [BIN, "gate"] }] },
    ],
    PostToolUse: [{ hooks: [{ type: "command", command: OURS("hook") }] }],
    Stop: [{ hooks: [{ type: "command", command: "/home/me/bin/notify.sh" }] }],
  },
});

test("unwireHooks: removes only our handlers, both shapes; other people's hooks, matchers and settings stay byte for byte", () => {
  const before = claudeSettings();
  const { config, removed } = unwireHooks(before, mine);
  assert.equal(removed, 3);
  assert.deepEqual(config, {
    model: "opus",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/home/me/bin/my-own-check.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: "/home/me/bin/notify.sh" }] }],
    },
  });
  assert.deepEqual(before, claudeSettings(), "the input is not mutated");
  // Cursor: the entries ARE the handlers
  const cursor = unwireHooks({ version: 1, hooks: { beforeShellExecution: [{ command: OURS("gate"), failClosed: true }, { command: "./mine.sh" }], stop: [{ command: OURS("closeout") }] } }, mine);
  assert.equal(cursor.removed, 2);
  assert.deepEqual(cursor.config, { version: 1, hooks: { beforeShellExecution: [{ command: "./mine.sh" }] } });
  // nothing of ours: the same object back, zero removed; an emptied hooks object is dropped
  const other = { hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } };
  assert.equal(unwireHooks(other, mine).config, other);
  assert.deepEqual(unwireHooks({ a: 1, hooks: { Stop: [{ hooks: [{ type: "command", command: OURS("closeout") }] }] } }, mine).config, { a: 1 });
  for (const junk of [null, 3, "x", [], { hooks: 5 }, { hooks: { Stop: "no" } }]) assert.equal(unwireHooks(junk, mine).removed, 0);
});

test("unwireMcpServers / unwireProxies: ours by name AND command; a backup whose live entry is no longer ours is left alone", () => {
  const cfg = { mcpServers: { opengate: { command: "node", args: [BIN, "mcp"] }, "opengate-models": { command: "node", args: [BIN, "mcp-models"] }, github: { command: "gh-mcp" } } };
  const r = unwireMcpServers(cfg);
  assert.deepEqual(r.removed, ["opengate", "opengate-models"]);
  assert.deepEqual(r.config, { mcpServers: { github: { command: "gh-mcp" } } });
  // a server that merely took our NAME but runs something else is not ours to remove
  assert.deepEqual(unwireMcpServers({ mcpServers: { opengate: { command: "/opt/other/thing" } } }).removed, []);

  const proxied = {
    mcpServers: { fs: { command: "node", args: [BIN, "mcp-proxy", "--name", "fs", "--upstream", "npx fs-server"] }, db: { command: "db-direct" } },
    opengate_backup: { fs: { command: "npx", args: ["fs-server"] }, db: { command: "old-db" } },
  };
  const p = unwireProxies(proxied, "mcpServers");
  assert.deepEqual(p.restored, ["fs"]);
  assert.deepEqual(p.config, { mcpServers: { fs: { command: "npx", args: ["fs-server"] }, db: { command: "db-direct" } }, opengate_backup: { db: { command: "old-db" } } });
  assert.deepEqual(unwireProxies({ mcpServers: {} }, "mcpServers").restored, []);
});

test("withoutCodexGuidance: removes the one marked block, keeps the operator's text on both sides", () => {
  const block = "<!-- opengate:start — managed by `opengate init --harness codex`; edit the skill, not this block -->\nrecall first\n<!-- opengate:end -->";
  assert.equal(withoutCodexGuidance(`# mine\n\n${block}\n\n## after\n`), "# mine\n\n## after\n");
  assert.equal(withoutCodexGuidance(`${block}\n`), "");
  assert.equal(withoutCodexGuidance(`# mine\n\n${block}\n`), "# mine\n");
  assert.equal(withoutCodexGuidance("# mine only\n"), null);
});

test("uninstall --dry-run (the plan): lists hooks, MCP, plugin, skill, guidance and proxy registrations — and writes nothing", () => {
  const a = account();
  try {
    const settings = a.put(".claude/settings.json", claudeSettings());
    a.put(".claude.json", { mcpServers: { opengate: { command: "node", args: [BIN, "mcp"] } }, numStartups: 7 });
    a.put(".claude/skills/opengate/SKILL.md", "---\nname: opengate\n---\nrecall first\n");
    a.put(".codex/hooks.json", { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: `${OURS("gate")} --harness codex` }] }] } });
    a.put(".codex/AGENTS.md", "# mine\n\n<!-- opengate:start — managed by `opengate init --harness codex`; edit the skill, not this block -->\nx\n<!-- opengate:end -->\n");
    a.put(".hermes/plugins/opengate/__init__.py", `_BIN = "${BIN}"\n`);
    a.put(".hermes/plugins/opengate/plugin.yaml", "name: opengate\n");
    a.put(".hermes/config.yaml", "plugins:\n  enabled:\n    - opengate\n");
    a.put(".cursor/hooks.json", { version: 1, hooks: { beforeShellExecution: [{ command: OURS("gate"), failClosed: true }] } });
    a.put(".cursor/mcp.json", { mcpServers: { fs: { command: "node", args: [BIN, "mcp-proxy", "--name", "fs"] } }, opengate_backup: { fs: { command: "npx", args: ["fs-server"] } } });
    a.put(".config/zed/settings.json", { agent_servers: { claude: { command: "node", args: [BIN, "acp-proxy", "--name", "claude"] } }, opengate_backup: { claude: { command: "claude-acp" } } });
    const snapshot = (): string => JSON.stringify(readdirSync(a.home, { recursive: true }).map(String).sort().map((f) => { const s = statSync(join(a.home, f)); return [f, s.isFile() ? readFileSync(join(a.home, f), "utf8") : "dir"]; }));
    const before = snapshot();

    const plan = uninstallPlan(a.opts);
    const got = plan.steps.map((s) => `${s.target} ${s.kind} ${s.count}`).sort();
    assert.deepEqual(got, [
      "claude-code hooks 3", "claude-code mcp-server 1", "claude-code skill 1",
      "codex guidance 1", "codex hooks 1",
      "cursor hooks 1", "cursor mcp-proxy 1",
      "hermes plugin 2",
      "zed acp-proxy 1",
    ]);
    assert.equal(plan.steps.find((s) => s.kind === "hooks" && s.target === "claude-code")!.path, settings);
    assert.match(plan.steps.find((s) => s.kind === "plugin")!.manual ?? "", /plugins\.enabled/);
    assert.match(plan.steps.find((s) => s.kind === "mcp-server")!.manual ?? "", /claude mcp remove --scope user opengate/);
    assert.ok(plan.steps.every((s) => !s.skip));
    const text = renderUninstallPlan(plan);
    assert.match(text, /Dry run — nothing was changed/);
    assert.match(text, /would undo 9 registration\(s\)/);
    assert.match(text, /Left in place, on purpose/);
    assert.match(text, /the ledger, policy, vault, backups and every receipt/);
    assert.ok(!text.includes(a.home), "the home is folded to ~ in the printed plan");
    assert.equal(snapshot(), before, "the plan is a pure read: no file created, changed or removed");
    assert.equal(existsSync(join(a.dataDir, "ledger.db")), false, "not even a ledger");
  } finally { a.cleanup(); }
});

test("uninstall --dry-run on an account with nothing registered says so and still names what stays", () => {
  const a = account();
  try {
    a.put(".claude/settings.json", { hooks: { Stop: [{ hooks: [{ type: "command", command: "/home/me/notify.sh" }] }] } });
    const plan = uninstallPlan(a.opts);
    assert.deepEqual(plan.steps, []);
    assert.match(renderUninstallPlan(plan), /Nothing registered under ~/);
  } finally { a.cleanup(); }
});

test("applyUninstall: removes exactly our entries, backs every changed file up first (0600), leaves the data and other people's entries", () => {
  const a = account();
  try {
    const settings = a.put(".claude/settings.json", claudeSettings());
    const claudeJson = a.put(".claude.json", { mcpServers: { opengate: { command: "node", args: [BIN, "mcp"] } }, numStartups: 7 });
    const skill = a.put(".claude/skills/opengate/SKILL.md", "skill body\n");
    const agents = a.put(".codex/AGENTS.md", "# mine\n\n<!-- opengate:start — managed by `opengate init --harness codex`; edit the skill, not this block -->\nx\n<!-- opengate:end -->\n");
    const hermesMod = a.put(".hermes/plugins/opengate/__init__.py", `_BIN = "${BIN}"\n`);
    a.put(".hermes/plugins/opengate/plugin.yaml", "name: opengate\n");
    a.put(".hermes/config.yaml", "plugins:\n  enabled:\n    - opengate\n");
    const cursorMcp = a.put(".cursor/mcp.json", { mcpServers: { opengate: { command: "node", args: [BIN, "mcp"] }, fs: { command: "node", args: [BIN, "mcp-proxy", "--name", "fs"] } }, opengate_backup: { fs: { command: "npx", args: ["fs-server"] } } });
    const ledger = new Ledger(join(a.dataDir, "ledger.db"));
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { a: 1 } });
    ledger.close();
    writeFileSync(join(a.dataDir, "policy.json"), JSON.stringify({ version: 1, default: "ask", rules: [] }));

    const removedByCli: string[] = [];
    const r = applyUninstall(a.opts, { claudeMcpRemove: (n) => { removedByCli.push(n); return true; }, now: new Date("2026-12-17T12:00:00Z") });
    const status = Object.fromEntries(r.results.map((x) => [`${x.step.target} ${x.step.kind}`, x.status]));
    assert.deepEqual(status, {
      "claude-code hooks": "done", "claude-code mcp-server": "done", "claude-code skill": "done",
      "codex guidance": "done", "hermes plugin": "manual", "cursor mcp-proxy": "done", "cursor mcp-server": "done",
    });
    // ours gone, theirs intact
    const after = JSON.parse(readFileSync(settings, "utf8")) as { model: string; hooks: Record<string, unknown[]> };
    assert.equal(after.model, "opus");
    assert.deepEqual(Object.keys(after.hooks).sort(), ["PreToolUse", "Stop"]);
    assert.doesNotMatch(readFileSync(settings, "utf8"), /open-gate/);
    assert.match(readFileSync(settings, "utf8"), /my-own-check\.sh/);
    // Claude Code's live state file is never edited here: only its own CLI is asked
    assert.deepEqual(removedByCli, ["opengate"]);
    assert.equal((JSON.parse(readFileSync(claudeJson, "utf8")) as { numStartups: number }).numStartups, 7);
    assert.match(readFileSync(claudeJson, "utf8"), /opengate/, "untouched by us");
    assert.equal(existsSync(skill), false);
    assert.equal(readFileSync(agents, "utf8"), "# mine\n");
    assert.equal(existsSync(hermesMod), false);
    assert.match(r.results.find((x) => x.step.kind === "plugin")!.detail, /plugins\.enabled/);
    assert.deepEqual(JSON.parse(readFileSync(cursorMcp, "utf8")), { mcpServers: { fs: { command: "npx", args: ["fs-server"] } } });
    // backups: one directory under the data dir, private, holding the originals
    assert.equal(r.backupDir, join(a.dataDir, "uninstall-20261217-120000"));
    assert.equal(statSync(r.backupDir!).mode & 0o777, 0o700);
    const kept = readdirSync(r.backupDir!);
    assert.ok(kept.includes(".claude__settings.json") && kept.includes(".codex__AGENTS.md") && kept.includes(".hermes__plugins__opengate____init__.py"), kept.join(" "));
    for (const f of kept) assert.equal(statSync(join(r.backupDir!, f)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(r.backupDir!, ".claude__settings.json"), "utf8")), claudeSettings());
    // the data stays
    assert.ok(existsSync(join(a.dataDir, "ledger.db")) && existsSync(join(a.dataDir, "policy.json")));
    // and a second run finds nothing left but what is the operator's own call
    assert.deepEqual(uninstallPlan(a.opts).steps.map((s) => `${s.target} ${s.kind}`), ["claude-code mcp-server"], "only the entry the fake claude CLI did not really remove");
  } finally { a.cleanup(); }
});

test("applyUninstall: without the claude CLI the MCP entry is a manual line, a config that is not JSON is skipped, one failure does not stop the rest", () => {
  const a = account();
  try {
    a.put(".claude.json", { mcpServers: { opengate: { command: "node", args: [BIN, "mcp"] } } });
    const broken = a.put(".claude/settings.json", `{ "hooks": { // my comment\n "PreToolUse": [{ "hooks": [{ "command": "${OURS("gate")}" }] }] } }`);
    const codex = a.put(".codex/hooks.json", { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: OURS("gate") }] }] } });
    const plan = uninstallPlan(a.opts);
    assert.match(plan.steps.find((s) => s.path === broken)!.skip ?? "", /not valid JSON/);
    const r = applyUninstall(a.opts);
    const byKind = (t: string, k: string) => r.results.find((x) => x.step.target === t && x.step.kind === k)!;
    assert.equal(byKind("claude-code", "hooks").status, "skipped");
    assert.equal(readFileSync(broken, "utf8").includes("// my comment"), true, "an unparseable file is never rewritten");
    assert.equal(byKind("claude-code", "mcp-server").status, "manual");
    assert.match(byKind("claude-code", "mcp-server").detail, /claude mcp remove --scope user opengate/);
    assert.equal(byKind("codex", "hooks").status, "done");
    assert.deepEqual(JSON.parse(readFileSync(codex, "utf8")), {});
    const failing = applyUninstall({ ...a.opts }, { claudeMcpRemove: () => false });
    assert.equal(failing.results.find((x) => x.step.kind === "mcp-server")!.status, "failed");
  } finally { a.cleanup(); }
});

test("applyUninstall never follows a path out of the given home: a config symlinked elsewhere is listed, skipped and left intact", () => {
  const a = account();
  const elsewhere = mkdtempSync(join(tmpdir(), "og-uninst-out-"));
  try {
    const realFile = join(elsewhere, "settings.json");
    writeFileSync(realFile, JSON.stringify(claudeSettings()));
    mkdirSync(join(a.home, ".claude"), { recursive: true });
    symlinkSync(realFile, join(a.home, ".claude", "settings.json"));
    assert.equal(insideHome(join(a.home, ".claude", "settings.json"), a.home), false);
    assert.equal(insideHome(join(a.home, ".codex", "not-there-yet.json"), a.home), true);
    assert.equal(insideHome(`${a.home}-sibling/x`, a.home), false, "a sibling prefix is not inside");
    const plan = uninstallPlan(a.opts);
    assert.match(plan.steps[0]!.skip ?? "", /resolves outside/);
    const r = applyUninstall(a.opts);
    assert.equal(r.results[0]!.status, "skipped");
    assert.deepEqual(JSON.parse(readFileSync(realFile, "utf8")), claudeSettings());
    assert.equal(r.backupDir, null, "nothing changed, so no backup directory was made");
  } finally { a.cleanup(); rmTree(elsewhere); }
});

// ── the CLI: a spawned process with HOME and OPENGATE_HOME in a temp dir ─────────────────────────────────────────────

const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
function cli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, OPENGATE_HOME: join(home, ".opengate"), OPENGATE_NO_UPDATE_CHECK: "1", ...extraEnv };
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { env, cwd: home, encoding: "utf8", input: "", timeout: 60_000 });
}

test("CLI: `opengate uninstall` and `--dry-run` list and change nothing; `--apply` without a terminal is refused and changes nothing", () => {
  const a = account();
  try {
    assert.notEqual(a.home, userInfo().homedir, "the test account is a temp dir, never the real home");
    const settings = a.put(".claude/settings.json", claudeSettings());
    const before = readFileSync(settings, "utf8");
    for (const args of [["uninstall"], ["uninstall", "--dry-run"], ["uninstall", "--apply", "--dry-run"]]) {
      const r = cli(a.home, args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /Dry run — nothing was changed/);
      assert.match(r.stdout, /claude-code hooks\s+remove 3 hook entries from ~\/\.claude\/settings\.json/);
      assert.equal(readFileSync(settings, "utf8"), before);
    }
    const json = JSON.parse(cli(a.home, ["uninstall", "--dry-run", "--json"]).stdout) as { steps: Array<{ kind: string; count: number }> };
    assert.deepEqual(json.steps.map((s) => [s.kind, s.count]), [["hooks", 3]]);
    // --apply: no terminal on stdin → not the operator → refused, exit 2, nothing written
    const refused = cli(a.home, ["uninstall", "--apply"]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /operator's call — refused/);
    assert.equal(readFileSync(settings, "utf8"), before);
    // and an agent session is refused by name
    const agent = cli(a.home, ["uninstall", "--apply"], { CLAUDECODE: "1" });
    assert.equal(agent.status, 2);
    assert.match(agent.stderr, /refused for agent:/);
    assert.equal(readFileSync(settings, "utf8"), before);
    assert.equal(existsSync(join(a.home, ".opengate", "ledger.db")), false, "a dry run and a refusal leave no receipt and no ledger");
  } finally { a.cleanup(); }
});
