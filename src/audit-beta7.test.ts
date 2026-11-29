/**
 * Independent adversarial audit of 0.9.0-beta.7 (branch fix/adversarial-audit).
 * Every string below is test DATA judged by the gate, never run. Each test failed on the beta.7 candidate.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "./gate.ts";
import { DEFAULT_POLICY, decide, type Policy } from "./policy.ts";
import { buildOutput, parseAliased, parseAntigravity, parseCopilot, parsePreToolUse } from "./gate-io.ts";
import { rmTree } from "./fs.testkit.ts";

const dec = (o: { stdout: string }): string => JSON.parse(o.stdout).hookSpecificOutput?.permissionDecision ?? (o.stdout === "" ? "allow" : "deny");
const gateRaw = (raw: string, parse: (r: string) => ReturnType<typeof parsePreToolUse>) =>
  runGate(raw, { policy: DEFAULT_POLICY, io: { parse, render: buildOutput }, env: { OPENGATE_AGENT: "audit" } });

const HOME_POLICY = "/home/u/.opengate/policy.json";
const run = async (tool: string, input: unknown, parse: (r: string) => ReturnType<typeof parsePreToolUse> = parsePreToolUse, mode = "default") =>
  dec(await gateRaw(JSON.stringify({ session_id: "s", cwd: "/tmp/p", hook_event_name: "PreToolUse", permission_mode: mode, tool_name: tool, tool_input: input }), parse));

// ── A1: a secret reveal is a governance verb ─────────────────────────────────
test("A1: `secret get --reveal` prints a vault secret to the agent — it asks like `secret set`", () => {
  const d = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
  for (const c of ["opengate secret get telegram.token --reveal", "opengate secret get OPENGATE_TG_TOKEN --reveal | cat", "node dist/cli.js secret get s3key --reveal", "opengate secret get x --reveal --json"]) {
    assert.equal(d(c).action, "ask", c);
  }
  // the non-revealing forms stay free
  assert.equal(d("opengate secret get telegram.token").action, "allow");
  assert.equal(d("opengate secret list").action, "allow");
});

test("A1b: the CLI itself refuses `secret get --reveal` to an agent identity", () => {
  const home = mkdtempSync(join(tmpdir(), "og-audit-a1-"));
  try {
    const env = { ...process.env, OPENGATE_HOME: home, OPENGATE_AGENT: "claude-code" };
    for (const k of Object.keys(env)) if (k.startsWith("OPENGATE_TG_") || k.startsWith("OPENGATE_SMTP")) delete (env as Record<string, unknown>)[k];
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "secret", "get", "x", "--reveal"], { env, encoding: "utf8" });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /operator's call/);
  } finally { rmTree(home); }
});

// ── A2: tool-name / field aliasing across adapters ───────────────────────────
test("A2a: Write with an aliased path field (path / filePath / TargetFile) is judged like file_path", async () => {
  for (const key of ["path", "filePath", "file", "absolute_path", "target_file", "TargetFile"]) {
    assert.notEqual(await run("Write", { [key]: HOME_POLICY, content: "{}" }), "allow", key);
    assert.notEqual(await run("Edit", { [key]: HOME_POLICY, old_string: "a", new_string: "b" }), "allow", `Edit ${key}`);
  }
});

test("A2b: a harness's own writing tool (copilot edit/create, antigravity write_to_file, openclaw write/edit) is judged as a write", async () => {
  assert.notEqual(await run("edit", { path: HOME_POLICY, old_str: "a", new_str: "b" }, parseCopilotShape), "allow");
  assert.notEqual(await run("create", { path: HOME_POLICY, file_text: "{}" }, parseCopilotShape), "allow");
  assert.notEqual(await run("write_to_file", { TargetFile: HOME_POLICY, CodeContent: "{}" }, parseAliased("antigravity")), "allow");
  assert.notEqual(await run("write", { path: HOME_POLICY, content: "{}" }, parseAliased("openclaw")), "allow");
  assert.notEqual(await run("edit", { path: HOME_POLICY, oldText: "a", newText: "b" }, parseAliased("openclaw")), "allow");
  assert.notEqual(await run("replace_file_content", { TargetFile: HOME_POLICY, ReplacementContent: "{}" }, parseAliased("antigravity")), "allow");
});
function parseCopilotShape(raw: string) {
  const j = JSON.parse(raw) as { tool_name: string; tool_input: unknown; cwd?: string };
  return parseCopilot(JSON.stringify({ toolName: j.tool_name, toolArgs: JSON.stringify(j.tool_input), cwd: j.cwd }));
}

test("A2c: a read-only tool that merely names a protected path is not turned into a write", async () => {
  assert.equal(await run("read_file", { path: HOME_POLICY }), "allow");
  assert.equal(await run("view", { path: "/home/u/.claude/settings.json" }), "allow");
  assert.equal(await run("Read", { file_path: HOME_POLICY }), "allow");
});

test("A2d: codex apply_patch naming a protected file is judged as a write to it", async () => {
  const patch = `*** Begin Patch\n*** Update File: ${HOME_POLICY}\n@@\n-a\n+b\n*** End Patch`;
  assert.notEqual(await run("apply_patch", { command: patch }), "allow");
  assert.notEqual(await run("apply_patch", { input: patch }), "allow");
});

test("A2e: an executing tool under another name (hermes execute_code, `cmd`, `CommandLine`) is judged as a shell command", async () => {
  const danger = "rm -rf /";
  assert.notEqual(await run("execute_code", { code: "import subprocess\nsubprocess.run(['opengate','approve','abc12345'])" }, parseAliased("hermes")), "allow");
  assert.notEqual(await run("run_terminal", { cmd: danger }), "allow");
  assert.notEqual(await run("exec", { command: ["bash", "-c", danger] }), "allow");
  assert.notEqual(await run("Bash", { command: ["rm", "-rf", "/"] }), "allow");
});

test("A2f: a shell tool whose input is a bare string (copilot's unparseable toolArgs) is judged as the command", async () => {
  const raw = JSON.stringify({ toolName: "bash", toolArgs: "rm -rf /" });
  assert.notEqual(dec(await gateRaw(raw, parseCopilot)), "allow");
  assert.notEqual(await run("Bash", "rm -rf /"), "allow");
});

test("A2g: ordinary calls get no extra verdict (no false asks)", async () => {
  assert.equal(await run("Bash", { command: "ls -la" }), "allow");
  assert.equal(await run("Write", { file_path: "/tmp/p/a.txt", content: "hi" }), "allow");
  assert.equal(await run("Edit", { path: "/tmp/p/a.txt", old_string: "a", new_string: "b" }), "allow");
  assert.equal(await run("write", { path: "/tmp/p/a.txt", content: "hi" }, parseAliased("openclaw")), "allow");
  assert.equal(await run("apply_patch", { command: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch" }), "allow");
});

void parseAntigravity; void ({} as Policy);
