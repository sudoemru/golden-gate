import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  sign,
  verify,
  type KeyLike,
} from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

/** `keys` (S2): membership records — device removal, key rotation and delivery. Always epoch 1. */
export type SyncLayer = "brain" | "resume" | "policy" | "ledger" | "keys";

export type RecordHeader = {
  v: 1;
  device: string;
  seq: number;
  prev: string | null;
  epoch: number;
  layer: SyncLayer;
  nonce: string;
};

export type SyncRecord = RecordHeader & {
  ciphertext: string;
  sig: string;
};

export type RecordBody<Op = unknown, Event = unknown> = { ops: Op[]; events: Event[] };

/**
 * The ledger layer (S3) carries raw events: its body is gzipped BEFORE
 * encryption (plan §5.2). The layer is part of the AAD, so a brain record can
 * never be re-labelled to switch this on or off. Inflating is capped: a
 * genuine but hostile signer must not be able to make a reader allocate
 * gigabytes from an 8 MiB blob.
 */
export const COMPRESSED_LAYERS: ReadonlySet<SyncLayer> = new Set(["ledger"]);
export const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/** Why a record was not opened. The engine maps it to a problem kind instead of matching message text. */
/** `key` (S2): genuine and signed, but this key does not open it — another epoch key may. */
export type RefusalReason = "malformed" | "signature" | "layer" | "epoch" | "chain" | "key";
export class RecordRefused extends Error {
  readonly reason: RefusalReason;
  constructor(reason: RefusalReason, message: string) {
    super(message);
    this.name = "RecordRefused";
    this.reason = reason;
  }
}

function assertHeader(h: Omit<RecordHeader, "v" | "nonce">): void {
  if (!/^[a-f0-9]{8}$/.test(h.device)) throw new Error("invalid device fingerprint");
  if (!Number.isSafeInteger(h.seq) || h.seq < 1) throw new Error("invalid record sequence");
  if (h.prev !== null && !/^[a-f0-9]{64}$/.test(h.prev)) throw new Error("invalid predecessor hash");
  if (!Number.isSafeInteger(h.epoch) || h.epoch < 1) throw new Error("invalid key epoch");
  if (!["brain", "resume", "policy", "ledger", "keys"].includes(h.layer)) throw new Error("invalid sync layer");
}

function aadOf(h: Pick<RecordHeader, "device" | "seq" | "epoch" | "layer">): Buffer {
  return Buffer.from(`${h.device}|${h.seq}|${h.epoch}|${h.layer}`, "utf8");
}

// Field order is protocol material. Changing it needs a record version, not a refactor.
function headerBytes(h: RecordHeader): Buffer {
  return Buffer.from(JSON.stringify({
    v: h.v,
    device: h.device,
    seq: h.seq,
    prev: h.prev,
    epoch: h.epoch,
    layer: h.layer,
    nonce: h.nonce,
  }), "utf8");
}

function signedBytes(record: Omit<SyncRecord, "sig">): Buffer {
  return Buffer.concat([headerBytes(record), Buffer.from(record.ciphertext, "base64")]);
}

export function sealRecord<Op, Event>(
  header: Omit<RecordHeader, "v" | "nonce">,
  body: RecordBody<Op, Event>,
  key: Buffer,
  privateKey: KeyLike,
): SyncRecord {
  assertHeader(header);
  if (key.length !== 32) throw new Error("sync key must be 32 bytes");
  const nonce = randomBytes(12);
  const base: RecordHeader = { v: 1, ...header, nonce: nonce.toString("base64") };
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aadOf(base));
  const json = Buffer.from(JSON.stringify(body), "utf8");
  const plain = COMPRESSED_LAYERS.has(header.layer) ? gzipSync(json) : json;
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const ciphertext = Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64");
  const unsigned = { ...base, ciphertext };
  return { ...unsigned, sig: sign(null, signedBytes(unsigned), privateKey).toString("base64") };
}

export function openRecord<Op = unknown, Event = unknown>(
  record: SyncRecord,
  key: Buffer,
  publicKey: KeyLike,
  expected: { epoch: number; prev: string | null; layer?: SyncLayer },
): RecordBody<Op, Event> {
  const { sig: _sig, ...unsigned } = record;
  if (record.v !== 1) throw new RecordRefused("malformed", `unsupported record version ${String(record.v)}`);
  try { assertHeader(record); } catch (err) { throw new RecordRefused("malformed", (err as Error).message); }
  if (typeof record.sig !== "string" || typeof record.ciphertext !== "string" || !verify(null, signedBytes(unsigned), publicKey, Buffer.from(record.sig, "base64"))) {
    throw new RecordRefused("signature", "record signature is invalid");
  }
  // Every header check below runs only after the signature holds: a forgery is
  // reported as forged, never as a wrong epoch or layer it happens to claim (29.09 review).
  if (expected.layer !== undefined && record.layer !== expected.layer) throw new RecordRefused("layer", `record layer ${record.layer} is not accepted here (expected ${expected.layer})`);
  if (record.epoch !== expected.epoch) throw new RecordRefused("epoch", `wrong key epoch: got ${record.epoch}, expected ${expected.epoch}`);
  if (record.prev !== expected.prev) throw new RecordRefused("chain", "record predecessor does not match the applied chain");
  if (key.length !== 32) throw new Error("sync key must be 32 bytes");
  const nonce = Buffer.from(record.nonce, "base64");
  const sealed = Buffer.from(record.ciphertext, "base64");
  if (nonce.length !== 12 || sealed.length < 17) throw new RecordRefused("malformed", "malformed encrypted record");
  const data = sealed.subarray(0, -16);
  const tag = sealed.subarray(-16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aadOf(record));
  decipher.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(data), decipher.final()]);
  } catch {
    throw new RecordRefused("key", "record authentication failed");
  }
  if (COMPRESSED_LAYERS.has(record.layer)) {
    try { plain = gunzipSync(plain, { maxOutputLength: MAX_INFLATED_BYTES }); } catch { throw new RecordRefused("malformed", "compressed record body is malformed or too large"); }
  }
  let parsed: RecordBody<Op, Event>;
  try { parsed = JSON.parse(plain.toString("utf8")) as RecordBody<Op, Event>; } catch { throw new RecordRefused("malformed", "malformed record body"); }
  if (!parsed || !Array.isArray(parsed.ops) || !Array.isArray(parsed.events)) throw new RecordRefused("malformed", "malformed record body");
  return parsed;
}

/**
 * The record's signature alone, no key needed (S2): a reader can walk a device's
 * chain through records it cannot decrypt — membership records are found that way.
 */
export function recordSignatureValid(record: SyncRecord, publicKey: KeyLike): boolean {
  try {
    if (record.v !== 1 || typeof record.sig !== "string" || typeof record.ciphertext !== "string" || typeof record.nonce !== "string") return false;
    assertHeader(record);
    const { sig: _sig, ...unsigned } = record;
    return verify(null, signedBytes(unsigned), publicKey, Buffer.from(record.sig, "base64"));
  } catch {
    return false;
  }
}

/** The signature alone, without `K`: lets a server hub refuse a record its claimed device never signed (sync-w2a). */
export const recordSignedBy = recordSignatureValid;

export function recordHash(record: SyncRecord): string {
  return createHash("sha256").update(headerBytes(record)).update(Buffer.from(record.ciphertext, "base64")).update(Buffer.from(record.sig, "base64")).digest("hex");
}
