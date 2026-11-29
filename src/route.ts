/**
 * Lane routing (plan 2026-10-04-triage-routing.md, R1): which lane a piece of
 * work should go to, as a suggestion with its reasons. Never applied on its
 * own — `todo --run --auto-lane` or `policy.routing.apply` applies it, and
 * never over a `manual` step a human chose.
 *
 * Three model-free parts. CLASS: cues in either language name the kind of
 * work (a runner step's kind counts as one cue); a tie or no cue is
 * `unknown`, and unknown work gets no suggestion. PRIORS: class → lanes in
 * order — a small default here, the operator's own table in the home policy
 * (`routing.priors`). EVIDENCE: the delegations the ledger already holds as
 * tool calls — `codex exec`, `omp -p`, the operator's `lane tara|izle`, Agent
 * subagents — counted per lane over 7 days. Measured 04.10: the runner itself
 * had never run a step, while 30 days held 144 `lane`, 106 `codex exec`, 14
 * `omp -p` and 267 Agent calls. Quota failures can exit 0 ("out of credits",
 * 04.09), so the output text counts too; a lane that hit its quota in the
 * last day is skipped.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import type { Policy } from "./policy.ts";
import type { StepKind } from "./workflow.ts";
import { MACHINE_PROMPT } from "./prompt-hint.ts";

export type WorkClass = "sweep" | "trace" | "change" | "judgment" | "web" | "docs";
export type RouteLane = "codex" | "omp" | "claude" | "manual";
export const ROUTE_LANES: readonly RouteLane[] = ["codex", "omp", "claude", "manual"];
export const EVIDENCE_DAYS = 7;
const QUOTA_COOLDOWN_MS = 24 * 3_600_000;

/**
 * Phrases, lowercase, matched at a word start. A phrase or a word of six
 * letters or more may take a suffix ("tüm dosyaları", "taraması"); a shorter
 * word must stand whole, or "tara" would also hit "taraf".
 */
const CUES: Record<WorkClass, string[]> = {
  sweep: ["envanter", "inventory", "tara", "tarama", "taraması", "tüm dosyalar", "bütün dosyalar", "hangi dosyalar", "hangi projeler", "hangi projede", "which files", "all files", "every file", "list all", "find all", "find every", "sweep", "scan", "survey", "kaç tane"],
  trace: ["call graph", "çağrı grafiği", "who calls", "kim çağırıyor", "kim çağırır", "nereden çağrılıyor", "callers", "call chain", "trace", "iz sür", "kim ulaşıyor", "data flow", "veri akışı", "where is it called"],
  change: ["implement", "fix", "refactor", "düzelt", "uygula", "rename", "yeniden adlandır", "değiştir", "kodla"],
  judgment: ["architecture", "mimari", "design", "tasarla", "decide", "karar ver", "trade-off", "should we", "hangisi daha iyi", "değerlendir"],
  web: ["search the web", "web'de", "internette", "araştır", "latest docs", "son sürüm", "release notes"],
  docs: ["write up", "document", "belgele", "readme", "rapor yaz", "özet yaz", "summarize", "özetle"],
};
// Left out after the 04.10 replay: "izle" (in the operator's prompts it was watching a stream, not tracing
// code) and "listele" ("list the decisions"). The `lane izle` command is still read as codex evidence.
const KIND_CLASS: Record<StepKind, WorkClass> = { research: "sweep", diagnose: "trace", change: "change", prepare: "judgment" };

export const DEFAULT_PRIORS: Record<WorkClass, RouteLane[]> = {
  sweep: ["omp", "codex", "claude"],
  trace: ["codex", "claude"],
  change: ["codex", "claude"],
  judgment: ["claude", "manual"],
  web: ["codex", "claude"],
  docs: ["claude", "codex"],
};

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const cueRe = (c: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])${escape(c)}${c.includes(" ") || c.length >= 6 ? "" : "(?![\\p{L}])"}`, "u");
const CUE_RE = Object.fromEntries(Object.entries(CUES).map(([k, list]) => [k, list.map((c) => ({ c, re: cueRe(c) }))])) as Record<WorkClass, Array<{ c: string; re: RegExp }>>;

/**
 * Cues of one class found in `t`, one per stretch of text: where two cues
 * match overlapping text ("tarama" and "taraması" in "taraması") the longest
 * stands. Measured 04.10: without this a single word passed a two-cue floor.
 */
function cuesIn(t: string, k: WorkClass): string[] {
  const spans = CUE_RE[k].flatMap((x) => { const m = x.re.exec(t); return m ? [{ c: x.c, a: m.index, b: m.index + x.c.length }] : []; })
    .sort((p, q) => (q.b - q.a) - (p.b - p.a));
  const kept: typeof spans = [];
  for (const s of spans) if (!kept.some((o) => s.a < o.b && o.a < s.b)) kept.push(s);
  // Report in the cue list's own order, as before.
  return CUE_RE[k].map((x) => x.c).filter((c) => kept.some((s) => s.c === c));
}

/**
 * Written by a machine, not the operator: a harness notification, a session
 * continuation summary, or a dump of tool events (a brain compiler's input
 * runs `claude -p` with them). 04.10 replay: most cue hits in 30 days of
 * "prompts" were these.
 */
export function isMachinePrompt(p: string): boolean {
  return MACHINE_PROMPT.test(p)
    || /^\s*This session is being continued from a previous conversation/.test(p)
    || /^\s*Project: \S.*\[\d+\] (?:PostToolUse|PreToolUse|UserPromptSubmit|SessionStart|Stop)\b/.test(p)
    || (p.match(/"tool_input"/g)?.length ?? 0) >= 2;
}

export function classify(text: string, kind?: StepKind | null): { class: WorkClass | "unknown"; cues: string[] } {
  const t = text.toLowerCase();
  const hits = new Map<WorkClass, string[]>();
  for (const k of Object.keys(CUES) as WorkClass[]) {
    const found = cuesIn(t, k);
    if (kind && KIND_CLASS[kind] === k) found.push(`step kind ${kind}`);
    if (found.length) hits.set(k, found);
  }
  const ranked = [...hits.entries()].sort((a, b) => b[1].length - a[1].length);
  if (!ranked.length || (ranked[1] && ranked[1][1].length === ranked[0]![1].length)) return { class: "unknown", cues: [] };
  return { class: ranked[0]![0], cues: ranked[0]![1] };
}

/** `hint`: the prompt-time line (R2) — off unless the home policy says so. */
export type RoutingConfig = { priors: Record<WorkClass, RouteLane[]>; apply: boolean; hint: boolean };

/** The home policy's `routing` block, each list validated; anything malformed keeps the default. */
export function routingConfig(policy: Policy): RoutingConfig {
  const raw = (policy as { routing?: { priors?: Record<string, unknown>; apply?: unknown; hint?: unknown } }).routing;
  const priors = { ...DEFAULT_PRIORS };
  for (const k of Object.keys(DEFAULT_PRIORS) as WorkClass[]) {
    const v = raw?.priors?.[k];
    if (!Array.isArray(v)) continue;
    const lanes = v.filter((x): x is RouteLane => (ROUTE_LANES as readonly unknown[]).includes(x));
    if (lanes.length) priors[k] = lanes;
  }
  return { priors, apply: raw?.apply === true, hint: raw?.hint === true };
}

/** `quotaAt`: the latest quota refusal; `okAt`: the latest run that finished cleanly — a later one clears the refusal. */
export type LaneEvidence = { lane: RouteLane; runs: number; failed: number; background: number; quotaAt: string | null; okAt: string | null };

/**
 * The provider's own refusal. Read only where an error lands — stderr and the
 * last QUOTA_TAIL characters of stdout — because measured 04.10, delegations
 * that REVIEW code print "rate limit"/"usage limit" in the middle of their
 * findings. "rate limit" is left out: too common in code to mean the lane.
 */
const QUOTA = /out of credits|usage limit|quota exceeded|insufficient_quota/i;
const QUOTA_TAIL = 600;
// Command position: the line start or after ; & | ( — never any whitespace, which would count `git commit -m "… codex exec …"`.
const AT_CMD = String.raw`(?:^|[;&|(])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const LANE_OF: Array<[RegExp, RouteLane]> = [
  [new RegExp(`${AT_CMD}codex\\s+(?:--?[\\w-]+(?:[ =][^\\s-]\\S*)?\\s+)*exec\\b`), "codex"],
  [new RegExp(`${AT_CMD}omp\\s+-p\\b`), "omp"],
  [new RegExp(`${AT_CMD}lane\\s+tara\\b`), "omp"],
  [new RegExp(`${AT_CMD}lane\\s+izle\\b`), "codex"],
];

/** One delegation, reduced to what the evidence needs — the unit the cache keeps. */
export type DelegationRun = { id: number; ts: string; lane: RouteLane; outcome: "ok" | "failed" | "background"; quota: boolean };

/** A tool call that handed work to a lane, or null. */
export function delegationOf(e: LedgerEvent): DelegationRun | null {
  if (e.eventType !== "PostToolUse" && e.eventType !== "PostToolUseFailure") return null;
  let p: { tool_input?: { command?: unknown }; tool_response?: unknown };
  try { p = JSON.parse(e.payload ?? "{}") as typeof p; } catch { return null; }
  let lane: RouteLane | undefined;
  if (e.toolName === "Agent" || e.toolName === "Task") lane = "claude";
  else if (e.toolName === "Bash" && typeof p.tool_input?.command === "string") {
    // The first command line only: a heredoc or a commit message that mentions `codex exec` is not a delegation.
    const head = p.tool_input.command.split("\n")[0]!;
    lane = LANE_OF.find(([re]) => re.test(head))?.[1];
  }
  if (!lane) return null;
  const r = p.tool_response;
  const stdout = typeof r === "string" ? r : r && typeof r === "object" ? String((r as { stdout?: unknown }).stdout ?? "") : "";
  const stderr = r && typeof r === "object" ? String((r as { stderr?: unknown }).stderr ?? "") : "";
  const quota = QUOTA.test(`${stdout.slice(-QUOTA_TAIL)}\n${stderr}`);
  const background = !!(r && typeof r === "object" && (r as { backgroundTaskId?: unknown }).backgroundTaskId) && !quota;
  const failed = e.eventType === "PostToolUseFailure" || quota || (r as { interrupted?: unknown } | null)?.interrupted === true;
  return { id: e.id, ts: e.ts, lane, outcome: background ? "background" : failed ? "failed" : "ok", quota };
}

/** Per-lane counts over the last EVIDENCE_DAYS. */
export function aggregateEvidence(runs: DelegationRun[], now: number): Map<RouteLane, LaneEvidence> {
  const out = new Map<RouteLane, LaneEvidence>(ROUTE_LANES.map((l) => [l, { lane: l, runs: 0, failed: 0, background: 0, quotaAt: null, okAt: null }]));
  for (const d of runs) {
    if (now - Date.parse(d.ts) > EVIDENCE_DAYS * 86_400_000) continue;
    const ev = out.get(d.lane)!;
    ev.runs++;
    if (d.quota && (!ev.quotaAt || d.ts > ev.quotaAt)) ev.quotaAt = d.ts;
    if (d.outcome === "background") ev.background++;
    else if (d.outcome === "failed") ev.failed++;
    else if (!ev.okAt || d.ts > ev.okAt) ev.okAt = d.ts;
  }
  return out;
}

/** Delegations per lane over the last EVIDENCE_DAYS, read from tool calls (Bash and Agent). */
export function laneEvidence(events: LedgerEvent[], now: number): Map<RouteLane, LaneEvidence> {
  return aggregateEvidence(events.map(delegationOf).filter((d): d is DelegationRun => d !== null), now);
}

const DELEGATION_SQL = `event_type IN ('PostToolUse', 'PostToolUseFailure')
  AND (tool_name IN ('Agent', 'Task') OR (tool_name = 'Bash' AND (payload LIKE '%codex%' OR payload LIKE '%omp %' OR payload LIKE '%lane %' OR payload LIKE 'enc:%')))`;

/** The tool calls `laneEvidence` reads, from the ledger. A sealed payload is fetched too: it is opened (or skipped) by the reader, never guessed. */
export function evidenceFromLedger(ledger: Ledger, now: number): Map<RouteLane, LaneEvidence> {
  const since = new Date(now - EVIDENCE_DAYS * 86_400_000).toISOString();
  const ids = (ledger.database.prepare(`SELECT id FROM events WHERE ts >= ? AND ${DELEGATION_SQL}`).all(since) as Array<{ id: number }>).map((r) => r.id);
  return laneEvidence(ledger.getMany(ids), now);
}

/**
 * The same evidence, kept incrementally in `path` for the prompt hook: a full
 * week's scan costs ~270 ms on this machine's ledger (04.10), an incremental
 * pass reads only the events after `lastId`. Each write is a whole new file
 * computed from the one read, so two hooks racing lose nothing that the next
 * pass will not find again. A broken or foreign file is rebuilt, never trusted.
 */
export function cachedEvidence(ledger: Ledger, path: string, now: number): Map<RouteLane, LaneEvidence> {
  let cache: { v: 1; lastId: number; runs: DelegationRun[] } = { v: 1, lastId: 0, runs: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as typeof cache;
    if (raw?.v === 1 && Number.isInteger(raw.lastId) && Array.isArray(raw.runs)) cache = raw;
  } catch { /* first pass, or a broken file: rebuild */ }
  const maxId = (ledger.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
  if (maxId > cache.lastId) {
    const since = new Date(now - EVIDENCE_DAYS * 86_400_000).toISOString();
    const ids = (ledger.database.prepare(`SELECT id FROM events WHERE id > ? AND id <= ? AND ts >= ? AND ${DELEGATION_SQL}`)
      .all(cache.lastId, maxId, since) as Array<{ id: number }>).map((r) => r.id);
    const known = new Set(cache.runs.map((r) => r.id));
    const fresh = ledger.getMany(ids).map(delegationOf).filter((d): d is DelegationRun => d !== null && !known.has(d.id));
    const keep = cache.runs.filter((r) => now - Date.parse(r.ts) <= EVIDENCE_DAYS * 86_400_000);
    cache = { v: 1, lastId: maxId, runs: [...keep, ...fresh] };
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(cache), { mode: 0o600 });
      renameSync(tmp, path);
    } catch { /* an unwritable cache costs speed, not the answer */ }
  }
  return aggregateEvidence(cache.runs, now);
}

export type Suggestion = { lane: RouteLane; class: WorkClass; cues: string[]; why: string[]; alternatives: RouteLane[] };

const hoursAgo = (iso: string, now: number): number => Math.max(0, Math.round((now - Date.parse(iso)) / 3_600_000));

export function suggestLane(
  text: string,
  ctx: { kind?: StepKind | null; evidence: Map<RouteLane, LaneEvidence>; priors: Record<WorkClass, RouteLane[]>; now: number; allowed?: RouteLane[] },
): Suggestion | null {
  const c = classify(text, ctx.kind);
  if (c.class === "unknown") return null;
  const order = ctx.priors[c.class].filter((l) => !ctx.allowed || ctx.allowed.includes(l));
  const why = [`${c.class} (${c.cues.join(", ")})`, `prior ${ctx.priors[c.class].join(" → ")}`];
  const usable: RouteLane[] = [];
  for (const l of order) {
    const ev = ctx.evidence.get(l);
    // Skipped while the refusal is the lane's latest word: a clean run after it says the quota is back.
    if (ev?.quotaAt && ctx.now - Date.parse(ev.quotaAt) < QUOTA_COOLDOWN_MS && !(ev.okAt && ev.okAt > ev.quotaAt)) {
      why.push(`${l} skipped: quota hit ${hoursAgo(ev.quotaAt, ctx.now)} h ago, no clean run since`);
      continue;
    }
    usable.push(l);
  }
  const lane = usable[0];
  if (!lane) return null;
  const ev = ctx.evidence.get(lane);
  if (ev && lane !== "manual") why.push(`${lane}: ${ev.runs} run${ev.runs === 1 ? "" : "s"} in ${EVIDENCE_DAYS} d, ${ev.failed} failed${ev.background ? `, ${ev.background} in the background` : ""}`);
  return { lane, class: c.class, cues: c.cues, why, alternatives: usable.slice(1) };
}

/** Classes worth a word at prompt time: work the main loop should hand off. Judgment and change stay where they are. */
export const HINT_CLASSES: readonly WorkClass[] = ["sweep", "trace"];

export type RouteReplay = {
  prompts: number;
  /** Prompts that would get a line, at each cue floor. */
  byFloor: Record<number, number>;
  byClass: Partial<Record<WorkClass, number>>;
  sample: Array<{ prompt: string; class: WorkClass; cues: string[] }>;
};

/** What the prompt-time route hint would have said on past prompts (machine prompts excluded). Prints to nobody. */
export function replayRoutes(prompts: string[], opts: { floor: number; sample?: number }): RouteReplay {
  const out: RouteReplay = { prompts: prompts.length, byFloor: { 1: 0, 2: 0, 3: 0 }, byClass: {}, sample: [] };
  const hits: RouteReplay["sample"] = [];
  for (const p of prompts) {
    const c = classify(p);
    if (c.class === "unknown" || !HINT_CLASSES.includes(c.class)) continue;
    for (const f of [1, 2, 3]) if (c.cues.length >= f) out.byFloor[f]!++;
    if (c.cues.length < opts.floor) continue;
    out.byClass[c.class] = (out.byClass[c.class] ?? 0) + 1;
    hits.push({ prompt: p.replace(/\s+/g, " ").slice(0, 110), class: c.class, cues: c.cues });
  }
  // An even spread over the window, not the first few.
  const n = opts.sample ?? 8;
  const step = Math.max(1, Math.floor(hits.length / n));
  out.sample = hits.filter((_, i) => i % step === 0).slice(0, n);
  return out;
}

/**
 * Cue floor for the prompt-time line. The 04.10 replay (30 days, 1288 of the
 * operator's own claude-code prompts): floor 2 → 0 prompts, floor 1 → 27 (2%),
 * roughly half of them real hand-offs. Hence the line is OFF by default
 * (`routing.hint`), and its uptake is counted (`route --usage`) before anyone
 * turns it on for good.
 */
export const ROUTE_HINT_FLOOR = 1;

export type RouteHint = { line: string; lane: RouteLane; class: WorkClass; cues: string[] };

/** The one line for a prompt, or null: only a sweep or a trace, only the operator's own words, only with a usable lane. */
export function routeHint(
  prompt: string,
  ctx: { evidence: Map<RouteLane, LaneEvidence>; priors: Record<WorkClass, RouteLane[]>; now: number; floor?: number },
): RouteHint | null {
  if (isMachinePrompt(prompt)) return null;
  const c = classify(prompt);
  if (c.class === "unknown" || !HINT_CLASSES.includes(c.class) || c.cues.length < (ctx.floor ?? ROUTE_HINT_FLOOR)) return null;
  const s = suggestLane(prompt, { evidence: ctx.evidence, priors: ctx.priors, now: ctx.now });
  if (!s || s.lane === "manual") return null;
  const ev = ctx.evidence.get(s.lane);
  const week = ev ? ` (${ev.runs} run${ev.runs === 1 ? "" : "s"} this week, ${ev.failed} failed)` : "";
  return {
    line: `Golden Gate: this looks like a ${c.class} (${c.cues.slice(0, 3).join(", ")}) — the ${s.lane} lane takes these${week}. Hand it off instead of reading it all here.`,
    lane: s.lane, class: c.class, cues: c.cues,
  };
}

export type RouteUsage = { hints: number; taken: number; otherLane: number; byClass: Partial<Record<WorkClass, { hints: number; taken: number }>> };

/**
 * Was a RouteHint taken? Taken = before the session's next prompt the agent
 * handed work to the named lane (the same tool calls the evidence counts);
 * otherLane = it delegated, but elsewhere. Anything else is not taken. Events in id order.
 */
export function routeUsage(events: LedgerEvent[]): RouteUsage {
  const u: RouteUsage = { hints: 0, taken: 0, otherLane: 0, byClass: {} };
  const open = new Map<string, { lane: string; cls: WorkClass; taken: boolean; other: boolean }>();
  const close = (session: string): void => {
    const h = open.get(session);
    if (!h) return;
    open.delete(session);
    u.hints++;
    const b = (u.byClass[h.cls] ??= { hints: 0, taken: 0 });
    b.hints++;
    if (h.taken) { u.taken++; b.taken++; } else if (h.other) u.otherLane++;
  };
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.eventType === "UserPromptSubmit") { close(e.sessionId); continue; }
    if (e.eventType === "RouteHint") {
      close(e.sessionId);
      try {
        const p = JSON.parse(e.payload ?? "{}") as { lane?: unknown; class?: unknown };
        if (typeof p.lane === "string" && typeof p.class === "string") open.set(e.sessionId, { lane: p.lane, cls: p.class as WorkClass, taken: false, other: false });
      } catch { /* unreadable: not counted */ }
      continue;
    }
    const h = open.get(e.sessionId);
    if (!h) continue;
    const d = delegationOf(e);
    if (!d) continue;
    if (d.lane === h.lane) h.taken = true; else h.other = true;
  }
  for (const s of [...open.keys()]) close(s);
  return u;
}
