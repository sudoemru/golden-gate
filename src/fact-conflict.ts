/**
 * Asking a judge whether two standing facts can both be true.
 *
 * Supersession (src/distill.ts `retireReplaced`) retires a fact only when a
 * newer one cites the SAME events. A correction learned from different events
 * retires nothing, and both stay standing — measured on 20.09.2026: this
 * project's brain held "three harnesses are verified live" beside "only two
 * are", and "seven adapters" beside "eight". Grading against receipts
 * (src/fact-grade.ts) cannot see it: each fact was true to the events it cites.
 *
 * Pairs are chosen without a model — facts that share rare words are about the
 * same thing — and then one call per newer fact asks, of each older neighbour,
 * whether the two can both be true. Same contract as the rest (src/judge.ts).
 *
 * The rules are fact-grade's: it measures and never supersedes; no answer is
 * not a verdict; nothing is asked without --send. The newer fact of a flagged
 * pair is not assumed to be the right one — that is what `opengate why` is for.
 */
import { critical, findings, redact } from "./redact.ts";
import { words } from "./recall.ts";
import { inScope } from "./fact-grade.ts";
import type { Judge, JudgeResult, Question } from "./judge.ts";
import type { Memory } from "./memory.ts";

/**
 * At or above this a pair is flagged. Not the midpoint: measured 20.09.2026, a
 * small local model answers exactly 0.5 when it has no opinion (348 of 377 real
 * pairs), so 0.5 is counted as `noOpinion` and never as a flag.
 */
export const CONFLICT_MIN = 0.8;

/** Older neighbours asked about per anchor. One call, bounded input. */
export const CONFLICT_NEIGHBOURS = 5;

/** A pair must share this many distinct terms before it is worth a question. */
const SHARED_MIN = 2;

export type ConflictScope = { scope?: string; limit?: number; onRow?: (row: { newer: number; older: number; p: number }) => void };
export type Pairing = { anchor: Memory; neighbours: Memory[] };

export type ConflictReport = {
  anchors: number;
  pairs: number;
  flagged: { newer: number; older: number; p: number }[];
  /** Pairs the judge answered with exactly 0.5 — no opinion, not a verdict. */
  noOpinion: number;
  failed: number;
  failedWhy: Record<string, number>;
  /** Anchors not sent: a critical finding in the anchor or one of its neighbours. */
  critical: number;
  latencyMs: { p50: number; p95: number };
  estInputTokens: number;
};

/**
 * For each fact, the older facts most likely to be about the same thing.
 * Shared terms are weighted by rarity, so "project" and "harness" — present in
 * half the brain — do not make two facts neighbours, and "cursor" does.
 */
export function conflictPairs(facts: Memory[], scope: ConflictScope): Pairing[] {
  const standing = facts.filter((m) => m.supersededBy === null && inScope(m.scope, scope.scope)).sort((a, b) => b.id - a.id);
  const terms = new Map(standing.map((m) => [m.id, new Set(words(m.content))]));
  const df = new Map<string, number>();
  for (const set of terms.values()) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const weight = (t: string): number => Math.log(1 + standing.length / (df.get(t) ?? 1));

  const anchors = scope.limit && scope.limit > 0 ? standing.slice(0, scope.limit) : standing;
  const out: Pairing[] = [];
  for (const anchor of anchors) {
    const mine = terms.get(anchor.id)!;
    const scored: { m: Memory; score: number }[] = [];
    for (const other of standing) {
      if (other.id >= anchor.id) continue;
      const theirs = terms.get(other.id)!;
      let shared = 0, score = 0;
      for (const t of mine) if (theirs.has(t)) { shared++; score += weight(t); }
      if (shared >= SHARED_MIN) scored.push({ m: other, score });
    }
    if (!scored.length) continue;
    scored.sort((a, b) => b.score - a.score || b.m.id - a.m.id);
    out.push({ anchor, neighbours: scored.slice(0, CONFLICT_NEIGHBOURS).map((s) => s.m) });
  }
  return out;
}

/**
 * The wording is measured, not chosen (scripts/conflict-battery.mjs, 20.09.2026,
 * 6 contradictions + 8 duplicates/neighbours from a real brain). "Cannot both be
 * true" made a small model flag DUPLICATES — 5 of 8 false alarms on llama3.1:8b.
 * Naming what a disagreement is, and what it is not: 0/8 there, and 6/6 caught
 * with 2/8 false alarms on a 14B model.
 */
export const conflictQuestion = (statement: string): string =>
  `This statement disagrees with statement A about a number, a name, or a yes/no fact. Two statements that say the same thing, or that are about different things, do NOT disagree. Statement: ${statement}`;

type Call = { pairing: Pairing; state: string; questions: Question[] };

function calls(facts: Memory[], scope: ConflictScope): { items: Call[]; critical: number; bytes: number } {
  const items: Call[] = [];
  let crit = 0, bytes = 0;
  for (const pairing of conflictPairs(facts, scope)) {
    // Checked on the raw text: redaction would hide exactly what this is looking for.
    if (critical(findings([pairing.anchor.content, ...pairing.neighbours.map((n) => n.content)].join("\n")))) { crit++; continue; }
    const state = `Statement A: ${redact(pairing.anchor.content)}`;
    const questions: Question[] = pairing.neighbours.map((n) => ({
      id: `f${n.id}`, type: "bool",
      text: conflictQuestion(redact(n.content)),
    }));
    bytes += Buffer.byteLength(state) + questions.reduce((n, q) => n + Buffer.byteLength(q.text), 0);
    items.push({ pairing, state, questions });
  }
  return { items, critical: crit, bytes };
}

const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
};

export async function findConflicts(facts: Memory[], judge: Judge, opts: ConflictScope & { timeoutMs: number }): Promise<{ report: ConflictReport }> {
  const set = calls(facts, opts);
  const flagged: ConflictReport["flagged"] = [];
  const latencies: number[] = [];
  const failedWhy: Record<string, number> = {};
  let failed = 0, pairs = 0, noOpinion = 0;
  for (const call of set.items) {
    pairs += call.questions.length;
    let result: JudgeResult;
    try { result = await judge.ask(call.state, call.questions, opts.timeoutMs); }
    catch { result = { ok: false, why: "error", ms: 0 }; }
    if (!result.ok) {
      failed++;
      failedWhy[result.why] = (failedWhy[result.why] ?? 0) + 1;
      continue;
    }
    latencies.push(result.ms);
    for (const a of result.answers) {
      if (a.type === "bool") opts.onRow?.({ newer: call.pairing.anchor.id, older: Number(a.id.slice(1)), p: a.p });
      if (a.type === "bool" && a.p === 0.5) noOpinion++;
      if (a.type === "bool" && a.p >= CONFLICT_MIN) flagged.push({ newer: call.pairing.anchor.id, older: Number(a.id.slice(1)), p: a.p });
    }
  }
  flagged.sort((a, b) => b.p - a.p || b.newer - a.newer || b.older - a.older);
  return {
    report: {
      anchors: set.items.length, pairs, flagged, noOpinion, failed, failedWhy, critical: set.critical,
      latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
      estInputTokens: Math.ceil(set.bytes / 4),
    },
  };
}

export function renderConflicts(r: ConflictReport, judgeName: string): string {
  const reasons = Object.entries(r.failedWhy).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const why = reasons.length ? ` (${reasons.map(([k, n]) => `${k} ${n}`).join(", ")})` : "";
  const flagged = r.flagged.length
    ? ["Flagged — these may not both be true; check each with `opengate why <id>`:", ...r.flagged.map((f) => `  #${f.newer} vs #${f.older}  p=${f.p.toFixed(2)}`)]
    : ["Nothing flagged."];
  return redact([
    `Fact conflicts — ${judgeName}`,
    `Asked ${r.pairs} pair${r.pairs === 1 ? "" : "s"} over ${r.anchors} calls; flagged ${r.flagged.length}; no opinion ${r.noOpinion}; failed calls ${r.failed}${why}; not sent: ${r.critical} critical`,
    `Latency p50 ${r.latencyMs.p50} ms; p95 ${r.latencyMs.p95} ms`,
    `Estimated input tokens ~${r.estInputTokens}`,
    `Threshold ${CONFLICT_MIN}. Nothing is superseded; the newer fact is not assumed right.`,
    ...flagged,
  ].join("\n"));
}

export async function runFactConflicts(facts: Memory[], judge: Judge, opts: ConflictScope & { send: boolean; timeoutMs: number }): Promise<
  | { kind: "dry-run"; text: string; pairs: number; bytes: number }
  | { kind: "report"; text: string; report: ConflictReport }
> {
  if (!opts.send) {
    const set = calls(facts, opts);
    const pairs = set.items.reduce((n, c) => n + c.questions.length, 0);
    const text = redact(`Dry run: would ask about ${pairs} pair${pairs === 1 ? "" : "s"} of facts in ${set.items.length} calls (${set.bytes} redacted bytes, ~${Math.ceil(set.bytes / 4)} tokens) to ${judge.name}; ${set.critical} held back for critical findings. Use --send to ask.`);
    return { kind: "dry-run", text, pairs, bytes: set.bytes };
  }
  const result = await findConflicts(facts, judge, opts);
  return { kind: "report", text: renderConflicts(result.report, judge.name), ...result };
}
