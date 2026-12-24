/**
 * Per-agent budgets (ADR-038). Opt-in: with no `agentBudgets` key in the HOME policy nothing here is loaded.
 *
 * The gate calls `judgeAgentBudget` once per call, after the ordinary decision. Over a limit the answer is an ASK, never a
 * deny: the operator can wave one call through, and the rule only ever tightens (an allow becomes an ask). A limit counts what
 * the ledger already holds for that agent: tool results (calls) and the `AgentUsage` receipts the recorder writes when a
 * hook payload carried a cost or token figure. A harness that reports no cost never trips a cost limit, and `budget show`
 * says so instead of printing 0.
 *
 * Honest limits: calls are counted when they COMPLETE, so a parallel batch can overshoot by its own size; cost lands after
 * the call, so the call that crosses a cost limit still runs. The ask is the stop, not a hard cap (CLAUDE.md rule 3).
 */
import type { AgentUsage } from "./ledger.ts";
import { agentSpecMatches } from "./agent-id.ts";
import type { AgentBudget } from "./policy.ts";

export type BudgetMetric = "perDayCalls" | "perSessionCalls" | "perDayUsd" | "perDayTokens";
export type BudgetHit = { entry: string; metric: BudgetMetric; used: number; limit: number };
export type BudgetVerdict = { reason: string; hits: BudgetHit[] } | { reason: string; hits: []; unreadable: true } | null;

/** Which budgets apply to this agent (`id` is the full identity, `name` the ledger's agent name). */
export function budgetsFor(budgets: readonly AgentBudget[], id: string): AgentBudget[] {
  return budgets.filter((b) => b.agent === "*" || agentSpecMatches(b.agent, id));
}

const METRICS: ReadonlyArray<{ key: BudgetMetric; used: (u: AgentUsage) => number | null; fmt: (n: number) => string }> = [
  { key: "perDayCalls", used: (u) => u.callsToday, fmt: String },
  { key: "perSessionCalls", used: (u) => u.callsThisSession, fmt: String },
  { key: "perDayUsd", used: (u) => (u.usdKnown ? u.usdToday : null), fmt: (n) => `$${n.toFixed(2)}` },
  { key: "perDayTokens", used: (u) => (u.tokensKnown ? u.tokensToday : null), fmt: String },
];

/** Every limit of every matching entry that `usage` has reached (`used >= limit`: the next call is the one over). */
export function budgetHits(entries: readonly AgentBudget[], usage: AgentUsage): BudgetHit[] {
  const hits: BudgetHit[] = [];
  for (const e of entries) {
    for (const m of METRICS) {
      const limit = e[m.key];
      if (limit === undefined) continue;
      const used = m.used(usage);
      if (used !== null && used >= limit) hits.push({ entry: e.agent, metric: m.key, used, limit });
    }
  }
  return hits;
}

const label = (h: BudgetHit): string => {
  const m = METRICS.find((x) => x.key === h.metric)!;
  return `${h.metric} ${m.fmt(h.used)} >= ${m.fmt(h.limit)}`;
};

export type BudgetLedger = { agentUsage?(agent: string, sessionId: string, now?: Date): AgentUsage };

/** null = within every limit (or no budget names this agent). A ledger that cannot be read asks (fail-closed, ADR-013). */
export function judgeAgentBudget(q: { budgets: readonly AgentBudget[]; id: string; name: string; sessionId: string; ledger: BudgetLedger | undefined; now?: Date }): BudgetVerdict {
  const mine = budgetsFor(q.budgets, q.id);
  if (!mine.length) return null;
  let usage: AgentUsage;
  try {
    if (!q.ledger?.agentUsage) throw new Error("no ledger");
    usage = q.ledger.agentUsage(q.name, q.sessionId, q.now);
  } catch {
    return { reason: `agent budget: usage of ${q.name} could not be read, so the budget cannot be checked — needs a human decision`, hits: [], unreadable: true };
  }
  const hits = budgetHits(mine, usage);
  if (!hits.length) return null;
  const note = mine.find((e) => e.note && hits.some((h) => h.entry === e.agent))?.note;
  return { reason: `agent budget: ${q.name} reached ${hits.map(label).join(" and ")}${note ? ` — ${note}` : ""}`, hits };
}

/** `opengate budget show`: the budgets, the agent they apply to, and how close each is. Plain text. */
export function renderBudgetShow(budgets: readonly AgentBudget[], agents: ReadonlyArray<{ name: string; id: string; usage: AgentUsage }>): string {
  if (!budgets.length) return "No agent budget is set (policy key `agentBudgets`, home policy only). Nothing is limited per agent.";
  const lines: string[] = ["Agent budgets (a limit reached asks; it never denies):"];
  for (const b of budgets) {
    const parts = METRICS.filter((m) => b[m.key] !== undefined).map((m) => `${m.key} ${m.fmt(b[m.key]!)}`);
    lines.push(`  ${b.agent.padEnd(24)} ${parts.join(" · ")}${b.note ? `  — ${b.note}` : ""}`);
  }
  if (!agents.length) { lines.push("", "No agent has acted today."); return lines.join("\n"); }
  lines.push("", "Today (UTC), per agent:");
  for (const a of agents) {
    const mine = budgetsFor(budgets, a.id);
    const u = a.usage;
    const usd = u.usdKnown ? `$${u.usdToday.toFixed(2)}` : "no cost reported";
    const tok = u.tokensKnown ? String(u.tokensToday) : "no tokens reported";
    lines.push(`  ${a.name.padEnd(24)} calls ${u.callsToday} · cost ${usd} · tokens ${tok}${mine.length ? "" : "  (no budget)"}`);
    for (const e of mine) {
      for (const m of METRICS) {
        const limit = e[m.key];
        if (limit === undefined) continue;
        const used = m.used(u);
        const state = m.key === "perSessionCalls" ? "counted inside each session" : used === null ? "not reported" : used >= limit ? "REACHED (next call asks)" : `${m.fmt(used)}/${m.fmt(limit)}`;
        lines.push(`      ${m.key.padEnd(16)} ${state}`);
      }
    }
  }
  return lines.join("\n");
}
