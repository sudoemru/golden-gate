# Golden Gate documentation

Golden Gate (`opengate`) sits between a coding agent and your machine. It decides before a risky tool call runs, writes every call to a hash-chained log on your disk, and keeps a shared memory in which every fact cites the events it came from.

It runs locally, needs Node.js 22.13 or newer and nothing else, and does not phone home beyond an optional once-a-day version check (`OPENGATE_NO_UPDATE_CHECK=1` turns it off).

![The local panel: gate decisions, the newest fact with its receipt, chain status](img/panel.png)

## Where to start

- **New here?** Run `opengate tour`. It takes two minutes, runs in a throwaway directory and touches none of your files. Then read [Getting started](getting-started.md).
- **Want to understand it?** Read the [concepts](concepts/ledger.md): ledger, brain, gate, approvals, sync, halt, lockdown, team.
- **Have a task?** The [how-to guides](guides/telegram-headless.md) cover Telegram approvals on a headless server, allowing a host, policy packs, backup, evidence export and CI scanning.
- **Looking something up?** The [CLI](reference/cli.md), [MCP tools](reference/mcp-tools.md), [policy schema](reference/policy.md) and [environment variables](reference/env-vars.md) pages are the reference. The CLI and MCP pages are generated from the code.
- **Something broke?** [Troubleshooting](troubleshooting.md) lists the failures people hit first. The [FAQ](faq.md) answers the rest.
- **Deciding whether to trust it?** Read the [security model](security-model.md) first. It says what the gate does not stop.

## Language

English is the primary language. A Turkish mirror exists for the key pages: [Türkçe başlangıç](tr/index.md).

## About the numbers

Every measured number in the README is linked to [measurement](measurement.md), and a release is blocked when one is not. The pages here avoid quoting measurements; when they must, they point to that file.
