# solo-operator

For a single person running agents largely unattended: denies recursive/forced deletes, force-pushes, destructive SQL, and secret-file writes, and stops a session cold past 800 tool calls.

## Install

```
opengate policy pack apply solo-operator
opengate policy compile
```

Add `--project` to write into `.opengate/policy.cedar` instead of the home policy.

## What it denies

- `rm -rf` / `rm -fr` (any spacing of the flags)
- `git push --force`
- `DROP TABLE` / `DROP DATABASE` / `TRUNCATE TABLE` run from a shell
- Writing or editing `.env*`, `*credentials*`, `id_rsa`, or `*.pem`
- Any tool call once a session has made more than 800 calls

## Why deny, not ask

Cedar's `forbid` compiles to a hard `deny` — this subset has no lesser
severity (`src/cedar.ts`). For someone who is not reliably at the keyboard,
that is the right shape anyway: an `ask` nobody answers just times out into a
deny after the fact, so this pack asks nothing and stops immediately instead.

## Layering

This pack only tightens (ADR-005): applying it to a project cannot loosen
whatever the home policy already decided, and a pack containing `permit`
would be refused by `opengate policy pack apply` outright.
