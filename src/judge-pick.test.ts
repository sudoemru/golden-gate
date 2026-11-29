import { test } from "node:test";
import assert from "node:assert/strict";
import { pickJudge, remoteConsent } from "./judge-pick.ts";

const ctx = (o: { consent?: boolean; key?: string; model?: string } = {}) => ({
  remoteConsent: o.consent ?? false,
  jevKey: () => o.key,
  ollamaModel: async () => o.model,
});

test("auto: Jev when its key exists and remote use is consented, else the local model, else the model-free order", async () => {
  assert.equal((await pickJudge("auto", ctx({ consent: true, key: "k", model: "qwen3:14b" }))).provider, "jev");
  assert.equal((await pickJudge("auto", ctx({ consent: true, model: "qwen3:14b" }))).provider, "ollama", "no key: the local model");
  const noConsent = await pickJudge("auto", ctx({ key: "k", model: "qwen3:14b" }));
  assert.equal(noConsent.provider, "ollama", "a key alone is not consent to send item text out");
  assert.match(noConsent.why, /not consented/);
  const none = await pickJudge("auto", ctx({ consent: true }));
  assert.equal(none.judge, null);
  assert.equal(none.provider, null);
  assert.match(none.why, /no Jev key and no local chat model/);
});

test("an explicit provider is that provider or nothing — never a silent substitute", async () => {
  assert.equal((await pickJudge("ollama", ctx({ model: "qwen3:8b" }))).judge?.name, "ollama:qwen3:8b");
  const noModel = await pickJudge("ollama", ctx({ key: "k", consent: true }));
  assert.equal(noModel.judge, null, "asked for local, the key does not stand in");
  assert.match(noModel.why, /no local chat model/);
  const jev = await pickJudge("jev", ctx({ key: "k" }));
  assert.equal(jev.judge, null);
  assert.match(jev.why, /not consented/);
  assert.equal((await pickJudge("jev", ctx({ key: "k", consent: true }))).provider, "jev");
});

test("remote consent: the home policy's triage.judge ('auto' or 'jev'), or --send on this run", () => {
  assert.equal(remoteConsent({ version: 1, default: "allow", rules: [] }, false), false);
  assert.equal(remoteConsent({ version: 1, default: "allow", rules: [], triage: { judge: "auto" } } as never, false), true);
  assert.equal(remoteConsent({ version: 1, default: "allow", rules: [], triage: { judge: "local" } } as never, false), false);
  assert.equal(remoteConsent({ version: 1, default: "allow", rules: [] }, true), true);
});
