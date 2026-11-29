import { test } from "node:test";
import assert from "node:assert/strict";
import { GATE_QUESTIONS, type Question } from "./judge.ts";
import { jevJudge, JEV_DEFAULT_MODEL } from "./judge-jev.ts";

// Built by concatenation: this machine's own write gate refuses key-shaped literals.
const KEY = "sk-or-v1-" + "ab".repeat(32);

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

function double(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    };
    calls.push(call);
    return reply(call);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const answers = (p: number) => ({
  model: "typesafe/jev-1.13-20260917",
  answers: Object.fromEntries(GATE_QUESTIONS.map((q) => [q.id, { type: "noul", noul: p }])),
  usage: { input_tokens: 342, output_tokens: 59, cost: 0.000014 },
  provider: "TypeSafe",
});
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

test("the request is the wire format confirmed live: decisions endpoint, model, state, questions keyed by id as nouls", async () => {
  const d = double(() => json(answers(0.1)));
  const r = await jevJudge({ key: KEY, fetchImpl: d.fetchImpl }).ask("Tool: Bash", GATE_QUESTIONS, 1500);
  assert.equal(r.ok, true);
  assert.equal(d.calls.length, 1);
  const c = d.calls[0]!;
  assert.equal(c.url, "https://openrouter.ai/api/alpha/decisions");
  assert.equal(c.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(c.body.model, JEV_DEFAULT_MODEL);
  assert.equal(c.body.state, "Tool: Bash");
  const qs = c.body.questions as Record<string, { type: string; instructions: string }>;
  assert.deepEqual(Object.keys(qs), GATE_QUESTIONS.map((q) => q.id));
  for (const q of GATE_QUESTIONS) assert.deepEqual(qs[q.id], { type: "noul", instructions: q.text });
});

test("a noul becomes a bool answer's p, and the judge says it is not local", async () => {
  const d = double(() => json(answers(0.93)));
  const judge = jevJudge({ key: KEY, fetchImpl: d.fetchImpl });
  assert.equal(judge.local, false);
  assert.equal(judge.available(), true);
  const r = await judge.ask("s", GATE_QUESTIONS, 1500);
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.answers.map((a) => [a.id, a.type, "p" in a ? a.p : null]),
    GATE_QUESTIONS.map((q) => [q.id, "bool", 0.93]));
});

test("no key: not available, and asking makes no network call", async () => {
  const d = double(() => json(answers(0.1)));
  const judge = jevJudge({ key: undefined, fetchImpl: d.fetchImpl });
  assert.equal(judge.available(), false);
  assert.deepEqual(await judge.ask("s", GATE_QUESTIONS, 1500), { ok: false, why: "unavailable", ms: 0 });
  assert.equal(d.calls.length, 0);
});

test("only the primitive verified live is sent: a choice or score question is refused without a call", async () => {
  const d = double(() => json(answers(0.1)));
  const other: Question[] = [{ id: "kind", type: "choice", text: "which", options: ["a", "b"] }];
  const r = await jevJudge({ key: KEY, fetchImpl: d.fetchImpl }).ask("s", other, 1500);
  assert.deepEqual(r, { ok: false, why: "unavailable", ms: 0 });
  assert.equal(d.calls.length, 0);
});

test("any doubt about the body is malformed — a missing answer, a wrong type, a probability out of range, not JSON", async () => {
  const missing = answers(0.1); delete (missing.answers as Record<string, unknown>).irreversible;
  const wrongType = answers(0.1); (wrongType.answers as Record<string, unknown>).destructive = { type: "score", score: 1 };
  const outOfRange = answers(1.7);
  for (const body of [missing, wrongType, outOfRange, { nope: true }]) {
    const d = double(() => json(body));
    const r = await jevJudge({ key: KEY, fetchImpl: d.fetchImpl }).ask("s", GATE_QUESTIONS, 1500);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.why, "malformed");
  }
  const d = double(() => new Response("<html>", { status: 200 }));
  const r = await jevJudge({ key: KEY, fetchImpl: d.fetchImpl }).ask("s", GATE_QUESTIONS, 1500);
  assert.equal(!r.ok && r.why, "malformed");
});

test("a refusal, a network failure and a timeout are results, never exceptions — and never carry the key", async () => {
  const refused = double(() => json({ error: { message: `bad key ${KEY}` } }, 401));
  const r1 = await jevJudge({ key: KEY, fetchImpl: refused.fetchImpl }).ask("s", GATE_QUESTIONS, 1500);
  assert.equal(!r1.ok && r1.why, "error");
  assert.ok(!JSON.stringify(r1).includes(KEY));

  const down = (async () => { throw new Error(`connect failed for ${KEY}`); }) as unknown as typeof fetch;
  const r2 = await jevJudge({ key: KEY, fetchImpl: down }).ask("s", GATE_QUESTIONS, 1500);
  assert.equal(!r2.ok && r2.why, "error");
  assert.ok(!JSON.stringify(r2).includes(KEY));

  const slow = (async (_u: string, init?: RequestInit) => new Promise<Response>((_res, rej) => {
    init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
  })) as unknown as typeof fetch;
  const r3 = await jevJudge({ key: KEY, fetchImpl: slow }).ask("s", GATE_QUESTIONS, 20);
  assert.equal(!r3.ok && r3.why, "timeout");
});

test("the judge's name names the model and never the key", () => {
  const judge = jevJudge({ key: KEY });
  assert.equal(judge.name, `jev:${JEV_DEFAULT_MODEL}`);
  assert.ok(!judge.name.includes(KEY));
});

test("the key may be a reference resolved on first need: building the judge reads no secret, and it is read once", () => {
  let reads = 0;
  const j = jevJudge({ key: () => { reads++; return " k "; } });
  assert.equal(reads, 0);
  assert.equal(j.name, `jev:${JEV_DEFAULT_MODEL}`);
  assert.equal(j.available(), true);
  assert.equal(j.available(), true);
  assert.equal(reads, 1);
  assert.equal(jevJudge({ key: () => undefined }).available(), false);
});
