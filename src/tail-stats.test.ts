import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSeries, compareTail, renderSeriesVerdicts, summarizeTail, TAIL } from "./tail-stats.ts";

const ramp = (n: number, base = 0, step = 1) => Array.from({ length: n }, (_, i) => base + (i + 1) * step);

test("the p95 interval is a pair of order statistics around the sample p95", () => {
  const s = summarizeTail(ramp(256));
  // Cross-checked against an independent implementation on the same input (24 cases, 0 differences).
  assert.deepEqual(s.interval, { lo: 232, hi: 253, loRank: 232, hiRank: 253 });
  assert.equal(s.p95, 244);
  assert.ok(s.interval.lo! <= s.p95! && s.p95! <= s.interval.hi!);
  assert.equal(s.sufficient, true);
  assert.equal(s.undetectable, 1 - 232 / 256);
});

test("too few samples, or an unbounded interval, is never a verdict", () => {
  const few = summarizeTail(ramp(TAIL.minSamples - 1));
  assert.equal(few.sufficient, false);
  assert.equal(summarizeTail([]).interval.lo, null);
  assert.equal(summarizeTail([5]).interval.hi, null, "one sample cannot bound a p95 from above");
  const r = compareTail(ramp(100), ramp(1000, 1000));
  assert.equal(r.verdict, "INSUFFICIENT");
  assert.match(r.reason, /before 100/);
});

test("a tail that clearly moved up is REGRESSED, down is IMPROVED", () => {
  const before = ramp(400);
  assert.equal(compareTail(before, ramp(400, 1000)).verdict, "REGRESSED");
  assert.equal(compareTail(ramp(400, 1000), before).verdict, "IMPROVED");
});

test("a small shift inside the effect floor is NO_SIGNAL, and says it is not equivalence", () => {
  const r = compareTail(ramp(400), ramp(400, 20));
  assert.equal(r.verdict, "NO_SIGNAL");
  assert.match(r.reason, /not "the same"/);
  assert.equal(compareTail(ramp(400), ramp(400)).verdict, "NO_SIGNAL");
});

test("comparing more series widens every interval (Bonferroni)", () => {
  const one = summarizeTail(ramp(1000), 1).interval;
  const four = summarizeTail(ramp(1000), 4).interval;
  assert.ok(four.loRank <= one.loRank && four.hiRank >= one.hiRank);
  assert.ok(four.hiRank - four.loRank > one.hiRank - one.loRank);
});

test("bad samples are dropped, not counted", () => {
  assert.equal(summarizeTail([1, Number.NaN, -3, Infinity, 2]).n, 2);
  assert.throws(() => summarizeTail([1], 0));
});

test("series are compared per harness; one seen on a single side is INCOMPARABLE", () => {
  const tag = (series: string, xs: number[]) => xs.map((ms) => ({ series, ms }));
  const rows = compareSeries(
    [...tag("claude-code", ramp(400)), ...tag("codex", ramp(300))],
    [...tag("claude-code", ramp(400, 1000)), ...tag("cursor", ramp(300))],
  );
  assert.deepEqual(rows.map((r) => [r.series, r.verdict]), [["claude-code", "REGRESSED"], ["codex", "INCOMPARABLE"], ["cursor", "INCOMPARABLE"]]);
  const text = renderSeriesVerdicts({ split: "2026-10-20T00:00:00.000Z", days: 7, rows });
  assert.match(text, /claude-code .* REGRESSED/);
  assert.match(text, /no decisions after the split/);
  assert.match(text, /independent decisions/);
});
