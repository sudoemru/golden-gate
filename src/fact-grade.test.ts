import { test } from "node:test";
import assert from "node:assert/strict";
import type { LedgerEvent } from "./ledger.ts";
import type { Memory } from "./memory.ts";
import { fakeJudge, type Judge, type Question } from "./judge.ts";
import { GRADE_MIN, gradeAtWrite, gradeFacts, renderGrade, runFactGrade, sanitizeFactGrade } from "./fact-grade.ts";

const event = (id: number, command: string): LedgerEvent => ({
  id, ts: "2026-09-19T00:00:00.000Z", agent: "test", sessionId: "s", eventType: "PostToolUse",
  toolName: "Bash", payload: JSON.stringify({ tool_input: { command } }),
  payloadBytes: 1, cwd: "/tmp/project", prevHash: "0", hash: String(id),
});

const fact = (id: number, content: string, sourceEventIds: number[], extra: Partial<Memory> = {}): Memory => ({
  id, kind: "fact", content, scope: "/tmp/project", confidence: 0.8, sourceEventIds,
  createdAt: "2026-09-19T00:00:00.000Z", supersededBy: null, ...extra,
});

/** Answers each fact with the probability the test assigns to its statement. */
const judgeBy = (p: (statement: string) => number, seen?: { state: string; questions: Question[] }[]): Judge => ({
  ...fakeJudge({}),
  ask: async (state, questions) => {
    seen?.push({ state, questions });
    return { ok: true, ms: 3, inputChars: state.length, answers: questions.map((q) => ({ id: q.id, type: "bool" as const, p: p(q.text) })) };
  },
});

test("a fact its receipts do not support is flagged; a supported one is not", async () => {
  const events = [event(1, "npm test"), event(2, "git push")];
  const facts = [fact(10, "Tests run with npm test", [1]), fact(11, "Deploys go through Vercel", [2])];
  const { rows, report } = await gradeFacts(facts, events, judgeBy((s) => (s.includes("npm test") ? 0.95 : 0.1)), { timeoutMs: 50 });
  assert.deepEqual(rows.map((r) => [r.id, r.flagged]), [[11, true], [10, false]]);
  assert.equal(report.graded, 2);
  assert.deepEqual(report.flagged.map((f) => f.id), [11]);
  assert.ok(0.1 < GRADE_MIN && GRADE_MIN < 0.95);
});

test("the judge sees the fact's own receipts and nothing else", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  await gradeFacts([fact(10, "Tests run with npm test", [1])], [event(1, "npm test"), event(2, "cat private-notes.md")], judgeBy(() => 1, seen), { timeoutMs: 50 });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.state, /npm test/);
  assert.doesNotMatch(seen[0]!.state, /private-notes/);
  assert.match(seen[0]!.questions[0]!.text, /Tests run with npm test/);
});

test("superseded facts are not graded; a fact with no surviving receipt is counted, not sent", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const facts = [fact(10, "old", [1], { supersededBy: 11 }), fact(11, "new", [1]), fact(12, "orphan", [99])];
  const { report } = await gradeFacts(facts, [event(1, "npm test")], judgeBy(() => 1, seen), { timeoutMs: 50 });
  assert.equal(seen.length, 1);
  assert.equal(report.graded, 1);
  assert.equal(report.noReceipt, 1);
});

test("a critical finding in fact or receipt means nothing is sent for that fact", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const secret = "sk-" + "A1".repeat(12);
  const { report } = await gradeFacts([fact(10, "Uses a key", [1])], [event(1, `export KEY=${secret}`)], judgeBy(() => 1, seen), { timeoutMs: 50 });
  assert.equal(seen.length, 0);
  assert.equal(report.critical, 1);
  assert.equal(report.graded, 0);
});

test("a failing judge flags nothing — no answer is not a verdict", async () => {
  const { rows, report } = await gradeFacts([fact(10, "Tests run with npm test", [1])], [event(1, "npm test")], fakeJudge({ fail: "timeout" }), { timeoutMs: 50 });
  assert.equal(report.failed, 1);
  assert.equal(report.flagged.length, 0);
  assert.equal(rows[0]!.flagged, false);
  assert.equal(rows[0]!.why, "timeout");
});

test("scope and limit bound what is graded; newest facts first", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const facts = [fact(1, "alpha", [1]), fact(2, "beta", [1]), fact(3, "gamma", [1]), fact(4, "elsewhere", [1], { scope: "/tmp/other" })];
  const { rows } = await gradeFacts(facts, [event(1, "npm test")], judgeBy(() => 1, seen), { timeoutMs: 50, scope: "/tmp/project", limit: 2 });
  assert.deepEqual(rows.map((r) => r.id), [3, 2]);
});

test("without --send nothing is asked, and the dry run says how much would leave", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const out = await runFactGrade([fact(10, "Tests run with npm test", [1])], [event(1, "npm test")], judgeBy(() => 1, seen), { send: false, timeoutMs: 50 });
  assert.equal(out.kind, "dry-run");
  assert.equal(seen.length, 0);
  assert.match(out.text, /would send 1 fact/);
});

test("the report names flagged facts by id and marks token figures as estimates", async () => {
  const out = await runFactGrade([fact(11, "Deploys go through Vercel", [2])], [event(2, "git push")], judgeBy(() => 0.1), { send: true, timeoutMs: 50 });
  assert.equal(out.kind, "report");
  assert.match(out.text, /#11/);
  assert.match(out.text, /~\d+/);
  if (out.kind === "report") assert.match(renderGrade(out.report, "fake"), /fake/);
});

test("each verdict is reported as it lands, so a killed run keeps what it learned", async () => {
  const seenRows: number[] = [];
  const facts = [fact(10, "Tests run with npm test", [1]), fact(11, "Deploys go through Vercel", [1])];
  await gradeFacts(facts, [event(1, "npm test")], judgeBy(() => 1), { timeoutMs: 50, onRow: (r) => seenRows.push(r.id) });
  assert.deepEqual(seenRows, [11, 10]);
});

test("at write time one fact is asked about with the receipts it was just stored with; the same question, the same threshold", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const events = [event(1, "npm test"), event(2, "git push")];
  const bad = await gradeAtWrite(fact(11, "Deploys go through Vercel", [2]), [events[1]!], judgeBy(() => 0.1, seen), 50);
  assert.deepEqual([bad.id, bad.flagged, bad.p], [11, true, 0.1]);
  assert.match(seen[0]!.state, /git push/);
  assert.doesNotMatch(seen[0]!.state, /npm test/);
  assert.match(seen[0]!.questions[0]!.text, /Deploys go through Vercel/);
  const good = await gradeAtWrite(fact(10, "Tests run with npm test", [1]), [events[0]!], judgeBy(() => 0.9), 50);
  assert.equal(good.flagged, false);
});

test("at write time a secret is never sent, and no answer, a thrown error or 'no opinion' never flags", async () => {
  const seen: { state: string; questions: Question[] }[] = [];
  const secret = "sk-" + "A1".repeat(12);
  const crit = await gradeAtWrite(fact(10, "Uses a key", [1]), [event(1, `export KEY=${secret}`)], judgeBy(() => 0, seen), 50);
  assert.deepEqual([crit.flagged, crit.why, seen.length], [false, "critical-finding", 0]);
  const none = await gradeAtWrite(fact(10, "x", [1]), [], judgeBy(() => 0, seen), 50);
  assert.deepEqual([none.flagged, none.why, seen.length], [false, "no-receipt", 0]);
  const failed = await gradeAtWrite(fact(10, "x", [1]), [event(1, "ls")], fakeJudge({ fail: "timeout" }), 50);
  assert.deepEqual([failed.flagged, failed.why], [false, "timeout"]);
  const thrown = await gradeAtWrite(fact(10, "x", [1]), [event(1, "ls")], { ...fakeJudge({}), ask: async () => { throw new Error("boom"); } }, 50);
  assert.deepEqual([thrown.flagged, thrown.why], [false, "error"]);
});

test("the write-time consent is its own key: a broken one means no grading, never a throw", () => {
  assert.deepEqual(sanitizeFactGrade({ provider: "ollama" }), { provider: "ollama", timeoutMs: 60_000 });
  assert.deepEqual(sanitizeFactGrade({ provider: "jev", keyEnv: "MY_KEY", model: "m", timeoutMs: 900 }), { provider: "jev", keyEnv: "MY_KEY", model: "m", timeoutMs: 900 });
  assert.equal(sanitizeFactGrade({ provider: "jev", keyEnv: "not a name; rm" })?.keyEnv, undefined);
  for (const bad of [null, "ollama", {}, { provider: "gpt" }, []]) assert.equal(sanitizeFactGrade(bad), undefined);
  assert.equal(sanitizeFactGrade({ provider: "ollama", timeoutMs: 9e9 })?.timeoutMs, 300_000);
});

test("the grading key may be a keychain reference", () => {
  assert.equal(sanitizeFactGrade({ provider: "jev", keyEnv: "vault:OPENROUTER_API_KEY" })?.keyEnv, "vault:OPENROUTER_API_KEY");
});
