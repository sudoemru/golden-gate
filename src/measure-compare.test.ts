/**
 * NB-002 result comparison: deltas only across matching stamps, the old script's text kept, and the
 * `opengate measure compare` receipt (temp OPENGATE_HOME, never the real ledger).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { compareResults, metricsOf, renderComparison, stampDigest } from "./measure-compare.ts";
import { digest, type MeasureStamp } from "./measure-stamp.ts";
import { rmTree } from "./fs.testkit.ts";

const stamp = (over: Partial<MeasureStamp> = {}): MeasureStamp => ({
  v: 1, workload: { tasks: digest("t1") }, estimator: { name: "ablation-lift", version: 1, params: { bootstrapIters: 4000 } },
  conditions: { lane: "claude", model: "haiku", runsPerArm: 3 }, code: { head: "aaaaaaaaa1", dirty: false },
  host: { node: "v24.0.0", platform: "darwin" }, ...over,
});
const ablation = (s: MeasureStamp | undefined, lifts: Record<string, number | null>) => ({
  meta: s ? { stamp: s } : {}, trials: [],
  report: Object.entries(lifts).map(([family, lift]) => ({ family, lift: { lift, lo: null, hi: null } })),
});

test("compareResults: two ablation results with matching stamps → COMPARABLE with per-family lift deltas", () => {
  const c = compareResults(ablation(stamp(), { recall: 10, waste: -2.5 }), ablation(stamp({ code: { head: "bbbbbbbbb2", dirty: false } }), { recall: 12.5, waste: null, gate: 4 }));
  assert.equal(c.verdict, "COMPARABLE");
  assert.deepEqual(c.deltas, [
    { key: "lift.recall", family: "recall", before: 10, after: 12.5, delta: 2.5 },
    { key: "lift.waste", family: "waste", before: -2.5, after: null, delta: null },
    { key: "lift.gate", family: "gate", before: null, after: 4, delta: null },
  ]);
  const text = renderComparison(c);
  assert.match(text, /^measure-compare: COMPARABLE$/m);
  assert.match(text, /^ {2}recall {5}lift \+10\.0 → \+12\.5 pp \(Δ \+2\.5\)$/m);
  assert.match(text, /^ {2}waste {6}lift -2\.5 → — pp \(Δ —\)$/m);
  assert.doesNotMatch(text, /no delta printed/);
});

test("compareResults: a BREAK names what differs and carries no delta", () => {
  const c = compareResults(ablation(stamp(), { recall: 10 }), ablation(stamp({ conditions: { lane: "claude", model: "sonnet", runsPerArm: 3 } }), { recall: 30 }));
  assert.equal(c.verdict, "BREAK");
  assert.deepEqual(c.deltas, []);
  const text = renderComparison(c);
  assert.match(text, /condition 'model' differs \("haiku" vs "sonnet"\)/);
  assert.match(text, /no delta printed/);
  assert.doesNotMatch(text, /lift/);
});

test("compareResults: a missing stamp → UNKNOWN, no delta", () => {
  const c = compareResults(ablation(undefined, { recall: 10 }), ablation(stamp(), { recall: 12 }));
  assert.equal(c.verdict, "UNKNOWN");
  assert.deepEqual(c.deltas, []);
  assert.match(c.reasons[0]!, /first result/);
  assert.equal(stampDigest(ablation(undefined, {})), null);
  assert.equal(stampDigest({ stamp: stamp() }), digest(stamp()));
});

test("compareResults: a battery's flat metrics → delta over the union of keys", () => {
  const s = stamp({ estimator: { name: "hit-at-k", version: 1, params: { k: 5 } } });
  const c = compareResults({ stamp: s, metrics: { "hit5.hybrid": 0.7, falseHits: 3, gone: 1 } }, { stamp: s, metrics: { "hit5.hybrid": 0.9, falseHits: 1, fresh: 2, odd: "x" } });
  assert.equal(c.verdict, "COMPARABLE");
  const by = new Map(c.deltas.map((d) => [d.key, d]));
  assert.equal(by.get("hit5.hybrid")!.delta!.toFixed(4), "0.2000");
  assert.deepEqual(by.get("falseHits"), { key: "falseHits", before: 3, after: 1, delta: -2 });
  assert.deepEqual(by.get("gone"), { key: "gone", before: 1, after: null, delta: null });
  assert.deepEqual(by.get("odd"), { key: "odd", before: null, after: null, delta: null });
  assert.equal(c.deltas.some((d) => "family" in d), false);
  assert.match(renderComparison(c), /^ {2}hit5\.hybrid +0\.7 → 0\.9 \(Δ \+0\.2\)$/m);
  // `metrics` wins over `report` when a result has both.
  assert.deepEqual([...metricsOf({ metrics: { a: 1 }, report: [{ family: "x", lift: { lift: 1 } }] }).keys()], ["a"]);
});

test("opengate measure compare: verdict, exit code and one MeasureCompared receipt without paths", () => {
  const home = mkdtempSync(join(tmpdir(), "og-measure-cmp-"));
  try {
    const before = join(home, "before.json"), after = join(home, "after.json"), other = join(home, "other.json");
    writeFileSync(before, JSON.stringify(ablation(stamp(), { recall: 10 })));
    writeFileSync(after, JSON.stringify(ablation(stamp(), { recall: 11 })));
    writeFileSync(other, JSON.stringify(ablation(stamp({ workload: { tasks: digest("t2") } }), { recall: 50 })));
    const run = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "measure", "compare", ...args], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
    });
    const ok = run(before, after);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /recall {5}lift \+10\.0 → \+11\.0 pp \(Δ \+1\.0\)/);
    const br = run(before, other, "--json");
    assert.equal(br.status, 1, br.stderr);
    assert.deepEqual(JSON.parse(br.stdout).deltas, []);
    assert.equal(run(before).status, 3);
    assert.equal(run(before, join(home, "missing.json")).status, 3);

    const l = new Ledger(join(home, "ledger.db"));
    try {
      const rows = l.scanAll().filter((e) => e.eventType === "MeasureCompared");
      assert.equal(rows.length, 2);
      const payloads = rows.map((r) => JSON.parse(r.payload!) as Record<string, unknown>);
      const p = payloads[0]!;
      assert.deepEqual(p, { verdict: "COMPARABLE", reasons: [], before: "before.json", after: "after.json", before_stamp: digest(stamp()), after_stamp: digest(stamp()), deltas: 1 });
      assert.equal(payloads[1]!.verdict, "BREAK");
      assert.deepEqual(payloads[1]!.reasons, ["workload 'tasks' differs"]);
      assert.equal(rows.some((r) => r.payload!.includes(home)), false);
    } finally { l.close(); }
  } finally { rmTree(home); }
});
