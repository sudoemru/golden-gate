/**
 * Triage: what to look at next, across every queue, each line with its reason.
 *
 * Four sections (plan 2026-10-04-triage-routing.md, operator decisions 04.10):
 * work that waits on the human (`@sen`/`@operator`), the rest of the open work
 * (`opengate todo` + the project's `backlog.md`) ranked, friction and bugs
 * from the notes, and the gate's asks that reached nobody. Model-free: every
 * point of a score is a counted thing the line names. A judge may re-rank the
 * top later (T2); this order is what stands when it cannot.
 *
 * THE SCORE of a work item. Related note +2 each (cap 3): a friction or bug
 * note from the last 14 days on the same subject. Cited +2 each (cap 3):
 * another item, a recent note or a recent prompt names it (`todo #N`,
 * `backlog #N`; a bare `#N` only inside the same backlog). In use +2: one of
 * the operator's prompts from the last 3 days names two or more of its
 * distinctive terms together — terms rare among the items and notes AND among
 * the last 14 days' prompts. Machine prompts and tool inputs do not count:
 * measured 04.10, three days of tool inputs contain nearly every word, and
 * "in use" lit up on 9 of 10 items through words like "none" and "origin".
 * This project +1. Ties go to the older item: it has waited longer.
 * Related friction outranks heat on purpose — triage is for what is being
 * missed, and what is in use is already in view.
 */
import type { Judge, JudgeResult, Question } from "./judge.ts";
import type { LedgerEvent } from "./ledger.ts";
import type { Kind, Note } from "./notes.ts";
import { redact } from "./redact.ts";
import { words } from "./recall.ts";
import { MACHINE_PROMPT } from "./prompt-hint.ts";
import type { OpenTask } from "./tasks.ts";

/** Note-to-note and item-to-note similarity floor. Measured 04.10 on 82 real notes: 0.15 → 3 groups, all one subject each; 0.25–0.4 → 1. */
export const RELATED_MIN = 0.15;
export const RECENT_DAYS = 14;
export const HOT_DAYS = 3;
export const ASK_DAYS = 7;
const DAY = 86_400_000;
const CAP = 3;
const OWNER = /(^|[\s`(])@(sen|operator|you|human)\b/i;
const TRIAGE_KINDS: Kind[] = ["bug", "friction", "improvement", "idea"];
const KIND_WEIGHT: Partial<Record<Kind, number>> = { bug: 3, friction: 2, improvement: 1, idea: 1 };

export type BacklogItem = { id: string | null; text: string; date: string | null; line: number };
export type WorkItem = { source: "todo" | "backlog"; id: string; text: string; ageDays: number | null; score: number; why: string[] };
export type NoteGroup = { kind: Kind; ids: number[]; text: string; lastDays: number; score: number; why: string[] };
export type AskGroup = { rule: string; asks: number; denied: number; last: string };
export type Triage = {
  waiting: WorkItem[]; next: WorkItem[]; notes: NoteGroup[]; asks: AskGroup[]; pendingCodes: number;
  counts: { todos: number; backlog: number; notes: number; asks: number };
  /** Statuses an agent asked for on a note group — shown for the operator to confirm, never applied (note-groups.ts). */
  proposals?: Array<{ key: string; kind: string; count: number; text: string; line: string }>;
};
export type TriageInput = {
  todos: OpenTask[]; backlog: BacklogItem[]; notes: Note[];
  /** Ledger events of the last RECENT_DAYS: prompts, tool calls, gate decisions, approval-code receipts. */
  events: LedgerEvent[];
  now: number;
  /** The project root; its todos and its backlog get the project point. */
  cwd?: string | null;
};

/** Open GFM task items (`- [ ]`), with an optional leading `#N` and trailing `` `YYYY-MM-DD` ``. */
export function parseBacklog(md: string): BacklogItem[] {
  const out: BacklogItem[] = [];
  md.split("\n").forEach((raw, i) => {
    const m = /^\s*[-*]\s+\[ \]\s+(.*\S)\s*$/.exec(raw);
    if (!m) return;
    let text = m[1]!;
    const id = /^#(\d+)\s+/.exec(text);
    if (id) text = text.slice(id[0].length);
    const date = /\s*`(\d{4}-\d{2}-\d{2})`\s*$/.exec(text);
    if (date) text = text.slice(0, date.index);
    out.push({ id: id ? id[1]! : null, text: text.trim(), date: date ? date[1]! : null, line: i + 1 });
  });
  return out;
}

const stem = (t: string): string => (/\p{N}/u.test(t) ? t : t.slice(0, 6));
const termSet = (s: string): Set<string> => new Set(words(s).map(stem));

/** Rarity-weighted overlap within one corpus — fact-duplicates' measure, for free text. */
function similarity(corpus: Set<string>[]): (a: Set<string>, b: Set<string>) => number {
  const df = new Map<string, number>();
  for (const set of corpus) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const w = (t: string): number => Math.log(1 + corpus.length / (df.get(t) ?? 1));
  return (a, b) => {
    let shared = 0, union = 0;
    for (const t of a) { const x = w(t); union += x; if (b.has(t)) shared += x; }
    for (const t of b) if (!a.has(t)) union += w(t);
    return union ? shared / union : 0;
  };
}

function parse(e: LedgerEvent): Record<string, unknown> {
  try { const v = JSON.parse(e.payload ?? "null") as unknown; return v && typeof v === "object" ? v as Record<string, unknown> : {}; } catch { return {}; }
}

const daysSince = (iso: string | null, now: number): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / DAY)) : null;
};

export function triage(input: TriageInput, opts: { limit?: number } = {}): Triage {
  const limit = opts.limit ?? 5;
  const { now } = input;
  const recent = (ts: string, days: number): boolean => now - Date.parse(ts) <= days * DAY;

  // The operator's own prompts: 14 days for citations and term rarity, 3 days for heat.
  const prompts: Array<{ ts: string; text: string; terms: Set<string> }> = [];
  for (const e of input.events) {
    if (e.eventType !== "UserPromptSubmit" || !recent(e.ts, RECENT_DAYS)) continue;
    const p = parse(e).prompt;
    if (typeof p === "string" && !MACHINE_PROMPT.test(p)) prompts.push({ ts: e.ts, text: p, terms: termSet(p) });
  }
  const promptDf = new Map<string, number>();
  for (const p of prompts) for (const t of p.terms) promptDf.set(t, (promptDf.get(t) ?? 0) + 1);
  const promptMaxDf = Math.max(2, Math.floor(prompts.length * 0.02));
  const hotPrompts = prompts.filter((p) => recent(p.ts, HOT_DAYS));

  type Draft = { source: "todo" | "backlog"; num: string | null; id: string; text: string; date: string | null; here: boolean; stale: boolean };
  const drafts: Draft[] = [
    ...input.todos.map((t): Draft => ({
      source: "todo", num: String(t.id), id: `todo #${t.id}`, text: t.content, date: t.createdAt, stale: t.stale,
      here: !!input.cwd && !!t.scope && (t.scope === input.cwd || t.scope.startsWith(`${input.cwd}/`)),
    })),
    ...input.backlog.map((b): Draft => ({ source: "backlog", num: b.id, id: b.id ? `backlog #${b.id}` : `backlog line ${b.line}`, text: b.text, date: b.date, here: true, stale: false })),
  ];
  const notes = input.notes.filter((n) => TRIAGE_KINDS.includes(n.kind));
  const corpusSets = [...drafts.map((d) => termSet(d.text)), ...notes.map((n) => termSet(n.content))];
  const sim = similarity(corpusSets);
  const df = new Map<string, number>();
  for (const set of corpusSets) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const noteSets = corpusSets.slice(drafts.length);
  const recentNotes = notes.map((n, i) => ({ n, set: noteSets[i]! })).filter((x) => recent(x.n.createdAt, RECENT_DAYS));

  const items: Array<WorkItem & { owner: boolean; age: number }> = drafts.map((d, i) => {
    const set = corpusSets[i]!;
    const why: string[] = [];
    let score = 0;
    const related = recentNotes.filter((x) => sim(set, x.set) >= RELATED_MIN).length;
    if (related) { score += 2 * Math.min(related, CAP); why.push(`${related} related note(s)`); }
    let cited = 0;
    if (d.num) {
      const named = new RegExp(`\\b${d.source}\\s*#${d.num}\\b`, "i");
      const bare = new RegExp(`(^|[^\\w#])#${d.num}\\b`);
      cited += prompts.filter((p) => named.test(p.text)).length;
      cited += recentNotes.filter((x) => named.test(x.n.content)).length;
      cited += drafts.filter((o) => o !== d && (named.test(o.text) || (o.source === "backlog" && d.source === "backlog" && bare.test(o.text)))).length;
    }
    if (cited) { score += 2 * Math.min(cited, CAP); why.push(`cited ${cited}×`); }
    const distinctive = [...set].filter((t) => t.length >= 4 && (df.get(t) ?? 0) <= 2 && (promptDf.get(t) ?? 0) <= promptMaxDf);
    const hits = hotPrompts.map((p) => distinctive.filter((t) => p.terms.has(t))).sort((a, b) => b.length - a.length)[0] ?? [];
    if (hits.length >= 2) { score += 2; why.push(`in use in the last ${HOT_DAYS} days (${hits.slice(0, 3).join(", ")})`); }
    if (d.here && input.cwd) { score += 1; why.push("this project"); }
    if (d.stale) why.push("stale: a file it came from has changed");
    const age = daysSince(d.date, now);
    if (age !== null) why.push(`${age} d old`);
    return { source: d.source, id: d.id, text: d.text, ageDays: age, score, why, owner: OWNER.test(d.text), age: age ?? -1 };
  });
  const strip = ({ owner: _o, age: _a, ...w }: WorkItem & { owner: boolean; age: number }): WorkItem => w;
  const waiting = items.filter((w) => w.owner).sort((a, b) => b.age - a.age).slice(0, limit).map(strip);
  const next = items.filter((w) => !w.owner).sort((a, b) => b.score - a.score || b.age - a.age).slice(0, limit).map(strip);

  // Notes: one subject, one line — grouped by the same measure, kept if the newest is recent.
  const parent = notes.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let i = 0; i < notes.length; i++) for (let j = i + 1; j < notes.length; j++) if (sim(noteSets[i]!, noteSets[j]!) >= RELATED_MIN) parent[find(i)] = find(j);
  const groups = new Map<number, Note[]>();
  notes.forEach((n, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), n]));
  const noteGroups: NoteGroup[] = [...groups.values()]
    .map((g) => g.sort((a, b) => b.createdAt.localeCompare(a.createdAt)))
    .filter((g) => recent(g[0]!.createdAt, RECENT_DAYS))
    .map((g) => {
      const kind = TRIAGE_KINDS.find((k) => g.some((n) => n.kind === k))!;
      const lastDays = daysSince(g[0]!.createdAt, now) ?? 0;
      const score = (KIND_WEIGHT[kind] ?? 1) * g.length + (lastDays <= HOT_DAYS ? 1 : 0);
      return { kind, ids: g.map((n) => n.id), text: g[0]!.content, lastDays, score, why: [`${kind} ×${g.length}`, `last ${lastDays} d ago`] };
    })
    .sort((a, b) => b.score - a.score || a.lastDays - b.lastDays)
    .slice(0, limit);

  // Asks: what the gate wanted a human for, by rule; how many found nobody.
  const asks = new Map<string, AskGroup>();
  let askTotal = 0;
  for (const e of input.events) {
    if (e.eventType !== "GateDecision" || !recent(e.ts, ASK_DAYS)) continue;
    const p = parse(e);
    if (p.policy_action !== "ask") continue;
    askTotal++;
    const rule = typeof p.rule === "string" && p.rule ? p.rule : String(p.reason ?? "?").split(" — ")[0]!;
    const g = asks.get(rule) ?? { rule, asks: 0, denied: 0, last: e.ts };
    g.asks++;
    if (p.decision === "deny") g.denied++;
    if (e.ts > g.last) g.last = e.ts;
    asks.set(rule, g);
  }

  // One-time approval codes still open (session-approval.ts's receipts, replayed).
  const pending = new Map<number, { session: string; expires: number }>();
  for (const e of input.events) {
    const p = parse(e);
    if (e.eventType === "ApprovalPending" && typeof p.expires_at === "string") pending.set(e.id, { session: e.sessionId, expires: Date.parse(p.expires_at) });
    else if (["ApprovalApproved", "ApprovalConsumed", "ApprovalExpired"].includes(e.eventType)) pending.delete(Number(p.pending));
    else if (e.eventType === "ApprovalsVoided") for (const [id, x] of pending) if (x.session === e.sessionId) pending.delete(id);
  }

  return {
    waiting, next, notes: noteGroups,
    asks: [...asks.values()].sort((a, b) => b.asks - a.asks || b.last.localeCompare(a.last)).slice(0, limit),
    pendingCodes: [...pending.values()].filter((x) => x.expires > now).length,
    counts: { todos: input.todos.length, backlog: input.backlog.length, notes: notes.length, asks: askTotal },
  };
}

const clip = (s: string, n = 80): string => { const t = redact(s).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function renderTriage(t: Triage): string {
  const out: string[] = [];
  const c = t.counts;
  if (!t.waiting.length && !t.next.length && !t.notes.length && !t.asks.length && !t.pendingCodes && !t.proposals?.length) return "Nothing to triage: no open work, no recent friction, no unanswered asks.";
  out.push(`Triage — open work ${c.todos + c.backlog} (todo ${c.todos} · backlog ${c.backlog}) · notes ${c.notes} · asks ${c.asks} in ${ASK_DAYS} days`);
  const work = (w: WorkItem, scored: boolean) => `  ${w.id.padEnd(14)} ${clip(w.text)}\n  ${"".padEnd(14)} ${[...(scored ? [`score ${w.score}`] : []), ...w.why].join(" · ")}`;
  if (t.waiting.length) out.push("", "Waiting on you", ...t.waiting.map((w) => work(w, false)));
  if (t.next.length) out.push("", "Next up", ...t.next.map((w) => work(w, true)));
  if (t.notes.length) {
    out.push("", `Friction and bugs (last ${RECENT_DAYS} days)`);
    for (const g of t.notes) out.push(`  ${`${g.kind} ×${g.ids.length}`.padEnd(14)} ${clip(g.text)}\n  ${"".padEnd(14)} ${g.ids.map((i) => `#${i}`).join(" ")} · last ${g.lastDays} d ago`);
  }
  if (t.proposals?.length) {
    out.push("", "Proposed by an agent (not applied — the notes stay above)");
    for (const p of t.proposals) out.push(`  ${`${p.kind} ×${p.count}`.padEnd(14)} ${clip(p.text)}\n  ${"".padEnd(14)} ${clip(p.line, 200)}`);
  }
  if (t.asks.length) {
    out.push("", `Asks nobody answered (${ASK_DAYS} days)`);
    for (const a of t.asks) out.push(`  ${`${a.asks}×`.padEnd(5)} ${clip(a.rule, 70)} — ${a.denied} denied with nobody to ask`);
    out.push("  → settle a recurring one with a rule; rehearse it first: opengate gate replay --policy <file>");
  }
  if (t.pendingCodes) out.push("", `One-time approval codes still open: ${t.pendingCodes}`);
  return out.join("\n");
}

// ── T2: a judge re-ranks the top (plan 2026-10-04-triage-routing.md) ─────────

export const TRIAGE_JUDGE_TOP = 12;
/** Per call: a local 14B answers two yes/no questions in ~1.5 s (judge facts, measured 20.09); this leaves room. */
export const TRIAGE_JUDGE_CALL_MS = 20_000;
export const TRIAGE_JUDGE_TOTAL_MS = 120_000;
/** Yes/no only: the one question type every provider answers — the Jev adapter takes nothing else. */
export const TRIAGE_QUESTIONS: Question[] = [
  { id: "urgent", type: "bool", text: "Is this work item urgent: something broken, blocking someone, or costing time every day it waits?" },
  { id: "unblocks", type: "bool", text: "Would finishing this work item unblock other work or a release?" },
];

export type JudgedTriage = { triage: Triage; asked: number; answered: number; failed: Record<string, number>; ms: number; before: string[]; after: string[] };

/**
 * Asks the judge about the first `top` items of "Next up" and adds
 * 2·p(urgent) + 2·p(unblocks) to each score, the answer written on the line
 * beside the counted reasons. A failed call, a malformed answer or a spent
 * time budget leaves the item's score as it was and says so. The judge sees
 * the item's text and its listed reasons, redacted — no path, no session.
 */
export async function judgeTriage(t: Triage, judge: Judge, opts: { top?: number; callMs?: number; totalMs?: number; now?: () => number } = {}): Promise<JudgedTriage> {
  const now = opts.now ?? Date.now;
  const start = now();
  const items = t.next.map((w) => ({ ...w, why: [...w.why] }));
  const before = items.map((w) => w.id);
  const failed: Record<string, number> = {};
  let asked = 0, answered = 0;
  for (let i = 0; i < items.length && i < (opts.top ?? TRIAGE_JUDGE_TOP); i++) {
    const w = items[i]!;
    if (now() - start >= (opts.totalMs ?? TRIAGE_JUDGE_TOTAL_MS)) { w.why.push("judge: not asked (time budget)"); continue; }
    asked++;
    const state = redact(`Work item: ${w.text}\nListed because: ${w.why.join("; ")}`).slice(0, 800);
    let r: JudgeResult;
    try { r = await judge.ask(state, TRIAGE_QUESTIONS, opts.callMs ?? TRIAGE_JUDGE_CALL_MS); } catch { r = { ok: false, why: "error", ms: 0 }; }
    const p = (id: string): number | undefined => {
      if (!r.ok) return undefined;
      const a = r.answers.find((x) => x.id === id);
      return a?.type === "bool" ? a.p : undefined;
    };
    const pu = p("urgent"), pb = p("unblocks");
    if (pu === undefined || pb === undefined) {
      const why = r.ok ? "malformed" : r.why;
      failed[why] = (failed[why] ?? 0) + 1;
      w.why.push(`judge: no answer (${why})`);
      continue;
    }
    answered++;
    const points = Math.round((2 * pu + 2 * pb) * 10) / 10;
    w.score = Math.round((w.score + points) * 10) / 10;
    w.why.push(`judge urgent ${pu.toFixed(2)} · unblocks ${pb.toFixed(2)} (+${points})`);
  }
  // Stable: an item the judge did not move keeps its model-free place among equals.
  const order = items.map((w, i) => ({ w, i })).sort((a, b) => b.w.score - a.w.score || a.i - b.i).map((x) => x.w);
  return { triage: { ...t, next: order }, asked, answered, failed, ms: now() - start, before, after: order.map((w) => w.id) };
}
