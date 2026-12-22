/**
 * Data behind the web panel (`opengate panel serve`). Read-only by construction: nothing here appends to the ledger
 * or touches a store's write path, and every string that leaves passes redact() (rule 4).
 *
 * What is deliberately NOT here: signed approval callbacks, full nonces, link hashes, command hashes, the TOTP
 * secret, resume handles. An approval shows an 8-character id and the exact terminal command that answers it —
 * the panel can point at a secure channel, it can never be one.
 */
import { Ledger, opengateHome } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import { foldApprovals, shown, type Row as ApprovalRow } from "./approval-state.ts";
import { liveItem, aggregateCoverage, recentNonAllow } from "./live.ts";
import { COVERAGE_DECISION_COLS, COVERAGE_RESULT_COLS, COVERAGE_TOOLS, coverageDecisionWhere, coverageResultWhere, pairCoverage, type CoverRow } from "./doctor.ts";
import { ledgerSeq, tail, warmTailStep, type TailSpec } from "./panel-cache.ts";
import { listHandoffs } from "./handoff.ts";
import { summarize } from "./hook.ts";
import { digest } from "./digest.ts";
import { friction } from "./friction.ts";
import { coach } from "./coach.ts";
import { RuleStore } from "./rules.ts";
import { NoteStore } from "./notes.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { MemoryStore } from "./memory.ts";
import { factList } from "./panel-data.ts";
import { teamStatus } from "./team.ts";
import { readView } from "./team-hub.ts";
import { hubHome, namedHubs } from "./team-hub-map.ts";
import { activeHalt, haltLine } from "./halt.ts";
import { totpConfigured } from "./totp.ts";
import { fleetLanes, groupByLane, type FleetRows } from "./fleet-lanes.ts";
import { resumeStates } from "./sealed-resume.ts";
import { Worker } from "node:worker_threads";

type Row = { id: number; ts: string; agent: string; session_id: string; event_type: string; tool_name: string | null; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p && !p.startsWith("enc:") ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

/** Event types the War Room shows. Prompts and file bodies are never streamed: only what the agent DID and what the gate SAID. */
export const WAR_TYPES = [
  "GateDecision", "ApprovalRequested", "ApprovalDecision", "ApprovalChannelFailed", "ApprovalCallbackRefused",
  "PostToolUse", "PostToolUseFailure", "SessionStart", "Handoff", "HandoffAck", "HandoffDenied",
  "WorkflowStepStarted", "WorkflowStepRan", "WorkflowStepAbandoned", "WorkflowStepInterrupted", "CheckpointRestored",
] as const;
const WAR_SQL_TYPES = WAR_TYPES.map((t) => `'${t}'`).join(",");


// ── ledger tails (src/panel-cache.ts): each question reads its rows once, then only the rows above its watermark ──
const APPROVAL_TAIL: TailSpec = { name: "approvals", cols: "id, ts, event_type, payload", where: "event_type IN ('ApprovalRequested','ApprovalDecision')", cap: 5000 };
const approvalRows = (ledger: Ledger): ApprovalRow[] => tail<ApprovalRow>(ledger, APPROVAL_TAIL);
const DAY = 86_400_000;
const COV_RESULTS: TailSpec = { name: "cov-results", cols: COVERAGE_RESULT_COLS, where: coverageResultWhere(COVERAGE_TOOLS), params: COVERAGE_TOOLS, keepMs: 9 * DAY };
const COV_DECISIONS: TailSpec = { name: "cov-decisions", cols: COVERAGE_DECISION_COLS, where: coverageDecisionWhere(COVERAGE_TOOLS), params: COVERAGE_TOOLS, keepMs: 9 * DAY };
const coverageTails = (ledger: Ledger, now: number) => {
  const floor = new Date(now - 8 * DAY).toISOString();
  return { results: tail<CoverRow>(ledger, COV_RESULTS, floor), decisions: tail<CoverRow>(ledger, COV_DECISIONS, floor) };
};
/** `coverageByAgent(ledger, days, now)` from rows held in memory: same pairing, same window (results from `days` ago, decisions one day further). */
const coverageMemo = new WeakMap<Ledger, { key: string; out: ReturnType<typeof aggregateCoverage> }>();
function coverageCached(ledger: Ledger, days: number, now: number) {
  const { results, decisions } = coverageTails(ledger, now);
  const since = new Date(now - days * DAY).toISOString(), from = new Date(now - (days + 1) * DAY).toISOString();
  // Same ledger sequence and the same window start to the minute: the tally is the same, so it is not computed again.
  const key = `${ledgerSeq(ledger)}|${days}|${since.slice(0, 16)}`;
  const hit = coverageMemo.get(ledger);
  if (hit && hit.key === key) return hit.out;
  const out = aggregateCoverage(pairCoverage(results.filter((r) => r.ts! >= since), decisions.filter((d) => d.ts! >= from), true).rows);
  coverageMemo.set(ledger, { key, out });
  return out;
}
const GATE_TAIL = (): TailSpec => ({ name: "gate-decisions", cols: "id, ts, json_extract(payload, '$.decision') AS d", where: "event_type = 'GateDecision' AND json_valid(payload)", keepMs: 9 * DAY });
const FLEET_COLS = "id, ts, agent, session_id, event_type, payload";
const FLEET_STEPS: TailSpec = { name: "fleet-steps", cols: FLEET_COLS, where: "event_type IN ('WorkflowStepStarted','WorkflowStepRan','WorkflowStepAbandoned','WorkflowStepInterrupted')", keepMs: 16 * DAY };
const FLEET_GATE: TailSpec = { name: "fleet-gate", cols: "id, ts, payload", where: "event_type = 'GateDecision' AND payload LIKE '%\"workflow_id\"%'", keepMs: 16 * DAY };
const fleetRows = (ledger: Ledger, now: number): FleetRows => {
  const floor = new Date(now - 15 * DAY).toISOString();
  return {
    steps: tail(ledger, FLEET_STEPS, floor),
    gate: tail(ledger, FLEET_GATE, floor),
    handoffs: tail(ledger, { name: "handoffs", cols: FLEET_COLS, where: "event_type IN ('Handoff','HandoffAck')" }),
  };
};
const handoffIds = (ledger: Ledger) => (type: string): number[] => tail<{ id: number; event_type: string }>(ledger, { name: "handoff-ids", cols: "id, event_type", where: "event_type IN ('Handoff','HandoffAck')" }).filter((r) => r.event_type === type).map((r) => r.id);
/** The newest 2000 gate rows are the only ones `recentNonAllow` reads; the tail keeps just their id and whether they can match. */
const nonAllowIds = (ledger: Ledger): number[] =>
  tail<{ id: number; hit: number }>(ledger, { name: "gate-nonallow", cols: "id, (payload IS NOT NULL AND payload NOT LIKE 'enc:%' AND (payload LIKE '%\"decision\":\"deny\"%' OR payload LIKE '%\"decision\":\"ask\"%')) AS hit", where: "event_type = 'GateDecision'", cap: 2000 })
    .slice(-2000).filter((r) => r.hit === 1).map((r) => r.id).reverse();

/** One stream item: the live panel's redacted shape, plus a one-line summary for tool calls. */
export function warItem(r: Row): Record<string, unknown> {
  const item = liveItem({ ...r, tool_name: r.tool_name });
  if (!item.summary && r.payload && !r.payload.startsWith("enc:")) {
    item.summary = redact(summarize(r.event_type, r.tool_name, r.payload)).slice(0, 200);
  }
  if (r.event_type === "PostToolUseFailure") item.failed = true;
  return item;
}

export const WAR_ROWS_SQL = `SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE id > ? AND event_type IN (${WAR_SQL_TYPES}) ORDER BY id LIMIT 200`;

/** How far back (in event ids) one unindexed War Room scan may look: event_type is not indexed, so the scan is bounded, never the whole table. */
const WAR_SPAN = 50_000;
const WAR_COLS = "id, ts, agent, session_id, event_type, tool_name, payload";

/**
 * Lanes per agent for the War Room's first paint: the newest events of the window, grouped by agent.
 * Measured on 121,598 events: the old `ORDER BY id DESC LIMIT 600` plan walked the whole table backwards when the window held
 * few events (3 s cold); the window now goes through the ts index, and an empty window falls back to the newest events of
 * the last 50,000 ids (`fallback: true`) instead of showing nothing. `before` pages older events (`nextBefore` for the next page).
 */
export function warSnapshot(ledger: Ledger, opts: { minutes?: number; perLane?: number; now?: number; before?: number; limit?: number } = {}) {
  const db = ledger.database;
  const now = opts.now ?? Date.now();
  const lastId = (db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
  if (opts.before !== undefined) {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 300);
    const floor = Math.max(0, opts.before - WAR_SPAN);
    const rows = db.prepare(`SELECT ${WAR_COLS} FROM events WHERE id < ? AND id >= ? AND event_type IN (${WAR_SQL_TYPES}) ORDER BY id DESC LIMIT ?`).all(opts.before, floor, limit) as Row[];
    const nextBefore = rows.length >= limit ? rows[rows.length - 1]!.id : floor;
    return { lastId, older: true as const, items: rows.map(warItem), nextBefore, done: rows.length < limit && floor <= 0 };
  }
  const minutes = opts.minutes ?? 30;
  const since = new Date(now - minutes * 60_000).toISOString();
  // The ts index finds the window's first id; the walk then goes down the primary key from the newest event and stops at 600 matches
  // (measured 100k events: ~420 ms -> ~2 ms). 1000 ids of slack cover rows whose ts is not monotonic in id (sync imports).
  let rows = db.prepare(`SELECT ${WAR_COLS} FROM events WHERE id >= COALESCE((SELECT id FROM events WHERE ts >= ? ORDER BY ts LIMIT 1), 9223372036854775000) - 1000 AND ts >= ? AND event_type IN (${WAR_SQL_TYPES}) ORDER BY id DESC LIMIT 600`).all(since, since) as Row[];
  let fallback = false;
  if (!rows.length) {
    rows = db.prepare(`SELECT ${WAR_COLS} FROM events WHERE id > ? AND event_type IN (${WAR_SQL_TYPES}) ORDER BY id DESC LIMIT 100`).all(Math.max(0, lastId - WAR_SPAN)) as Row[];
    fallback = rows.length > 0;
  }
  const per = opts.perLane ?? 25;
  const lanes = new Map<string, Array<Record<string, unknown>>>();
  let shownMin = Infinity;
  for (const r of rows) {
    const a = r.agent === "opengate" ? "gate" : r.agent;
    const l = lanes.get(a) ?? lanes.set(a, []).get(a)!;
    if (l.length < per) { l.push(warItem(r)); shownMin = Math.min(shownMin, r.id); }
  }
  const oldest = Number.isFinite(shownMin) ? shownMin : lastId;
  return {
    lastId, minutes, fallback, empty: rows.length === 0, nextBefore: oldest,
    lanes: [...lanes.entries()].map(([agent, items]) => ({ agent, items: items.reverse() })).sort((a, b) => b.items.length - a.items.length),
    pending: pendingView(ledger, opts.now).length,
  };
}

export type PendingRow = {
  id8: string; via: string; tool: string; summary: string; reason: string; harness: string; risk?: string; expiresInSec: number; askedAt: string; team: boolean;
  /** Where it can be answered. Never a URL with a credential, never a signed string. */
  answer: Array<{ channel: string; how: string }>;
};

export function pendingView(ledger: Ledger, now = Date.now()): PendingRow[] {
  return foldApprovals(approvalRows(ledger), now).map((a) => {
    const s = shown(a);
    const id8 = a.nonce.slice(0, 8);
    const answer: PendingRow["answer"] = [{ channel: "terminal", how: `opengate approve ${id8}` }];
    if (a.team) answer.splice(0, 1, { channel: "team", how: `opengate approve ${id8}  (needs your device key and an approver role)` });
    else if (a.via === "telegram") answer.push({ channel: "telegram", how: "press Approve / Deny on the bot's message (signed button)" });
    else if (a.linkHash) answer.push({ channel: "one-time link", how: "open the link the bot or Slack/Discord message carries" });
    answer.push({ channel: "live panel", how: "`opengate live` — Approve needs your TOTP or pairing code" });
    return {
      id8, via: a.via, tool: s.toolName, summary: s.summary, reason: s.reason, harness: s.harness, ...(s.risk ? { risk: s.risk } : {}),
      expiresInSec: Math.max(0, Math.round((a.expiresAt - now) / 1000)), askedAt: a.askedAt, team: a.team === true, answer,
    };
  });
}

export function approvalsView(ledger: Ledger, home: string, now = Date.now()) {
  const rows = approvalRows(ledger).slice(-600).reverse();
  const asked = new Map<string, { ts: string; p: Record<string, unknown> }>();
  const answers: Array<{ ts: string; p: Record<string, unknown> }> = [];
  for (const r of rows) {
    const p = parse(r.payload);
    if (typeof p.nonce !== "string") continue;
    if (r.event_type === "ApprovalRequested") asked.set(p.nonce, { ts: r.ts, p }); else answers.push({ ts: r.ts, p });
  }
  const decided = answers.slice(0, 40).map((a) => {
    const q = asked.get(String(a.p.nonce));
    return {
      id8: String(a.p.nonce).slice(0, 8), tool: redact(String(q?.p.toolName ?? "")), summary: redact(String(q?.p.summary ?? "")).slice(0, 300),
      decision: String(a.p.decision ?? ""), via: redact(String(a.p.via ?? "")).slice(0, 20), askedAt: q?.ts ?? null, decidedAt: a.ts,
      waitedSec: q ? Math.max(0, Math.round((Date.parse(a.ts) - Date.parse(q.ts)) / 1000)) : null,
    };
  });
  return { pending: pendingView(ledger, now), decided, resume: resumeStates(ledger, home, now), totp: totpConfigured(home) };
}

/** Facts, notes, todos, decisions and goals — each with the count of receipts behind it. */
export function memoryView(ledger: Ledger, q: { q?: string | null; kind?: string | null; limit?: number }) {
  const facts = factList(ledger, { q: q.q ?? null, kind: q.kind ?? null, limit: q.limit ?? 60 });
  const notes = new NoteStore(ledger).all(120);
  const tasks = new TaskStore(ledger).open(undefined);
  let goals: Array<Record<string, unknown>> = [];
  try {
    goals = new GoalStore(ledger).list(undefined).map((g) => ({ id: g.id, content: redact(g.content), scope: g.scope, open: g.open, done: g.done, stale: g.stale, closedAt: g.closedAt, createdAt: g.createdAt, receipts: g.sourceEventIds }));
  } catch { /* no goals table */ }
  return {
    facts,
    decisions: notes.filter((n) => n.kind === "decision").slice(0, 30).map((n) => ({ id: n.id, content: redact(n.content), createdAt: n.createdAt })),
    notes: notes.filter((n) => n.kind !== "decision").slice(0, 40).map((n) => ({ id: n.id, kind: n.kind, content: redact(n.content), createdAt: n.createdAt })),
    todos: tasks.map((t) => ({ id: t.id, content: redact(t.content), createdAt: t.createdAt, stale: t.stale, scope: t.scope, receipts: t.sourceEventIds })).reverse(),
    goals,
  };
}

/** The events behind one fact: what `opengate why` prints, as rows. */
export function factReceipts(ledger: Ledger, id: number) {
  const m = new MemoryStore(ledger).get(id);
  if (!m) return null;
  const evs = ledger.getMany(m.sourceEventIds.slice(0, 40));
  return {
    id: m.id, kind: m.kind, content: redact(m.content), confidence: m.confidence,
    receipts: evs.map((e) => ({ id: e.id, ts: e.ts, agent: e.agent, type: e.eventType, tool: e.toolName, summary: redact(summarize(e.eventType, e.toolName, e.payload)).slice(0, 200) })),
  };
}

let scanCache: { at: number; events: ReturnType<Ledger["scanAll"]> } | null = null;
/** friction/coach walk the whole chain (~300 ms per 50k events): reuse one read for a minute. */
function allEvents(ledger: Ledger, now: number) {
  if (!scanCache || now - scanCache.at > 60_000) scanCache = { at: now, events: ledger.scanAll() };
  return scanCache.events;
}
export const _resetCaches = (): void => { scanCache = null; stopChainCheck(); verifyCache = null; stopFrictionWorker(); frictionCache = null; };

/** The page's numbers for `days`, from the events given (the caller decides how many it reads). */
export function computeFriction(ledger: Ledger, events: ReturnType<Ledger["scanAll"]>, now: number, days: number) {
  const d = digest(ledger, { hours: 24, now });
  const f = friction(events, { days, now: new Date(now) });
  let suggestions: Array<{ kind: string; text: string; n: number; sessions: number; receipts: number[]; action?: string }> = [];
  try {
    const c = coach({ events, ruleStore: new RuleStore(ledger), noteStore: new NoteStore(ledger) }, { days, now: new Date(now) });
    suggestions = c.suggestions.map((s) => ({ kind: s.kind, text: redact(s.text), n: s.n, sessions: s.sessions, receipts: s.eventIds, ...(s.action ? { action: redact(s.action) } : {}) }));
  } catch { /* coach is advisory: a failure shows nothing */ }
  return {
    days, digest: redactValue(d),
    friction: { calls: f.calls, failures: f.failures, retried: f.retried, items: f.items.slice(0, 12).map((i) => ({ tool: redact(i.toolName), failures: i.failures, retried: i.retried, sessions: i.sessions, example: redact(i.example).slice(0, 160), receipts: i.eventIds })) },
    suggestions,
  };
}
export type FrictionData = ReturnType<typeof computeFriction>;

/** A ledger with more events than this is walked in a worker (the walk is ~130 ms per 1k events); smaller ones inline. */
export const FRICTION_INLINE_MAX = 20_000;
const FRICTION_TTL_MS = 120_000;
type FrictionCache = { key: string; result: FrictionData | null; error: string | null; at: number; worker: Worker | null };
let frictionCache: FrictionCache | null = null;

export function stopFrictionWorker(): void {
  const w = frictionCache?.worker;
  if (frictionCache) frictionCache.worker = null;
  if (w) void w.terminate();
}

function startFriction(dbPath: string | undefined, now: number, days: number): void {
  const c = frictionCache!;
  if (c.worker) return;
  try {
    const w = new Worker(new URL(`./friction-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url), { workerData: { dbPath, now, days }, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    w.unref();
    c.worker = w;
    const finish = (): void => { if (c.worker === w) c.worker = null; c.at = Date.now(); };
    w.once("message", (m: { ok: boolean; result?: FrictionData; error?: string }) => {
      if (m.ok && m.result) { c.result = m.result; c.error = null; } else c.error = redact(m.error ?? "friction failed").slice(0, 200);
      finish(); void w.terminate();
    });
    w.once("error", (e: Error) => { c.error = redact(String(e.message)).slice(0, 200); finish(); });
    w.once("exit", () => { if (c.worker === w) finish(); });
  } catch (e) {
    c.error = redact(String(e instanceof Error ? e.message : e)).slice(0, 200);
    c.at = Date.now();
  }
}

/**
 * The Friction page. A small ledger is computed inline (one read reused for a minute). A large one NEVER blocks the
 * server: the walk runs in a worker, the last result is served at once with its time (and refreshed in the background
 * when older than two minutes); before the first result the answer is `{ pending: true }` and the page polls.
 */
export function frictionView(ledger: Ledger, now = Date.now(), days = 14, dbPath?: string, inlineMax = FRICTION_INLINE_MAX) {
  const top = (ledger.database.prepare("SELECT MAX(id) AS m FROM events").get() as { m: number | null }).m ?? 0;
  if (top <= inlineMax) return computeFriction(ledger, allEvents(ledger, now), now, days);
  if (frictionCache && frictionCache.key !== `${dbPath ?? ""}|${days}`) { stopFrictionWorker(); frictionCache = null; }
  frictionCache ??= { key: `${dbPath ?? ""}|${days}`, result: null, error: null, at: 0, worker: null };
  const c = frictionCache;
  if (!c.worker && (!c.result || Date.now() - c.at > FRICTION_TTL_MS) && (c.result || !c.error || Date.now() - c.at > 30_000)) startFriction(dbPath, now, days);
  return c.result
    ? { ...c.result, computedAt: new Date(c.at).toISOString(), refreshing: c.worker !== null }
    : { pending: true as const, days, error: c.error };
}

export function teamView(ledger: Ledger, home: string) {
  let status: unknown = null;
  try { status = redactValue(teamStatus(ledger, home)); } catch { /* no team */ }
  // Every hub of this home: the default hub as before (`hub`), plus each named hub (`hubs`), each from the view its own last sync cached.
  const hubs = namedHubs(home).map((name) => ({ name, hub: redactValue(readView(hubHome(home, name)) ?? null) }));
  return { local: status, hub: redactValue(readView(home) ?? null), hubs };
}

let verifyCache: ChainCache | null = null;
type ChainResult = { ok: boolean; count: number; brokenAtId: number | null; unverifiable: number };
type ChainCache = { key: string; result: ChainResult | null; error: string | null; at: number; worker: Worker | null };

/** The worker module next to this one: `.ts` from source, `.js` from the compiled dist. */
function chainWorkerUrl(): URL {
  return new URL(`./chain-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url);
}

/** Start one background walk of the whole chain (a worker thread: `verify()` is synchronous and takes ~15 s on 120k events). */
function startChainCheck(dbPath: string | undefined): void {
  verifyCache ??= { key: dbPath ?? "", result: null, error: null, at: 0, worker: null };
  const c = verifyCache;
  if (c.worker) return;
  try {
    const w = new Worker(chainWorkerUrl(), { workerData: { dbPath }, resourceLimits: { maxOldGenerationSizeMb: 4096 } });
    w.unref();
    c.worker = w;
    const finish = (): void => { if (c.worker === w) c.worker = null; c.at = Date.now(); };
    w.once("message", (m: { ok: boolean; result?: ChainResult; error?: string }) => {
      if (m.ok && m.result) { c.result = m.result; c.error = null; } else c.error = redact(m.error ?? "verification failed").slice(0, 200);
      finish(); void w.terminate();
    });
    w.once("error", (e: Error) => { c.error = redact(String(e.message)).slice(0, 200); finish(); });
    w.once("exit", () => { if (c.worker === w) finish(); });
  } catch (e) {
    c.error = redact(String(e instanceof Error ? e.message : e)).slice(0, 200);
    c.at = Date.now();
  }
}

/** Stop a running background check (server close, tests). */
export function stopChainCheck(): void {
  const w = verifyCache?.worker;
  if (verifyCache) verifyCache.worker = null;
  if (w) void w.terminate();
}

/**
 * The hash chain, as the panel shows it. NEVER blocks: the walk of every row runs in a worker thread, at most once per five
 * minutes. Until the first walk finishes the state is `checking` (the page says so and polls /api/chain); afterwards the last
 * result is served with its time while a newer walk runs. `opengate ledger verify` stays the authoritative command.
 */
export function chainStatus(now = Date.now(), dbPath?: string) {
  void now;
  if (verifyCache && verifyCache.key !== (dbPath ?? "")) { stopChainCheck(); verifyCache = null; } // another ledger: its result is not ours
  if (!verifyCache || (!verifyCache.worker && Date.now() - verifyCache.at > 300_000)) startChainCheck(dbPath);
  const c = verifyCache!;
  const r = c.result;
  const state = r ? (r.brokenAtId !== null ? "broken" : r.unverifiable > 0 ? "unverifiable" : r.ok ? "ok" : "broken") : c.error ? "error" : "checking";
  return {
    state, ok: r ? r.ok : null, count: r?.count ?? 0, brokenAtId: r?.brokenAtId ?? null, unverifiable: r?.unverifiable ?? 0,
    checkedAt: r && c.at ? new Date(c.at).toISOString() : null, checking: c.worker !== null, error: r ? null : c.error,
  };
}

/** Fast part of the overview: everything that is one indexed query. Coverage and fleet come from `overviewLate`, the chain from `chainStatus`. */
export function overviewView(ledger: Ledger, home = opengateHome(), now = Date.now(), dbPath?: string) {
  const db = ledger.database;
  const d7 = new Date(now - 7 * 86_400_000).toISOString();
  const gate: Record<string, number> = { allow: 0, ask: 0, deny: 0, route: 0 };
  // Gate decisions of the week from the in-memory tail (json_valid: a truncated or sealed payload counts nowhere, as before).
  for (const r of tail<{ id: number; ts: string; d: string | null }>(ledger, GATE_TAIL(), new Date(now - 8 * DAY).toISOString())) {
    if (r.ts >= d7 && r.d !== null && Object.hasOwn(gate, r.d)) gate[r.d]! += 1;
  }
  const events = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
  return {
    now: new Date(now).toISOString(), events, halt: haltLine(activeHalt(home, now)) || null,
    chain: chainStatus(now, dbPath), gate7d: gate,
    pending: pendingView(ledger, now).length, totp: totpConfigured(home),
  };
}

/** The slower half of the overview (reads every tool result of the week; the fleet lanes of two days): the page fills it in after first paint. */
export function overviewLate(ledger: Ledger, now = Date.now()) {
  const cov = coverageCached(ledger, 7, now);
  const total = cov.reduce((s, c) => s + c.total, 0), covered = cov.reduce((s, c) => s + c.covered, 0);
  return {
    coverage: { pct: total ? covered / total : 1, total, covered, byAgent: cov },
    fleet: { running: fleetLanes(ledger, { days: 2, now, rows: fleetRows(ledger, now) }).filter((l) => l.status === "running").length },
  };
}

/**
 * The "at a glance" half of the dashboard: the newest denials/asks with their reason, the open todos and the open handoffs.
 * Cheap on purpose (bounded reads, no payload scans beyond the newest 2000 gate rows) and fetched beside the first paint,
 * not before it. Every string is redacted.
 */
export function overviewGlance(ledger: Ledger) {
  const decisions = recentNonAllow(ledger, 8, nonAllowIds(ledger)).map((d) => redactValue(d) as Record<string, unknown>);
  let todos: Array<Record<string, unknown>> = [];
  try { todos = new TaskStore(ledger).open(undefined).slice(-8).reverse().map((t) => ({ id: t.id, content: redact(t.content).slice(0, 200), createdAt: t.createdAt, stale: t.stale })); } catch { /* no tasks yet */ }
  let handoffs: Array<Record<string, unknown>> = [];
  try { handoffs = listHandoffs(ledger, { open: true }, handoffIds(ledger)).slice(0, 8).map((h) => ({ id: h.id, ts: h.ts, from: redact(h.from), to: redact(h.to), task: redact(h.task).slice(0, 200), status: h.status })); } catch { /* none */ }
  return { decisions, todos, handoffs };
}

/**
 * Read the ledger tails ahead of the first visitor, one question per event-loop turn, so the page finds them loaded instead of
 * paying for the first read. The cheap ones (the first card's) go at once; the heavy ones (coverage, fleet: ~1 s on 100k events,
 * synchronous) wait `heavyAfterMs`, so a page opened right after start is not queued behind them. A request that arrives meanwhile
 * is served between two steps. Failure is silent: a tail that did not load loads on the first request that needs it.
 */
export function warmTails(ledger: Ledger, home: string, dbPath?: string, now: () => number = Date.now, heavyAfterMs = 3000): Promise<void> {
  const light: Array<() => unknown> = [() => overviewView(ledger, home, now(), dbPath), () => overviewGlance(ledger), () => warSnapshot(ledger, { now: now() }), () => approvalsView(ledger, home, now())];
  const run = (steps: Array<() => unknown>, done: () => void): void => {
    const next = (i: number): void => {
      if (i >= steps.length) { done(); return; }
      setImmediate(() => { try { steps[i]!(); } catch { /* loads on demand */ } next(i + 1); });
    };
    next(0);
  };
  // The heavy tails load in slices of 10k ids, one slice per event-loop turn (a slice is ~100 ms on a loaded host), then the two views run on warm data.
  const heavy = (done: () => void): void => {
    const floor8 = new Date(now() - 8 * DAY).toISOString(), floor15 = new Date(now() - 15 * DAY).toISOString();
    const jobs: Array<[TailSpec, string]> = [[COV_RESULTS, floor8], [COV_DECISIONS, floor8], [FLEET_STEPS, floor15], [FLEET_GATE, floor15]];
    const step = (): void => {
      setImmediate(() => {
        try {
          while (jobs.length && warmTailStep(ledger, jobs[0]![0], jobs[0]![1])) jobs.shift();
        } catch { jobs.length = 0; /* loads on demand */ }
        if (jobs.length) step(); else run([() => overviewLate(ledger, now()), () => fleetView(ledger, now())], done);
      });
    };
    step();
  };
  return new Promise<void>((resolve) => run(light, () => { const t = setTimeout(() => heavy(resolve), heavyAfterMs); t.unref(); }));
}

export function fleetView(ledger: Ledger, now = Date.now()) {
  const lanes = fleetLanes(ledger, { days: 14, now, rows: fleetRows(ledger, now) });
  return { lanes: groupByLane(lanes), total: lanes.length, summary: { running: lanes.filter((l) => l.status === "running").length, failed: lanes.filter((l) => l.status === "failed").length, done: lanes.filter((l) => l.status === "done").length } };
}
