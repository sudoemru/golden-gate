import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, BYTES_PER_TOKEN } from "./waste.ts";
import type { LedgerEvent } from "./ledger.ts";

let id = 0;
function ev(o: Partial<LedgerEvent> & { toolName?: string | null; input?: unknown }): LedgerEvent {
  return {
    id: ++id,
    ts: o.ts ?? new Date().toISOString(),
    agent: o.agent ?? "claude-code",
    sessionId: o.sessionId ?? "s1",
    eventType: o.eventType ?? "PostToolUse",
    toolName: o.toolName ?? "Read",
    payload: JSON.stringify({ tool_input: o.input }),
    payloadBytes: o.payloadBytes === undefined ? 4000 : o.payloadBytes,
    cwd: null,
    prevHash: "",
    hash: "",
  };
}
const read = (path: string, extra: Partial<LedgerEvent> = {}) =>
  ev({ toolName: "Read", input: { file_path: path }, ...extra });
const write = (path: string, extra: Partial<LedgerEvent> = {}) =>
  ev({ toolName: "Write", input: { file_path: path }, ...extra });
const grep = (pattern: string, extra: Partial<LedgerEvent> = {}) =>
  ev({ toolName: "Grep", input: { pattern, path: "src" }, ...extra });

test("the first read is free; every repeat is redundant", () => {
  const r = analyze([read("/a.ts"), read("/a.ts"), read("/a.ts")]);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0]!.total, 3);
  assert.equal(r.items[0]!.redundant, 2);
  assert.equal(r.items[0]!.estTokens, (4000 * 2) / BYTES_PER_TOKEN);
});

test("a write resets the counter — re-reading changed content is not waste", () => {
  const r = analyze([read("/a.ts"), write("/a.ts"), read("/a.ts")]);
  assert.equal(r.items.length, 0);
  assert.equal(r.estWastedTokens, 0);
});

test("a write only resets its own file", () => {
  const r = analyze([read("/a.ts"), read("/b.ts"), write("/b.ts"), read("/a.ts"), read("/b.ts")]);
  assert.equal(r.items.find((i) => i.target === "/a.ts")!.redundant, 1);
  assert.equal(r.items.find((i) => i.target === "/b.ts"), undefined);
});

test("any write resets every search, because a search spans files we cannot name", () => {
  // We do not know which files a grep covered, so we cannot know whether a
  // write changed its answer. Counting the repeat anyway would over-report,
  // and over-reporting is the one thing that discredits the number.
  const r = analyze([grep("TODO"), write("/unrelated.ts"), grep("TODO")]);
  assert.equal(r.items.length, 0);
});

test("searches repeated with no write in between are waste", () => {
  const r = analyze([grep("TODO"), grep("TODO"), grep("TODO")]);
  assert.equal(r.items[0]!.kind, "search");
  assert.equal(r.items[0]!.redundant, 2);
});

test("redundancy is counted across sessions and agents", () => {
  const r = analyze([
    read("/a.ts", { sessionId: "s1", agent: "claude-code" }),
    read("/a.ts", { sessionId: "s2", agent: "claude-code" }),
    read("/a.ts", { sessionId: "s3", agent: "codex" }),
  ]);
  assert.deepEqual(r.items[0]!.sessions.sort(), ["s1", "s2", "s3"]);
  assert.deepEqual(r.items[0]!.agents.sort(), ["claude-code", "codex"]);
  assert.equal(r.crossAgent.length, 1);
});

test("work done by a single agent is not reported as cross-agent duplication", () => {
  const r = analyze([read("/a.ts"), read("/a.ts")]);
  assert.equal(r.items.length, 1);
  assert.equal(r.crossAgent.length, 0);
});

test("state-changing commands are never waste, however often they repeat", () => {
  const t = () => ev({ toolName: "Bash", input: { command: "npm test" } });
  assert.equal(analyze([t(), t(), t()]).items.length, 0);
});

test("calls with unknown size contribute zero tokens rather than a guess", () => {
  const r = analyze([read("/a.ts", { payloadBytes: null }), read("/a.ts", { payloadBytes: null })]);
  assert.equal(r.items[0]!.redundant, 1);
  assert.equal(r.items[0]!.estTokens, 0);
});

test("the day window excludes older events", () => {
  const now = new Date("2026-09-05T12:00:00Z");
  const old = new Date("2026-08-01T12:00:00Z").toISOString();
  const r = analyze(
    [read("/a.ts", { ts: old }), read("/a.ts", { ts: old }), read("/b.ts"), read("/b.ts")],
    { days: 7, now },
  );
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0]!.target, "/b.ts");
});

test("items are ordered by estimated cost, worst first", () => {
  const r = analyze([
    read("/small.ts", { payloadBytes: 100 }), read("/small.ts", { payloadBytes: 100 }),
    read("/big.ts", { payloadBytes: 90000 }), read("/big.ts", { payloadBytes: 90000 }),
  ]);
  assert.equal(r.items[0]!.target, "/big.ts");
});

test("the redundancy rate is reported — the primary metric is a ratio, not a total", () => {
  // measurement.md §4: absolute waste tracks how much you worked, so the claim
  // that the brain helped has to rest on a rate.
  const r = analyze([read("/a.ts"), read("/a.ts"), read("/b.ts"), read("/c.ts")]);
  assert.equal(r.analysable, 4);
  assert.equal(r.redundantCalls, 1);
  assert.equal(r.redundancyRate, 0.25);
});

test("an empty ledger reports a zero rate, not a division by zero", () => {
  const r = analyze([]);
  assert.equal(r.redundancyRate, 0);
  assert.equal(r.estWastedTokens, 0);
  assert.equal(r.items.length, 0);
});
