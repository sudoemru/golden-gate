/**
 * `opengate ledger size [--json]` — how big the ledger is, what it is made of, and where it is heading.
 *
 * The ground for the tiering decision (docs/decisions/ADR-037-ledger-tiering-external-anchor.md): before rows are
 * moved to a cold tier, the operator has to see which event types and which ages hold the bytes.
 *
 * READ-ONLY. The database is opened with SQLite's read-only flag (never created, never migrated), nothing is
 * recorded, no file is written. (SQLite itself may create its empty `-wal`/`-shm` sidecars when it opens a
 * WAL-mode database that has no writer at that moment.)
 *
 * WHAT THE NUMBERS ARE.
 *   - File sizes are `stat` sizes: measured.
 *   - "payload" is the STORED payload text of each event in bytes (`octet_length(payload)`, read from the record
 *     header; after truncation, sealed if at-rest encryption is on): measured. It is not the row: ids, hashes,
 *     timestamps and the indexes come on top, which is why the type and age tables do not add up to the file.
 *   - The projection is an ESTIMATE, marked `~`: the last window's payload bytes per day, scaled by the file's
 *     own bytes-per-payload-byte ratio, extended in a straight line. It assumes nothing is pruned or vacuumed
 *     and that the coming days look like the last ones.
 *
 * COST: one pass over the events table (grouped by type and age). No payload content is read or printed; event
 * type names are the only strings taken from the ledger, and they are length-capped and stripped of control characters.
 */
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fmtBytes } from "./format.ts";

/** Age buckets, youngest first; the last one is open-ended. */
export const AGE_BUCKETS = [
  { name: "24h", days: 1 },
  { name: "7d", days: 7 },
  { name: "30d", days: 30 },
  { name: "90d", days: 90 },
  { name: "older", days: Infinity },
] as const;
export type AgeName = (typeof AGE_BUCKETS)[number]["name"];

/** Days the growth rate is measured over. */
export const GROWTH_WINDOW_DAYS = 30;
export const PROJECT_DAYS = [30, 90, 365] as const;
/** The plan's ceiling for the whole home directory after tiering (plan v3 §7.2, F2). */
export const HOME_TARGET_BYTES = 1.5 * 1024 ** 3;
const TOP_TYPES = 15;
const TOP_ENTRIES = 8;

export type TypeRow = { type: string; events: number; payloadBytes: number };
export type AgeRow = { age: AgeName; events: number; payloadBytes: number };

export type LedgerSize = {
  home: string;
  /** null when the home directory does not exist. */
  homeBytes: number | null;
  /** The largest direct entries of the home (files and directories), biggest first. */
  homeTop: Array<{ name: string; bytes: number }>;
  homeTargetBytes: number;
  db: {
    path: string;
    exists: boolean;
    bytes: number;
    walBytes: number;
    shmBytes: number;
    pageSize: number | null;
    pages: number | null;
    /** Pages on the freelist: space a VACUUM would give back. */
    freePages: number | null;
    reclaimableBytes: number | null;
    schema: number | null;
  };
  /** null when there is no readable ledger. */
  events: null | {
    total: number;
    payloadBytes: number;
    firstTs: string | null;
    lastTs: string | null;
    byType: TypeRow[];
    byAge: AgeRow[];
  };
  /** null when there is nothing to project from. Every figure in it is an estimate. */
  projection: null | {
    method: string;
    windowDays: number;
    eventsPerDay: number;
    payloadBytesPerDay: number;
    /** File bytes per stored payload byte: what rows, indexes and the other tables add on top. */
    fileBytesPerPayloadByte: number;
    dbBytesPerDay: number;
    at: Array<{ days: number; dbBytes: number }>;
    /** Days until the database file alone reaches the home target; null if it is not growing, 0 if already over. */
    daysToTarget: number | null;
  };
  /** What an age-based tier would move, per boundary: events and payload bytes older than N days. */
  coldPreview: Array<{ olderThanDays: number; events: number; payloadBytes: number; sharePct: number | null }>;
  problem?: string;
};

const sizeOf = (path: string): number => { try { return statSync(path).size; } catch { return 0; } };

/** Bytes under a directory. Symlinks are not followed; an unreadable entry counts as 0. */
export function dirBytes(path: string): number {
  let st;
  try { st = lstatSync(path); } catch { return 0; }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let names: string[] = [];
  try { names = readdirSync(path); } catch { return 0; }
  for (const n of names) total += dirBytes(join(path, n));
  return total;
}

const cleanType = (t: unknown): string => String(t ?? "?").replace(/[^\w.:-]/g, "?").slice(0, 48) || "?";

export function ledgerSize(opts: { home?: string; now?: number } = {}): LedgerSize {
  const home = opts.home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate");
  const now = opts.now ?? Date.now();
  const dbPath = join(home, "ledger.db");

  const homeExists = existsSync(home);
  let homeTop: Array<{ name: string; bytes: number }> = [];
  if (homeExists) {
    try {
      homeTop = readdirSync(home).map((name) => ({ name, bytes: dirBytes(join(home, name)) })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    } catch { /* unreadable home: sizes stay empty */ }
  }
  const homeBytes = homeExists ? homeTop.reduce((n, e) => n + e.bytes, 0) : null;

  const out: LedgerSize = {
    home, homeBytes, homeTop: homeTop.slice(0, TOP_ENTRIES), homeTargetBytes: HOME_TARGET_BYTES,
    db: { path: dbPath, exists: existsSync(dbPath), bytes: sizeOf(dbPath), walBytes: sizeOf(`${dbPath}-wal`), shmBytes: sizeOf(`${dbPath}-shm`), pageSize: null, pages: null, freePages: null, reclaimableBytes: null, schema: null },
    events: null, projection: null, coldPreview: [],
  };
  if (!out.db.exists) return out;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const pragma = (name: string): number | null => {
      const row = db!.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
      const v = row ? Object.values(row)[0] : null;
      return typeof v === "number" ? v : null;
    };
    out.db.pageSize = pragma("page_size");
    out.db.pages = pragma("page_count");
    out.db.freePages = pragma("freelist_count");
    out.db.schema = pragma("user_version");
    if (out.db.pageSize !== null && out.db.freePages !== null) out.db.reclaimableBytes = out.db.pageSize * out.db.freePages;

    // Bucket boundaries as ISO strings: `ts` is ISO-8601 UTC text, so string comparison is time comparison.
    const iso = (days: number): string => new Date(now - days * 86_400_000).toISOString();
    const bucket = `CASE WHEN ts >= ? THEN 0 WHEN ts >= ? THEN 1 WHEN ts >= ? THEN 2 WHEN ts >= ? THEN 3 ELSE 4 END`;
    const bounds = [iso(1), iso(7), iso(30), iso(90)];
    const query = (len: string) => db!
      .prepare(`SELECT event_type AS type, ${bucket} AS b, COUNT(*) AS n, COALESCE(SUM(${len}), 0) AS bytes, MIN(ts) AS first, MAX(ts) AS last FROM events GROUP BY event_type, b`)
      .all(...bounds) as Array<{ type: string; b: number; n: number; bytes: number; first: string | null; last: string | null }>;
    let rows;
    try {
      // octet_length reads the size from the record header; it does not load the payload.
      rows = query("octet_length(payload)");
    } catch {
      rows = query("LENGTH(CAST(payload AS BLOB))"); // SQLite older than 3.43
    }

    const types = new Map<string, TypeRow>();
    const ages: AgeRow[] = AGE_BUCKETS.map((b) => ({ age: b.name, events: 0, payloadBytes: 0 }));
    let total = 0, payloadBytes = 0;
    let firstTs: string | null = null, lastTs: string | null = null;
    for (const r of rows) {
      const type = cleanType(r.type);
      const t = types.get(type) ?? { type, events: 0, payloadBytes: 0 };
      t.events += r.n; t.payloadBytes += r.bytes;
      types.set(type, t);
      const a = ages[r.b]!;
      a.events += r.n; a.payloadBytes += r.bytes;
      total += r.n; payloadBytes += r.bytes;
      if (r.first && (firstTs === null || r.first < firstTs)) firstTs = r.first;
      if (r.last && (lastTs === null || r.last > lastTs)) lastTs = r.last;
    }
    const byType = [...types.values()].sort((a, b) => b.payloadBytes - a.payloadBytes || b.events - a.events || a.type.localeCompare(b.type));
    out.events = { total, payloadBytes, firstTs, lastTs, byType, byAge: ages };

    // What a tier boundary at N days would move: everything in the buckets older than it.
    for (const days of [30, 90]) {
      const from = AGE_BUCKETS.findIndex((b) => b.days > days);
      const cold = ages.slice(from);
      const bytes = cold.reduce((n, a) => n + a.payloadBytes, 0);
      out.coldPreview.push({ olderThanDays: days, events: cold.reduce((n, a) => n + a.events, 0), payloadBytes: bytes, sharePct: payloadBytes > 0 ? Math.round((1000 * bytes) / payloadBytes) / 10 : null });
    }

    // Growth: the last window's events, over the days the ledger actually covers inside it.
    const firstMs = firstTs ? Date.parse(firstTs) : NaN;
    if (total > 0 && Number.isFinite(firstMs) && payloadBytes > 0) {
      const spanDays = Math.max((now - firstMs) / 86_400_000, 1 / 24);
      const windowDays = Math.min(GROWTH_WINDOW_DAYS, spanDays);
      const recent = ages.slice(0, 3); // 24h + 7d + 30d = the last 30 days
      const recentEvents = recent.reduce((n, a) => n + a.events, 0);
      const recentBytes = recent.reduce((n, a) => n + a.payloadBytes, 0);
      const ratio = out.db.bytes / payloadBytes;
      const payloadPerDay = recentBytes / windowDays;
      const dbPerDay = payloadPerDay * ratio;
      out.projection = {
        method: `payload bytes of the last ${Math.round(windowDays * 10) / 10} day(s) per day, times the file's bytes per payload byte, in a straight line; no pruning, no vacuum`,
        windowDays: Math.round(windowDays * 10) / 10,
        eventsPerDay: Math.round(recentEvents / windowDays),
        payloadBytesPerDay: Math.round(payloadPerDay),
        fileBytesPerPayloadByte: Math.round(ratio * 100) / 100,
        dbBytesPerDay: Math.round(dbPerDay),
        at: PROJECT_DAYS.map((days) => ({ days, dbBytes: Math.round(out.db.bytes + dbPerDay * days) })),
        daysToTarget: out.db.bytes >= HOME_TARGET_BYTES ? 0 : dbPerDay > 0 ? Math.ceil((HOME_TARGET_BYTES - out.db.bytes) / dbPerDay) : null,
      };
    }
  } catch (err) {
    out.problem = `the ledger could not be read: ${(err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 160)}`;
  } finally {
    try { db?.close(); } catch { /* nothing to release */ }
  }
  return out;
}

const pad = (s: string, n: number): string => (s.length >= n ? s : s + " ".repeat(n - s.length));
const padL = (s: string, n: number): string => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const share = (n: number, d: number): string => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : "—");
const count = (n: number): string => n.toLocaleString("en-US");

export function renderLedgerSize(s: LedgerSize): string {
  const out: string[] = [`Ledger size — ${s.home}`];
  if (s.homeBytes === null) {
    out.push("  This home does not exist: nothing has been recorded here.");
    return out.join("\n");
  }
  const over = s.homeBytes > s.homeTargetBytes;
  out.push(`  home           ${fmtBytes(s.homeBytes)} in total — the 1.0 target is ${fmtBytes(s.homeTargetBytes)} (${over ? "OVER" : "under"})`);
  for (const e of s.homeTop) out.push(`                 ${pad(e.name, 28)} ${padL(fmtBytes(e.bytes), 11)}  ${padL(share(e.bytes, s.homeBytes), 6)}`);
  if (!s.db.exists) {
    out.push("  ledger         no ledger.db in this home");
    return out.join("\n");
  }
  out.push(`  ledger.db      ${fmtBytes(s.db.bytes)}${s.db.walBytes ? ` + WAL ${fmtBytes(s.db.walBytes)}` : ""}${s.db.schema !== null ? ` · schema v${s.db.schema}` : ""}${s.db.pages !== null && s.db.pageSize !== null ? ` · ${count(s.db.pages)} pages of ${fmtBytes(s.db.pageSize)}` : ""}`);
  if (s.db.reclaimableBytes) out.push(`                 ${fmtBytes(s.db.reclaimableBytes)} on the freelist: \`opengate maintain --vacuum\` gives it back`);
  if (s.problem) out.push(`  !! ${s.problem}`);
  const ev = s.events;
  if (!ev) return out.join("\n");
  out.push(`  events         ${count(ev.total)}${ev.firstTs ? ` from ${ev.firstTs.slice(0, 10)} to ${(ev.lastTs ?? "").slice(0, 10)}` : ""} · stored payload ${fmtBytes(ev.payloadBytes)} (${share(ev.payloadBytes, s.db.bytes)} of the file; the rest is rows, indexes and the other tables)`);

  out.push("", "  by age           events        payload   share of payload");
  for (const a of ev.byAge) {
    const label = a.age === "older" ? "older than 90d" : `last ${a.age}`;
    out.push(`    ${pad(label, 14)} ${padL(count(a.events), 9)} ${padL(fmtBytes(a.payloadBytes), 13)}   ${padL(share(a.payloadBytes, ev.payloadBytes), 6)}`);
  }
  out.push("    (buckets do not overlap: \"last 7d\" is 1–7 days old)");

  const shown = ev.byType.slice(0, TOP_TYPES);
  out.push("", "  by event type                      events        payload   share of payload");
  for (const t of shown) out.push(`    ${pad(t.type, 30)} ${padL(count(t.events), 9)} ${padL(fmtBytes(t.payloadBytes), 13)}   ${padL(share(t.payloadBytes, ev.payloadBytes), 6)}`);
  if (ev.byType.length > shown.length) {
    const rest = ev.byType.slice(shown.length);
    out.push(`    ${pad(`${rest.length} more type(s)`, 30)} ${padL(count(rest.reduce((n, t) => n + t.events, 0)), 9)} ${padL(fmtBytes(rest.reduce((n, t) => n + t.payloadBytes, 0)), 13)}   (--json lists them)`);
  }

  if (s.coldPreview.length) {
    out.push("", "  if a cold tier started at (design only, ADR-037 — nothing is moved today)");
    for (const c of s.coldPreview) out.push(`    older than ${pad(`${c.olderThanDays}d`, 4)} ${padL(count(c.events), 9)} events · payload ${fmtBytes(c.payloadBytes)}${c.sharePct !== null ? ` (${c.sharePct}% of payload)` : ""}`);
  }

  const p = s.projection;
  if (p) {
    out.push(
      "", `  projection (an estimate: ${p.method})`,
      `    growth         ~${count(p.eventsPerDay)} events/day · ~${fmtBytes(p.dbBytesPerDay)}/day of file (${p.fileBytesPerPayloadByte} file bytes per payload byte)`,
      ...p.at.map((a) => `    in ${pad(`${a.days} days`, 9)}   ~${fmtBytes(a.dbBytes)}`),
      p.daysToTarget === 0
        ? `    ledger.db alone is already over the ${fmtBytes(s.homeTargetBytes)} target`
        : p.daysToTarget === null
          ? "    no growth in the window: no date for the target"
          : `    ledger.db alone reaches ${fmtBytes(s.homeTargetBytes)} in ~${count(p.daysToTarget)} day(s)`,
    );
  }
  out.push("", "Sizes are measured; the projection is an estimate. Read-only: nothing was recorded or changed.");
  return out.join("\n");
}

const USAGE = `Usage: opengate ledger size [--json]
  The ledger's size on disk, its events by type and by age, a projection, and what an age-based cold tier
  would move (design: docs/decisions/ADR-037-ledger-tiering-external-anchor.md). Read-only.`;

/** The CLI entry for `opengate ledger …`. Returns the exit code. */
export function cmdLedger(args: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const sub = args[0];
  if (sub === "--help" || sub === "-h") { out(USAGE); return 0; }
  if (sub !== "size") { err(sub ? `Unknown ledger command '${sub}'.\n${USAGE}` : USAGE); return 2; }
  const rest = args.slice(1);
  const unknown = rest.find((a) => a !== "--json" && a !== "--help" && a !== "-h");
  if (unknown) { err(`Unknown option ${unknown}\n${USAGE}`); return 2; }
  if (rest.includes("--help") || rest.includes("-h")) { out(USAGE); return 0; }
  const s = ledgerSize();
  out(rest.includes("--json") ? JSON.stringify(s, null, 2) : renderLedgerSize(s));
  return 0;
}
