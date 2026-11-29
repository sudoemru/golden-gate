import { test } from "node:test";
import assert from "node:assert/strict";
import { bootCI, pairedDiff, type BlindRow } from "./context-blind.testkit.ts";

const row = (id: string, p5: number, r10 = 0, mrr = 0): BlindRow => ({ id, split: "heldout", nRel: 1, p5, r10, mrr, keptRecall: r10, ms: [1], top10: [], kept: 0, method: "intent", lexHard: false, qlen: 10 });

test("bootCI: a constant sample has a zero-width interval, and the same seed gives the same interval", () => {
  const c = bootCI([0.2, 0.2, 0.2, 0.2]);
  assert.equal(c.lo, 0.2); assert.equal(c.hi, 0.2);
  const x = [0, 1, 0, 0, 1, 1, 0, 1];
  assert.deepEqual(bootCI(x, 500, 3), bootCI(x, 500, 3));
});

test("pairedDiff: pairs by question id, a uniform gain has an interval above zero, noise crosses zero", () => {
  const base = Array.from({ length: 40 }, (_, i) => row(`q${i}`, 0.2));
  const up = Array.from({ length: 40 }, (_, i) => row(`q${i}`, 0.4));
  const d = pairedDiff(base, up, "p5");
  assert.equal(d.n, 40); assert.ok(Math.abs(d.diff - 0.2) < 1e-9); assert.ok(d.lo > 0);
  const flip = Array.from({ length: 40 }, (_, i) => row(`q${i}`, i % 2 ? 0.4 : 0));
  const n = pairedDiff(base, flip, "p5");
  assert.ok(n.lo < 0 && n.hi > 0, "a coin-flip difference must not be reported as a win");
  const partial = pairedDiff(base.slice(0, 10), up, "p5");
  assert.equal(partial.n, 10, "only questions present in both runs are compared");
});
