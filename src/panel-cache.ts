/**
 * In-memory tails of the ledger for the web panel. The panel polls the same few questions every few seconds on a ledger that
 * only ever grows, and `event_type` is not indexed, so each question re-scanned up to the whole table (measured 100k events:
 * coverage ~600 ms, War Room ~420 ms, gate counts ~250 ms per request). A tail reads the matching rows ONCE and afterwards only
 * the rows with `id` above its watermark (a primary-key range, ~0 ms when nothing happened). Read-only: nothing here writes.
 *
 * Invalidation is by ledger sequence: every refresh asks for MAX(id); a ledger whose top id went DOWN (another file, a restore)
 * drops the tail and reads again. A reader that needs older rows than the tail loaded (`needTs`) reloads with the lower floor.
 * Nothing is served that a direct query would not return: the same SQL fragments filter the rows, time windows are applied
 * at read time from the rows' own `ts`.
 */
import type { Ledger } from "./ledger.ts";

export type TailSpec = {
  name: string;
  /** SELECT list. Must include `id`; include `ts` when the reader filters by time. */
  cols: string;
  /** WHERE fragment (without id/ts bounds) and its bound parameters. */
  where: string;
  params?: readonly (string | number)[];
  /** Keep only the newest `cap` rows (first load reads `ORDER BY id DESC LIMIT cap`). */
  cap?: number;
  /** Rows older than this (by `ts`) are dropped from memory, at most once an hour. Needs `ts` in `cols`. */
  keepMs?: number;
};

type State<R> = { wm: number; rows: R[]; floorTs: string | null; at: number };
const states = new WeakMap<Ledger, Map<string, State<unknown>>>();

const topId = (ledger: Ledger): number => (ledger.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;

/**
 * Rows of `spec`, oldest first, up to date with the ledger. `needTs` (ISO) is the oldest `ts` the caller will look at: the first
 * load reads from there on, a later call that needs older rows reloads. The returned array is shared: callers must not mutate it.
 */
export function tail<R extends { id: number }>(ledger: Ledger, spec: TailSpec, needTs?: string): R[] {
  let per = states.get(ledger);
  if (!per) states.set(ledger, per = new Map());
  const db = ledger.database;
  const top = topId(ledger);
  let st = per.get(spec.name) as State<R> | undefined;
  const reload = !st || top < st.wm || (needTs !== undefined && st.floorTs !== null && needTs < st.floorTs);
  const params = spec.params ?? [];
  if (reload) {
    const floor = needTs !== undefined && spec.cap === undefined ? ` AND ts >= ?` : "";
    const rows = spec.cap !== undefined
      ? (db.prepare(`SELECT ${spec.cols} FROM events WHERE id <= ? AND (${spec.where}) ORDER BY id DESC LIMIT ?`).all(top, ...params, spec.cap) as R[]).reverse()
      : db.prepare(`SELECT ${spec.cols} FROM events WHERE id <= ? AND (${spec.where})${floor} ORDER BY id`).all(top, ...params, ...(floor ? [needTs!] : [])) as R[];
    st = { wm: top, rows, floorTs: spec.cap === undefined ? (needTs ?? null) : null, at: Date.now() };
    per.set(spec.name, st as State<unknown>);
    return st.rows;
  }
  if (top > st!.wm) {
    const add = db.prepare(`SELECT ${spec.cols} FROM events WHERE id > ? AND id <= ? AND (${spec.where}) ORDER BY id`).all(st!.wm, top, ...params) as R[];
    if (add.length) st!.rows = spec.cap !== undefined && st!.rows.length + add.length > spec.cap * 2 ? [...st!.rows, ...add].slice(-spec.cap) : st!.rows.concat(add);
    st!.wm = top;
  }
  if (spec.keepMs !== undefined && Date.now() - st!.at > 3_600_000) {
    const cut = new Date(Date.now() - spec.keepMs).toISOString();
    st!.rows = st!.rows.filter((r) => ((r as unknown as { ts: string }).ts) >= cut);
    st!.at = Date.now();
    st!.floorTs = cut > (st!.floorTs ?? "") ? cut : st!.floorTs;
  }
  return st!.rows;
}

/**
 * Load a tail in slices of `chunk` ids, so a first read of a big ledger can be spread over many event-loop turns. Returns true
 * when the tail is caught up. A plain `tail()` call in between simply reads whatever is left, so a reader never sees a half tail.
 */
export function warmTailStep(ledger: Ledger, spec: TailSpec, needTs: string, chunk = 10_000): boolean {
  if (spec.cap !== undefined) { tail(ledger, spec); return true; }
  let per = states.get(ledger);
  if (!per) states.set(ledger, per = new Map());
  const db = ledger.database;
  const top = topId(ledger);
  let st = per.get(spec.name) as State<{ id: number }> | undefined;
  if (!st || top < st.wm || (st.floorTs !== null && needTs < st.floorTs)) {
    const lo = (db.prepare("SELECT id FROM events WHERE ts >= ? ORDER BY ts LIMIT 1").get(needTs) as { id: number } | undefined)?.id;
    st = { wm: lo === undefined ? top : Math.max(0, lo - 1001), rows: [], floorTs: needTs, at: Date.now() };
    per.set(spec.name, st as State<unknown>);
  }
  if (st.wm >= top) return true;
  const upTo = Math.min(top, st.wm + chunk);
  const add = db.prepare(`SELECT ${spec.cols} FROM events WHERE id > ? AND id <= ? AND (${spec.where}) ORDER BY id`).all(st.wm, upTo, ...(spec.params ?? [])) as { id: number }[];
  if (add.length) st.rows = st.rows.concat(add);
  st.wm = upTo;
  return upTo >= top;
}

/** Drop the tails of one ledger (tests, ledger swap). */
export function resetTails(ledger?: Ledger): void {
  if (ledger) states.delete(ledger);
}

/** Highest event id the tails of this ledger have seen: the sequence caches key on. */
export const ledgerSeq = (ledger: Ledger): number => topId(ledger);
