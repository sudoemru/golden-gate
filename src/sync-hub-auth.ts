import { createHash, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprintOf, parsePublicKey } from "./team.ts";

/*
 * Request authentication for `opengate hub serve` (sync plan §5.5: "every request
 * signed by a paired device key — no passwords, no accounts"). Design notes and
 * the threat rows: docs/plans/notes/sync-w2a.md, threat-model T-25.8 onward.
 *
 * A request carries four headers: the device's Ed25519 public key (SPKI, base64),
 * a millisecond timestamp, a 128-bit random nonce and a signature over
 *   JSON ["opengate-hub-v1", METHOD, route, sha256(body), ts, nonce]
 * where `route` is the path from `/v1/` on (with its query), so a reverse proxy
 * that mounts the hub under a prefix does not break the signature. The hub admits
 * a key only if the key's full fingerprint is on its authorized list; it refuses a
 * timestamp outside ±5 minutes and any nonce it has seen inside that window.
 */

export const AUTH_DOMAIN = "opengate-hub-v1";
export const REPLAY_WINDOW_MS = 5 * 60_000;
export const HEADERS = { key: "og-key", ts: "og-ts", nonce: "og-nonce", sig: "og-sig" } as const;

export type Signer = { publicKey: string; privateKey: KeyObject };

export const bodyDigest = (body: Buffer): string => createHash("sha256").update(body).digest("hex");

export function signedMaterial(method: string, route: string, digest: string, ts: number, nonce: string): Buffer {
  return Buffer.from(JSON.stringify([AUTH_DOMAIN, method.toUpperCase(), route, digest, ts, nonce]), "utf8");
}

/** The headers that sign one request. `route` starts at `/v1/` and includes the query. */
export function signRequest(signer: Signer, method: string, route: string, body: Buffer, now = Date.now(), nonce = randomBytes(16).toString("hex")): Record<string, string> {
  const sig = sign(null, signedMaterial(method, route, bodyDigest(body), now, nonce), signer.privateKey).toString("base64");
  return { [HEADERS.key]: signer.publicKey, [HEADERS.ts]: String(now), [HEADERS.nonce]: nonce, [HEADERS.sig]: sig };
}

export type SignedHeaders = { publicKey: string; key: KeyObject; fingerprint: string; ts: number; nonce: string; sig: Buffer };

/**
 * Parses the four headers. `null`: the request is not signed at all. A string:
 * signed, but malformed or outside the time window (the hub answers 401).
 */
export function parseSignedHeaders(headers: Record<string, string | string[] | undefined>, now: number): SignedHeaders | null | string {
  const one = (name: string): string | undefined => {
    const value = headers[name];
    return Array.isArray(value) ? undefined : value;
  };
  const publicKey = one(HEADERS.key);
  const ts = one(HEADERS.ts);
  const nonce = one(HEADERS.nonce);
  const sig = one(HEADERS.sig);
  if (publicKey === undefined && ts === undefined && nonce === undefined && sig === undefined) return null;
  if (!publicKey || !ts || !nonce || !sig) return "incomplete request signature";
  if (!/^[A-Za-z0-9+/=]{40,120}$/.test(publicKey)) return "malformed device key";
  if (!/^\d{1,16}$/.test(ts)) return "malformed timestamp";
  if (!/^[a-f0-9]{32}$/.test(nonce)) return "malformed nonce";
  if (!/^[A-Za-z0-9+/=]{80,100}$/.test(sig)) return "malformed signature";
  const when = Number(ts);
  if (Math.abs(now - when) > REPLAY_WINDOW_MS) return "request timestamp is outside the 5-minute window (check this device's clock)";
  let key: KeyObject;
  try { key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" }); } catch { return "malformed device key"; }
  if (key.asymmetricKeyType !== "ed25519") return "device key is not ed25519";
  return { publicKey, key, fingerprint: fingerprintOf(publicKey), ts: when, nonce, sig: Buffer.from(sig, "base64") };
}

export function verifySigned(parsed: SignedHeaders, method: string, route: string, body: Buffer): boolean {
  try { return verify(null, signedMaterial(method, route, bodyDigest(body), parsed.ts, parsed.nonce), parsed.key, parsed.sig); } catch { return false; }
}

/**
 * Every nonce seen inside the replay window. Full means refuse, never forget:
 * evicting a nonce that is still inside the window would reopen its replay.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>();
  private inserts = 0;
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max = 100_000, windowMs = REPLAY_WINDOW_MS) { this.max = max; this.windowMs = windowMs; }

  check(nonce: string, ts: number, now: number): "fresh" | "replay" | "full" {
    if (this.seen.has(nonce)) return "replay";
    if (++this.inserts % 1024 === 0 || this.seen.size >= this.max) this.sweep(now);
    if (this.seen.size >= this.max) return "full";
    this.seen.set(nonce, ts + this.windowMs);
    return "fresh";
  }

  sweep(now: number): void {
    // An entry may go once its own timestamp can no longer pass the window check.
    for (const [nonce, until] of this.seen) if (until < now) this.seen.delete(nonce);
  }

  get size(): number { return this.seen.size; }
}

/** Canonical colon form of a full fingerprint, or of a public key's fingerprint. Refuses the 8-digit device id. */
export function normalizeFingerprint(input: string): string {
  const raw = input.trim();
  const hex = raw.toLowerCase().replaceAll(":", "");
  if (/^[a-f0-9]{32}$/.test(hex)) return hex.match(/.{4}/g)!.join(":");
  if (/^[a-f0-9]{8}$/.test(hex)) throw new Error("the 8-digit device id is too short to authorize by; give the full fingerprint (32 hex digits, as `opengate devices list` shows it) or the public key line");
  try { return fingerprintOf(parsePublicKey(raw)); } catch { throw new Error("not a device fingerprint (32 hex digits) or an ed25519 public key"); }
}

/** `publicKey` is known once given (a key line, pairing) or learned from the device's first signed request. */
export type AuthorizedKey = { fingerprint: string; name: string; addedAt: string; by: string; publicKey?: string };
type AuthorizedFile = { v: 1; keys: AuthorizedKey[] };

/**
 * `<dir>/.hub/authorized.json` — the fingerprints this hub admits. Public data
 * only: the hub holds no secret. Re-read when the file changes, so `opengate hub
 * authorize` on the host takes effect without restarting the server.
 */
export class AuthorizedKeys {
  readonly path: string;
  private cache: { ino: number; mtimeMs: number; size: number; keys: AuthorizedKey[] } | null = null;

  constructor(dir: string) { this.path = join(dir, ".hub", "authorized.json"); }

  list(): AuthorizedKey[] {
    let stat;
    try { stat = lstatSync(this.path); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    if (!stat.isFile()) throw new Error("hub authorized-keys file is not a regular file; refusing it");
    // Every write is a rename, so a new inode: a removal is never hidden by an equal size and time.
    if (this.cache && this.cache.ino === stat.ino && this.cache.mtimeMs === stat.mtimeMs && this.cache.size === stat.size) return this.cache.keys;
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as AuthorizedFile;
    const keys = Array.isArray(parsed?.keys) ? parsed.keys.filter((k) => typeof k?.fingerprint === "string" && /^([a-f0-9]{4}:){7}[a-f0-9]{4}$/.test(k.fingerprint)) : [];
    this.cache = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, keys };
    return keys;
  }

  has(fingerprint: string): boolean { return this.list().some((k) => k.fingerprint === fingerprint); }

  get(fingerprint: string): AuthorizedKey | undefined { return this.list().find((k) => k.fingerprint === fingerprint); }

  add(entry: { fingerprint: string; name?: string; by: string; publicKey?: string }, now = new Date()): "added" | "present" {
    if (entry.publicKey !== undefined && fingerprintOf(entry.publicKey) !== entry.fingerprint) throw new Error("public key does not match the fingerprint");
    const keys = this.list();
    const existing = keys.find((k) => k.fingerprint === entry.fingerprint);
    if (existing) {
      if (entry.publicKey && !existing.publicKey) this.learn(entry.fingerprint, entry.publicKey);
      return "present";
    }
    const name = (entry.name ?? "").replace(/[^A-Za-z0-9._ -]/g, "").slice(0, 64);
    this.write([...keys, { fingerprint: entry.fingerprint, name, addedAt: now.toISOString(), by: entry.by, ...(entry.publicKey ? { publicKey: entry.publicKey } : {}) }]);
    return "added";
  }

  /** Records the public key of an authorized fingerprint that was authorized by fingerprint alone. */
  learn(fingerprint: string, publicKey: string): void {
    if (fingerprintOf(publicKey) !== fingerprint) return;
    const keys = this.list();
    const at = keys.findIndex((k) => k.fingerprint === fingerprint);
    if (at < 0 || keys[at]!.publicKey) return;
    this.write(keys.map((k, i) => (i === at ? { ...k, publicKey } : k)));
  }

  remove(fingerprint: string): boolean {
    const keys = this.list();
    const kept = keys.filter((k) => k.fingerprint !== fingerprint);
    if (kept.length === keys.length) return false;
    this.write(kept);
    return true;
  }

  private write(keys: AuthorizedKey[]): void {
    const dir = join(this.path, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(dir).isSymbolicLink()) throw new Error("hub state directory is a symbolic link; refusing to write through it");
    const tmp = `${this.path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, `${JSON.stringify({ v: 1, keys } satisfies AuthorizedFile, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* never written */ }
      throw err;
    }
    this.cache = null;
  }
}
