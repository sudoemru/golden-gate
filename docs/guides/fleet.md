# Fleet conductor (`opengate fleet run`)

Run a multi-step plan across lanes — local agent CLIs (`codex`, `omp`, `claude -p`) and remote hosts over ssh — with a worktree per step, a timeout, a memory cap, a run budget and a receipt for every transition. Local-first, no dependencies, no daemon: the conductor is the process you start, and everything it did is on disk and in the ledger.

```
opengate fleet run <plan.json> [--max-parallel N] [--dry-run] [--json]
opengate fleet status [run]            # list runs, or one run's steps
opengate fleet logs <run> <step> [--tail N]
opengate fleet [--follow]              # the older live table of workflow-tagged events (unchanged)
```

`opengate panel serve` → **Fleet** shows the same runs live: the page subscribes to `/api/fleet/stream` (server-sent events, same token/cookie as the rest of the panel) and repaints when a state file changes.

## A plan

```json
{
  "name": "nightly",
  "maxParallel": 2,
  "budget": { "maxSteps": 8, "maxSeconds": 1800 },
  "lanes": {
    "tests": { "command": ["/home/me/bin/run-tests"] },
    "web1":  { "ssh": "web1" }
  },
  "steps": [
    { "id": "fix",    "lane": "codex", "prompt": "fix the flaky retry test", "worktree": "/home/me/repo", "timeoutSec": 900, "memoryMax": "2G" },
    { "id": "verify", "lane": "tests", "prompt": "unit", "depends": ["fix"] },
    { "id": "health", "lane": "web1",  "prompt": "systemctl is-active app", "depends": ["verify"] }
  ]
}
```

| Lane | Runs |
|---|---|
| `codex`, `claude`, `omp` (built in) | `codex exec <prompt>`, `claude -p <prompt>`, `omp -p <prompt>` — the binary must be on `PATH`; none is bundled |
| `{ "command": [...] }` | that argv with the prompt appended as the last argument |
| `{ "ssh": "<host>", "user": "<login>", "port": 22 }` | `ssh -n -o BatchMode=yes -o ConnectTimeout=10 [-l <login>] [-p <port>] <host> '<prompt>'` — the prompt **is** the remote command. `ssh` is a bare host or `~/.ssh/config` alias (no `user@`, no path, no leading `-`); the login and port are separate fields, validated, and become their own argv words, never part of the host string |

**Roles.** A step may carry a `role` (`reviewer`, `coder`, `runner`, any identifier) and the plan maps roles to lanes: `"roles": { "reviewer": "claude", "coder": "codex", "runner": "web1" }`. A step with only a `role` runs on that lane; naming both is allowed only if they agree (a disagreement is refused, nothing is overridden silently). `fleet status` prints a **crew by role** table above the per-lane one; the role is in the step receipts.

Per step: `depends`, `timeoutSec` (default 900; the whole process group gets SIGTERM, then SIGKILL after 2 s), `memoryMax` (`512M`, `2G`), `worktree` (a repo path: the step runs in its own `git worktree` on branch `fleet/<run>-<step>`; the conductor **never merges**; the receipt carries the changed-file count), `cwd`. `depends` only orders steps: a dependent worktree starts from HEAD of the repo. Add `from` (one of the step's `depends`, both steps with a `worktree`) and the dependent worktree starts from the predecessor's result commit instead: the conductor commits what the predecessor left in its worktree on its own `fleet/…` branch (only for steps that some other step names in `from`, and only if the step succeeded) and records the commit id in the step receipt. Still nothing is merged. Per plan: `maxParallel` (1–16), `budget.maxSteps` (stop launching), `budget.maxSeconds` (kill what runs, skip the rest; run status `budget-exceeded`).

A failed, timed-out or abandoned step makes its dependents `skipped`; independent steps still run.

### Memory cap

When `memoryMax` is set and `systemd-run --user --scope` works on this host, the step is started as `systemd-run --user --scope -q -p MemoryMax=<n> -- <argv>`. When it does not, the step still runs and the receipt says `memoryCap: "unavailable"` — a cap that is not there is recorded, not pretended.

## Remote lanes and the gate

An ssh step's remote command is judged **twice**:

1. **Locally, before anything leaves this machine**, by your own policy (`decideLayered`, including the signed team layer): the remote command, and the `ssh` line itself (so the built-in rules about a secret file piped into or copied by ssh apply). Anything but `allow` abandons the step — the conductor never answers an ask. The receipt says `judged: "local-gate"`.
2. **On the remote host**, by that host's own gate, *if opengate is installed there with its hooks wired*. The conductor cannot see or verify that: it is a property of the remote machine. `-n` closes the remote's stdin and `BatchMode=yes` refuses password prompts, so a step cannot hang waiting for a human.

**Local lanes are judged too (beta.24):** the launch command of every local lane (binary and flags, not the prompt — the prompt is an argument for the agent, not shell text) goes through the same local policy before the process starts; anything but `allow` abandons the step, with no retry.

Local lanes are agent CLIs that carry their own hooks; each of *their* tool calls is judged by the gate of the project they run in. The conductor sets `OPENGATE_FLEET_RUN`, `OPENGATE_FLEET_STEP`, `OPENGATE_FLEET_LANE` and `OPENGATE_FLEET_ATTEMPT` in the child's environment so those events can be tied back to the step.

## Receipts and files

Ledger events: `FleetRunStarted`, `FleetStepStarted`, `FleetStepAttempt` (one per attempt: outcome, exit, signal, duration, backoff, whether another attempt follows), `FleetStepFinished` (`done`, `failed`, `timeout`, `abandoned`, `skipped`; carries `attempts`), `FleetRunFinished` (attempts, retried, recovered). A prompt is stored as `promptSha256` plus a redacted 120-character preview; a log as a path and a sha256; never a whole prompt or output.

Files under `$OPENGATE_HOME/fleet/<run>/`: `plan.json`, `state.json` (what `status` and the panel read), `results.json` (what `fleet results` prints), `<step>.log` and `<step>.a2.log`… (one per attempt; redacted line by line, 0600, capped at 4 MiB), `wt-<step>/` worktrees (reused across attempts of a step: a retry continues in the same tree).

## Retry, availability, results

- `"retries": N` (0..5) and `"backoffSec": S` on a step or on the plan (`--retries`/`--backoff` override the plan). A failed attempt (non-zero exit, killed by a signal) or a timed-out one is run again after `S·2^(n-1)` seconds (capped at 60). **Not retried:** a gate refusal, a command that cannot start, an unavailable lane, anything after the run's `maxSeconds` budget (which also wakes a step waiting out its backoff).
- `opengate fleet lanes [plan.json]` says which lanes can run now: binary on PATH, `codex login status`, `claude auth status`. A logged-out lane is `unavailable`, its steps are `abandoned` with that reason; nothing is faked, nothing is retried. ssh lanes are reported "not probed" unless you pass `--probe-ssh`, which opens one BatchMode connection running `true` (key auth or it is unavailable).
- `opengate fleet status` ends with a **crew** table per lane (done/total, attempts, retries and how many recovered, failures, mean time); `opengate fleet results [run]` prints each step's last output (redacted).
- **Running a claude lane from another claude session:** the lane process does not inherit the parent session's `CLAUDECODE*` variables. On a host without `~/.claude` credentials the lane authenticates through `CLAUDE_CODE_OAUTH_TOKEN` in the conductor's environment; without it the lane is `unavailable` ("Not logged in"). `scripts/fleet-live-e2e.ts` is the live measurement (real claude, fault injection, overhead).

## Tokens and cost

A local `claude` lane is started with `--output-format json` (unless the lane's own `command` already chose an output format); the conductor reads `usage` (input, output, cache read/write tokens) and `total_cost_usd` from the final result. An ssh lane is read the same way when the remote command prints that JSON (add `--output-format json` to the remote `claude` line yourself). Numbers are **what the CLI reported**, summed per step, per role, per lane and per run, in the receipts (`FleetStepAttempt.usage`, `FleetStepFinished.usage`, `FleetRunFinished.usage`), `fleet status` and `fleet results`. Nothing is estimated: a lane that reports nothing (codex, omp, plain shell) has no usage, and an attempt that ran but reported nothing (killed, timed out) is counted as `unmetered`, not priced. `total_cost_usd` is the CLI's own figure; on a subscription login it is an equivalent API price, not a bill.

## Why a lane failed, and the fallback lane

Every failed attempt's output tail is classified (`classifyFailure`, `src/lane-failure.ts`): `usage-limit` (usage limit / out of credits / quota), `auth` (not logged in, expired token), `bad-model` (model unknown or not allowed on this account) are **permanent for that lane** — the same call cannot succeed, so the lane is **not retried**; `transient` (429, overloaded, 5xx, network) and `unknown` are retried as before. The class is on `FleetStepAttempt.failure`, in the attempt log and in the step's reason (`exit 1 [bad-model]`). The same class is recorded on `todo --run`'s `WorkflowStepRan` (`failure`, `duration_ms`) and the Fleet page outcome.

A step (or the plan, `"fallbacks": { "claude": "codex" }`) may name a **fallback lane**: when the lane is unavailable (logged out, binary missing) or fails with a permanent class, the step runs once on the fallback lane — same worktree, local gate and availability probe repeated for the new lane, one hop (no chains), `FleetStepFallback` receipt (`from`, `to`, `kind`), `requestedLane` in `state.json`. A fallback that fails too ends the step `failed`. Nothing falls back on a timeout, a gate refusal, or the run budget. A fallback moves the prompt to **another provider**: name only lanes whose data policy you accept.

Unrecognised output keeps the old behaviour; the phrases are matched conservatively (codex's "model is not supported" text was captured live; the claude and limit phrases are not all live-verified).

## What it does not do

No scheduler, no merge, no remote install (an ssh lane needs whatever it runs on the remote host already there). `opengate todo --run` is the workflow-bound runner (quota guard, resumable); this is the lighter one for "fan this plan out and show me".
