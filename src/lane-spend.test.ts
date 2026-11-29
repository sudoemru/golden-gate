import { test } from "node:test";
import assert from "node:assert/strict";
import type { LedgerEvent } from "./ledger.ts";
import { laneSpend, renderLaneSpend } from "./lane-spend.ts";

let id = 0;
const ev = (eventType: string, payload: unknown, ts = new Date().toISOString()): LedgerEvent =>
  ({ id: ++id, ts, agent: "opengate", sessionId: "s", eventType, toolName: null, payload: JSON.stringify(payload), cwd: null } as unknown as LedgerEvent);

test("lane spend sums what each lane reported, keeps unknowns unknown, and counts failures", () => {
  const events = [
    ev("WorkflowStepRan", { lane: "codex", exit_code: 0, usage: { provider: "openai", model: "gpt-5.6-sol", totalTokens: 18225, costUsd: null } }),
    ev("WorkflowStepRan", { lane: "codex", exit_code: 1, usage: { provider: "openai", model: "gpt-5.6-sol", totalTokens: 6786, costUsd: null } }),
    ev("WorkflowStepRan", { lane: "omp", exit_code: 0, usage: { provider: "openai", model: "gpt-5.6-luna", totalTokens: 30530, costUsd: 0.0123 } }),
    ev("WorkflowStepRan", { lane: "claude", exit_code: 0, usage: null }),
    ev("DistillRun", { model: "claude-haiku-4-5-20251001 (your claude CLI)", accepted: 148, failed: 0, inputTokens: 717200, outputTokens: 67700, costUsd: 1.773 }),
    ev("DistillRun", { model: "claude-haiku-4-5-20251001 (your claude CLI)", accepted: 0, failed: 3 }),
    ev("DistillRun", { accepted: 9, failed: 0, costUsd: 5 }, "2020-01-01T00:00:00.000Z"), // outside the window
  ];
  const rows = laneSpend(events, { days: 7 });
  const by = Object.fromEntries(rows.map((r) => [r.lane, r]));
  assert.equal(rows[0]!.lane, "distill", "the most expensive lane first");
  assert.deepEqual({ runs: by.distill.runs, failed: by.distill.failed, tokens: by.distill.tokens, cost: by.distill.costUsd }, { runs: 2, failed: 1, tokens: 784900, cost: 1.773 });
  assert.deepEqual({ runs: by.codex.runs, failed: by.codex.failed, tokens: by.codex.tokens, cost: by.codex.costUsd }, { runs: 2, failed: 1, tokens: 25011, cost: null });
  assert.equal(by.omp.costUsd, 0.0123);
  assert.equal(by.claude.tokens, null, "a lane that printed nothing stays unknown, not zero");
  const text = renderLaneSpend(rows, 7);
  assert.match(text, /codex\s+2 run\(s\) \(1 failed\)\s+25,011 tok\s+—/);
  assert.match(text, /distill .*\$1\.77/);
  assert.equal(renderLaneSpend([], 7), "");
});
