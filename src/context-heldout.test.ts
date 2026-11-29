import { test } from "node:test";
import assert from "node:assert/strict";
import { loadJudged, runHeldout, summarize, type HeldRow } from "./context-heldout.testkit.ts";

const row = (id: string, nRel: number, p5: number, r10: number, mrr: number, ms: number[]): HeldRow => ({ id, split: "heldout", nRel, p5, r10, mrr, keptRecall: r10, ms, top10: [], kept: 10 });

test("held-out summary: means, the P@5 ceiling (a question with fewer than 5 answers cannot reach 1) and latency percentiles", () => {
  const s = summarize([row("a", 2, 0.4, 1, 1, [10, 20]), row("b", 10, 0.6, 0.3, 0.5, [30, 40])]);
  assert.equal(s.n, 2);
  assert.equal(s.p5, 0.5);
  assert.equal(s.p5Ceiling, (0.4 + 1) / 2);
  assert.equal(s.r10, 0.65);
  assert.equal(s.mrr, 0.75);
  assert.equal(s.p50, 20);
  assert.equal(s.p95, 40);
});

// Needs the private judged set and a ledger COPY (see context-heldout.testkit.ts). Skipped otherwise.
const ledger = process.env.OG_CTX_EVAL_LEDGER, judged = process.env.OG_CTX_JUDGED;
test("held-out judged set on a real ledger copy: p95 of a full compile stays under 1 s", { skip: (!ledger || !judged) && "OG_CTX_EVAL_LEDGER / OG_CTX_JUDGED not set" }, async () => {
  const rows = await runHeldout(ledger!, loadJudged(judged!), { reps: 2 });
  const s = summarize(rows);
  assert.ok(s.p95 < 1000, `p95 ${s.p95} ms`);
});
