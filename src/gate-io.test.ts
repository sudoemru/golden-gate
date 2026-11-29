import { test } from "node:test";
import assert from "node:assert/strict";
import { buildHermesOutput, buildOutput, parsePreToolUse } from "./gate-io.ts";
import { runGate } from "./gate.ts";

const RAW = JSON.stringify({
  session_id: "s-1", hook_event_name: "PreToolUse", cwd: "/home/u/proj",
  permission_mode: "default", tool_name: "Bash",
  tool_input: { command: "rm -rf build/" }, tool_use_id: "toolu_01ABC",
});

test("parses the documented PreToolUse fields", () => {
  const i = parsePreToolUse(RAW)!;
  assert.equal(i.sessionId, "s-1");
  assert.equal(i.cwd, "/home/u/proj");
  assert.equal(i.toolName, "Bash");
  assert.equal(i.toolUseId, "toolu_01ABC");
  assert.equal(i.permissionMode, "default");
  assert.deepEqual(i.toolInput, { command: "rm -rf build/" });
});

test("returns null on garbage rather than throwing", () => {
  assert.equal(parsePreToolUse("not json"), null);
  assert.equal(parsePreToolUse("[]"), null);
  assert.equal(parsePreToolUse(""), null);
});

test("input with no tool name is null — there is nothing to decide about", () => {
  assert.equal(parsePreToolUse(JSON.stringify({ session_id: "s" })), null);
});

test("missing optional fields degrade, they do not crash", () => {
  const i = parsePreToolUse(JSON.stringify({ tool_name: "Read" }))!;
  assert.equal(i.sessionId, "unknown");
  assert.equal(i.cwd, null);
  assert.equal(i.toolUseId, null);
  assert.equal(i.permissionMode, null);
});

test("allow emits the current schema and exit 0", () => {
  const out = buildOutput("allow", "policy default");
  assert.equal(out.exitCode, 0);
  const j = JSON.parse(out.stdout);
  assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(j.hookSpecificOutput.permissionDecision, "allow");
  assert.equal(j.hookSpecificOutput.permissionDecisionReason, "policy default");
  // The deprecated top-level shape must not be emitted.
  assert.equal(j.decision, undefined);
  assert.equal(j.reason, undefined);
});

test("deny exits 2 as the guaranteed block, alongside the JSON", () => {
  // JSON alone is not enough: exit 2 is the only thing that always blocks.
  const out = buildOutput("deny", "Recursive delete refused");
  assert.equal(out.exitCode, 2);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("ask exits 0 and lets the harness prompt", () => {
  const out = buildOutput("ask", "needs a human");
  assert.equal(out.exitCode, 0);
  assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "ask");
});


// ── Cursor ───────────────────────────────────────────────────────────────────

test("parseCursor maps preToolUse and beforeShellExecution onto the gate's input", async () => {
  // preToolUse is nearly Claude Code's shape; beforeShellExecution sends only
  // {command, cwd} and no tool name, so it is a Bash call by definition.
  // Cursor can show a dialog, so its mode is one in which ask reaches a human.
  const { parseCursor } = await import("./gate-io.ts");
  const pre = parseCursor(JSON.stringify({
    hook_event_name: "preToolUse", tool_name: "Write", tool_input: { file_path: "/p/a" },
    tool_use_id: "u1", cwd: "/p", conversation_id: "c1",
  }))!;
  assert.equal(pre.toolName, "Write");
  assert.equal(pre.sessionId, "c1");
  assert.equal(pre.cwd, "/p");
  assert.equal(pre.toolUseId, "u1");
  assert.equal(pre.permissionMode, "default");

  const sh = parseCursor(JSON.stringify({ hook_event_name: "beforeShellExecution", command: "rm -rf build", cwd: "/p", conversation_id: "c1" }))!;
  assert.equal(sh.toolName, "Bash");
  assert.deepEqual(sh.toolInput, { command: "rm -rf build" });

  assert.equal(parseCursor("not json"), null);
  assert.equal(parseCursor("{}"), null);
});

test("buildCursorOutput speaks Cursor's permission JSON and exits 2 on deny", async () => {
  const { buildCursorOutput } = await import("./gate-io.ts");
  const d = buildCursorOutput("deny", "Recursive force delete");
  assert.equal(d.exitCode, 2, "exit 2 blocks even if Cursor ignores the body");
  const j = JSON.parse(d.stdout) as { permission: string; user_message?: string; agent_message?: string };
  assert.equal(j.permission, "deny");
  assert.match(j.user_message ?? "", /Recursive force delete/);
  assert.match(j.agent_message ?? "", /Recursive force delete/);
  assert.equal(buildCursorOutput("allow", "").exitCode, 0);
  assert.equal(JSON.parse(buildCursorOutput("allow", "").stdout).permission, "allow");
  assert.equal(JSON.parse(buildCursorOutput("ask", "x").stdout).permission, "ask");
});

test("buildCursorOutput adds updated_input for an applied route, and only then", async () => {
  const { buildCursorOutput } = await import("./gate-io.ts");
  const routed = buildCursorOutput("allow", "rm -rf routed to trash", { field: "command", to: "trash x" });
  const j = JSON.parse(routed.stdout) as { permission: string; updated_input?: Record<string, unknown> };
  assert.equal(j.permission, "allow");
  assert.deepEqual(j.updated_input, { command: "trash x" });

  // No route: no field, same as a plain allow.
  assert.equal(JSON.parse(buildCursorOutput("allow", "x").stdout).updated_input, undefined);
  // A route is meaningless on anything but allow — gate.ts never passes one
  // alongside deny/ask, but the renderer does not trust that blindly either.
  const denied = buildCursorOutput("deny", "no", { field: "command", to: "trash x" });
  assert.equal(JSON.parse(denied.stdout).updated_input, undefined);
});

// ── Hermes ───────────────────────────────────────────────────────────────────

test("Hermes allow is silent and deny is one stdout line with exit 2", () => {
  assert.deepEqual(buildHermesOutput("allow", "policy default"), { stdout: "", exitCode: 0 });
  const denied = buildHermesOutput("deny", "opengate: recursive delete refused");
  assert.deepEqual(denied, { stdout: "opengate: recursive delete refused", exitCode: 2 });
  assert.equal(denied.stdout.split("\n").length, 1);
});

test("Hermes cannot display ask, so rendering one fails closed", () => {
  assert.deepEqual(buildHermesOutput("ask", "needs a human"), { stdout: "opengate: needs a human", exitCode: 2 });
});

test("malformed Hermes gate input exits 2", async () => {
  const out = await runGate("not json", {
    policy: { version: 1, default: "allow", rules: [] },
    io: { parse: parsePreToolUse, render: buildHermesOutput },
  });
  assert.equal(out.exitCode, 2);
  assert.match(out.stdout, /^opengate: could not read the tool call/);
});

// ── Gemini CLI ───────────────────────────────────────────────────────────────

test("Gemini's BeforeTool stdin parses through parsePreToolUse unchanged", () => {
  // Measured: the field names match Claude Code's exactly, so there is no
  // separate Gemini parser — only the render side (below) differs.
  const i = parsePreToolUse(JSON.stringify({
    session_id: "g-1", hook_event_name: "BeforeTool", cwd: "/p", tool_name: "Write", tool_input: { file_path: "/p/a" },
  }))!;
  assert.equal(i.sessionId, "g-1");
  assert.equal(i.toolName, "Write");
});

test("buildGeminiOutput denies with the documented top-level {decision,reason}, exit 2, and stderr", async () => {
  const { buildGeminiOutput } = await import("./gate-io.ts");
  const d = buildGeminiOutput("deny", "opengate: Recursive force delete");
  assert.equal(d.exitCode, 2);
  assert.deepEqual(JSON.parse(d.stdout), { decision: "deny", reason: "Recursive force delete" });
  // Docs allow exit 2 + stderr text AND the stdout JSON — both are sent.
  assert.equal(d.stderr, "Recursive force delete");
  // The Claude Code shape must not leak into Gemini's reply.
  assert.equal(JSON.parse(d.stdout).hookSpecificOutput, undefined);
});

test("buildGeminiOutput allow is silent, and ask fails closed — no dialog is documented", async () => {
  const { buildGeminiOutput } = await import("./gate-io.ts");
  assert.deepEqual(buildGeminiOutput("allow", "policy default"), { stdout: "", exitCode: 0 });
  const asked = buildGeminiOutput("ask", "needs a human");
  assert.equal(asked.exitCode, 2);
  assert.equal(JSON.parse(asked.stdout).decision, "deny");
});

test("malformed Gemini gate input exits 2", async () => {
  const { buildGeminiOutput } = await import("./gate-io.ts");
  const out = await runGate("not json", {
    policy: { version: 1, default: "allow", rules: [] },
    io: { parse: parsePreToolUse, render: buildGeminiOutput },
  });
  assert.equal(out.exitCode, 2);
});

// ── GitHub Copilot CLI ───────────────────────────────────────────────────────

test("parseCopilot reads {toolName, toolArgs} and parses toolArgs as JSON", async () => {
  const { parseCopilot } = await import("./gate-io.ts");
  const i = parseCopilot(JSON.stringify({ toolName: "bash", toolArgs: JSON.stringify({ command: "rm -rf build/" }) }))!;
  assert.equal(i.toolName, "Bash"); // Copilot's `bash`, canonicalised so the shell rules apply
  assert.deepEqual(i.toolInput, { command: "rm -rf build/" });
  // Neither field is documented in Copilot's payload; both degrade quietly.
  assert.equal(i.sessionId, "unknown");
  assert.equal(i.cwd, null);
});

test("parseCopilot keeps a non-JSON toolArgs as the raw string", async () => {
  const { parseCopilot } = await import("./gate-io.ts");
  const i = parseCopilot(JSON.stringify({ toolName: "bash", toolArgs: "not json" }))!;
  assert.equal(i.toolInput, "not json");
});

test("parseCopilot returns null on garbage or a missing tool name", async () => {
  const { parseCopilot } = await import("./gate-io.ts");
  assert.equal(parseCopilot("not json"), null);
  assert.equal(parseCopilot("[]"), null);
  assert.equal(parseCopilot(JSON.stringify({ toolArgs: "{}" })), null);
});

test("buildCopilotOutput speaks the exact permissionDecision fields and exits 2 on deny", async () => {
  const { buildCopilotOutput } = await import("./gate-io.ts");
  const d = buildCopilotOutput("deny", "opengate: Recursive force delete");
  assert.equal(d.exitCode, 2);
  assert.deepEqual(JSON.parse(d.stdout), { permissionDecision: "deny", permissionDecisionReason: "Recursive force delete" });
  assert.deepEqual(buildCopilotOutput("allow", ""), { stdout: "", exitCode: 0 });
});

test("buildCopilotOutput fails closed on ask — no dialog is documented", async () => {
  const { buildCopilotOutput } = await import("./gate-io.ts");
  const asked = buildCopilotOutput("ask", "needs a human");
  assert.equal(asked.exitCode, 2);
  assert.equal(JSON.parse(asked.stdout).permissionDecision, "deny");
});

test("malformed Copilot gate input exits 2", async () => {
  const { parseCopilot, buildCopilotOutput } = await import("./gate-io.ts");
  const out = await runGate("not json", {
    policy: { version: 1, default: "allow", rules: [] },
    io: { parse: parseCopilot, render: buildCopilotOutput },
  });
  assert.equal(out.exitCode, 2);
});

// ── OpenClaw ─────────────────────────────────────────────────────────────────

test("OpenClaw allow is silent and deny is one stdout line with exit 2 — same shape as Hermes", async () => {
  const { buildOpenclawOutput } = await import("./gate-io.ts");
  assert.deepEqual(buildOpenclawOutput("allow", "policy default"), { stdout: "", exitCode: 0 });
  const denied = buildOpenclawOutput("deny", "opengate: recursive delete refused");
  assert.deepEqual(denied, { stdout: "opengate: recursive delete refused", exitCode: 2 });
  assert.equal(denied.stdout.split("\n").length, 1);
});

test("OpenClaw cannot display ask, so rendering one fails closed", async () => {
  const { buildOpenclawOutput } = await import("./gate-io.ts");
  assert.deepEqual(buildOpenclawOutput("ask", "needs a human"), { stdout: "opengate: needs a human", exitCode: 2 });
});

test("malformed OpenClaw gate input exits 2", async () => {
  const { buildOpenclawOutput } = await import("./gate-io.ts");
  const out = await runGate("not json", {
    policy: { version: 1, default: "allow", rules: [] },
    io: { parse: parsePreToolUse, render: buildOpenclawOutput },
  });
  assert.equal(out.exitCode, 2);
  assert.match(out.stdout, /^opengate: could not read the tool call/);
});

// ── Google Antigravity ───────────────────────────────────────────────────────

test("parseAntigravity reads toolCall{name,args}, not Claude Code's field names", async () => {
  const { parseAntigravity } = await import("./gate-io.ts");
  const i = parseAntigravity(JSON.stringify({
    toolCall: { name: "Bash", args: { command: "rm -rf build/" } }, stepIdx: 3,
  }))!;
  assert.equal(i.toolName, "Bash");
  assert.deepEqual(i.toolInput, { command: "rm -rf build/" });
  // Neither field is enumerated among the docs' "common fields"; both degrade.
  assert.equal(i.sessionId, "unknown");
  assert.equal(i.cwd, null);
  assert.equal(i.toolUseId, null);
  // Antigravity has its own approval dialog, so its mode must put it in
  // ASK_WORKS_IN the same way Cursor's fixed "default" does.
  assert.equal(i.permissionMode, "default");
});

test("parseAntigravity returns null on garbage or a missing toolCall.name", async () => {
  const { parseAntigravity } = await import("./gate-io.ts");
  assert.equal(parseAntigravity("not json"), null);
  assert.equal(parseAntigravity("[]"), null);
  assert.equal(parseAntigravity(JSON.stringify({ stepIdx: 1 })), null);
  assert.equal(parseAntigravity(JSON.stringify({ toolCall: { args: {} } })), null);
});

test("buildAntigravityOutput speaks the documented decision field and exits 2 on deny", async () => {
  const { buildAntigravityOutput } = await import("./gate-io.ts");
  const d = buildAntigravityOutput("deny", "opengate: Recursive force delete");
  assert.equal(d.exitCode, 2);
  assert.deepEqual(JSON.parse(d.stdout), { decision: "deny", reason: "Recursive force delete" });
  assert.deepEqual(JSON.parse(buildAntigravityOutput("allow", "policy default").stdout), { decision: "allow" });
  assert.equal(buildAntigravityOutput("allow", "policy default").exitCode, 0);
});

test("buildAntigravityOutput passes ask through instead of failing closed — it has its own dialog", async () => {
  const { buildAntigravityOutput } = await import("./gate-io.ts");
  const asked = buildAntigravityOutput("ask", "needs a human");
  assert.equal(asked.exitCode, 0);
  assert.deepEqual(JSON.parse(asked.stdout), { decision: "ask", reason: "needs a human" });
});

test("malformed Antigravity gate input exits 2", async () => {
  const { parseAntigravity, buildAntigravityOutput } = await import("./gate-io.ts");
  const out = await runGate("not json", {
    policy: { version: 1, default: "allow", rules: [] },
    io: { parse: parseAntigravity, render: buildAntigravityOutput },
  });
  assert.equal(out.exitCode, 2);
});

test("buildCodexOutput stays silent on allow, because Codex rejects an allow decision", async () => {
  // Measured against codex-cli 0.155.1: "unsupported permissionDecision:allow"
  // marks the hook Failed on every allowed call.
  const { buildCodexOutput } = await import("./gate-io.ts");
  assert.deepEqual(buildCodexOutput("allow", "opengate: fine"), { stdout: "", exitCode: 0 });
});

test("buildCodexOutput denies with JSON, exit 2 and the reason on stderr", async () => {
  const { buildCodexOutput } = await import("./gate-io.ts");
  const d = buildCodexOutput("deny", "opengate: blocked by rule\nsecond line");
  assert.equal(d.exitCode, 2);
  assert.equal(d.stderr, "opengate: blocked by rule");
  const j = JSON.parse(d.stdout);
  assert.equal(j.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(j.hookSpecificOutput.permissionDecisionReason, "opengate: blocked by rule");
});

test("buildCodexOutput fails closed on ask, since Codex has nowhere to put the question", async () => {
  const { buildCodexOutput } = await import("./gate-io.ts");
  const a = buildCodexOutput("ask", "opengate: needs you");
  assert.equal(a.exitCode, 2);
  assert.equal(JSON.parse(a.stdout).hookSpecificOutput.permissionDecision, "deny");
});
