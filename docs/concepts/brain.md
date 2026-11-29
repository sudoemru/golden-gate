# Brain

The brain is a set of facts, notes, todos, goals and decisions that your agents share. Its one rule: a fact with no source cannot be stored. The write is refused inside the transaction.

`opengate why "<fact>"` prints the ledger events a fact came from. If the source is wrong, the fact is wrong in a way you can see.

## How facts get in

- `opengate distill` reads what your agents did and proposes facts, each citing the events it learned them from.
- `opengate fact correct` replaces a wrong fact; the new one cites the old receipts plus your correction.
- `opengate fact supersede` retires a duplicate or contradicted fact. Nothing is deleted.
- Agents can add receipted todos, notes and decisions through MCP (`todo_add`, `note_add`, `decide`).

## How agents read it

- `opengate recall "<question>"` searches by words (SQLite FTS5, no API key). Facts from the project you are in win ties; they are never the only ones shown.
- `--as-of <event-id|ISO-8601>` shows what was valid at that moment.
- Search by meaning is optional and off by default. It runs on a local model, either through Ollama (`OPENGATE_EMBED=ollama`) or in-process (`OPENGATE_EMBED=local`, after you install its runtime and download the model yourself). Its hits come after the word hits. Costs and limits are in [measurement](../measurement.md).
- `opengate context` returns a token-capped bundle of facts, open work and reports. It is pulled on request, never pushed at session start.
- The MCP server exposes the same reads to any MCP-speaking agent; see [MCP tools](../reference/mcp-tools.md).

## What it claims and does not

Whether a shared memory makes an agent's work better has not been measured. What is checkable today is the record: where each fact came from, and what the gate decided. Golden Gate does not promise to save you money.

## Related

[Ledger](ledger.md) holds the receipts. [Sync](sync.md) keeps the brain in step across your machines.
