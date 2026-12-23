import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESSES, HERMES_PLUGIN_DIR, OPENCLAW_PLUGIN_DIR, detectHarnesses, harnessByName, wireHermes, wireInto, wireOpenclaw, mcpProxyStatus, wireMcpProxy, ACP_EDITORS, acpEditorByName, wireAcpProxy, acpProxyStatus } from "./adapters.ts";
import { rmTree, slash } from "./fs.testkit.ts";

const isOurs = (c: string) => c.startsWith("og ");

test("a harness is only claimed when its directory actually exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hz-"));
  assert.deepEqual(detectHarnesses(dir).map((x) => x.name), []);
  mkdirSync(join(dir, ".codex"));
  assert.deepEqual(detectHarnesses(dir).map((x) => x.name), ["codex"]);
  mkdirSync(join(dir, ".claude"));
  assert.deepEqual(detectHarnesses(dir).map((x) => x.name).sort(), ["claude-code", "codex"]);
  rmTree(dir);
});

test("codex says out loud that writing the file is not installing it", () => {
  // VERIFIED against codex-cli 0.147.0: a hook it has not been told to trust
  // does not run. An install that silently does nothing is worse than one that
  // fails loudly, so this string is part of the contract.
  const codex = harnessByName("codex")!;
  assert.ok(codex.manualStep, "codex must carry its trust step");
  assert.match(codex.manualStep!, /\/hooks/);
  assert.match(codex.manualStep!, /trust/i);
});

test("claude-code has no manual step — it works the moment it is written", () => {
  assert.equal(harnessByName("claude-code")!.manualStep, undefined);
});

test("an unknown harness name resolves to nothing rather than a default", () => {
  assert.equal(harnessByName("emacs"), undefined);
});

test("every harness points at its own documented config file", () => {
  const paths = HARNESSES.map((x) => slash(x.configPath("/home/u")));
  assert.deepEqual(new Set(paths).size, paths.length, "two harnesses share a config path");
  assert.ok(paths.includes("/home/u/.claude/settings.json"));
  assert.ok(paths.includes("/home/u/.codex/hooks.json"));
});

// ── Hermes ───────────────────────────────────────────────────────────────────

test("Hermes is detected by its home directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hermes-"));
  const hermes = harnessByName("hermes")!;
  assert.ok(hermes);
  assert.equal(hermes.configPath(dir), join(dir, HERMES_PLUGIN_DIR, "__init__.py"));
  assert.equal(hermes.homeDir, "~/.hermes");
  assert.deepEqual(hermes.capabilities, { record: true, gate: true });
  assert.equal(hermes.detect(dir), false);
  mkdirSync(join(dir, ".hermes"));
  assert.equal(hermes.detect(dir), true);
  assert.match(hermes.manualStep ?? "", /plugins\.enabled/);
  assert.match(hermes.manualStep ?? "", /~\/\.hermes\/config\.yaml/);
  rmTree(dir);
});

test("wireHermes emits the measured manifest and all three hook registrations", () => {
  const out = wireHermes("/x/opengate");
  assert.match(out.manifest, /^name: opengate$/m);
  for (const hook of ["pre_tool_call", "post_tool_call", "on_session_end"]) {
    assert.match(out.manifest, new RegExp(`^\\s*- ${hook}$`, "m"));
    assert.match(out.module, new RegExp(`register_hook\\(${JSON.stringify(hook)}`));
  }
  assert.match(out.module, /def register\(ctx\):/);
  assert.match(out.module, /\[_resolve_bin\(\), "gate", "--harness", "hermes"\]/);
  // The recorder must speak for hermes too: a bare `hook` files every Hermes call under claude-code.
  assert.match(out.module, /\[_resolve_bin\(\), "hook", "--harness", "hermes"\]/);
  assert.doesNotMatch(out.module, /\[_resolve_bin\(\), "hook"\]/);
  // Hermes's call id is forwarded so the gate receipt and the post event link like Claude Code's tool_use_id.
  assert.match(out.module, /tool_call_id/);
  assert.match(out.module, /"tool_use_id"/);
  assert.match(out.module, /timeout=130/);
  assert.match(out.module, /timeout=5/);
  assert.match(out.module, /session_id or task_id or "hermes"/);
  assert.match(out.module, /result\[:_RESPONSE_LIMIT\]/);
  assert.match(out.module, /_TOOLS = \{"terminal": "Bash", "write_file": "Write", "patch": "Edit"\}/);
  assert.doesNotMatch(out.module, /f["']/i, "the generated module must remain Python 3.9 compatible without f-strings");
});

test("wireHermes embeds a quoted and spaced binary path as a JSON-safe Python literal", () => {
  const bin = '/opt/open gate/bin/ope"ngate';
  const out = wireHermes(bin);
  const literal = JSON.stringify(bin);
  assert.match(out.module, new RegExp(`_BIN = ${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.doesNotMatch(out.module, /_BIN = '.*ope"ngate'/);
});

// ── the shared wiring ─────────────────────────────────────────────────────────

test("our entries come out identical whatever config they are wired into", () => {
  // The property behind "one wiring serves both harnesses": what we add does
  // not depend on what was already there. Same call against an empty config
  // and against one full of somebody else's hooks yields the same OUR entries.
  // (The earlier version of this test called wireInto twice with identical
  // arguments and compared the results — a tautology.)
  const ours = (s: Record<string, unknown>) =>
    Object.entries(s.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>)
      .flatMap(([ev, es]) => es.flatMap((e) => e.hooks.map((h) => h.command).filter(isOurs).map((c) => `${ev} ${c}`)))
      .sort();
  const empty = wireInto({}, "og", ["PostToolUse", "Stop"], [{ event: "Stop", command: "og closeout" }], isOurs).settings;
  const crowded = wireInto(
    { hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "theirs.sh" }] }], Stop: [{ hooks: [{ type: "command", command: "other.sh" }] }] } },
    "og", ["PostToolUse", "Stop"], [{ event: "Stop", command: "og closeout" }], isOurs,
  ).settings;
  assert.deepEqual(ours(crowded), ours(empty));
  assert.ok(ours(empty).length >= 3, "the property is only meaningful if we actually wired something");
});

test("wiring repairs its own entries instead of stacking them", () => {
  const once = wireInto({}, "og", ["PostToolUse", "Stop"], [{ event: "Stop", command: "og closeout" }], isOurs);
  const twice = wireInto(JSON.parse(JSON.stringify(once.settings)), "og", ["PostToolUse", "Stop"],
    [{ event: "Stop", command: "og closeout" }], isOurs);
  assert.equal(twice.wired, once.wired);
  const stop = (twice.settings.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).Stop;
  assert.equal(stop.flatMap((e) => e.hooks.map((h) => h.command)).filter((c) => c === "og closeout").length, 1);
});

test("somebody else's hooks are never dropped", () => {
  const existing = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "their-gate.sh" }] }] } };
  const out = wireInto(existing, "og", [], [{ event: "PreToolUse", command: "og gate", matcher: "*" }], isOurs).settings;
  const cmds = (out.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).PreToolUse
    .flatMap((e) => e.hooks.map((h) => h.command));
  assert.deepEqual(cmds, ["their-gate.sh", "og gate"]);
});

test("settings outside the hooks block are untouched", () => {
  const out = wireInto({ model: "opus", env: { X: "1" } }, "og", ["Stop"], [], isOurs).settings;
  assert.equal(out.model, "opus");
  assert.deepEqual(out.env, { X: "1" });
});


// ── Cursor ───────────────────────────────────────────────────────────────────

test("cursor is a known harness, and it can gate", async () => {
  const { harnessByName } = await import("./adapters.ts");
  const h = harnessByName("cursor")!;
  assert.ok(h, "cursor is not registered");
  assert.ok(slash(h.configPath("/home/x")).endsWith("/.cursor/hooks.json"), h.configPath("/home/x"));
  assert.equal(h.homeDir, "~/.cursor");
  assert.equal(h.capabilities.gate, true);
  assert.equal(h.capabilities.record, true);
});

test("wireCursor writes Cursor's own hooks.json shape, fail-closed, and does not touch foreign hooks", async () => {
  // Cursor is the one harness with a failClosed flag (cursor.com/docs/hooks:
  // crashes, timeouts and invalid JSON all block when it is on). Not setting
  // it would leave the gate fail-open on the only harness that offers better.
  const { wireCursor } = await import("./adapters.ts");
  const existing = { version: 1, hooks: { preToolUse: [{ command: "./theirs.sh", type: "command" }] } };
  const a = wireCursor(existing, "/usr/bin/node /x/cli.js");
  assert.equal(a.wired, 2, "preToolUse gate + beforeShellExecution gate; recording waits for a post-event Cursor documents");
  const cfg = a.config as { version: number; hooks: Record<string, Array<{ command: string; failClosed?: boolean; type?: string }>> };
  assert.equal(cfg.version, 1);
  const pre = cfg.hooks["preToolUse"]!;
  assert.equal(pre.length, 2, "the foreign hook survives");
  const ours = pre.find((e) => /gate --harness cursor/.test(e.command))!;
  assert.ok(ours, "our gate is not wired on preToolUse");
  assert.equal(ours.failClosed, true);
  assert.equal(ours.type, "command");
  assert.ok(cfg.hooks["beforeShellExecution"]!.some((e) => e.failClosed === true && /gate --harness cursor/.test(e.command)));
});

test("wireCursor is idempotent", async () => {
  const { wireCursor } = await import("./adapters.ts");
  const once = wireCursor({}, "/usr/bin/node /x/cli.js");
  const twice = wireCursor(once.config, "/usr/bin/node /x/cli.js");
  assert.equal(twice.wired, 0);
  const cfg = twice.config as { hooks: Record<string, unknown[]> };
  assert.equal(cfg.hooks["preToolUse"]!.length, 1);
});

// ── Gemini CLI ───────────────────────────────────────────────────────────────

test("Gemini and Copilot are the fifth and sixth harnesses", () => {
  assert.equal(HARNESSES.length, 8);
  assert.deepEqual(HARNESSES.map((x) => x.name).sort(), ["antigravity", "claude-code", "codex", "copilot", "cursor", "gemini", "hermes", "openclaw"]);
  const gemini = harnessByName("gemini")!;
  assert.equal(slash(gemini.configPath("/home/u")), "/home/u/.gemini/settings.json");
  assert.equal(gemini.homeDir, "~/.gemini");
  assert.deepEqual(gemini.capabilities, { record: true, gate: true });
  assert.deepEqual(gemini.wiredTails, ["hook", "gate"]);
  assert.equal(gemini.detect("/home/u"), false);
});

test("wireGemini wires BeforeTool to the gate and AfterTool to the bare recorder, and does not touch foreign hooks", async () => {
  const { wireGemini } = await import("./adapters.ts");
  const existing = { hooks: { BeforeTool: [{ hooks: [{ type: "command", command: "theirs.sh" }] }] } };
  const a = wireGemini(existing, "/usr/bin/node /x/cli.js");
  assert.equal(a.wired, 2);
  const before = a.config.hooks!["BeforeTool"]!;
  assert.equal(before.length, 2, "the foreign hook survives");
  const ours = before.find((e) => e.hooks.some((h) => /gate --harness gemini/.test(h.command)))!;
  assert.ok(ours);
  assert.equal(ours.matcher, "*");
  assert.equal(ours.hooks[0]!.timeout, 120_000);
  const after = a.config.hooks!["AfterTool"]!;
  assert.ok(after.some((e) => e.hooks.some((h) => h.command === "/usr/bin/node /x/cli.js hook")));
});

test("wireGemini is idempotent", async () => {
  const { wireGemini } = await import("./adapters.ts");
  const once = wireGemini({}, "/usr/bin/node /x/cli.js");
  const twice = wireGemini(once.config, "/usr/bin/node /x/cli.js");
  assert.equal(twice.wired, 0);
  assert.equal(twice.config.hooks!["BeforeTool"]!.length, 1);
  assert.equal(twice.config.hooks!["AfterTool"]!.length, 1);
});

// ── GitHub Copilot CLI ───────────────────────────────────────────────────────

test("Copilot is a known harness, respects COPILOT_HOME, and can gate", () => {
  const copilot = harnessByName("copilot")!;
  assert.ok(copilot);
  assert.equal(slash(copilot.configPath("/home/u")), "/home/u/.copilot/hooks/opengate.json");
  assert.equal(copilot.homeDir, "~/.copilot");
  assert.deepEqual(copilot.capabilities, { record: true, gate: true });
  assert.deepEqual(copilot.wiredTails, ["hook", "gate"]);

  process.env.COPILOT_HOME = "/elsewhere/.copilot";
  try {
    assert.equal(slash(copilot.configPath("/home/u")), "/elsewhere/.copilot/hooks/opengate.json");
  } finally {
    delete process.env.COPILOT_HOME;
  }
});

test("wireCopilot wires preToolUse to the gate and postToolUse to its own recorder, and does not touch foreign hooks", async () => {
  const { wireCopilot } = await import("./adapters.ts");
  const existing = { hooks: { preToolUse: [{ hooks: [{ type: "command", command: "theirs.sh" }] }] } };
  const a = wireCopilot(existing, "/usr/bin/node /x/cli.js");
  assert.equal(a.wired, 2);
  const pre = a.config.hooks!["preToolUse"]!;
  assert.equal(pre.length, 2, "the foreign hook survives");
  const ours = pre.find((e) => e.hooks.some((h) => /gate --harness copilot/.test(h.command)))!;
  assert.ok(ours);
  assert.equal(ours.hooks[0]!.timeoutSec, 120);
  const post = a.config.hooks!["postToolUse"]!;
  assert.ok(post.some((e) => e.hooks.some((h) => h.command === "/usr/bin/node /x/cli.js hook --harness copilot")));
});

test("wireCopilot is idempotent", async () => {
  const { wireCopilot } = await import("./adapters.ts");
  const once = wireCopilot({}, "/usr/bin/node /x/cli.js");
  const twice = wireCopilot(once.config, "/usr/bin/node /x/cli.js");
  assert.equal(twice.wired, 0);
  assert.equal(twice.config.hooks!["preToolUse"]!.length, 1);
  assert.equal(twice.config.hooks!["postToolUse"]!.length, 1);
});

// ── OpenClaw ─────────────────────────────────────────────────────────────────

test("OpenClaw is detected by its home directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-openclaw-"));
  const openclaw = harnessByName("openclaw")!;
  assert.ok(openclaw);
  assert.equal(openclaw.configPath(dir), join(dir, OPENCLAW_PLUGIN_DIR, "index.mjs"));
  assert.equal(openclaw.homeDir, "~/.openclaw");
  assert.deepEqual(openclaw.capabilities, { record: true, gate: true });
  assert.equal(openclaw.detect(dir), false);
  mkdirSync(join(dir, ".openclaw"));
  assert.equal(openclaw.detect(dir), true);
  assert.match(openclaw.manualStep ?? "", /plugins\.load\.paths/);
  assert.match(openclaw.manualStep ?? "", /undetermined/);
  rmTree(dir);
});

test("wireOpenclaw emits a single-file ESM plugin registering both hooks via api.on, using only node:child_process", () => {
  const out = wireOpenclaw("/x/opengate");
  assert.match(out.module, /^import \{ spawnSync \} from "node:child_process";$/m);
  assert.doesNotMatch(out.module, /require\(|from "(?!node:child_process)/);
  assert.match(out.module, /export default function opengatePlugin\(api\)/);
  assert.match(out.module, /api\.on\("before_tool_call", beforeToolCall\)/);
  assert.match(out.module, /api\.on\("after_tool_call", afterToolCall\)/);
  assert.match(out.module, /\["gate", "--harness", "openclaw"\]/);
  assert.match(out.module, /\["hook", "--harness", "openclaw"\]/);
  assert.match(out.module, /GATE_TIMEOUT_MS = 130_000/);
  assert.match(out.module, /HOOK_TIMEOUT_MS = 5_000/);
  assert.match(out.module, /block: true, blockReason:/);
  assert.deepEqual(JSON.parse(out.packageJson), { name: "opengate-openclaw", type: "module" });
});

test("wireOpenclaw embeds a quoted and spaced binary path as a JSON-safe string literal", () => {
  const bin = '/opt/open gate/bin/ope"ngate';
  const out = wireOpenclaw(bin);
  const literal = JSON.stringify(bin);
  assert.match(out.module, new RegExp(`BIN = ${literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")};`));
});

// ── Google Antigravity ───────────────────────────────────────────────────────

test("Antigravity is the eighth harness, detected by its home directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-antigravity-"));
  const antigravity = harnessByName("antigravity")!;
  assert.ok(antigravity);
  assert.equal(antigravity.configPath(dir), join(dir, ".antigravity", "settings.json"));
  assert.equal(antigravity.homeDir, "~/.antigravity");
  assert.deepEqual(antigravity.capabilities, { record: true, gate: true });
  assert.deepEqual(antigravity.wiredTails, ["hook", "gate", "closeout"]);
  assert.equal(antigravity.detect(dir), false);
  mkdirSync(join(dir, ".antigravity"));
  assert.equal(antigravity.detect(dir), true);
  rmTree(dir);
});

test("wireAntigravity wires PreToolUse to the gate, PostToolUse to the recorder, and Stop to closeout — and does not touch foreign hooks", async () => {
  const { wireAntigravity } = await import("./adapters.ts");
  const existing = { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "theirs.sh" }] }] } };
  const a = wireAntigravity(existing, "/usr/bin/node /x/cli.js");
  assert.equal(a.wired, 3);
  const pre = a.config.hooks!["PreToolUse"]!;
  assert.equal(pre.length, 2, "the foreign hook survives");
  const ours = pre.find((e) => e.hooks.some((h) => /gate --harness antigravity/.test(h.command)))!;
  assert.ok(ours);
  assert.equal(ours.matcher, "*");
  assert.equal(ours.hooks[0]!.timeout, 120);
  const post = a.config.hooks!["PostToolUse"]!;
  assert.ok(post.some((e) => e.hooks.some((h) => h.command === "/usr/bin/node /x/cli.js hook --harness antigravity")));
  const stop = a.config.hooks!["Stop"]!;
  assert.ok(stop.some((e) => e.hooks.some((h) => h.command === "/usr/bin/node /x/cli.js closeout")));
});

test("wireAntigravity is idempotent", async () => {
  const { wireAntigravity } = await import("./adapters.ts");
  const once = wireAntigravity({}, "/usr/bin/node /x/cli.js");
  const twice = wireAntigravity(once.config, "/usr/bin/node /x/cli.js");
  assert.equal(twice.wired, 0);
  assert.equal(twice.config.hooks!["PreToolUse"]!.length, 1);
  assert.equal(twice.config.hooks!["PostToolUse"]!.length, 1);
  assert.equal(twice.config.hooks!["Stop"]!.length, 1);
});

// ── MCP proxy (P4) ───────────────────────────────────────────────────────────

test("claude-code, cursor and copilot each have their own mcpConfigPath; codex has none", () => {
  const named = (n: string) => harnessByName(n)!;
  assert.equal(slash(named("claude-code").mcpConfigPath!("/home/u")), "/home/u/.claude.json");
  assert.equal(slash(named("cursor").mcpConfigPath!("/home/u")), "/home/u/.cursor/mcp.json");
  assert.ok(named("copilot").mcpConfigPath!("/home/u").endsWith("mcp-config.json"));
  assert.equal(named("codex").mcpConfigPath, undefined);
});

test("wireMcpProxy rewrites the named server and backs up the original", () => {
  const existing = { mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } };
  const { config, result } = wireMcpProxy(existing, "context7", { command: "/usr/bin/node", args: ["/x/cli.js"] });
  assert.ok(result.ok);
  assert.deepEqual(result.ok && result.upstreamArgv, ["npx", "-y", "@upstash/context7-mcp"]);
  assert.equal(result.ok && result.alreadyProxied, false);
  assert.deepEqual(config.opengate_backup!.context7, { command: "npx", args: ["-y", "@upstash/context7-mcp"] });
  // The harness spawns `command` without a shell: the program alone, its script in args (30.09: a
  // "node script" string in `command` failed with ENOENT in a real Claude Code session).
  assert.equal(config.mcpServers!.context7!.command, "/usr/bin/node");
  assert.deepEqual(config.mcpServers!.context7!.args, ["/x/cli.js", "mcp-proxy", "--upstream", "npx -y @upstash/context7-mcp", "--name", "context7"]);
  assert.equal(mcpProxyStatus(config, "context7"), "proxied");
});

test("wireMcpProxy is idempotent: a second run leaves an already-proxied entry alone", () => {
  const existing = { mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } };
  const once = wireMcpProxy(existing, "context7", { command: "/usr/bin/node", args: ["/x/cli.js"] });
  const twice = wireMcpProxy(once.config, "context7", { command: "/usr/bin/node", args: ["/x/cli.js"] });
  assert.ok(twice.result.ok);
  assert.equal(twice.result.ok && twice.result.alreadyProxied, true);
  assert.deepEqual(twice.config, once.config);
});

test("wireMcpProxy refuses a name that is not registered, and does not invent a backup", () => {
  const { config, result } = wireMcpProxy({}, "context7", { command: "/usr/bin/node", args: ["/x/cli.js"] });
  assert.equal(result.ok, false);
  assert.equal(config.opengate_backup, undefined);
});

test("mcpProxyStatus tells direct, proxied and not-registered apart", () => {
  assert.equal(mcpProxyStatus({ mcpServers: { x: { command: "npx" } } }, "x"), "direct");
  assert.equal(mcpProxyStatus({ mcpServers: { x: { command: "npx" } } }, "y"), "not registered");
  assert.equal(mcpProxyStatus(null, "x"), "not registered");
});

// ── ACP editors (P4) ─────────────────────────────────────────────────────────

test("zed is a real, rewritable ACP editor; jetbrains is manualStep-only", () => {
  const zed = acpEditorByName("zed")!;
  assert.equal(slash(zed.configPath("/home/u")), "/home/u/.config/zed/settings.json");
  assert.equal(zed.manualStep, undefined);
  const jetbrains = acpEditorByName("jetbrains")!;
  assert.ok(jetbrains.manualStep && /undetermined/.test(jetbrains.manualStep));
  assert.equal(acpEditorByName("nope"), undefined);
});

test("ACP_EDITORS never appears in the main harness list", () => {
  assert.ok(!HARNESSES.some((h) => h.name === "zed" || h.name === "jetbrains"));
  assert.ok(ACP_EDITORS.some((e) => e.name === "zed"));
});

test("wireAcpProxy rewrites the named agent_servers entry and backs up the original", () => {
  const existing = { agent_servers: { myagent: { command: "/real/agent", args: ["--flag"] } } };
  const { config, result } = wireAcpProxy(existing, "myagent", "/usr/bin/node /x/cli.js");
  assert.ok(result.ok);
  assert.deepEqual(result.ok && result.agentArgv, ["/real/agent", "--flag"]);
  assert.equal(result.ok && result.alreadyProxied, false);
  assert.deepEqual(config.opengate_backup!.myagent, { command: "/real/agent", args: ["--flag"] });
  assert.equal(config.agent_servers!.myagent!.command, "/usr/bin/node /x/cli.js");
  assert.deepEqual(config.agent_servers!.myagent!.args, ["acp-proxy", "--agent", "/real/agent --flag", "--name", "myagent"]);
  assert.equal(acpProxyStatus(config, "myagent"), "proxied");
});

test("wireAcpProxy is idempotent: a second run leaves an already-proxied entry alone", () => {
  const existing = { agent_servers: { myagent: { command: "/real/agent", args: ["--flag"] } } };
  const once = wireAcpProxy(existing, "myagent", "/usr/bin/node /x/cli.js");
  const twice = wireAcpProxy(once.config, "myagent", "/usr/bin/node /x/cli.js");
  assert.ok(twice.result.ok);
  assert.equal(twice.result.ok && twice.result.alreadyProxied, true);
  assert.deepEqual(twice.config, once.config);
});

test("wireAcpProxy refuses a name that is not registered, and does not invent a backup", () => {
  const { config, result } = wireAcpProxy({}, "myagent", "/usr/bin/node /x/cli.js");
  assert.equal(result.ok, false);
  assert.equal(config.opengate_backup, undefined);
});

test("acpProxyStatus tells direct, proxied and not-registered apart", () => {
  assert.equal(acpProxyStatus({ agent_servers: { x: { command: "/real/agent" } } }, "x"), "direct");
  assert.equal(acpProxyStatus({ agent_servers: { x: { command: "/real/agent" } } }, "y"), "not registered");
  assert.equal(acpProxyStatus(null, "x"), "not registered");
});

test("wireMcpProxy treats a plain string as one program, never as a shell line to split", () => {
  const existing = { mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } };
  const { config } = wireMcpProxy(existing, "context7", "opengate");
  assert.equal(config.mcpServers!.context7!.command, "opengate");
  assert.equal(config.mcpServers!.context7!.args![0], "mcp-proxy");
});
