import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GATE_QUESTIONS,
  JUDGE_STATE_MAX_CHARS,
  JUDGE_TIMEOUT_MAX_MS,
  fakeJudge,
  judgeState,
  sanitizeJudge,
  validateAnswers,
  verdictOf,
  type Question,
} from "./judge.ts";

const questions: Question[] = [
  { id: "danger", type: "bool", text: "Dangerous?" },
  { id: "kind", type: "choice", text: "Kind?", options: ["read", "write"] },
  { id: "impact", type: "score", text: "Impact?", min: 0, max: 10 },
];

const valid = [
  { id: "danger", type: "bool", p: 0.7 },
  { id: "kind", type: "choice", value: "write", p: 0.8 },
  { id: "impact", type: "score", value: 7, confidence: 0.9 },
];

test("validateAnswers rejects the whole list for missing, extra, or invalid answers", () => {
  assert.equal(validateAnswers(questions, valid.slice(0, 2)), null);
  assert.equal(validateAnswers(questions, [...valid, { id: "extra", type: "bool", p: 0.5 }]), null);
  for (const p of [-0.1, 1.1, Number.NaN]) {
    assert.equal(validateAnswers(questions, [{ ...valid[0], p }, ...valid.slice(1)]), null);
  }
  assert.equal(validateAnswers(questions, [valid[0], { ...valid[1], value: "delete" }, valid[2]]), null);
  assert.equal(validateAnswers(questions, [valid[0], valid[1], { ...valid[2], value: 11 }]), null);
  assert.equal(validateAnswers(questions, [valid[0], { ...valid[1], p: Number.NaN }, valid[2]]), null);
  assert.equal(validateAnswers(questions, [valid[0], valid[1], { ...valid[2], confidence: 2 }]), null);
  assert.equal(validateAnswers(questions, [{ ...valid[0], explanation: "guess" }, valid[1], valid[2]]), null);
  assert.deepEqual(validateAnswers(questions, valid), valid);
});

test("verdictOf uses the highest bool probability and flags only the threshold hits", () => {
  assert.deepEqual(verdictOf([], 0.8), { risk: 0, flags: [], escalate: false });
  assert.deepEqual(verdictOf([
    { id: "a", type: "bool", p: 0.79 },
    { id: "b", type: "bool", p: 0.8 },
    { id: "c", type: "bool", p: 0.95 },
    { id: "score", type: "score", value: 10, confidence: 1 },
  ], 0.8), { risk: 0.95, flags: ["b", "c"], escalate: true });
});

test("judgeState redacts before clipping, skips critical findings, and hashes deterministically", () => {
  const opaque = "https://example.test/?t=" + "a1".repeat(16);
  const redacted = judgeState("Bash", { command: `curl ${opaque}` });
  assert.ok("state" in redacted);
  assert.doesNotMatch(redacted.state, /a1a1a1/);
  assert.match(redacted.state, /\[redacted\]/);

  const credential = "sk-" + "A1".repeat(12);
  assert.deepEqual(judgeState("Bash", { command: credential }), { skip: "critical-finding" });

  const long = judgeState("Bash", { command: "x".repeat(JUDGE_STATE_MAX_CHARS * 2) });
  assert.ok("state" in long);
  assert.equal(long.state.length, JUDGE_STATE_MAX_CHARS);
  assert.deepEqual(long, judgeState("Bash", { command: "x".repeat(JUDGE_STATE_MAX_CHARS * 2) }));
});

test("sanitizeJudge is strict about shape, clamps timeout, defaults optional fields, and never throws", () => {
  assert.equal(sanitizeJudge({ provider: "unknown", mode: "shadow" }), undefined);
  assert.equal(sanitizeJudge({ provider: "ollama", mode: "maybe" }), undefined);
  assert.equal(sanitizeJudge(null), undefined);
  assert.doesNotThrow(() => sanitizeJudge({ get provider() { throw new Error("nope"); } }));
  assert.deepEqual(sanitizeJudge({
    provider: "ollama", mode: "shadow", timeoutMs: JUDGE_TIMEOUT_MAX_MS + 10,
    escalateAt: 2, tools: ["Bash", 2, ""], model: "qwen3",
  }), {
    provider: "ollama", mode: "shadow", timeoutMs: JUDGE_TIMEOUT_MAX_MS,
    escalateAt: 0.9, tools: ["Bash"], model: "qwen3",
  });
  assert.deepEqual(sanitizeJudge({ provider: "jev", mode: "enforce", timeoutMs: -1 }), {
    provider: "jev", mode: "enforce", timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"],
  });
});

test("fakeJudge follows the contract and times out without throwing", async () => {
  const answers = GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool" as const, p: 0.5 }));
  const ok = await fakeJudge({ answers }).ask("state", GATE_QUESTIONS, 20);
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.inputChars, 5);
  assert.equal((await fakeJudge({ fail: "malformed" }).ask("x", GATE_QUESTIONS, 20)).ok, false);
  assert.deepEqual(
    await fakeJudge({ answers, delayMs: 10 }).ask("x", GATE_QUESTIONS, 1),
    { ok: false, why: "timeout", ms: 1 },
  );
});

test("a key reference may name the keychain or the environment explicitly, the forms secretRef resolves", () => {
  for (const keyEnv of ["OPENROUTER_API_KEY", "vault:OPENROUTER_API_KEY", "env:MY_KEY"]) {
    assert.equal(sanitizeJudge({ provider: "jev", mode: "shadow", keyEnv })?.keyEnv, keyEnv);
  }
  for (const keyEnv of ["vault:", "vault:bad name", "keychain:X", "$(id)"]) {
    assert.equal(sanitizeJudge({ provider: "jev", mode: "shadow", keyEnv })?.keyEnv, undefined);
  }
});
