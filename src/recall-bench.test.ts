import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, loadQueries, runBench } from "./recall-bench.testkit.ts";

// docs/tests/ is private and never reaches the public mirror: there this file has nothing to check.
const dir = fileURLToPath(new URL("../docs/tests/ablation", import.meta.url));
const present = existsSync(join(dir, "tasks")) && existsSync(join(dir, "recall-queries.json"));

/**
 * RATCHET. These floors only go up. They are the measured numbers of the
 * shipped lexical recall on the 33 ablation tasks; a change that lowers one
 * is a regression, and a change that raises one must raise the floor in the
 * same commit.
 *   baseline (d8b4e77, before this branch): prompt @3 0/33, keyword @3 29/33, distractor false hits 0/330
 *   now (emru/recall-quality): prompt @3 31/33, keyword @3 31/33, distractor false hits 0/330
 *   the 2+2 left are vocabulary gaps (nightly↔09:30, minimum version↔"Node 22.5 or newer", url↔https): lexical recall cannot close them.
 */
const FLOOR = {
  prompt: { at1: 31 / 33, at3: 31 / 33, at5: 31 / 33, mrr: 31 / 33 },
  keyword: { at1: 31 / 33, at3: 31 / 33, at5: 31 / 33, mrr: 31 / 33 },
  maxDistractorFalseHits: 0,
  maxStaleAbove: 0,
};

test("recall benchmark: ratchet — recall@k and MRR never fall, distractors stay silent, no stale above current", { skip: !present }, () => {
  const r = runBench(join(dir, "tasks"), loadQueries(join(dir, "recall-queries.json")));
  const note = `\n${formatReport(r)}`;
  assert.equal(r.byVariant.prompt.n, 33, note);
  for (const v of ["prompt", "keyword"] as const) {
    const m = r.byVariant[v], f = FLOOR[v];
    assert.ok(m.at1 >= f.at1 - 1e-9, `${v} @1 ${m.at1} < ${f.at1}${note}`);
    assert.ok(m.at3 >= f.at3 - 1e-9, `${v} @3 ${m.at3} < ${f.at3}${note}`);
    assert.ok(m.at5 >= f.at5 - 1e-9, `${v} @5 ${m.at5} < ${f.at5}${note}`);
    assert.ok(m.mrr >= f.mrr - 1e-9, `${v} MRR ${m.mrr} < ${f.mrr}${note}`);
    assert.ok(m.staleAbove <= FLOOR.maxStaleAbove, `${v}: a superseded fact ranked above the current one${note}`);
  }
  assert.ok(r.distractor.falseHits <= FLOOR.maxDistractorFalseHits, `distractor false hits ${r.distractor.falseHits}/${r.distractor.probes}${note}`);
});
