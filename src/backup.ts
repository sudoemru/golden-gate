/**
 * NA-001/002: a verified ledger backup, and a rehearsal that proves it would restore.
 *
 * The ledger is the raw material of everything else and it is one file. `backup` takes an online copy
 * (`VACUUM INTO`, consistent under concurrent writers), walks the hash chain ON THE COPY before keeping it,
 * and writes a sidecar next to it: event count, head id + hash, sha256 and size of the file. Only a copy
 * whose chain verified is kept; older generations are rotated out after the new one is in place.
 *
 * The witness is the chain itself: a backup is a restore point for this ledger only if the live ledger
 * still holds the backup's head event (same id, same hash) — the backup is a prefix of the live chain.
 * If it does not, the live ledger lost history the backup has (rolled back, rebuilt, or rewritten).
 * `rehearse` checks the file against its sidecar, verifies a scratch copy and compares heads; it never
 * touches the live ledger. Restoring is left to the operator: the rehearsal says what it would lose.
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ledger, type VerifyResult } from "./ledger.ts";
import { judgeSignature, signDoc, type DocSignature, type SignatureOptions } from "./backup-sign.ts";

export const BACKUP_KEEP = 3;
/** A backup older than this is reported as stale by doctor. */
export const BACKUP_STALE_DAYS = 7;
/** Free space needed before copying, as a multiple of the ledger's size (the copy, plus WAL headroom). */
const FREE_FACTOR = 1.5;

export type Sidecar = { v: 1; file: string; at: string; events: number; headId: number | null; head: string | null; sha256: string; bytes: number; unverifiable: number;
  /** Device-key signature over every other field (backup-sign.ts). Absent on backups made before signing. */
  signature?: DocSignature };
export type BackupResult = { ok: true; sidecar: Sidecar; path: string; removed: string[] } | { ok: false; reason: string };

const NAME = /^ledger-(\d{8}T\d{6}Z)\.db$/;
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const sha256File = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

export function headOf(path: string): { events: number; headId: number | null; head: string | null } {
  const d = new DatabaseSync(path, { readOnly: true });
  try {
    const n = (d.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const h = d.prepare("SELECT id, hash FROM events ORDER BY id DESC LIMIT 1").get() as { id: number; hash: string } | undefined;
    return { events: n, headId: h?.id ?? null, head: h?.hash ?? null };
  } finally {
    d.close();
  }
}

/** Walk the chain of a file that is not the live ledger (a scratch copy: opening it may set its journal mode). */
export function verifyCopy(path: string, env: Record<string, string | undefined>): VerifyResult {
  const l = new Ledger(path, env);
  try { return l.verify(); } finally { l.close(); }
}

export function listBackups(dir: string): Array<{ path: string; sidecar: Sidecar | null }> {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse().map((f) => {
    const path = join(dir, f);
    let sidecar: Sidecar | null = null;
    try { sidecar = JSON.parse(readFileSync(`${path}.json`, "utf8")) as Sidecar; } catch { /* no or unreadable sidecar: not a verified backup */ }
    return { path, sidecar };
  });
}

export function makeBackup(ledgerPath: string, dir: string, opts: { keep?: number; now?: Date; env?: Record<string, string | undefined>; /** Sign the sidecar with this home's device key. */ home?: string } = {}): BackupResult {
  const keep = Math.max(1, Math.floor(opts.keep ?? BACKUP_KEEP));
  const env = opts.env ?? process.env;
  if (!existsSync(ledgerPath)) return { ok: false, reason: `no ledger at ${ledgerPath}` };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const size = statSync(ledgerPath).size;
  try {
    const fs = statfsSync(dir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free < size * FREE_FACTOR) return { ok: false, reason: `not enough free space in ${dir}: ${free} bytes free, the copy needs about ${Math.ceil(size * FREE_FACTOR)}` };
  } catch { /* statfs unsupported: try anyway, VACUUM INTO fails cleanly on a full disk */ }

  const now = opts.now ?? new Date();
  const file = `ledger-${stamp(now)}.db`;
  const final = join(dir, file);
  if (existsSync(final)) return { ok: false, reason: `${file} already exists` };
  const scratch = mkdtempSync(join(tmpdir(), "og-backup-"));
  try {
    const tmp = join(scratch, file);
    const live = new DatabaseSync(ledgerPath, { readOnly: true });
    try { live.prepare("VACUUM INTO ?").run(tmp); } finally { live.close(); }
    const head = headOf(tmp);
    // Verified in place; the sha256 below is taken after, so it names the very bytes that verified.
    const v = verifyCopy(tmp, env);
    if (v.brokenAtId !== null) return { ok: false, reason: `the copy's hash chain breaks at event ${v.brokenAtId} — not kept (run \`opengate verify\` on the live ledger)` };
    const sidecar: Sidecar = { v: 1, file, at: now.toISOString(), ...head, sha256: sha256File(tmp), bytes: statSync(tmp).size, unverifiable: v.unverifiable };
    if (opts.home) sidecar.signature = signDoc(opts.home, sidecar);
    renameOrCopy(tmp, final);
    chmodSync(final, 0o600);
    writeFileSync(`${final}.json`, JSON.stringify(sidecar, null, 2) + "\n", { mode: 0o600 });
    // Rotate only after the new generation is in place, and only files this module named.
    const removed: string[] = [];
    for (const old of listBackups(dir).slice(keep)) {
      rmSync(old.path, { force: true });
      rmSync(`${old.path}.json`, { force: true });
      removed.push(basename(old.path));
    }
    return { ok: true, sidecar, path: final, removed };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The temp dir may be on another filesystem: rename fails across devices, so fall back to a copy. */
function renameOrCopy(from: string, to: string): void {
  try { renameSync(from, to); } catch { copyFileSync(from, to); }
}

export type Rehearsal = {
  ok: boolean;
  file: string;
  /** Each step, in order; the first failing one is the reason. */
  steps: Array<{ step: "sidecar" | "signature" | "integrity" | "chain" | "head" | "witness"; ok: boolean; detail: string }>;
  events: number | null;
  /** Live events newer than the backup's head: what a restore to this point would drop. */
  wouldLose: number | null;
};

export function rehearse(backupPath: string, ledgerPath: string, env: Record<string, string | undefined> = process.env, opts: { signature?: SignatureOptions } = {}): Rehearsal {
  const steps: Rehearsal["steps"] = [];
  const out = (ok: boolean, events: number | null = null, wouldLose: number | null = null): Rehearsal => ({ ok, file: basename(backupPath), steps, events, wouldLose });
  let sc: Sidecar;
  try {
    sc = JSON.parse(readFileSync(`${backupPath}.json`, "utf8")) as Sidecar;
    if (sc.v !== 1 || typeof sc.sha256 !== "string") throw new Error("unknown sidecar version");
    steps.push({ step: "sidecar", ok: true, detail: `${sc.events} events, head #${sc.headId ?? "-"}` });
  } catch (err) {
    steps.push({ step: "sidecar", ok: false, detail: `no readable sidecar (${err instanceof Error ? err.message : String(err)}): not a verified backup` });
    return out(false);
  }
  if (opts.signature) {
    // Before the file is even read: a sidecar nobody vouches for says nothing about the file beside it.
    const j = judgeSignature(sc, opts.signature);
    steps.push({ step: "signature", ok: j.ok, detail: j.detail });
    if (!j.ok) return out(false);
  }
  if (!existsSync(backupPath) || sha256File(backupPath) !== sc.sha256) {
    steps.push({ step: "integrity", ok: false, detail: "the file is missing or changed since the backup was made (sha256 differs)" });
    return out(false);
  }
  steps.push({ step: "integrity", ok: true, detail: `sha256 ${sc.sha256.slice(0, 12)}, ${sc.bytes} bytes` });

  const scratch = mkdtempSync(join(tmpdir(), "og-rehearse-"));
  try {
    const copy = join(scratch, "restore.db");
    copyFileSync(backupPath, copy);
    const v = verifyCopy(copy, env);
    if (v.brokenAtId !== null) {
      steps.push({ step: "chain", ok: false, detail: `chain breaks at event ${v.brokenAtId}` });
      return out(false, v.count);
    }
    steps.push({ step: "chain", ok: v.unverifiable === 0, detail: v.unverifiable ? `${v.count} events · ${v.unverifiable} encrypted event(s) unverifiable without OPENGATE_KEY` : `${v.count} events, intact` });
    if (v.unverifiable) return out(false, v.count);
    const h = headOf(copy);
    if (h.events !== sc.events || h.head !== sc.head) {
      steps.push({ step: "head", ok: false, detail: `the copy holds ${h.events} events (head ${h.head?.slice(0, 12) ?? "-"}), the sidecar says ${sc.events} (${sc.head?.slice(0, 12) ?? "-"})` });
      return out(false, h.events);
    }
    steps.push({ step: "head", ok: true, detail: `head #${h.headId ?? "-"} matches the sidecar` });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  const w = witness(sc, ledgerPath);
  steps.push({ step: "witness", ok: w.ok, detail: w.detail });
  return out(w.ok, sc.events, w.wouldLose);
}

/** Does the live ledger still hold this backup's head? Read-only on the live file. */
export function witness(sc: Pick<Sidecar, "headId" | "head" | "events">, ledgerPath: string): { ok: boolean; wouldLose: number | null; detail: string } {
  if (sc.headId === null) return { ok: true, wouldLose: null, detail: "the backup is an empty ledger" };
  if (!existsSync(ledgerPath)) return { ok: false, wouldLose: null, detail: "no live ledger to compare with" };
  const d = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const row = d.prepare("SELECT hash FROM events WHERE id = ?").get(sc.headId) as { hash: string } | undefined;
    const newer = (d.prepare("SELECT COUNT(*) AS n FROM events WHERE id > ?").get(sc.headId) as { n: number }).n;
    if (!row) return { ok: false, wouldLose: null, detail: `the live ledger has no event #${sc.headId}: it lost history this backup has (rolled back or rebuilt)` };
    if (row.hash !== sc.head) return { ok: false, wouldLose: null, detail: `live event #${sc.headId} has a different hash: the live chain was rewritten after this backup` };
    return { ok: true, wouldLose: newer, detail: `the live ledger extends this backup; a restore here would drop ${newer} newer event(s)` };
  } finally {
    d.close();
  }
}
