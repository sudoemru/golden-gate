import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import test from "node:test";
import { RecordRefused, openRecord, recordHash, recordSignatureValid, sealRecord } from "./sync-record.ts";

test("brain records encrypt, sign, and bind header fields as AAD", () => {
  const signing = generateKeyPairSync("ed25519");
  const key = randomBytes(32);
  const body = { ops: [{ type: "NoteAdded", content: "known secret" }], events: [] };
  const record = sealRecord({ device: "deadbeef", seq: 1, prev: null, epoch: 1, layer: "brain" }, body, key, signing.privateKey);
  const wire = JSON.stringify(record);
  assert.equal(wire.includes("known secret"), false);
  assert.deepEqual(openRecord(record, key, signing.publicKey, { epoch: 1, prev: null }), body);
  assert.match(recordHash(record), /^[a-f0-9]{64}$/);

  assert.throws(() => openRecord({ ...record, seq: 2 }, key, signing.publicKey, { epoch: 1, prev: null }), /signature/);
  assert.throws(() => openRecord(record, key, signing.publicKey, { epoch: 2, prev: null }), /epoch/);
});

test("record chain rejects a wrong predecessor", () => {
  const signing = generateKeyPairSync("ed25519");
  const key = randomBytes(32);
  const first = sealRecord({ device: "01234567", seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, key, signing.privateKey);
  const second = sealRecord({ device: "01234567", seq: 2, prev: recordHash(first), epoch: 1, layer: "brain" }, { ops: [], events: [] }, key, signing.privateKey);
  assert.throws(() => openRecord(second, key, signing.publicKey, { epoch: 1, prev: "0".repeat(64) }), /predecessor/);
});

test("ledger-layer records gzip the body before encryption, and refuse a decompression bomb (S3)", async () => {
  const { gzipSync } = await import("node:zlib");
  const { createCipheriv, sign } = await import("node:crypto");
  const signing = generateKeyPairSync("ed25519");
  const key = randomBytes(32);
  const events = Array.from({ length: 400 }, (_, i) => ({ ref: { device: "01234567", id: i + 1 }, eventType: "PostToolUse", payload: { command: "npm test", output: "ok ".repeat(40) } }));
  const body = { ops: [], events };
  const ledger = sealRecord({ device: "01234567", seq: 1, prev: null, epoch: 1, layer: "ledger" }, body, key, signing.privateKey);
  const brain = sealRecord({ device: "01234567", seq: 1, prev: null, epoch: 1, layer: "brain" }, body, key, signing.privateKey);
  assert.ok(ledger.ciphertext.length * 5 < brain.ciphertext.length, `gzip should shrink a repetitive batch (${ledger.ciphertext.length} vs ${brain.ciphertext.length})`);
  assert.deepEqual(openRecord(ledger, key, signing.publicKey, { epoch: 1, prev: null, layer: "ledger" }), body);

  // A genuine signer that packs a bomb is still refused: the inflate is capped.
  const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1, 0x20));
  const nonce = randomBytes(12);
  const header = { v: 1 as const, device: "01234567", seq: 2, prev: null, epoch: 1, layer: "ledger" as const, nonce: nonce.toString("base64") };
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`${header.device}|${header.seq}|${header.epoch}|${header.layer}`));
  const ciphertext = Buffer.concat([cipher.update(bomb), cipher.final(), cipher.getAuthTag()]).toString("base64");
  const signed = Buffer.concat([Buffer.from(JSON.stringify(header)), Buffer.from(ciphertext, "base64")]);
  const record = { ...header, ciphertext, sig: sign(null, signed, signing.privateKey).toString("base64") };
  assert.throws(() => openRecord(record, key, signing.publicKey, { epoch: 1, prev: null, layer: "ledger" }), /malformed|too large/);
});

test("S2: a record under another key is refused for its key, not as malformed; keys records are a layer", () => {
  const signing = generateKeyPairSync("ed25519");
  const key = randomBytes(32);
  const record = sealRecord({ device: "0badcafe", seq: 1, prev: null, epoch: 1, layer: "keys" }, { ops: [], events: [] }, key, signing.privateKey);
  assert.deepEqual(openRecord(record, key, signing.publicKey, { epoch: 1, prev: null, layer: "keys" }), { ops: [], events: [] });
  assert.throws(() => openRecord(record, randomBytes(32), signing.publicKey, { epoch: 1, prev: null }), (err: unknown) => err instanceof RecordRefused && err.reason === "key");
  assert.throws(() => openRecord(record, key, signing.publicKey, { epoch: 1, prev: null, layer: "brain" }), (err: unknown) => err instanceof RecordRefused && err.reason === "layer");
});

test("S2: a signature can be checked without any key; a forged or garbled record fails it", () => {
  const signing = generateKeyPairSync("ed25519");
  const record = sealRecord({ device: "0badcafe", seq: 2, prev: "a".repeat(64), epoch: 3, layer: "brain" }, { ops: [], events: [] }, randomBytes(32), signing.privateKey);
  assert.equal(recordSignatureValid(record, signing.publicKey), true);
  assert.equal(recordSignatureValid({ ...record, epoch: 4 }, signing.publicKey), false);
  assert.equal(recordSignatureValid(record, generateKeyPairSync("ed25519").publicKey), false);
  assert.equal(recordSignatureValid({ ...record, sig: 7 } as never, signing.publicKey), false);
  assert.equal(recordSignatureValid({ ...record, layer: "nope" } as never, signing.publicKey), false);
});
