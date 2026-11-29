# Export evidence for an auditor

Golden Gate keeps a tamper-evident record of what your agents did and what the gate decided. It does not certify compliance with any standard, and no document here should be presented as if it did. What it gives you is evidence an auditor can check without trusting you.

## What you can hand over

| You want to show | Command | Output |
|---|---|---|
| Every decision the gate made, by rule | `opengate gate --report --days 30` | aggregates only, no command text |
| What happened in a window | `opengate digest --hours 720 --json` | sessions, gate, approvals, brain, work |
| The raw record, with calls | `opengate log 200 --tool Bash` | events, one per line |
| That the record was not rewritten | `opengate verify` | OK and event count, or the first broken link |
| That a past state existed | `opengate anchor --git compliance-2026-11` then `opengate verify --anchor git:compliance-2026-11` | signed chain head kept outside the machine |
| The ledger in a standard format | `opengate export --otel audit.json --days 30` | OTLP/JSON spans (GenAI conventions, still in development) |
| One project's slice | `opengate export --scope <dir> --out bundle.json` | signed, redacted JSON bundle |
| Who changed the policy, and what it loosened | `opengate policy log --json` | every `PolicyChanged` receipt |
| Why the agent believed something | `opengate why "<fact>"` | the events a fact came from |

## A reasonable package

1. `opengate verify` output, saved.
2. An anchor made at the start and end of the audit period (`opengate anchor --file anchor-start.json`), stored somewhere the agent user cannot write.
3. `opengate gate --report --days <period>` and `opengate policy log --json`.
4. The OTLP export, which any OpenTelemetry-capable backend can load.
5. The policy file in force and `opengate doctor --json`.

## Redact before you share

Exports pass through the redactor, and OTLP leaves tool inputs and outputs out unless you add `--content`. Run `opengate redact <file> --check` on everything before it leaves; see [Scan in CI](scan-in-ci.md). `--safe` on `waste` and `dataset` swaps project directories for stable pseudonyms; it hides identity, not the measurement.

## What an auditor should be told

- The ledger is tamper-evident, not tamper-proof. An agent that runs as the same user can edit the file; the hash chain and an external anchor make that detectable.
- The gate sees tool calls that pass its hooks. It does not see what happens inside a script after a call is allowed.
- Only Claude Code and Codex are verified live. See [security model](../security-model.md).
