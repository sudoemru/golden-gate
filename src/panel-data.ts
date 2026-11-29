/**
 * The panel's readings — the numbers and traces the readout station shows.
 *
 * Every figure here is counted from the ledger or a store, never estimated in
 * the page, and every string passes redact() before it leaves (rule 4). The
 * expensive views read by SQL aggregate over a time range rather than walking
 * the whole chain: measured 24.09, a full scanAll() on this machine's 49k
 * events is ~290 ms, and the overview is opened far more often than that is
 * worth paying.
 */
import { activeHalt, haltLine } from "./halt.ts";
import { seenIdentities } from "./agents.ts";
import { opengateHome, type Ledger, type LedgerEvent } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { RuleStore } from "./rules.ts";
import { TaskStore } from "./tasks.ts";
import { redact } from "./redact.ts";
import { summarize } from "./hook.ts";
import { effectiveCwd } from "./scope.ts";
import { analyze } from "./waste.ts";
import { laneSpend } from "./lane-spend.ts";
import { WorkflowStore } from "./workflow.ts";
import { ReportStore } from "./reports.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { cachedOffer, currentVersion } from "./update-check.ts";

export type Range = "24h" | "7d" | "30d";
const RANGE_MS: Record<Range, number> = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
/** Buckets per range: an hour is the grain a person reads a week at; 15 minutes for a day. */
const BUCKETS: Record<Range, number> = { "24h": 96, "7d": 168, "30d": 120 };
/** Agent lanes drawn separately; the rest are folded into "other". */
const MAX_LANES = 6;

export const parseRange = (v: string | null): Range => (v === "7d" || v === "30d" ? v : "24h");

const json = (s: string | null): Record<string, unknown> => {
  try { return JSON.parse(s ?? "{}") as Record<string, unknown>; } catch { return {}; }
};
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

type Row = { id: number; ts: string; agent: string; event_type: string; tool_name: string | null; payload: string | null };

/** Events after `sinceIso`, of the given types, newest last. Payloads are read raw — decryption is the ledger's job for bodies we render. */
function rowsSince(ledger: Ledger, sinceIso: string, types: string[]): Row[] {
  const marks = types.map(() => "?").join(",");
  return ledger.database
    .prepare(`SELECT id, ts, agent, event_type, tool_name, payload FROM events WHERE ts >= ? AND event_type IN (${marks}) ORDER BY id`)
    .all(sinceIso, ...types) as Row[];
}

/** The strip chart: activity per agent per bucket, and the marks that matter on top of it. */
export function trace(ledger: Ledger, range: Range, now = Date.now()) {
  const span = RANGE_MS[range];
  const n = BUCKETS[range];
  const bucketMs = span / n;
  const from = now - span;
  const fromIso = new Date(from).toISOString();
  const rows = ledger.database
    .prepare("SELECT agent, ts FROM events WHERE ts >= ? AND agent != 'opengate' AND agent != 'panel' AND event_type IN ('PostToolUse','PostToolUseFailure','UserPromptSubmit','SessionStart')")
    .all(fromIso) as Array<{ agent: string; ts: string }>;
  const totals = new Map<string, number>();
  for (const r of rows) totals.set(r.agent, (totals.get(r.agent) ?? 0) + 1);
  const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_LANES).map(([a]) => a);
  const laneOf = (a: string) => (top.includes(a) ? a : "other");
  const lanes = new Map<string, number[]>();
  for (const a of [...top, ...(totals.size > top.length ? ["other"] : [])]) lanes.set(a, new Array(n).fill(0));
  for (const r of rows) {
    const i = Math.min(n - 1, Math.max(0, Math.floor((Date.parse(r.ts) - from) / bucketMs)));
    lanes.get(laneOf(r.agent))![i]++;
  }

  // The marks: what the gate stopped or asked about, when the brain was handed
  // over or asked, when it learned.
  const marks: Array<{ id: number; ts: string; kind: string; label: string }> = [];
  for (const r of rowsSince(ledger, fromIso, ["GateDecision", "Recall", "PromptHint", "DistillRun"])) {
    const p = json(r.payload);
    if (r.event_type === "GateDecision") {
      const d = String(p.decision ?? "");
      if (d === "allow") continue;
      marks.push({ id: r.id, ts: r.ts, kind: d === "deny" ? "deny" : d === "route" ? "route" : "ask", label: redact(String(p.reason ?? p.summary ?? d)).slice(0, 140) });
    } else if (r.event_type === "DistillRun") {
      marks.push({ id: r.id, ts: r.ts, kind: "distill", label: `learned ${num(p.accepted)}${num(p.failed) ? `, ${num(p.failed)} batch(es) failed` : ""}${typeof p.costUsd === "number" ? ` · $${(p.costUsd as number).toFixed(2)}` : ""}` });
    } else if (r.event_type === "PromptHint") {
      const ids = Array.isArray(p.returned) ? (p.returned as number[]) : [];
      marks.push({ id: r.id, ts: r.ts, kind: "hint", label: ids.length ? `handed facts ${ids.map((i) => `#${i}`).join(" ")}` : `pointer · ${num(p.facts)} fact(s)` });
    } else {
      const ids = Array.isArray(p.returned) ? (p.returned as number[]) : [];
      if (p.via === "hint") continue; // the PromptHint mark already says it
      marks.push({ id: r.id, ts: r.ts, kind: "recall", label: `recall via ${String(p.via ?? "?")} · ${ids.length} fact(s)` });
    }
  }
  // Facts learned per bucket: the brain's own lane.
  const learned = new Array(n).fill(0);
  for (const r of ledger.database.prepare("SELECT created_at AS ts FROM memories WHERE created_at >= ?").all(fromIso) as Array<{ ts: string }>) {
    const i = Math.min(n - 1, Math.max(0, Math.floor((Date.parse(r.ts) - from) / bucketMs)));
    learned[i]++;
  }
  return {
    range, from: fromIso, to: new Date(now).toISOString(), bucketMs, buckets: n,
    lanes: [...lanes.entries()].map(([agent, counts]) => ({ agent, counts, total: counts.reduce((s, c) => s + c, 0) })),
    learned, marks,
  };
}

/** The readings band: one number per instrument, each counted, each with where it came from. */
export function overview(ledger: Ledger, now = Date.now()) {
  const halt = haltLine(activeHalt(opengateHome(), now));
  const d7 = new Date(now - 7 * 86_400_000).toISOString();
  const d1 = new Date(now - 86_400_000).toISOString();
  const db = ledger.database;
  const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...(args as never[])) as { n: number }).n;

  const gate = { allow: 0, ask: 0, deny: 0, route: 0 } as Record<string, number>;
  const rules = new Map<string, number>();
  for (const r of rowsSince(ledger, d7, ["GateDecision"])) {
    const p = json(r.payload);
    const d = String(p.decision ?? "");
    if (Object.hasOwn(gate, d)) gate[d]++;
    if (d !== "allow" && p.reason) { const k = redact(String(p.reason)).slice(0, 90); rules.set(k, (rules.get(k) ?? 0) + 1); }
  }
  const brain = { hints: 0, handed: 0, recallMcp: 0, recallCli: 0 };
  for (const r of rowsSince(ledger, d7, ["PromptHint", "Recall"])) {
    const p = json(r.payload);
    if (r.event_type === "PromptHint") { brain.hints++; if (Array.isArray(p.returned)) brain.handed += (p.returned as unknown[]).length; }
    else if (p.via === "mcp") brain.recallMcp++;
    else if (p.via === "cli") brain.recallCli++;
  }
  // MCP recall calls recorded as tool calls before the Recall receipt existed.
  const recallTool = count("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND tool_name LIKE '%opengate__recall%'", d7);

  const distills = rowsSince(ledger, d7, ["DistillRun"]).map((r) => ({ ts: r.ts, p: json(r.payload) }));
  const lastDistill = distills[distills.length - 1];

  const store = new MemoryStore(ledger);
  const facts = store.current();
  const ids = seenIdentities(db);
  const agents = (db.prepare("SELECT agent, COUNT(*) AS n FROM events WHERE ts >= ? AND agent NOT IN ('opengate','panel') GROUP BY agent ORDER BY n DESC").all(d7) as Array<{ agent: string; n: number }>)
    .map((a) => ({ ...a, id: ids.get(a.agent) ?? null }));
  const last = ledger.recent(1)[0];
  const v = ledger.verify();

  // Waste and lane spend need event bodies; read the week only.
  const weekIds = (db.prepare("SELECT id FROM events WHERE ts >= ? ORDER BY id").all(d7) as Array<{ id: number }>).map((r) => r.id);
  const week: LedgerEvent[] = weekIds.length ? ledger.getMany(weekIds) : [];
  const waste = analyze(week, { days: 7, now: new Date(now) });

  return {
    // The kill switch (halt.ts): the panel shows it in the lamp; null when not halted.
    halt,
    chain: { ok: v.ok, count: v.count, brokenAtId: v.brokenAtId },
    lastEvent: last ? { ts: last.ts, agent: ids.get(last.agent) ?? last.agent, summary: redact(summarize(last.eventType, last.toolName, last.payload)).slice(0, 120) } : null,
    events: { day: count("SELECT COUNT(*) AS n FROM events WHERE ts >= ?", d1), week: weekIds.length },
    sessions: { week: count("SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE ts >= ? AND agent NOT IN ('opengate','panel')", d7) },
    agents,
    facts: { total: facts.length, week: facts.filter((m) => m.createdAt >= d7).length, golden: new RuleStore(ledger).all().length },
    brain: { ...brain, recallTool },
    gate: { ...gate, topRules: [...rules.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([rule, n]) => ({ rule, n })) },
    distill: lastDistill
      ? { ts: lastDistill.ts, accepted: num(lastDistill.p.accepted), failed: num(lastDistill.p.failed), costUsd: typeof lastDistill.p.costUsd === "number" ? lastDistill.p.costUsd : null, runs: distills.length, weekCost: distills.reduce((s, x) => s + num(x.p.costUsd), 0) }
      : null,
    lanes: laneSpend(week, { days: 7, now }),
    waste: { redundantCalls: waste.redundantCalls, analysable: waste.analysable, rate: waste.redundancyRate, estTokens: waste.estWastedTokens, top: waste.items.slice(0, 6).map((i) => ({ target: redact(i.target).slice(0, 120), kind: i.kind, total: i.total, redundant: i.redundant, estTokens: i.estTokens, agents: i.agents })) },
    todos: { open: count("SELECT COUNT(*) AS n FROM tasks WHERE closed_at IS NULL") },
    // A newer published release, from the cache only (update-check.ts); null when none is known.
    update: cachedOffer(currentVersion()),
  };
}

/** The event log: newest first, filtered by time window, agent, type or session. */
export function events(ledger: Ledger, q: { from?: string | null; to?: string | null; agent?: string | null; type?: string | null; session?: string | null; before?: number | null; limit?: number; quiet?: boolean }) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.from) { where.push("ts >= ?"); args.push(q.from); }
  if (q.to) { where.push("ts < ?"); args.push(q.to); }
  if (q.agent) { where.push("agent = ?"); args.push(q.agent); }
  if (q.type) { where.push("event_type = ?"); args.push(q.type); }
  if (q.session) { where.push("session_id LIKE ?"); args.push(`${q.session.replace(/[%_]/g, "")}%`); }
  if (q.before) { where.push("id < ?"); args.push(q.before); }
  const limit = Math.min(200, Math.max(1, q.limit ?? 60));
  // quiet: every tool call is also an "allow" GateDecision — half the log saying
  // nothing. The gate's row is kept only when it did something: deny, ask, route.
  const idents = seenIdentities(ledger.database);
  const ids = (ledger.database
    .prepare(`SELECT id FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${q.quiet ? limit * 3 : limit}`)
    .all(...(args as never[])) as Array<{ id: number }>).map((r) => r.id);
  let rows = ids.length ? ledger.getMany(ids) : [];
  rows.sort((a, b) => b.id - a.id);
  const gateOf = (e: LedgerEvent) => (e.eventType === "GateDecision" ? json(e.payload) : null);
  if (q.quiet) rows = rows.filter((e) => { const g = gateOf(e); return !g || String(g.decision) !== "allow"; }).slice(0, limit);
  return {
    events: rows.map((e) => {
      const g = gateOf(e);
      return {
        id: e.id, ts: e.ts, agent: e.agent, ident: idents.get(e.agent) ?? null, session: e.sessionId.slice(0, 8), type: e.eventType, tool: e.toolName,
        decision: g ? String(g.decision ?? "") : null,
        cwd: effectiveCwd(e),
        summary: (g
          ? redact(`${String(g.summary ?? e.toolName ?? "")}${g.decision !== "allow" && g.reason ? ` — ${String(g.reason)}` : ""}`)
          : redact(summarize(e.eventType, e.toolName, e.payload))).slice(0, 240),
      };
    }),
  };
}

/** The brain, searchable: newest first unless asked otherwise. */
export function factList(ledger: Ledger, q: { q?: string | null; kind?: string | null; sort?: string | null; golden?: boolean; limit?: number; offset?: number }) {
  const store = new MemoryStore(ledger);
  const golden = new RuleStore(ledger).goldenIds();
  const words = (q.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  let rows = store.current()
    .filter((m) => !q.kind || m.kind === q.kind)
    .filter((m) => !q.golden || golden.has(m.id))
    .filter((m) => { const hay = m.content.toLowerCase(); return words.every((w) => hay.includes(w)); });
  const total = rows.length;
  if (q.sort === "confidence") rows.sort((a, b) => b.confidence - a.confidence || b.id - a.id);
  else if (q.sort === "receipts") rows.sort((a, b) => b.sourceEventIds.length - a.sourceEventIds.length || b.id - a.id);
  else rows.sort((a, b) => b.id - a.id);
  const limit = Math.min(300, Math.max(1, q.limit ?? 80));
  rows = rows.slice(q.offset ?? 0, (q.offset ?? 0) + limit);
  const boundaryIds = [...new Set(rows.flatMap((m) => [m.validFromEvent, ...(m.invalidatedByEvent === null ? [] : [m.invalidatedByEvent])]))];
  const boundaryTs = new Map(ledger.getMany(boundaryIds).map((event) => [event.id, event.ts]));
  const kinds: Record<string, number> = {};
  for (const m of store.current()) kinds[m.kind] = (kinds[m.kind] ?? 0) + 1;
  return {
    total, kinds,
    facts: rows.map((m) => ({
      id: m.id, kind: m.kind, content: redact(m.content), scope: m.scope, confidence: m.confidence,
      createdAt: m.createdAt, knownAt: m.createdAt,
      validFrom: { event: m.validFromEvent, ts: boundaryTs.get(m.validFromEvent) ?? "" },
      invalidatedBy: m.invalidatedByEvent === null ? null : { event: m.invalidatedByEvent, ts: boundaryTs.get(m.invalidatedByEvent) ?? "" },
      golden: golden.has(m.id), sources: m.sourceEventIds.length,
    })),
  };
}

/** Unfinished work and what was decided: the operator's own notes. */
export function work(ledger: Ledger) {
  const tasks = new TaskStore(ledger).open(undefined);
  const notes = new NoteStore(ledger).all(120);
  return {
    todos: tasks.map((t) => ({ id: t.id, content: redact(t.content), createdAt: t.createdAt, stale: t.stale, scope: t.scope })).reverse(),
    decisions: notes.filter((n) => n.kind === "decision").slice(0, 30).map((n) => ({ id: n.id, content: redact(n.content), createdAt: n.createdAt })),
    notes: notes.filter((n) => n.kind !== "decision").slice(0, 40).map((n) => ({ id: n.id, kind: n.kind, content: redact(n.content), createdAt: n.createdAt })),
  };
}

// ── Live (the war room) and Runs (operations) ───────────────────────────────


/** Who is working right now: sessions with activity in the last `minutes`, and the runs still open. */
export function live(ledger: Ledger, minutes = 20, now = Date.now()) {
  const since = new Date(now - minutes * 60_000).toISOString();
  const rows = ledger.database
    .prepare("SELECT id, session_id, agent, ts FROM events WHERE ts >= ? AND agent NOT IN ('opengate','panel') AND event_type != 'GateDecision' ORDER BY id")
    .all(since) as Array<{ id: number; session_id: string; agent: string; ts: string }>;
  const by = new Map<string, { agent: string; first: string; last: string; n: number; ids: number[]; perMin: number[] }>();
  for (const r of rows) {
    const s = by.get(r.session_id) ?? { agent: r.agent, first: r.ts, last: r.ts, n: 0, ids: [] as number[], perMin: new Array<number>(minutes).fill(0) };
    s.n++; s.last = r.ts; s.ids.push(r.id);
    const m = Math.min(minutes - 1, Math.max(0, Math.floor((Date.parse(r.ts) - (now - minutes * 60_000)) / 60_000)));
    s.perMin[m]!++;
    by.set(r.session_id, s);
  }
  const sessions = [...by.entries()].sort((a, b) => (a[1].last < b[1].last ? 1 : -1)).slice(0, 12).map(([id, s]) => {
    const recent = ledger.getMany(s.ids.slice(-5)).sort((a, b) => b.id - a.id);
    const lastEv = recent[0];
    return {
      session: id.slice(0, 8), agent: s.agent, last: s.last, events: s.n, perMin: s.perMin,
      cwd: lastEv ? effectiveCwd(lastEv) : null,
      recent: recent.map((e) => ({ id: e.id, ts: e.ts, type: e.eventType, tool: e.toolName, summary: redact(summarize(e.eventType, e.toolName, e.payload)).slice(0, 160) })),
    };
  });
  const open = new WorkflowStore(ledger).all().filter((w) => w.status === "running" || w.status === "pending").slice(0, 8);
  return { minutes, sessions, workflows: open.map(wf), approvals: pendingApprovals(ledger, now) };
}

const wf = (w: ReturnType<WorkflowStore["all"]>[number]) => ({
  id: w.id, name: redact(w.name), status: w.status, source: w.source, createdAt: w.createdAt, updatedAt: w.updatedAt,
  steps: w.steps.map((s) => ({ idx: s.idx, kind: s.kind, title: redact(s.title).slice(0, 160), lane: s.lane, status: s.status, report: s.reportPath })),
});

/** Every workflow the runner or a person started, with what each lane reported; and the reports on record. */
export function runs(ledger: Ledger) {
  const flows = new WorkflowStore(ledger).all().slice(-40).reverse();
  const usage = new Map<string, { tokens: number | null; costUsd: number | null; exit: number }>();
  for (const r of ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'WorkflowStepRan' ORDER BY id").all() as Array<{ payload: string | null }>) {
    const p = json(r.payload);
    const u = (p.usage ?? null) as Record<string, unknown> | null;
    usage.set(`${num(p.workflow_id)}:${num(p.step)}`, { tokens: u && typeof u.totalTokens === "number" ? u.totalTokens : null, costUsd: u && typeof u.costUsd === "number" ? u.costUsd : null, exit: num(p.exit_code) });
  }
  const reports = new ReportStore(ledger).list(undefined, { limit: 40 });
  return {
    workflows: flows.map((w) => ({ ...wf(w), steps: wf(w).steps.map((s) => ({ ...s, ...(usage.get(`${w.id}:${s.idx}`) ?? {}) })) })),
    reports: reports.map((r) => ({ id: r.id, title: redact(r.title ?? r.path.split("/").pop() ?? ""), path: redact(r.path), scope: r.scope, producedAt: r.producedAt, bytes: r.bytes, stale: r.stale, missing: r.missing })),
  };
}
