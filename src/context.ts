/** A compact, receipted project briefing that agents explicitly pull. */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import type { MemoryStore } from "./memory.ts";
import type { TaskStore } from "./tasks.ts";
import type { GoalStore } from "./goals.ts";
import type { ReportStore } from "./reports.ts";
import { estTokens } from "./recall.ts";
import { isStale, provenanceOf, writeTimeline } from "./provenance.ts";
import { redact } from "./redact.ts";
import { search } from "./search.ts";
import { silencedNoteIds } from "./note-groups.ts";

export const CONTEXT_TOKEN_BUDGET = 1500;
const CONTEXT_TOKEN_CAP = 8000;

export type ContextReport = {
  tokens: number;
  facts: number;
  staleOut: number;
  overBudget: number;
  open: number;
  reports: number;
  goal: number;
  since: { facts: number; opened: number; closed: number; notes: number };
  /** Per-class candidates that did not make it in — the truthful half of the receipt. */
  dropped: { goal: number; since: number; facts: number; tasks: number; reports: number };
  /** Facts and since-notes dropped as near-duplicates of a higher-ranked item (never counted as over budget). */
  duplicates?: number;
  /** Open handoffs addressed to the asking agent, when it was asked as one (handoff.ts). */
  handoffs?: number;
};

export type ContextDeps = {
  store: MemoryStore;
  tasks: TaskStore;
  goals?: GoalStore;
  reports: ReportStore;
  events?: LedgerEvent[];
  ledger?: Ledger;
  db?: DatabaseSync;
};

export type ContextOptions = {
  scope: string;
  budget?: number;
  query?: string;
  golden?: Set<number>;
  since?: string;
  /** Clock for age decay (ms since epoch); tests pin it, callers leave it out. */
  now?: number;
};

/** A fact's weight halves its age penalty at this age; decay never takes more than DECAY_MAX of its confidence. */
const DECAY_HALF_LIFE_DAYS = 90;
const DECAY_MAX = 0.3;
/** Each extra receipt adds a little, capped: two sources are firmer than one, ten are not firmer than five. */
const RECEIPT_BONUS = 0.02;
const RECEIPT_CAP = 5;
const DUP_JACCARD = 0.8;

/**
 * Rank weight of a receipted fact: confidence, lowered by age (a slow, bounded decay — an old fact that is still
 * not stale is still true, just less likely to be the one the agent needs), raised slightly by independent receipts.
 * Pure and deterministic given `now`.
 */
export function factWeight(confidence: number, createdAt: string, receipts: number, now: number): number {
  const born = Date.parse(createdAt);
  const ageDays = Number.isFinite(born) ? Math.max(0, (now - born) / 86_400_000) : 0;
  const decay = DECAY_MAX * (1 - Math.pow(0.5, ageDays / DECAY_HALF_LIFE_DAYS));
  return confidence * (1 - decay) + RECEIPT_BONUS * (Math.min(RECEIPT_CAP, Math.max(1, receipts)) - 1) / (RECEIPT_CAP - 1);
}

const dupWords = (text: string): Set<string> =>
  new Set(text.toLowerCase().replace(/\[[a-z]#\d+\]/g, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean));

/** Near-duplicate test on word sets: identical wording, case, punctuation and word order all collapse to one. */
export function nearDuplicate(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  // Two facts that differ in a number (a port, a version, a count) are two facts however alike the words are.
  for (const w of a) if (/\d/.test(w) && !b.has(w)) return false;
  for (const w of b) if (/\d/.test(w) && !a.has(w)) return false;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both) >= DUP_JACCARD;
}

type SinceKind = "facts" | "opened" | "closed" | "notes";
type Item = { kind: "goal" | "since" | "fact" | "task" | "report"; line: string; sinceKind?: SinceKind; text?: string };
type Selected = { goals: Item[]; since: Item[]; facts: Item[]; tasks: Item[]; reports: Item[] };
type Totals = { goal: number; since: number; facts: number; tasks: number; reports: number };

// The budget belongs to the run receipt, so retain it beside reports produced
// here without adding it to --json.
const runBudgets = new WeakMap<ContextReport, number>();

const oneLine = (value: string): string => redact(value).replace(/[\r\n]+/g, " ");

function normalBudget(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return CONTEXT_TOKEN_BUDGET;
  return Math.min(CONTEXT_TOKEN_CAP, Math.max(0, Math.trunc(value)));
}

function render(
  scope: string,
  selected: Selected,
  staleOut: number,
  totals: Totals,
  sinceLabel?: string,
  duplicates = 0,
): { text: string; report: ContextReport } {
  const facts = selected.facts.length;
  const goal = selected.goals.length;
  const open = selected.tasks.length;
  const reports = selected.reports.length;
  const since = {
    facts: selected.since.filter((item) => item.sinceKind === "facts").length,
    opened: selected.since.filter((item) => item.sinceKind === "opened").length,
    closed: selected.since.filter((item) => item.sinceKind === "closed").length,
    notes: selected.since.filter((item) => item.sinceKind === "notes").length,
  };
  const dropped = {
    goal: totals.goal - goal,
    since: totals.since - selected.since.length,
    facts: totals.facts - facts,
    tasks: totals.tasks - open,
    reports: totals.reports - reports,
  };
  const overBudget = dropped.goal + dropped.since + dropped.facts + dropped.tasks + dropped.reports;
  let tokens = 0;
  let text = "";

  // The report contains the token estimate for the text containing the report.
  // Iterate to the tiny fixed point rather than reporting the pre-report size.
  for (let i = 0; i < 8; i++) {
    const lines = [oneLine(`# opengate context — ${scope}`)];
    if (goal) lines.push("## goal", ...selected.goals.map((item) => oneLine(item.line)));
    if (sinceLabel !== undefined) lines.push(oneLine(`## since ${sinceLabel}`), ...selected.since.map((item) => oneLine(item.line)));
    if (facts) lines.push(oneLine(`## facts (${facts})`), ...selected.facts.map((item) => oneLine(item.line)));
    if (open) lines.push(oneLine(`## open work (${open})`), ...selected.tasks.map((item) => oneLine(item.line)));
    if (reports) lines.push(oneLine(`## reports (${reports})`), ...selected.reports.map((item) => oneLine(item.line)));
    lines.push(oneLine(`~${tokens} tokens · ${facts} facts (${staleOut} stale out, ${overBudget} over budget${duplicates ? `, ${duplicates} duplicate` : ""}) · ${open} open · ${reports} reports`));
    text = lines.join("\n");
    const next = estTokens(text);
    if (next === tokens) break;
    tokens = next;
  }
  const report: ContextReport = { tokens, goal, facts, staleOut, overBudget, open, reports, since, dropped, ...(duplicates ? { duplicates } : {}) };
  return { text, report };
}

function sinceInstant(events: LedgerEvent[], mark: string, db?: DatabaseSync): number {
  const iso = /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(mark) ? Date.parse(mark) : NaN;
  if (Number.isFinite(iso)) return iso;
  const session = db
    ? Date.parse((db.prepare("SELECT MAX(ts) AS ts FROM events WHERE session_id = ?").get(mark) as { ts: string | null }).ts ?? "")
    : events.filter((event) => event.sessionId === mark)
        .reduce((latest, event) => Math.max(latest, Date.parse(event.ts)), Number.NEGATIVE_INFINITY);
  if (Number.isFinite(session)) return session;
  throw new Error(`since mark '${oneLine(mark)}' is neither an ISO date nor a known session id`);
}

function sinceItems(deps: ContextDeps, scope: string, mark: string, facts: ReturnType<MemoryStore["current"]>): Item[] {
  const after = sinceInstant(deps.events ?? [], mark, deps.db);
  const items: Array<Item & { at: number }> = facts
    .filter((memory) => Date.parse(memory.createdAt) > after)
    .map((memory) => ({ kind: "since", sinceKind: "facts", at: Date.parse(memory.createdAt), line: `- [m#${memory.id}] ${memory.content}` }));
  if (!deps.db) return items.sort((a, b) => a.at - b.at || a.line.localeCompare(b.line));

  const tasks = deps.db.prepare(
    "SELECT id, content, created_at, closed_at FROM tasks WHERE scope = ? AND (created_at > ? OR closed_at > ?)",
  ).all(scope, new Date(after).toISOString(), new Date(after).toISOString()) as Array<{
    id: number; content: string; created_at: string; closed_at: string | null;
  }>;
  for (const task of tasks) {
    if (Date.parse(task.created_at) > after) {
      items.push({ kind: "since", sinceKind: "opened", at: Date.parse(task.created_at), line: `- [t#${task.id}] opened — ${task.content}` });
    }
    if (task.closed_at && Date.parse(task.closed_at) > after) {
      items.push({ kind: "since", sinceKind: "closed", at: Date.parse(task.closed_at), line: `- [t#${task.id}] closed — ${task.content}` });
    }
  }
  const notes = deps.db.prepare(
    `SELECT DISTINCT n.id, n.kind, n.content, n.created_at
       FROM notes n
       JOIN note_sources ns ON ns.note_id = n.id
       JOIN events e ON e.id = ns.event_id
      WHERE e.cwd = ? AND n.created_at > ?`,
  ).all(scope, new Date(after).toISOString()) as Array<{ id: number; kind: string; content: string; created_at: string }>;
  const silent = silencedNoteIds(deps.ledger ?? deps.db);
  for (const note of notes) {
    if (silent.has(note.id)) continue;
    items.push({ kind: "since", sinceKind: "notes", at: Date.parse(note.created_at), line: `- [n#${note.id}] ${note.kind} — ${note.content}`, text: note.content });
  }
  return items.sort((a, b) => a.at - b.at || a.line.localeCompare(b.line));
}

export function compileContext(deps: ContextDeps, opts: ContextOptions): { text: string; report: ContextReport } {
  const budget = normalBudget(opts.budget);
  const current = deps.store.current(opts.scope);
  const provenanceEvents = deps.ledger ? [
    ...deps.ledger.writeEvents(),
    ...deps.ledger.getMany(current.flatMap((memory) => memory.sourceEventIds)),
  ] : (deps.events ?? []);
  const byId = new Map(provenanceEvents.map((event) => [event.id, event]));
  const writes = writeTimeline(provenanceEvents);
  let staleOut = 0;

  const now = opts.now ?? Date.now();
  const weight = new Map(current.map((m) => [m.id, factWeight(m.confidence, m.createdAt, new Set(m.sourceEventIds).size, now)]));
  const byRank = (a: { id: number }, b: { id: number }): number =>
    Number(opts.golden?.has(b.id) ?? false) - Number(opts.golden?.has(a.id) ?? false) ||
    weight.get(b.id)! - weight.get(a.id)! || a.id - b.id;
  const live = current
    .filter((memory) => {
      const stale = isStale(provenanceOf(memory.sourceEventIds, byId), writes);
      if (stale) staleOut++;
      return !stale;
    })
    .sort(byRank);

  if (opts.query?.trim() && deps.db) {
    try {
      const order = new Map(
        // Any term, ranked: a context query names a topic, and the first user's
        // "sync-public guard" matched no fact with BOTH words and so changed nothing.
        search(deps.db, opts.query, { kind: "memory", scope: opts.scope, limit: 100, any: true })
          .map((hit, index) => [hit.id, index]),
      );
      live.sort((a, b) => {
        const ai = order.get(a.id);
        const bi = order.get(b.id);
        if (ai !== undefined || bi !== undefined) {
          if (ai === undefined) return 1;
          if (bi === undefined) return -1;
          return ai - bi;
        }
        return byRank(a, b);
      });
    } catch {
      // Search is derived data. A stale or unavailable index must not erase the
      // ordinary deterministic context ordering.
    }
  }

  // Duplicates collapse onto the best-ranked copy (golden and query hits are already first), so the budget is not
  // spent twice on one claim written in two sessions. A golden fact is never the one dropped.
  let duplicates = 0;
  const seen: Array<Set<string>> = [];
  const facts = live.filter((memory) => {
    const words = dupWords(memory.content);
    if (seen.some((other) => nearDuplicate(words, other))) { duplicates++; return false; }
    seen.push(words);
    return true;
  });

  const activeGoal = deps.goals?.list(deps.ledger ? undefined : deps.events, opts.scope).find((goal) => goal.closedAt === null) ?? null;
  const goalItems: Item[] = activeGoal ? [{
    kind: "goal" as const,
    line: `- [g#${activeGoal.id}] ${activeGoal.content}${activeGoal.stale ? " (stale)" : ""}`,
  }] : [];
  // A note that restates a standing receipted fact (or an earlier note) adds nothing: the fact line is the one with receipts.
  const noteSeen = facts.map((memory) => dupWords(memory.content));
  const sinceArr: Item[] = (opts.since === undefined ? [] : sinceItems(deps, opts.scope, opts.since, facts)).filter((item) => {
    if (item.text === undefined) return true;
    const words = dupWords(item.text);
    if (noteSeen.some((other) => nearDuplicate(words, other))) { duplicates++; return false; }
    noteSeen.push(words);
    return true;
  });
  const factsArr: Item[] = facts.map((memory): Item => ({ kind: "fact", line: `- [m#${memory.id}] ${memory.content}` }));
  const tasksArr: Item[] = deps.tasks.open(deps.ledger ? undefined : deps.events, opts.scope).map((task): Item => ({
    kind: "task",
    line: `- [t#${task.id}] ${task.content}${task.goalId !== null ? ` → g#${task.goalId}` : ""}${task.stale ? " (stale)" : ""}`,
  }));
  const reportsArr: Item[] = deps.reports.list(deps.ledger ? undefined : deps.events, { scope: opts.scope }).map((report): Item => ({
    kind: "report",
    line: `- [r#${report.id}] ${report.title ?? report.path} — ${report.path}${report.stale ? " (stale)" : ""}`,
  }));
  const totals: Totals = {
    goal: goalItems.length, since: sinceArr.length, facts: factsArr.length, tasks: tasksArr.length, reports: reportsArr.length,
  };

  const selected: Selected = { goals: [], since: [], facts: [], tasks: [], reports: [] };

  // Add one item to one bucket, keeping it only if the WHOLE rendered text still fits the
  // budget. This is the sole safety net: the fair-share logic below only decides the ORDER
  // items are proposed in, never whether the budget can be exceeded — same guarantee the
  // old flat greedy loop gave, just applied in a fairer order.
  const attempt = (bucket: Item[], item: Item): boolean => {
    bucket.push(item);
    const fits = render(opts.scope, selected, staleOut, totals, opts.since, duplicates).report.tokens <= budget;
    if (!fits) bucket.pop();
    return fits;
  };

  // The active goal is small and always tried first, ahead of every class's floor.
  for (const item of goalItems) attempt(selected.goals, item);

  // Fair share: every class that has candidates gets a guaranteed floor of what remains of
  // the budget after the header/goal/footer overhead, split evenly across those classes. A
  // per-item cap — the class's own floor — stops one long entry from spending the whole
  // floor by itself; an item too big for the floor just waits for the leftover pass below
  // instead of starving the OTHER classes out of their own floors.
  const classes: Array<{ bucket: Item[]; items: Item[] }> = [
    { bucket: selected.since, items: sinceArr },
    { bucket: selected.facts, items: factsArr },
    { bucket: selected.tasks, items: tasksArr },
    { bucket: selected.reports, items: reportsArr },
  ].filter((cls) => cls.items.length > 0);

  const added = new Set<Item>();
  if (classes.length > 0) {
    const overhead = render(opts.scope, selected, staleOut, totals, opts.since, duplicates).report.tokens;
    const floorShare = Math.max(0, Math.floor((budget - overhead) / classes.length));
    for (const cls of classes) {
      let used = 0;
      for (const item of cls.items) {
        const cost = estTokens(oneLine(item.line));
        if (cost > floorShare || used + cost > floorShare) continue;
        if (attempt(cls.bucket, item)) { used += cost; added.add(item); }
      }
    }
  }

  // Leftover budget fills in the existing priority order (since → facts → tasks → reports;
  // the goal is already decided). Anything a class's floor could not fit gets a second
  // chance here, still deterministic and still gated by the same render() check above.
  for (const cls of classes) {
    for (const item of cls.items) {
      if (added.has(item)) continue;
      attempt(cls.bucket, item);
    }
  }

  const out = render(opts.scope, selected, staleOut, totals, opts.since, duplicates);
  runBudgets.set(out.report, budget);
  return out;
}

/** Recording context use is telemetry, never a reason to fail the command. */
export function recordContextRun(ledger: Ledger, sessionId: string, report: ContextReport, scope: string): void {
  try {
    ledger.append({
      agent: "opengate",
      sessionId,
      eventType: "context",
      cwd: scope,
      payload: {
        scope,
        budget: runBudgets.get(report) ?? CONTEXT_TOKEN_BUDGET,
        tokens: report.tokens,
        goal: report.goal,
        facts: report.facts,
        staleOut: report.staleOut,
        overBudget: report.overBudget,
        open: report.open,
        reports: report.reports,
        since: report.since,
        dropped: report.dropped,
        ...(report.duplicates ? { duplicates: report.duplicates } : {}),
      },
    });
  } catch {
    // Recorder contract: fail open. Context is a pull surface, never a gate.
  }
}
