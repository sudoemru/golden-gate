/** What the project is currently working toward, with receipts and linked work. */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { RECEIPT_WINDOW, type Task } from "./tasks.ts";

export type Goal = {
  id: number;
  content: string;
  scope: string | null;
  sessionId: string;
  createdAt: string;
  closedAt: string | null;
  sourceEventIds: number[];
  closeSourceEventIds: number[];
};

export type ListedGoal = Goal & {
  stale: boolean;
  open: number;
  done: number;
  lastActivity: string | null;
};

export const GOAL_STALE_DAYS = 14;
const DAY_MS = 86_400_000;

export class GoalStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  add(input: { content: string; scope?: string | null; sessionId: string; createdAt?: string }): Goal {
    const content = input.content.trim();
    if (!content) throw new Error("a goal needs something in it");

    const scope = input.scope ?? null;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const sources = (
      this.db
        .prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
        .all(input.sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
    ).map((row) => row.id).reverse();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare("INSERT INTO goals (content, scope, session_id, created_at) VALUES (?, ?, ?, ?)")
        .run(content, scope, input.sessionId, createdAt);
      const id = Number(info.lastInsertRowid);
      const link = this.db.prepare("INSERT INTO goal_sources (goal_id, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(id, eventId);
      this.db.exec("COMMIT");
      return {
        id, content, scope, sessionId: input.sessionId, createdAt, closedAt: null,
        sourceEventIds: sources, closeSourceEventIds: [],
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(id: number, sessionId?: string, closedAt = new Date().toISOString()): boolean {
    const sources = sessionId === undefined ? [] : (
      this.db.prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
        .all(sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
    ).map((row) => row.id).reverse();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare("UPDATE goals SET closed_at = ? WHERE id = ? AND closed_at IS NULL")
        .run(closedAt, id);
      if (info.changes > 0) {
        const link = this.db.prepare("INSERT INTO goal_close_sources (goal_id, event_id) VALUES (?, ?)");
        for (const eventId of sources) link.run(id, eventId);
      }
      this.db.exec("COMMIT");
      return info.changes > 0;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Peer path: open closes, an existing close may move earlier, never later
   * (30.09 review 2, finding 4). Close sources are only linked on first close. */
  closeFromPeer(id: number, closedAt: string): boolean {
    const info = this.db
      // A close cannot precede creation: an early time lands at created_at on every device
      // (30.09 review 3, finding 2).
      .prepare("UPDATE goals SET closed_at = MAX(?, created_at) WHERE id = ? AND (closed_at IS NULL OR closed_at > MAX(?, created_at))")
      .run(closedAt, id, closedAt);
    return info.changes > 0;
  }

  private rows(where: string, ...params: unknown[]): Goal[] {
    const rows = this.db
      .prepare(`SELECT id, content, scope, session_id, created_at, closed_at FROM goals ${where}`)
      .all(...(params as never[])) as Array<{
        id: number;
        content: string;
        scope: string | null;
        session_id: string;
        created_at: string;
        closed_at: string | null;
      }>;
    const sources = this.db.prepare("SELECT event_id FROM goal_sources WHERE goal_id = ? ORDER BY event_id");
    const closeSources = this.db.prepare("SELECT event_id FROM goal_close_sources WHERE goal_id = ? ORDER BY event_id");
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      scope: row.scope,
      sessionId: row.session_id,
      createdAt: row.created_at,
      closedAt: row.closed_at,
      sourceEventIds: (sources.all(row.id) as Array<{ event_id: number }>).map((source) => source.event_id),
      closeSourceEventIds: (closeSources.all(row.id) as Array<{ event_id: number }>).map((source) => source.event_id),
    }));
  }

  get(id: number): Goal | null {
    return this.rows("WHERE id = ? LIMIT 1", id)[0] ?? null;
  }

  all(scope?: string): Goal[] {
    return scope === undefined
      ? this.rows("ORDER BY id DESC")
      : this.rows("WHERE scope = ? ORDER BY id DESC", scope);
  }

  active(scope: string | null): Goal | null {
    return this.rows("WHERE closed_at IS NULL AND scope IS ? ORDER BY id DESC LIMIT 1", scope)[0] ?? null;
  }

  link(goalId: number, taskId: number): boolean {
    const info = this.db.prepare("UPDATE tasks SET goal_id = ? WHERE id = ?").run(goalId, taskId);
    return info.changes > 0;
  }

  tasksOf(goalId: number): Task[] {
    const rows = this.db.prepare(
      "SELECT id, content, area, scope, session_id, created_at, closed_at, goal_id FROM tasks WHERE goal_id = ? ORDER BY id",
    ).all(goalId) as Array<{
      id: number;
      content: string;
      area: string | null;
      scope: string | null;
      session_id: string;
      created_at: string;
      closed_at: string | null;
      goal_id: number | null;
    }>;
    const sources = this.db.prepare("SELECT event_id FROM task_sources WHERE task_id = ? ORDER BY event_id");
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      area: row.area,
      scope: row.scope,
      sessionId: row.session_id,
      createdAt: row.created_at,
      closedAt: row.closed_at,
      goalId: row.goal_id,
      sourceEventIds: (sources.all(row.id) as Array<{ event_id: number }>).map((source) => source.event_id),
    }));
  }

  list(events: LedgerEvent[] | undefined, scope?: string, now: Date = new Date()): ListedGoal[] {
    const activity = new Map<string | null, { ts: string; ms: number }>();
    const rows = events ?? this.db.prepare(
      "SELECT cwd, MAX(ts) AS ts FROM events GROUP BY cwd",
    ).all() as Array<{ cwd: string | null; ts: string }>;
    for (const event of rows) {
      const ms = Date.parse(event.ts);
      if (!Number.isFinite(ms)) continue;
      const current = activity.get(event.cwd);
      if (!current || ms > current.ms) activity.set(event.cwd, { ts: event.ts, ms });
    }
    const cutoff = now.getTime() - GOAL_STALE_DAYS * DAY_MS;
    const counts = this.db.prepare(
      `SELECT
         SUM(CASE WHEN closed_at IS NULL THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN closed_at IS NOT NULL THEN 1 ELSE 0 END) AS done
       FROM tasks WHERE goal_id = ?`,
    );
    return this.all(scope)
      .sort((a, b) => Number(b.closedAt === null) - Number(a.closedAt === null) || b.id - a.id)
      .map((goal) => {
        const latest = activity.get(goal.scope) ?? null;
        const taskCounts = counts.get(goal.id) as { open: number | null; done: number | null };
        return {
          ...goal,
          stale: !latest || latest.ms < cutoff,
          open: Number(taskCounts.open ?? 0),
          done: Number(taskCounts.done ?? 0),
          lastActivity: latest?.ts ?? null,
        };
      });
  }
}

/** Human-readable goals, with the newest open goal per scope marked active. */
export function renderGoals(goals: ListedGoal[]): string {
  if (!goals.length) return "No goals yet.";
  const seenOpenScopes = new Set<string | null>();
  const activeIds = new Set<number>();
  for (const goal of goals) {
    if (goal.closedAt === null && !seenOpenScopes.has(goal.scope)) {
      seenOpenScopes.add(goal.scope);
      activeIds.add(goal.id);
    }
  }
  const rank = (goal: ListedGoal): number => activeIds.has(goal.id) ? 2 : goal.closedAt === null ? 1 : 0;
  return [...goals]
    .sort((a, b) => rank(b) - rank(a) || b.id - a.id)
    .flatMap((goal) => {
      const status = activeIds.has(goal.id) ? "active"
        : goal.closedAt === null ? "open"
        : `closed · ${goal.closeSourceEventIds.length} receipts`;
      const stale = goal.stale ? " (stale)" : "";
      return [
        redact(`g#${goal.id}  ${status}${stale}  ${goal.open} open · ${goal.done} done  ${goal.content}`),
        redact(`      ${goal.scope ?? "no scope"}${goal.lastActivity ? ` · last activity ${goal.lastActivity.slice(0, 10)}` : " · no activity"}`),
      ];
    })
    .join("\n");
}

const oneLine = (value: string): string => redact(value).replace(/[\r\n]+/g, " ");

/** One goal's outcome, linked work, and the evidence at both lifecycle edges. */
export function renderGoalDetails(goal: Goal, tasks: Task[], events: LedgerEvent[]): string {
  const byId = new Map(events.map((event) => [event.id, event]));
  const receipt = (id: number): string => {
    const event = byId.get(id);
    if (!event) return `- #${id} missing event`;
    return `- #${id} ${event.toolName ?? event.eventType} · ${event.ts}`;
  };
  const open = tasks.filter((task) => task.closedAt === null);
  const done = tasks.filter((task) => task.closedAt !== null);
  const lines = [
    `g#${goal.id} ${goal.closedAt ? `closed · ${goal.closeSourceEventIds.length} receipts` : "open"}`,
    goal.content,
    `scope: ${goal.scope ?? "no scope"}`,
    `## open work (${open.length})`,
    ...open.map((task) => `- [t#${task.id}] ${task.content}`),
    `## done work (${done.length})`,
    ...done.map((task) => `- [t#${task.id}] ${task.content}`),
    `## opening receipts (${goal.sourceEventIds.length})`,
    ...goal.sourceEventIds.map(receipt),
    `## closing receipts (${goal.closeSourceEventIds.length})`,
    ...goal.closeSourceEventIds.map(receipt),
  ];
  return lines.map(oneLine).join("\n");
}
