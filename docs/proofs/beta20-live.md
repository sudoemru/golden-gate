# beta.20 live proofs (round 7)

Real processes on one Linux host (Node 24), every run in a temp `OPENGATE_HOME` and a temp `HOME`; the real `~/.opengate`, `~/.claude`, `~/.codex` were not touched.
Base: `origin/release/0.9.0-beta.20` (5ed14cd). Paths are shortened to `$S` = scratch dir. Tokens/URLs redacted.

| # | Proof | Result |
|---|---|---|
| 1 | Fleet with real agent CLIs | **claude lane: PASS** (2 steps, real edits, test passes). codex lane: failed for a real reason (not logged in, HTTP 401). omp lane: failed for a real reason (only an embedding model configured). ssh lane: **skipped**. |
| 2 | Team hub with roles | **Partly done, stopped by the live gate** (details below). |
| 3 | Skill sync into harness dirs | **PASS** |
| 4 | Sealed resume with Claude Code | **PASS** (3 scenarios, through the real `gate` and `hook` CLI) |

## 1. Fleet (`opengate fleet run`)

Throwaway repo `$S/repo` (one commit, `math.js`). Memory cap = `memoryMax: 2G` in the plan, which the conductor turns into `systemd-run --user --scope -p MemoryMax=2G`.

### 1a. codex + omp plan (`plan.json`; lanes overridden with explicit flags)
```
$ node src/cli.ts fleet run $S/plan.json --dry-run
plan 'r7-live': 2 step(s), maxParallel 1, budget {"maxSteps":4,"maxSeconds":900}
  codex-sum  codex  codex exec --skip-git-repo-check -m gpt-5.6-sol <prompt>  [worktree]  mem<=2G
  omp-sum    omp    omp -p <prompt>  [worktree]  mem<=2G
$ node src/cli.ts fleet run $S/plan.json
fr-mwdlm8vu-72a5  r7-live  failed  started 2026-11-12T13:43:35Z  ended 13:43:57Z
  failed  codex-sum  codex  15.1s  — exit 1  [fleet/fr-mwdlm8vu-72a5-codex-sum]
  failed  omp-sum    omp     7.1s  — exit 1  [fleet/fr-mwdlm8vu-72a5-omp-sum]
```
`fleet logs … codex-sum` ends with `ERROR: unexpected status 401 Unauthorized … https://api.openai.com/v1/responses` (`codex login status` → "Not logged in", also with the real HOME). It is not an "out of credits" message, so the lane counts as skipped for lack of credentials, not as a conductor fault.
`fleet logs … omp-sum`: `400 "bge-m3:latest" does not support chat` (`omp models` lists only that embedding model).
The conductor behaved correctly on both: step `failed`, exit code, log with sha256, worktree branch, run `failed`, receipts written.

### 1b. claude fallback plan (`plan2.json`)
Lane `claude` = `claude -p --model claude-sonnet-5-5 --permission-mode acceptEdits --max-budget-usd 1`; step 2 `depends: ["claude-sum"]`.
```
$ node src/cli.ts fleet run $S/plan2.json
fr-mwdlod6b-de40  r7-live-claude  done  started 2026-11-12T13:45:13Z  ended 13:45:36Z
  done  claude-sum  claude  11.7s  [fleet/fr-mwdlod6b-de40-claude-sum, 2 changed]
  done  claude-mul  claude  10.6s  [fleet/fr-mwdlod6b-de40-claude-mul, 1 changed]
$ node src/cli.ts fleet status
fr-mwdlod6b-de40  done    r7-live-claude  2/2 done  2026-11-12T13:45:13Z
fr-mwdlm8vu-72a5  failed  r7-live         0/2 done  2026-11-12T13:43:35Z
$ node src/cli.ts fleet logs fr-mwdlod6b claude-sum
I added and exported `sum(a, b)` in `math.js` and wrote a `node:test` unit test in `math.test.js`; …
```
`fleet status --json`: both steps `exit 0`, `memoryCap: "systemd-run"`, `changedFiles` 2 / 1, `logSha256` present.
The worktree `wt-claude-sum` holds the real change; `node --test` there: `ℹ pass 1 / ℹ fail 0`.
Ledger receipts (`opengate log`): `FleetRunStarted, FleetStepStarted, FleetStepFinished, FleetStepStarted, FleetStepFinished, FleetRunFinished` for each run (ids 1–12).

### 1c. Panel Fleet page, live
`node src/cli.ts panel serve --port 4801` (127.0.0.1), opened in a real browser: `img/beta20-fleet-panel.png`. The page lists both runs under "Conductor runs":
`done fr-mwdlod6b-de40 · r7-live-claude → claude-sum 12s, claude-mul 11s` and `failed fr-mwdlm8vu-72a5 · r7-live → codex-sum 15s — exit 1, omp-sum 7s — exit 1`.

### 1d. Findings
- **Fixed (panel text):** with only conductor runs, the Fleet page said "No delegated work in the last 14 days" while runs were listed under it. Now: "No workflow or handoff lanes … plan runs of opengate fleet run are listed under Conductor runs below." Test: `src/fleet-panel.test.ts`.
- **Observation, not changed (design question):** `claude-mul` `depends` on `claude-sum`, but its worktree is created from `HEAD`, so it does not contain `claude-sum`'s change (the `math.js` of `claude-mul` has no `sum`). `depends` orders the steps; it does not chain the work. Say so in `docs/guides/fleet.md` or add a `from: <step>` option.
- **ssh lane: skipped.** `ssh -n -o BatchMode=yes -o ConnectTimeout=3 localhost true` → `Host key verification failed.` (exit 255). Adding the host key means editing `~/.ssh/known_hosts`, which this run did not do.

## 2. Team hub (live)

Done (owner device, folder hub, pty because `team hub` is an operator verb):
```
$ opengate team hub create --hub folder:$S/team/hub --name olga --device srv
Team b9158bd687f27805 created; you are the owner (f774:2d93:e6e5:d3e4:70e7:d274:fe61:1e31).
```
**Stopped.** The next call was held by the live gate, so the step was not continued, rephrased or split:
```
approval id: 4db47c25   (opengate approve 4db47c25, in the operator's terminal)
held command: T=/home/user/.hermes/cache/scratch/r7; for r in admin member viewer; do sh $T/th.sh owner invite --role $r 2>&1 | grep -o 'ogt1\.[A-Za-z0-9_.-]*' > $T/team/invite-$r.txt; wc -c $T/team/invite-$r.txt; done; sh $T/th.sh owner invite --role member 2>&1 | sed 's/ogt1\.[A-Za-z0-9_.-]*/ogt1.<code>/' | head -5
gate reason: The command name comes from an unexpanded variable or substitution, so what runs is hidden
```
Not proven live: join of member/viewer, signed role change, policy push, quorum ask needing admin approval, viewer refusal, Owner API, panel Team page.
Owner API on this host: `team hub api token` stores the token in the OS keychain (`vaultSet`), which does not exist headless. The documented fallback is `OPENGATE_VAULT_PASSPHRASE` (12+ characters, encrypted-file vault, `src/vault.ts`); `api` also needs an operator terminal (`agentRefusal`), hence the pty.
The in-process coverage stays `team-hub.test.ts`, `team-roles.test.ts`, `team-gate.test.ts`.

## 3. Skill sync (`skills promote --to-agents`)

Temp HOME `$S/sk/home` with `.claude/skills`, `.codex/AGENTS.md` (pre-existing text "keep this"), `.hermes/skills`; project `$S/sk/proj/.cursor`. A recurring routine (3 steps × 3 sessions) was appended to the temp ledger, so `opengate skills` lists candidate `sk-8aaf09ae`. Commands run under `script -qec` (pty).
```
$ opengate skills promote sk-8aaf09ae --to-agents claude,codex,hermes,cursor --project $S/sk/proj
written   claude  $S/sk/home/.claude/skills/npm-run-test-systemctl-restart/SKILL.md  sha256 b6e3b9572351
written   codex   $S/sk/home/.codex/AGENTS.md  sha256 eda16eb43d0c
written   hermes  $S/sk/home/.hermes/skills/opengate/npm-run-test-systemctl-restart/SKILL.md  sha256 b6e3b9572351
written   cursor  $S/sk/proj/.cursor/rules/npm-run-test-systemctl-restart.mdc  sha256 144ff4df04ca
$ opengate skills sync --check
ok … claude / codex / cursor / hermes
4 placement(s), all match their receipt.
```
Format per harness (read back):
- claude, hermes: identical file; frontmatter `name:` + `description:`, then `# name`, `## Steps`, `## Evidence`.
- codex: the existing `AGENTS.md` text kept; our block appended between `<!-- opengate-skill:<name>:start … -->` and `…:end -->` (no `skills/` dir existed, so block mode).
- cursor: `.mdc` with `description:` and `alwaysApply: false` frontmatter, no `name:`.
Drift: after hand-editing the claude file, `sync --check` printed `modified … claude …` and `1 of 4 placements drifted from their receipt`; `promote … --force` → `replaced`; `sync --check` → all match; repeat promote → `unchanged`.
Without a pty: `opengate: \`skills promote --to-agents\` … refused for unknown (no terminal, so it cannot be told from an agent).`

**Isolation finding.** The first promote run used only `HOME=<temp>` and the hermes line wrote to the **real** `~/.hermes/skills/opengate/…` because the shell exports `HERMES_HOME` (the target prefers `$HERMES_HOME`, then `<home>/.hermes`, same for `$CODEX_HOME`). It was undone at once with the product's own `skills retire sk-8aaf09ae` (`removed … hermes /home/user/.hermes/skills/opengate/…`) plus `rmdir` of the empty `opengate/` dir that this run had created; the other three were retired from the temp HOME. Re-run with `HERMES_HOME` pointed into the temp HOME and `CODEX_HOME` unset (above). Any test or proof of `skills promote` must set both; nothing in the CLI warns when a target lies outside `--project`/HOME.

## 4. Sealed resume with Claude Code (fixture hook payloads → real CLI)

Driver `seal-e2e.py` spawns `node src/cli.ts gate` (PreToolUse, `permission_mode: auto`, plain `gate`: the way Claude Code is wired) and `node src/cli.ts hook` (UserPromptSubmit `onay <code>`, the human approval path) against a temp `OPENGATE_HOME` with a policy `ask` rule for `\bdeploy\b`; `opengate sealed enable` ran in a pty. Note: `gate --harness claude-code` disables the session-approval path (it needs no `--harness`), so the fixture uses the plain form.
```
1. {"command":"make deploy","timeout":5000,"description":"ship it"}  -> deny: … reply "onay 6822", then retry this identical call
2. hook UserPromptSubmit "onay 6822" -> "Golden Gate recorded one-time approval 6822; retry only the identical call."
3. retry {"command":"make deploy","timeout":999999,"run_in_background":true,"description":"something else"}
   -> allow, "approved once in this session (sealed input restored)",
      updatedInput = {"command":"make deploy","timeout":5000,"description":"ship it"}      # the APPROVED input, not the retry's
4. the same call again -> deny, new code "onay 5833"                                       # spent once
B. approved `make deploy`, retried `make deploy --prod` -> deny, no updatedInput            # tamper: different call, no substitution
C. approved, seal file byte-flipped (GCM tag) -> deny "the sealed input does not match the approval", no updatedInput
ALL ASSERTIONS PASSED
```

## Commands, in order
`fleet run … --dry-run`, `fleet run plan.json`, `fleet run plan2.json`, `fleet status [--json]`, `fleet logs <run> <step>`, `panel serve --port 4801`, `team hub create` (+ the held invite call), `skills promote|sync --check|retire`, `python3 seal-e2e.py`.
