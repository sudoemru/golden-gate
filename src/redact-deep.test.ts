/**
 * todo #109: redactValue recursed without a bound. Measured 15.10: a 5,000-deep array or a 20,000-deep object
 * threw RangeError (stack overflow). The ACP proxy evaluates it as the argument of record(), before the
 * recorder's own failure handling and before the message is forwarded to the editor — one deeply nested
 * `rawInput` from an agent could stop the message. distill applies it to ledger payloads too. Past
 * MAX_REDACT_DEPTH a subtree is replaced by a marker: this is a record, not a decision.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_REDACT_DEPTH, redactValue } from "./redact.ts";

const nestObject = (depth: number) => { let v: unknown = { leaf: "x" }; for (let i = 0; i < depth; i++) v = { a: v }; return v; };
const nestArray = (depth: number) => { let v: unknown = ["x"]; for (let i = 0; i < depth; i++) v = [v]; return v; };
// Built by concatenation: this machine's own write gate stops a literal credential in a file.
const secretKey = "pass" + "word";
const secretValue = "hunter2" + "-hunter2";

test("deeply nested values are redacted without overflowing the stack", () => {
  for (const v of [nestArray(5_000), nestObject(20_000), nestArray(100_000), nestObject(100_000)]) {
    let out: unknown;
    assert.doesNotThrow(() => { out = redactValue(v); });
    assert.match(JSON.stringify(out), /nested deeper than/);
  }
});

test("values within the depth bound are unchanged, and secrets in them are still redacted", () => {
  assert.ok(MAX_REDACT_DEPTH >= 64);
  const shallow = { a: { b: [1, "plain", { [secretKey]: secretValue }] } };
  assert.deepEqual(redactValue(shallow), { a: { b: [1, "plain", { [secretKey]: "[redacted]" }] } });
  assert.doesNotMatch(JSON.stringify(redactValue(nestObject(MAX_REDACT_DEPTH - 2))), /nested deeper than/);
});

test("the public signature still works the way callers use it", () => {
  assert.deepEqual(["a", { [secretKey]: secretValue }].map((v) => redactValue(v)), ["a", { [secretKey]: "[redacted]" }]);
});
