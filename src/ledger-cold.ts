/**
 * ADR-037 readers for tiered payloads. Deliberately light (no backup/plan imports) so any reader may import it: a ledger
 * that never tiered pays for one column check. `payloadOf` is THE function that returns an event's payload — from the
 * row, else from the cold segment its marker names; `attachCold` makes a `Ledger`'s event readers use it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ColdReader, Ledger, LedgerEvent } from "./ledger.ts";
import { isSealed, unseal } from "./crypto.ts";

export const COLD_DIR = "cold";
export const SEGMENT_NAME = /^payloads-\d+-\d+\.db$/;
export const coldDir = (home: string): string => join(home, COLD_DIR);

const openDb = (path: string): DatabaseSync => {
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  return new Database(path, { readOnly: true });
};

export const hasTierColumn = (db: DatabaseSync): boolean =>
  (db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).some((c) => c.name === "payload_tier");

/** Reads cold payloads by event id. Close it when done. */
export function coldReader(ledger: Ledger, home: string): ColdReader & { close(): void } {
  const open = new Map<string, DatabaseSync | null>();
  const tierOf = ledger.database.prepare("SELECT payload_tier AS t FROM events WHERE id = ?");
  const read = ((id: number): string | null => {
    const t = (tierOf.get(id) as { t: string | null } | undefined)?.t;
    if (!t || !SEGMENT_NAME.test(t)) return null;
    if (!open.has(t)) {
      const path = join(coldDir(home), t);
      let db: DatabaseSync | null = null;
      try { db = existsSync(path) ? openDb(path) : null; } catch { db = null; }
      open.set(t, db);
    }
    const seg = open.get(t);
    if (!seg) return null;
    try { return ((seg.prepare("SELECT payload FROM payloads WHERE id = ?").get(id) as { payload: string } | undefined)?.payload) ?? null; } catch { return null; }
  }) as ColdReader & { close(): void };
  read.close = () => { for (const d of open.values()) try { d?.close(); } catch { /* closed */ } open.clear(); };
  return read;
}

export type PayloadRead = { payload: string | null; source: "row" | "segment" | "absent" | "none"; /** Sealed and not openable here. */ encrypted?: boolean };

/** One function returns an event's payload: from the row, else from the segment its marker names (ADR-037 §2.5). */
export function payloadOf(ledger: Ledger, home: string, id: number, shared?: ColdReader): PayloadRead {
  const row = ledger.database.prepare(`SELECT payload${hasTierColumn(ledger.database) ? ", payload_tier AS tier" : ", NULL AS tier"}, session_id FROM events WHERE id = ?`)
    .get(id) as { payload: string | null; tier: string | null; session_id: string } | undefined;
  if (!row) return { payload: null, source: "none" };
  let stored = row.payload;
  let source: "row" | "segment" = "row";
  if (stored === null && row.tier) {
    const r = shared ?? coldReader(ledger, home);
    try { stored = r(id); } finally { if (!shared) (r as ReturnType<typeof coldReader>).close(); }
    if (stored === null) return { payload: null, source: "absent" };
    source = "segment";
  }
  if (stored !== null && isSealed(stored)) {
    if (!ledger.key) return { payload: null, source, encrypted: true };
    try { stored = unseal(ledger.key, stored, row.session_id); } catch { return { payload: null, source, encrypted: true }; }
  }
  return { payload: stored, source };
}

/**
 * Make this ledger's event readers (`scanAll`, `getMany`, `recent`, ...) return an offloaded row's payload through
 * `payloadOf`. A segment that is absent leaves `payload: null` + `offloadedTo` — never invented content. Idempotent;
 * `home` defaults to the directory of the ledger file.
 */
export function attachCold(ledger: Ledger, home?: string): Ledger {
  const dir = home ?? ledger.path.replace(/[\\/][^\\/]*$/, "");
  ledger.hydrate = (events: LedgerEvent[]): LedgerEvent[] => {
    if (!events.some((e) => e.offloadedTo && e.payload === null)) return events;
    const reader = coldReader(ledger, dir);
    try {
      return events.map((e) => {
        if (!e.offloadedTo || e.payload !== null) return e;
        const r = payloadOf(ledger, dir, e.id, reader);
        if (r.payload === null && !r.encrypted) return e;
        return r.payload === null ? { ...e, encrypted: true } : { ...e, payload: r.payload };
      });
    } finally { reader.close(); }
  };
  return ledger;
}
