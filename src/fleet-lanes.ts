/**
 * Fleet lanes — delegated work, one row per unit, read back from the ledger.
 *
 * Two sources, no new state:
 *   - `todo --run --lanes` workflow steps: WorkflowStepStarted → WorkflowStepRan | WorkflowStepAbandoned |
 *     WorkflowStepInterrupted (runner.ts), plus the gate calls stamped with the same workflow_id/step.
 *   - handoffs: Handoff → HandoffAck (handoff.ts).
 *
 * Each lane carries status, duration, outcome and the ledger event ids it came from (receipts), so a row can
 * be followed to `opengate why`/`log`. Every string is redacted and clipped; nothing here writes.
 */
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { WorkflowStore } from "./workflow.ts";

export type LaneStatus = "running" | "done" | "failed" | "abandoned" | "interrupted" | "pending" | "accepted" | "declined";
export type FleetLane = {
  key: string;
  kind: "step" | "handoff";
  /** codex / omp / claude / ssh / manual for steps; "from → to" for handoffs. */
  lane: string;
  title: string;
  status: LaneStatus;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  outcome: string;
  /** Ledger event ids this row is built from. */
  receipts: number[];
  workflowId?: number;
  step?: number;
  /** Gate decisions stamped onto this step while it ran. */
  gate?: { allow: number; ask: number; deny: number };
  tokens?: number | null;
  costUsd?: number | null;
};

type Row = { id: number; ts: string; agent: string; session_id: string; event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => {
  if (!p || p.startsWith("enc:")) return {};
  try { const v = JSON.parse(p) as unknown; return v && typeof v === "object" ? v as Record<string, unknown> : {}; } catch { return {}; }
};
const clip = (s: string, n: number): string => redact(s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ms = (a: string, b: string): number | null => { const d = Date.parse(b) - Date.parse(a); return Number.isFinite(d) && d >= 0 ? d : null; };

const STEP_TYPES = ["WorkflowStepStarted", "WorkflowStepRan", "WorkflowStepAbandoned", "WorkflowStepInterrupted"];

/** Rows the caller already holds in memory (oldest first), so a poll does not rescan the table: workflow steps, gate calls that carry a workflow id, handoffs. */
export type FleetRows = { steps: readonly Row[]; gate: readonly { id: number; ts: string; payload: string | null }[]; handoffs: readonly Row[] };

export function fleetLanes(ledger: Ledger, opts: { days?: number; limit?: number; now?: number; rows?: FleetRows } = {}): FleetLane[] {
  const now = opts.now ?? Date.now();
  const since = new Date(now - (opts.days ?? 14) * 86_400_000).toISOString();
  const db = ledger.database;
  const lanes: FleetLane[] = [];

  // ── workflow steps ──
  const titles = new Map<string, { title: string; lane: string | null; name: string }>();
  try {
    for (const w of new WorkflowStore(ledger).all()) for (const s of w.steps) titles.set(`${w.id}:${s.idx}`, { title: s.title, lane: s.lane, name: w.name });
  } catch { /* no workflow table yet */ }
  const stepRows = opts.rows ? opts.rows.steps.filter((r) => r.ts >= since) : db.prepare(`SELECT id, ts, agent, session_id, event_type, payload FROM events WHERE ts >= ? AND event_type IN (${STEP_TYPES.map((t) => `'${t}'`).join(",")}) ORDER BY id`).all(since) as Row[];
  const by = new Map<string, FleetLane>();
  for (const r of stepRows) {
    const p = parse(r.payload);
    if (typeof p.workflow_id !== "number" || typeof p.step !== "number") continue;
    const key = `w${p.workflow_id}:${p.step}`;
    const meta = titles.get(`${p.workflow_id}:${p.step}`);
    const cur = by.get(key) ?? {
      key, kind: "step" as const, lane: String(p.lane ?? meta?.lane ?? "?"), title: clip(meta ? `${meta.name} · ${meta.title}` : `w#${p.workflow_id} step ${p.step}`, 160),
      status: "running" as LaneStatus, startedAt: r.ts, endedAt: null, durationMs: null, outcome: "", receipts: [], workflowId: p.workflow_id, step: p.step,
    };
    cur.receipts.push(r.id);
    if (typeof p.lane === "string") cur.lane = p.lane;
    if (r.event_type === "WorkflowStepStarted") { cur.startedAt = r.ts; cur.status = "running"; cur.endedAt = null; cur.durationMs = null; cur.outcome = typeof p.host === "string" ? `on ${clip(p.host, 60)}` : ""; }
    else {
      cur.endedAt = r.ts; cur.durationMs = ms(cur.startedAt, r.ts);
      if (r.event_type === "WorkflowStepRan") {
        const code = typeof p.exit_code === "number" ? p.exit_code : null;
        cur.status = code === 0 ? "done" : "failed";
        const u = (p.usage ?? null) as Record<string, unknown> | null;
        cur.tokens = u && typeof u.totalTokens === "number" ? u.totalTokens : null;
        cur.costUsd = u && typeof u.costUsd === "number" ? u.costUsd : null;
        cur.outcome = clip(`exit ${code ?? "?"}${typeof p.failure === "string" ? ` [${p.failure}]` : ""}${typeof p.summary === "string" && p.summary ? ` — ${p.summary}` : ""}`, 220);
      } else if (r.event_type === "WorkflowStepAbandoned") { cur.status = "abandoned"; cur.outcome = clip(String(p.reason ?? "abandoned"), 220); }
      else { cur.status = "interrupted"; cur.outcome = "interrupted before it finished"; }
    }
    by.set(key, cur);
  }
  // gate calls stamped with workflow_id/step (hook.ts/gate.ts), counted per step
  if (by.size) {
    const g = opts.rows ? opts.rows.gate.filter((r) => r.ts >= since) : db.prepare("SELECT id, payload FROM events WHERE ts >= ? AND event_type = 'GateDecision' AND payload LIKE '%\"workflow_id\"%'").all(since) as Array<{ id: number; payload: string | null }>;
    for (const r of g) {
      const p = parse(r.payload);
      const l = by.get(`w${String(p.workflow_id)}:${String(p.step)}`);
      if (!l) continue;
      const d = String(p.decision ?? "");
      const c = (l.gate ??= { allow: 0, ask: 0, deny: 0 });
      if (d === "allow" || d === "ask" || d === "deny") c[d]++;
    }
  }
  lanes.push(...by.values());

  // ── handoffs ──
  const hs = opts.rows ? opts.rows.handoffs.filter((r) => r.ts >= since) : db.prepare("SELECT id, ts, agent, session_id, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('Handoff','HandoffAck') ORDER BY id").all(since) as Row[];
  const hmap = new Map<number, FleetLane>();
  for (const r of hs) {
    const p = parse(r.payload);
    if (r.event_type === "Handoff" && typeof p.to === "string") {
      hmap.set(r.id, {
        key: `h${r.id}`, kind: "handoff", lane: `${clip(String(p.from ?? r.agent), 40)} → ${clip(p.to, 40)}`, title: clip(String(p.task ?? ""), 200),
        status: "pending", startedAt: r.ts, endedAt: null, durationMs: null, outcome: "waiting for the target", receipts: [r.id],
      });
    } else if (r.event_type === "HandoffAck" && typeof p.handoff === "number") {
      const l = hmap.get(p.handoff);
      if (!l) continue;
      const st = p.status;
      if (st === "accepted" || st === "done" || st === "declined") l.status = st;
      l.receipts.push(r.id);
      if (st === "done" || st === "declined") { l.endedAt = r.ts; l.durationMs = ms(l.startedAt, r.ts); }
      l.outcome = typeof p.note === "string" && p.note ? clip(p.note, 220) : String(st);
    }
  }
  lanes.push(...hmap.values());

  lanes.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  return lanes.slice(0, opts.limit ?? 200);
}

/** Group by lane name for the board: running first, then the most recent finished ones. */
export function groupByLane(lanes: readonly FleetLane[]): Array<{ lane: string; items: FleetLane[]; running: number }> {
  const m = new Map<string, FleetLane[]>();
  for (const l of lanes) (m.get(l.lane) ?? m.set(l.lane, []).get(l.lane)!).push(l);
  return [...m.entries()].map(([lane, items]) => ({ lane, items, running: items.filter((i) => i.status === "running" || i.status === "pending" || i.status === "accepted").length }))
    .sort((a, b) => b.running - a.running || a.lane.localeCompare(b.lane));
}
