# Skill sync: from candidate to every agent

`opengate skills candidates` mines repeated workflows from the ledger (with receipts and measured benefit). This is what happens after you approve one.

```
opengate skills promote <id> --to-agents claude,codex,hermes,cursor|all [--project <dir>] [--force] [--allow-outside-home]
opengate skills sync --check [--json]          # drift report, exit 1 on drift
opengate skills retire <id|name> [--agents a,b] [--force]
opengate skills usage [id|name] [--json]       # did the agents use it; before vs after
```

`promote --to-agents` prints the resolved target path of every agent before it writes. If the Claude, Codex or Hermes target is outside the current HOME (CODEX_HOME or HERMES_HOME points elsewhere), it refuses and writes nothing; `--allow-outside-home` overrides that on purpose. Cursor rules live in the project and are not checked.

## Only a human runs it

`promote --to-agents` and `retire` write into harness config directories, which are the gate's own self-protection territory: an agent that could drop a skill there would be writing instructions every later session obeys. So both are authority verbs. They run only from an interactive terminal with no agent environment (`CLAUDECODE`, `OPENGATE_AGENT`, `CODEX_*`, …). An agent session, a pipe, cron — all refused before any path is looked at, and the attempt is written to the ledger as `SkillPromoteRefused` with the actor. (Same limit as everywhere here: an alarm, not a cage.)

## Where it writes

| Agent | Location | Notes |
|---|---|---|
| `claude` | `~/.claude/skills/<name>/SKILL.md` | |
| `codex` | `$CODEX_HOME` or `~/.codex`: `skills/<name>/SKILL.md` if that dir exists, else a marked block in `AGENTS.md` | text around the block is never touched |
| `hermes` | `$HERMES_HOME` or `~/.hermes`: `skills/opengate/<name>/SKILL.md` | own category folder |
| `cursor` | `<project>/.cursor/rules/<name>.mdc` | `alwaysApply: false` with the description |

A harness whose config directory does not exist is skipped, never created. An existing file that differs is not overwritten without `--force`.

## Receipts

One `SkillPromoted` event per target: skill id, agent, path, sha256 of exactly what was written, the step sequence, and the ledger event ids the skill was learned from. `sync --check` compares disk with those receipts: `ok`, `modified` (someone edited it), `missing`, `retired-but-present`. `retire` removes only what still matches its receipt (a hand-edited file needs `--force`) and writes `SkillRetired` per target.

## Did it help

`skills usage` reports, per placed skill: Skill-tool loads since promotion (by agent), and the same step sequence's occurrences, failed calls, retries and detour calls in the window before vs after the first placement (equal length). These are associations, not causes, and the report says so; fewer than five occurrences is flagged as not a signal. Agents without a `Skill` tool (codex via `AGENTS.md`, cursor rules) show no loads — absence there is not evidence of non-use.
