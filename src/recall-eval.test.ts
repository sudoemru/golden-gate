import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { auditBattery } from "./battery-audit.ts";
import { evaluate, EVAL_DIR, loadEval, modes, seedBrain } from "./recall-eval-run.testkit.ts";
import { EVAL_SEED, FAMILIES, NEGATIVE_FAMILY, batteryOf, buildWorld } from "./recall-eval.testkit.ts";

const read = (f: string): unknown => JSON.parse(readFileSync(join(EVAL_DIR, f), "utf8"));
const component = (key: string): string => key.split(".")[0]!;

test("recall-eval: the committed set is exactly what the seeded generator writes", () => {
  const w = buildWorld(EVAL_SEED);
  assert.deepEqual(read("dev.json"), JSON.parse(JSON.stringify(batteryOf(w, "dev"))));
  assert.deepEqual(read("heldout.json"), JSON.parse(JSON.stringify(batteryOf(w, "heldout"))));
  assert.deepEqual((read("ledger.json") as { facts: unknown }).facts, JSON.parse(JSON.stringify(w.facts)));
  assert.deepEqual(buildWorld(EVAL_SEED), buildWorld(EVAL_SEED), "same seed, same world");
});

test("recall-eval: ≥10 families, ≥15 held-out queries each, unanswerable asks ≥30", () => {
  const { heldout, dev } = loadEval();
  assert.ok(FAMILIES.length >= 10);
  for (const f of FAMILIES) {
    assert.ok(heldout.filter((q) => q.family === f).length >= 15, `${f}: held-out`);
    assert.ok(dev.filter((q) => q.family === f).length >= 8, `${f}: dev`);
  }
  assert.ok(heldout.filter((q) => q.family === NEGATIVE_FAMILY).length >= 30);
});

test("recall-eval: gold is independent — dev and held-out never share a component or a query text, and the labels never see a retriever", () => {
  const { facts, heldout, dev } = loadEval();
  const keys = new Set(facts.map((f) => f.key));
  const comps = (qs: typeof dev): Set<string> => new Set(qs.flatMap((q) => q.expect.map(component)));
  for (const q of [...dev, ...heldout]) for (const k of q.expect) assert.ok(keys.has(k), `${q.id}: gold ${k} is not a fact`);
  for (const c of comps(dev)) assert.ok(!comps(heldout).has(c), `component ${c} appears in both splits`);
  const texts = new Set(dev.map((q) => q.q));
  for (const q of heldout) assert.ok(!texts.has(q.q), `${q.id}: same text as a dev query`);
  const src = readFileSync(new URL("./recall-eval.testkit.ts", import.meta.url), "utf8");
  assert.ok(!/from "\.\/(recall|recall-hybrid|recall-rerank)\.ts"/.test(src));
});

test("recall-eval: the battery audit no longer flags the held-out set for 'no-held-out' or 'label-from-system'", () => {
  const codes = auditBattery("heldout.json", read("heldout.json") as Record<string, unknown>).issues.map((i) => i.code);
  assert.ok(!codes.includes("no-held-out") && !codes.includes("label-from-system") && !codes.includes("no-provenance") && !codes.includes("tuned-on-test"), codes.join(","));
  assert.ok(auditBattery("dev.json", read("dev.json") as Record<string, unknown>).issues.some((i) => i.code === "tuned-on-test"), "the dev split says out loud that it was tuned on");
});

/**
 * RATCHET on the held-out split, shipped lexical recall. Floors sit 0.01 under the measured value and only go up
 * (docs/measurement.md §5.91). The weak families are pinned too — pinning a bad number keeps it from silently getting worse,
 * and keeps the negative result honest: paraphrase and cross-language need meaning, not words.
 */
const FLOOR_NDCG: Record<string, number> = {
  decided: 0.92, why: 0.85, failed: 0.99, who: 0.93, time: 0.99, stale: 0.89, history: 0.88, multihop: 0.6, handoff: 0.99, typo: 0.99, abbrev: 0.82,
  "tr-inflect": 0.99, "tr-ascii": 0.99, xling: 0.4, paraphrase: 0.05,
};
const MAX_WRONG_ANSWER = 0.27;

test("recall-eval: held-out ratchet — per-family nDCG@5 never falls; retired facts never outrank the current one; supersession awareness earns its keep", { timeout: 600_000 }, async () => {
  const data = loadEval();
  const brain = seedBrain(data.facts);
  try {
    const lexical = await evaluate(modes().find((m) => m.name === "lexical")!, brain, data.heldout);
    const control = await evaluate(modes().find((m) => m.name === "lexical-all")!, brain, data.heldout);
    const note = JSON.stringify(Object.fromEntries(Object.entries(lexical.byFamily).map(([f, r]) => [f, +r.ndcg5.toFixed(3)])));
    for (const [fam, floor] of Object.entries(FLOOR_NDCG)) assert.ok(lexical.byFamily[fam]!.ndcg5 >= floor, `${fam} nDCG@5 ${lexical.byFamily[fam]!.ndcg5.toFixed(3)} < ${floor}\n${note}`);
    assert.ok(lexical.unrelated!.falseAnswer <= MAX_WRONG_ANSWER, `wrong-answer rate ${lexical.unrelated!.falseAnswer}`);
    assert.equal(lexical.answerable!.staleAbove, 0, "a retired fact ranked above the current one");
    assert.ok(control.answerable!.staleAbove > 0.1, "control: without supersession awareness retired facts DO outrank current ones — the filter is what prevents it");
    assert.ok(lexical.answerable!.ndcg5 > control.answerable!.ndcg5);
  } finally { brain.close(); }
});
