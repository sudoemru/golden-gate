/**
 * Off-machine backup: the ledger (and with it the distilled brain) and the home policy, sealed on this
 * machine and kept on the user's OWN sync hub (folder / ssh / S3 / WebDAV / git / server).
 *
 * The hub abstraction is an append-only log of `<device8>/<seq>.ogr` blobs of at most 8 MiB, so a backup is two
 * such "devices", both made up here and not real sync devices:
 *   - the chunk directory: seq 1 a small sealed marker, seq 2.. the archive cut into 4 MiB pieces;
 *   - the manifest directory: seq 1 the sealed manifest (sha256, size, created, ledger head), written LAST.
 * A backup therefore exists exactly when its manifest does — an interrupted upload is invisible, never half-restored.
 *
 * Everything off the machine is AES-256-GCM. Each record's AAD names its role, directory and position, so a
 * chunk moved to another backup or another slot does not open. The key is derived per backup from either
 * OPENGATE_BACKUP_KEY (a passphrase or 32 bytes; scrypt) or, when that is unset, the sync base key (HKDF). The hub holder
 * sees directory names, record counts and sizes — nothing else. A lost key is a lost backup: that is the point.
 *
 * `verifyHubBackup` is the restore drill: download, authenticate every chunk, check size and sha256 against the
 * manifest, walk the ledger's hash chain on the unpacked copy and compare its head with the manifest — all in a
 * scratch directory, never touching the home. `restoreFromHub` runs the same drill and only then installs, and
 * refuses a non-empty home without `force` (with it, the old files are moved aside, never deleted).
 */
import { judgeSignature, signDoc, type DocSignature, type SignatureOptions } from "./backup-sign.ts";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headOf, makeBackup, verifyCopy } from "./backup.ts";
import { redact } from "./redact.ts";
import { MAX_BLOB_BYTES, type SyncHub } from "./sync-hub.ts";
import { DefaultSyncKeyStore } from "./sync-keys.ts";

export const REMOTE_BACKUP_STALE_HOURS = 26;
export const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;
export const DEFAULT_REMOTE_KEEP = 7;
const MAX_CHUNK_BYTES = 6 * 1024 * 1024;
const MAGIC = Buffer.from("OGB1");
const FILES = ["ledger.db", "policy.json"] as const;
const POLICY_MAX = 4 * 1024 * 1024;

export type BackupKey = { kdf: "passphrase" | "sync"; secret: Buffer };

export type Manifest = {
  v: 1;
  id: string;
  created: string;
  chunkDir: string;
  chunks: number;
  chunkBytes: number;
  plainBytes: number;
  plainSha256: string;
  files: Array<{ name: string; bytes: number }>;
  ledger: { events: number; headId: number | null; head: string | null; unverifiable: number };
  /** Device-key signature over every other field (backup-sign.ts). Absent on backups made before signing. */
  signature?: DocSignature;
};

export type Step = { step: "manifest" | "signature" | "download" | "integrity" | "chain" | "head"; ok: boolean; detail: string };

// ── key ──────────────────────────────────────────────────────────────────────

/**
 * OPENGATE_BACKUP_KEY wins (a passphrase of at least 16 characters, or 32 bytes as base64/64 hex); without it the
 * sync base key is used. Throws a message that names the remedy; never echoes a key.
 */
export function resolveBackupKey(env: NodeJS.ProcessEnv = process.env, home?: string): BackupKey {
  const raw = env.OPENGATE_BACKUP_KEY;
  if (raw) {
    if (/^[a-f0-9]{64}$/i.test(raw)) return { kdf: "passphrase", secret: Buffer.from(raw, "hex") };
    if (raw.length < 16) throw new Error("OPENGATE_BACKUP_KEY is too short: use a passphrase of at least 16 characters (or 32 random bytes as base64/hex)");
    return { kdf: "passphrase", secret: Buffer.from(raw, "utf8") };
  }
  let sync: Buffer | undefined;
  try { sync = new DefaultSyncKeyStore(env, home).get(); } catch { /* an unreadable sync key is the same as none here */ }
  if (sync) return { kdf: "sync", secret: sync };
  throw new Error("no backup key: set OPENGATE_BACKUP_KEY (a passphrase of 16+ characters you will not lose — it is the only way back in), or pair this home for sync so the sync key can be used");
}

const keyCache = new Map<string, Buffer>();
function deriveKey(k: BackupKey, id: string): Buffer {
  const cacheKey = `${k.kdf}|${createHash("sha256").update(k.secret).digest("hex")}|${id}`;
  const hit = keyCache.get(cacheKey);
  if (hit) return hit;
  const key = k.kdf === "passphrase"
    ? scryptSync(k.secret, `og-backup/v1|${id}`, 32, { N: 16384, r: 8, p: 1 })
    : Buffer.from(hkdfSync("sha256", k.secret, Buffer.from(id), "opengate-backup/v1", 32));
  if (keyCache.size > 64) keyCache.clear();
  keyCache.set(cacheKey, key);
  return key;
}

const aad = (role: string, dir: string, seq: number) => Buffer.from(`og-backup/v1|${role}|${dir}|${seq}`);

function seal(k: BackupKey, id: string, role: string, dir: string, seq: number, plain: Buffer): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey(k, id), nonce);
  c.setAAD(aad(role, dir, seq));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, Buffer.from([k.kdf === "sync" ? 2 : 1]), nonce, ct, c.getAuthTag()]);
}

function open(k: BackupKey, id: string, role: string, dir: string, seq: number, blob: Buffer): Buffer {
  if (blob.length < 4 + 1 + 12 + 16 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error("not a backup record");
  if (blob[4] !== (k.kdf === "sync" ? 2 : 1)) throw new Error("made with a different kind of key (passphrase vs sync key)");
  const d = createDecipheriv("aes-256-gcm", deriveKey(k, id), blob.subarray(5, 17));
  d.setAAD(aad(role, dir, seq));
  d.setAuthTag(blob.subarray(blob.length - 16));
  try { return Buffer.concat([d.update(blob.subarray(17, blob.length - 16)), d.final()]); } catch { throw new Error("authentication failed (wrong key, or the record was altered or moved)"); }
}

// ── archive: [{"n":name,"b":bytes}\n bytes]… ─────────────────────────────────

function packArchive(out: string, files: Array<{ name: string; path: string }>): Array<{ name: string; bytes: number }> {
  const fd = openSync(out, "w", 0o600);
  const listed: Array<{ name: string; bytes: number }> = [];
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (const f of files) {
      const bytes = statSync(f.path).size;
      writeSync(fd, `${JSON.stringify({ n: f.name, b: bytes })}\n`);
      const src = openSync(f.path, "r");
      try {
        for (let left = bytes; left > 0;) {
          const n = readSync(src, buf, 0, Math.min(buf.length, left), null);
          if (n <= 0) throw new Error(`${f.name} changed while it was being read`);
          writeSync(fd, buf, 0, n);
          left -= n;
        }
      } finally { closeSync(src); }
      listed.push({ name: f.name, bytes });
    }
  } finally { closeSync(fd); }
  return listed;
}

function unpackArchive(archive: string, outDir: string): Array<{ name: string; bytes: number }> {
  const fd = openSync(archive, "r");
  const total = statSync(archive).size;
  const listed: Array<{ name: string; bytes: number }> = [];
  try {
    let pos = 0;
    const buf = Buffer.allocUnsafe(1024 * 1024);
    while (pos < total) {
      const head = Buffer.allocUnsafe(Math.min(512, total - pos));
      readSync(fd, head, 0, head.length, pos);
      const nl = head.indexOf(10);
      if (nl < 0) throw new Error("archive header is malformed");
      const meta = JSON.parse(head.subarray(0, nl).toString("utf8")) as { n?: unknown; b?: unknown };
      if (typeof meta.n !== "string" || !(FILES as readonly string[]).includes(meta.n) || typeof meta.b !== "number" || !Number.isSafeInteger(meta.b) || meta.b < 0) throw new Error("archive holds an entry this version does not restore");
      pos += nl + 1;
      if (pos + meta.b > total) throw new Error("archive is truncated");
      const out = openSync(join(outDir, meta.n), "w", 0o600);
      try {
        for (let left = meta.b; left > 0;) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, left), pos);
          if (n <= 0) throw new Error("archive is truncated");
          writeSync(out, buf, 0, n);
          pos += n;
          left -= n;
        }
      } finally { closeSync(out); }
      listed.push({ name: meta.n, bytes: meta.b });
    }
  } finally { closeSync(fd); }
  return listed;
}

// ── hub layout ───────────────────────────────────────────────────────────────

const chunkDirOf = (id: string) => createHash("sha256").update(`og-backup-chunks|${id}`).digest("hex").slice(0, 8);
const errText = (e: unknown) => redact(e instanceof Error ? e.message : String(e));
const ID = /^[a-f0-9]{8}$/;

export type Listing = { backups: Manifest[]; /** candidate directories that did not open with this key */ foreign: number };

export async function listHubBackups(hub: SyncHub, key: BackupKey): Promise<Listing> {
  const heads = await hub.heads();
  const backups: Manifest[] = [];
  let foreign = 0;
  for (const [dir, head] of Object.entries(heads)) {
    if (head !== 1) continue; // chunk directories hold a marker plus data (head ≥ 2)
    const recs = await hub.get(dir, 0);
    const rec = recs.find((r) => r.seq === 1);
    try {
      if (!rec) throw new Error("empty");
      const m = JSON.parse(open(key, dir, "manifest", dir, 1, rec.blob).toString("utf8")) as Manifest;
      if (m.v !== 1 || m.id !== dir || !ID.test(m.chunkDir) || !Number.isSafeInteger(m.chunks) || m.chunks < 0) throw new Error("bad manifest");
      backups.push(m);
    } catch { foreign++; }
  }
  backups.sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id));
  return { backups, foreign };
}

// ── upload ───────────────────────────────────────────────────────────────────

export type BackupOptions = {
  home: string;
  ledgerPath: string;
  key: BackupKey;
  keep?: number;
  now?: Date;
  env?: Record<string, string | undefined>;
  chunkBytes?: number;
  /** Test seam: write the manifest without a signature, as versions before backup signing did. */
  unsigned?: boolean;
};
export type UploadResult = { ok: true; manifest: Manifest; pruned: string[]; note?: string } | { ok: false; reason: string };

export async function backupToHub(hub: SyncHub, o: BackupOptions): Promise<UploadResult> {
  const env = o.env ?? process.env;
  const keep = Math.max(1, Math.floor(o.keep ?? DEFAULT_REMOTE_KEEP));
  const chunkBytes = Math.min(MAX_CHUNK_BYTES, Math.max(1024, Math.floor(o.chunkBytes ?? DEFAULT_CHUNK_BYTES)));
  if (chunkBytes + 64 > MAX_BLOB_BYTES) return { ok: false, reason: "chunk size exceeds the hub record limit" };
  const now = o.now ?? new Date();
  const scratch = mkdtempSync(join(tmpdir(), "og-brem-"));
  try {
    // A consistent copy whose own chain verified (VACUUM INTO) — the very bytes that get sealed.
    const stage = makeBackup(o.ledgerPath, join(scratch, "stage"), { keep: 1, now, env });
    if (!stage.ok) return { ok: false, reason: stage.reason };
    const files = [{ name: "ledger.db", path: stage.path }];
    const policy = join(o.home, "policy.json");
    if (existsSync(policy) && statSync(policy).size <= POLICY_MAX) files.push({ name: "policy.json", path: policy });
    const archive = join(scratch, "archive.bin");
    const listed = packArchive(archive, files);

    let id = "";
    let chunkDir = "";
    const taken = await hub.heads();
    for (let i = 0; i < 16; i++) {
      id = randomBytes(4).toString("hex");
      chunkDir = chunkDirOf(id);
      if (!(id in taken) && !(chunkDir in taken) && id !== chunkDir) break;
      id = "";
    }
    if (!id) return { ok: false, reason: "could not find a free backup id on the hub" };

    const plainBytes = statSync(archive).size;
    const sha = createHash("sha256");
    const fd = openSync(archive, "r");
    let chunks = 0;
    try {
      await hub.put(chunkDir, 1, seal(o.key, id, "marker", chunkDir, 1, Buffer.from(JSON.stringify({ id }))));
      const buf = Buffer.allocUnsafe(chunkBytes);
      for (let left = plainBytes; left > 0;) {
        const want = Math.min(chunkBytes, left);
        let got = 0;
        while (got < want) {
          const n = readSync(fd, buf, got, want - got, null);
          if (n <= 0) throw new Error("archive ended early");
          got += n;
        }
        const piece = buf.subarray(0, want);
        sha.update(piece);
        chunks++;
        await hub.put(chunkDir, chunks + 1, seal(o.key, id, "chunk", chunkDir, chunks + 1, piece));
        left -= want;
      }
    } finally { closeSync(fd); }

    const manifest: Manifest = {
      v: 1, id, created: now.toISOString(), chunkDir, chunks, chunkBytes, plainBytes, plainSha256: sha.digest("hex"), files: listed,
      ledger: { events: stage.sidecar.events, headId: stage.sidecar.headId, head: stage.sidecar.head, unverifiable: stage.sidecar.unverifiable },
    };
    if (!o.unsigned) manifest.signature = signDoc(o.home, manifest);
    // Last: the backup exists from this record on.
    await hub.put(id, 1, seal(o.key, id, "manifest", id, 1, Buffer.from(JSON.stringify(manifest))));

    const out: { ok: true; manifest: Manifest; pruned: string[]; note?: string } = { ok: true, manifest, pruned: [] };
    const all = (await listHubBackups(hub, o.key)).backups;
    const surplus = all.filter((m) => m.id !== id).slice(Math.max(0, keep - 1));
    if (surplus.length) {
      if (!hub.purge) out.note = `this hub cannot delete records (${hub.address.split(":")[0]}), so ${surplus.length} older backup(s) beyond --keep ${keep} were kept; remove them on the hub yourself`;
      else {
        for (const m of surplus) {
          try { await hub.purge(m.id); await hub.purge(m.chunkDir); out.pruned.push(m.id); } catch (e) { out.note = `retention stopped at ${m.id}: ${errText(e)}`; break; }
        }
      }
    }
    return out;
  } catch (e) {
    return { ok: false, reason: errText(e) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ── the drill: download → authenticate → hash → chain → head ─────────────────

type Drill = { ok: boolean; steps: Step[]; manifest: Manifest | null; dir: string; events: number | null };

async function drill(hub: SyncHub, key: BackupKey, o: { id?: string; env?: Record<string, string | undefined>; signature?: SignatureOptions }, scratch: string): Promise<Drill> {
  const steps: Step[] = [];
  const out = join(scratch, "out");
  mkdirSync(out, { recursive: true });
  const fail = (step: Step["step"], detail: string, manifest: Manifest | null = null): Drill => { steps.push({ step, ok: false, detail }); return { ok: false, steps, manifest, dir: out, events: null }; };

  let manifest: Manifest | undefined;
  try {
    const l = await listHubBackups(hub, key);
    manifest = o.id ? l.backups.find((m) => m.id === o.id) : l.backups[0];
    if (!manifest) return fail("manifest", o.id ? `no backup ${o.id} opens with this key on ${hub.address}` : l.foreign ? `no backup opens with this key on ${hub.address} (${l.foreign} unreadable record set(s): wrong key, or not backups)` : `no backup on ${hub.address}`);
    steps.push({ step: "manifest", ok: true, detail: `${manifest.id}, ${manifest.created}, ${manifest.ledger.events} events, head #${manifest.ledger.headId ?? "-"}` });
  } catch (e) { return fail("manifest", errText(e)); }
  if (o.signature) {
    // Before a single chunk is downloaded: an unauthenticated manifest decides nothing about what gets restored.
    const j = judgeSignature(manifest, o.signature);
    if (!j.ok) return fail("signature", j.detail, manifest);
    steps.push({ step: "signature", ok: true, detail: j.detail });
  }

  const archive = join(scratch, "archive.bin");
  try {
    const recs = await hub.get(manifest.chunkDir, 0);
    const seqs = recs.map((r) => r.seq);
    const expected = Array.from({ length: manifest.chunks + 1 }, (_, i) => i + 1);
    const missing = expected.filter((s) => !seqs.includes(s));
    if (missing.length) return fail("download", `chunk(s) missing on the hub: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? "…" : ""} (expected ${manifest.chunks} + marker)`, manifest);
    if (seqs.length !== expected.length) return fail("download", `the hub holds ${seqs.length} records, the manifest expects ${expected.length}`, manifest);
    open(key, manifest.id, "marker", manifest.chunkDir, 1, recs.find((r) => r.seq === 1)!.blob);
    const fd = openSync(archive, "w", 0o600);
    const sha = createHash("sha256");
    let bytes = 0;
    try {
      for (const r of recs.filter((x) => x.seq > 1).sort((a, b) => a.seq - b.seq)) {
        const plain = open(key, manifest.id, "chunk", manifest.chunkDir, r.seq, r.blob);
        sha.update(plain);
        writeSync(fd, plain);
        bytes += plain.length;
      }
    } finally { closeSync(fd); }
    steps.push({ step: "download", ok: true, detail: `${manifest.chunks} chunk(s), every one authenticated` });
    if (bytes !== manifest.plainBytes) return fail("integrity", `size ${bytes} bytes, the manifest says ${manifest.plainBytes}`, manifest);
    if (sha.digest("hex") !== manifest.plainSha256) return fail("integrity", "sha256 differs from the manifest", manifest);
    steps.push({ step: "integrity", ok: true, detail: `sha256 ${manifest.plainSha256.slice(0, 12)}, ${bytes} bytes` });
  } catch (e) { return fail(steps.some((s) => s.step === "download") ? "integrity" : "download", errText(e), manifest); }

  try {
    const listed = unpackArchive(archive, out);
    if (JSON.stringify(listed) !== JSON.stringify(manifest.files)) return fail("integrity", "the archive's file list differs from the manifest", manifest);
    const db = join(out, "ledger.db");
    if (!existsSync(db)) return fail("chain", "the backup holds no ledger", manifest);
    const v = verifyCopy(db, o.env ?? process.env);
    if (v.brokenAtId !== null) return fail("chain", `chain breaks at event ${v.brokenAtId}`, manifest);
    steps.push({ step: "chain", ok: true, detail: v.unverifiable ? `${v.count} events · ${v.unverifiable} encrypted event(s) cannot be checked without OPENGATE_KEY` : `${v.count} events, intact` });
    const h = headOf(db);
    if (h.events !== manifest.ledger.events || h.head !== manifest.ledger.head) return fail("head", `the ledger holds ${h.events} events (head ${h.head?.slice(0, 12) ?? "-"}), the manifest says ${manifest.ledger.events} (${manifest.ledger.head?.slice(0, 12) ?? "-"})`, manifest);
    steps.push({ step: "head", ok: true, detail: `head #${h.headId ?? "-"} matches the manifest` });
    return { ok: true, steps, manifest, dir: out, events: h.events };
  } catch (e) { return fail(steps.some((s) => s.step === "chain") ? "head" : "chain", errText(e), manifest); }
}

export type VerifyResult = { ok: boolean; steps: Step[]; id: string | null; events: number | null; created: string | null };

/** The restore drill. Reads the hub, writes only to a scratch directory that is removed afterwards. */
export async function verifyHubBackup(hub: SyncHub, key: BackupKey, o: { id?: string; env?: Record<string, string | undefined>; signature?: SignatureOptions } = {}): Promise<VerifyResult> {
  const scratch = mkdtempSync(join(tmpdir(), "og-bver-"));
  try {
    const d = await drill(hub, key, o, scratch);
    return { ok: d.ok, steps: d.steps, id: d.manifest?.id ?? null, events: d.events, created: d.manifest?.created ?? null };
  } catch (e) {
    return { ok: false, steps: [{ step: "download", ok: false, detail: errText(e) }], id: null, events: null, created: null };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// ── restore ──────────────────────────────────────────────────────────────────

export type RestoreOptions = { targetHome: string; force: boolean; id?: string; env?: Record<string, string | undefined>; now?: Date; signature?: SignatureOptions };
export type RestoreResult =
  | { ok: true; id: string; events: number; target: string; movedAside: string[]; steps: Step[] }
  | { ok: false; reason: string; steps: Step[] };

const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export async function restoreFromHub(hub: SyncHub, key: BackupKey, o: RestoreOptions): Promise<RestoreResult> {
  const scratch = mkdtempSync(join(tmpdir(), "og-brst-"));
  try {
    const target = o.targetHome;
    const ledger = join(target, "ledger.db");
    const policy = join(target, "policy.json");
    const occupied = (existsSync(ledger) && statSync(ledger).size > 0) || existsSync(policy);
    // Checked before any download: a refusal costs nothing.
    if (occupied && !o.force) return { ok: false, reason: `${target} is not empty (it holds a ledger or policy): restore into a new home with --target, or pass --force to set the current files aside and restore over them`, steps: [] };
    const d = await drill(hub, key, { id: o.id, env: o.env, signature: o.signature }, scratch);
    if (!d.ok || !d.manifest) return { ok: false, reason: `the drill failed at '${d.steps.at(-1)?.step ?? "manifest"}': ${d.steps.at(-1)?.detail ?? "unknown"} — nothing was written`, steps: d.steps };

    mkdirSync(target, { recursive: true, mode: 0o700 });
    const aside: string[] = [];
    const tag = `.pre-restore-${stampOf(o.now ?? new Date())}`;
    for (const name of ["ledger.db", "ledger.db-wal", "ledger.db-shm", "policy.json"]) {
      const p = join(target, name);
      if (existsSync(p)) { renameSync(p, `${p}${tag}`); aside.push(`${name}${tag}`); }
    }
    for (const f of d.manifest.files) {
      const final = join(target, f.name);
      const tmp = `${final}.restoring-${process.pid}`;
      copyFileSync(join(d.dir, f.name), tmp);
      chmodSync(tmp, 0o600);
      renameSync(tmp, final);
    }
    return { ok: true, id: d.manifest.id, events: d.events ?? 0, target, movedAside: aside, steps: d.steps };
  } catch (e) {
    return { ok: false, reason: errText(e), steps: [] };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// ── state: last success and the recorded schedule (read by doctor) ───────────

export type RemoteState = {
  v: 1;
  lastOkAt?: string | null;
  lastOkId?: string | null;
  lastTo?: string | null;
  lastVerifiedAt?: string | null;
  lastFailAt?: string | null;
  lastFail?: string | null;
  schedule?: { to: string; time: string; keep?: number; recordedAt: string };
};
const statePath = (home: string) => join(home, "backup-remote.json");

export function readRemoteState(home: string): RemoteState | null {
  try {
    const s = JSON.parse(readFileSync(statePath(home), "utf8")) as RemoteState;
    return s && s.v === 1 ? s : null;
  } catch { return null; }
}

export function writeRemoteState(home: string, patch: Partial<Omit<RemoteState, "v">>): RemoteState {
  const next: RemoteState = { ...(readRemoteState(home) ?? { v: 1 }), ...patch, v: 1 };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${statePath(home)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, statePath(home));
  return next;
}

/** An address as it may be stored or printed: no user info, no query string. */
export function sanitizeAddress(address: string): string {
  return redact(address.replace(/^([a-z0-9+.-]+:\/\/)[^/@]*@/i, "$1").replace(/[?#].*$/, ""));
}

// ── schedule: lines for the operator to install; this module installs nothing ─

export type ScheduleFormat = "cron" | "systemd" | "launchd" | "schtasks";
export type ScheduleInput = {
  os: NodeJS.Platform | string;
  format?: ScheduleFormat;
  to: string;
  time: string;
  keep: number;
  node: string;
  cli: string;
  home: string;
  user?: string;
};
export type ScheduleOut = { format: ScheduleFormat; text: string; notes: string[] };

const shq = (v: string) => `'${v.replaceAll("'", `'"'"'`)}'`;
const shqIf = (v: string) => (/^[A-Za-z0-9_./:@%+=,-]+$/.test(v) ? v : shq(v));
const xml = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const dq = (v: string) => `"${v.replaceAll('"', '\\"')}"`;

export function scheduleLines(i: ScheduleInput): ScheduleOut {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(i.time);
  if (!m) throw new Error("time must be HH:MM (24-hour, local time)");
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  const hh = String(hour).padStart(2, "0");
  const format: ScheduleFormat = i.format ?? (i.os === "darwin" ? "launchd" : i.os === "win32" ? "schtasks" : "cron");
  const args = ["backup", "--to", i.to, "--keep", String(i.keep)];
  const envFile = `${i.home.replace(/[\\/]+$/, "")}/backup.env`;
  const log = `${i.home.replace(/[\\/]+$/, "")}/logs/backup.log`;
  const keyNote = "the key is not in this line: keep OPENGATE_BACKUP_KEY (and the hub's own credentials, e.g. AWS_ACCESS_KEY_ID / OPENGATE_WEBDAV_USER) in a 0600 env file the job reads";
  if (format === "cron") {
    const cmd = `set -a; [ -r ${shqIf(envFile)} ] && . ${shqIf(envFile)}; set +a; OPENGATE_HOME=${shqIf(i.home)} ${shq(i.node)} ${shq(i.cli)} backup --to ${shq(i.to)} --keep ${i.keep} >> ${shqIf(log)} 2>&1`;
    return {
      format,
      text: `# opengate off-machine backup, daily ${hh}:${m[2]} local time (add with \`crontab -e\`)\n${minute} ${hour} * * * ${cmd.replaceAll("%", "\\%")}\n`,
      notes: [keyNote, "cron has no desktop keychain: the sync key in your login keychain is not readable from cron, so set OPENGATE_BACKUP_KEY in the env file", "nothing was installed"],
    };
  }
  if (format === "systemd") {
    const exec = `${shq(i.node)} ${shq(i.cli)} backup --to ${shq(i.to)} --keep ${i.keep}`.replaceAll("%", "%%");
    return {
      format,
      text: [
        "# ~/.config/systemd/user/opengate-backup.service",
        "[Unit]", "Description=Golden Gate off-machine backup", "",
        "[Service]", "Type=oneshot", `Environment=OPENGATE_HOME=${i.home.replaceAll("%", "%%")}`, `EnvironmentFile=-${envFile.replaceAll("%", "%%")}`, `ExecStart=${exec}`, "",
        "# ~/.config/systemd/user/opengate-backup.timer",
        "[Unit]", "Description=Golden Gate off-machine backup, daily", "",
        "[Timer]", `OnCalendar=*-*-* ${hh}:${m[2]}:00`, "Persistent=true", "",
        "[Install]", "WantedBy=timers.target", "",
      ].join("\n"),
      notes: [keyNote, "enable with: systemctl --user daemon-reload && systemctl --user enable --now opengate-backup.timer (add `loginctl enable-linger` to run while logged out)", "nothing was installed"],
    };
  }
  if (format === "launchd") {
    const argsXml = [i.node, i.cli, ...args].map((a) => `    <string>${xml(a)}</string>`).join("\n");
    return {
      format,
      text: [
        "<!-- ~/Library/LaunchAgents/run.opengate.backup.plist -->",
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "  <key>Label</key><string>run.opengate.backup</string>",
        "  <key>ProgramArguments</key><array>", argsXml, "  </array>",
        `  <key>EnvironmentVariables</key><dict><key>OPENGATE_HOME</key><string>${xml(i.home)}</string></dict>`,
        `  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>`,
        `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
        `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
        "</dict></plist>", "",
      ].join("\n"),
      notes: ["launchd cannot read an env file: a LaunchAgent can read your login keychain, so the sync key works as it is; for OPENGATE_BACKUP_KEY add it to EnvironmentVariables in a plist only you can read (chmod 600)", "load with: launchctl load ~/Library/LaunchAgents/run.opengate.backup.plist", "nothing was installed"],
    };
  }
  const tr = [i.node, i.cli, ...args].map((a) => dq(a)).join(" ");
  return {
    format,
    text: `schtasks /Create /SC DAILY /ST ${hh}:${m[2]} /TN "OpenGate Backup" /TR ${dq(tr)} /F\n`,
    notes: ["run in a normal (non-elevated) prompt as the user whose home it backs up", "Task Scheduler cannot read an env file: set OPENGATE_BACKUP_KEY (and the hub's own credentials) as user environment variables with `setx`", "nothing was installed"],
  };
}
