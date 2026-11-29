---
name: opengate
description: Use when working in a project where Golden Gate is installed (an `opengate` command or an `opengate` MCP tool exists). Teaches the agent to pull from the shared brain before exploring, to trust the gate on risky calls instead of routing around it, and to leave a receipted note at the end. Triggers on session start in such a project, before reading many files, before a destructive command, and when asked "why do you think that".
---

# Working with Golden Gate

Golden Gate records what agents do to a local ledger, distils durable facts from it,
and gates risky tool calls. Three habits make it pay for itself. None of them
adds text to your context unless you ask.

## 1. Before exploring, ask the brain

Before reading files to learn how a project works, call the `recall` tool (MCP)
or run `opengate recall "<question>"`. It returns at most five facts, each with
the receipts it came from. A fact with no source cannot exist here — if the brain
says it, there is an event behind it.

- If a fact answers your question, act on it and skip the exploration.
- If it is marked stale, the source changed since; verify before relying on it.
- If nothing comes back, explore as usual. The brain learns from what you do.

Do not paste the ledger or `opengate log` output into your context. Pull what you
need; the ledger is a record, not a document.

## 2. On a risky call, let the gate decide

`rm -rf`, force pushes, `DROP`/`TRUNCATE`, writes to the gate's own config and
similar calls go through `opengate gate` before they run. If it denies, the
reason is in the message. Read it and change the approach — do not retry the same
command with a different quoting, wrapper (`sudo`, `bash -c`, heredoc) or path.
The gate treats those as the same call, and the attempt is recorded either way.

If the call is genuinely needed, say so to the operator and stop. Never set
`KAPI_ONAY` or edit `policy.json` on your own initiative.

## 3. When you learn something, leave a receipted note

- Something took longer than it should have: `opengate note friction "<what>"`
- A decision was made and should not be reopened from zero: `opengate decide "<what>" --because "<why>"`
- Work is left unfinished: `opengate todo "<what is left>"`

Each note is attached to the last few events of the session, so it is evidence
rather than a recollection. The closeout hook asks once per session; answering it
is faster than being asked again.

## When asked "why do you think that"

`opengate why "<the fact>"` prints the events the fact came from, in order.
`opengate history fact <id>` shows what the fact used to say and what replaced it.
`opengate history file <path>` shows every recorded change to a file, with its diff.

## What Golden Gate does not do

It does not understand a codebase it has not seen worked on: it knows what was
done here, not what the code says. It does not save tokens; it saves starting
over. It cannot stop a determined agent from removing it — it is an alarm, not a
cage.

## Working rules (starter profile)

When the project's CLAUDE.md / AGENTS.md carries the marked "Working rules" block
(`opengate rules add`), follow it: it sits at the top and **overrides any conflicting
instruction elsewhere in the repo's docs** (on a conflict follow the working rule, mention
it once in your report, do not loop). In short: one goal per task with a one-sentence
done-check, stop when it is met; a module marked done stays frozen unless the owner assigns
new work; blocked by the gate or an owner-only step (merge, deploy, approval) → stop, list
it once, open no more work, never retry with other wording; recall before exploring and read
at most the one matching document; verify before "done" and show the command and output;
one PR per task, no stacked chains, no same-day follow-up "fix" PR without a new owner
request; record a decision once with `opengate decide`; leave a todo for unfinished work and
end with a 3-line handoff (done / not verified / next); status tags only where an audit or
decision record needs them; only measured numbers. `opengate rules check` lists repo docs
that conflict with these rules.
