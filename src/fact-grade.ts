/**
 * Asking a judge whether a distilled fact is supported by its own receipts.
 *
 * "No fact without a source" is enforced at write time (src/memory.ts): a fact
 * that cites nothing is refused. What that lock cannot see is a fact that cites
 * real events and still says more than they show — the distiller is a language
 * model, and its citation is a claim like any other. Staleness (src/provenance.ts)
 * does not cover it either: it watches file writes, not meaning.
 *
 * So the question is put to a classifier, one fact at a time: here are the
 * events this fact cites, rendered exactly as the distiller saw them — do they
 * support the statement? The contract is the judge's (src/judge.ts); the
 * provider is the operator's choice.
 *
 * THREE RULES.
 *
 * It measures; it does not act. Nothing here retires, hides or re-scores a
 * fact. A flag is a reason for a human to run `opengate why <id>`, and whether
 * a flag should ever reach recall is a decision for after the numbers exist.
 *
 * No answer is not a verdict. Timeout, error, malformed — the fact is counted
 * under `failed` and left unflagged.
 *
 * Ledger content leaves only on --send. The dry run says how many facts and
 * how many redacted bytes would go, and asks nothing — of a local judge either,
 * so the two providers behave the same way at the prompt.
 */
import { render } from "./distill.ts";
import { critical, findings, redact } from "./redact.ts";
import type { Judge, JudgeResult } from "./judge.ts";
import type { LedgerEvent } from "./ledger.ts";
import type { Memory } from "./memory.ts";
import { KEY_REF } from "./key-ref.ts";

/** Below this probability of "supported" a fact is flagged. The midpoint, PROVISIONAL — not yet measured. */
export const GRADE_MIN = 0.5;

/** Receipts shown per fact, in characters. Distill renders ~260 per event; this is about thirty of them. */
export const GRADE_STATE_MAX_CHARS = 8000;

/** `onRow` fires as each verdict lands, so a run that is killed has not lost what it learned. Ids and numbers only. */
export type GradeScope = { scope?: string; limit?: number; onRow?: (row: GradeRow) => void };

export type GradeRow = { id: number; p: number | null; flagged: boolean; ms: number; why?: string };

export type GradeReport = {
  /** Facts a verdict came back for. */
  graded: number;
  flagged: { id: number; p: number }[];
  failed: number;
  failedWhy: Record<string, number>;
  /** Not sent: a critical finding in the fact or one of its receipts. */
  critical: number;
  /** Not sent: every cited event is gone from the events given. */
  noReceipt: number;
  latencyMs: { p50: number; p95: number };
  estInputTokens: number;
};

/**
 * A project's worktrees are the project. Distillation scopes a fact to the
 * directory its events ran in, so work done in `<repo>/.claude/worktrees/x` is
 * filed under that path; the separator keeps `/tmp/project` from claiming
 * `/tmp/projectile`.
 */
export const inScope = (factScope: string, scope: string | undefined): boolean =>
  !scope || factScope === scope || factScope.startsWith(scope.endsWith("/") ? scope : `${scope}/`);

type Candidate = { fact: Memory; state: string; question: string };

/** What the judge is shown for one fact, or why nothing may be shown. The batch run and the write-time look share it. */
function asked(fact: Pick<Memory, "content" | "scope">, receipts: LedgerEvent[]): { state: string; question: string } | { skip: "no-receipt" | "critical-finding" } {
  if (!receipts.length) return { skip: "no-receipt" };
  // Checked on the raw text: redaction would hide exactly what this is looking for.
  const raw = [fact.content, ...receipts.map((e) => e.payload ?? "")].join("\n");
  if (critical(findings(raw))) return { skip: "critical-finding" };
  const ordered = [...receipts].sort((a, b) => a.id - b.id);
  return {
    state: render({ scope: fact.scope, events: ordered }).slice(0, GRADE_STATE_MAX_CHARS),
    question: `These recorded events support this statement. Statement: ${redact(fact.content)}`,
  };
}

function candidates(facts: Memory[], events: LedgerEvent[], scope: GradeScope): { items: Candidate[]; critical: number; noReceipt: number; bytes: number } {
  const byId = new Map(events.map((e) => [e.id, e]));
  let standing = facts.filter((m) => m.supersededBy === null && inScope(m.scope, scope.scope));
  standing = standing.sort((a, b) => b.id - a.id);
  if (scope.limit && scope.limit > 0) standing = standing.slice(0, scope.limit);

  const items: Candidate[] = [];
  let crit = 0, noReceipt = 0, bytes = 0;
  for (const fact of standing) {
    const q = asked(fact, fact.sourceEventIds.map((id) => byId.get(id)).filter((e): e is LedgerEvent => !!e));
    if ("skip" in q) { if (q.skip === "no-receipt") noReceipt++; else crit++; continue; }
    bytes += Buffer.byteLength(q.state) + Buffer.byteLength(q.question);
    items.push({ fact, ...q });
  }
  return { items, critical: crit, noReceipt, bytes };
}

async function verdict(id: number, q: { state: string; question: string }, judge: Judge, timeoutMs: number): Promise<GradeRow> {
  let result: JudgeResult;
  try { result = await judge.ask(q.state, [{ id: "supported", type: "bool", text: q.question }], timeoutMs); }
  catch { result = { ok: false, why: "error", ms: 0 }; }
  const answer = result.ok ? result.answers.find((a) => a.id === "supported") : undefined;
  if (!result.ok || !answer || answer.type !== "bool") return { id, p: null, flagged: false, ms: result.ms, why: result.ok ? "malformed" : result.why };
  return { id, p: answer.p, flagged: answer.p < GRADE_MIN, ms: result.ms };
}

/**
 * The same question, asked the moment a fact is stored (operator decision
 * 20.09.2026, SHADOW): the wrong-citation class (#407, #509 — the distiller
 * cites an unrelated event from the same batch) is cheapest to see while the
 * batch is still in hand. It only measures. The fact is already in the store
 * when this runs; nothing here can refuse, retire or rewrite it.
 */
export async function gradeAtWrite(fact: Pick<Memory, "id" | "content" | "scope">, cited: LedgerEvent[], judge: Judge, timeoutMs: number): Promise<GradeRow> {
  const q = asked(fact, cited);
  if ("skip" in q) return { id: fact.id, p: null, flagged: false, ms: 0, why: q.skip };
  return verdict(fact.id, q, judge, timeoutMs);
}

export { FACT_GRADE_TIMEOUT_MAX_MS, FACT_GRADE_TIMEOUT_MS, sanitizeFactGrade, type FactGradeConfig } from "./fact-grade-config.ts";

const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
};

export async function gradeFacts(facts: Memory[], events: LedgerEvent[], judge: Judge, opts: GradeScope & { timeoutMs: number }): Promise<{ rows: GradeRow[]; report: GradeReport }> {
  const set = candidates(facts, events, opts);
  const rows: GradeRow[] = [];
  const latencies: number[] = [];
  const failedWhy: Record<string, number> = {};
  let failed = 0;
  for (const item of set.items) {
    const row = await verdict(item.fact.id, item, judge, opts.timeoutMs);
    if (row.why) {
      failed++;
      failedWhy[row.why] = (failedWhy[row.why] ?? 0) + 1;
    } else latencies.push(row.ms);
    rows.push(row);
    opts.onRow?.(row);
  }
  const flagged = rows.filter((r) => r.flagged).map((r) => ({ id: r.id, p: r.p! })).sort((a, b) => a.p - b.p || a.id - b.id);
  return {
    rows,
    report: {
      graded: rows.length - failed,
      flagged,
      failed,
      failedWhy,
      critical: set.critical,
      noReceipt: set.noReceipt,
      latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
      estInputTokens: Math.ceil(set.bytes / 4),
    },
  };
}

export function renderGrade(r: GradeReport, judgeName: string): string {
  const reasons = Object.entries(r.failedWhy).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const why = reasons.length ? ` (${reasons.map(([k, n]) => `${k} ${n}`).join(", ")})` : "";
  const flagged = r.flagged.length
    ? ["Flagged — the receipts may not support these; check with `opengate why <id>`:", ...r.flagged.map((f) => `  #${f.id}  p=${f.p.toFixed(2)}`)]
    : ["Nothing flagged."];
  return redact([
    `Fact grading — ${judgeName}`,
    `Graded ${r.graded}; flagged ${r.flagged.length}; failed ${r.failed}${why}; not sent: ${r.critical} critical, ${r.noReceipt} without a surviving receipt`,
    `Latency p50 ${r.latencyMs.p50} ms; p95 ${r.latencyMs.p95} ms`,
    `Estimated input tokens ~${r.estInputTokens}`,
    `Threshold ${GRADE_MIN} is provisional. A flag changes nothing in recall.`,
    ...flagged,
  ].join("\n"));
}

export async function runFactGrade(facts: Memory[], events: LedgerEvent[], judge: Judge, opts: GradeScope & { send: boolean; timeoutMs: number }): Promise<
  | { kind: "dry-run"; text: string; n: number; bytes: number }
  | { kind: "report"; text: string; rows: GradeRow[]; report: GradeReport }
> {
  if (!opts.send) {
    const set = candidates(facts, events, opts);
    const n = set.items.length;
    const text = redact(`Dry run: would send ${n} fact${n === 1 ? "" : "s"} with their receipts (${set.bytes} redacted bytes, ~${Math.ceil(set.bytes / 4)} tokens) to ${judge.name}; ${set.critical} held back for critical findings; ${set.noReceipt} without a surviving receipt. Use --send to grade.`);
    return { kind: "dry-run", text, n, bytes: set.bytes };
  }
  const result = await gradeFacts(facts, events, judge, opts);
  return { kind: "report", text: renderGrade(result.report, judge.name), ...result };
}
