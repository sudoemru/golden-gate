/**
 * What was left unfinished, and whether it still applies.
 *
 * Two things a markdown backlog cannot do, which is the whole reason this is
 * not a markdown backlog:
 *
 * 1. A task carries the events that produced it. "The deploy script mishandles
 *    native modules" is a note to self; the same sentence with the six calls
 *    where that was discovered is somewhere to start.
 * 2. A task knows when the ground moved. Once the files it was about have been
 *    rewritten, it is flagged rather than left to rot at the bottom of a list —
 *    computed at query time by the same rule memories use, from one shared
 *    module, because a second copy of that rule already drifted once today.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { isStale, provenanceOf, writeTimeline } from "./provenance.ts";
import { redact } from "./redact.ts";

export type Task = {
  id: number;
  content: string;
  area: string | null;
  scope: string | null;
  sessionId: string;
  createdAt: string;
  closedAt: string | null;
  goalId: number | null;
  sourceEventIds: number[];
};

export type OpenTask = Task & {
  /** A file this task was drawn from has been written to since. */
  stale: boolean;
};

/** How many of the session's most recent events a task carries as evidence. */
export const RECEIPT_WINDOW = 6;

export class TaskStore {
  private db: DatabaseSync;
  private ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  add(input: { content: string; area?: string | null; scope?: string | null; sessionId: string; goalId?: number | null; createdAt?: string }): Task {
    const content = input.content.trim();
    if (!content) throw new Error("a task needs something in it");

    const createdAt = input.createdAt ?? new Date().toISOString();
    const sources = (
      this.db
        .prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
        .all(input.sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
    ).map((r) => r.id).reverse();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare("INSERT INTO tasks (content, area, scope, session_id, created_at, goal_id) VALUES (?, ?, ?, ?, ?, ?)")
        .run(content, input.area ?? null, input.scope ?? null, input.sessionId, createdAt, input.goalId ?? null);
      const id = Number(info.lastInsertRowid);
      const link = this.db.prepare("INSERT INTO task_sources (task_id, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(id, eventId);
      this.db.exec("COMMIT");
      return { id, content, area: input.area ?? null, scope: input.scope ?? null,
               sessionId: input.sessionId, createdAt, closedAt: null, goalId: input.goalId ?? null,
               sourceEventIds: sources };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Peer path: close is monotonic and the EARLIEST close wins, so an open row
   * closes and an already-closed one may move earlier, never later — arrival
   * order must not decide the time (30.09 review 2, finding 4). */
  closeFromPeer(id: number, closedAt: string): boolean {
    const info = this.db
      // A close cannot precede creation: an early time lands at created_at on every device
      // (30.09 review 3, finding 2).
      .prepare("UPDATE tasks SET closed_at = MAX(?, created_at) WHERE id = ? AND (closed_at IS NULL OR closed_at > MAX(?, created_at))")
      .run(closedAt, id, closedAt);
    return info.changes > 0;
  }

  /** Returns false when the id is unknown or already closed — closing twice is
   * not an error worth throwing over, but it is worth reporting honestly. */
  close(id: number, closedAt = new Date().toISOString()): boolean {
    const info = this.db
      .prepare("UPDATE tasks SET closed_at = ? WHERE id = ? AND closed_at IS NULL")
      .run(closedAt, id);
    return info.changes > 0;
  }

  private rows(where: string, ...params: unknown[]): Task[] {
    const rows = this.db
      .prepare(`SELECT id, content, area, scope, session_id, created_at, closed_at, goal_id FROM tasks ${where}`)
      .all(...(params as never[])) as Array<{ id: number; content: string; area: string | null; scope: string | null; session_id: string; created_at: string; closed_at: string | null; goal_id: number | null }>;
    const src = this.db.prepare("SELECT event_id FROM task_sources WHERE task_id = ? ORDER BY event_id");
    return rows.map((r) => ({
      id: r.id, content: r.content, area: r.area, scope: r.scope,
      sessionId: r.session_id, createdAt: r.created_at, closedAt: r.closed_at,
      goalId: r.goal_id,
      sourceEventIds: (src.all(r.id) as Array<{ event_id: number }>).map((x) => x.event_id),
    }));
  }

  all(limit = 100): Task[] {
    return this.rows("ORDER BY id DESC LIMIT ?", limit);
  }

  /** Open tasks, each told whether the ground under it has moved. */
  open(events: LedgerEvent[] | undefined, scope?: string): OpenTask[] {
    const tasks = this.rows("WHERE closed_at IS NULL ORDER BY id").filter((t) => !scope || t.scope === scope);
    if (events) {
      const byId = new Map(events.map((e) => [e.id, e]));
      const writes = writeTimeline(events);
      return tasks.map((t) => ({ ...t, stale: isStale(provenanceOf(t.sourceEventIds, byId), writes) }));
    }
    // Only a task with a file behind it can go stale, and only by a write after
    // the point it was current as of: read the writes from the oldest such
    // point on (none at all when no task has a file), not every write ever.
    const byId = new Map(this.ledger.getMany(tasks.flatMap((task) => task.sourceEventIds)).map((e) => [e.id, e]));
    const provenances = tasks.map((t) => provenanceOf(t.sourceEventIds, byId));
    const withFiles = provenances.filter((p) => p.targets.size > 0);
    const writes = withFiles.length
      ? this.ledger.writeTargetsSince(withFiles.reduce((min, p) => (p.asOf.ts < min ? p.asOf.ts : min), withFiles[0]!.asOf.ts))
      : [];
    return tasks.map((t, i) => ({ ...t, stale: isStale(provenances[i]!, writes) }));
  }

  /** How many tasks are open, in one scope or (no scope) in every project: the numbers `todoCountLine` puts side by side. */
  countOpen(scope?: string): number {
    const row = scope === undefined
      ? this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE closed_at IS NULL").get()
      : this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE closed_at IS NULL AND scope = ?").get(scope);
    return Number((row as { n: number }).n);
  }

  /** Did this session leave anything written down? Used by the closeout. */
  hasTask(sessionId: string): boolean {
    return this.db.prepare("SELECT 1 FROM tasks WHERE session_id = ? LIMIT 1").get(sessionId) !== undefined;
  }
}

/**
 * One line that says which count the list above it is: the session hint counts the tasks of the session's own directory, `todo`
 * lists the same, `todo --all` every project's — three honest numbers that looked like a disagreement (#340). `scope` is the
 * directory the list was cut to (absent = every project); `shown` is how many of them the list holds.
 */
export function todoCountLine(store: Pick<TaskStore, "countOpen">, scope: string | undefined, shown?: number): string {
  const here = store.countOpen(scope);
  const all = scope === undefined ? here : store.countOpen();
  const cut = shown !== undefined && shown < here ? ` (${shown} shown)` : "";
  if (scope === undefined) return `${all} open in all projects${cut}.`;
  const rest = all - here;
  return `${here} open for ${scope}${cut}${rest > 0 ? ` · ${rest} more in other projects — opengate todo --all` : ""}.`;
}

/** Human-readable open work with receipts and provenance staleness. */
export function renderTasks(tasks: OpenTask[]): string {
  if (!tasks.length) return "Nothing open.";
  const lines: string[] = [];
  for (const task of tasks) {
    const flags = [
      task.area ? `(${task.area})` : "",
      task.stale ? "STALE — the files it came from have changed since" : "",
    ].filter(Boolean).join(" ");
    lines.push(redact(
      `#${String(task.id).padStart(3)} ${task.createdAt.slice(0, 10)}  ${task.content}` +
        `${task.goalId !== null ? ` → g#${task.goalId}` : ""}`,
    ));
    if (flags) lines.push(redact(`      ${flags}`));
    if (task.sourceEventIds.length) lines.push(`      events ${task.sourceEventIds.join(",")}`);
  }
  return lines.join("\n");
}
