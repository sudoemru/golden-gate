/** Integrity, compaction and a readable redacted mirror for the local ledger. */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { defaultDbPath, opengateHome, type Ledger, type LedgerEvent } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import { isSealed, unseal } from "./crypto.ts";
import { fmtBytes } from "./format.ts";
import { pruneForeign } from "./sync-foreign.ts";

export type MaintainStep = {
  name: "integrity" | "chain" | "checkpoint" | "vacuum" | "mirror" | "retain" | "search";
  ok: boolean;
  detail: string;
  ms: number;
  skipped?: boolean;
};

export type MaintainReport = { ok: boolean; dbBytes: number; steps: MaintainStep[] };
export const MIRROR_DIR = "mirror";

export type MirrorEventsResult = { appended: number; lastId: number; bytes: number };

const elapsed = (start: number): number => Math.max(0, performance.now() - start);

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function mainDbPath(ledger: Ledger): string {
  const rows = ledger.database.prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>;
  return rows.find((row) => row.name === "main")?.file ?? "";
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writeJsonl(path: string, rows: unknown[]): void {
  const text = rows.map((row) => JSON.stringify(redactValue(row))).join("\n");
  writeFileSync(path, text ? `${text}\n` : "", { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * The mirror reads `payload` straight off the row — raw, possibly sealed —
 * because this function builds the LedgerEvent by hand from SQL rather than
 * going through `Ledger.scanAll()`. A sealed value that CAN be opened (key
 * present) mirrors as its real content, same as an unencrypted row always
 * has. One that cannot — no key, wrong key — becomes the literal string
 * `"[encrypted]"`: readable as a statement about the row, never as its
 * content.
 */
function payloadOf(event: LedgerEvent, key: Buffer | null): unknown {
  if (event.payload === null) return null;
  if (isSealed(event.payload)) {
    if (!key) return "[encrypted]";
    try {
      return JSON.parse(unseal(key, event.payload, event.sessionId));
    } catch {
      return "[encrypted]";
    }
  }
  try {
    return JSON.parse(event.payload);
  } catch {
    return event.payload;
  }
}

/** Append event rows newer than the persisted high-water mark. */
export function mirrorEvents(ledger: Ledger, dir: string): MirrorEventsResult {
  privateDir(dir);
  const db = ledger.database;
  const state = db.prepare("SELECT last_id FROM mirror_state WHERE kind = 'events'").get() as { last_id: number | null } | undefined;
  const lastId = Number(state?.last_id ?? 0);
  const events = (db.prepare(`
    SELECT id, ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash
      FROM events WHERE id > ? ORDER BY id
  `).all(lastId) as Array<{
    id: number; ts: string; agent: string; session_id: string; event_type: string;
    tool_name: string | null; payload: string | null; payload_bytes: number | null;
    cwd: string | null; prev_hash: string; hash: string;
  }>).map((row): LedgerEvent => ({
    id: row.id, ts: row.ts, agent: row.agent, sessionId: row.session_id, eventType: row.event_type,
    toolName: row.tool_name, payload: row.payload, payloadBytes: row.payload_bytes, cwd: row.cwd,
    prevHash: row.prev_hash, hash: row.hash,
  }));
  const rows = events.map((event) => ({ ...event, payload: payloadOf(event, ledger.key) }));
  const file = join(dir, "events.jsonl");
  const text = rows.map((row) => JSON.stringify(redactValue(row))).join("\n");
  appendFileSync(file, text ? `${text}\n` : "", { encoding: "utf8", mode: 0o600 });
  chmodSync(file, 0o600);
  const nextId = events.at(-1)?.id ?? lastId;
  db.prepare(`
    INSERT INTO mirror_state (kind, last_id, updated_at) VALUES ('events', ?, ?)
    ON CONFLICT(kind) DO UPDATE SET last_id = excluded.last_id, updated_at = excluded.updated_at
  `).run(nextId, new Date().toISOString());
  return { appended: events.length, lastId: nextId, bytes: fileBytes(file) };
}

type SqlRow = Record<string, unknown>;

function sourceIds(db: DatabaseSync, table: string, owner: string, id: number | string): number[] {
  return (db.prepare(`SELECT event_id FROM ${table} WHERE ${owner} = ? ORDER BY event_id`).all(id) as Array<{ event_id: number }>)
    .map((row) => row.event_id);
}

/** Rewrite the five small human-readable tables in full. */
export function mirrorTables(ledger: Ledger, dir: string): number {
  privateDir(dir);
  const db = ledger.database;
  const memories = (db.prepare("SELECT * FROM memories ORDER BY id").all() as SqlRow[]).map((row) => ({
    id: row.id, kind: row.kind, content: row.content, scope: row.scope, confidence: row.confidence,
    createdAt: row.created_at, supersededBy: row.superseded_by,
    sourceEventIds: sourceIds(db, "memory_sources", "memory_id", row.id as number),
  }));
  const notes = (db.prepare("SELECT * FROM notes ORDER BY id").all() as SqlRow[]).map((row) => ({
    id: row.id, kind: row.kind, content: row.content, area: row.area, sessionId: row.session_id,
    createdAt: row.created_at, sourceEventIds: sourceIds(db, "note_sources", "note_id", row.id as number),
  }));
  const tasks = (db.prepare("SELECT * FROM tasks ORDER BY id").all() as SqlRow[]).map((row) => ({
    id: row.id, content: row.content, area: row.area, scope: row.scope, sessionId: row.session_id,
    createdAt: row.created_at, closedAt: row.closed_at, goalId: row.goal_id,
    sourceEventIds: sourceIds(db, "task_sources", "task_id", row.id as number),
  }));
  const goals = (db.prepare("SELECT * FROM goals ORDER BY id").all() as SqlRow[]).map((row) => ({
    id: row.id, content: row.content, scope: row.scope, sessionId: row.session_id,
    createdAt: row.created_at, closedAt: row.closed_at,
    sourceEventIds: sourceIds(db, "goal_sources", "goal_id", row.id as number),
  }));
  const agents = (db.prepare("SELECT * FROM agents ORDER BY name").all() as SqlRow[]).map((row) => ({
    name: row.name, harness: row.harness, persona: row.persona, sessionId: row.session_id,
    registeredAt: row.registered_at,
    sourceEventIds: sourceIds(db, "agent_sources", "agent_name", row.name as string),
  }));

  for (const [name, rows] of Object.entries({ memories, notes, tasks, goals, agents })) {
    writeJsonl(join(dir, `${name}.jsonl`), rows);
  }
  return 5;
}

export const REPORTS_DIR = "reports";

export type RetainResult = { indexRows: number; mirrorLines: number; reportFiles: number; foreignRecords?: number; foreignRows?: number; foreignKept?: number };

/**
 * Prune only derived data older than `days`. Design fixed by
 * docs/plans/2026-09-17-p5-retain-brief.md: `events`, every receipt table
 * (`memories`, `notes`, `tasks`, `goals`, `agents`, `GateDecision`) and the
 * `reports` row itself are never touched here.
 *
 * - `search_index`: rows whose source event's `ts` is older than the cutoff are
 *   deleted outright. `search_state`'s high-water mark is left alone — it is not
 *   rewound, so nothing re-indexes on the next run; `--reindex` rebuilds from
 *   scratch if that is ever wanted.
 * - `mirror/events.jsonl`: rewritten keeping only lines whose own `ts` is at or
 *   after the cutoff. `mirror_state.last_id` tracks the append position, not
 *   which lines survive, so it is untouched.
 * - reports/workflow-<id> directories: files whose own mtime is older than the
 *   cutoff are deleted from disk. The `reports` row is never deleted —
 *   `reports.ts` already reads a missing file back as `missing: true`, so
 *   there is nothing else to update.
 */
export function retain(ledger: Ledger, home: string, days: number, now: number = Date.now()): RetainResult {
  const db = ledger.database;
  const cutoff = new Date(now - days * 86_400_000).toISOString();

  const indexRows = db.prepare("DELETE FROM search_index WHERE ts < ?").run(cutoff).changes as number;
  // Other devices' imported events are derived copies: whole records go, the chain keeps the import receipt + a prune receipt.
  const foreign = pruneForeign(ledger, cutoff);

  const mirrorFile = join(home, MIRROR_DIR, "events.jsonl");
  let mirrorLines = 0;
  if (existsSync(mirrorFile)) {
    const kept: string[] = [];
    for (const line of readFileSync(mirrorFile, "utf8").split("\n")) {
      if (!line) continue;
      let ts: unknown;
      try {
        ts = (JSON.parse(line) as { ts?: unknown }).ts;
      } catch {
        ts = undefined; // unparsable line: never guess, keep it
      }
      if (typeof ts === "string" && ts < cutoff) {
        mirrorLines++;
        continue;
      }
      kept.push(line);
    }
    if (mirrorLines > 0) {
      const text = kept.join("\n");
      writeFileSync(mirrorFile, text ? `${text}\n` : "", { encoding: "utf8", mode: 0o600 });
      chmodSync(mirrorFile, 0o600);
    }
  }

  let reportFiles = 0;
  const reportsRoot = join(home, REPORTS_DIR);
  let workflowDirs: string[] = [];
  try {
    workflowDirs = readdirSync(reportsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("workflow-"))
      .map((entry) => entry.name);
  } catch {
    workflowDirs = []; // no reports directory yet
  }
  const reportCutoffMs = now - days * 86_400_000;
  for (const dirName of workflowDirs) {
    const full = join(reportsRoot, dirName);
    let files: string[];
    try {
      files = readdirSync(full);
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = join(full, file);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(filePath).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs < reportCutoffMs) {
        try {
          unlinkSync(filePath);
          reportFiles++;
        } catch { /* best-effort: a report file gone by the time we get to it is not an error */ }
      }
    }
  }

  return { indexRows, mirrorLines, reportFiles, ...(foreign.records || foreign.kept ? { foreignRecords: foreign.records, foreignRows: foreign.rows, foreignKept: foreign.kept } : {}) };
}

function searchBehind(db: DatabaseSync): number {
  const sources = ["memories", "notes", "reports", "events", "tasks"] as const;
  const kinds = ["memory", "note", "report", "event", "task"] as const;
  let behind = 0;
  for (let i = 0; i < sources.length; i++) {
    const maxId = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${sources[i]}`).get() as { id: number }).id;
    const state = db.prepare("SELECT last_id FROM search_state WHERE kind = ?").get(kinds[i]) as { last_id: number } | undefined;
    behind += Math.max(0, maxId - (state?.last_id ?? 0));
  }
  return behind;
}

function caughtDetail(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

/** Run every maintenance step in its fixed, safety-sensitive order. */
export function maintain(
  ledger: Ledger,
  opts: { vacuum?: boolean; mirror?: boolean; home?: string; retainDays?: number; now?: number } = {},
): MaintainReport {
  const steps: MaintainStep[] = [];
  const db = ledger.database;
  const path = mainDbPath(ledger);
  const home = opts.home ?? opengateHome();

  let start = performance.now();
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
    const ok = rows.length === 1 && rows[0]?.integrity_check === "ok";
    steps.push({ name: "integrity", ok, detail: ok ? "ok" : redact(rows.map((row) => row.integrity_check).join("; ") || "failed"), ms: elapsed(start) });
  } catch (error) {
    steps.push({ name: "integrity", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
  }

  // "Could not verify" (sealed rows, no key) is not "broken": the chain may be
  // intact, we simply cannot tell. Copying and compacting an unreadable ledger
  // is harmless — the mirror writes [encrypted] — so only a proven break, or a
  // failed integrity check, stops the later steps.
  let chainIntact = false;
  start = performance.now();
  try {
    const result = ledger.verify();
    chainIntact = result.brokenAtId == null;
    const detail = result.brokenAtId != null
      ? `broken at event ${result.brokenAtId} · ${result.count} events`
      : result.unverifiable > 0
        ? `${result.count} events · ${result.unverifiable} encrypted event(s) could not be verified: no key`
        : `ok · ${result.count} events`;
    steps.push({ name: "chain", ok: result.ok, detail, ms: elapsed(start) });
  } catch (error) {
    steps.push({ name: "chain", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
  }

  start = performance.now();
  const walBefore = fileBytes(`${path}-wal`);
  try {
    const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number; checkpointed: number };
    const ok = Number(row.busy) === 0;
    steps.push({
      name: "checkpoint", ok,
      detail: `${ok ? "ok" : `busy (${row.busy})`} · wal ${fmtBytes(walBefore)} → ${fmtBytes(fileBytes(`${path}-wal`))}`,
      ms: elapsed(start),
    });
  } catch (error) {
    steps.push({ name: "checkpoint", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
  }

  const safe = steps.find((item) => item.name === "integrity")!.ok && chainIntact;
  if (!opts.vacuum || !safe) {
    steps.push({ name: "vacuum", ok: true, detail: safe ? "skipped (--vacuum)" : "skipped (integrity/chain failed)", ms: 0, skipped: true });
  } else {
    start = performance.now();
    const before = fileBytes(path);
    try {
      db.exec("VACUUM");
      steps.push({ name: "vacuum", ok: true, detail: `ok · db ${fmtBytes(before)} → ${fmtBytes(fileBytes(path))}`, ms: elapsed(start) });
    } catch (error) {
      steps.push({ name: "vacuum", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
    }
  }

  const wantsMirror = opts.mirror !== false;
  if (!wantsMirror || !safe) {
    steps.push({
      name: "mirror", ok: true,
      detail: !safe ? "skipped (integrity/chain failed)" : "skipped (--no-mirror)",
      ms: 0, skipped: true,
    });
  } else {
    start = performance.now();
    try {
      const dir = join(home, MIRROR_DIR);
      const events = mirrorEvents(ledger, dir);
      const tables = mirrorTables(ledger, dir);
      steps.push({
        name: "mirror", ok: true,
        detail: `+${events.appended} event${events.appended === 1 ? "" : "s"} → ${MIRROR_DIR}/events.jsonl (${fmtBytes(events.bytes)}) · ${tables} tables rewritten`,
        ms: elapsed(start),
      });
    } catch (error) {
      steps.push({ name: "mirror", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
    }
  }

  if (opts.retainDays == null) {
    steps.push({ name: "retain", ok: true, detail: "skipped (--retain <days>)", ms: 0, skipped: true });
  } else if (!safe) {
    steps.push({ name: "retain", ok: true, detail: "skipped (integrity/chain failed)", ms: 0, skipped: true });
  } else {
    start = performance.now();
    try {
      const result = retain(ledger, home, opts.retainDays, opts.now);
      steps.push({
        name: "retain", ok: true,
        detail: `ok · ${result.indexRows} index rows, ${result.mirrorLines} mirror lines, ${result.reportFiles} report files pruned${result.foreignRecords || result.foreignKept ? `, ${result.foreignRows ?? 0} foreign rows in ${result.foreignRecords ?? 0} record(s) pruned${result.foreignKept ? `, ${result.foreignKept} kept (digest mismatch)` : ""}` : ""} (>${opts.retainDays} days)`,
        ms: elapsed(start),
      });
    } catch (error) {
      steps.push({ name: "retain", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
    }
  }

  start = performance.now();
  try {
    steps.push({ name: "search", ok: true, detail: `${searchBehind(db)} behind`, ms: elapsed(start) });
  } catch (error) {
    steps.push({ name: "search", ok: false, detail: caughtDetail(error), ms: elapsed(start) });
  }

  return { ok: steps.every((item) => item.ok), dbBytes: fileBytes(path), steps };
}

function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}

function shownPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** Compact human report; the structured report retains timing for every step. */
export function renderMaintain(report: MaintainReport, dbPath = defaultDbPath()): string {
  const details = report.steps.map((step) => step.detail.length);
  const width = Math.max(1, ...details);
  const out = [`# opengate maintain — ${redact(shownPath(dbPath))}`];
  for (const step of report.steps) {
    const timing = step.skipped || step.name === "search" ? "" : `  ${duration(step.ms)}`;
    out.push(`${step.name.padEnd(11)} ${step.detail.padEnd(width)}${timing}`.trimEnd());
  }
  out.push(`db          ${fmtBytes(report.dbBytes)}`);
  return out.join("\n");
}
