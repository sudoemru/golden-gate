import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ENC_PREFIX, KeyError, isSealed, keyFromEnv, parseKey, seal, unseal } from "./crypto.ts";

test("parseKey accepts 64 hex characters as a 32-byte key", () => {
  const hex = "a".repeat(64);
  const key = parseKey(hex);
  assert.equal(key.length, 32);
  assert.equal(key.toString("hex"), hex);
});

test("parseKey accepts a 32-byte base64 string", () => {
  const raw = randomBytes(32);
  const key = parseKey(raw.toString("base64"));
  assert.equal(key.length, 32);
  assert.ok(key.equals(raw));
});

test("parseKey rejects the wrong length or shape", () => {
  assert.throws(() => parseKey("too-short"), KeyError);
  assert.throws(() => parseKey(randomBytes(10).toString("base64")), KeyError);
  assert.throws(() => parseKey(""), KeyError);
  assert.throws(() => parseKey("g".repeat(64)), KeyError); // not hex, not valid base64 length either
});

test("keyFromEnv returns null when OPENGATE_KEY is unset, without throwing", () => {
  assert.equal(keyFromEnv({}), null);
  assert.equal(keyFromEnv({ OPENGATE_KEY: "" }), null);
});

test("keyFromEnv parses a valid key from the environment", () => {
  const key = keyFromEnv({ OPENGATE_KEY: "b".repeat(64) });
  assert.ok(key);
  assert.equal(key!.length, 32);
});

test("keyFromEnv throws KeyError for a malformed key", () => {
  assert.throws(() => keyFromEnv({ OPENGATE_KEY: "not-a-key" }), KeyError);
});

test("seal/unseal roundtrip returns the original plaintext", () => {
  const key = randomBytes(32);
  const plaintext = JSON.stringify({ tool_input: { command: "ls -la" } });
  const sealed = seal(key, plaintext, "session-1");
  assert.ok(sealed.startsWith(ENC_PREFIX));
  assert.equal(unseal(key, sealed, "session-1"), plaintext);
});

test("isSealed recognises only the enc:v1: prefix", () => {
  const key = randomBytes(32);
  const sealed = seal(key, "{}", "s");
  assert.equal(isSealed(sealed), true);
  assert.equal(isSealed("{}"), false);
  assert.equal(isSealed(null), false);
  assert.equal(isSealed("enc:v2:x:y:z"), false);
});

test("unseal fails when the AAD (session id) does not match", () => {
  const key = randomBytes(32);
  const sealed = seal(key, "{}", "session-a");
  assert.throws(() => unseal(key, sealed, "session-b"));
});

test("unseal fails with the wrong key", () => {
  const key = randomBytes(32);
  const wrongKey = randomBytes(32);
  const sealed = seal(key, "{}", "s");
  assert.throws(() => unseal(wrongKey, sealed, "s"));
});

test("unseal rejects a malformed sealed value", () => {
  const key = randomBytes(32);
  assert.throws(() => unseal(key, "enc:v1:not-enough-parts", "s"));
});
