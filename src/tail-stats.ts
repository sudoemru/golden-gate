/**
 * NB-005: did the gate's p95 move, or is the difference noise?
 *
 * Distribution-free: the p95 confidence interval is a pair of order statistics chosen from the exact
 * binomial law of "how many samples fall below the true p95" (B ~ Bin(n, .95)) — no normal approximation,
 * no bootstrap. Two windows are compared conservatively: REGRESSED only when the new window's LOWER bound
 * clears the old window's UPPER bound plus a practical-effect floor (and IMPROVED symmetrically). Anything
 * else is NO_SIGNAL, which never means "equivalent": the report says how much of the tail could move
 * unseen. Too few samples or an unbounded interval is INSUFFICIENT, never a verdict.
 *
 * Family error is Bonferroni-split over both windows, both bounds and every series compared at once.
 * Coverage assumes the samples in a window are independent draws from one distribution; receipts from one
 * busy minute are not, so the CLI says so rather than claiming more.
 */
export const TAIL = {
  quantile: 0.95,
  familyError: 0.01,
  minSamples: 256,
  absoluteEffectMs: 1,
  relativeEffect: 0.25,
} as const;

export type TailSummary = {
  n: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
  /** One-based ranks into the sorted samples; a null bound is unbounded, not zero. */
  interval: { lo: number | null; hi: number | null; loRank: number; hiRank: number };
  /** Largest share of the upper tail that can move without crossing the lower bound. */
  undetectable: number | null;
  sufficient: boolean;
};

export type TailVerdict = "REGRESSED" | "IMPROVED" | "NO_SIGNAL" | "INSUFFICIENT";
export type TailComparison = { verdict: TailVerdict; before: TailSummary; after: TailSummary; effectMs: number | null; reason: string };

const rank = (sorted: number[], q: number): number | null => (sorted.length ? sorted[Math.ceil(q * sorted.length) - 1]! : null);

/** Bin(n, p) masses, scaled from the mode so neither tail underflows at large n. */
function binomial(n: number, p: number): number[] {
  const w = new Array<number>(n + 1).fill(0);
  const mode = Math.min(n, Math.floor((n + 1) * p));
  w[mode] = 1;
  for (let k = mode; k > 0; k--) w[k - 1] = w[k]! * k * (1 - p) / ((n - k + 1) * p);
  for (let k = mode; k < n; k++) w[k + 1] = w[k]! * (n - k) * p / ((k + 1) * (1 - p));
  const total = w.reduce((s, x) => s + x, 0);
  return w.map((x) => x / total);
}

export function summarizeTail(samples: readonly number[], series = 1): TailSummary {
  if (!Number.isInteger(series) || series < 1) throw new Error("tail: series must be a positive integer");
  const sorted = samples.filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const n = sorted.length;
  // Two windows × two bounds × every series.
  const alpha = TAIL.familyError / (4 * series);
  let loRank = 0;
  let hiRank = n + 1;
  if (n > 0) {
    const m = binomial(n, TAIL.quantile);
    // P(B < loRank) ≤ alpha: the loRank-th smallest sample is below the true p95 with that confidence.
    let cdf = 0;
    for (let k = 0; k < n; k++) { cdf += m[k]!; if (cdf <= alpha) loRank = k + 1; else break; }
    let sf = 0;
    for (let k = n; k > 0; k--) { sf += m[k]!; if (sf <= alpha) hiRank = k; else break; }
  }
  const lo = loRank === 0 ? null : sorted[loRank - 1]!;
  const hi = hiRank > n ? null : sorted[hiRank - 1]!;
  return {
    n, p50: rank(sorted, 0.5), p95: rank(sorted, TAIL.quantile), max: sorted[n - 1] ?? null,
    interval: { lo, hi, loRank, hiRank },
    undetectable: n === 0 || loRank === 0 ? null : 1 - loRank / n,
    sufficient: n >= TAIL.minSamples && lo !== null && hi !== null,
  };
}

export function compareTail(before: readonly number[], after: readonly number[], series = 1): TailComparison {
  const b = summarizeTail(before, series);
  const a = summarizeTail(after, series);
  if (!b.sufficient || !a.sufficient) {
    const short = [!b.sufficient ? `before ${b.n}` : "", !a.sufficient ? `after ${a.n}` : ""].filter(Boolean).join(", ");
    return { verdict: "INSUFFICIENT", before: b, after: a, effectMs: null, reason: `needs ${TAIL.minSamples}+ samples and a bounded p95 interval in each window (${short})` };
  }
  const effectMs = Math.max(TAIL.absoluteEffectMs, b.interval.hi! * TAIL.relativeEffect);
  if (a.interval.lo! > b.interval.hi! + effectMs) {
    return { verdict: "REGRESSED", before: b, after: a, effectMs, reason: "the new p95's lower bound clears the old p95's upper bound plus the effect floor" };
  }
  // Symmetric: the old window's lower bound clears the new one's upper bound plus a floor scaled to the new.
  const gainFloor = Math.max(TAIL.absoluteEffectMs, a.interval.hi! * TAIL.relativeEffect);
  if (b.interval.lo! > a.interval.hi! + gainFloor) {
    return { verdict: "IMPROVED", before: b, after: a, effectMs: gainFloor, reason: "the old p95's lower bound clears the new p95's upper bound plus the effect floor" };
  }
  const unseen = Math.max(b.undetectable ?? 1, a.undetectable ?? 1);
  return { verdict: "NO_SIGNAL", before: b, after: a, effectMs, reason: `no conservative change; up to ${(unseen * 100).toFixed(1)}% of the upper tail could move unseen — this is not "the same"` };
}

export type SeriesVerdict = { series: string } & (TailComparison | { verdict: "INCOMPARABLE"; before: TailSummary; after: TailSummary; effectMs: null; reason: string });

/** One comparison per series (harness); a series seen in one window only has nothing to compare with. */
export function compareSeries(before: Array<{ series: string; ms: number }>, after: Array<{ series: string; ms: number }>): SeriesVerdict[] {
  const group = (xs: Array<{ series: string; ms: number }>) => {
    const m = new Map<string, number[]>();
    for (const x of xs) { const a = m.get(x.series); if (a) a.push(x.ms); else m.set(x.series, [x.ms]); }
    return m;
  };
  const b = group(before), a = group(after);
  const names = [...new Set([...b.keys(), ...a.keys()])].sort();
  const both = names.filter((n) => b.has(n) && a.has(n)).length || 1;
  return names.map((series) => {
    const x = b.get(series) ?? [], y = a.get(series) ?? [];
    if (!x.length || !y.length) {
      return { series, verdict: "INCOMPARABLE" as const, before: summarizeTail(x, both), after: summarizeTail(y, both), effectMs: null, reason: `no decisions ${x.length ? "after" : "before"} the split` };
    }
    return { series, ...compareTail(x, y, both) };
  });
}

const fmt = (ms: number | null): string => (ms === null ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const side = (s: TailSummary): string => `${String(s.n).padStart(6)}  ${fmt(s.p95).padStart(7)} [${fmt(s.interval.lo)}, ${fmt(s.interval.hi)}]`;

export function renderSeriesVerdicts(r: { split: string; days: number; rows: SeriesVerdict[] }): string {
  const out = [
    `Gate p95 — ${r.days} d before vs ${r.days} d after ${r.split}`,
    `(each decision's own time, decisions no human waited on; ${TAIL.familyError * 100}% family error, ${TAIL.minSamples}+ per window)`,
    `  ${"harness".padEnd(14)} ${"before: n  p95 [interval]".padEnd(32)} ${"after: n  p95 [interval]".padEnd(32)} verdict`,
  ];
  for (const v of r.rows) out.push(`  ${v.series.padEnd(14)} ${side(v.before).padEnd(32)} ${side(v.after).padEnd(32)} ${v.verdict} — ${v.reason}`);
  if (!r.rows.length) out.push("  (no decision on either side carries its own time)");
  out.push("", "The interval assumes independent decisions; a burst from one session is not, so a REGRESSED is worth a re-run, not a revert.");
  return out.join("\n");
}
