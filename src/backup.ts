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
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ledger, type VerifyResult } from "./ledger.ts";
import { judgeSignature, signDoc, type DocSignature, type SignatureOptions } from "./backup-sign.ts";
import { SEGMENT_NAME, coldDir, hasTierColumn } from "./ledger-cold.ts";

export const BACKUP_KEEP = 3;
/** A backup older than this is reported as stale by doctor. */
export const BACKUP_STALE_DAYS = 7;
/** Free space needed before copying, as a multiple of the ledger's size (the copy, plus WAL headroom). */
const FREE_FACTOR = 1.5;

/** A cold payload segment (ADR-037) the backup's ledger copy points at: immutable, so listed by digest and copied once. */
export type SidecarSegment = { file: string; sha256: string | null; bytes: number | null };
export type Sidecar = { v: 1; file: string; at: string; events: number; headId: number | null; head: string | null; sha256: string; bytes: number; unverifiable: number;
  /** Cold segments the ledger copy references, by digest (null = absent on this machine at backup time). Only present on a tiered ledger. */
  segments?: SidecarSegment[];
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

/** The cold segments a ledger file's rows point at, with their digests as found in `<home>/cold`. */
export function segmentList(ledgerCopy: string, home: string): SidecarSegment[] {
  const d = new DatabaseSync(ledgerCopy, { readOnly: true });
  let names: string[] = [];
  try {
    if (hasTierColumn(d)) names = (d.prepare("SELECT DISTINCT payload_tier AS t FROM events WHERE payload_tier IS NOT NULL ORDER BY t").all() as Array<{ t: string }>).map((r) => r.t);
  } finally { d.close(); }
  return names.map((file) => {
    const p = join(coldDir(home), file);
    if (!SEGMENT_NAME.test(file) || !existsSync(p)) return { file, sha256: null, bytes: null };
    return { file, sha256: sha256File(p), bytes: statSync(p).size };
  });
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
    const segments = segmentList(tmp, opts.home ?? dirname(ledgerPath));
    const lost = segments.filter((g) => g.sha256 === null).map((g) => g.file);
    if (lost.length) return { ok: false, reason: `cold payload segment(s) missing beside the ledger: ${lost.join(", ")} — a backup without them would not restore the payloads; put them back in ${coldDir(opts.home ?? dirname(ledgerPath))} first` };
    if (segments.length) {
      sidecar.segments = segments;
      // Immutable, so copied once: the backup dir keeps its own `cold/` and a restore point does not depend on the live one.
      const keepDir = join(dir, "cold");
      for (const g of segments) {
        if (g.sha256 === null) continue;
        const to = join(keepDir, g.file);
        if (existsSync(to)) {
          if (sha256File(to) === g.sha256) continue;
          // Segments are immutable: a different file under the same name means one of them changed. Never overwrite a restore point's copy.
          return { ok: false, reason: `cold segment ${g.file} in ${keepDir} differs from the one beside the ledger — one of them changed; inspect both, nothing was backed up` };
        }
        mkdirSync(keepDir, { recursive: true, mode: 0o700 });
        copyFileSync(join(coldDir(opts.home ?? dirname(ledgerPath)), g.file), to);
        chmodSync(to, 0o400);
        if (sha256File(to) !== g.sha256) { rmSync(to, { force: true }); return { ok: false, reason: `cold segment ${g.file} changed while it was being copied — nothing was backed up` }; }
      }
    }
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
  steps: Array<{ step: "sidecar" | "signature" | "integrity" | "chain" | "head" | "segments" | "witness"; ok: boolean; detail: string }>;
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
    // The segments the COPY points at are the truth, not the sidecar: a sidecar that omits one cannot hide it.
    const referenced = segmentList(copy, dirname(ledgerPath)).map((g) => g.file).sort();
    const listed = (sc.segments ?? []).map((g) => g.file).sort();
    if (JSON.stringify(referenced) !== JSON.stringify(listed)) {
      steps.push({ step: "segments", ok: false, detail: `the backup's ledger points at cold segment(s) [${referenced.join(", ") || "none"}] but its sidecar lists [${listed.join(", ") || "none"}]` });
      return out(false, h.events);
    }
    if (sc.segments?.length) {
      // ADR-037 §2.5: every cold segment the backup lists must be present beside the live ledger and match its digest.
      const bad: string[] = [];
      for (const g of sc.segments) {
        // The restore point must carry its own copy (`<backups>/cold/`): a live segment says nothing about a restore after the live ledger is lost.
        const p = join(dirname(backupPath), "cold", g.file);
        if (g.sha256 === null) bad.push(`${g.file} (absent when the backup was made)`);
        else if (!SEGMENT_NAME.test(g.file) || !existsSync(p)) bad.push(`${g.file} (missing from the backup)`);
        else if (sha256File(p) !== g.sha256) bad.push(`${g.file} (digest differs)`);
      }
      steps.push({ step: "segments", ok: bad.length === 0, detail: bad.length ? `cold segment problem: ${bad.join("; ")}` : `${sc.segments.length} cold segment(s) present and matching` });
      if (bad.length) return out(false, h.events);
    }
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
