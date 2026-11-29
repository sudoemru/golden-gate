import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { Ledger } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import { type SyncHub, hubFromAddress } from "./sync-hub.ts";
import { planIntroduction } from "./sync-ops.ts";
import { addMember, fingerprintOf, initIdentity, loadIdentity, roster, type Identity } from "./team.ts";
import { decodePairKeyring, deviceX25519, encodePairKeyring, type SyncKeyStore } from "./sync-keys.ts";
import { pairKeyring, recordPairedHolder, removalOf } from "./sync-members.ts";

// The key store moved to sync-keys.ts in S2 (per home, per epoch); these names stay importable from here.
export { DefaultSyncKeyStore, SYNC_KEY_NAME, type SyncKeyStore } from "./sync-keys.ts";

const PAIR_TTL_MS = 10 * 60_000;

/*
 * Pairing v2. Review finding (29.09, repro r1): v1's token was both the only
 * secret and the mailbox name, so the hub knew everything the code carried; it
 * swapped the joiner's X25519 key, unwrapped K, re-wrapped it, and the
 * fingerprints on both screens still matched. Now:
 *   - the code carries a 256-bit secret the hub never sees; the mailbox is
 *     named by SHA-256 of it, and every mailbox message is AES-GCM sealed under
 *     a key derived from it — the hub can neither read nor write one;
 *   - the code names the inviter's fingerprint, so the joiner accepts only that
 *     identity's offer and signed response;
 *   - the joiner signs its request (binding its X25519 key to its ed25519 key),
 *     so a leaked code still cannot pose as another device;
 *   - the inviter is shown the joiner's fingerprint and must say yes BEFORE K
 *     is wrapped; a refusal sends nothing but "refused";
 *   - the joiner clears the mailbox once it holds K.
 */
type Slot = "offer" | "request" | "response";
type PairCode = { v: 2; hub: string; secret: string; inviter: string; expires: number };
type PairOfferWire = { v: 2; expires: number; name: string; publicKey: string; fingerprint: string };
type PairRequest = { v: 2; name: string; publicKey: string; fingerprint: string; x25519: string; sig: string };
type PairResponse = { v: 2; refused: true } | { v: 2; refused?: false; ephemeral: string; nonce: string; ciphertext: string; sig: string };

export type PairOffer = { code: string; mailbox: string; secret: Buffer; expires: number; fingerprint: string; identity: Identity };
export type PairPeer = { name: string; fingerprint: string };

const DOMAIN = "opengate-sync-pair-v2";

const encodeCode = (value: PairCode): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
function decodeCode(code: string): PairCode {
  let value: PairCode;
  try { value = JSON.parse(Buffer.from(code, "base64url").toString("utf8")) as PairCode; } catch { throw new Error("invalid pairing code"); }
  if (!value || value.v !== 2 || typeof value.hub !== "string" || !/^[a-f0-9]{64}$/.test(String(value.secret))
    || !/^([a-f0-9]{4}:){7}[a-f0-9]{4}$/.test(String(value.inviter)) || !Number.isFinite(value.expires)) throw new Error("invalid pairing code");
  return value;
}

/** The code's secret, as bytes. Exported for tests that play a device holding a leaked code. */
export function pairCodeSecret(code: string): Buffer { return Buffer.from(decodeCode(code).secret, "hex"); }

function mailboxOf(secret: Buffer): string {
  return createHash("sha256").update(`${DOMAIN} mailbox\0`).update(secret).digest("hex");
}

function mailKey(secret: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from(mailboxOf(secret), "hex"), `${DOMAIN} seal`, 32));
}

/** Seal one mailbox message under the code's secret. Exported for tests. */
export function sealPairMessage(secret: Buffer, slot: Slot, value: unknown): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mailKey(secret), nonce);
  cipher.setAAD(Buffer.from(`${mailboxOf(secret)}|${slot}`));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return Buffer.from(JSON.stringify({ v: 2, nonce: nonce.toString("base64"), ciphertext: data.toString("base64") }));
}

function openPairMessage<T>(secret: Buffer, slot: Slot, blob: Buffer): T {
  try {
    const box = JSON.parse(blob.toString("utf8")) as { v?: unknown; nonce?: unknown; ciphertext?: unknown };
    const sealed = Buffer.from(String(box.ciphertext), "base64");
    const nonce = Buffer.from(String(box.nonce), "base64");
    if (box.v !== 2 || nonce.length !== 12 || sealed.length < 17) throw new Error("malformed");
    const decipher = createDecipheriv("aes-256-gcm", mailKey(secret), nonce);
    decipher.setAAD(Buffer.from(`${mailboxOf(secret)}|${slot}`));
    decipher.setAuthTag(sealed.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8")) as T;
  } catch (cause) {
    // Keep the real failure (parse error vs. bad tag) for diagnosis; the verdict stays the same.
    throw new Error(`pairing ${slot} failed authentication — it was not written by a device holding this code`, { cause });
  }
}

// Canonical signed bytes: a JSON array, so no field can bleed into the next.
const requestSigned = (mailbox: string, r: Omit<PairRequest, "sig">): Buffer =>
  Buffer.from(JSON.stringify([`${DOMAIN} request`, mailbox, r.name, r.publicKey, r.fingerprint, r.x25519]));
const responseSigned = (mailbox: string, joiner: string, x25519: string, r: { ephemeral: string; nonce: string; ciphertext: string }): Buffer =>
  Buffer.from(JSON.stringify([`${DOMAIN} response`, mailbox, joiner, x25519, r.ephemeral, r.nonce, r.ciphertext]));

// The joiner's name is printed right above the fingerprint the operator is
// asked to compare; escape sequences in it could draw a fake fingerprint line.
function showableName(name: unknown): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9._ -]{1,64}$/.test(name)) throw new Error("pairing device name must be 1-64 letters, digits, spaces, dots, dashes or underscores");
  return name;
}

function edPublic(publicKey: string): KeyObject {
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("pairing identity is not an ed25519 key");
  return key;
}

function ensureIdentity(home: string, ledger: Ledger, name: string): Identity {
  const id = loadIdentity(home) ?? initIdentity(home, ledger, name, "sync-pair");
  addDevice(ledger, id.name, id.publicKey);
  return id;
}

/** Adds the `device` role and keeps every role the member already had (review: v1 replaced them). */
function addDevice(ledger: Ledger, name: string, publicKey: string): void {
  const fingerprint = fingerprintOf(publicKey);
  const own = roster(ledger).members.find((member) => member.fingerprint === fingerprint);
  addMember(ledger, { name: own?.name ?? name, publicKey, roles: [...new Set([...(own?.roles ?? []), "device"])] }, "sync-pair");
}

function fp8(identity: { fingerprint: string }): string { return identity.fingerprint.replaceAll(":", "").slice(0, 8); }

// The wrap key depends on the ECDH secret AND the code's secret, and names both
// fingerprints and the joiner's X25519 key, so it opens for this pairing only.
function wrapping(shared: Buffer, secret: Buffer, inviter: string, joiner: string, x25519: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, secret, JSON.stringify([`${DOMAIN} wrap`, inviter, joiner, x25519]), 32));
}

function wrapKey(key: Buffer, secret: Buffer, mailbox: string, inviter: string, request: PairRequest): { ephemeral: string; nonce: string; ciphertext: string } {
  const peer = createPublicKey({ key: Buffer.from(request.x25519, "base64"), format: "der", type: "spki" });
  if (peer.asymmetricKeyType !== "x25519") throw new Error("pairing request has an invalid X25519 key");
  const ephemeral = generateKeyPairSync("x25519");
  const wrap = wrapping(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: peer }), secret, inviter, request.fingerprint, request.x25519);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrap, nonce);
  cipher.setAAD(Buffer.from(mailbox, "hex"));
  const data = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
  return {
    ephemeral: ephemeral.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    nonce: nonce.toString("base64"),
    ciphertext: data.toString("base64"),
  };
}

function unwrapKey(r: { ephemeral: string; nonce: string; ciphertext: string }, privateKey: KeyObject, secret: Buffer, mailbox: string, inviter: string, joiner: string, x25519: string): Buffer {
  const ephemeral = createPublicKey({ key: Buffer.from(r.ephemeral, "base64"), format: "der", type: "spki" });
  if (ephemeral.asymmetricKeyType !== "x25519") throw new Error("pairing response has an invalid X25519 key");
  const wrap = wrapping(diffieHellman({ privateKey, publicKey: ephemeral }), secret, inviter, joiner, x25519);
  const sealed = Buffer.from(r.ciphertext, "base64");
  const decipher = createDecipheriv("aes-256-gcm", wrap, Buffer.from(r.nonce, "base64"));
  decipher.setAAD(Buffer.from(mailbox, "hex"));
  decipher.setAuthTag(sealed.subarray(-16));
  try { return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]); } catch { throw new Error("paired sync key authentication failed"); }
}

// A mailbox holds only sealed bytes, so a hub that refuses the delete leaks
// nothing new; clearing is hygiene and stays fail-open.
async function clearMailbox(hub: SyncHub, mailbox: string): Promise<void> {
  try { await hub.pairClear?.(mailbox); } catch { /* see above */ }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function beginPair(input: { home: string; ledger: Ledger; hub: SyncHub; name: string; keys: SyncKeyStore; now?: number }): Promise<PairOffer> {
  const now = input.now ?? Date.now();
  showableName(input.name);
  const identity = ensureIdentity(input.home, input.ledger, input.name);
  showableName(identity.name); // an existing team identity keeps its own name
  let key = input.keys.get();
  if (!key) {
    key = randomBytes(32);
    input.keys.set(key);
    input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "SyncKeyCreated", payload: { storage: input.keys.description } });
  }
  const secret = randomBytes(32);
  const mailbox = mailboxOf(secret);
  const expires = now + PAIR_TTL_MS;
  const offer: PairOfferWire = { v: 2, expires, name: identity.name, publicKey: identity.publicKey, fingerprint: identity.fingerprint };
  await input.hub.pairPut(mailbox, "offer", sealPairMessage(secret, "offer", offer));
  input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DevicePairingStarted", payload: redactValue({ hub: input.hub.address, expires, fingerprint: identity.fingerprint }) });
  const code = encodeCode({ v: 2, hub: input.hub.address, secret: secret.toString("hex"), inviter: identity.fingerprint, expires });
  return { code, mailbox, secret, expires, fingerprint: identity.fingerprint, identity };
}

export async function completePair(
  offer: PairOffer,
  input: { home: string; ledger: Ledger; hub: SyncHub; keys: SyncKeyStore; confirm: (peer: PairPeer) => Promise<boolean>; pollMs?: number; now?: () => number },
): Promise<{ fingerprint: string; peerFingerprint: string }> {
  const now = input.now ?? Date.now;
  let raw: Buffer | null = null;
  while (now() <= offer.expires) {
    raw = await input.hub.pairGet(offer.mailbox, "request");
    if (raw) break;
    await wait(input.pollMs ?? 250);
  }
  if (!raw) {
    await clearMailbox(input.hub, offer.mailbox);
    throw new Error("pairing code expired before another device joined");
  }
  const request = openPairMessage<PairRequest>(offer.secret, "request", raw);
  showableName(request.name);
  if (request.v !== 2 || typeof request.x25519 !== "string" || typeof request.sig !== "string"
    || typeof request.publicKey !== "string" || fingerprintOf(request.publicKey) !== request.fingerprint) {
    throw new Error("pairing request public key does not match its fingerprint");
  }
  if (!verify(null, requestSigned(offer.mailbox, request), edPublic(request.publicKey), Buffer.from(request.sig, "base64"))) {
    throw new Error("pairing request signature does not verify — refused");
  }
  if (request.fingerprint === offer.fingerprint) throw new Error("a device cannot pair with itself");
  // Every roster outcome is decided before the key can move (30.09 review 3, pairing 2).
  const plan = planIntroduction(roster(input.ledger).members, request.name, request.publicKey);
  const refuse = async (reason: string, message: string): Promise<never> => {
    await input.hub.pairPut(offer.mailbox, "response", sealPairMessage(offer.secret, "response", { v: 2, refused: true }));
    input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DevicePairingRefused", payload: redactValue({ fingerprint: request.fingerprint, reason }) });
    throw new Error(message);
  };
  if (plan.kind === "clash") await refuse(plan.reason, `pairing refused: ${plan.reason}; no key was sent`);
  // S2: a removed device never comes back — a pairing would hand it the current epoch key.
  if (removalOf(input.home, request.fingerprint)) {
    await refuse("removed", `pairing refused: ${request.fingerprint} was removed from the sync group, and a removed device never comes back; pair it under a new identity (a fresh OPENGATE_HOME). No key was sent`);
  }
  const shown = plan.kind === "add" ? plan.name : request.name;
  if (!(await input.confirm({ name: shown, fingerprint: request.fingerprint }))) await refuse("declined", "pairing refused on this device; no key was sent");
  // Confirmation can outlast the code; expiry is checked again at wrap time (30.09 review 3, pairing 3).
  if (now() > offer.expires) await refuse("expired", "pairing code expired while waiting for confirmation; no key was sent");
  // A server hub admits only devices it knows: the device the operator just
  // confirmed is admitted by this one, before any key moves (sync-w2a).
  if (input.hub.authorize) {
    try { await input.hub.authorize(request.publicKey, shown); } catch (err) {
      await refuse("hub", `pairing refused: the hub did not admit the new device (${err instanceof Error ? err.message : String(err)}); no key was sent`);
    }
  }
  // The base key alone (as S0 sent it) until the group rotates; then every epoch key, so the joiner reads all of history.
  const keyring = pairKeyring(input.home, input.ledger, input.keys);
  const wrapped = wrapKey(encodePairKeyring(keyring), offer.secret, offer.mailbox, offer.fingerprint, request);
  const sig = sign(null, responseSigned(offer.mailbox, request.fingerprint, request.x25519, wrapped), offer.identity.privateKey).toString("base64");
  await input.hub.pairPut(offer.mailbox, "response", sealPairMessage(offer.secret, "response", { v: 2, ...wrapped, sig }));
  addDevice(input.ledger, shown, request.publicKey);
  // Every device must count the joiner as holding the epoch keys it was just sent (sync-members).
  if (keyring.keys.length) recordPairedHolder(input.home, request.fingerprint, request.x25519, keyring.keys.map((k) => k.id));
  input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DevicePaired", payload: { name: redact(shown), fingerprint: request.fingerprint, via: redact(input.hub.address) } });
  return { fingerprint: offer.fingerprint, peerFingerprint: request.fingerprint };
}

export async function joinPair(
  code: string,
  input: { home: string; ledger: Ledger; name: string; keys: SyncKeyStore; hub?: SyncHub; replaceKey?: boolean; pollMs?: number; now?: () => number; onWaiting?: (fingerprint: string) => void },
): Promise<{ fingerprint: string; peerFingerprint: string; hub: string }> {
  const parsed = decodeCode(code);
  showableName(input.name);
  // A device that already holds a sync key must not lose it to a code by accident (30.09 review 3, pairing 1).
  // An env-only store cannot be told apart by "has a key": the operator pre-shared it, so it is compared to the delivered key below.
  if (!input.keys.envOnly && input.keys.get() && !input.replaceKey) {
    throw new Error("this device already belongs to a sync group; joining another would replace its sync key. To replace it deliberately, join again with --replace-key");
  }
  const secret = Buffer.from(parsed.secret, "hex");
  const mailbox = mailboxOf(secret);
  const now = input.now ?? Date.now;
  if (now() > parsed.expires) throw new Error("pairing code expired");
  const hub = input.hub ?? hubFromAddress(parsed.hub, undefined, { home: input.home });
  if (await hub.pairGet(mailbox, "response")) throw new Error("pairing code was already used");
  const offerRaw = await hub.pairGet(mailbox, "offer");
  if (!offerRaw) throw new Error("pairing code was already used, or the first device stopped waiting");
  const offer = openPairMessage<PairOfferWire>(secret, "offer", offerRaw);
  showableName(offer.name);
  if (offer.v !== 2 || offer.fingerprint !== parsed.inviter || typeof offer.publicKey !== "string"
    || fingerprintOf(offer.publicKey) !== parsed.inviter || offer.expires !== parsed.expires) {
    throw new Error("pairing offer does not match the code — refused");
  }
  const identity = ensureIdentity(input.home, input.ledger, input.name);
  showableName(identity.name); // an existing team identity keeps its own name
  // The inviter's roster row is decided now, before any request is sent or key stored (30.09 review 3, pairing 2).
  const plan = planIntroduction(roster(input.ledger).members, offer.name, offer.publicKey);
  if (plan.kind === "clash") { await clearMailbox(hub, mailbox); throw new Error(`pairing refused: ${plan.reason}; no key was stored`); }
  // The store must prove it can hold a key BEFORE the inviter is asked to send one (W9 live finding 1).
  input.keys.probe?.();
  try {
    const x = deviceX25519(input.home, input.ledger);
    const unsigned = { v: 2 as const, name: identity.name, publicKey: identity.publicKey, fingerprint: identity.fingerprint, x25519: x.publicKey };
    const request: PairRequest = { ...unsigned, sig: sign(null, requestSigned(mailbox, unsigned), identity.privateKey).toString("base64") };
    try { await hub.pairPut(mailbox, "request", sealPairMessage(secret, "request", request)); } catch { throw new Error("pairing code was already used"); }
    input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DevicePairingRequested", payload: { hub: redact(parsed.hub), fingerprint: identity.fingerprint } });
    input.onWaiting?.(identity.fingerprint);
    let responseRaw: Buffer | null = null;
    while (now() <= parsed.expires) {
      responseRaw = await hub.pairGet(mailbox, "response");
      if (responseRaw) break;
      await wait(input.pollMs ?? 250);
    }
    if (!responseRaw) throw new Error("pairing code expired before the first device answered");
    const response = openPairMessage<PairResponse>(secret, "response", responseRaw);
    if (response.v !== 2) throw new Error("pairing response is invalid");
    if (response.refused) {
      await clearMailbox(hub, mailbox);
      throw new Error("pairing refused by the first device");
    }
    if (!verify(null, responseSigned(mailbox, identity.fingerprint, x.publicKey, response), edPublic(offer.publicKey), Buffer.from(String(response.sig), "base64"))) {
      throw new Error("pairing response signature does not verify — refused");
    }
    const keyring = decodePairKeyring(unwrapKey(response, x.privateKey, secret, mailbox, parsed.inviter, identity.fingerprint, x.publicKey));
    // Roster row first, key second: a failure cannot leave K stored without the row.
    addDevice(input.ledger, plan.kind === "add" ? plan.name : offer.name, offer.publicKey);
    const existing = input.keys.get();
    if (input.keys.envOnly && existing && !existing.equals(keyring.base) && !input.replaceKey) {
      throw new Error("OPENGATE_SYNC_KEY on this device differs from the key the first device sent; set it to the first device's key (or unset it) and pair again");
    }
    const replaced = existing !== undefined && !existing.equals(keyring.base);
    input.keys.set(keyring.base);
    // Epoch keys: a store without a keychain cannot keep them; the device announces what it holds and is sent the rest.
    for (const entry of keyring.keys) { try { input.keys.setKey?.(entry.id, entry.key); } catch { /* shared again after it announces */ } }
    if (replaced) input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "SyncKeyReplaced", payload: { by: identity.fingerprint, inviter: offer.fingerprint } });
    input.ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DevicePaired", payload: { name: redact(plan.kind === "add" ? plan.name : offer.name), fingerprint: offer.fingerprint, via: redact(parsed.hub) } });
  } finally {
    await clearMailbox(hub, mailbox);
  }
  return { fingerprint: identity.fingerprint, peerFingerprint: offer.fingerprint, hub: parsed.hub };
}

export function listDevices(ledger: Ledger): Array<{ name: string; fingerprint: string; local: boolean }> {
  const local = loadIdentity(process.env.OPENGATE_HOME ?? "")?.fingerprint;
  return roster(ledger).members.filter((member) => member.roles.includes("device"))
    .map((member) => ({ name: member.name, fingerprint: member.fingerprint, local: member.fingerprint === local }));
}

export const deviceFp8 = fp8;
