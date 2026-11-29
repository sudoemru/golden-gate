import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeHook, parseCopilotHook, parseAntigravityHook, summarize } from "./hook.ts";

test("parses a PostToolUse hook payload", () => {
  const raw = JSON.stringify({
    session_id: "abc-123",
    hook_event_name: "PostToolUse",
    cwd: "/Users/x/project",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "Run tests" },
    tool_response: { stdout: "693 passing" },
  });
  const e = parseClaudeHook(raw);
  assert.ok(e);
  assert.equal(e!.agent, "claude-code");
  assert.equal(e!.sessionId, "abc-123");
  assert.equal(e!.eventType, "PostToolUse");
  assert.equal(e!.toolName, "Bash");
  assert.equal(e!.cwd, "/Users/x/project");
  const p = e!.payload as Record<string, unknown>;
  assert.deepEqual(p.tool_input, { command: "npm test", description: "Run tests" });
});

test("the hook uses a valid injected agent environment without mutating process.env", () => {
  const raw = JSON.stringify({ session_id: "s", hook_event_name: "SessionStart" });
  assert.equal(parseClaudeHook(raw, { OPENGATE_AGENT: "alice-fable" })!.agent, "alice-fable");
  assert.equal(parseClaudeHook(raw, { OPENGATE_AGENT: "Bad Name!" })!.agent, "claude-code");
});

test("the effort level is captured — it cannot be collected retroactively (P-3)", () => {
  const raw = JSON.stringify({
    session_id: "s", hook_event_name: "PostToolUse", tool_name: "Read",
    tool_input: { file_path: "/a.ts" },
    effort: { level: "high" },
  });
  const e = parseClaudeHook(raw);
  assert.deepEqual((e!.payload as Record<string, unknown>).effort, { level: "high" });
});

test("an absent effort field leaves no key behind", () => {
  const e = parseClaudeHook(JSON.stringify({ session_id: "s", hook_event_name: "Stop" }));
  assert.equal(e!.payload, undefined);
});

test("a PreCompact event parses like any other — each one is context re-summarised (P-2)", () => {
  const e = parseClaudeHook(JSON.stringify({ session_id: "s", hook_event_name: "PreCompact", cwd: "/p" }));
  assert.equal(e!.eventType, "PreCompact");
  assert.equal(e!.toolName, null);
});

test("garbage input returns null instead of throwing", () => {
  assert.equal(parseClaudeHook("not json"), null);
  assert.equal(parseClaudeHook(""), null);
  assert.equal(parseClaudeHook("[1,2,3]"), null);
});

test("missing fields degrade to placeholders, never crash", () => {
  const e = parseClaudeHook("{}");
  assert.ok(e);
  assert.equal(e!.sessionId, "unknown");
  assert.equal(e!.eventType, "unknown");
  assert.equal(e!.toolName, null);
  assert.equal(e!.payload, undefined);
});

test("OPENGATE_WORKFLOW/OPENGATE_STEP land in the payload as workflow_id/step (P3)", () => {
  const raw = JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" } });
  const e = parseClaudeHook(raw, { OPENGATE_WORKFLOW: "7", OPENGATE_STEP: "2" })!;
  const p = e.payload as Record<string, unknown>;
  assert.equal(p.workflow_id, 7);
  assert.equal(p.step, 2);
  // Untouched: the fields feeding the hash (see ledger.eventHash) never gained a member.
  assert.deepEqual(p.tool_input, { command: "npm test" });
});

test("a lone workflow env var without its pair is not a link", () => {
  const raw = JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse" });
  assert.equal((parseClaudeHook(raw, { OPENGATE_WORKFLOW: "7" })!.payload as Record<string, unknown> | undefined)?.workflow_id, undefined);
  assert.equal((parseClaudeHook(raw, { OPENGATE_STEP: "2" })!.payload as Record<string, unknown> | undefined)?.step, undefined);
});

test("non-numeric workflow env vars are ignored rather than stored as garbage", () => {
  const raw = JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse" });
  const e = parseClaudeHook(raw, { OPENGATE_WORKFLOW: "abc", OPENGATE_STEP: "2" })!;
  assert.equal(e.payload, undefined);
});

// ── Gemini CLI ───────────────────────────────────────────────────────────────

test("parseClaudeHook already reads a Gemini BeforeTool payload — the fields match, field for field", () => {
  // Measured (docs/plans/2026-09-16-gemini-copilot-contracts.md): Gemini's
  // base stdin schema is session_id/cwd/hook_event_name/timestamp plus
  // tool_name/tool_input on BeforeTool — Claude Code's names exactly. This is
  // the proof no separate Gemini parser is needed; only the event names
  // (BeforeTool, not PreToolUse) and the gate's own reply shape differ.
  const raw = JSON.stringify({
    session_id: "g-1", transcript_path: "/tmp/t", cwd: "/home/u/proj",
    hook_event_name: "BeforeTool", timestamp: "2026-09-16T00:00:00Z",
    tool_name: "Bash", tool_input: { command: "npm test" },
  });
  const e = parseClaudeHook(raw)!;
  assert.ok(e);
  assert.equal(e.sessionId, "g-1");
  assert.equal(e.cwd, "/home/u/proj");
  assert.equal(e.eventType, "BeforeTool");
  assert.equal(e.toolName, "Bash");
  assert.deepEqual((e.payload as Record<string, unknown>).tool_input, { command: "npm test" });
});

// ── GitHub Copilot CLI ───────────────────────────────────────────────────────

test("parseCopilotHook parses toolName/toolArgs, not Claude Code's field names", () => {
  const raw = JSON.stringify({ toolName: "bash", toolArgs: JSON.stringify({ command: "git status" }) });
  const e = parseCopilotHook(raw, "postToolUse")!;
  assert.ok(e);
  assert.equal(e.agent, "claude-code");
  assert.equal(e.eventType, "postToolUse");
  assert.equal(e.toolName, "bash");
  assert.deepEqual((e.payload as Record<string, unknown>).tool_input, { command: "git status" });
});

test("parseCopilotHook keeps a non-JSON toolArgs as the raw string rather than discard it", () => {
  const raw = JSON.stringify({ toolName: "bash", toolArgs: "not json" });
  const e = parseCopilotHook(raw, "postToolUse")!;
  assert.equal((e.payload as Record<string, unknown>).tool_input, "not json");
});

test("parseCopilotHook degrades missing sessionId/cwd — neither is documented in Copilot's payload", () => {
  const e = parseCopilotHook(JSON.stringify({ toolName: "bash", toolArgs: "{}" }), "postToolUse")!;
  assert.equal(e.sessionId, "unknown");
  assert.equal(e.cwd, null);
});

test("parseCopilotHook returns null on garbage rather than throwing", () => {
  assert.equal(parseCopilotHook("not json", "postToolUse"), null);
  assert.equal(parseCopilotHook("[]", "postToolUse"), null);
});

// ── Google Antigravity ───────────────────────────────────────────────────────

test("parseAntigravityHook parses toolCall{name,args}, not Claude Code's field names", () => {
  const raw = JSON.stringify({ toolCall: { name: "Bash", args: { command: "git status" } }, stepIdx: 2 });
  const e = parseAntigravityHook(raw, "PostToolUse")!;
  assert.ok(e);
  assert.equal(e.agent, "claude-code");
  assert.equal(e.eventType, "PostToolUse");
  assert.equal(e.toolName, "Bash");
  assert.deepEqual((e.payload as Record<string, unknown>).tool_input, { command: "git status" });
  assert.equal((e.payload as Record<string, unknown>).step_idx, 2);
});

test("parseAntigravityHook keeps an optional error field", () => {
  const raw = JSON.stringify({ toolCall: { name: "Bash", args: { command: "false" } }, error: "exit 1" });
  const e = parseAntigravityHook(raw, "PostToolUse")!;
  assert.equal((e.payload as Record<string, unknown>).error, "exit 1");
});

test("parseAntigravityHook degrades missing sessionId/cwd — neither is enumerated in the docs' 'common fields'", () => {
  const e = parseAntigravityHook(JSON.stringify({ toolCall: { name: "Bash", args: {} } }), "PostToolUse")!;
  assert.equal(e.sessionId, "unknown");
  assert.equal(e.cwd, null);
});

test("parseAntigravityHook returns null on garbage rather than throwing", () => {
  assert.equal(parseAntigravityHook("not json", "PostToolUse"), null);
  assert.equal(parseAntigravityHook("[]", "PostToolUse"), null);
});

test("parseAntigravityHook still records an event with no toolCall — a Stop event has none", () => {
  // Recording must never throw on partial data (same rule parseClaudeHook follows
  // for events like Stop/SessionStart, which carry no tool call at all).
  const e = parseAntigravityHook(JSON.stringify({ stepIdx: 1 }), "PostToolUse")!;
  assert.ok(e);
  assert.equal(e.toolName, null);
  assert.equal((e.payload as Record<string, unknown>).step_idx, 1);
});

test("summarize prefers description, then command, and clips long text", () => {
  const long = JSON.stringify({ tool_input: { command: "x".repeat(200) } });
  assert.ok(summarize("PostToolUse", "Bash", long).length <= 72);
  const desc = JSON.stringify({ tool_input: { command: "ls", description: "List files" } });
  assert.equal(summarize("PostToolUse", "Bash", desc), "List files");
  assert.equal(summarize("SessionStart", null, null), "SessionStart");
});

test("a failed call keeps the harness's error and whether it was an interrupt", () => {
  const e = parseClaudeHook(JSON.stringify({
    session_id: "s", hook_event_name: "PostToolUseFailure", tool_name: "Bash", cwd: "/p",
    tool_input: { command: "npm test" }, tool_use_id: "toolu_1",
    tool_use_error: { type: "execution_error", message: "Command failed with exit code 1" }, is_interrupt: false,
  }), {})!;
  assert.equal(e.eventType, "PostToolUseFailure");
  assert.deepEqual((e.payload as Record<string, unknown>).tool_use_error, { type: "execution_error", message: "Command failed with exit code 1" });
  assert.equal((e.payload as Record<string, unknown>).is_interrupt, false);
});

test("a subagent's result is kept with which subagent it was", () => {
  const e = parseClaudeHook(JSON.stringify({
    session_id: "s", hook_event_name: "SubagentStop", agent_type: "Explore", agent_id: "a1", last_assistant_message: "found 3 callers",
  }), {})!;
  assert.deepEqual(e.payload, { agent_type: "Explore", agent_id: "a1", last_assistant_message: "found 3 callers" });
});

test("the live shape of a failure: `error` is a plain string (measured 26.09, Claude Code 2.1.283)", () => {
  const e = parseClaudeHook(JSON.stringify({
    session_id: "s", hook_event_name: "PostToolUseFailure", tool_name: "Bash", cwd: "/p", tool_input: { command: "ls /nope" },
    error: "Exit code 2\n\"/nope\": No such file or directory (os error 2)", is_interrupt: false, duration_ms: 18,
  }), {})!;
  assert.equal((e.payload as Record<string, unknown>).error, "Exit code 2\n\"/nope\": No such file or directory (os error 2)");
});

test("tool_use_id is kept so a Hermes pre receipt and its post event can be linked", () => {
  const e = parseClaudeHook(JSON.stringify({ session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "call_9" }), {});
  assert.equal((e!.payload as { tool_use_id?: string }).tool_use_id, "call_9");
  const none = parseClaudeHook(JSON.stringify({ session_id: "s", hook_event_name: "Stop" }), {});
  assert.equal(none!.payload, undefined);
});

test("a hermes-harness hook is attributed to hermes, not the claude-code default", () => {
  const e = parseClaudeHook(JSON.stringify({ session_id: "s", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "ls" } }), { OPENGATE_AGENT: "hermes" });
  assert.equal(e!.agent, "hermes");
});
