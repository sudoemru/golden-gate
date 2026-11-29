# Ledger

The ledger is an append-only SQLite file, by default `~/.opengate/ledger.db` (set `OPENGATE_HOME` to move it). Every recorded tool call, prompt, gate decision and approval is one event.

Each event stores the hash of the one before it. Change or delete an old event and every hash after it stops matching. `opengate verify` walks the chain and tells you whether anybody rewrote history.

## What it records

- Tool calls from the agent hooks (`PostToolUse`), with inputs and outputs, truncated with an explicit `__opengate_truncated` marker when large. A receipt never pretends to be complete.
- Every gate decision, with the rule that decided and the reason.
- Approvals asked, answered and refused.
- Receipts for brain writes, policy changes, updates, halts and backups.

Recording is fail-open on purpose: if a ledger write fails, the error goes to `~/.opengate/error.log` and your agent session carries on. The gate is the opposite; see [Gate](gate.md).

## What it protects

Set `OPENGATE_KEY` (32 bytes, hex or base64) and each new event's payload is encrypted at rest with AES-256-GCM. Nothing else in the ledger is encrypted, and events written before the key was set stay as they were.

`opengate anchor` signs the current chain head with this device's key so you can copy it somewhere the agent cannot reach (a file, a git tag). `opengate verify --anchor` then checks that the anchored head is still in the chain.

## What it does not do

It is tamper-evident, not tamper-proof. An agent that runs as your user can edit the file. The chain makes that visible when you look; it does not stop the write. See the [security model](../security-model.md).

## Commands

`log`, `verify`, `stats`, `history`, `export`, `anchor`, `maintain`, `backup`. See the [CLI reference](../reference/cli.md).
