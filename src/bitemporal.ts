/**
 * Both time axes of a fact, derived from columns every ledger already has — no
 * schema change, so an existing ledger needs no migration.
 *
 *   valid time     validFrom .. validTo   — when the fact was true in the world
 *                  (newest cited source event .. the event that retired it)
 *   recorded time  recordedAt .. recordedTo — when the brain knew it
 *                  (memories.created_at .. timestamp of the retiring event,
 *                  which is when the retirement was written)
 *
 * `store.at()` already answers the valid-time question. `knownAt()` adds the
 * recorded-time question — "what did the brain believe at T" — and both can be
 * combined. A fact missing its valid_from event (a pre-migration row) falls
 * back to its recorded time, so nothing is dropped.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Memory, MemoryStore } from "./memory.ts";
import type { Stamp } from "./provenance.ts";

export type FactTimes = {
  id: number;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  /** When the retirement was recorded; null while the fact stands. */
  recordedTo: string | null;
};

type Row = { id: number; created_at: string; vf_ts: string | null; vf_id: number | null; iv_ts: string | null; iv_id: number | null; superseded_by: number | null };

function rows(db: DatabaseSync, scope?: string): Row[] {
  return db.prepare(`
    SELECT m.id, m.created_at, m.superseded_by, vf.ts AS vf_ts, vf.id AS vf_id, iv.ts AS iv_ts, iv.id AS iv_id
      FROM memories m
      LEFT JOIN events vf ON vf.id = m.valid_from_event
      LEFT JOIN events iv ON iv.id = m.invalidated_by_event
     ${scope ? "WHERE m.scope = ?" : ""}
     ORDER BY m.id
  `).all(...(scope ? [scope] : [])) as Row[];
}

export function factTimes(db: DatabaseSync, scope?: string): FactTimes[] {
  return rows(db, scope).map((r) => ({
    id: r.id,
    validFrom: r.vf_ts ?? r.created_at,
    validTo: r.iv_ts,
    recordedAt: r.created_at,
    recordedTo: r.iv_ts,
  }));
}

/** Parse an ISO-8601 instant for the recorded axis; null when it is not one. */
export function parseRecordedAt(raw: string): string | null {
  const t = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(t)) return null;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T23:59:59.999Z` : t);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Facts the brain held at `recordedTs` (recorded axis), optionally also true at
 * `valid` (valid axis). A retirement recorded after `recordedTs` had not
 * happened yet, so that fact still stood in the brain then.
 */
export function knownAt(store: MemoryStore, db: DatabaseSync, recordedTs: string, scope?: string, valid?: Stamp): Memory[] {
  const keep = new Set<number>();
  for (const r of rows(db, scope)) {
    if (r.created_at > recordedTs) continue; // not yet written
    const retiredKnown = r.superseded_by !== null && r.iv_ts !== null && r.iv_ts <= recordedTs;
    if (retiredKnown) continue;
    if (r.superseded_by !== null && r.iv_ts === null) continue; // unknown boundary: never shown as standing
    if (valid) {
      const from: Stamp = { ts: r.vf_ts ?? r.created_at, id: r.vf_id ?? 0 };
      if (from.ts > valid.ts || (from.ts === valid.ts && from.id > valid.id)) continue;
      if (r.iv_ts !== null && r.iv_id !== null && !(r.iv_ts > valid.ts || (r.iv_ts === valid.ts && r.iv_id > valid.id))) continue;
    }
    keep.add(r.id);
  }
  return store.all(scope).filter((m) => keep.has(m.id));
}

export function renderFactTimes(list: FactTimes[]): string {
  const head = "id    valid_from                valid_to                  recorded_at               recorded_to";
  return [head, ...list.map((t) => `${String(t.id).padEnd(5)} ${t.validFrom.padEnd(25)} ${(t.validTo ?? "-").padEnd(25)} ${t.recordedAt.padEnd(25)} ${t.recordedTo ?? "-"}`)].join("\n");
}
