# Pace: spread a plan's limit until it resets

`opengate pace` looks at how much of a subscription's rate-limit window is used, how long is left until it resets, and says
how hard the remaining time can be worked: **conserve**, **balanced** or **push**, with a recommended effort level.
Used a lot early in the week: lower effort so the rest lasts until the reset. Used little: raise effort so the limit is not
left unused.

It is **off by default**. Off, nothing is read at a session start, nothing is written, and `opengate pace` only shows what it
would recommend. Turned on, it sets the effort for **new** sessions by itself (see [What pace changes](#what-pace-changes)).

```
opengate pace                 # usage, projection, recommendation, and why
opengate pace --json
opengate pace set claude --used 80 --resets "tue 03:00"
```

## Turn it on

`pace` is a block in the home policy file (`~/.opengate/policy.json`); a project policy cannot set it.

```json
"pace": {
  "enabled": true,
  "timezone": "Europe/Istanbul",
  "work": { "days": ["mon", "tue", "wed", "thu", "fri", "sat"], "hours": "09:00-24:00", "offWeight": 0.3 },
  "claude": { "reset": "tue 03:00" },
  "codex": { "reset": "auto" }
}
```

Only `enabled` is needed. Everything else has a default:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Only the boolean `true` turns pace on. |
| `timezone` | the machine's | The zone `reset`, `work.hours` and printed times are read in. |
| `work.days`, `work.hours`, `work.offWeight` | every hour counts the same | Hours inside `days` × `hours` count 1, all others `offWeight` (0.05–1). The remaining budget is spread over *weighted* hours, so nights and days off get a smaller share. Can also be set per provider. |
| `<provider>.reset` | `"auto"` | `"auto"`: the reset time comes with the reading. Or a weekday and time, `"tue 03:00"` (English or Turkish day names). A reading's own reset time always wins over the schedule. |
| `<provider>.windowHours` | `168` | Length of the window. |
| `<provider>.fiveHour` | `true` | Also look at the short (5-hour) window when a reading carries it. |
| `<provider>.target` | `95` | Usage to land on at the reset, in percent. |
| `<provider>.reserve` | `3` | Kept back: the ceiling is `100 − reserve`, and the target is never above the ceiling. |
| `<provider>.minEffort` | `medium` | Pace never recommends below this. Only a lower value you write yourself (`"low"`) lets it go lower. |
| `<provider>.maxEffort` | not set = the tool's top level (`max` for Claude Code, `xhigh` for Codex) | Not set: pace raises effort by itself up to the highest level the tool supports. Set: a hard cap, never exceeded (even if that is below the default minimum). Claude Code levels: `low medium high xhigh max`. Codex: `low medium high xhigh`. |
| `<provider>.baseline` | `high` (claude), `medium` (codex) | The effort you normally run at. |
| `<provider>.effortCost` | `low 0.5 · medium 1 · high 1.5 · xhigh 2.2 · max 3` | What a level is assumed to cost relative to `medium`. **An estimate**; change it if your own numbers differ. |
| `<provider>.models` | claude: `conserve: sonnet`, `balanced: opus`, `push: opus`; codex: none | A model tier to *suggest* per mode. Advice only, never applied. |
| `<provider>.staleHours` | `6` | A measured reading older than this gives no recommendation. |
| `<provider>.manualStaleHours` | `24` | The same for a number typed in with `pace set`. |
| `<provider>.lookbackHours` | `24` | How far back the burn rate is measured. |
| `<provider>.band`, `hysteresis` | `0.15`, `0.05` | Mode boundaries (see [How it decides](#how-it-decides)). |
| `<provider>.apply` | `true` | `false` keeps that provider advice-only while pace is on. |

A malformed value keeps its default; `opengate pace` lists it under `config:`.

## Data: what is measured and what is not

Pace never calls a provider's API, never reads a credentials or token file, and uses no unofficial endpoint. It has three
sources, and every reading is labelled with the one it came from:

| Source | Provider | What it is | Status |
|---|---|---|---|
| `codex-log` | Codex | Codex writes its own rate-limit reading into its session logs (`~/.codex/sessions/YYYY/MM/DD/*.jsonl`): an `event_msg` whose payload is `token_count`, with `rate_limits.primary` / `secondary`, each `used_percent`, `window_minutes`, `resets_at`. Pace reads the last 256 KiB of the newest few logs, read-only. Windows are told apart by `window_minutes` (300 = 5-hour, 10080 = weekly). | **Measured.** Field names verified on a real host (codex-cli 0.171.0). Needs nothing from you. |
| `claude-statusline` | Claude Code | Claude Code passes `rate_limits.five_hour` and `rate_limits.seven_day` (`used_percentage`, `resets_at`) to a status line command ([documented](https://code.claude.com/docs/en/statusline)). **No hook input carries them**, so opengate's hooks cannot see them: the numbers arrive only if your status line pipes its input to `opengate pace record`. | **Measured, once you add the pipe.** Written against the documentation; not verified live (the host it was built on has no status line). Only present for Pro/Max subscribers, after the first response of a session. |
| `manual` | both | `opengate pace set <claude\|codex> --used <0-100> --resets "tue 03:00"` | Your number. Trusted for 24 hours. |

Feeding Claude Code's numbers: in your own status line script, hand the JSON it receives to pace as well. Pace never edits
`~/.claude` to do this for you.

```bash
#!/bin/bash
input=$(cat)
printf '%s' "$input" | opengate pace record   # silent, always exits 0, stores only the two percentages and reset times
# … the rest of your status line …
```

In what pace prints:

- **Measured**: used %, reset time, the burn rate between two readings.
- **Estimated** (marked `~`): every projection "at effort X", and the affordable-effort number behind the recommendation.
  They rest on two assumptions: what a level costs relative to another (`effortCost`), and that the recent burn was produced
  at the effort pace last recommended (or `baseline`). Pace cannot see which effort a session actually ran at.
- With no usable burn between readings (fewer than two readings an hour apart, or less than one percentage point of rise),
  pace assumes that at your `baseline` effort you use the window evenly. That is an assumption, and the output says so.

## How it decides

Continuous in used % and in time left; there is no rule tied to a particular percentage or number of days.

```
allowed rate  = (target − used) ÷ weighted hours until the reset      points per hour the window can still afford
unit burn     = measured burn ÷ cost(effort in use)                    or, unmeasured: even rate ÷ cost(baseline)
affordable    = allowed rate ÷ unit burn                               effort cost the remaining budget pays for
effort        = the highest level within min/max whose cost ≤ affordable
ratio         = affordable ÷ cost(baseline)
mode          = conserve if ratio < 1 − band · push if ratio > 1 + band · else balanced
```

- **Hysteresis.** Leaving conserve needs `ratio ≥ 1 − band + hysteresis`, leaving push `ratio ≤ 1 + band − hysteresis`.
  Effort steps up only when the next level fits with `hysteresis` to spare, and steps down at once if holding the current
  level is projected past the ceiling.
- **Mode and effort are separate answers.** The mode is the continuous verdict; the effort is the highest *level* that
  fits. `push → effort medium` means there is room, but not yet enough for the next level.
- **Attribution.** Only the burn since the effort last changed is charged to the current effort; until that can be measured,
  the last measured unit burn is carried.
- **5-hour window.** Used up (≥ ceiling): lowest effort until it resets. Burning fast enough to run out before its reset: it
  caps the weekly answer. It can only lower the recommendation.
- **No recommendation** (and then nothing is set) when: there is no reading; the newest reading is older than `staleHours`;
  it is dated in the future (clock); the window has reset since the reading; or no reset time is known.
- If even the minimum effort (default `medium`) is projected past the ceiling, pace **stays at the minimum** and says when the
  ceiling will be reached (`tavana 21.12 14:00 varılır`, an estimate, dated in `pace.timezone`). It does not drop below
  `minEffort` unless you set a lower one, and it does not pretend the plan fits.

The owner's two examples, with defaults and no burn history: 80 % used with two days left gives `conserve`, effort `medium`
and the warning `tavana <date> varılır` (medium is projected past the ceiling; `minEffort: "low"` would give `low`);
30 % used with three days left gives `push`, effort `xhigh`, planned landing 95 % (with no `maxEffort` set, `max` stays open
for a budget that affords it).

## Approval

Turning pace on (`"pace": {"enabled": true}` in the home policy) is the approval. `opengate pace set` and `pace apply` are not
gate asks: they are not in the gate's governance verb list, and the receipts carry the actor.

## What pace changes

Only when `pace.enabled` is `true`, only for **new** sessions, and only these places. Each is listed in
`~/.opengate/pace/state.json`; `opengate pace` prints them.

1. **`~/.opengate/pace/env.sh`** (opengate's own directory), rewritten when the recommendation changes:
   `export CLAUDE_CODE_EFFORT_LEVEL='<level>'` (the variable Claude Code documents) plus `OPENGATE_PACE_CLAUDE_MODE`,
   `OPENGATE_PACE_CLAUDE_MODEL`, `OPENGATE_PACE_CODEX_EFFORT`, `OPENGATE_PACE_CODEX_MODE` for your own launch lines.
   A shell sees it only if it sources the file. Pace never edits a shell profile; add the line yourself, once:
   `[ -f ~/.opengate/pace/env.sh ] && . ~/.opengate/pace/env.sh`  (or, per shell: `eval "$(opengate pace env)"`).
2. **A project's existing `.claude/settings.local.json`**, when a session starts in that project: the single key
   `env.CLAUDE_CODE_EFFORT_LEVEL` (the settings `env` block Claude Code documents). The session that is starting is not
   changed; the next one in that project is. Pace never creates this file, never writes under your home directory's own
   `.claude`, never replaces a value it did not write, and forgets a file whose value you changed.
3. **Codex: advice only**, unless you launch it with pace's flag. Codex documents no environment variable for reasoning
   effort; the documented one-off override is `-c model_reasoning_effort="<level>"`, which `opengate pace args codex` prints:
   `codex $(opengate pace args codex) exec …`. Pace writes nothing to `~/.codex` or to a project's `.codex/`.
4. **Model tier: advice only.** Nothing sets a model.

Not written by pace, ever: `~/.claude/settings.json`, `~/.codex/config.toml`, shell profiles, any file it would have to create
inside a project.

`opengate pace revert` removes `env.sh`, takes the key back out of every project file that still holds pace's value, and
stops applying (pace keeps recommending) until `opengate pace apply`. A shell that already sourced `env.sh` keeps the variable
until it exits. Setting `"enabled": false` stops everything at the next session start but leaves what was written in place;
run `revert` to remove it.

Because `CLAUDE_CODE_EFFORT_LEVEL` is an environment variable, it takes the place of the effort you saved with `/effort`
for sessions that see it. If that is not what you want for a project, set your own value in that project's
`settings.local.json`: pace leaves it alone.

## Surfaces and receipts

- `opengate pace [--json]`: status, projection, recommendation and the reason, per provider; what is applied where.
- Session start (startup and clear), when on: one line in the session's context, for example
  `Pace: claude conserve → effort medium (80% used, 2.0d left) — tavana 21.12 14:00 varılır` (the warning only when medium cannot be sustained). Nothing when there is no recommendation.
- `paceStatusLine()` gives the one-line form for `opengate status` and `opengate morning`.
- Receipts in the ledger, numbers and names only:
  `PaceChanged` (provider, from, to, status, source, used %, hours left, target, basis, whether it is applied, actor) whenever the
  mode or effort changes, including when a recommendation ends; `PaceSet` for a typed-in number; `PaceReverted`.

## Limits

- The Claude Code status line path is written against the documentation and tested with a synthetic payload, not against a
  live session. Whether `env.CLAUDE_CODE_EFFORT_LEVEL` in `settings.local.json` takes effect was not verified live either.
- Effort costs are assumed, not measured. The loop corrects itself as readings come in (it re-plans at every session start),
  but a single projection can be off by the error in `effortCost`.
- Pace plans from the newest reading. With several machines on one subscription, each machine sees only the readings it
  recorded itself (the percentages are account-wide, so the newest one is still right; the burn attribution is per machine).
- Limits that are not a percentage of a window (credits, spend limits) are not paced.
