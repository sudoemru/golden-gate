/**
 * `workflow` — a named, ordered, resumable list of steps.
 *
 * The definition is deliberately narrow (docs/plans/2026-09-16-p3-workflow-brief.md):
 * a workflow does not start agents, does not run steps in parallel, and does
 * not choose a model. Each step is one tool call that goes through the gate
 * and leaves a receipt — the same "cite the events" discipline `goals.ts` and
 * `tasks.ts` already use, one level up. If this definition grows, it stops;
 * that is a design decision, not an oversight.
 *
 * A step's receipt is the ledger event carrying its `workflow_id`/`step` in
 * the payload — added by `hook.ts` when the agent exports
 * OPENGATE_WORKFLOW/OPENGATE_STEP before running the tool. Captured once, at
 * the moment a step is advanced, the same choice `goals.ts` made for its own
 * sources rather than a query-time recomputation.
 *
 * Deny detection deliberately stops at what `hook.ts` already carries: a step
 * is "denied" when a linked event's payload says so (`decision === "deny"`,
 * the same shape `gate.ts` writes for its own GateDecision events). Wiring
 * `gate.ts` itself to stamp workflow_id/step on that event is out of scope for
 * this brief — see docs/plans/2026-09-16-p3-workflow.md, "Bilinçli sınırlar".
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { RECEIPT_WINDOW } from "./tasks.ts";
import type { Distiller } from "./distill.ts";
import type { ContextDeps } from "./context.ts";
import { compileContext } from "./context.ts";

export type StepKind = "research" | "diagnose" | "prepare" | "change";
/** `ssh` (K2.4) runs a command on a remote host alias through the LOCAL gate;
 * it is operator-assigned only — `parsePlan` never lets a model pick it. */
export type Lane = "codex" | "omp" | "claude" | "manual" | "ssh";
export type WorkflowSource = "manual" | "plan" | "template";
export type WorkflowStatus = "pending" | "running" | "done" | "stopped";
/**
 * `abandoned` (K1.4): the runner closed the step WITHOUT doing it, and the
 * receipt (`eventId`) carries the reason. Two-state close: a step the runner
 * finishes ends `done` with evidence or `abandoned` with a reason — never
 * silently. `skipped` is kept for the operator's own `workflow step skip`.
 */
export type StepStatus = "pending" | "running" | "done" | "denied" | "skipped" | "abandoned";

export const STEP_KINDS: readonly StepKind[] = ["research", "diagnose", "prepare", "change"];
export const LANES: readonly Lane[] = ["codex", "omp", "claude", "manual", "ssh"];

/** `depends`: 1-based indices of earlier steps this one waits for. Absent/null =
 * no declared dependency (the pre-K1.4 meaning). */
export type StepInput = { kind: StepKind; title: string; lane?: Lane | null; depends?: number[] | null };

export type WorkflowStep = {
  idx: number;
  kind: StepKind;
  title: string;
  lane: string | null;
  status: StepStatus;
  eventId: number | null;
  reportPath: string | null;
  depends: number[] | null;
};

export type Workflow = {
  id: number;
  name: string;
  source: WorkflowSource;
  templateName: string | null;
  status: WorkflowStatus;
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  sourceEventIds: number[];
  steps: WorkflowStep[];
};

export type WorkflowTemplate = {
  name: string;
  steps: StepInput[];
  sessionId: string;
  createdAt: string;
  sourceEventIds: number[];
};

const isStepKind = (v: unknown): v is StepKind => typeof v === "string" && (STEP_KINDS as string[]).includes(v);
export const isLane = (v: unknown): v is Lane => typeof v === "string" && (LANES as string[]).includes(v);

/** The session's most recent events, oldest first — the same receipt shape goals/tasks use. */
function sessionTail(db: DatabaseSync, sessionId: string): number[] {
  return (
    db.prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?").all(sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
  ).map((r) => r.id).reverse();
}

function parseDepends(raw: string | null): number[] | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((d): d is number => Number.isInteger(d)) : null;
  } catch {
    return null;
  }
}

/** Does this event's payload carry `{workflow_id, step}` matching the ones given? */
function linkedTo(e: LedgerEvent, workflowId: number, idx: number): boolean {
  if (!e.payload) return false;
  try {
    const p = JSON.parse(e.payload) as Record<string, unknown>;
    return p.workflow_id === workflowId && p.step === idx;
  } catch {
    return false;
  }
}

/** Does this event's payload say the gate denied the call it links to? */
function isDenyEvent(e: LedgerEvent): boolean {
  if (!e.payload) return false;
  try {
    return (JSON.parse(e.payload) as Record<string, unknown>).decision === "deny";
  } catch {
    return false;
  }
}

export class WorkflowStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  start(input: { name: string; steps: StepInput[]; sessionId: string; source?: WorkflowSource; templateName?: string | null }): Workflow {
    const name = input.name.trim();
    if (!name) throw new Error("a workflow needs a name");
    if (!input.steps.length) throw new Error("a workflow needs at least one step");
    for (const s of input.steps) {
      if (!isStepKind(s.kind)) throw new Error(`unknown step kind '${s.kind}'`);
      if (!s.title.trim()) throw new Error("a step needs a title");
      if (s.lane != null && !isLane(s.lane)) throw new Error(`unknown lane '${s.lane}'`);
    }
    input.steps.forEach((s, i) => {
      for (const d of s.depends ?? []) {
        // Only earlier steps: a dependency graph that can only point backwards cannot cycle.
        if (!Number.isInteger(d) || d < 1 || d > i) throw new Error(`step ${i + 1} depends on ${d}, which is not an earlier step`);
      }
    });

    const now = new Date().toISOString();
    const source = input.source ?? "manual";
    // A planned workflow is recorded, never run (brief: "yalnız kaydedilir,
    // koşturulmaz") — it starts `pending` so nobody reads it as in progress.
    const status: WorkflowStatus = source === "plan" ? "pending" : "running";
    const sources = sessionTail(this.db, input.sessionId);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare("INSERT INTO workflows (name, source, template_name, status, session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(name, source, input.templateName ?? null, status, input.sessionId, now, now);
      const id = Number(info.lastInsertRowid);

      const insertStep = this.db.prepare(
        "INSERT INTO workflow_steps (workflow_id, idx, kind, title, lane, status, depends_json) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      );
      const steps: WorkflowStep[] = input.steps.map((s, i) => {
        const idx = i + 1;
        const depends = s.depends == null ? null : [...new Set(s.depends)].sort((a, b) => a - b);
        insertStep.run(id, idx, s.kind, s.title.trim(), s.lane ?? null, depends ? JSON.stringify(depends) : null);
        return { idx, kind: s.kind, title: s.title.trim(), lane: s.lane ?? null, status: "pending", eventId: null, reportPath: null, depends };
      });

      const link = this.db.prepare("INSERT INTO workflow_sources (workflow_id, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(id, eventId);

      this.db.exec("COMMIT");
      return { id, name, source, templateName: input.templateName ?? null, status, sessionId: input.sessionId, createdAt: now, updatedAt: now, sourceEventIds: sources, steps };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private stepRows(workflowId: number): WorkflowStep[] {
    return (
      this.db.prepare("SELECT idx, kind, title, lane, status, event_id, report_path, depends_json FROM workflow_steps WHERE workflow_id = ? ORDER BY idx").all(workflowId) as Array<{
        idx: number; kind: StepKind; title: string; lane: string | null; status: StepStatus; event_id: number | null; report_path: string | null; depends_json: string | null;
      }>
    ).map((r) => ({ idx: r.idx, kind: r.kind, title: r.title, lane: r.lane, status: r.status, eventId: r.event_id, reportPath: r.report_path, depends: parseDepends(r.depends_json) }));
  }

  get(id: number): Workflow | null {
    const row = this.db.prepare("SELECT id, name, source, template_name, status, session_id, created_at, updated_at FROM workflows WHERE id = ?").get(id) as
      | { id: number; name: string; source: WorkflowSource; template_name: string | null; status: WorkflowStatus; session_id: string; created_at: string; updated_at: string }
      | undefined;
    if (!row) return null;
    const sourceEventIds = (this.db.prepare("SELECT event_id FROM workflow_sources WHERE workflow_id = ? ORDER BY event_id").all(id) as Array<{ event_id: number }>).map((r) => r.event_id);
    return {
      id: row.id, name: row.name, source: row.source, templateName: row.template_name, status: row.status,
      sessionId: row.session_id, createdAt: row.created_at, updatedAt: row.updated_at,
      sourceEventIds, steps: this.stepRows(id),
    };
  }

  all(): Workflow[] {
    const ids = (this.db.prepare("SELECT id FROM workflows ORDER BY id DESC").all() as Array<{ id: number }>).map((r) => r.id);
    return ids.map((id) => this.get(id)!);
  }

  private touch(id: number): void {
    this.db.prepare("UPDATE workflows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  private setWorkflowStatus(id: number, status: WorkflowStatus): void {
    this.db.prepare("UPDATE workflows SET status = ?, updated_at = ? WHERE id = ?").run(status, new Date().toISOString(), id);
  }

  /**
   * Re-derive denied/stopped state from the ledger. Idempotent, query-time,
   * no timers — the same shape `provenance.ts` uses for staleness, applied to
   * "did the gate say no" instead of "did the file change".
   *
   * Only a `pending` step can become `denied`: once a human has advanced it
   * with `done`/`skip`, that decision stands.
   */
  private refresh(id: number, events: LedgerEvent[]): void {
    const steps = this.stepRows(id);
    let anyDenied = false;
    for (const step of steps) {
      if (step.status !== "pending") {
        if (step.status === "denied") anyDenied = true;
        continue;
      }
      const denyEvent = events.find((e) => linkedTo(e, id, step.idx) && isDenyEvent(e));
      if (denyEvent) {
        this.db.prepare("UPDATE workflow_steps SET status = 'denied', event_id = ? WHERE workflow_id = ? AND idx = ?").run(denyEvent.id, id, step.idx);
        anyDenied = true;
      }
    }
    if (anyDenied) {
      const wf = this.db.prepare("SELECT status FROM workflows WHERE id = ?").get(id) as { status: WorkflowStatus } | undefined;
      if (wf && wf.status === "running") this.setWorkflowStatus(id, "stopped");
    }
  }

  /** Advance one step. Attaches the latest linked ledger event as its receipt, if one exists. */
  stepAdvance(id: number, idx: number, next: "done" | "skipped" | "abandoned", events: LedgerEvent[]): boolean {
    const wf = this.get(id);
    if (!wf) return false;
    const step = wf.steps.find((s) => s.idx === idx);
    if (!step) return false;

    const linked = events.filter((e) => linkedTo(e, id, idx)).sort((a, b) => a.id - b.id);
    const eventId = linked.length ? linked[linked.length - 1]!.id : step.eventId;
    this.closeStep(id, idx, next, eventId);
    return true;
  }

  /**
   * Close a step with a KNOWN receipt id (K1.4 runner: the `WorkflowStepRan` /
   * `WorkflowStepAbandoned` event it just appended) — no ledger scan, which
   * matters once several lanes close steps concurrently on a large ledger.
   */
  closeStep(id: number, idx: number, next: "done" | "skipped" | "abandoned", eventId: number | null): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE workflow_steps SET status = ?, event_id = ? WHERE workflow_id = ? AND idx = ?").run(next, eventId, id, idx);
      const remaining = this.db.prepare("SELECT COUNT(*) AS n FROM workflow_steps WHERE workflow_id = ? AND status NOT IN ('done', 'skipped', 'abandoned')").get(id) as { n: number };
      this.setWorkflowStatus(id, remaining.n === 0 ? "done" : "running");
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** `stopped → running`, resuming from the first pending step; refreshes deny state first. */
  resume(id: number, events: LedgerEvent[]): Workflow | null {
    this.refresh(id, events);
    const wf = this.get(id);
    if (!wf) return null;
    if (wf.status === "stopped" || wf.status === "pending") {
      this.setWorkflowStatus(id, "running");
      this.touch(id);
    }
    return this.get(id);
  }

  /** Read-only status, with deny state refreshed against the ledger first. */
  status(id: number, events: LedgerEvent[]): Workflow | null {
    this.refresh(id, events);
    return this.get(id);
  }

  /**
   * External stop (P3, `runner.ts`): `running`/`pending → stopped`, the same
   * state a gate denial leaves a workflow in. Used by the quota guard between
   * steps and by a step whose lane process exited non-zero — both cases where
   * continuing on our own would be worse than waiting for `resume`. Symmetric
   * with `resume()` above, which is the only way back.
   */
  stop(id: number, evenIfDone = false): Workflow | null {
    const wf = this.get(id);
    if (!wf) return null;
    // `evenIfDone` (K1.4): a run halted by a failed step whose close happened
    // to be the last one is stopped — it needs the operator — not done.
    if (wf.status === "running" || wf.status === "pending" || (evenIfDone && wf.status === "done")) {
      this.setWorkflowStatus(id, "stopped");
      this.touch(id);
    }
    return this.get(id);
  }

  /**
   * Record where a step's execution output landed (P3, `runner.ts`). Separate
   * from `stepAdvance` because a report can exist for a step that ultimately
   * did not advance to "done" (a non-zero exit still produced output worth
   * keeping) — the column already existed in the v16 schema, unused until now.
   */
  /** Lane routing (route.ts): a pending step's lane, changed by `--auto-lane` — never a step that has started, never a manual one. */
  setLane(id: number, idx: number, lane: Lane): boolean {
    return this.db.prepare("UPDATE workflow_steps SET lane = ? WHERE workflow_id = ? AND idx = ? AND status = 'pending' AND (lane IS NULL OR lane != 'manual')")
      .run(lane, id, idx).changes > 0;
  }

  setStepReport(id: number, idx: number, path: string): void {
    this.db.prepare("UPDATE workflow_steps SET report_path = ? WHERE workflow_id = ? AND idx = ?").run(path, id, idx);
  }

  /**
   * K1.4: a step the runner has dispatched is `running` while its lane process
   * lives, so `fleet`/`status` show what is in flight. Only `pending -> running`.
   */
  stepStart(id: number, idx: number): void {
    this.db.prepare("UPDATE workflow_steps SET status = 'running' WHERE workflow_id = ? AND idx = ? AND status = 'pending'").run(id, idx);
  }

  /**
   * Crash-safe resume: a step still `running` when a run begins was in flight
   * when the previous runner died — it never closed, so it goes back to
   * `pending` and runs again. Steps that closed (`done`/`abandoned`/…) are
   * never touched. Returns the indices it reset.
   */
  resetInterrupted(id: number): number[] {
    const idxs = (this.db.prepare("SELECT idx FROM workflow_steps WHERE workflow_id = ? AND status = 'running' ORDER BY idx").all(id) as Array<{ idx: number }>).map((r) => r.idx);
    if (idxs.length) this.db.prepare("UPDATE workflow_steps SET status = 'pending' WHERE workflow_id = ? AND status = 'running'").run(id);
    return idxs;
  }

  /** `workflow step retry`: an `abandoned` step back to `pending`, so a fixed
   * cause can be run again. The old receipt stays in the ledger; only closed
   * `abandoned` steps reopen — `done` evidence is never discarded. */
  reopen(id: number, idx: number): boolean {
    const info = this.db.prepare("UPDATE workflow_steps SET status = 'pending', event_id = NULL WHERE workflow_id = ? AND idx = ? AND status = 'abandoned'").run(id, idx);
    if (Number(info.changes) === 0) return false;
    const wf = this.db.prepare("SELECT status FROM workflows WHERE id = ?").get(id) as { status: WorkflowStatus } | undefined;
    if (wf?.status === "done") this.setWorkflowStatus(id, "stopped");
    return true;
  }

  // ── templates ────────────────────────────────────────────────────────────

  templateSave(ledger: Ledger, name: string, fromWorkflowId: number, sessionId: string): WorkflowTemplate {
    const wf = this.get(fromWorkflowId);
    if (!wf) throw new Error(`workflow #${fromWorkflowId} does not exist`);
    const steps: StepInput[] = wf.steps.map((s) => ({ kind: s.kind, title: s.title, lane: (s.lane as Lane | null) ?? null, ...(s.depends ? { depends: s.depends } : {}) }));
    const now = new Date().toISOString();
    const bodyJson = JSON.stringify(steps);
    const sources = sessionTail(this.db, sessionId);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR REPLACE INTO workflow_templates (name, body_json, session_id, created_at) VALUES (?, ?, ?, ?)").run(name, bodyJson, sessionId, now);
      this.db.prepare("DELETE FROM template_sources WHERE template_name = ?").run(name);
      const link = this.db.prepare("INSERT INTO template_sources (template_name, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(name, eventId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    // The template's own record is an event — not just a row — so it shows up
    // in the ledger's ordinary trail (log/search) like anything else that
    // happened, rather than being a change only this table knows about.
    try {
      ledger.append({
        agent: "opengate", sessionId, eventType: "WorkflowTemplateSaved", cwd: null,
        payload: { name, fromWorkflowId, steps },
      });
    } catch {
      // Recorder contract: fail open. The template is already saved above.
    }

    return { name, steps, sessionId, createdAt: now, sourceEventIds: sources };
  }

  templateGet(name: string): WorkflowTemplate | null {
    const row = this.db.prepare("SELECT name, body_json, session_id, created_at FROM workflow_templates WHERE name = ?").get(name) as
      | { name: string; body_json: string; session_id: string; created_at: string }
      | undefined;
    if (!row) return null;
    const sourceEventIds = (this.db.prepare("SELECT event_id FROM template_sources WHERE template_name = ? ORDER BY event_id").all(name) as Array<{ event_id: number }>).map((r) => r.event_id);
    return { name: row.name, steps: JSON.parse(row.body_json) as StepInput[], sessionId: row.session_id, createdAt: row.created_at, sourceEventIds };
  }

  templateApply(name: string, params: Record<string, string>, sessionId: string): Workflow {
    const tmpl = this.templateGet(name);
    if (!tmpl) throw new Error(`no template named '${name}'`);
    const applied = tmpl.steps.map((s) => ({
      kind: s.kind,
      lane: s.lane,
      ...(s.depends ? { depends: s.depends } : {}),
      title: s.title.replace(/\{(\w+)\}/g, (whole, key: string) => (key in params ? params[key]! : whole)),
    }));
    return this.start({ name: `${name} (applied)`, steps: applied, sessionId, source: "template", templateName: name });
  }
}

// ── rendering ────────────────────────────────────────────────────────────────

function stepLine(s: WorkflowStep): string {
  const flags = [s.lane ? `[${s.lane}]` : "", s.eventId ? `event #${s.eventId}` : ""].filter(Boolean).join(" ");
  return redact(`  ${String(s.idx).padStart(2)}. ${s.status.padEnd(7)} ${s.kind.padEnd(8)} ${s.title}${flags ? `  (${flags})` : ""}`);
}

export function renderWorkflow(wf: Workflow): string {
  const lines = [
    redact(`w#${wf.id} ${wf.name} — ${wf.status} (${wf.source}${wf.templateName ? `: ${wf.templateName}` : ""})`),
    ...wf.steps.map(stepLine),
  ];
  return lines.join("\n");
}

export function renderWorkflowStartHint(wf: Workflow): string {
  return [renderWorkflow(wf), "", `export OPENGATE_WORKFLOW=${wf.id}`].join("\n");
}

export function renderWorkflowList(all: Workflow[]): string {
  if (!all.length) return "No workflows yet.";
  return all.map((wf) => redact(`w#${wf.id} ${wf.name} — ${wf.status} (${wf.steps.filter((s) => s.status === "done").length}/${wf.steps.length} done)`)).join("\n");
}

/**
 * K1.4 two-state close, read back from the receipt: a runner-closed step's
 * event payload carries `close` — `{state:"done", evidence}` or
 * `{state:"abandoned", reason}`. Anything else (a hand-closed step, a
 * pre-K1.4 receipt) is `null`.
 */
export type StepClose =
  | { state: "done"; evidence: Record<string, unknown> }
  | { state: "abandoned"; reason: string };

export function stepClose(e: LedgerEvent | undefined): StepClose | null {
  if (!e?.payload) return null;
  try {
    const c = (JSON.parse(e.payload) as { close?: unknown }).close as Record<string, unknown> | undefined;
    if (!c || typeof c !== "object") return null;
    if (c.state === "done" && c.evidence && typeof c.evidence === "object") return { state: "done", evidence: c.evidence as Record<string, unknown> };
    if (c.state === "abandoned" && typeof c.reason === "string" && c.reason) return { state: "abandoned", reason: c.reason };
    return null;
  } catch {
    return null;
  }
}

const CLOSED: ReadonlySet<StepStatus> = new Set(["done", "abandoned", "skipped", "denied"]);

/**
 * How many closed steps carry evidence (done) or a reason (abandoned/denied).
 * A `denied` step's receipt is the gate's own deny event, which is its reason.
 * `unexplained` lists closed steps with neither — the runner never produces
 * one; an operator's bare `workflow step done|skip` does.
 */
export function closeAudit(wf: Workflow, events: LedgerEvent[]): { closed: number; explained: number; unexplained: number[] } {
  const byId = new Map(events.map((e) => [e.id, e]));
  let closed = 0, explained = 0;
  const unexplained: number[] = [];
  for (const s of wf.steps) {
    if (!CLOSED.has(s.status)) continue;
    closed++;
    const e = s.eventId != null ? byId.get(s.eventId) : undefined;
    const c = stepClose(e);
    const ok = s.status === "denied" ? !!e : c !== null && (c.state === "done") === (s.status === "done");
    if (ok) explained++;
    else unexplained.push(s.idx);
  }
  return { closed, explained, unexplained };
}

function evidenceLine(ev: Record<string, unknown>): string {
  const parts: string[] = [];
  if (ev.exit_code !== undefined) parts.push(`exit ${String(ev.exit_code)}`);
  if (typeof ev.report_path === "string") parts.push(`report ${ev.report_path}`);
  if (typeof ev.diff_stat === "string") parts.push(`diff ${ev.diff_stat || "(no changes)"}`);
  if (typeof ev.untracked === "number" && ev.untracked > 0) parts.push(`${ev.untracked} untracked`);
  if (typeof ev.commit === "string") parts.push(`commit ${ev.commit.slice(0, 12)}`);
  if (typeof ev.branch === "string") parts.push(`branch ${ev.branch}${typeof ev.worktree === "string" ? ` at ${ev.worktree}` : ""} (not merged)`);
  if (typeof ev.provider === "string") parts.push(`provider ${ev.provider}`);
  return parts.join(" · ");
}

/** `workflow why <id>` — every step, in order, with the receipt that closed it. */
export function renderWorkflowWhy(wf: Workflow, events: LedgerEvent[]): string {
  const byId = new Map(events.map((e) => [e.id, e]));
  const lines = [redact(`w#${wf.id} ${wf.name} — ${wf.status}`)];
  let receipts = 0;
  for (const s of wf.steps) {
    lines.push(redact(`  ${String(s.idx).padStart(2)}. ${s.status.padEnd(7)} ${s.title}`));
    if (s.eventId != null) {
      const e = byId.get(s.eventId);
      lines.push(e ? `      - #${e.id} ${e.toolName ?? e.eventType} · ${e.ts}` : `      - #${s.eventId} missing event`);
      const c = stepClose(e);
      if (c?.state === "done") lines.push(redact(`      evidence: ${evidenceLine(c.evidence)}`));
      else if (c?.state === "abandoned") lines.push(redact(`      reason: ${c.reason}`));
      receipts++;
    } else if (CLOSED.has(s.status)) {
      lines.push("      - closed by hand, no receipt");
    }
  }
  const audit = closeAudit(wf, events);
  lines.push(`~${receipts} receipt(s) · ${audit.explained}/${audit.closed} closed step(s) carry evidence or a reason`);
  return lines.join("\n");
}

// ── todo --plan ──────────────────────────────────────────────────────────────

export type PlanStep = { kind: StepKind; title: string; lane: Lane; depends: number[]; todoId: number; flagged: boolean };
export type PlanRejection = { reason: string; raw: unknown };
export type PlanResult = { steps: PlanStep[]; rejected: PlanRejection[] };

/**
 * The prompt is data-in-data-out like `distill.ts`'s: cite what exists, invent
 * nothing. Unlike distill, the model is not asked for prose — a plan is
 * structural, so the array shape is the entire contract.
 */
export function planSystemPrompt(): string {
  return [
    "You turn a list of open todos, each with its project context, into an ordered plan.",
    "",
    "Every step you propose must reference one of the given todo ids in todo_id. Never invent a todo.",
    "kind is one of: research, diagnose, prepare, change.",
    "lane is one of: codex, omp, claude, manual — whichever fits the step best; manual when a human must do it.",
    "depends is a list of indices (1-based, into the array you are returning) of steps that must finish first. Use [] when there are none.",
    "",
    "Reply with ONLY a JSON array: [{\"kind\": \"...\", \"title\": \"...\", \"lane\": \"...\", \"depends\": [...], \"todo_id\": N}]",
    "Return [] if nothing needs planning.",
  ].join("\n");
}

export function planUserPrompt(todos: Array<{ id: number; content: string; scope: string | null }>, contextByScope: Map<string, string>): string {
  const lines = ["<todos>"];
  for (const t of todos) lines.push(`[${t.id}] (${t.scope ?? "no scope"}) ${t.content}`);
  lines.push("</todos>", "", "<context>");
  for (const [scope, text] of contextByScope) lines.push(`-- ${scope} --`, text);
  lines.push("</context>");
  return lines.join("\n");
}

function extractPlanArray(raw: string): unknown[] | null {
  // Reasoning models leak their scratchpad ahead of the answer (`… </think> [answer]`,
  // measured 19.09 with qwen3). Only what follows the last closing tag is the reply.
  const afterThink = raw.includes("</think>") ? raw.slice(raw.lastIndexOf("</think>") + "</think>".length) : raw;
  const text = afterThink.replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    // A JSON-mode local model (Ollama `format: "json"`) can only answer with an
    // object, so the array arrives wrapped: {"steps":[…]} / {"plan":[…]}.
    // Measured 19.09 with qwen3: the bare-array contract rejected every reply.
    // Exactly one array-valued property is unambiguous; anything else is not a plan.
    if (parsed && typeof parsed === "object") {
      // A single step object is a plan of one — checked first, because a step
      // carries its own array (`depends`) that must not be mistaken for the plan.
      if ("kind" in (parsed as object) && "title" in (parsed as object)) return [parsed];
      const arrays = Object.values(parsed as Record<string, unknown>).filter(
        (v): v is unknown[] => Array.isArray(v) && v.every((item) => item !== null && typeof item === "object"),
      );
      if (arrays.length === 1) return arrays[0]!;
    }
    return null;
  } catch {
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

/** Parses and validates a model's plan reply. Throws when the reply is not JSON at all — a plan the caller cannot read is not a plan to save. */
export function parsePlan(raw: string, validTodoIds: Set<number>): PlanResult {
  const items = extractPlanArray(raw);
  if (!items) {
    // Say what came back. A bare "could not read" sends the operator guessing
    // at the model, the prompt and the parser at once (measured 19.09).
    const seen = redact(String(raw ?? "")).replace(/\s+/g, " ").trim().slice(0, 160);
    throw new Error(`the model's reply was not a JSON array we could read${seen ? ` — it began: ${seen}` : " — the reply was empty"}`);
  }

  const steps: PlanStep[] = [];
  const rejected: PlanRejection[] = [];
  // K1.4: `depends` indexes the model's array, but rejected items are dropped,
  // so positions are remapped to the saved step indices below.
  const kept = new Map<number, number>(); // model position (1-based) → saved idx
  for (const [pos0, item] of items.entries()) {
    const pos = pos0 + 1;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      rejected.push({ reason: "step was not an object", raw: item });
      continue;
    }
    const c = item as Record<string, unknown>;
    if (!isStepKind(c.kind)) {
      rejected.push({ reason: `unknown kind ${JSON.stringify(c.kind)}`, raw: item });
      continue;
    }
    if (!isLane(c.lane)) {
      rejected.push({ reason: `unknown lane ${JSON.stringify(c.lane)}`, raw: item });
      continue;
    }
    if (c.lane === "ssh") {
      // K2.4: remote execution is an operator's assignment, never a model's.
      rejected.push({ reason: "lane ssh is operator-assigned only", raw: item });
      continue;
    }
    const title = typeof c.title === "string" ? c.title.trim() : "";
    if (!title) {
      rejected.push({ reason: "step had no title", raw: item });
      continue;
    }
    const todoId = c.todo_id;
    if (typeof todoId !== "number" || !Number.isInteger(todoId) || !validTodoIds.has(todoId)) {
      rejected.push({ reason: `todo_id ${JSON.stringify(todoId)} is not one of the open todos`, raw: item });
      continue;
    }
    const raw = Array.isArray(c.depends) ? c.depends.filter((d): d is number => typeof d === "number" && Number.isInteger(d)) : [];
    // A dependency on a step that was rejected (or is not earlier) cannot be
    // honoured — running this step anyway would skip the order the model asked for.
    const missing = raw.filter((d) => !kept.has(d));
    if (missing.length) {
      rejected.push({ reason: `depends on ${missing.join(",")}, which is not a kept earlier step`, raw: item });
      continue;
    }
    const depends = raw.map((d) => kept.get(d)!);
    steps.push({ kind: c.kind, title, lane: c.lane, depends, todoId, flagged: c.kind === "change" });
    kept.set(pos, steps.length);
  }
  return { steps, rejected };
}

export type PlanRunResult =
  | { ok: true; workflow: Workflow; rejected: PlanRejection[] }
  | { ok: false; error: string };

/**
 * Compile context for every scope among the given todos, ask the model for a
 * plan in one call, validate it, and — if anything survived — save it as a
 * `source:'plan'` workflow. Always a dry run: nothing here executes a step.
 *
 * The model is injected (`Distiller`, the same type `distill.ts` uses), so
 * tests never reach the network.
 */
export async function planWorkflow(
  store: WorkflowStore,
  contextDeps: ContextDeps,
  todos: Array<{ id: number; content: string; scope: string | null }>,
  model: Distiller,
  sessionId: string,
): Promise<PlanRunResult> {
  if (!todos.length) return { ok: false, error: "no open todos to plan from" };

  const scopes = [...new Set(todos.map((t) => t.scope ?? "no scope"))];
  const contextByScope = new Map<string, string>();
  for (const scope of scopes) {
    const { text } = compileContext(contextDeps, { scope });
    contextByScope.set(scope, text);
  }

  const system = planSystemPrompt();
  const user = planUserPrompt(todos, contextByScope);

  let raw: string | null;
  try {
    raw = await model(system, user);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!raw) return { ok: false, error: "the model returned an empty response" };

  let parsed: PlanResult;
  try {
    parsed = parsePlan(raw, new Set(todos.map((t) => t.id)));
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (!parsed.steps.length) return { ok: false, error: "no valid steps in the plan" };

  const workflow = store.start({
    name: `plan ${new Date().toISOString().slice(0, 10)}`,
    steps: parsed.steps.map((s) => ({ kind: s.kind, title: s.flagged ? `[change] ${s.title}` : s.title, lane: s.lane, depends: s.depends })),
    sessionId,
    source: "plan",
  });
  return { ok: true, workflow, rejected: parsed.rejected };
}
