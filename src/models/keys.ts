/**
 * The model layer's key store: where a remote provider's API key lives between `opengate model key set` and the request
 * header (ADR-036 §7, §10: encryption comes BEFORE remote keys).
 *
 * A key VALUE is never in `models.json` (the file holds a reference at most), never in the ledger, never on an argv,
 * never in an error message, never printed. It is in exactly one of two places, both encrypted at rest:
 *
 *   1. the OS keychain, when this machine has one (`vault.ts`: macOS Keychain, Linux Secret Service, Windows DPAPI —
 *      or the operator's opt-in passphrase vault), filed as `model-key.<provider>`;
 *   2. otherwise a local sealed file: `<home>/model-keys/<provider>.sealed`, AES-256-GCM (`node:crypto`, crypto.ts) under a
 *      random 32-byte master key in `<home>/model-keys/master.key`. Directory 0700, both files 0600; the provider name is
 *      the AEAD's associated data, so one provider's file cannot be renamed into another's.
 *
 * WHAT THE SEALED FILE IS WORTH, STATED PLAINLY: the master key sits next to the ciphertext and both belong to the same
 * user. It keeps a key out of every place plaintext leaks by accident — `models.json`, a backup or sync of one file, a
 * pasted config, a diagnostics bundle, the ledger — and it fails closed on a file somebody else can read. It does not stop
 * a process that runs as this user (rule 3: tamper-evident, not tamper-proof). The keychain is the stronger place and is
 * used whenever it works.
 *
 * `index.json` (0600) records NAMES and which place holds each — never a value, never a length, never a digest.
 * The gate path never loads this module (K10).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seal, unseal } from "../crypto.ts";
import { detectBackend, vaultGet, vaultRemove, vaultSet, type VaultDeps } from "../vault.ts";
import { validName } from "./config.ts";

export const KEY_DIR = "model-keys";
export const MAX_KEY_BYTES = 8192;
const MASTER = "master.key";
const INDEX = "index.json";
const vaultName = (provider: string): string => `model-key.${provider}`;
const aadOf = (provider: string): string => `opengate-model-key:v1:${provider}`;

export type KeyPlace = "keychain" | "file";
export type KeyEntry = { provider: string; place: KeyPlace; /** The vault backend's own name, or "sealed-file". */ backend: string; at: string };
export type KeyStoreDeps = {
  /** Injectable so tests never spawn a real `security` / `secret-tool`. */
  vault?: VaultDeps;
  /** Test seam: skip the keychain even when one is detected. */
  noKeychain?: boolean;
  platform?: NodeJS.Platform;
  now?: () => Date;
};

export class KeyStoreError extends Error {}

const dirOf = (home: string): string => join(home, KEY_DIR);
const posix = (d: KeyStoreDeps): boolean => (d.platform ?? process.platform) !== "win32";

/** A message that can never carry the value, whatever a lower layer put into its own error text. */
function scrub(message: string, value: string | undefined): string {
  let m = message;
  if (value && value.length >= 4) m = m.split(value).join("[key]");
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}

function privateFile(path: string, d: KeyStoreDeps): void {
  if (!posix(d)) return;
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new KeyStoreError(`${path} is readable or writable by group/others (mode ${mode.toString(8)}) — refusing to use it; chmod 600 it (and 700 its directory), or set the key again`);
}

function ensureDir(home: string, d: KeyStoreDeps): string {
  const dir = dirOf(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (posix(d)) chmodSync(dir, 0o700);
  return dir;
}

function writePrivate(path: string, data: string | Buffer): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  try { chmodSync(tmp, 0o600); } catch { /* Windows */ }
  renameSync(tmp, path);
}

function readIndex(home: string): Record<string, KeyEntry> {
  const out: Record<string, KeyEntry> = Object.create(null) as Record<string, KeyEntry>;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(dirOf(home), INDEX), "utf8")); } catch { return out; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return out;
  for (const [name, e] of Object.entries(raw as Record<string, unknown>)) {
    const x = e as Partial<KeyEntry> | null;
    if (!validName(name) || !x || (x.place !== "keychain" && x.place !== "file")) continue;
    out[name] = { provider: name, place: x.place, backend: typeof x.backend === "string" ? x.backend.slice(0, 40) : x.place, at: typeof x.at === "string" ? x.at.slice(0, 40) : "" };
  }
  return out;
}

function writeIndex(home: string, index: Record<string, KeyEntry>, d: KeyStoreDeps): void {
  ensureDir(home, d);
  writePrivate(join(dirOf(home), INDEX), `${JSON.stringify(index, null, 2)}\n`);
}

/** The master key of the sealed-file store: read (after a mode check), or created on first use — exclusively, so two first uses cannot each keep their own. */
function masterKey(home: string, d: KeyStoreDeps, create: boolean): Buffer {
  const path = join(dirOf(home), MASTER);
  if (!existsSync(path)) {
    if (!create) throw new KeyStoreError("the key store's master key is missing — the stored key cannot be read; set it again (opengate model key set <provider>)");
    ensureDir(home, d);
    try { writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" }); } catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") throw e; }
    try { chmodSync(path, 0o600); } catch { /* Windows */ }
  }
  privateFile(path, d);
  const key = readFileSync(path);
  if (key.length !== 32) throw new KeyStoreError("the key store's master key is not 32 bytes — refusing to use it; remove the model-keys directory and set the keys again");
  return key;
}

const sealedPath = (home: string, provider: string): string => join(dirOf(home), `${provider}.sealed`);

function checkName(provider: string): void {
  if (!validName(provider)) throw new KeyStoreError("a provider name is 1–32 of a-z 0-9 . _ - (starting with a letter or digit)");
}

/**
 * Store `value` as `provider`'s key. The keychain when there is one and it takes the value; otherwise the sealed file.
 * Replaces an earlier key in either place (the old copy is removed, not left behind). Returns where it went.
 */
export function setModelKey(home: string, provider: string, value: string, d: KeyStoreDeps = {}): KeyEntry & { fellBack?: string } {
  checkName(provider);
  if (typeof value !== "string" || !value.trim()) throw new KeyStoreError("refusing to store an empty key");
  if (Buffer.byteLength(value, "utf8") > MAX_KEY_BYTES) throw new KeyStoreError(`a key longer than ${MAX_KEY_BYTES} bytes is refused`);
  if (/[\r\n\u0000]/.test(value)) throw new KeyStoreError("a key cannot contain a line break or a NUL (it goes into one HTTP header)");
  const at = (d.now?.() ?? new Date()).toISOString();
  const index = readIndex(home);
  const before = index[provider];
  let entry: KeyEntry | null = null;
  let fellBack: string | undefined;
  const backend = d.noKeychain ? null : detectBackend(d.vault ?? {});
  if (backend) {
    try {
      vaultSet(vaultName(provider), value, d.vault ?? {});
      entry = { provider, place: "keychain", backend, at };
    } catch (e) {
      fellBack = scrub(`${backend} did not take the key (${e instanceof Error ? e.message.split("\n")[0] : "error"})`, value);
    }
  }
  if (!entry) {
    try {
      const key = masterKey(home, d, true);
      writePrivate(sealedPath(home, provider), `${seal(key, value, aadOf(provider))}\n`);
    } catch (e) {
      if (e instanceof KeyStoreError) throw e;
      throw new KeyStoreError(scrub(`the key could not be written: ${e instanceof Error ? e.message : "error"}`, value));
    }
    entry = { provider, place: "file", backend: "sealed-file", at };
  }
  // The other place's old copy goes: one key, one place.
  if (before && before.place !== entry.place) { try { removeFrom(home, provider, before.place, d); } catch { /* an orphan that cannot be removed is reported by `model key` as unlisted, not used */ } }
  index[provider] = entry;
  writeIndex(home, index, d);
  return fellBack ? { ...entry, fellBack } : entry;
}

function removeFrom(home: string, provider: string, place: KeyPlace, d: KeyStoreDeps): void {
  if (place === "keychain") { vaultRemove(vaultName(provider), d.vault ?? {}); return; }
  unlinkSync(sealedPath(home, provider));
  // The master key goes with the last sealed file: nothing is left to open with it.
  try { if (!readdirSync(dirOf(home)).some((f) => f.endsWith(".sealed"))) unlinkSync(join(dirOf(home), MASTER)); } catch { /* still in use or already gone */ }
}

/**
 * The key's value, for the request header and nothing else. `undefined` when no key is stored for this provider. Throws
 * `KeyStoreError` (never carrying the value) when one is recorded but cannot be read — a damaged or over-permissive file,
 * a keychain that no longer has it: the caller must refuse the call, not send it without a key.
 */
export function getModelKey(home: string, provider: string, d: KeyStoreDeps = {}): string | undefined {
  if (!validName(provider)) return undefined;
  const e = readIndex(home)[provider];
  if (!e) return undefined;
  if (e.place === "keychain") {
    const v = vaultGet(vaultName(provider), d.vault ?? {});
    if (v === undefined || v === "") throw new KeyStoreError(`the keychain (${e.backend}) no longer has the key for "${provider}" — set it again: opengate model key set ${provider}`);
    return v;
  }
  const path = sealedPath(home, provider);
  if (!existsSync(path)) throw new KeyStoreError(`the sealed key file for "${provider}" is missing — set it again: opengate model key set ${provider}`);
  privateFile(path, d);
  if (posix(d)) {
    const dirMode = statSync(dirOf(home)).mode & 0o777;
    if (dirMode & 0o022) throw new KeyStoreError(`${dirOf(home)} is writable by group/others (mode ${dirMode.toString(8)}) — refusing to use it; chmod 700`);
  }
  const key = masterKey(home, d, false);
  try { return unseal(key, readFileSync(path, "utf8").trim(), aadOf(provider)); } catch { throw new KeyStoreError(`the sealed key for "${provider}" does not open (damaged, or sealed under another master key or name) — set it again: opengate model key set ${provider}`); }
}

/** Remove a provider's key from wherever it is. False when none was stored. */
export function removeModelKey(home: string, provider: string, d: KeyStoreDeps = {}): boolean {
  checkName(provider);
  const index = readIndex(home);
  const e = index[provider];
  if (!e) return false;
  let problem: string | null = null;
  try { removeFrom(home, provider, e.place, d); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") problem = err instanceof Error ? err.message.split("\n")[0]! : "error"; }
  delete index[provider];
  writeIndex(home, index, d);
  if (problem && e.place === "file" && existsSync(sealedPath(home, provider))) throw new KeyStoreError(scrub(`the index entry is gone but ${sealedPath(home, provider)} could not be deleted: ${problem}`, undefined));
  return true;
}

/** Names and places only — what `model key`, `model list` and doctor may show. */
export function listModelKeys(home: string): KeyEntry[] {
  return Object.values(readIndex(home)).sort((a, b) => a.provider.localeCompare(b.provider));
}

export type KeyCheck = { provider: string; stored: boolean; readable: boolean; place: KeyPlace | null; backend: string | null; problem: string | null };

/** Can the stored key be read back right now? Opens it and discards it: the result carries no value, length or digest. */
export function testModelKey(home: string, provider: string, d: KeyStoreDeps = {}): KeyCheck {
  const e = validName(provider) ? readIndex(home)[provider] : undefined;
  if (!e) return { provider, stored: false, readable: false, place: null, backend: null, problem: null };
  try {
    const v = getModelKey(home, provider, d);
    return { provider, stored: true, readable: v !== undefined && v.length > 0, place: e.place, backend: e.backend, problem: null };
  } catch (err) {
    return { provider, stored: true, readable: false, place: e.place, backend: e.backend, problem: err instanceof KeyStoreError ? err.message : "the key could not be read" };
  }
}
