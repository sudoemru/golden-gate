# Status line

`opengate statusline` prints one line for a shell prompt, tmux, or Claude Code's status line:

```
gate normal · asks 2 · blanket hermes 6d · pace claude:conserve codex:push
```

| Part | Meaning | Source |
|---|---|---|
| `gate normal` / `gate incident` / `gate HALTED 2h` | the operating mode; a halt (kill switch) outranks incident mode, and shows the time left when it is timed | `halt.json`; the newest `ModeChanged` receipt |
| `away` | away mode is on (Claude Code's permission dialogs go to your phone) | `away.json` |
| `asks 2` | remote approval requests still open: asked, not answered, not expired (what `opengate approvals` lists) | `ApprovalRequested` / `ApprovalDecision` receipts of the last 61 minutes |
| `trust ALL 3h` | a trust-all approval is in force, with the time left | `StandingGrantCreated` / `StandingGrantRevoked` receipts |
| `blanket hermes 6d` / `blanket 2 agents` | a blanket approval ("Genel onay") for one agent, or for several | same |
| `grants 3` | no bulk approval, three standing approvals for exact calls | same |
| `trust off` | no standing approval of any kind | same |
| `… (suspended)` | the bulk approval exists but passes nothing right now: incident mode, a halt, or `approvals.blanket: false` | policy + mode |
| `pace claude:conserve codex:push` | the pace mode per provider; `pace on` when pace is enabled and nothing was applied yet | `pace.enabled` in the home policy + `pace/env.sh` |
| `no ledger` | this home has no ledger yet | — |
| `asks ?` / `trust ?` | the ledger exists and could not be read | — |

A part whose source does not exist on your install is left out, not guessed: an install without `opengate mode` is always
`gate normal`, one without `opengate pace` never shows `pace`.

`--json` prints the same as one JSON object (`line`, `mode`, `haltUntil`, `away`, `asks`, `trust`, `pace`, `ledger`, `cache`, `ageMs`).
The exit code is always 0 unless an option is wrong (2): a prompt must not break because of its status line; if the
status cannot be computed at all the line is `gate ?`.

## Wiring

**Claude Code** (`~/.claude/settings.json`; add it by hand, `opengate init` does not touch this key):

```json
{ "statusLine": { "type": "command", "command": "opengate statusline" } }
```

**tmux** (`~/.tmux.conf`):

```
set -g status-interval 5
set -g status-right "#(opengate statusline)"
```

**bash / zsh prompt** (the line above the prompt; runs once per prompt):

```sh
PROMPT_COMMAND='printf "%s\n" "$(opengate statusline)"'          # bash
precmd() { print -r -- "$(opengate statusline)"; }               # zsh
```

Starship and similar: a custom command module that runs `opengate statusline`.

## What it costs, and what it writes

The line is served from `$OPENGATE_HOME/statusline-cache.json`. A hit is four `stat` calls and one small read; the
command's own module imports nothing but Node's `fs`, `path` and `os`, and `opengate` answers it without loading the
rest of the CLI.

- **The cache is refreshed** when it is older than `--max-age` seconds (default 5), when `halt.json`, `away.json`,
  `policy.json` or `pace/env.sh` change (so a halt shows on the next call, not five seconds later), and at the moment
  something in the line expires by the clock (an ask, a grant, a timed halt).
- **Within `--max-age` the ask count can be stale**: a new ask shows after at most that many seconds.
- **A refresh reads the ledger read-only** and incrementally: the cache remembers the last row it folded, so a refresh
  reads the last hour's approval rows plus whatever was appended since. The events table has no index on the event
  type, so **the first run on an existing ledger reads the whole table once**, which on a large ledger takes
  seconds; later refreshes do not.
- **The only file written is the cache** (0600, replaced atomically). No receipt, no policy change, no ledger row;
  the ledger is never created or migrated by this command, and a home that does not exist is not created.
  `--no-cache` neither reads nor writes the cache (every call then reads the ledger). SQLite itself may create its
  empty `-wal`/`-shm` sidecar files when it opens a WAL-mode ledger that has no writer at that moment.

### Measured

The target is p95 < 20 ms for **the command's own work on a warm cache**, not for the end-to-end shell render
(decided 2026-12-18 on the owner's behalf by the owner's agent; the owner may override). What was measured, on a 4-core Linux host under load (1-minute load 8–9), Node 24:

| What | p50 | p95 |
|---|---|---|
| the command's own work on a warm cache (in process, 300 calls; `src/statusline.test.ts` asserts < 20 ms) | — | 0.24 ms |
| `node -e 0` (starting Node and nothing else; 40 runs) | 73.8 ms | 112.9 ms |
| `opengate statusline`, warm cache, whole process (40 runs) | 101.5 ms | 145.4 ms |
| `opengate statusline --no-cache`, whole process, small ledger (40 runs) | 125.8 ms | 255.0 ms |

So the target holds for the work this command does. End to end it is not claimed: starting Node costs more than
20 ms by itself on that host, and loading the entry module adds roughly 28 ms on top (p50, same load).

### Future work: a file cache the shell reads

A prompt that needs the whole call under 20 ms cannot get it from a Node process; that needs the line kept in a
plain file that the shell reads (`cat`), maintained by a daemon or a hook. This command does not do that and this
change adds no daemon or hook-maintained file; it is noted here as a possible later option.
