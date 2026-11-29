import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventsFromLine, resultFor, readTranscript } from "./import.ts";
import { rmTree } from "./fs.testkit.ts";

const asstToolUse = (over: Record<string, unknown> = {}) => ({
  type: "assistant", timestamp: "2026-08-01T10:00:00.000Z", uuid: "u1",
  sessionId: "s1", cwd: "/projA", effort: { level: "high" },
  message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/projA/a.ts" } }] },
  ...over,
});

test("a tool call becomes the same shape the hook records", () => {
  // If this drifts from parseClaudeHook's output, fingerprinting and the waste
  // engine silently stop seeing imported history as comparable to live history.
  const [e] = eventsFromLine(asstToolUse());
  assert.equal(e!.event.eventType, "PostToolUse");
  assert.equal(e!.event.toolName, "Read");
  assert.equal(e!.event.agent, "claude-code");
  assert.equal(e!.event.sessionId, "s1");
  assert.equal(e!.event.cwd, "/projA");
  assert.deepEqual((e!.event.payload as Record<string, unknown>).tool_input, { file_path: "/projA/a.ts" });
  assert.deepEqual((e!.event.payload as Record<string, unknown>).effort, { level: "high" });
  assert.equal(e!.ts, "2026-08-01T10:00:00.000Z");
});

test("several tool calls in one turn each become an event", () => {
  const line = asstToolUse({ message: { content: [
    { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } },
    { type: "tool_use", id: "t2", name: "Grep", input: { pattern: "x" } },
  ] } });
  const out = eventsFromLine(line);
  assert.equal(out.length, 2);
  assert.notEqual(out[0]!.sourceUuid, out[1]!.sourceUuid);
});

test("an operator prompt is recorded, a tool result is not mistaken for one", () => {
  const prompt = eventsFromLine({ type: "user", timestamp: "2026-08-01T10:00:00.000Z", uuid: "u2",
    sessionId: "s1", message: { content: "fix the parser" } });
  assert.equal(prompt[0]!.event.eventType, "UserPromptSubmit");
  assert.deepEqual(prompt[0]!.event.payload, { prompt: "fix the parser" });

  const toolResult = eventsFromLine({ type: "user", timestamp: "2026-08-01T10:00:01.000Z", uuid: "u3",
    sessionId: "s1", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
  assert.equal(toolResult.length, 0);
});

test("a line with no timestamp or uuid yields nothing rather than a bad row", () => {
  assert.equal(eventsFromLine({ type: "assistant", message: { content: [] } }).length, 0);
  assert.equal(eventsFromLine(asstToolUse({ uuid: undefined })).length, 0);
});

test("text-only assistant turns and unknown line types are skipped", () => {
  assert.equal(eventsFromLine(asstToolUse({ message: { content: [{ type: "text", text: "hi" }] } })).length, 0);
  assert.equal(eventsFromLine({ type: "ai-title", timestamp: "t", uuid: "u" }).length, 0);
});

test("a result line is matched to its call by tool_use_id", () => {
  const r = resultFor({ type: "user", toolUseResult: { file: "…" },
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "raw" }] } });
  assert.equal(r!.toolUseId, "t1");
  // toolUseResult is the structured form; it is what the hook would have seen.
  assert.deepEqual(r!.response, { file: "…" });
});

test("a whole transcript pairs calls with the results that arrive later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-imp-"));
  const path = join(dir, "t.jsonl");
  writeFileSync(path, [
    JSON.stringify({ type: "user", timestamp: "2026-08-01T10:00:00.000Z", uuid: "u0", sessionId: "s1", message: { content: "go" } }),
    JSON.stringify(asstToolUse()),
    JSON.stringify({ type: "assistant", timestamp: "2026-08-01T10:00:02.000Z", uuid: "u9", sessionId: "s1",
                     message: { content: [{ type: "text", text: "thinking" }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-08-01T10:00:03.000Z", uuid: "u4", sessionId: "s1",
                     toolUseResult: { content: "file body" },
                     message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "file body" }] } }),
    "{ truncated last line",
  ].join("\n"));

  const events = await readTranscript(path);
  rmTree(dir);

  assert.equal(events.length, 2);
  const call = events.find((e) => e.event.eventType === "PostToolUse")!;
  assert.deepEqual((call.event.payload as Record<string, unknown>).tool_response, { content: "file body" });
});

test("a call whose result never arrived is still imported, without a response", async () => {
  // Sessions get interrupted. Losing the call as well would understate history.
  const dir = mkdtempSync(join(tmpdir(), "og-imp2-"));
  const path = join(dir, "t.jsonl");
  writeFileSync(path, JSON.stringify(asstToolUse()));
  const events = await readTranscript(path);
  rmTree(dir);
  assert.equal(events.length, 1);
  assert.equal((events[0]!.event.payload as Record<string, unknown>).tool_response, undefined);
});
