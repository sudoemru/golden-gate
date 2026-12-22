/**
 * The keep-or-turn-off verdict on the prompt hint (plan v3 E6, F2 acceptance):
 * visible usage >= 10 % keeps the hint on by default; below that the recommendation is "off by default".
 *
 * It RECOMMENDS. Nothing here reads or writes a policy file, a harness config or the ledger: the input is the
 * `HintUsage` that `opengate hint --usage` already measured from receipts (hint-usage.ts), and the output is text.
 *
 * WHAT IS COUNTED. One unit = one thing the hint put in front of the agent whose use could leave a trace:
 *   - facts mode: a handed fact that could show it (asked for again, echoed, or no trace). "Cannot tell" facts
 *     (no distinctive term, a turn with no tool call, a truncated prompt) are in NEITHER side of the rate;
 *   - pointer mode: a pointer turn; used = the agent recalled in that turn.
 * Used = pulled + echoed + pointer turns recalled in. The agent's prose answer is not in the ledger, so the true
 * rate is at least this (hint-usage.ts) — which is why a low rate recommends, and decides nothing by itself.
 *
 * NO VERDICT ON A HANDFUL. Under `minSample` units the answer is INSUFFICIENT_DATA: two used facts out of five
 * would be "40 %" and mean nothing (CLAUDE.md rule 0: when in doubt, do not claim).
 *
 * Also reported, not judged: how often the hint was VISIBLE at all — hints per prompt in the window.
 */
import type { HintUsage } from "./hint-usage.ts";

/** The plan's threshold: visible usage at or above this keeps the hint on by default. */
export const KEEP_MIN_PCT = 10;
/** Fewer measurable units than this and no verdict is given. */
export const MIN_SAMPLE_DEFAULT = 30;

export type HintDecision = "KEEP" | "RECOMMEND_DEFAULT_OFF" | "INSUFFICIENT_DATA";

export type HintVerdict = {
  rule: { keepMinPct: number; minSample: number };
  /** How often the hint spoke: hints handed per prompt in the window. `pct` is null without prompts. */
  visible: { prompts: number; hinted: number; pct: number | null };
  /** Units that could show use, and how many did. `pct` is null without any. */
  usage: { used: number; measurable: number; pct: number | null; cannotTell: number };
  decision: HintDecision;
  reason: string;
};

const pctOf = (n: number, d: number): number | null => (d > 0 ? Math.round((1000 * n) / d) / 10 : null);

export function hintVerdict(u: HintUsage, opts: { minSample?: number } = {}): HintVerdict {
  const minSample = Math.max(1, Math.floor(opts.minSample ?? MIN_SAMPLE_DEFAULT));
  const used = u.facts.pulled + u.facts.echoed + u.pointer.recalled;
  const measurable = u.facts.pulled + u.facts.echoed + u.facts.noTrace + u.pointer.turns;
  const hinted = u.hints.facts + u.hints.pointer;
  const usage = { used, measurable, pct: pctOf(used, measurable), cannotTell: u.facts.cannotTell };
  const visible = { prompts: u.prompts, hinted, pct: pctOf(hinted, u.prompts) };
  const rule = { keepMinPct: KEEP_MIN_PCT, minSample };

  if (measurable < minSample) {
    const reason = hinted === 0
      ? "no hint was handed in this window: nothing to judge (is the hint wired? `opengate doctor`)"
      : `${measurable} measurable handing(s), under the ${minSample} needed for a verdict: widen the window (--days) or wait`;
    return { rule, visible, usage, decision: "INSUFFICIENT_DATA", reason };
  }
  // Compared exactly, not on the rounded figure: 9.96 % is under the threshold.
  const keep = used * 100 >= KEEP_MIN_PCT * measurable;
  return {
    rule, visible, usage,
    decision: keep ? "KEEP" : "RECOMMEND_DEFAULT_OFF",
    reason: keep
      ? `visibly used ${used} of ${measurable} (at or above ${KEEP_MIN_PCT} %): keep the hint on by default`
      : `visibly used ${used} of ${measurable} (under ${KEEP_MIN_PCT} %): recommend the hint off by default`,
  };
}

const show = (p: number | null): string => (p === null ? "—" : `~${p}%`);

export function renderHintVerdict(v: HintVerdict, days: number): string {
  const out = [
    "",
    `Verdict — last ${days} days (rule: visible usage >= ${v.rule.keepMinPct}% keeps the hint on by default; at least ${v.rule.minSample} measurable handings)`,
    `  visible        the hint spoke on ${v.visible.hinted} of ${v.visible.prompts} prompt(s) (${show(v.visible.pct)})`,
    `  usage          ${v.usage.used} of ${v.usage.measurable} measurable handing(s) visibly used (${show(v.usage.pct)}); ${v.usage.cannotTell} cannot-tell fact(s) are on neither side`,
    `  ${v.decision.padEnd(14)} ${v.reason}`,
  ];
  if (v.decision === "RECOMMEND_DEFAULT_OFF") {
    out.push(
      "                 To turn it off on this machine, in your own terminal: `opengate init --no-hint` (re-wires the hooks without the hint).",
      "                 The shipped default is a release decision; this report does not make it.",
    );
  }
  out.push("  A recommendation only: nothing was changed (no policy, hook or setting).");
  return out.join("\n");
}
