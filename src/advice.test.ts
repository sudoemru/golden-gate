import { test } from "node:test";
import assert from "node:assert/strict";
import { advise } from "./advice.ts";
import type { LedgerEvent } from "./ledger.ts";

let id = 0;
function ev(o: Partial<LedgerEvent> & { toolName?: string | null; input?: unknown; effort?: string }): LedgerEvent {
  const payload: Record<string, unknown> = {};
  if (o.input !== undefined) payload.tool_input = o.input;
  if (o.effort) payload.effort = { level: o.effort };
  return {
    id: ++id,
    ts: o.ts ?? new Date().toISOString(),
    agent: o.agent ?? "claude-code",
    sessionId: o.sessionId ?? "s1",
    eventType: o.eventType ?? "PostToolUse",
    toolName: o.toolName === undefined ? "Read" : o.toolName,
    payload: JSON.stringify(payload),
    payloadBytes: o.payloadBytes === undefined ? 1000 : o.payloadBytes,
    cwd: null,
    prevHash: "",
    hash: "",
  };
}

test("session opening cost counts only the first N calls of each session", () => {
  const evs = [
    ...Array.from({ length: 5 }, () => ev({ sessionId: "a", payloadBytes: 100, input: { file_path: "/x" } })),
    ...Array.from({ length: 5 }, () => ev({ sessionId: "b", payloadBytes: 200, input: { file_path: "/x" } })),
  ];
  const a = advise(evs, { openingCalls: 3 });
  assert.equal(a.openings.length, 2);
  assert.equal(a.openings.find((o) => o.sessionId === "a")!.bytes, 300);
  assert.equal(a.openings.find((o) => o.sessionId === "b")!.bytes, 600);
  assert.equal(a.medianOpeningBytes, 450);
});

test("a short session contributes only the calls it has", () => {
  const a = advise([ev({ sessionId: "a", payloadBytes: 100, input: { file_path: "/x" } })], { openingCalls: 10 });
  assert.equal(a.openings[0]!.calls, 1);
  assert.equal(a.openings[0]!.bytes, 100);
});

test("the median resists a single enormous session", () => {
  // Mean would be dragged by one outlier; the operator wants the typical session.
  const a = advise([
    ev({ sessionId: "a", payloadBytes: 100, input: { file_path: "/x" } }),
    ev({ sessionId: "b", payloadBytes: 200, input: { file_path: "/x" } }),
    ev({ sessionId: "c", payloadBytes: 900000, input: { file_path: "/x" } }),
  ], { openingCalls: 10 });
  assert.equal(a.medianOpeningBytes, 200);
});

test("read volume is attributed per agent — the scarce-tier question", () => {
  const a = advise([
    ev({ agent: "claude-code", toolName: "Read", input: { file_path: "/a" }, payloadBytes: 8000 }),
    ev({ agent: "codex", toolName: "Read", input: { file_path: "/b" }, payloadBytes: 2000 }),
  ]);
  assert.equal(a.byAgentBytes.find((x) => x.agent === "claude-code")!.readBytes, 8000);
  assert.equal(a.byAgentBytes.find((x) => x.agent === "codex")!.readBytes, 2000);
});

test("high effort on a mechanical tool is flagged; low effort is not", () => {
  const a = advise([
    ev({ toolName: "Read", input: { file_path: "/a" }, effort: "high" }),
    ev({ toolName: "Read", input: { file_path: "/b" }, effort: "high" }),
    ev({ toolName: "Read", input: { file_path: "/c" }, effort: "low" }),
  ]);
  assert.equal(a.effortMismatch.find((m) => m.level === "high" && m.toolName === "Read")!.n, 2);
  assert.equal(a.effortMismatch.some((m) => m.level === "low"), false);
});

test("high effort on work that is not mechanical is left alone", () => {
  // Reasoning-heavy tools are exactly where high effort belongs; flagging them
  // would turn the advice into noise the operator learns to ignore.
  const a = advise([ev({ toolName: "Task", input: { prompt: "design this" }, effort: "high" })]);
  assert.equal(a.effortMismatch.length, 0);
});

test("skill invocations are counted by name", () => {
  const skill = (name: string) => ev({ toolName: "Skill", input: { skill: name } });
  const a = advise([skill("seo-audit"), skill("seo-audit"), skill("ponytail")]);
  assert.equal(a.skillUse.find((s) => s.skill === "seo-audit")!.n, 2);
  assert.equal(a.skillUse.find((s) => s.skill === "ponytail")!.n, 1);
});

test("compactions are counted — each one is context being re-summarised", () => {
  const a = advise([
    ev({ eventType: "PreCompact", toolName: null }),
    ev({ eventType: "PreCompact", toolName: null }),
  ]);
  assert.equal(a.compactions, 2);
});

test("a compaction does not masquerade as a session's opening cost", () => {
  const a = advise([
    ev({ sessionId: "a", eventType: "PreCompact", toolName: null, payloadBytes: 5000 }),
    ev({ sessionId: "a", payloadBytes: 100, input: { file_path: "/x" } }),
  ], { openingCalls: 10 });
  assert.equal(a.openings[0]!.bytes, 100);
  assert.equal(a.openings[0]!.calls, 1);
});

test("the day window applies here too", () => {
  const now = new Date("2026-09-05T12:00:00Z");
  const old = new Date("2026-08-01T12:00:00Z").toISOString();
  const a = advise([
    ev({ ts: old, eventType: "PreCompact", toolName: null }),
    ev({ eventType: "PreCompact", toolName: null }),
  ], { days: 7, now });
  assert.equal(a.compactions, 1);
});

test("an empty ledger yields zeroes, not NaN", () => {
  const a = advise([]);
  assert.equal(a.medianOpeningBytes, 0);
  assert.equal(a.compactions, 0);
  assert.deepEqual(a.openings, []);
  assert.deepEqual(a.skillUse, []);
});
