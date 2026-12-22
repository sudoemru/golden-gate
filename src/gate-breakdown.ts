/**
 * `opengate latency --breakdown` (plan v3 PR-5): where the gate's own time goes, from the phases each decision
 * wrote on its receipt (phase-clock.ts). Per harness and per start (cold process / warm daemon): every phase's
 * p50, p95 and its share of the mean decision. The share is of the MEAN because means add up and medians do not.
 *
 * `tail` (writing the receipt, closing the ledger) happens after the receipt's timing is fixed; each decision
 * reports the previous one's, so it is a sample of recent calls, shown under the phases and not counted in `ms`.
 *
 * Read-only. Decisions an approver was asked about are left out by the caller: they measure the human.
 */
import { GATE_PHASES, TAIL_PHASES, type PhaseMap } from "./phase-clock.ts";
import { TAIL } from "./tail-stats.ts";

/** The plan's four questions (process start / state / decision / write), as groups over the fine phases. */
export const PHASE_GROUP: Readonly<Record<string, string>> = {
  boot: "start", daemon: "start", load: "start", stdin: "start",
  ledger_open: "state", policy: "state", setup: "state", notify_load: "state",
  parse: "decide", counters: "decide", taint: "decide", decide: "decide", views: "decide", inspect: "decide", injection: "decide",
  judge: "judge", approval: "approval", checkpoint: "checkpoint", receipt: "write", write: "write", close: "write",
};

export type PhaseRow = { phase: string; group: string; p50: number; p95: number; mean: number; share: number };
export type Breakdown = {
  agent: string;
  start: "cold" | "warm";
  n: number;
  ms: { p50: number; p95: number; mean: number };
  phases: PhaseRow[];
  groups: Array<{ group: string; mean: number; share: number }>;
  /** Previous-call samples of what follows the receipt; `n` is how many decisions carried one. */
  tail: { n: number; phases: PhaseRow[] };
  /** Largest |sum(phases) − ms| over the decisions, in ms: the receipt's two numbers must agree. */
  maxDrift: number;
  sufficient: boolean;
};

export type BreakdownSample = { agent: string; warm?: boolean; ms: number; phases: PhaseMap; tail?: PhaseMap | null };

const pct = (sorted: number[], p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
const round1 = (x: number): number => Math.round(x * 10) / 10;

function rowsOf(maps: PhaseMap[], order: readonly string[], denom: number): PhaseRow[] {
  const names = new Set<string>();
  for (const m of maps) for (const k of Object.keys(m)) names.add(k);
  const known = order.filter((p) => names.has(p));
  const unknown = [...names].filter((p) => !order.includes(p)).sort();
  return [...known, ...unknown].map((phase) => {
    // A phase a decision did not pass costs it 0 ms: the percentiles are over every decision, not only the ones that paid.
    const xs = maps.map((m) => m[phase] ?? 0).sort((a, b) => a - b);
    const mean = xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
    return { phase, group: PHASE_GROUP[phase] ?? "other", p50: round1(pct(xs, 0.5)), p95: round1(pct(xs, 0.95)), mean: round1(mean), share: denom > 0 ? Math.round((mean / denom) * 1000) / 1000 : 0 };
  });
}

export function gateBreakdown(samples: BreakdownSample[]): Breakdown[] {
  const by = new Map<string, { agent: string; start: "cold" | "warm"; rows: BreakdownSample[] }>();
  for (const s of samples) {
    const start = s.warm ? "warm" : "cold";
    const k = `${s.agent}\u0000${start}`;
    const g = by.get(k) ?? { agent: s.agent, start, rows: [] };
    g.rows.push(s);
    by.set(k, g);
  }
  return [...by.values()].map(({ agent, start, rows }) => {
    const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
    const mean = ms.reduce((s, x) => s + x, 0) / ms.length;
    const sumMeans = rows.reduce((s, r) => s + Object.values(r.phases).reduce((a, b) => a + b, 0), 0) / rows.length;
    const phases = rowsOf(rows.map((r) => r.phases), GATE_PHASES, sumMeans);
    const groups = new Map<string, number>();
    for (const p of phases) groups.set(p.group, (groups.get(p.group) ?? 0) + p.mean);
    const tails = rows.map((r) => r.tail).filter((t): t is PhaseMap => Boolean(t));
    return {
      agent, start, n: rows.length,
      ms: { p50: pct(ms, 0.5), p95: pct(ms, 0.95), mean: round1(mean) },
      phases,
      groups: [...groups.entries()].map(([group, m]) => ({ group, mean: round1(m), share: sumMeans > 0 ? Math.round((m / sumMeans) * 1000) / 1000 : 0 })).sort((a, b) => b.mean - a.mean),
      tail: { n: tails.length, phases: rowsOf(tails, TAIL_PHASES, 0) },
      maxDrift: round1(Math.max(0, ...rows.map((r) => Math.abs(Object.values(r.phases).reduce((a, b) => a + b, 0) - r.ms)))),
      sufficient: rows.length >= TAIL.minSamples,
    };
  }).sort((a, b) => b.n - a.n || a.agent.localeCompare(b.agent) || a.start.localeCompare(b.start));
}

const fmt = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(1)} ms`);

export function renderBreakdown(r: { days: number; version?: string; breakdown: Breakdown[]; without: number }): string {
  const out = [`Gate time by phase — last ${r.days} days${r.version ? ` · opengate ${r.version}` : ""}`, "(each decision's own receipt; decisions no human waited on; share = of the mean decision)"];
  if (!r.breakdown.length) out.push("", "  (no decision in the window carries phases yet — they are written by builds with the phase clock)");
  for (const b of r.breakdown) {
    out.push("", `${b.agent} · ${b.start} · ${b.n} decision(s) · p50 ${fmt(b.ms.p50)} · p95 ${fmt(b.ms.p95)}${b.sufficient ? "" : `  INSUFFICIENT (n=${b.n} < ${TAIL.minSamples}: not a basis for a claim)`}`);
    out.push(`  ${"phase".padEnd(12)} ${"group".padEnd(10)} ${"p50".padStart(9)} ${"p95".padStart(9)} ${"mean".padStart(9)} ${"share".padStart(6)}`);
    for (const p of b.phases) out.push(`  ${p.phase.padEnd(12)} ${p.group.padEnd(10)} ${fmt(p.p50).padStart(9)} ${fmt(p.p95).padStart(9)} ${fmt(p.mean).padStart(9)} ${`${(p.share * 100).toFixed(0)}%`.padStart(6)}`);
    out.push(`  by group: ${b.groups.map((g) => `${g.group} ${(g.share * 100).toFixed(0)}%`).join(" · ")}`);
    if (b.tail.n) out.push(`  after the receipt (previous call's, ${b.tail.n} sample(s), not in the total): ${b.tail.phases.map((p) => `${p.phase} p50 ${fmt(p.p50)} · p95 ${fmt(p.p95)}`).join("; ")}`);
    if (b.maxDrift > 2) out.push(`  !! phases and ms disagree by up to ${fmt(b.maxDrift)} on a receipt`);
  }
  if (r.without) out.push("", `${r.without} decision(s) in the window carry no phases (older builds, or a harness still running one) and are not in the table.`);
  out.push("", "Read-only.");
  return out.join("\n");
}
