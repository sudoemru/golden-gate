/**
 * ADR-037 decision A, first layer: offload the PAYLOAD of old, high-volume events to immutable cold segment files, keep
 * every row. OFF BY DEFAULT: nothing here runs unless the operator runs `opengate maintain --tier --apply`.
 *
 * What moves: `payload` text of rows older than the boundary whose type is on TIERABLE_TYPES (an ALLOW list, so a new
 * event type that the gate or the brain reads as state stays hot until someone decides otherwise — the ADR's "named
 * constant", inverted for safety), excluding write-tool calls (staleness reads them), rows a fact/note/task/report/goal
 * cites (`why` must not need a cold read) and sealed rows when no key is loaded.
 *
 * What stays: the row skeleton, `payload_bytes`, `prev_hash`, `hash`. The hash already commits to the payload (ADR-003),
 * so a cold payload that changed no longer reproduces the stored hash. The chain also records `PayloadsTiered`
 * {segment, firstId, lastId, count, bytes, sha256} in the SAME transaction that clears the payloads.
 *
 * Not in this layer (ADR §4 steps 4-5): holds, anchor v2 segment digest, re-keying cold segments. `why`, `history`, `bundle`,
 * `compliance` and `restore` read through `payloadOf` (ledger-cold.ts, `attachCold`); the backup sidecar lists the segments. A
 * reader that does not know about tiering sees `payload: null` and `offloadedTo` on the event — never invented content.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, fsyncSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { eventHash, type ColdReader, type Ledger } from "./ledger.ts";
import { ENC_PREFIX, isSealed, unseal } from "./crypto.ts";
import { COLD_DIR, SEGMENT_NAME, coldDir, coldReader, hasTierColumn, payloadOf } from "./ledger-cold.ts";

export { COLD_DIR, attachCold, coldDir, coldReader, hasTierColumn, payloadOf } from "./ledger-cold.ts";
import { planHash } from "./plan-hash.ts";
import { listBackups } from "./backup.ts";
import { checkSigned, signDoc, type DocSignature } from "./backup-sign.ts";

export const TIER_RECEIPT = "PayloadsTiered";
export const DEFAULT_TIER_DAYS = 90;
/** High-volume event types whose old payloads may move. Everything else is state somebody reads and stays hot. */
export const TIERABLE_TYPES = ["PostToolUse", "PreToolUse", "UserPromptSubmit", "Stop", "SessionStart", "SubagentStop", "Notification", "PreCompact"] as const;
/** Calls whose payload the staleness timeline reads (Ledger.writeEvents): never offloaded, whatever their age. */
export const WRITE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"] as const;
const BATCH = 400;
const DAY = 86_400_000;

const openDb = (path: string, readOnly = false): DatabaseSync => {
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  return new Database(path, readOnly ? { readOnly: true } : {});
};
/** Make a rename in `dir` durable. Throws when it cannot (Windows has no directory fsync and is exempt): tiering then refuses before it clears anything. */
function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");


const columns = (db: DatabaseSync): string[] => (db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name);
/** Lazy, only when someone applies a tier: ledgers that never tier keep their schema byte-for-byte. */
export function ensureTierColumn(db: DatabaseSync): void {
  if (!hasTierColumn(db)) db.exec("ALTER TABLE events ADD COLUMN payload_tier TEXT");
}

/** Tables that cite an event as their evidence (`*_sources` with an `event_id`): their rows stay hot. */
function citingTables(db: DatabaseSync): string[] {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%\\_sources' ESCAPE '\\'").all() as Array<{ name: string }>).map((r) => r.name);
  return names.filter((n) => /^[a-z_]+_sources$/.test(n) && (db.prepare(`PRAGMA table_info(${n})`).all() as Array<{ name: string }>).some((c) => c.name === "event_id"));
}

export type TierPlan = {
  olderThanDays: number;
  /** ISO instant, start of a UTC day, so a dry run and the apply that follows it agree within the day. */
  cutoff: string;
  rows: number;
  payloadBytes: number;
  firstId: number | null;
  lastId: number | null;
  /** Old rows of a tierable type kept hot because something cites them. */
  keptCited: number;
  /** Sealed rows kept hot because no key is loaded to check them. */
  keptSealed: number;
  planHash: string;
};

type Cand = { id: number; bytes: number };

function candidates(ledger: Ledger, cutoff: string): { rows: Cand[]; keptCited: number; keptSealed: number } {
  const db = ledger.database;
  const tiered = hasTierColumn(db) ? "AND payload_tier IS NULL" : "";
  const types = TIERABLE_TYPES.map(() => "?").join(",");
  const writes = WRITE_TOOLS.map(() => "?").join(",");
  const base = `FROM events WHERE payload IS NOT NULL ${tiered} AND ts < ? AND event_type IN (${types})
                AND NOT (event_type = 'PostToolUse' AND tool_name IN (${writes}))`;
  const params = [cutoff, ...TIERABLE_TYPES, ...WRITE_TOOLS];
  const all = db.prepare(`SELECT id, octet_length(payload) AS bytes, substr(payload, 1, ${ENC_PREFIX.length}) = ? AS sealed ${base} ORDER BY id`)
    .all(ENC_PREFIX, ...params) as Array<{ id: number; bytes: number; sealed: number }>;
  const cited = new Set<number>();
  for (const t of citingTables(db)) for (const r of db.prepare(`SELECT DISTINCT event_id FROM ${t}`).all() as Array<{ event_id: number }>) cited.add(r.event_id);
  let keptCited = 0, keptSealed = 0;
  const rows: Cand[] = [];
  for (const r of all) {
    if (cited.has(r.id)) { keptCited++; continue; }
    if (r.sealed && !ledger.key) { keptSealed++; continue; }
    rows.push({ id: r.id, bytes: r.bytes });
  }
  return { rows, keptCited, keptSealed };
}

/** Read-only: what would move. Reads no payload content, writes nothing. */
export function planTier(ledger: Ledger, opts: { olderThanDays?: number; now?: Date } = {}): TierPlan & { ids: number[] } {
  const days = opts.olderThanDays ?? DEFAULT_TIER_DAYS;
  if (!Number.isFinite(days) || days < 1) throw new Error("--older-than must be at least 1 day");
  const now = opts.now ?? new Date();
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const cutoff = new Date(dayStart - days * DAY).toISOString();
  const { rows, keptCited, keptSealed } = candidates(ledger, cutoff);
  const ids = rows.map((r) => r.id);
  const body = {
    olderThanDays: days, cutoff, rows: rows.length, payloadBytes: rows.reduce((s, r) => s + r.bytes, 0),
    firstId: ids[0] ?? null, lastId: ids[ids.length - 1] ?? null, keptCited, keptSealed,
  };
  return { ...body, planHash: planHash({ ...body, ids: createHash("sha256").update(ids.join(",")).digest("hex") }), ids };
}

export type SegmentManifest = {
  v: 1; file: string; firstId: number; lastId: number; count: number; bytes: number; sha256: string; schema: 1; createdAt: string;
  signature?: DocSignature;
};

type FullRow = {
  id: number; ts: string; agent: string; session_id: string; event_type: string; tool_name: string | null;
  payload: string; payload_bytes: number | null; cwd: string | null; prev_hash: string; hash: string;
};

/** Does `plain` (the row's plaintext payload) reproduce the stored hash under either hash scheme? */
function rowCommits(r: FullRow, plain: string): boolean {
  const who = { agent: r.agent, sessionId: r.session_id, eventType: r.event_type, toolName: r.tool_name, cwd: r.cwd };
  return eventHash(r.prev_hash, r.ts, who, plain, r.payload_bytes) === r.hash || eventHash(r.prev_hash, r.ts, who, plain) === r.hash;
}

export type TierResult =
  | { ok: true; applied: false; plan: TierPlan; note: string }
  | { ok: true; applied: true; plan: TierPlan; segment: string; sha256: string; bytes: number }
  | { ok: false; refused: string };

/** A backup that is newer than the newest event to touch, whose file still matches its sidecar digest. */
function coveringBackup(dir: string, lastId: number): string | null {
  for (const b of listBackups(dir)) {
    const sc = b.sidecar;
    if (!sc || sc.unverifiable > 0 || sc.headId === null || sc.headId < lastId) continue;
    try { if (sha256File(b.path) === sc.sha256) return b.path; } catch { /* unreadable: next */ }
  }
  return null;
}

export function applyTier(
  ledger: Ledger, home: string,
  opts: { olderThanDays?: number; now?: Date; expectPlan?: string; backupDir?: string } = {},
): TierResult {
  const plan = planTier(ledger, opts);
  const { ids, ...summary } = plan;
  if (opts.expectPlan && opts.expectPlan !== summary.planHash) {
    return { ok: false, refused: `the plan changed since you previewed it (expected ${opts.expectPlan}, now ${summary.planHash}); nothing was written` };
  }
  if (!ids.length) return { ok: true, applied: false, plan: summary, note: "nothing to move" };
  const lastId = ids[ids.length - 1]!;
  if (!coveringBackup(opts.backupDir ?? join(home, "backups"), lastId)) {
    return { ok: false, refused: `no verified backup covers event #${lastId} — run \`opengate backup\` first; nothing was written` };
  }
  const dir = coldDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const free = statfsSync(dir);
    if (free.bavail * free.bsize < summary.payloadBytes * 1.5 + 1_000_000) return { ok: false, refused: "not enough free disk for the cold segment; nothing was written" };
  } catch { /* no statfs: the write below fails loudly instead */ }

  const name = `payloads-${ids[0]}-${lastId}.db`;
  const finalPath = join(dir, name);
  if (existsSync(finalPath)) return { ok: false, refused: `${name} already exists in ${dir}; remove or inspect it first — nothing was written` };
  const tmp = `${finalPath}.tmp`;
  rmSync(tmp, { force: true });
  const key = ledger.key;
  const db = ledger.database;

  // 1. Write the segment and, row by row, prove that the payload being copied still reproduces the row's hash.
  const seg = openDb(tmp);
  let bytes = 0;
  const copied = new Map<number, string>(); // id -> digest of the stored text put in the segment
  try {
    seg.exec("PRAGMA journal_mode = DELETE; CREATE TABLE payloads (id INTEGER PRIMARY KEY, payload TEXT NOT NULL); BEGIN;");
    const put = seg.prepare("INSERT INTO payloads (id, payload) VALUES (?, ?)");
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      const rows = db.prepare(`SELECT id, ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash FROM events WHERE id IN (${chunk.map(() => "?").join(",")}) ORDER BY id`)
        .all(...chunk) as FullRow[];
      for (const r of rows) {
        let plain = r.payload;
        if (isSealed(plain)) {
          if (!key) throw new Error(`event #${r.id} is sealed and no key is loaded`);
          plain = unseal(key, plain, r.session_id);
        }
        if (!rowCommits(r, plain)) throw new Error(`event #${r.id}: its payload does not reproduce its chain hash — the ledger is already inconsistent; nothing was moved`);
        put.run(r.id, r.payload); // exactly as stored: a sealed payload stays sealed
        bytes += Buffer.byteLength(r.payload);
        copied.set(r.id, createHash("sha256").update(r.payload).digest("hex"));
      }
    }
    seg.exec("COMMIT");
    seg.close();
    const fd = openSync(tmp, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (err) {
    try { seg.close(); } catch { /* already closed */ }
    rmSync(tmp, { force: true });
    return { ok: false, refused: `${err instanceof Error ? err.message : String(err)}` };
  }
  const sha256 = sha256File(tmp);
  try {
    renameSync(tmp, finalPath);
    chmodSync(finalPath, 0o400);
    fsyncDir(dir); // the rename must be durable before the ledger stops holding the payloads
    const manifestBody = { v: 1 as const, file: name, firstId: ids[0]!, lastId, count: ids.length, bytes, sha256, schema: 1 as const, createdAt: new Date().toISOString() };
    const manifest: SegmentManifest = { ...manifestBody, signature: signDoc(home, manifestBody) };
    const manifestPath = join(dir, name.replace(/\.db$/, ".json"));
    rmSync(manifestPath, { force: true });
    const manifestTmp = `${manifestPath}.tmp`;
    writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o400 });
    const mfd = openSync(manifestTmp, "r");
    try { fsyncSync(mfd); } finally { closeSync(mfd); }
    renameSync(manifestTmp, manifestPath);
    fsyncDir(dir);
  } catch (err) {
    return { ok: false, refused: `the segment could not be made durable (${err instanceof Error ? err.message : String(err)}) — the ledger is unchanged (segment ${name} may be left in ${dir})` };
  }

  // 2. One transaction: clear the payloads, mark the rows, append the receipt. Any surprise rolls all of it back.
  try {
    ensureTierColumn(db);
    ledger.transact((tx) => {
      const clear = tx.db.prepare("UPDATE events SET payload = NULL, payload_tier = ? WHERE id = ? AND payload = ? AND payload_tier IS NULL");
      const read = tx.db.prepare("SELECT payload FROM events WHERE id = ?");
      for (const id of ids) {
        const cur = (read.get(id) as { payload: string | null } | undefined)?.payload;
        if (cur === null || cur === undefined || createHash("sha256").update(cur).digest("hex") !== copied.get(id)) throw new Error(`event #${id} changed while tiering`);
        const info = clear.run(name, id, cur);
        if (Number(info.changes) !== 1) throw new Error(`event #${id} changed while tiering`);
      }
      tx.append({ agent: "opengate", sessionId: "manual", eventType: TIER_RECEIPT, toolName: null, cwd: null, payload: { segment: name, firstId: ids[0], lastId, count: ids.length, bytes, sha256 } });
    });
  } catch (err) {
    // The segment is complete and harmless; leave it for a retry or for the operator to delete.
    return { ok: false, refused: `${err instanceof Error ? err.message : String(err)} — the ledger is unchanged (segment ${name} left in ${dir})` };
  }
  return { ok: true, applied: true, plan: summary, segment: name, sha256, bytes };
}

export type TierVerify = { ok: boolean; lines: string[]; absent: string[]; problems: string[] };

/**
 * The tier half of `verify`: every offloaded row is covered by a `PayloadsTiered` receipt for the segment its marker
 * names, the counts agree, and each present segment file has the receipt's SHA-256 (and a valid manifest signature).
 * An absent segment is its own finding (the ids that cannot be checked here); it fails only under `deep`.
 */
export function verifyTiers(ledger: Ledger, home: string, opts: { deep?: boolean } = {}): TierVerify {
  const db = ledger.database;
  const out: TierVerify = { ok: true, lines: [], absent: [], problems: [] };
  if (!hasTierColumn(db)) return out;
  const marked = db.prepare("SELECT id, payload_tier AS tier FROM events WHERE payload_tier IS NOT NULL ORDER BY id").all() as Array<{ id: number; tier: string }>;
  if (!marked.length) return out;
  type Rec = { segment: string; firstId: number; lastId: number; count: number; sha256: string };
  const receipts = new Map<string, Rec>();
  for (const r of ledger.ofTypeAfter(TIER_RECEIPT, 0)) { // the reader opens a sealed receipt; the raw column would not parse
    try {
      const p = JSON.parse(r.payload ?? "null") as Rec | null;
      if (p && typeof p.segment === "string") receipts.set(p.segment, p);
    } catch { /* unreadable receipt covers nothing */ }
  }
  const perSegment = new Map<string, number[]>();
  for (const m of marked) {
    const rec = receipts.get(m.tier);
    if (!SEGMENT_NAME.test(m.tier) || !rec || m.id < rec.firstId || m.id > rec.lastId) {
      out.problems.push(`event #${m.id} is marked offloaded to ${m.tier.slice(0, 60)} but no PayloadsTiered receipt covers it`);
      continue;
    }
    (perSegment.get(m.tier) ?? perSegment.set(m.tier, []).get(m.tier)!).push(m.id);
  }
  for (const [segment, rec] of receipts) {
    const have = perSegment.get(segment)?.length ?? 0;
    if (have !== rec.count) out.problems.push(`${segment}: receipt says ${rec.count} rows moved, ${have} are marked`);
    const path = join(coldDir(home), segment);
    if (!SEGMENT_NAME.test(segment) || !existsSync(path)) {
      out.absent.push(`${segment} (events #${rec.firstId}–#${rec.lastId}, ${rec.count} payloads)`);
      continue;
    }
    if (sha256File(path) !== rec.sha256) out.problems.push(`${segment}: the file's SHA-256 does not match the PayloadsTiered receipt`);
    try {
      const m = JSON.parse(readFileSync(path.replace(/\.db$/, ".json"), "utf8")) as SegmentManifest;
      if (m.signature) {
        const { signature, ...body } = m;
        if (checkSigned({ ...body, signature }, { expectPublicKey: null }).status === "invalid") out.problems.push(`${segment}: the manifest signature is invalid`);
      }
    } catch { /* the receipt in the chain is the commitment; a missing manifest is not a finding */ }
  }
  const rows = marked.length;
  out.lines.push(`${rows} payload(s) offloaded to ${perSegment.size} cold segment(s): ${opts.deep ? "every hash recomputed from the segment" : "checked by chain linkage and segment SHA-256 (use --deep to recompute each hash)"}.`);
  if (out.absent.length) out.lines.push(`absent here (cannot be verified on this machine): ${out.absent.join("; ")}`);
  for (const p of out.problems) out.lines.push(`TIER PROBLEM: ${p}`);
  out.ok = out.problems.length === 0 && !(opts.deep && out.absent.length > 0);
  return out;
}

/** Test and tooling helper: sizes only. */
export const segmentBytes = (home: string, name: string): number => statSync(join(coldDir(home), name)).size;
