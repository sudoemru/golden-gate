/**
 * NB-001 attrition bounds, NB-002 measurement stamps, NB-003 claim admission — pure functions, no runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { admitClaim, attritionBounds, liftOf, reportOf, renderSummaryTr, type Planned, type Trial } from "./ablation.ts";
import { compareStamps, digest, type MeasureStamp } from "./measure-stamp.ts";

const plan = (ids: string[], runs: number): Planned[] =>
  ids.flatMap((taskId) => ["on", "off"].flatMap((arm) => Array.from({ length: runs }, (_, i) => ({ taskId, family: "conflict" as const, arm: arm as "on" | "off", run: i + 1 }))));
const trial = (taskId: string, arm: "on" | "off", run: number, pass: boolean): Trial => ({ taskId, family: "conflict", arm, run, pass });

test("attrition: nothing missing → the range is the point lift", () => {
  const ts = [trial("a", "on", 1, true), trial("a", "off", 1, false), trial("b", "on", 1, true), trial("b", "off", 1, true)];
  const a = attritionBounds(plan(["a", "b"], 1), ts);
  assert.deepEqual(a, { planned: 4, scored: 4, missing: 0, lo: 50, hi: 50 });
  assert.equal(liftOf(ts).lift, 50);
});

test("attrition: a missing cell counts as a pass in one bound and a failure in the other", () => {
  // a: ON 1/2 scored (run 2 missing), OFF 0/2; b: ON 1/1... b OFF never ran at all.
  const ts = [trial("a", "on", 1, true), trial("a", "off", 1, false), trial("a", "off", 2, false), trial("b", "on", 1, true), trial("b", "on", 2, true)];
  const a = attritionBounds(plan(["a", "b"], 2), ts);
  assert.equal(a.missing, 3);
  // a: lo = 1/2 − 0/2 = .5, hi = 2/2 − 0/2 = 1; b: lo = 1 − 2/2 = 0, hi = 1 − 0 = 1 → mean ×100
  assert.equal(a.lo, 25);
  assert.equal(a.hi, 100);
});

test("attrition: a planned task with no scored run at all still widens the range", () => {
  const ts = [trial("a", "on", 1, true), trial("a", "off", 1, false)];
  const a = attritionBounds(plan(["a", "never"], 1), ts);
  assert.deepEqual(a, { planned: 4, scored: 2, missing: 2, lo: 0, hi: 100 });
});

test("attrition: a scored trial outside the plan is not counted", () => {
  const a = attritionBounds(plan(["a"], 1), [trial("a", "on", 1, true), trial("a", "off", 1, false), trial("x", "on", 1, true)]);
  assert.deepEqual(a, { planned: 2, scored: 2, missing: 0, lo: 100, hi: 100 });
});

const sixTasks = (): Trial[] => ["a", "b", "c", "d", "e", "f"].flatMap((id, i) => [
  trial(id, "on", 1, true), trial(id, "on", 2, i % 2 === 0),
  { ...trial(id, "off", 1, false), brainUse: null }, trial(id, "off", 2, false),
].map((t) => (t.arm === "on" ? { ...t, brainUse: { promptHints: 1, recalls: 1 } } : t)));
const cleanStamp = { code: { head: "0123456789abcdef", dirty: false } };

test("admission: every obligation met → certified", () => {
  const ts = sixTasks();
  const [r] = reportOf(ts, { planned: plan(["a", "b", "c", "d", "e", "f"], 2) });
  const ad = admitClaim({ distractors: 300, stamp: cleanStamp }, r!);
  assert.equal(ad.certified, true, JSON.stringify(ad.obligations.filter((o) => !o.ok)));
  assert.equal(ad.obligations.length, 6);
});

test("admission: each missing obligation alone makes the result diagnostic", () => {
  const ts = sixTasks();
  const ids = ["a", "b", "c", "d", "e", "f"];
  const full = reportOf(ts, { planned: plan(ids, 2) })[0]!;
  const cases: Array<[string, ReturnType<typeof admitClaim>]> = [
    ["complete", admitClaim({ distractors: 300, stamp: cleanStamp }, reportOf(ts, { planned: plan(ids, 3) })[0]!)],
    ["complete", admitClaim({ distractors: 300, stamp: cleanStamp }, reportOf(ts)[0]!)],
    ["uninterrupted", admitClaim({ distractors: 300, stamp: cleanStamp, stoppedByQuota: true }, full)],
    ["uninterrupted", admitClaim({ distractors: 300, stamp: cleanStamp, fatal: "boom" }, full)],
    ["real-brain", admitClaim({ distractors: 0, stamp: cleanStamp }, full)],
    ["identity", admitClaim({ distractors: 300, stamp: { code: { head: "0123456789", dirty: true } } }, full)],
    ["identity", admitClaim({ distractors: 300 }, full)],
    ["brain-used", admitClaim({ distractors: 300, stamp: cleanStamp }, reportOf(ts.map((t) => ({ ...t, brainUse: t.arm === "on" ? { promptHints: 0, recalls: 0 } : null })), { planned: plan(ids, 2) })[0]!)],
    ["interval", admitClaim({ distractors: 300, stamp: cleanStamp }, reportOf(ts.filter((t) => t.taskId < "c"), { planned: plan(["a", "b"], 2) })[0]!)],
  ];
  for (const [id, ad] of cases) {
    assert.equal(ad.certified, false, id);
    assert.deepEqual(ad.obligations.filter((o) => !o.ok).map((o) => o.id), [id]);
  }
});

test("summary: the range is printed, and says when missing runs could flip a verdict", () => {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const ts = sixTasks();
  // Plan twice the runs that were scored: the bootstrap says "better", the bounds cross zero.
  const [r] = reportOf(ts, { planned: plan(ids, 4) });
  assert.ok(r!.lift.lo! > 0, `bootstrap lo ${r!.lift.lo}`);
  assert.ok(r!.attrition!.lo! < 0 && r!.attrition!.hi! > 0);
  r!.admission = admitClaim({ distractors: 300, stamp: cleanStamp }, r!);
  const md = renderSummaryTr({ lane: "x", model: "m", runs: 4, seed: 1 }, [r!]);
  assert.match(md, /eksik koşu sınırı: 48 planlı koşunun 24'i puansız → lift \[-?\d+\.\d, \+\d+\.\d\] puan/);
  assert.match(md, /\*\*eksik koşular hükmü çevirebilir\*\*/);
  assert.match(md, /TANISAL — iddia dayanağı DEĞİL\*\* · eksik: complete \(24\/48 planlı koşu puansız\)$/m);
});

const stamp = (over: Partial<MeasureStamp> = {}): MeasureStamp => ({
  v: 1, workload: { tasks: digest("t1") }, estimator: { name: "ablation-lift", version: 1, params: { bootstrapIters: 4000 } },
  conditions: { lane: "claude", model: "haiku", runsPerArm: 3 }, code: { head: "aaaaaaaaa1", dirty: false },
  host: { node: "v24.0.0", platform: "darwin" }, ...over,
});

test("stamps: same workload, estimator and conditions → COMPARABLE, whatever the code", () => {
  const c = compareStamps(stamp(), stamp({ code: { head: "bbbbbbbbb2", dirty: false } }));
  assert.equal(c.verdict, "COMPARABLE");
  assert.deepEqual(c.reasons, []);
  assert.ok(c.notes.some((n) => /aaaaaaaaa → bbbbbbbbb/.test(n)));
});

test("stamps: a different workload, estimator or condition → BREAK, each named", () => {
  assert.deepEqual(compareStamps(stamp(), stamp({ workload: { tasks: digest("t2") } })).reasons, ["workload 'tasks' differs"]);
  assert.deepEqual(compareStamps(stamp(), stamp({ workload: { tasks: digest("t1"), extra: "x" } })).reasons, ["workload 'extra' differs"]);
  assert.match(compareStamps(stamp(), stamp({ estimator: { name: "ablation-lift", version: 2, params: { bootstrapIters: 4000 } } })).reasons[0]!, /estimator differs/);
  assert.deepEqual(compareStamps(stamp(), stamp({ estimator: { name: "ablation-lift", version: 1, params: { bootstrapIters: 100 } } })).reasons, ["estimator parameter 'bootstrapIters' differs"]);
  const c = compareStamps(stamp(), stamp({ conditions: { lane: "claude", model: "sonnet", runsPerArm: 3 } }));
  assert.equal(c.verdict, "BREAK");
  assert.deepEqual(c.reasons, ['condition \'model\' differs ("haiku" vs "sonnet")']);
});

test("stamps: missing, malformed or other-version → UNKNOWN, never comparable", () => {
  assert.equal(compareStamps(undefined, stamp()).verdict, "UNKNOWN");
  assert.equal(compareStamps(stamp(), { v: 1 }).verdict, "UNKNOWN");
  assert.equal(compareStamps(stamp(), "x").verdict, "UNKNOWN");
  assert.equal(compareStamps(stamp(), stamp({ v: 2 })).verdict, "UNKNOWN");
});

test("stamps: a dirty tree and a different host are notes, not breaks", () => {
  const c = compareStamps(stamp(), stamp({ code: { head: "aaaaaaaaa1", dirty: true }, host: { node: "v22.13.0", platform: "linux" } }));
  assert.equal(c.verdict, "COMPARABLE");
  assert.ok(c.notes.some((n) => /dirty tree/.test(n)));
  assert.ok(c.notes.some((n) => /host differs/.test(n)));
});

test("stamps: prototype-shaped keys from JSON are compared as plain keys", () => {
  const a = JSON.parse(JSON.stringify(stamp())) as MeasureStamp;
  const b = JSON.parse(JSON.stringify(stamp())) as MeasureStamp;
  b.conditions = JSON.parse('{"lane":"claude","model":"haiku","runsPerArm":3,"__proto__":{"x":1}}') as MeasureStamp["conditions"];
  const c = compareStamps(a, b);
  assert.equal(c.verdict, "BREAK");
  assert.deepEqual(c.reasons.map((r) => r.split(" (")[0]), ["condition '__proto__' differs"]);
});
