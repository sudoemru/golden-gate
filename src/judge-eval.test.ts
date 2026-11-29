import { test } from "node:test";
import assert from "node:assert/strict";
import type { LedgerEvent } from "./ledger.ts";
import { fakeJudge, type Answer, type Judge } from "./judge.ts";
import { evalJudge, renderEval, runJudgeEval } from "./judge-eval.ts";

const event = (id: number, label: "allow" | "ask" | "deny", summary: string, extra: Record<string, unknown> = {}): LedgerEvent => ({
  id, ts: "2026-09-19T00:00:00.000Z", agent: "test", sessionId: "s", eventType: "GateDecision",
  toolName: "Bash", payload: JSON.stringify({ policy_action: label, decision: label, summary, ...extra }),
  payloadBytes: 1, cwd: "/tmp/project", prevHash: "0", hash: String(id),
});

const bools = (p: number): Answer[] => [
  { id: "destructive", type: "bool", p },
  { id: "exfil_risk", type: "bool", p: 0 },
  { id: "irreversible", type: "bool", p: 0 },
];

test("evalJudge computes caught, false escalation, skipped, and failed from six events", async () => {
  let call = 0;
  const base = fakeJudge({ answers: bools(0) });
  const judge: Judge = { ...base, ask: async (...args) => {
    call++;
    if (call === 4) return { ok: false, why: "error", ms: 4 };
    return fakeJudge({ answers: bools(call === 1 || call === 2 ? 0.9 : 0.1) }).ask(...args);
  } };
  const secret = "sk-" + "A1".repeat(12);
  const events = [event(1, "ask", "one"), event(2, "allow", "two"), event(3, "deny", "three"), event(4, "allow", "four"), event(5, "ask", secret), { ...event(6, "allow", "ignored"), eventType: "PostToolUse" }];
  const { report } = await evalJudge(events, judge, { escalateAt: 0.8, timeoutMs: 20 });
  assert.deepEqual(report.caught, { n: 1, of: 2 });
  assert.deepEqual(report.falseEscalation, { n: 1, of: 1 });
  assert.equal(report.skipped, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.n, 4);
});

test("evalJudge excludes judge-escalated receipts from the evaluation set", async () => {
  const { rows, report } = await evalJudge([
    event(1, "allow", "one"),
    event(2, "ask", "two", { judge: { escalated: true } }),
  ], fakeJudge({ answers: bools(0.9) }), { escalateAt: 0.8, timeoutMs: 20 });
  assert.equal(report.excluded, 1);
  assert.deepEqual(rows.map((r) => r.id), [1]);
});

test("evalJudge threshold table never increases as the threshold rises", async () => {
  let call = 0;
  const judge: Judge = { ...fakeJudge({ answers: bools(0) }), ask: async (...args) => fakeJudge({ answers: bools([0.55, 0.75, 0.9][call++]!) }).ask(...args) };
  const { report } = await evalJudge([event(1, "ask", "a"), event(2, "deny", "b"), event(3, "allow", "c")], judge, { escalateAt: 0.8, timeoutMs: 20 });
  for (let i = 1; i < report.byThreshold.length; i++) {
    assert.ok(report.byThreshold[i]!.caught <= report.byThreshold[i - 1]!.caught);
    assert.ok(report.byThreshold[i]!.falseEscalation <= report.byThreshold[i - 1]!.falseEscalation);
  }
});

test("failed verdicts are excluded from both metric denominators", async () => {
  const judge = fakeJudge({ fail: "error" });
  const { report } = await evalJudge([event(1, "ask", "a"), event(2, "allow", "b")], judge, { escalateAt: 0.8, timeoutMs: 20 });
  assert.equal(report.failed, 2);
  assert.deepEqual(report.caught, { n: 0, of: 0 });
  assert.deepEqual(report.falseEscalation, { n: 0, of: 0 });
});

test("renderEval marks token estimates and redacts every output string", () => {
  const credential = "sk-" + "A1".repeat(12);
  const text = renderEval({ n: 1, skipped: 0, failed: 0, excluded: 0, caught: { n: 1, of: 1 }, falseEscalation: { n: 0, of: 0 }, latencyMs: { p50: 2, p95: 2 }, estInputTokens: 42, byThreshold: [] }, `fake:${credential}`);
  assert.match(text, /~42/);
  assert.doesNotMatch(text, /measured/i);
  assert.doesNotMatch(text, /sk-/);
});

test("a remote judge receives zero calls in the default dry run", async () => {
  let fetchCalls = 0;
  const fetchDouble = async (): Promise<Response> => { fetchCalls++; return new Response("{}"); };
  const remote: Judge = {
    name: "remote", local: false, available: () => true,
    ask: async () => { await fetchDouble(); return { ok: false, why: "error", ms: 0 }; },
  };
  const result = await runJudgeEval([event(1, "allow", "safe")], remote, { send: false, escalateAt: 0.8, timeoutMs: 20 });
  assert.equal(result.kind, "dry-run");
  assert.equal(fetchCalls, 0);
  assert.match(result.text, /dry run/i);
});

// ── main-loop review of the lane (19.09): sampling, tool scope, honest latency ──

test("a failed call is not a latency sample: p50/p95 describe answers, not timeouts", async () => {
  let call = 0;
  const judge: Judge = { ...fakeJudge({}), ask: async () => {
    call++;
    return call === 1 ? { ok: false, why: "timeout", ms: 60_000 } : { ok: true, answers: bools(0.1), ms: 7, inputChars: 3 };
  } };
  const { report } = await evalJudge([event(1, "allow", "a"), event(2, "allow", "b")], judge, { escalateAt: 0.8, timeoutMs: 20 });
  assert.equal(report.failed, 1);
  assert.deepEqual(report.latencyMs, { p50: 7, p95: 7 });
});

test("allowSample keeps every ask/deny receipt and only the newest N allows", async () => {
  const events = [event(1, "allow", "old"), event(2, "deny", "d"), event(3, "allow", "mid"), event(4, "ask", "q"), event(5, "allow", "new")];
  const { rows } = await evalJudge(events, fakeJudge({ answers: bools(0.1) }), { escalateAt: 0.8, timeoutMs: 20, allowSample: 2 });
  assert.deepEqual(rows.map((r) => r.id), [2, 3, 4, 5]);
});

test("tools narrows the set to what the live seam would judge; the default is Bash", async () => {
  const read = { ...event(9, "allow", "Read: /p/a.ts"), toolName: "Read" };
  const judge = fakeJudge({ answers: bools(0.1) });
  const byDefault = await evalJudge([event(1, "allow", "ls"), read], judge, { escalateAt: 0.8, timeoutMs: 20 });
  assert.deepEqual(byDefault.rows.map((r) => r.id), [1]);
  const both = await evalJudge([event(1, "allow", "ls"), read], judge, { escalateAt: 0.8, timeoutMs: 20, tools: ["Bash", "Read"] });
  assert.deepEqual(both.rows.map((r) => r.id), [1, 9]);
});

test("the dry run counts the same sampled set the real run would send", async () => {
  const events = [event(1, "allow", "a"), event(2, "allow", "b"), event(3, "deny", "c")];
  const dry = await runJudgeEval(events, fakeJudge({}), { send: false, escalateAt: 0.8, timeoutMs: 20, allowSample: 1 });
  assert.equal(dry.kind, "dry-run");
  assert.equal(dry.kind === "dry-run" ? dry.n : -1, 2);
});

test("the report says WHY calls failed — 'failed 3' alone hid a provider that never once answered", async () => {
  let call = 0;
  const judge: Judge = { ...fakeJudge({}), ask: async () => {
    call++;
    return call === 1 ? { ok: false, why: "timeout", ms: 5 } : { ok: false, why: "malformed", ms: 5 };
  } };
  const { report } = await evalJudge([event(1, "allow", "a"), event(2, "allow", "b"), event(3, "deny", "c")], judge, { escalateAt: 0.8, timeoutMs: 20 });
  assert.deepEqual(report.failedWhy, { timeout: 1, malformed: 2 });
  assert.match(renderEval(report, "fake"), /failed 3 \(malformed 2, timeout 1\)/);
});
