import { test } from "node:test";
import assert from "node:assert/strict";
import { GATE_QUESTIONS } from "./judge.ts";
import { ollamaJudge } from "./judge-ollama.ts";

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

const answers = GATE_QUESTIONS.map((q, i) => ({ id: q.id, type: "bool", p: 0.2 + i * 0.1 }));

test("ollamaJudge sends a question-derived JSON schema, disables thinking, and validates the answer", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    return json({ message: { content: JSON.stringify(answers) } });
  };
  const judge = ollamaJudge({ host: "http://ollama.test/", model: "qwen3", fetchImpl });
  const result = await judge.ask("state", GATE_QUESTIONS, 100);
  assert.equal(result.ok, true);
  assert.equal(calls[0]!.url, "http://ollama.test/api/chat");
  assert.equal(calls[0]!.body.model, "qwen3");
  assert.equal(typeof calls[0]!.body.format, "object");
  assert.match(JSON.stringify(calls[0]!.body.messages), /\/no_think/);
  assert.deepEqual(result.ok && result.answers, answers);
});

test("ollamaJudge maps malformed, network, and abort failures without throwing", async () => {
  const malformed = ollamaJudge({ model: "q", fetchImpl: async () => json({ message: { content: "{" } }) });
  assert.equal((await malformed.ask("x", GATE_QUESTIONS, 20)).ok, false);
  assert.equal((await malformed.ask("x", GATE_QUESTIONS, 20) as { why?: string }).why, "malformed");

  const broken = ollamaJudge({ model: "q", fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal((await broken.ask("x", GATE_QUESTIONS, 20) as { why?: string }).why, "error");

  const aborted = ollamaJudge({ model: "q", fetchImpl: async (_url, init) => {
    await new Promise<void>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true }));
    return json({});
  } });
  assert.equal((await aborted.ask("x", GATE_QUESTIONS, 1) as { why?: string }).why, "timeout");
});

test("ollamaJudge is unavailable without a detected model and makes no request", async () => {
  let calls = 0;
  const judge = ollamaJudge({ fetchImpl: async () => { calls++; return json({}); } });
  assert.equal(judge.available(), false);
  assert.equal((await judge.ask("x", GATE_QUESTIONS, 20) as { why?: string }).why, "unavailable");
  assert.equal(calls, 0);
});

test("the request turns model reasoning off — measured: qwen3 otherwise leaks it into content and every answer is malformed", async () => {
  let body: Record<string, unknown> = {};
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ message: { content: "[]" } }), { status: 200 });
  }) as unknown as typeof fetch;
  await ollamaJudge({ model: "m", fetchImpl }).ask("state", [], 1000);
  assert.equal(body.think, false);
});
