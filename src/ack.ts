/**
 * "Seen it" — without the finding being able to hide when it gets worse.
 *
 * A report nobody can acknowledge stops being read: measured here, `waste`
 * returned the same head of the list every run with no way to mark an item
 * deliberate. But a plain dismiss is worse than no dismiss, because it hides
 * the finding on the day it starts mattering.
 *
 * So an acknowledgement is a claim about a SIZE, not about an item. "I have
 * seen this file being re-read 7 times and that is fine" holds at 7 and lapses
 * at 12. Others reached the same design (re-raise automatically un-acks) with
 * the companion rule this borrows outright: something whose current size cannot
 * be determined is never treated as done.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";

/** What kind of finding. Kept as a small closed set so keys cannot collide. */
export const ACK_KINDS = ["waste", "skill", "gate"] as const;
export type AckKind = (typeof ACK_KINDS)[number];
export const isAckKind = (v: string): v is AckKind => (ACK_KINDS as readonly string[]).includes(v);

export type Ack = {
  kind: AckKind;
  key: string;
  /** The size it was acknowledged at. Growth past this re-raises it. */
  magnitude: number;
  note: string | null;
  ackedAt: string;
};

export class AckStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  /** Acknowledging again at a new size moves the bar rather than duplicating. */
  ack(kind: AckKind, key: string, magnitude: number, note?: string | null): Ack {
    const ackedAt = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO acks (kind, key, magnitude, note, acked_at) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(kind, key) DO UPDATE SET magnitude = excluded.magnitude,
                  note = excluded.note, acked_at = excluded.acked_at`)
      .run(kind, key, magnitude, note ?? null, ackedAt);
    return { kind, key, magnitude, note: note ?? null, ackedAt };
  }

  /** Forget an acknowledgement entirely. Returns false if there was none. */
  unack(kind: AckKind, key: string): boolean {
    return this.db.prepare("DELETE FROM acks WHERE kind = ? AND key = ?").run(kind, key).changes > 0;
  }

  get(kind: AckKind, key: string): Ack | null {
    const r = this.db
      .prepare("SELECT kind, key, magnitude, note, acked_at FROM acks WHERE kind = ? AND key = ?")
      .get(kind, key) as { kind: string; key: string; magnitude: number; note: string | null; acked_at: string } | undefined;
    return r ? { kind: r.kind as AckKind, key: r.key, magnitude: r.magnitude, note: r.note, ackedAt: r.acked_at } : null;
  }

  all(): Ack[] {
    return (this.db.prepare("SELECT kind, key, magnitude, note, acked_at FROM acks ORDER BY kind, key").all() as Array<{ kind: string; key: string; magnitude: number; note: string | null; acked_at: string }>)
      .map((r) => ({ kind: r.kind as AckKind, key: r.key, magnitude: r.magnitude, note: r.note, ackedAt: r.acked_at }));
  }

  /**
   * Is this finding settled at its current size?
   *
   * `null` magnitude means we could not measure it — and an unknown is never
   * done. That rule is the whole reason this is safe to switch on by default:
   * the failure mode of a dismiss button is hiding something real, so the one
   * case where we are uncertain resolves towards showing it.
   */
  settled(kind: AckKind, key: string, magnitude: number | null): boolean {
    if (magnitude == null) return false;
    const a = this.get(kind, key);
    return a != null && magnitude <= a.magnitude;
  }
}
