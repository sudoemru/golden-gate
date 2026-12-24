# ADR-038 · Per-agent budgets (calls, and cost where the harness reports it)

**Status:** accepted — implemented in this change. Default **off**.

**Plan:** v3 §6.5 (budgets) and the status list item "per-agent budget" (Decepticon idea).

## 1. Context

Budgets today are global: policy `when` rules compare `calls_this_session`, `calls_today`, `spend_usd_today` and
`events_this_scope_today` (ADR-013 fail-closed counters). Nothing is counted **per agent**, so a runaway delegated agent
shares a cap with every other agent, and `spend_usd_today` only reads `distill` receipts: no per-agent cost data exists.

## 2. Decision

1. **Config** — a home-policy key `agentBudgets: [{ agent, perDayCalls?, perSessionCalls?, perDayUsd?, perDayTokens?, note? }]`.
   `agent` takes the spellings a rule's `agent` already takes (`name`, `harness:codex`, `@device`, a full id) or `*`
   (every agent, each counted on its own). Malformed entries are dropped, never fatal. No key = off: `agent-budget.ts` is
   not even imported (dynamic import; the gate's static graph does not grow).
2. **Counting** — from the ledger, per ledger `agent` name: calls = tool results (`PostToolUse`/`PostToolUseFailure`) today
   (UTC) or in the call's session. Cost/tokens = the sum of `AgentUsage` receipts. The recorder writes one when a hook
   payload carries a finite, non-negative `cost_usd`/`total_cost_usd` or `usage.input_tokens`+`output_tokens`/`total_tokens`.
   No field, no receipt: **never estimated**, and `budget show` prints "no cost reported", not `$0.00`. A cost limit on a
   harness that reports nothing never trips (and `show` says so).
3. **Verdict** — limit reached (`used >= limit`, i.e. the next call is the one over) turns an `allow` into an **ask**. Never
   a deny, never a loosening: an existing ask/deny is left alone. The operator can approve one call. If usage cannot be read
   the answer is also an ask (fail-closed, ADR-013).
4. **Receipts** — `GateDecision.agent_budget {hits:[{entry,metric,used,limit}]}` and one `AgentBudgetAsk` event per ask.
   `opengate why` and `gate --report` see them like any receipt.
5. **CLI** — `opengate budget show [--json]` lists the budgets and each agent's use today. Plain `opengate budget` is
   unchanged. Read-only; changing a budget is editing the policy file, which is already governance.
6. **Warm daemon** — a policy with `agentBudgets` is stateful (it reads the ledger per call), so the daemon hands it to the
   cold path like counter rules.

## 3. Consequences and honest limits

- Calls are counted when they **complete**: a parallel batch can overshoot by its own size. Cost arrives after the call, so
  the call that crosses a cost limit still runs. The ask is the brake, not a cap (rule 3; for an atomic cap use a `when`
  rule, ADR-013 / S-399).
- Per-agent means per ledger agent *name*. Two agents that export the same `OPENGATE_AGENT` share a counter; a forged
  label is tamper-evident only (`bindHarnessIdentity`).
- The extra read costs two indexed counts and a sum over today's `AgentUsage` rows, only for an agent some entry names.

## 4. Not done

- Per-agent budgets from a **project** policy (a project could set an entry only to tighten, but the home owns budgets).
- Spend from `delegate`/`ask` model calls (`src/models/budget.ts` keeps its own ledger of model spend).
