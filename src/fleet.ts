/**
 * `opengate fleet` — a live table over every `workflow_id`-tagged event in the
 * ledger, ours or another orchestrator's.
 *
 * `runner.ts` is not the only writer of workflow-linked events: `hook.ts` and
 * `gate.ts` stamp `{workflow_id, step}` onto whatever tool call happened to
 * export `OPENGATE_WORKFLOW`/`OPENGATE_STEP`, regardless of who set those env
 * vars. So a row here shows `WorkflowStore`'s own status when this workflow
 * is one we track, and falls back to the linked event's own shape (a
 * `GateDecision`'s `decision`, or just its type) when it is not — "unmanaged"
 * rather than a guess.
 */
import type { AgentStore } from "./agents.ts";
import type { LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import type { WorkflowStore } from "./workflow.ts";

export type FleetRow = {
  workflowId: number;
  step: number;
  lane: string | null;
  agent: string;
  persona: string | null;
  lastEvent: string;
  status: string;
};

function workflowLinkOf(e: LedgerEvent): { workflowId: number; step: number } | null {
  if (!e.payload) return null;
  try {
    const p = JSON.parse(e.payload) as Record<string, unknown>;
    if (typeof p.workflow_id === "number" && typeof p.step === "number") return { workflowId: p.workflow_id, step: p.step };
  } catch { /* not JSON, or not ours: no link */ }
  return null;
}

/** The most recent workflow-linked event per (workflowId, step), across every agent. */
export function buildFleet(events: LedgerEvent[], store: WorkflowStore, agents: AgentStore): FleetRow[] {
  const latest = new Map<string, { workflowId: number; step: number; event: LedgerEvent }>();
  for (const e of events) {
    const link = workflowLinkOf(e);
    if (!link) continue;
    const key = `${link.workflowId}:${link.step}`;
    const cur = latest.get(key);
    if (!cur || e.id > cur.event.id) latest.set(key, { ...link, event: e });
  }

  const rows: FleetRow[] = [];
  for (const { workflowId, step, event } of latest.values()) {
    const wf = store.get(workflowId);
    const wfStep = wf?.steps.find((s) => s.idx === step);
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(event.payload ?? "{}") as Record<string, unknown>; } catch { /* leave empty */ }
    const status = wfStep
      ? wfStep.status
      : typeof payload.decision === "string"
        ? `${payload.decision} (unmanaged)`
        : `${event.eventType} (unmanaged)`;
    const agentRow = agents.get(event.agent);
    rows.push({
      workflowId,
      step,
      lane: wfStep?.lane ?? null,
      agent: event.agent,
      persona: agentRow?.persona ?? null,
      lastEvent: `#${event.id} ${event.toolName ?? event.eventType} · ${event.ts}`,
      status,
    });
  }
  return rows.sort((a, b) => a.workflowId - b.workflowId || a.step - b.step);
}

export function renderFleet(rows: FleetRow[]): string {
  if (!rows.length) return "No workflow-tagged activity.";
  const header = ["workflow", "step", "lane/agent", "last event", "status"];
  const body = rows.map((r) => [
    `w#${r.workflowId}`,
    String(r.step),
    redact(r.lane ? `${r.lane} (${r.agent})` : r.persona ? `${r.agent} · ${r.persona}` : r.agent),
    redact(r.lastEvent),
    redact(r.status),
  ]);
  const widths = header.map((label, i) => Math.max(label.length, ...body.map((row) => row[i]!.length)));
  return [header, ...body]
    .map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]!))).join("  "))
    .join("\n");
}

// ── --follow ─────────────────────────────────────────────────────────────────

export type FollowDeps = { events: () => LedgerEvent[]; store: WorkflowStore; agents: AgentStore };
export type FollowOpts = {
  print: (s: string) => void;
  /** Default 1000ms. */
  intervalMs?: number;
  /** Default: real `setTimeout`. Injectable so tests never wait on a real clock. */
  sleep?: (ms: number) => Promise<void>;
  /** Default: unbounded (until the process is killed). Tests cap this. */
  maxTicks?: number;
};

/**
 * The polling loop `panel.ts`'s SSE endpoint uses (id > last, every N ms),
 * reused here without the HTTP server or the daemon — `fleet --follow` just
 * reprints the table to the terminal until the operator kills it or
 * `maxTicks` runs out.
 */
export async function followFleet(deps: FollowDeps, opts: FollowOpts): Promise<void> {
  const interval = opts.intervalMs ?? 1000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const maxTicks = opts.maxTicks ?? Infinity;
  for (let tick = 0; tick < maxTicks; tick++) {
    opts.print(renderFleet(buildFleet(deps.events(), deps.store, deps.agents)));
    if (tick < maxTicks - 1) await sleep(interval);
  }
}
