/**
 * Has the code this was drawn from moved on?
 *
 * One rule, shared by everything in this product that cites events: memories,
 * and now unfinished tasks. It is the memory analogue of the waste engine's
 * "a write resets the counter", true for the same reason — once the file
 * changed, what was read from it is no longer evidence.
 *
 * It lives here rather than in each caller because today a hand-written second
 * copy of a shared rule (the repeat-rate baseline in skill-value) was found to
 * have drifted from the original. One copy cannot drift.
 *
 * Computed at query time, with no background job and no stored flag: a stored
 * flag would be wrong the moment the next write landed.
 */
import { fingerprint } from "./fingerprint.ts";
import type { LedgerEvent } from "./ledger.ts";

/**
 * When something was current, as (timestamp, id).
 *
 * TIME, not row order — and this is not a refinement, it is a correctness fix.
 * The chain attests to INSERTION order and never claimed chronology. That was
 * harmless while every row was recorded live, because the two agreed. `import`
 * ended that: on this ledger the live rows run to id 32546 and are all dated
 * 05.09, while the imported rows occupy ids 915–32152 and span 24.06 onward.
 * So a June write has a lower id than a September read, and an id comparison
 * would call the September knowledge stale — or miss that it is.
 *
 * The id is kept as the tiebreak for rows sharing a timestamp, where insertion
 * order is the best information available.
 */
export type Stamp = { ts: string; id: number };
export type Provenance = { targets: Set<string>; asOf: Stamp };
export type AsOf = { raw: string; stamp: Stamp; eventId: number | null; ts: string };

/** Is `a` after `b`? */
export const isAfter = (a: Stamp, b: Stamp): boolean => (a.ts === b.ts ? a.id > b.id : a.ts > b.ts);
export const atOrBefore = (a: Stamp, b: Stamp): boolean => !isAfter(a, b);

/**
 * An interval whose end is at or before its start is empty: valid, and never
 * standing at any cutoff. Returns how it is empty, or null when it is not.
 */
export const emptyInterval = (validFrom: Stamp, invalidatedBy: Stamp | null): "before" | "at" | null =>
  invalidatedBy === null || isAfter(invalidatedBy, validFrom) ? null
    : invalidatedBy.ts === validFrom.ts && invalidatedBy.id === validFrom.id ? "at" : "before";

/**
 * Resolve an exact event or an ISO timestamp inclusive of every tied event.
 *
 * `lookup` fetches one event by id. An event id reads exactly that event and an
 * ISO time reads none: resolving a cutoff must not scan the ledger (a full
 * scan per recall, measured in review on a 100k-event ledger).
 */
export function resolveAsOf(raw: string, lookup: (id: number) => Pick<LedgerEvent, "id" | "ts"> | undefined): AsOf | null {
  const input = raw.trim();
  if (/^\d+$/.test(input)) {
    if (!/^[1-9]\d*$/.test(input)) return null;
    const id = Number(input);
    if (!Number.isSafeInteger(id)) return null;
    const event = lookup(id);
    if (!event || event.id !== id || Date.parse(event.ts) > Date.now()) return null;
    return { raw, stamp: { ts: event.ts, id: event.id }, eventId: event.id, ts: event.ts };
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(input);
  if (!m) return null;
  // Date.parse rolls 30 February into March and 24:00 into the next day; a
  // time that is not on the calendar is refused, never moved.
  const [y, mo, d, h] = m.slice(1, 5).map(Number) as [number, number, number, number];
  const wall = new Date(Date.UTC(y, mo - 1, d, h));
  if (wall.getUTCFullYear() !== y || wall.getUTCMonth() !== mo - 1 || wall.getUTCDate() !== d || wall.getUTCHours() !== h) return null;
  const ms = Date.parse(input);
  if (!Number.isFinite(ms) || ms > Date.now()) return null;
  const ts = new Date(ms).toISOString();
  return { raw, stamp: { ts, id: Number.MAX_SAFE_INTEGER }, eventId: null, ts };
}

/** Where something came from: the files, and the point it was current as of. */
export function provenanceOf(sourceEventIds: number[], byId: Map<number, LedgerEvent>): Provenance {
  const targets = new Set<string>();
  let asOf: Stamp = { ts: "", id: 0 };
  for (const id of sourceEventIds) {
    const e = byId.get(id);
    // An event we no longer have still advances the id, so a compacted ledger
    // cannot make knowledge look more current than it is.
    const stamp: Stamp = { ts: e?.ts ?? asOf.ts, id };
    if (isAfter(stamp, asOf)) asOf = stamp;
    if (!e) continue;
    const fp = fingerprint(e.toolName, e.payload);
    if (fp?.target) targets.add(fp.target);
  }
  return { targets, asOf };
}

export type Write = Stamp & { target: string };

/** Every write in the ledger — the invalidation timeline. */
export function writeTimeline(events: LedgerEvent[]): Write[] {
  const out: Write[] = [];
  for (const e of events) {
    const fp = fingerprint(e.toolName, e.payload);
    if (fp?.kind === "write" && fp.target) out.push({ ts: e.ts, id: e.id, target: fp.target });
  }
  return out;
}

/** Was one of its files written to after it was current? */
export const isStale = (p: Provenance, writes: Write[]): boolean =>
  writes.some((w) => p.targets.has(w.target) && isAfter(w, p.asOf));

/** Historical staleness sees only writes that had happened by `cutoff`. */
export const isStaleAt = (p: Provenance, writes: Write[], cutoff: Stamp): boolean =>
  writes.some((w) => p.targets.has(w.target) && isAfter(w, p.asOf) && atOrBefore(w, cutoff));
