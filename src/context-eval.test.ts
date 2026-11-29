import { test } from "node:test";
import assert from "node:assert/strict";
import { EVAL_TASKS, meanP5, medianMs, runContextEval } from "./context-eval.testkit.ts";

// Needs a real brain: point OG_CTX_EVAL_LEDGER at a COPY of a ledger.db (opening one can migrate it). Skipped otherwise.
const ledger = process.env.OG_CTX_EVAL_LEDGER;

test("context --task on a real ledger copy: mean P@5 >= 0.5 and median compile < 1 s", { skip: !ledger && "OG_CTX_EVAL_LEDGER not set" }, async () => {
  const rows = await runContextEval(ledger!);
  assert.equal(rows.length, EVAL_TASKS.length);
  assert.ok(meanP5(rows) >= 0.5, `mean P@5 ${meanP5(rows)}`);
  assert.ok(medianMs(rows) < 1000, `median ${medianMs(rows)} ms`);
});
