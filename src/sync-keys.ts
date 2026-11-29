/**
 * Sync keys (S2, 03.10): where the group key lives, per home and per epoch, and
 * how an epoch key travels to a device without anyone else — the hub, a removed
 * device — being able to open it.
 *
 *   - Base key `K1` (epoch 1): made by the first device, sent to every device at
 *     pairing. Keychain entry `OPENGATE_SYNC_KEY` for the default home
 *     (`~/.opengate`, unchanged from S0), `OPENGATE_SYNC_KEY.h<12 hex of the
 *     resolved home path>` for any other home — two homes of one OS user no longer
 *     collide (live finding 03.10, measurement 5.59).
 *   - Rotated keys (epoch ≥ 2): id `<epoch>:<fp8 of the rotating device>-<seq of the
 *     record that made it>`; keychain entry `<base name>.e<epoch>.<fp8>-<seq>`.
 *     The keychain is a cache: every rotated key is also wrapped to each holder's
 *     X25519 key inside a hub record, so a device without a keychain re-derives it.
 *   - Wrap: ephemeral X25519 → ECDH with the recipient's announced X25519 key →
 *     HKDF-SHA256 (info names key id, sender, recipient, both public keys) →
 *     AES-256-GCM with the same info as AAD. A wrap moved to another key id,
 *     another sender or another recipient does not open.
 *   - Commitment: HMAC-SHA256(key, "… check|<id>") travels with the rotation, so a
 *     device never accepts other bytes under a known key id (a bad share, a stale
 *     keychain entry).
 */
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual, type KeyObject,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Ledger } from "./ledger.ts";
import { detectBackend, vaultGet, vaultRemove, vaultSet, type VaultDeps } from "./vault.ts";

export const SYNC_KEY_NAME = "OPENGATE_SYNC_KEY";
/** The key every member receives at pairing. */
export const BASE_KEY_ID = "1:base";
export type KeyId = string;

const ROTATED_ID = /^([1-9]\d{0,14}):([a-f0-9]{8})-([1-9]\d{0,14})$/;

export function parseKeyId(id: string): { epoch: number; author: string | null; seq: number } | null {
  if (id === BASE_KEY_ID) return { epoch: 1, author: null, seq: 0 };
  const match = typeof id === "string" ? ROTATED_ID.exec(id) : null;
  if (!match) return null;
  const epoch = Number(match[1]);
  const seq = Number(match[3]);
  if (!Number.isSafeInteger(epoch) || epoch < 2 || !Number.isSafeInteger(seq)) return null;
  return { epoch, author: match[2]!, seq };
}

export function rotatedKeyId(epoch: number, author: string, seq: number): KeyId {
  const id = `${epoch}:${author}-${seq}`;
  if (!parseKeyId(id)?.author) throw new Error(`invalid key id ${id}`);
  return id;
}

// ── where keys are stored ─────────────────────────────────────────────────────

function canonicalHome(home: string): string {
  const path = resolve(home);
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function isDefaultHome(home: string): boolean {
  return canonicalHome(home) === canonicalHome(join(homedir(), ".opengate"));
}

/** The keychain entry for one key of one home. The default home keeps S0's plain name. */
export function syncKeyName(home: string, id: KeyId = BASE_KEY_ID): string {
  const base = isDefaultHome(home) ? SYNC_KEY_NAME : `${SYNC_KEY_NAME}.h${createHash("sha256").update(canonicalHome(home)).digest("hex").slice(0, 12)}`;
  if (id === BASE_KEY_ID) return base;
  const parsed = parseKeyId(id);
  if (!parsed?.author) throw new Error(`invalid key id ${id}`);
  return `${base}.e${parsed.epoch}.${parsed.author}-${parsed.seq}`;
}

export interface SyncKeyStore {
  /** The base key (epoch 1). */
  get(): Buffer | undefined;
  set(value: Buffer): void;
  readonly description: string;
  /** True when the store has no keychain and only ever holds the key the operator put in OPENGATE_SYNC_KEY. */
  readonly envOnly?: boolean;
  /** Throws, naming cause and remedy, unless this store can store a key right now. Checked before a join sends anything. */
  probe?(): void;
  /** Rotated keys by id. Optional: a store without them still serves the base key, and
   * rotated keys are re-derived from their wraps. */
  getKey?(id: KeyId): Buffer | undefined;
  setKey?(id: KeyId, value: Buffer): void;
}

function parseKey(raw: string | undefined): Buffer | undefined {
  if (!raw) return undefined;
  const key = /^[a-f0-9]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("OPENGATE_SYNC_KEY must be 32 bytes (base64 or 64 hex characters)");
  return key;
}

const ENV_ONLY_HELP = "no supported keychain on this platform, so the key cannot be delivered by pairing: set OPENGATE_SYNC_KEY to the same value on both machines (base64 of 32 bytes), then run pair / join";

/** Keychain by default, one entry per home and per epoch key; an environment-only platform never writes a fallback file. */
export class DefaultSyncKeyStore implements SyncKeyStore {
  readonly description: string;
  readonly home: string;
  readonly envOnly: boolean;
  private readonly env: NodeJS.ProcessEnv;
  private readonly deps: VaultDeps;
  constructor(env: NodeJS.ProcessEnv = process.env, home?: string, deps: VaultDeps = {}) {
    this.env = env;
    this.home = home ?? env.OPENGATE_HOME ?? join(homedir(), ".opengate");
    this.deps = { indexPath: join(this.home, "vault-index.json"), vaultDir: join(this.home, "vault"), ...deps };
    this.envOnly = !detectBackend(this.deps);
    this.description = detectBackend(this.deps)
      ? `OS keychain (${syncKeyName(this.home)})`
      : "OPENGATE_SYNC_KEY environment variable (no supported keychain on this platform)";
  }
  get(): Buffer | undefined { return parseKey(vaultGet(syncKeyName(this.home), this.deps) ?? this.env[SYNC_KEY_NAME]); }
  set(value: Buffer): void {
    if (value.length !== 32) throw new Error("sync key must be 32 bytes");
    if (detectBackend(this.deps)) { vaultSet(syncKeyName(this.home), value.toString("base64"), this.deps); return; }
    const existing = parseKey(this.env[SYNC_KEY_NAME]);
    if (!existing || !existing.equals(value)) {
      throw new Error(ENV_ONLY_HELP);
    }
  }
  /** A store/read/delete round trip of a probe entry (keychain), or a check that the variable is set (env-only). */
  probe(): void {
    if (!detectBackend(this.deps)) {
      if (!parseKey(this.env[SYNC_KEY_NAME])) throw new Error(ENV_ONLY_HELP);
      return;
    }
    const name = `${syncKeyName(this.home)}.probe`;
    const value = randomBytes(32).toString("base64");
    try {
      vaultSet(name, value, this.deps);
      const back = vaultGet(name, this.deps);
      try { vaultRemove(name, this.deps); } catch { /* a leftover probe entry is harmless */ }
      if (back !== value) throw new Error("the keychain did not return the probe entry it was given");
    } catch (err) {
      throw new Error(`the OS keychain cannot store the sync key (${err instanceof Error ? err.message : String(err)}). On a headless Linux machine, unlock or create the login keyring with a non-empty password (gnome-keyring), or skip the keychain and set OPENGATE_SYNC_KEY to the same value on both machines. Nothing was sent.`);
    }
  }
  getKey(id: KeyId): Buffer | undefined {
    if (!detectBackend(this.deps)) return undefined;
    try { return parseKey(vaultGet(syncKeyName(this.home, id), this.deps)); } catch { return undefined; }
  }
  setKey(id: KeyId, value: Buffer): void {
    if (value.length !== 32) throw new Error("sync key must be 32 bytes");
    if (!detectBackend(this.deps)) throw new Error("no supported keychain on this platform for epoch keys; they are re-derived from their wraps instead");
    vaultSet(syncKeyName(this.home, id), value.toString("base64"), this.deps);
  }
}

// ── the device's X25519 key (made at join in S0, by any device in S2) ─────────

function xPaths(home: string): { dir: string; key: string; pub: string } {
  const dir = join(home, "sync");
  return { dir, key: join(dir, "device-x25519.key"), pub: join(dir, "device-x25519.pub") };
}

export type X25519Identity = { privateKey: KeyObject; publicKey: string };

export function readDeviceX25519(home: string): X25519Identity | null {
  const paths = xPaths(home);
  if (!existsSync(paths.key) || !existsSync(paths.pub)) return null;
  return { privateKey: createPrivateKey(readFileSync(paths.key, "utf8")), publicKey: readFileSync(paths.pub, "utf8").trim() };
}

/** Long-lived on purpose: every epoch key after the first is wrapped to it. */
export function deviceX25519(home: string, ledger: Ledger): X25519Identity {
  const existing = readDeviceX25519(home);
  if (existing) return existing;
  const paths = xPaths(home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  const pair = generateKeyPairSync("x25519");
  const pub = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  writeFileSync(paths.key, pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string, { mode: 0o600 });
  writeFileSync(paths.pub, pub, { mode: 0o600 });
  chmodSync(paths.key, 0o600);
  chmodSync(paths.pub, 0o600);
  ledger.append({ agent: "opengate", sessionId: "sync-pair", eventType: "DeviceKeyCreated", payload: { kind: "x25519" } });
  return { privateKey: pair.privateKey, publicKey: pub };
}

// A trial derivation rejects small-order points: with a clamped scalar every one of them gives an
// all-zero shared secret, which OpenSSL refuses. Without it a member announcing such a key made
// every wrap to it throw and broke every other member's sync (S2 review R1, 04.10).
const TRIAL_X25519 = generateKeyPairSync("x25519").privateKey;

export function isX25519PublicKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 200) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "x25519") return false;
    diffieHellman({ privateKey: TRIAL_X25519, publicKey: key });
    return true;
  } catch { return false; }
}

// ── wraps and commitments ─────────────────────────────────────────────────────

const DOMAIN = "opengate-sync-keys-v1";
const SALT = createHash("sha256").update(DOMAIN).digest();

/** One epoch key sealed to one device. `from` (the sender's fp8) is not stored: it is the record's signer. */
export type Wrap = { to: string; x25519: string; ephemeral: string; nonce: string; ciphertext: string };

const wrapInfo = (id: KeyId, from: string, to: string, x25519: string, ephemeral: string): Buffer =>
  Buffer.from(JSON.stringify([`${DOMAIN} wrap`, id, from, to, x25519, ephemeral]));

export function wrapSyncKey(key: Buffer, id: KeyId, from: string, to: string, x25519: string): Wrap {
  if (key.length !== 32) throw new Error("sync key must be 32 bytes");
  if (!isX25519PublicKey(x25519)) throw new Error("recipient key is not an X25519 public key");
  const peer = createPublicKey({ key: Buffer.from(x25519, "base64"), format: "der", type: "spki" });
  const ephemeralPair = generateKeyPairSync("x25519");
  const ephemeral = ephemeralPair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const info = wrapInfo(id, from, to, x25519, ephemeral);
  const wrapKey = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: ephemeralPair.privateKey, publicKey: peer }), SALT, info, 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey, nonce);
  cipher.setAAD(info);
  const sealed = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
  return { to, x25519, ephemeral, nonce: nonce.toString("base64"), ciphertext: sealed.toString("base64") };
}

/** The key, or null when this wrap is not for this device, this id or this sender. Never throws. */
export function unwrapSyncKey(wrap: Wrap, id: KeyId, from: string, to: string, own: X25519Identity): Buffer | null {
  try {
    if (wrap.to !== to || wrap.x25519 !== own.publicKey || !isX25519PublicKey(wrap.ephemeral)) return null;
    const info = wrapInfo(id, from, to, wrap.x25519, wrap.ephemeral);
    const ephemeral = createPublicKey({ key: Buffer.from(wrap.ephemeral, "base64"), format: "der", type: "spki" });
    const wrapKey = Buffer.from(hkdfSync("sha256", diffieHellman({ privateKey: own.privateKey, publicKey: ephemeral }), SALT, info, 32));
    const sealed = Buffer.from(wrap.ciphertext, "base64");
    const nonce = Buffer.from(wrap.nonce, "base64");
    if (nonce.length !== 12 || sealed.length !== 48) return null;
    const decipher = createDecipheriv("aes-256-gcm", wrapKey, nonce);
    decipher.setAAD(info);
    decipher.setAuthTag(sealed.subarray(32));
    const key = Buffer.concat([decipher.update(sealed.subarray(0, 32)), decipher.final()]);
    return key.length === 32 ? key : null;
  } catch {
    return null;
  }
}

export function keyCheck(key: Buffer, id: KeyId): string {
  return createHmac("sha256", key).update(`${DOMAIN} check|${id}`).digest("hex");
}

export function keyCheckMatches(key: Buffer, id: KeyId, check: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(check)) return false;
  return timingSafeEqual(Buffer.from(keyCheck(key, id), "hex"), Buffer.from(check, "hex"));
}

// ── the keyring a pairing sends ───────────────────────────────────────────────

export type PairKeyring = { base: Buffer; keys: Array<{ id: KeyId; key: Buffer }> };

/** A group that never rotated sends the bare 32-byte base key, exactly as S0 did, so an S0 joiner still pairs. */
export function encodePairKeyring(ring: PairKeyring): Buffer {
  if (!ring.keys.length) return Buffer.from(ring.base);
  return Buffer.from(JSON.stringify({ v: 1, base: ring.base.toString("base64"), keys: ring.keys.map((k) => ({ id: k.id, key: k.key.toString("base64") })) }));
}

export function decodePairKeyring(bytes: Buffer): PairKeyring {
  if (bytes.length === 32) return { base: Buffer.from(bytes), keys: [] };
  const fail = (): never => { throw new Error("the pairing keyring is malformed"); };
  let raw: { v?: unknown; base?: unknown; keys?: unknown };
  try { raw = JSON.parse(bytes.toString("utf8")) as typeof raw; } catch { return fail(); }
  if (!raw || raw.v !== 1 || typeof raw.base !== "string" || !Array.isArray(raw.keys) || raw.keys.length > 10_000) return fail();
  const base = Buffer.from(raw.base, "base64");
  if (base.length !== 32) return fail();
  const keys = (raw.keys as Array<{ id?: unknown; key?: unknown }>).map((entry) => {
    if (!entry || typeof entry.id !== "string" || !parseKeyId(entry.id)?.author || typeof entry.key !== "string") return fail();
    const key = Buffer.from(entry.key, "base64");
    if (key.length !== 32) return fail();
    return { id: entry.id, key };
  });
  return { base, keys };
}
