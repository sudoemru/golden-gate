/**
 * The brain's storage — and the one rule that separates this product from every
 * other agent memory layer:
 *
 *   A MEMORY WITHOUT A SOURCE CANNOT BE WRITTEN.
 *
 * Not validated afterwards, not warned about: refused, inside a transaction, so
 * a rejected write leaves nothing behind. And a source has to be a real event —
 * a model that invents an id cannot launder it into a citation.
 *
 * Memory that hallucinates is worse than no memory, because the agent trusts
 * it. "Where did you learn that?" has to have an answer that is a row number,
 * not a shrug.
 *
 * Lives in the ledger's own database file and on its connection, so foreign
 * keys and transactions actually span both tables.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { isAfter, type Stamp } from "./provenance.ts";

export type MemoryKind = "fact" | "structure" | "preference" | "open_thread";

export type NewMemory = {
  kind: MemoryKind;
  content: string;
  /** Project directory this is true of, or "global". */
  scope: string;
  confidence: number;
  /** Ledger event ids this was derived from. Must not be empty. */
  sourceEventIds: number[];
};

export type Memory = NewMemory & {
  id: number;
  createdAt: string;
  /** Newest cited source by event (timestamp, id): inclusive validity start. */
  validFromEvent: number;
  /** Receipt that closed the interval: exclusive validity end. */
  invalidatedByEvent: number | null;
  /** The memory that replaced this one; null while it still stands. */
  supersededBy: number | null;
};

type Row = {
  id: number; kind: string; content: string; scope: string;
  confidence: number; created_at: string; superseded_by: number | null;
  valid_from_event: number; invalidated_by_event: number | null;
};

export class MemoryStore {
  private db: DatabaseSync;
  readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  /**
   * Store one memory with its citations, or refuse.
   *
   * Every exit that is not a complete, cited write is a throw — there is no
   * partial success here. The transaction is what makes "refused" mean
   * "nothing happened" rather than "half a memory is now in your brain".
   */
  add(m: NewMemory, opts: { createdAt?: string } = {}): Memory {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const stored = this.insert(m, opts);
      this.db.exec("COMMIT");
      return stored;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * `add` for a caller that already holds the write transaction — the mutate
   * callback of `Ledger.appendDerived`, where a correction's receipt, its
   * replacement fact and the retirement of the old one commit together. The
   * same refusals apply; a throw rolls back the caller's whole transaction.
   */
  addInTransaction(m: NewMemory): Memory {
    return this.insert(m);
  }

  private insert(m: NewMemory, opts: { createdAt?: string } = {}): Memory {
    const sources = [...new Set(m.sourceEventIds)];
    if (!sources.length) {
      throw new Error("refusing to store a memory with no source events");
    }

    const createdAt = opts.createdAt ?? new Date().toISOString();
    // Every cited id must name a real event. Checking here rather than
    // leaning on the foreign key alone lets us say WHICH id was invented.
    // The newest source by (timestamp, id) opens the validity interval: event
    // ids are not chronological once a bundle has been imported.
    const event = this.db.prepare("SELECT ts FROM events WHERE id = ?");
    let validFrom: Stamp | null = null;
    for (const id of sources) {
      const found = event.get(id) as { ts: string } | undefined;
      if (!found) {
        throw new Error(`refusing to store a memory citing source event ${id}, which does not exist`);
      }
      const stamp = { ts: found.ts, id };
      if (validFrom === null || isAfter(stamp, validFrom)) validFrom = stamp;
    }
    const validFromEvent = validFrom!.id;

    const info = this.db
      .prepare(
        `INSERT INTO memories (kind, content, scope, confidence, created_at, superseded_by, valid_from_event, invalidated_by_event)
         VALUES (?, ?, ?, ?, ?, NULL, ?, NULL)`,
      )
      .run(m.kind, m.content, m.scope, m.confidence, createdAt, validFromEvent);
    const id = Number(info.lastInsertRowid);

    const link = this.db.prepare("INSERT INTO memory_sources (memory_id, event_id) VALUES (?, ?)");
    for (const eventId of sources) link.run(id, eventId);

    return { ...m, sourceEventIds: sources, id, createdAt, validFromEvent, invalidatedByEvent: null, supersededBy: null };
  }

  get(id: number): Memory | null {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Row | undefined;
    return row ? this.hydrate(row) : null;
  }

  /** Which events this memory was derived from — the answer to `opengate why`. */
  sourcesOf(memoryId: number): number[] {
    return (
      this.db
        .prepare("SELECT event_id FROM memory_sources WHERE memory_id = ? ORDER BY event_id")
        .all(memoryId) as Array<{ event_id: number }>
    ).map((r) => r.event_id);
  }

  /**
   * Every event some memory already cites.
   *
   * This is what makes distillation idempotent without a bookkeeping table: an
   * event that has already been learned from does not need to be paid for
   * again.
   */
  citedEventIds(): Set<number> {
    const rows = this.db.prepare("SELECT DISTINCT event_id FROM memory_sources").all() as Array<{ event_id: number }>;
    return new Set(rows.map((r) => r.event_id));
  }

  /** Everything ever learned, superseded facts included — history is kept. */
  all(scope?: string): Memory[] {
    const rows = scope
      ? this.db.prepare("SELECT * FROM memories WHERE scope = ? ORDER BY id").all(scope)
      : this.db.prepare("SELECT * FROM memories ORDER BY id").all();
    // One statement for every fact's sources, not one per fact: with 9,340 facts the per-fact lookups were
    // 440 ms of a 480 ms read (measurement.md §5.97), paid by every prompt hint and every recall.
    const sources = new Map<number, number[]>();
    for (const s of this.db.prepare("SELECT memory_id, event_id FROM memory_sources ORDER BY memory_id, event_id").all() as Array<{ memory_id: number; event_id: number }>) {
      const list = sources.get(s.memory_id);
      if (list) list.push(s.event_id); else sources.set(s.memory_id, [s.event_id]);
    }
    return (rows as Row[]).map((r) => this.hydrate(r, sources.get(r.id) ?? []));
  }

  /** Only what still stands. This is what recall reads. */
  current(scope?: string): Memory[] {
    return this.all(scope).filter((m) => m.supersededBy === null);
  }

  /** Facts whose inclusive-start/exclusive-end interval contains `cutoff`. */
  at(cutoff: Stamp, scope?: string): Memory[] {
    const scopeSql = scope ? "AND m.scope = ?" : "";
    const args: Array<string | number> = [cutoff.ts, cutoff.ts, cutoff.id, cutoff.ts, cutoff.ts, cutoff.id];
    if (scope) args.push(scope);
    const rows = this.db.prepare(`
      SELECT m.*
        FROM memories m
        JOIN events vf ON vf.id = m.valid_from_event
        LEFT JOIN events iv ON iv.id = m.invalidated_by_event
       WHERE (vf.ts < ? OR (vf.ts = ? AND vf.id <= ?))
         AND (iv.id IS NULL OR iv.ts > ? OR (iv.ts = ? AND iv.id > ?))
         -- A retired row with no boundary never counts as standing: unknown
         -- history is left out rather than shown as still true.
         AND (m.superseded_by IS NULL OR m.invalidated_by_event IS NOT NULL)
         ${scopeSql}
       ORDER BY m.id
    `).all(...args) as Row[];
    return rows.map((row) => this.hydrate(row));
  }

  /** Replace, without deleting: the old fact stays readable and citable. */
  supersede(oldId: number, newId: number, invalidatedByEvent?: number): void {
    if (invalidatedByEvent === undefined) throw new Error("supersession requires an invalidation event");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.supersedeInTransaction(oldId, newId, invalidatedByEvent);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * `supersede` for a caller already inside `Ledger.appendDerived`.
   *
   * An invalidation at or before the old fact's valid start is accepted: that
   * interval is empty and the fact never stands at any cutoff (`at`). Event
   * time is the recording machine's clock — an imported source can sit ahead
   * of this receipt — and refusing would leave a wrong fact unretirable.
   */
  supersedeInTransaction(oldId: number, newId: number, invalidatedByEvent: number): void {
    if (oldId === newId) throw new Error("a memory cannot supersede itself");
    const rows = this.db.prepare("SELECT id, superseded_by FROM memories WHERE id IN (?, ?)")
      .all(oldId, newId) as Array<{ id: number; superseded_by: number | null }>;
    const old = rows.find((memory) => memory.id === oldId);
    const fresh = rows.find((memory) => memory.id === newId);
    if (!old) throw new Error(`no memory #${oldId}`);
    if (!fresh) throw new Error(`no memory #${newId}`);
    if (old.superseded_by !== null) throw new Error(`memory #${oldId} is already superseded`);
    if (fresh.superseded_by !== null) throw new Error(`memory #${newId} no longer stands`);
    if (!this.db.prepare("SELECT 1 FROM events WHERE id = ?").get(invalidatedByEvent)) {
      throw new Error(`invalidation event ${invalidatedByEvent} does not exist`);
    }
    const changed = this.db.prepare(
      "UPDATE memories SET superseded_by = ?, invalidated_by_event = ? WHERE id = ? AND superseded_by IS NULL",
    ).run(newId, invalidatedByEvent, oldId).changes;
    if (changed !== 1) throw new Error(`memory #${oldId} could not be superseded`);
  }

  /**
   * A supersession a paired device reported, inside `Ledger.appendDerived`.
   *
   * Peers retire facts concurrently, so `supersede`'s refusals (already
   * superseded, replacement no longer stands) would make the result depend on
   * arrival order. The caller picks the deterministic winner; the pointer is
   * set unconditionally and the validity interval closes at the first
   * retirement only — re-pointing a retired fact does not move when it
   * stopped standing.
   */
  supersedeFromPeerInTransaction(oldId: number, newId: number | null, invalidatedByEvent: number): void {
    const row = this.db.prepare("SELECT invalidated_by_event FROM memories WHERE id = ?").get(oldId) as { invalidated_by_event: number | null } | undefined;
    if (!row) throw new Error(`no memory #${oldId}`);
    // The interval closes at the EARLIEST retirement by event time, whatever
    // order peers reported them in; ties keep the current one (30.09 review 2,
    // finding 3). A null newId leaves the pointer to the caller's winner rule.
    let event = row.invalidated_by_event;
    if (event === null) event = invalidatedByEvent;
    else {
      const ts = this.db.prepare("SELECT id, ts FROM events WHERE id IN (?, ?)").all(event, invalidatedByEvent) as Array<{ id: number; ts: string }>;
      const cur = ts.find((e) => e.id === event), next = ts.find((e) => e.id === invalidatedByEvent);
      if (cur && next && next.ts < cur.ts) event = invalidatedByEvent;
    }
    this.db.prepare("UPDATE memories SET superseded_by = COALESCE(?, superseded_by), invalidated_by_event = ? WHERE id = ?").run(newId, event, oldId);
  }

  /** Standing supersession cycles (each a list of fact ids, smallest first), from the store itself. */
  cycles(): number[][] {
    const next = new Map<number, number>();
    for (const r of this.db.prepare("SELECT id, superseded_by FROM memories WHERE superseded_by IS NOT NULL").all() as Array<{ id: number; superseded_by: number }>) next.set(r.id, r.superseded_by);
    const done = new Set<number>();
    const out: number[][] = [];
    for (const start of next.keys()) {
      const path: number[] = [];
      let at: number | undefined = start;
      while (at !== undefined && !done.has(at) && !path.includes(at)) { path.push(at); at = next.get(at); }
      if (at !== undefined && path.includes(at)) {
        const loop = path.slice(path.indexOf(at));
        const low = loop.indexOf(Math.min(...loop));
        out.push([...loop.slice(low), ...loop.slice(0, low)]);
      }
      for (const id of path) done.add(id);
    }
    return out;
  }

  private hydrate(r: Row, sources?: number[]): Memory {
    return {
      id: r.id,
      kind: r.kind as MemoryKind,
      content: r.content,
      scope: r.scope,
      confidence: r.confidence,
      createdAt: r.created_at,
      validFromEvent: r.valid_from_event,
      invalidatedByEvent: r.invalidated_by_event,
      supersededBy: r.superseded_by,
      sourceEventIds: sources ?? this.sourcesOf(r.id),
    };
  }
}
