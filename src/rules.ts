/**
 * Golden rules: the memories that have earned a permanent place.
 *
 * The idea is ELF's — confidence promotes a pattern to a "golden rule" — and
 * the design is this operator's. ELF's code turned out not to contain the
 * promotion at all; the operator built it independently as `kural`, and the
 * two decisions that make it safe are theirs:
 *
 *   1. A candidate is a lesson that recurred INDEPENDENTLY. Three separate
 *      sessions arriving at the same fact is evidence; one session saying it
 *      three times is repetition.
 *   2. Promotion is HUMAN-ONLY. ELF promotes automatically. A wrong golden
 *      rule is injected into every session forever and does permanent damage;
 *      a wrong candidate merely sits in a list. So the tool proposes and the
 *      operator decides.
 *
 * And one decision that is ours, from R-17: golden rules are never pushed into
 * a session opening as text. The session hint carries a COUNT — "2 golden
 * rules" — inside its 40-token budget, and `recall` ranks them first. A rule
 * that prints itself into every opening costs more than it saves.
 *
 * Golden is a tier OVER memories, not a field of them. This store keeps its own
 * table keyed by memory id, so memory.ts stays untouched and a golden rule that
 * gets superseded is simply no longer current — the tier does not have to know.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import type { Memory } from "./memory.ts";

/** Distinct sessions a memory's sources must span before it is proposed. */
export const PROMOTE_AT = 3;

export type Candidate = {
  memory: Memory;
  /** Independent sessions that produced evidence for it. */
  sessions: number;
};

export type GoldenRule = {
  memory: Memory;
  promotedAt: string;
  note: string | null;
};

type MemoryRow = {
  id: number; kind: string; content: string; scope: string;
  confidence: number; created_at: string; superseded_by: number | null;
  valid_from_event: number; invalidated_by_event: number | null;
};

const hydrate = (r: MemoryRow): Memory => ({
  id: r.id, kind: r.kind as Memory["kind"], content: r.content, scope: r.scope,
  confidence: r.confidence, createdAt: r.created_at, supersededBy: r.superseded_by,
  validFromEvent: r.valid_from_event, invalidatedByEvent: r.invalidated_by_event,
  sourceEventIds: [],
});

export class RuleStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  /**
   * Memories whose evidence spans enough independent sessions, and which are
   * not already golden and not superseded.
   */
  candidates(scope?: string): Candidate[] {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.kind, m.content, m.scope, m.confidence, m.created_at, m.superseded_by,
                m.valid_from_event, m.invalidated_by_event,
                COUNT(DISTINCT e.session_id) AS sessions
           FROM memories m
           JOIN memory_sources ms ON ms.memory_id = m.id
           JOIN events e ON e.id = ms.event_id
      LEFT JOIN golden_rules g ON g.memory_id = m.id
          WHERE m.superseded_by IS NULL
            AND g.memory_id IS NULL
            ${scope ? "AND m.scope = ?" : ""}
       GROUP BY m.id
         HAVING sessions >= ?
       ORDER BY sessions DESC, m.confidence DESC, m.id ASC`,
      )
      .all(...(scope ? [scope, PROMOTE_AT] : [PROMOTE_AT])) as Array<MemoryRow & { sessions: number }>;
    return rows.map((r) => ({ memory: hydrate(r), sessions: r.sessions }));
  }

  /** How many independent sessions back this memory. */
  sessionsOf(memoryId: number): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(DISTINCT e.session_id) AS n
           FROM memory_sources ms JOIN events e ON e.id = ms.event_id
          WHERE ms.memory_id = ?`,
      )
      .get(memoryId) as { n: number };
    return r.n;
  }

  /**
   * Promote. Human-only by construction: nothing in this codebase calls it
   * except the CLI command the operator types. It refuses a memory that does
   * not exist, and one that is superseded — a rule that has been replaced is
   * not a rule.
   */
  promote(memoryId: number, note?: string | null): GoldenRule {
    const m = this.db
      .prepare("SELECT id, kind, content, scope, confidence, created_at, superseded_by FROM memories WHERE id = ?")
      .get(memoryId) as MemoryRow | undefined;
    if (!m) throw new Error(`no memory #${memoryId}`);
    if (m.superseded_by != null) throw new Error(`memory #${memoryId} was superseded by #${m.superseded_by}; promote that one`);
    const promotedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO golden_rules (memory_id, promoted_at, note) VALUES (?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET note = excluded.note`,
      )
      .run(memoryId, promotedAt, note ?? null);
    return { memory: hydrate(m), promotedAt, note: note ?? null };
  }

  demote(memoryId: number): boolean {
    return this.db.prepare("DELETE FROM golden_rules WHERE memory_id = ?").run(memoryId).changes > 0;
  }

  /** Every golden rule that still stands (superseded ones drop out). */
  all(scope?: string): GoldenRule[] {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.kind, m.content, m.scope, m.confidence, m.created_at, m.superseded_by,
                g.promoted_at, g.note
           FROM golden_rules g JOIN memories m ON m.id = g.memory_id
          WHERE m.superseded_by IS NULL ${scope ? "AND m.scope = ?" : ""}
       ORDER BY g.promoted_at ASC`,
      )
      .all(...(scope ? [scope] : [])) as Array<MemoryRow & { promoted_at: string; note: string | null }>;
    return rows.map((r) => ({ memory: hydrate(r), promotedAt: r.promoted_at, note: r.note }));
  }

  /** The ids, for anything that wants to rank golden first without a join. */
  goldenIds(scope?: string): Set<number> {
    return new Set(this.all(scope).map((g) => g.memory.id));
  }
}
