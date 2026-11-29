import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeJudge, type Judge, type Question } from "./judge.ts";
import { rerank, RERANK_MIN, RERANK_POOL, RERANK_TIMEOUT_MS, sanitizeRerank } from "./recall-rerank.ts";
import type { Recalled } from "./recall.ts";

const fact = (id: number, content: string): Recalled => ({ id, kind: "fact", content, confidence: 0.8, sources: [id], stale: false });
const pool = [fact(1, "mini-slots are ten minutes long"), fact(2, "sync-public refuses any reference to a private path"), fact(3, "the ledger is hash chained")];

/** A judge that answers each question from a table keyed by fact id. */
const judgeFrom = (p: Record<number, number>, seen?: { state?: string; questions?: Question[] }): Judge => ({
  ...fakeJudge({}),
  ask: async (state, questions) => {
    if (seen) { seen.state = state; seen.questions = questions; }
    return { ok: true, ms: 5, inputChars: state.length,
      answers: questions.map((q) => ({ id: q.id, type: "bool" as const, p: p[Number(q.id.slice(1))] ?? 0 })) };
  },
});

test("the judge's order replaces the lexical one, and a fact it rejects is dropped", async () => {
  const r = await rerank("how does sync-public decide what to block", pool, judgeFrom({ 1: 0.05, 2: 0.95, 3: 0.6 }), 1500);
  assert.equal(r.used, true);
  assert.deepEqual(r.facts.map((f) => f.id), [2, 3]);
  assert.ok(RERANK_MIN > 0.05 && RERANK_MIN <= 0.6);
});

test("ONE call carries every candidate: the question is the state, each fact is a yes/no question", async () => {
  const seen: { state?: string; questions?: Question[] } = {};
  await rerank("how does sync-public decide what to block", pool, judgeFrom({}, seen), 1500);
  assert.match(seen.state ?? "", /how does sync-public decide what to block/);
  assert.deepEqual(seen.questions?.map((q) => q.id), ["f1", "f2", "f3"]);
  assert.ok(seen.questions?.every((q) => q.type === "bool"));
  assert.match(seen.questions?.[1]?.text ?? "", /refuses any reference to a private path/);
});

test("a judge that fails, times out or is unavailable leaves the lexical order exactly as it was", async () => {
  for (const why of ["timeout", "error", "malformed", "unavailable"] as const) {
    const r = await rerank("q", pool, fakeJudge({ fail: why }), 1500);
    assert.equal(r.used, false);
    assert.equal(r.why, why);
    assert.deepEqual(r.facts.map((f) => f.id), [1, 2, 3]);
  }
  const off: Judge = { ...fakeJudge({}), available: () => false };
  assert.deepEqual((await rerank("q", pool, off, 1500)).facts.map((f) => f.id), [1, 2, 3]);
});

test("a judge that throws or never answers cannot break or hang recall", async () => {
  const throws: Judge = { ...fakeJudge({}), ask: async () => { throw new Error("boom"); } };
  assert.equal((await rerank("q", pool, throws, 1500)).used, false);
  const hung: Judge = { ...fakeJudge({}), ask: () => new Promise(() => {}) };
  const started = Date.now();
  const r = await rerank("q", pool, hung, 30);
  assert.ok(Date.now() - started < 2000);
  assert.equal(r.why, "timeout");
  assert.deepEqual(r.facts.map((f) => f.id), [1, 2, 3]);
});

test("a judge that rejects everything does not empty the answer: the top lexical fact survives", async () => {
  // Agreement between two weak signals beats silence from one of them. Returning
  // nothing because a classifier said so would make recall worse than it is today.
  const r = await rerank("q", pool, judgeFrom({ 1: 0.1, 2: 0.2, 3: 0.1 }), 1500);
  assert.equal(r.used, true);
  assert.deepEqual(r.facts.map((f) => f.id), [1]);
});

test("nothing to rank is nothing to ask; the pool is bounded; text with a critical finding is never sent", async () => {
  let calls = 0;
  const counting: Judge = { ...fakeJudge({}), ask: async (s, q) => { calls++; return judgeFrom({}).ask(s, q, 0); } };
  assert.deepEqual((await rerank("q", [], counting, 1500)).facts, []);
  assert.deepEqual((await rerank("q", [pool[0]!], counting, 1500)).facts.map((f) => f.id), [1]);
  assert.equal(calls, 0, "one candidate needs no ranking");

  const many = Array.from({ length: RERANK_POOL + 5 }, (_, i) => fact(i + 1, `fact number ${i + 1}`));
  const seen: { questions?: Question[] } = {};
  await rerank("q", many, judgeFrom({}, seen), 1500);
  assert.equal(seen.questions?.length, RERANK_POOL);

  const key = "sk-ant-api03-" + "R".repeat(40);
  const tainted = [fact(1, `seen in a log line: ${key}`), fact(2, "harmless")];
  const before = calls;
  const r = await rerank("q", tainted, counting, 1500);
  assert.equal(calls, before);
  assert.equal(r.why, "critical-finding");
});

test("sanitizeRerank: a broken config is no reranker, never a crash; the timeout is clamped", () => {
  assert.equal(sanitizeRerank(undefined), undefined);
  assert.equal(sanitizeRerank({ provider: "gpt" }), undefined);
  assert.deepEqual(sanitizeRerank({ provider: "jev" }), { provider: "jev", timeoutMs: RERANK_TIMEOUT_MS });
  assert.deepEqual(sanitizeRerank({ provider: "ollama", model: "m", timeoutMs: 999_999, keyEnv: "not a name" }),
    { provider: "ollama", model: "m", timeoutMs: 5000 });
  assert.deepEqual(sanitizeRerank({ provider: "jev", keyEnv: "MY_KEY", timeoutMs: -4 }),
    { provider: "jev", keyEnv: "MY_KEY", timeoutMs: RERANK_TIMEOUT_MS });
});

test("the rerank key may be a keychain reference", () => {
  assert.equal(sanitizeRerank({ provider: "jev", keyEnv: "vault:OPENROUTER_API_KEY" })?.keyEnv, "vault:OPENROUTER_API_KEY");
});
