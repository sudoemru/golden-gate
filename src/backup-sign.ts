/**
 * Detached device-key signatures for backup metadata (the local sidecar and the hub manifest).
 *
 * The sidecar and the manifest say what a backup is (file hash, event count, head). Without a signature anyone who can
 * write beside the backup can swap the file AND its sidecar and the checks that read only the sidecar still agree.
 * The signature reuses the anchor key (anchor.ts, ADR-018): Ed25519 over the canonical JSON of the document without its
 * `signature` field. Honest limit: the key is a 0600 file next to the ledger, so this proves "a holder of this device's
 * key wrote it", not "a hardware key did"; the value is against a forger who does NOT hold the key (a hub operator, a
 * sync peer, a backup directory on a share). The signature covers the metadata; the backup bytes are covered through
 * the sha256 inside it.
 */
import { createPublicKey, sign, verify } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";
import { deviceSigningKey, keyIdOf } from "./anchor.ts";

export type DocSignature = { v: 1; keyId: string; /** base64 DER SPKI */ publicKey: string; /** base64 Ed25519 */ sig: string };

const body = (doc: object): Buffer => {
  const { signature: _drop, ...rest } = doc as Record<string, unknown>;
  void _drop;
  return Buffer.from(canonicalJson({ ctx: "opengate-backup-meta-v1", doc: rest }));
};

/** Sign `doc` (any JSON object without a `signature` field) with this home's device key (created on first use). */
export function signDoc(home: string, doc: object): DocSignature {
  const key = deviceSigningKey(home);
  return { v: 1, keyId: key.keyId, publicKey: key.publicKey, sig: sign(null, body(doc), key.privateKey).toString("base64") };
}

export type SigStatus = "valid" | "unsigned" | "invalid" | "unconfirmed";
export type SigCheck = { status: SigStatus; detail: string };

/**
 * `unsigned` — no signature at all (an older backup).
 * `invalid` — edited since signing, malformed, or signed by a different key than `expectPublicKey`. Never overridable.
 * `unconfirmed` — a valid signature but nobody told us which key to expect (no device key here, no --pubkey).
 * `valid` — signature verifies AND the key is the expected one.
 */
export function checkSigned(doc: object, opts: { expectPublicKey: string | null | undefined }): SigCheck {
  const s = (doc as { signature?: unknown }).signature as DocSignature | undefined;
  if (s === undefined || s === null) return { status: "unsigned", detail: "UNSIGNED — written by a version before backup signing, or the signature was stripped" };
  try {
    if (typeof s !== "object" || s.v !== 1 || typeof s.publicKey !== "string" || typeof s.sig !== "string" || keyIdOf(s.publicKey) !== s.keyId) return { status: "invalid", detail: "the signature block is malformed" };
    const pub = createPublicKey({ key: Buffer.from(s.publicKey, "base64"), format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ed25519" || !verify(null, body(doc), pub, Buffer.from(s.sig, "base64"))) return { status: "invalid", detail: "the signature does not verify: the metadata was edited after it was signed" };
  } catch {
    return { status: "invalid", detail: "the signature block is malformed" };
  }
  if (!opts.expectPublicKey) return { status: "unconfirmed", detail: `signature valid (key ${s.keyId}) but this machine has no device key to compare it with — pass --pubkey <file|base64> to name the expected signer` };
  if (opts.expectPublicKey !== s.publicKey) return { status: "invalid", detail: `signed by key ${s.keyId}, which is not the expected signer (${keyIdOf(opts.expectPublicKey)})` };
  return { status: "valid", detail: `signature valid, key ${s.keyId} is the expected signer` };
}

/** Options every verifying entry point takes. Absent = legacy callers that predate signing (no check). */
export type SignatureOptions = { expectPublicKey: string | null; allowUnsigned: boolean };

/** One verdict for a step list: ok only when valid, or unsigned/unconfirmed AND allowUnsigned. `invalid` is never allowed. */
export function judgeSignature(doc: object, o: SignatureOptions): { ok: boolean; detail: string } {
  const c = checkSigned(doc, { expectPublicKey: o.expectPublicKey });
  if (c.status === "valid") return { ok: true, detail: c.detail };
  if (c.status === "invalid") return { ok: false, detail: c.detail };
  if (o.allowUnsigned) return { ok: true, detail: `${c.detail} — accepted because --allow-unsigned was given` };
  return { ok: false, detail: `${c.detail}; refused (the operator can accept it with --allow-unsigned)` };
}
