/**
 * Foreign events (sync S3 ledger layer): verification and pruning.
 *
 * Another device's events live in `sync_foreign_events`, outside the local hash
 * chain; the chain holds one `SyncLedgerImported {device, seq, events, inserted,
 * digest}` receipt per record. The digest is over the rows as STORED (after
 * the receiver's own redaction, in origin-id order), so it can be recomputed
 * from the table at any time:
 *
 * - `verifyForeign` is tamper-EVIDENT like the main chain: an edited row, a
 *   deleted row and a row nobody vouches for all surface.
 * - `pruneForeign` (what `maintain --retain` runs) deletes whole records whose
 *   every row is older than the window, but only records that still verify, and
 *   writes a `SyncForeignPruned {device, seq, events, digest, cutoff}` receipt
 *   into the chain. The import receipt stays; verify accepts "no rows" only
 *   when a prune receipt carries the same digest.
 */
import { createHash } from "node:crypto";
import { isSealed, unseal } from "./crypto.ts";
import type { Ledger } from "./ledger.ts";
import { canonicalJson } from "./sync-policy.ts";

export const FOREIGN_TABLE = "sync_foreign_events";

type Row = {
  device: string; origin_id: number; record_seq: number; ts: string; agent: string; session_id: string;
  event_type: string; tool_name: string | null; cwd: string | null; payload: string | null; aad: string;
};

/** The form a stored row is digested in. `json` is the plaintext payload JSON, or null for none. */
export function storedItem(row: Omit<Row, "payload" | "aad" | "record_seq">, json: string | null): Record<string, unknown> {
  return {
    ref: { device: row.device, id: row.origin_id }, ts: row.ts, agent: row.agent, sessionId: row.session_id,
    eventType: row.event_type, toolName: row.tool_name, payload: json === null ? undefined : JSON.parse(json), cwd: row.cwd,
  };
}

export const batchDigest = (items: unknown[]): string => createHash("sha256").update(canonicalJson(items)).digest("hex");

export type ForeignVerify = {
  ok: boolean;
  receipts: number;
  rows: number;
  pruned: number;
  mismatched: Array<{ device: string; seq: number }>;
  missing: Array<{ device: string; seq: number; expected: number; found: number }>;
  orphanRows: number;
  unverifiable: number;
};

type Receipt = { device: string; seq: number; inserted: number; digest: string };
const tableExists = (ledger: Ledger): boolean => !!ledger.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(FOREIGN_TABLE);

function receiptsOf(ledger: Ledger, type: string): { receipts: Array<Record<string, unknown>>; unreadable: number } {
  const receipts: Array<Record<string, unknown>> = [];
  let unreadable = 0;
  for (const event of ledger.ofTypeAfter(type, 0)) {
    try {
      const body = JSON.parse(event.payload ?? "") as Record<string, unknown>;
      if (body && typeof body.device === "string" && Number.isSafeInteger(body.seq) && typeof body.digest === "string") receipts.push(body);
      else unreadable++;
    } catch {
      unreadable++; // sealed without the key, or not JSON: cannot tell
    }
  }
  return { receipts, unreadable };
}

/** Recompute a record's digest from its stored rows; null when a sealed row cannot be opened. */
function rowsDigest(ledger: Ledger, rows: Row[]): string | null {
  const items: unknown[] = [];
  for (const r of rows) {
    let json = r.payload;
    if (json !== null && isSealed(json)) {
      if (!ledger.key) return null;
      try { json = unseal(ledger.key, json, r.aad); } catch { return null; }
    }
    try { items.push(storedItem(r, json)); } catch { return ""; }
  }
  return batchDigest(items);
}

const recordRows = (ledger: Ledger, device: string, seq: number): Row[] =>
  ledger.database.prepare(`SELECT * FROM ${FOREIGN_TABLE} WHERE device = ? AND record_seq = ? ORDER BY origin_id`).all(device, seq) as Row[];

/** `null` when this ledger never imported anything: verify then prints nothing extra. */
export function verifyForeign(ledger: Ledger): ForeignVerify | null {
  const has = tableExists(ledger);
  const imported = receiptsOf(ledger, "SyncLedgerImported");
  if (!has && imported.receipts.length === 0 && imported.unreadable === 0) return null;
  const prunedReceipts = receiptsOf(ledger, "SyncForeignPruned");
  const pruned = new Set(prunedReceipts.receipts.map((r) => `${r.device}:${r.seq}:${r.digest}`));
  const out: ForeignVerify = { ok: true, receipts: imported.receipts.length, rows: 0, pruned: 0, mismatched: [], missing: [], orphanRows: 0, unverifiable: imported.unreadable + prunedReceipts.unreadable };
  const known = new Set<string>();
  for (const body of imported.receipts) {
    const receipt = body as unknown as Receipt;
    known.add(`${receipt.device}:${receipt.seq}`);
    const rows = has ? recordRows(ledger, receipt.device, receipt.seq) : [];
    out.rows += rows.length;
    const expected = Number.isSafeInteger(receipt.inserted) ? receipt.inserted : 0;
    if (rows.length === 0) {
      if (expected === 0) continue;
      if (pruned.has(`${receipt.device}:${receipt.seq}:${receipt.digest}`)) out.pruned++;
      else out.missing.push({ device: receipt.device, seq: receipt.seq, expected, found: 0 });
      continue;
    }
    if (rows.length < expected) { out.missing.push({ device: receipt.device, seq: receipt.seq, expected, found: rows.length }); continue; }
    const digest = rowsDigest(ledger, rows);
    if (digest === null) out.unverifiable++;
    else if (digest !== receipt.digest) out.mismatched.push({ device: receipt.device, seq: receipt.seq });
  }
  if (has) {
    const groups = ledger.database.prepare(`SELECT device, record_seq AS seq, COUNT(*) AS n FROM ${FOREIGN_TABLE} GROUP BY device, record_seq`).all() as Array<{ device: string; seq: number; n: number }>;
    for (const g of groups) if (!known.has(`${g.device}:${g.seq}`)) out.orphanRows += g.n;
  }
  out.ok = !out.mismatched.length && !out.missing.length && out.orphanRows === 0 && out.unverifiable === 0;
  return out;
}

/** Human lines for `opengate verify`; empty when there is nothing foreign. */
export function renderForeignVerify(v: ForeignVerify | null): string[] {
  if (!v) return [];
  const head = `Foreign events: ${v.rows} rows in ${v.receipts} imported record(s)${v.pruned ? `, ${v.pruned} pruned by retain` : ""}`;
  if (v.ok) return [`${head} — match their digest receipts.`];
  const lines = [`${head} — PROBLEMS:`];
  for (const m of v.mismatched) lines.push(`  TAMPERED — record ${m.device}#${m.seq} no longer matches its digest receipt.`);
  for (const m of v.missing) lines.push(`  MISSING — record ${m.device}#${m.seq}: ${m.found} of ${m.expected} rows present, and no retain receipt covers them.`);
  if (v.orphanRows) lines.push(`  ORPHAN — ${v.orphanRows} row(s) with no import receipt in the chain.`);
  if (v.unverifiable) lines.push(`  ${v.unverifiable} record(s) could not be verified: no key.`);
  return lines;
}

export type ForeignPrune = { records: number; rows: number; kept: number };

/**
 * Delete whole foreign records older than `cutoff` (ISO) after proving they
 * still match their receipt; chain a `SyncForeignPruned` receipt per record.
 * A record that no longer verifies is KEPT — pruning must not launder tampering.
 */
export function pruneForeign(ledger: Ledger, cutoff: string): ForeignPrune {
  const out: ForeignPrune = { records: 0, rows: 0, kept: 0 };
  if (!tableExists(ledger)) return out;
  const cutoffMs = Date.parse(cutoff);
  const db = ledger.database;
  const digests = new Map<string, string>();
  for (const body of receiptsOf(ledger, "SyncLedgerImported").receipts) digests.set(`${body.device}:${body.seq}`, String(body.digest));
  const groups = db.prepare(`SELECT device, record_seq AS seq, MAX(ts) AS newest FROM ${FOREIGN_TABLE} GROUP BY device, record_seq`).all() as Array<{ device: string; seq: number; newest: string }>;
  for (const g of groups) {
    const digest = digests.get(`${g.device}:${g.seq}`);
    if (digest === undefined) continue; // an orphan is evidence, never pruned
    const rows = recordRows(ledger, g.device, g.seq);
    if (!rows.every((r) => Date.parse(r.ts) < cutoffMs)) continue;
    if (rowsDigest(ledger, rows) !== digest) { out.kept++; continue; }
    db.prepare(`DELETE FROM ${FOREIGN_TABLE} WHERE device = ? AND record_seq = ?`).run(g.device, g.seq);
    ledger.append(
      { agent: "opengate", sessionId: "sync", eventType: "SyncForeignPruned", payload: { device: g.device, seq: g.seq, events: rows.length, digest, cutoff } },
      { sourceUuid: `sync:foreign-pruned:${g.device}:${g.seq}` },
    );
    out.records++;
    out.rows += rows.length;
  }
  return out;
}
