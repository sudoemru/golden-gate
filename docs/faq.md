# FAQ

## Does it send my data anywhere?

No, with one exception. At most once a day it asks the npm registry, or the project's GitHub releases if npm has nothing yet, which version is newest, and sends nothing from your machine. Turn it off with `OPENGATE_NO_UPDATE_CHECK=1` or `opengate update --check off`. The ledger leaves your disk only if you opt into device or team sync, and then only encrypted. Hosted judges and embeddings are off by default; `doctor` says plainly when enabling one would send text off the machine.

## Will it stop an agent that is trying to hurt me?

Not reliably. Your agent runs as your user, and Golden Gate is an alarm and a record, not a cage. It stops accidents and unattended overreach well: a force push, a `curl` to an unknown host, a read of `.env`. It makes tampering visible after the fact. It does not stop a determined process with your privileges. Read the [security model](security-model.md).

## Will it save me money?

It does not promise to. It may cost more in model calls than the repeated work it finds. What it gives you is continuity (the agent does not start blind every session) and a record. Whether shared memory improves the work has not been measured; see [measurement](measurement.md).

## Which agents does it work with?

Claude Code and Codex are verified live. Hermes is partly verified. Cursor, OpenClaw, Gemini CLI, Copilot CLI, Antigravity and ACP editors (Zed, JetBrains) have adapters that pass contract tests but have not run inside the real tool. See [harness support](../README.md#harness-support-as-tested).

## Why did it deny something I did not expect?

`opengate log --tool Bash` shows the decision and `opengate gate --report` shows which rule fired. A built-in `ask` becomes a deny when no human can answer (`auto` and `bypassPermissions` modes, unattended Hermes). See [Troubleshooting](troubleshooting.md).

## How do I make it ask less?

Add trusted hosts to [allowHosts](guides/allow-hosts.md), or a short-lived `opengate policy allow "<pattern>" --for 2h`. To see the effect of a rule change on your real history first, use `opengate gate replay --policy <file>`.

## How do I make it stricter?

Apply a [policy pack](guides/policy-packs.md), turn on [lockdown](concepts/lockdown.md), or set `OPENGATE_OUTBOUND=strict`. `opengate halt` stops everything at once.

## Can the agent approve its own asks?

No. `approve`, `deny`, `halt`, `resume` and the approval-web setup are refused to an agent identity and to a shell with no terminal, and the MCP surface has no governance tools at all. An agent running as you could still edit files outside the gate's sight, which the ledger makes visible but does not prevent.

## What does a fact "with receipts" mean?

Each fact stores the ledger event ids it came from, and a write with no source is refused. `opengate why "<fact>"` prints those events. It does not mean the fact is true, only that you can see why it was believed.

## Where is my data?

`~/.opengate` (or `OPENGATE_HOME`). The ledger is `ledger.db`. `opengate path` prints the ledger location. Back it up with [`opengate backup`](guides/backup.md).

## Is it free?

The engine is MIT and stays MIT. Hosted cloud sync, a team panel and mobile approvals are planned as a paid layer. One person on one machine never pays.

## Is there a hosted version, or an npm package?

Not yet. The package is a private pre-release installed from a release tarball. See [Getting started](getting-started.md).

## I found a bug. What do I attach?

`opengate diagnostics` writes a local, redacted support file with doctor results, a policy summary and ledger counts. Nothing is sent anywhere; you attach it.
