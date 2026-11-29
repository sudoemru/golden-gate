/**
 * At-rest encryption for the ledger's one sensitive column: `events.payload`.
 *
 * The key lives ONLY in `OPENGATE_KEY` (an environment variable) — never on
 * disk, never in a log line. `doctor` may say whether one is set and whether
 * it parses; it must never print the value itself.
 *
 * AES-256-GCM via node:crypto (built in — zero runtime dependencies). The
 * session id is the AAD, so a sealed payload from one session cannot be
 * silently replayed as if it belonged to another.
 *
 * Format stored in the `payload` column: `enc:v1:<iv b64>:<tag b64>:<ct b64>`.
 * The `v1` is a format version, not a key version — a future change to the
 * scheme gets a new prefix rather than an ambiguous one.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const ENC_PREFIX = "enc:v1:";
const ALGO = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;

/** A malformed key or a sealed value that cannot be opened. Never carries the key material. */
export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyError";
  }
}

const HEX_32 = /^[0-9a-fA-F]{64}$/;

/**
 * `OPENGATE_KEY` as 32 raw bytes — 64 hex characters, or base64 that decodes
 * to exactly 32 bytes. Anything else is a configuration mistake, not a
 * reason to fall back to writing the ledger in the clear.
 */
export function parseKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_32.test(trimmed)) return Buffer.from(trimmed, "hex");
  let buf: Buffer;
  try {
    buf = Buffer.from(trimmed, "base64");
  } catch {
    throw new KeyError("OPENGATE_KEY is not valid hex or base64");
  }
  if (buf.length !== KEY_BYTES) {
    throw new KeyError(`OPENGATE_KEY must decode to ${KEY_BYTES} bytes, got ${buf.length}`);
  }
  return buf;
}

/**
 * The key as configured, or `null` when the variable is simply unset — the
 * ordinary, supported "no encryption" state. A key that IS set but does not
 * parse throws `KeyError`, distinguishing "not configured" from "configured
 * wrong" for the caller (the ledger fails the write rather than guessing).
 */
export function keyFromEnv(env: Record<string, string | undefined> = process.env): Buffer | null {
  const raw = env.OPENGATE_KEY;
  if (!raw) return null;
  return parseKey(raw);
}

export function isSealed(value: string | null | undefined): value is string {
  return typeof value === "string" && value.startsWith(ENC_PREFIX);
}

/** Encrypt plaintext for storage. `aad` binds the ciphertext to its session. */
export function seal(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

/**
 * Decrypt a sealed value. Throws `KeyError` on anything that is not a clean
 * open: wrong key, wrong `aad`, corrupt ciphertext, or a malformed envelope.
 * GCM authentication makes "decrypted but wrong" impossible — it is either
 * exactly right or an error, never silently garbled plaintext.
 */
export function unseal(key: Buffer, sealed: string, aad: string): string {
  if (!isSealed(sealed)) throw new KeyError("not a sealed payload");
  const parts = sealed.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new KeyError("malformed sealed payload");
  const [ivB64, tagB64, ctB64] = parts as [string, string, string];
  let iv: Buffer, tag: Buffer, ct: Buffer;
  try {
    iv = Buffer.from(ivB64, "base64");
    tag = Buffer.from(tagB64, "base64");
    ct = Buffer.from(ctB64, "base64");
  } catch {
    throw new KeyError("malformed sealed payload");
  }
  try {
    const decipher = createDecipheriv(ALGO, key, iv);
    decipher.setAuthTag(tag);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch (err) {
    // Wrong key, wrong aad and a corrupt tag all land here — GCM refuses to
    // hand back plaintext it cannot authenticate. Wrapped in KeyError so
    // callers can tell "cannot verify/decrypt" apart from other failures.
    throw new KeyError(`could not open sealed payload: ${err instanceof Error ? err.message : String(err)}`);
  }
}
