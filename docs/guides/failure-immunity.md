# Failure immunity (shadow first, off by default)

> **Status (decision #588, 24.12.2026): kept, OFF by default, not a roadmap feature.** The code stays and works when you turn it
> on, but it is not offered as a default and no release will enable it on its own. Why: a 60-day measurement on the real ledger
> found 0 calls at threshold 3 and at most 6 at threshold 2, and none of those calls failed again — there is no repeat-failure
> loop here for it to prevent, so default-on friction would buy nothing. Revisit only if a measurement shows such loops
> (`opengate immunity report`).

An agent that has just failed at a call often tries the exact same call again, and again. When the same call has failed
three times in a row and nothing identical has worked since, a fourth try is almost never different. Failure immunity
lets the gate say so **before** that call. It advises; it never blocks and never asks.

## Turn it on

Home policy (`~/.opengate/policy.json`; a project file is not read for this key):

```json
{ "immunity": { "mode": "shadow" } }
```

| Field | Meaning |
|---|---|
| `mode` | `shadow`: the gate only writes `immunity` on its decision receipt; the agent hears nothing. `advise`: the same, and the reply to the harness carries one line of advice for the agent (`additionalContext`). Anything else = off. |
| `minFailures` | Identical failures in a row before the advice applies. 2–50, default 3. |
| `days` | How far back the table looks. 1–365, default 30. |

Start with `shadow`. It costs one small file read per call and changes nothing the agent sees.

## Keep the table fresh

The gate never reads the ledger on a call. It reads a small table of hashes:

```bash
opengate immunity refresh [--days 30] [--min 3]   # writes ~/.opengate/immunity.json (0600)
opengate immunity show                            # what is in it (redacted one-line examples)
```

Run `refresh` from your own terminal, or from a schedule. A stale table is a missed advice, never a block.

## What counts as "the same call"

Deliberately strict. A shell call is its whitespace-collapsed command plus its working directory (`description` and
`timeout` do not count). Any other tool is its whole input. A near miss is a different call and gets no advice: a missed
advice costs nothing, a wrong one teaches the agent to ignore the next. A success of the identical call clears it.

## Measure it

```bash
opengate immunity report [--days 30] [--min 3] [--json]
```

Counts the calls made while their exact signature was already at the threshold, and how often they **failed again**,
split by what the gate did before them: `none` (immunity off), `shadow` (the control: the gate noticed, the agent was not
told) and `advise`. The comparison needs at least 20 such calls in both `shadow` and `advise`; until then the report says
it is not comparable. A lower failed-again rate in `advise` than in `shadow` is an association, not a proof.

## What is not promised

- The advice reaches the agent only on harnesses that pass a PreToolUse `additionalContext` on to the model. Claude Code
  documents it; it has **not been verified live** here. The `shadow` receipts are what you can rely on.
- Advice is one line with a count and a date. It never contains the command (the agent knows it), so a secret in a
  command cannot leak through it.
- It does not stop the call. An operator who wants a stop writes a rule.
