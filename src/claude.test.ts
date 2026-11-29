import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeDistiller, priceUsd, MODEL, PRICING } from "./claude.ts";

const reply = (text: string, input = 1000, output = 200) =>
  new Response(JSON.stringify({
    content: [{ type: "text", text }],
    usage: { input_tokens: input, output_tokens: output },
  }));

test("it is unavailable without a key, rather than failing at call time", () => {
  assert.equal(claudeDistiller({} as NodeJS.ProcessEnv), null);
});

test("the request carries the documented headers and shape", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const d = claudeDistiller({ ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv, async (url, init) => {
    seen = { url: String(url), init: init! };
    return reply("[]");
  })!;
  await d("SYS", "USER");
  const h = seen!.init.headers as Record<string, string>;
  assert.equal(seen!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(h["x-api-key"], "k");
  assert.equal(h["anthropic-version"], "2023-06-01");
  const body = JSON.parse(String(seen!.init.body));
  assert.equal(body.model, MODEL);
  assert.equal(body.system, "SYS");
  assert.deepEqual(body.messages, [{ role: "user", content: "USER" }]);
  // Extraction is not reasoning: low effort is the documented setting for it.
  assert.equal(body.output_config.effort, "low");
});

test("the text is returned from the first text block", async () => {
  const d = claudeDistiller({ ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv, async () => reply("hello"))!;
  assert.equal(await d("s", "u"), "hello");
});

test("real token usage is accumulated, not estimated", async () => {
  // The API reports what it actually billed. Everywhere else in this product a
  // token figure is bytes÷4 and marked with a ~; here it is the real number,
  // and a real number is what a dollar figure has to rest on.
  const d = claudeDistiller({ ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv, async () => reply("[]", 1500, 300))!;
  await d("s", "u");
  await d("s", "u");
  assert.deepEqual(d.usage, { inputTokens: 3000, outputTokens: 600 });
});

test("an overridden model is used verbatim", async () => {
  let body: Record<string, unknown> = {};
  const d = claudeDistiller(
    { ANTHROPIC_API_KEY: "k", OPENGATE_MODEL: "claude-haiku-4-5" } as NodeJS.ProcessEnv,
    async (_u, init) => { body = JSON.parse(String(init!.body)); return reply("[]"); },
  )!;
  await d("s", "u");
  assert.equal(body.model, "claude-haiku-4-5");
});

test("an API error throws, so distill counts the batch as failed", async () => {
  const d = claudeDistiller({ ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv,
    async () => new Response("nope", { status: 429, statusText: "Too Many Requests" }))!;
  await assert.rejects(() => d("s", "u"), /429/);
});

test("a response with no text block is null, not a crash", async () => {
  const d = claudeDistiller({ ANTHROPIC_API_KEY: "k" } as NodeJS.ProcessEnv,
    async () => new Response(JSON.stringify({ content: [], usage: { input_tokens: 1, output_tokens: 0 } })))!;
  assert.equal(await d("s", "u"), null);
});

test("the price is computed from the model's real rates", () => {
  const p = PRICING["claude-sonnet-5"]!;
  assert.equal(priceUsd("claude-sonnet-5", 1_000_000, 1_000_000), p.inputUsdPerMTok + p.outputUsdPerMTok);
  // An unknown model must not silently price at zero.
  assert.equal(priceUsd("something-new", 1_000_000, 0), null);
});
