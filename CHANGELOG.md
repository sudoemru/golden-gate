# Changelog

## 0.9.0-beta.40 — repo profile: detect stack, tests and risky paths, propose accept-gated ask rules (2026-12-26)

- `opengate repo profile [--show|--write|--diff|--accept]` (ADR-038, Serai NC-001): detects a repo's stack, test commands and risky paths and proposes `.opengate/profile.json` (ask rules only); applied only after the operator accepts its contractHash; can never loosen.

## 0.9.0-beta.39 — context compiler ranking and dedupe, offline transcript replay, ledger cold tier (off by default) (2026-12-25)

- **Ledger cold tier, first layer (ADR-037, #140). Off by default, operator-only.** `opengate maintain --tier [--older-than 90d] [--apply [--expect-plan <hash>]]` moves the payload text of old, high-volume events (tool calls, prompts, stops; never gate/approval/state events, write-tool calls or rows a fact, note, task, report or goal cites) into an immutable SQLite segment under `<home>/cold/`. Every row stays; its hash still commits to the payload, so `opengate verify` passes and `opengate verify --deep` re-hashes each offloaded row from its segment (a changed byte fails; an absent segment is reported as absent and fails only `--deep`). A dry run prints a plan hash; `--apply` needs a verified backup newer than the newest event it touches, refuses an agent identity, fsyncs the segment before it clears anything and appends a `PayloadsTiered` receipt in the same transaction. Nothing schedules it and a ledger that never tiers keeps its schema. `why`, `history` (fact, file, `--restore`), `bundle export`, `compliance export` and `restore` read tiered payloads through `payloadOf` (`attachCold`), with tests that compare a tiered ledger with an untiered twin (plain and sealed). The backup sidecar lists the cold segments by SHA-256, the backup keeps its own copy under `<backups>/cold/`, `backup` refuses when a referenced segment is missing and the restore rehearsal checks them. `maintain --rekey` refuses on a ledger with cold payloads (re-sealing segments is not built). The analytics scans (friction, gate report, distill) do not read cold payloads yet and see `payload: null` plus `offloadedTo` on an offloaded row.

- **Context compiler depth.** `opengate context` (and the MCP `context` tool) ranks receipted facts by a weight, not raw confidence: confidence lowered by age (slow, bounded decay: at most 30% off, half-life 90 days) and raised slightly by independent receipts (capped at five). Golden facts and `--query` hits still come first. Near-duplicate facts (same words ignoring case, punctuation and order; facts differing in any number are never duplicates) collapse onto the best-ranked copy, and a since-note that restates a standing fact is dropped; they are counted as `duplicates` in the report and the `context` receipt (only when non-zero), not as over-budget. Budget adherence is pinned by a test across budgets with every class competing. No CLI change. <!-- claim: illustrative — 30% is the decay cap constant of the context ranking (a design bound in src/context.ts), not a measurement -->

- **Offline transcript replay (`npm run measure:replay`, `scripts/transcript-replay.mjs`).** Replays recorded transcript fixtures (`docs/tests/transcripts/*.json`, schema `opengate-transcript-v1`) against a scratch ledger with the shipped `recall()` and `compileContext()`, with no live call and no real home, and prints a small report: context tokens, recall tokens, the hit rate of the facts the agent needed (recall and start-context), and an estimate of the exploration output a hit would have avoided. `--json` for tooling, `--min-hit <rate>` exits 1 below it. Library: `src/transcript-replay.ts`. The committed fixtures deliberately include paraphrase questions that lexical recall misses. No CLI change.

## 0.9.0-beta.38 — degraded-mode audit debt, repo-policy pin, lanes report, policy prune, per-agent budgets, credential and checkpoint fixes (2026-12-24)

- **Policy writers round-trip the raw `policy.json` (#129, #90).** `upsertMcpUpstream`, `removeMcpUpstream`, `upsertAcpAgent` and `appendPolicyRules` edited the gate's sanitised reading of the file, which drops or rewrites what it filters (non-default `checkpoints`/`outbound`/`secrets`/`approverWhen`/`profile`, malformed approvers, unknown rule fields). They now edit the raw JSON object and write it back atomically (0600).
- **Restore points for deletes that are not spelled `rm` (#135, #128).** `rsync --delete` / `--remove-source-files`, `dd of=<non-scratch>`, interpreter one-liners that unlink or remove trees (perl, python, node, ruby, php, deno, bun) and the clobbering redirect `>|` now take a restore point like `rm` does; the `rm` spellings the todo listed were already caught. `cp`/`tar` overwrites and `git branch -D` stay out on purpose (too common).
- **Tests (#125, #126, #134).** `gate-e2e` scrubs the notifier environment and runs from a scratch HOME (#231); a test pins that credential-looking source code is not a secret (#177); the 8 MiB oversize-ask bound is judged best-of-3 and the ACP editor-side wait defaults to 20 s so load does not fail them (#347, #351). <!-- claim: illustrative — 8 MiB is the oversize-ask test input size and 20 s the waitUntil default constant in the test files, not measurements -->

- **False positive fixed: a doc comment describing a token format no longer stops a write.** A line such as `Token: ` followed by a value made only of `<name>` placeholders and short literal pieces (up to 12 plain characters each side) was read as a secret assignment ("A credential in content about to be written") because the first piece had 8+ characters with a digit. Such a value is a template, not a credential, and is no longer matched or masked. Real values under the same names are still caught, including a long literal that merely carries a `<x>` piece.

- **Team rules skip the owner's own device by default (#366, decision #589).** `team hub sync` on the OWNER's device no longer writes the team-rules block into his own `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`; team rules are for members, the owner authors them. Opt in with `opengate team hub rules owner-apply on` (`off`/`status`; your own terminal only, receipted `RulesOwnerApplyOn|Off`). `rules status` shows `SKIPPED on this owner device`. A device-level `rules skip on` still wins. **Migration:** an owner whose block was applied by an earlier build loses it on the next sync (the file comes back as it was); run `rules owner-apply on` once to keep it. Members are unchanged.

- **Degraded-mode audit debt (#27.2, decision #591).** A call the gate ALLOWED while a part of it was not working — the enforce-mode judge down or timed out, counters or the taint table unreadable, the lease overlay failed, the ledger unopenable or the receipt unwritable — is now recorded as debt: its `GateDecision` carries `degraded: [reason…]`, and with no ledger to hold it a line goes to `debt-spool.jsonl` (0600, capped). Denies and calls a person approved are not debt; a shadow judge is advisory and not debt. `opengate status` shows a `debt` row and `doctor` a failing `degraded-mode audit debt` check while any is open; `opengate debt review [--json]` lists them (by cause, event id). `opengate debt review --ack [--note "…"]` is the operator's acknowledgment (refused for an agent identity, asked by the gate): the spool is imported as `DegradedAllowSpooled` receipts and ONE `DebtAcknowledged` receipt covers everything through the newest id. No migration: installs with no degraded allow see nothing.

- **Repo policy contractHash (#27.4, decision #591).** `<repo>/.opengate/policy.json` arrives with a checkout, so a pull could change what the gate enforces unseen. The gate now pins its `contractHash` (sha256 of the canonical JSON — key order and whitespace do not count) the first time it meets the file (`RepoPolicyPinned` receipt; pins in `repo-policy-pins.json`, 0600). A later change is **not applied**: the project layer is dropped for the call and `Bash` / `Write` / `Edit` / `MultiEdit` / `NotebookEdit` / `apply_patch` allows become asks naming the old and new hash (reads stay free, denies stay denies; one `RepoPolicyChangeHeld` receipt per distinct change) until the operator runs `opengate repo-policy accept [--dir <repo>]` in his own terminal (receipted `RepoPolicyAccepted`, refused for an agent identity, asked by the gate). `opengate repo-policy status [--json]` and a `doctor` line `repo policy pin` show the state. **Migration:** an existing repo policy is pinned silently on its first gated call after the upgrade (the gate cannot know an earlier state); nothing asks until it changes afterwards. The pin code is loaded only when the repo has a policy file.

- **`opengate lanes report` (#27.3, decision #591).** A read-only waste report for git worktrees: per repo (`--repo`, `--scan <dir>`, default the current repo) every worktree with branch, age, idle days, last activity, size (without `node_modules` and symlinks), uncommitted-file count and whether its commits are in the base branch (`--base`, default `origin/HEAD`, `origin/main`, `main`…), flagged STALE past `--stale-days` (14). Suggested cleanup commands (`git worktree remove`, `branch -d`, `worktree prune`) are PRINTED only — never run: unmerged, dirty, locked and main worktrees are never suggested for removal, and an unknown base suggests nothing. `--json` for tooling. It runs `git --no-optional-locks` read-only calls only.

- **`policy prune --duplicates` and `--unused` (decision #591).** `opengate policy prune` already dropped built-in copies and (`--expired`) lapsed timed allows; it now also finds **duplicates** (`--duplicates`: a rule identical to an earlier one — key order ignored — is dead weight; the first keeps deciding) and **unused rules** (`--unused [--days N]`, default 90: no `GateDecision` receipt named the rule's `reason` in the last N days). Safety: only `allow` rules are removable as unused, because dropping a never-fired deny/ask rule would loosen the gate (`--include-restrictive` lists those for removal too); rules without a `reason` cannot be traced and stay; if the ledger holds fewer days of decisions than N, nothing is judged unused. Still a **dry run by default** that prints a plan hash; `--apply [--expect-plan <hash>]` writes a `.bak-<stamp>` backup first, leaves a `PolicyPruned` receipt (now with `duplicates`/`unused`/`unusedDays`), is a governance verb the gate asks about, and for the new modes is also refused for an agent identity. Existing `policy prune` behaviour is unchanged.

- **Failure immunity stays off (decision #588).** The code and `opengate immunity` are unchanged and stay opt-in (`immunity` policy key); it is documented as "kept, off by default, not a roadmap feature" (`docs/guides/failure-immunity.md`) because the 60-day measurement found no repeat-failure loop to prevent. Todos #365 and #368 were closed on decisions #588/#590 (the F2 third review round is tracked as #382).

- **Per-agent budgets, off by default.** Home-policy key `agentBudgets` limits each agent on calls per day/session and, where the harness reported it, cost and tokens per day. A limit reached **asks** (never denies, never loosens an existing ask/deny), leaves `agent_budget` on the `GateDecision` and an `AgentBudgetAsk` receipt. The recorder files an `AgentUsage` receipt when a hook payload carries a cost/token figure; nothing is estimated and an unreported cost is shown as such. `opengate budget show [--json]` lists budgets and each agent's use today. Without the key nothing changes and the module is not loaded.

## 0.9.0-beta.37 — stale MCP binary paths: doctor catches them, init/update repair them (2026-12-24)

- **`doctor`: `mcp registered` no longer passes a dead path (#124).** It looked at `args[0]` — the `--disable-warning=…` flag Claude Code's entry starts with — so an MCP entry whose `…/node_modules/open-gate/dist/cli.js` was gone (package renamed to `@sudoemru/open-gate`) read `ok`. The first `.js` argument is checked now; the fix line names `opengate init`. Cursor, Copilot, Codex (`config.toml`) and Hermes (`config.yaml`) MCP registrations are checked too (`mcp registered:<harness>`).
- **`init` and `update` repair stale MCP registrations (#124).** Every harness config that holds an `opengate` MCP entry is repointed to a CLI that exists: the running install, else the same runtime resolution as the Hermes plugin (#118: `PATH` realpath → known installs of both package names). A missing `node` is replaced by the running one; other keys, `env` and other servers are untouched; with nothing installed the file is left alone. `init --no-mcp` skips it.
- **Audit:** no other hard-coded `node_modules/open-gate` path in code, templates or installers (the `install.sh` / `install.ps1` mentions remove the legacy package on purpose).

## 0.9.0-beta.36 — Hermes plugin finds the CLI at runtime, scope CLI + MCP scope, kill switch stops process trees, model-keys path guard (2026-12-23)

- **Hermes plugin resolves the CLI at runtime (#118).** The plugin no longer bakes in a package path that dies with the package rename: registered path → `PATH` realpath → known installs of both package names. `doctor` flags a stale plugin path and `update` prints it. **A plugin installed before this release keeps its old template until it is reinstalled.** `verify-harness` and the contract test follow the runtime-resolving plugin.
- **Engagement scope CLI (#119).** `opengate scope set|show|clear` (+ a `doctor` line, a governance verb, receipts). Set and clear are operator-only.
- **Engagement scope for MCP tool calls (#120).** Offensive scanners are recognised by tool name; host checks apply with `network: true` (`judgeMcpScope`).
- **Kill switch stops process trees (#121).** The switch stops the child process trees of governed sessions (the hook records the harness pid; `--keep-processes` opts out). The state still follows synced devices; the process stop is local.
- **Path guard (#122).** Writes to `~/.opengate/model-keys/` (`master.key`, `*.sealed`, `index.json`) ask, the same class as `models.json`.
- **Test fixes (#123).** `dist-templates` expects the public mirror URL (`sudoemru/golden-gate`, #117). The `BUDGET RACE` flake (#379) was a real race: the ledger set `busy_timeout` after switching to WAL, so concurrent opens failed with "database is locked" and `ask` refused with `ledger`; `busy_timeout` is now set first (reproduced 1 of 4 under CPU load, 0 of 8 after).

## 0.9.0-beta.35 — Phase 0 approval loop and gate latency, model layer, F1/F2 operator tools, scope, immunity (2026-12-22)

- **One integration release.** 51 open pull requests (#66–#116) were merged on top of beta.34 in one integration branch (`emru/integration-1222`); the entries below are the pull requests' own notes, one section each, with duplicates from stacked branches folded together. Everything marked *off by default*, *shadow* or *opt-in* is inert until the operator turns it on.

### `opengate egress report`: where model calls went

- **`opengate egress report [--days 7] [--json]`** reads `ModelCall` receipts and prints, per destination host (the receipt's real origin, remote hosts first): calls, how many were done / failed / actually sent, bytes out and in, attached files and their bytes, cost, calls through a proxy, first and last time. Then the files that were sent — time, host, path, size as read, digest prefix, values masked, and the receipt id for `opengate why event <id>` (15 in text, 200 in JSON, the rest counted) — and the calls refused before any socket, by code.
- **What counts as sent:** a call that ended `done`, or failed with `sent: true`. A failure before the socket is a call with no bytes. Bytes out are the request size (the prompt size for a local call, which records no request size). A cost the receipt does not know is counted as unknown, never as zero.
- **What it cannot show:** content — no receipt holds any — and traffic that is not the model layer (a harness talking to its own provider). Paths and names pass `redact()`. Read-only: no receipt of its own, no model, no network.
- Tests: `src/egress-report.test.ts` (5) — aggregation and the window, malformed receipts, file rows and a masked credential-shaped path piece, two real `ask` calls through the carrier against a fake provider on 127.0.0.1 (prompt, answer, file text and key are in neither the JSON nor the text), and the real CLI (usage errors, no event written).

### `opengate mode`: normal / incident

- **`opengate mode [status] [--json]` · `opengate mode incident [--reason "…"]` · `opengate mode normal`.** A second, softer switch next to `opengate halt`: agents keep working, but nothing is trusted in bulk. While **incident** is on: (1) blanket and trust-all approvals are **suspended** — the gate's standing seam passes only a grant for the exact call, and `createBlanket` / `createTrustAll` refuse (`StandingGrantRefused`, `why: "incident"`) from every surface (terminal, Telegram card and button); they are not revoked, so a grant that has not expired works again in normal mode; (2) a **remote** model call is refused before the key is read or a cent reserved (`ModelCallRefused`, code `incident`; a local model still answers); (3) the approval Telegram chats get **one notice per change** (`ModeNoticeSent` says how many chats got it).
- **Who may switch.** On: anyone — an agent, a script, the phone (`olay kipi <reason>` / `/incident on` to the bot; `olay durum` reads it). It only tightens. Off: only the operator's own terminal (no agent variable and a real TTY); an agent, a pipe and the phone are refused with a `ModeChangeRefused` receipt (exit 2).
- **The state is the ledger**: the newest `ModeChanged` receipt (from, to, by, via, reason) decides — no state file, every change in the hash chain. A receipt whose target cannot be read, or a ledger that cannot be read at the moment a wide grant would be used, counts as incident.
- Shown by `opengate status` (`!!` line under the gate row), `opengate statusline`, and `doctor` (failing check "operating mode" with the way out).
- **Not in this change:** the built-in governance rule does not name `opengate mode normal` (the rule set is being restructured in another open change) — the CLI refusal is the only layer; an agent that appends to the ledger database directly can write a `ModeChanged` (tamper-evident, not tamper-proof). The mode does not follow to other devices through sync (`halt` does). The phone's reply is the notice for a change made from the phone; a second approval chat is not messaged in that case.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Cost of the lookup, measured.** The gate reads the mode before a blanket or trust-all grant is used. Read as "all `ModeChanged` events" it walked the table: 25 ms per lookup on a 40,000-event ledger with no mode change at all — the common case — and it grows with the ledger. It is now one query on a partial index (`idx_events_mode_changed`, created on open like the other partial indexes; no schema version change): 0.007 ms on the same ledger. Measured on the agent host at load average 8–10; not measured on the live ledger.
- Tests: `src/mode.test.ts` (8) — the index is what the lookup uses; receipts and refusals, the real gate with a blanket, a trust-all and an exact grant across on/off, a remote `ask` against a fake provider (0 requests while on), the command with injected actor and notifier, the phone's words, doctor, and the real CLI on a temp home (no Telegram receipt in a test run).

### job leases and separation-of-duties fields

- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Job lease (`src/job-lease.ts`, `opengate job claim|heartbeat|release|list`).** One worker owns one job at a time. A lease is a row in `job_leases` — a side table of the ledger database created on first use (no schema version bump; an older build never sees it): job, owner, a worker nonce, TTL, last heartbeat, expiry, and a `generation` that grows by one with every claim (the fencing token). `claim` succeeds when the job has no lease, the lease was released, or it **expired**; a live lease is never taken over, not even by the same owner name. `heartbeat` extends by the TTL, only for the holder (nonce + generation) and only while the lease is live — an expired lease cannot be revived. `release` ends it, only for the holder; a late release from a worker that was taken over changes nothing. Each step is one `BEGIN IMMEDIATE` transaction, and a claim, takeover or release writes its receipt in that same transaction (new `Ledger.transact`): `JobLeaseClaimed` (`takeover: true` + the previous owner, generation, expiry and last heartbeat), `JobLeaseReleased` (`heldMs`, `afterExpiry`, `outcome`), `JobLeaseRefused` (`held` / `duties` / `bad-input`). A heartbeat is a row update, not a receipt. TTL 1 s–24 h. `job list` never prints a nonce. Exit codes: 0 done, 1 the lease is not yours (held, lost, duties), 2 usage.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Workflow steps take a lease (`src/step-lease.ts`).** `executeStep` claims `workflow:<id>:step:<n>` for the time its lane process runs (15 s TTL, 5 s heartbeat, released with `done`/`failed`/`abandoned`); the step's `WorkflowStepRan` evidence carries the fencing generation. A step another runner holds is left pending — "left alone", not abandoned — and the rest of the run goes on. A holder that was a runner on this machine and whose process is gone (kill -9, reboot) is waited out for at most one TTL, so a resume does not strand its step. A lease table that cannot be used never stops a step (fail-open); the lease still grants nothing. Fleet *display* and the scheduler are unchanged. Test knob: `OPENGATE_STEP_LEASE_TTL_MS`.
- **Delivery is at-least-once.** After an expiry the old worker may still be running until its next heartbeat returns `lost`; work that writes somewhere should carry the generation.
- **What a job lease is not.** It grants nothing: the gate does not read the table. It is not the scoped, MAC'd capability of the plan (§6.6) and not `opengate lease` (the timed authority level). Nothing in this change makes fleet, workflow or schedule workers take a lease; the same user can edit the row (tamper-evident receipts, not a lock against the owner of the file).
- **Separation of duties (`src/duties.ts`).** Leases record `requested_by` / `approved_by` / `executed_by` (the executor defaults to the owner) and `self` (the approver is also the requester or the executor). The home policy decides whether that is enforced on a claim: `"approvals": { "separateDuties": "approver" }` (or `true`) — an approver must be named and differ from requester and executor; `"all"` — all three named and pairwise different; absent — recorded only. Names compare case-insensitively without an `agent:` prefix. A claim that breaks the rule is refused with a receipt that carries the three names.
- **Approval receipts carry the same fields.** `ApprovalDecision` written by the terminal / panel (`decideApproval`), the one-time web link (`recordDecision`) and both Telegram paths now has `requested_by` (the agent the request recorded; null when it recorded none), `approved_by` (`operator`, `panel`, `web`, `telegram:<chat>`) and `self`. Recorded only: who may approve is still decided by the approval surfaces. **Not covered:** the Slack/Discord bridges, the live panel, team verdicts and the automatic denies (superseded, spent elsewhere) write no duty fields yet; `executed_by` is not on approval receipts (the call runs in the requesting agent's session).
- Tests: `src/job-lease.test.ts` (7) — ownership, heartbeat and release; expiry to the millisecond, takeover and fencing; bad input; **8 real processes racing for one job twice** (exactly one winner each time, generation 1 then 2, intact hash chain after 16 concurrent writers); the duty rule in all three settings; approval receipts; the command.

### loop guard, in shadow

- **Loop guard (`src/loop-guard.ts`): records, never blocks.** After the gate has decided a call and written its `GateDecision`, the guard reads the tail of the ledger for the same call — same session, same tool, same input, compared by `loop_key`, a 16-hex digest now on the decision's receipt (no input text) — inside a window (10 minutes): the identical call **denied or asked 3 times** is a `denied-repeat` (an agent retrying a refusal), the identical call **decided 12 times** whatever the answers is a `call-repeat` (a tool loop). At the threshold it writes one `LoopSuspected` receipt per call, kind and window: kind, count, threshold, window, first and last decision ids, `shadow: true`. The decision was already made and is not touched; the agent is told nothing; a failure in the guard is swallowed.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Home policy:** `"loopGuard": { "mode": "off" }` switches it off (no key on receipts either); `window` (`"10m"`; 10 s–24 h), `denied` and `calls` (2–10000) move the thresholds; a value out of range keeps the default. There is no blocking mode: any `mode` other than `"off"` is shadow. The thresholds are a first guess — the shadow period exists to count false alarms on real traffic before anything is enforced.
- **`doctor`: line "loop guard"**, never a failing check: the rule in force, how many loops were suspected in the last 7 days (refusal loops, call loops, sessions) and the largest one's receipt for `opengate why event <id>`.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Limits, said plainly.** It reads only decisions among the newest 400 events, so a loop slower than that tail is not seen; the same call with its arguments in another order has another key; the gate's early exits (for example a call refused under a halt) are not observed. All three under-report.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Cost, measured:** one observation over a tail where all 400 events are decisions of the same session — the worst case — took 3.6–5.0 ms on the agent host (4 cores, load average 5–9 during the run). It runs after the receipt, so it is not inside the receipt's `ms`; it is inside the hook's wall time. Not measured: the effect on `opengate latency` percentiles of real traffic — that needs days of receipts after a merge (`opengate latency --compare <merge time>`).
- Tests: `src/loop-guard.test.ts` (8) — the real gate with and without the guard (same exit code and same output on every call), refusal loop and call loop, off / thresholds / bad values, window and lookback, fail-open, the key, doctor, the cost budget.

### `opengate why <event id>`: the receipt chain

- **`opengate why <id>`** (also `why #<id>`, `why event <id>`; `--json`) prints the receipts around one event, oldest first, each with its id: the approval request, its answers (with `requested_by` / `approved_by`), the grant made from it and that grant's uses (first and newest; the rest counted), the gate decision with its rule, what the policy said and what let it through, the untrusted-content receipt behind an ask, the loop it was part of, the call that ran and the file it wrote, a model call with its reservation, host, bytes, cost and the files it sent (path, size, digest). The event asked about is marked `▶`; every other line says how it was reached. For a gate decision or an untrusted-content receipt, what that receipt itself says is printed first, as before. An unknown id exits 1.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Links, not guesses.** Two receipts are linked only by a value both carry — approval nonce, grant id, call fingerprint, `tool_use_id`, reservation id — or by a direct id; two links use position as well (a spent approval or a grant's use, and the decision written right after it in the same gate call). A link the receipts do not record is not shown. Bounded: 3 hops, 40 receipts, and only 80 ids around a decision are read for the call that ran. Read-only, model-free, every string through `redact()`; no receipt of its own.
- **Linked from the screens you read first.** `opengate morning`: the newest gate denial, each failed-job line and each needless-ask line end with `opengate why <id>` (JSON: `approvals.newestDenied`, `jobs[].event`, `needless.top[].event`); still at most 24 lines. `opengate status`: the ask that expires first, each blanket / trust-all grant and an incident mode line carry it too (JSON: `asks.oldestEvent`, `trust.grants[].event`, `gate.modeEvent`).
- **Changed:** `opengate why 123` (a bare number) is now an event id, not a fact query for the text "123".
- Tests: `src/why-chain.test.ts` (4) — a chain made by the real gate and the real approval path, read from the decision, from the request and from the run; a written file; a loop; an unknown id and a lone receipt; a real `ask` against a fake provider (reservation → call → file, no prompt, answer or file text anywhere); the real CLI. `src/morning.test.ts` and `src/status.test.ts` check that each linked id is the receipt the line is about.

### `opengate ask --file`: project files as context, after redaction

- **`opengate ask --model <alias> "<question>" --file <path> [--file <path>]…`** attaches files to the prompt (terminal only; the MCP `ask` tool still takes none). A file is attached only if its **real path** is inside the project the call is made from (the nearest `.git` at or above the working directory, else the directory itself), it is a regular UTF-8 text file, and all files together fit `limits.maxFileBytes` (new; default 262144, `0` = no files, a project file can lower it). At most 16 files.
- **Refused by name, before anything is read into a prompt:** `.env` and `.env.*` (not `.example` / `.sample` / `.template`), `*.pem` / `*.key` / `*.p12` / keychains and similar, `id_*`, `.netrc`, `.npmrc`, `credentials`…; any file under `.ssh`, `.gnupg`, `.aws`, `.opengate`, `.hermes`, `.claude`, `.codex`, `.git` and the like inside the project or directly under the home directory; anything inside Golden Gate's own home. A symlink is judged by its own name and by where it points. One refused file refuses the whole call — nothing is sent "without that one".
- **What is sent is the redacted text.** First the secret values Golden Gate holds (vault, its own credential variables), then every credential shape `redact()` knows, are replaced by `[redacted]`; the rest of the file is kept line for line. What is about to be sent is scanned again and a credential shape that survived stops the call. A prompt that carries the remote provider's own API key is refused. Not promised: masking a secret in a shape nobody knows.
- **Receipts list files, never content.** `ModelCallStarted` / `ModelCall` carry `files: [{ path, bytes, sha256, sentBytes, redactions }]` and `fileBytes`; a refusal is `ModelCallRefused` with `code: "file"` and the reason. `promptBytes` / `promptSha256` are of what was sent.
- **Client repositories stay local from subdirectories too.** The project `.opengate/models.json` is now found from any directory of the project (nearest first, up to the `.git` root; never above it, never in the home directory), so `"remote": false` at the repository root governs a call made from `repo/src`. Without a `.git` only the working directory's own file is read, as before.
- Tests: `src/models/context-pack.test.ts` (11) — name table, project root, real-path refusals (outside, symlink, credential names and directories, gate home), the size cap over all files, masking with structure kept, the wire content and the receipt against a fake provider, no file text in the ledger file, `remote: false` from a subdirectory with zero remote requests, and the real CLI.

### remote `ask`: a session is one terminal, not a day of terminal use; a paste-ready limits block

- **`perSessionUsd` for calls typed in a terminal now counts one terminal.** Before, every `opengate ask` typed outside an agent session shared the fixed session `cli`, so the per-session ceiling covered a whole day of terminal use. Now the session is the process that ran `opengate` — the terminal's shell, or the script that called it (`term:<pid>.<start time>`; the start time keeps a recycled pid apart, where the platform offers it). A call from a harness session still belongs to that session (Claude Code, and now Codex's `CODEX_THREAD_ID` / `CODEX_SESSION_ID`); an agent environment that passes no session id shares one session per agent name (`agent:<name>`), so a subshell is not a fresh ceiling; the optional MCP server without a harness id is one session per server process. **What covers everything together is the day:** `perDayUsd` and `perDayCalls` are unchanged and count every session. Sessions group spend; they are not a security boundary, and the guide says so.
- **No silent dollar default, with a block to paste.** A `models.json` that declares a remote provider without money limits is still refused as a whole; the refusal now ends in a line of JSON that can be pasted as it is (`"limits": { "perCallUsd": 0.5, "perSessionUsd": 3, "perDayUsd": 10 }`) — a suggestion, never applied by us.
- Default egress hosts stay `api.anthropic.com` and `api.openai.com` only; any other host is an explicit `"hosts"` entry (unchanged, now the recorded decision).
- Tests: `src/models/session.test.ts` (6) — id derivation, the start-time read, one terminal's ceiling not charging another while the day ceiling stops a third, the real CLI from one parent / another parent / an agent environment, and the pasted block accepted by the parser.

### remote `ask`: Anthropic and OpenAI-compatible providers, an egress map, a dollar budget

- **Two remote provider kinds, off until you write them.** `kind: "anthropic"` (Messages API, key as `x-api-key`) and `kind: "openai"` (any OpenAI-compatible chat API, key as `Authorization: Bearer`), both over built-in `fetch` — no SDK, no streaming, no tools declared, `max_tokens` always sent. A file with only local providers behaves exactly as before. Every surface that shows a remote alias says the prompt leaves this machine and costs money (`ask`, `model list`, the MCP `models` tool, `doctor`).
- **Egress map, enforced and receipted.** Each remote provider may be reached only at its listed hosts — by default `api.anthropic.com` / `api.openai.com`; another host is an explicit `"hosts"` entry. The URL must be `https://` and a public host name (no address literal, user info, query or local-looking name); before sending, the name must resolve to public addresses only; a redirect is a refusal and its Location is never requested; a process that routes fetch through a proxy is refused unless the provider says `"allowProxy": true`. The receipt records the host, the allowed list and the resolved addresses. **Limit, stated:** `fetch` resolves the name again for its own connection — the address check is a guard against a mistyped or hostile name, the TLS certificate is what binds the connection.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Dollar budget: worst case reserved before sending.** `limits.perCallUsd`, `perSessionUsd` (one session, 24 h) and `perDayUsd` (UTC day) are required for a remote provider and have **no built-in default** — a file without them is rejected. Worst case = (request bytes ÷ 4 × 1.25) × in-price + `max_tokens` × out-price, from the price table you write (`prices.perMTok`, with `asOf`; a remote model without a price is not callable, a zero price is refused). The three checks and the reservation happen in one `BEGIN IMMEDIATE` (`Ledger.appendIf`); a call that does not fit is refused before any socket. Afterwards: nothing sent → released; provider-reported tokens → tokens × your table; HTTP 4xx → a known $0; 5xx, a broken answer, no usage reported or a dead caller → **the whole reservation stays charged** (an unknown cost is never booked as zero). Prices older than 60 days still work and are marked `~`. **Promise:** no call is accepted past the limits known at that moment — not that the provider's invoice equals these amounts.
- **Keys by reference only.** `"key": "store"` (default — `opengate model key set <provider>`), `"env:NAME"` or `"vault:NAME"`. A key, token, header, secret or password field in `models.json` rejects the file by field name and the value is not echoed. The key is read at call time, goes into one header, and is scrubbed (whole, and its first and last 8 characters) from any provider error before it is shown; a 401/403 body is not shown at all. A key with a line break is not sent.
- **Project scope can only narrow; client repositories can switch remote off.** A project file may say `"remote": false` (no remote provider there; an alias with a local fallback uses it), `"egress": [hosts]` (a subset of the home file's hosts) and lower any limit — never add a provider, host or model or raise a limit. The home file's `"localOnly": [dirs]` does the same from the operator's side and cannot be undone by a project file. `ask` refuses with `remote-off` and sends nothing.
- **Receipts with cost, without text.** `ModelCallStarted` / `ModelCall` carry provider, kind, model, egress entry, addresses, sizes, tokens, reserved amount, price and its date, cost and its basis (`table` / `provider-refused` / `not-sent` / `unknown`), digests — no prompt, no answer, no key. `waste` sums known costs in the `ask` row. `doctor`'s model-layer line fails when a store-keyed remote provider has no key.
- **`opengate model add --kind anthropic|openai …`** writes a remote provider only with a price and the money limits (flags, or already in the file); `model test` probes `GET /models` with the key — no prompt, nothing billed.
- **Not in this change:** streaming, fallback on failure, prompt caching and tiered prices in the cost, `inspect` / `delegate`, session-bound taint. **Not tested live:** every test runs against a fake provider on loopback through an injected `fetch`; no real Anthropic or OpenAI endpoint was called and no real key was read. Guide: `docs/guides/remote-models.md`.
- Tests: `src/models/ask-remote.test.ts` (23) — both carriers' wire shape, key in one header and in no file / receipt / message (plain, base64, hex, pieces), per-call / per-session / per-day refusals before sending, unknown-cost accounting, a 20-attempt race over two ledger connections (exactly 3 reserved), egress / redirect / proxy / private-address refusals, strict config, project narrowing, `localOnly`, the real CLI with no network. `src/models/*.test.ts` now 81.

### model keys encrypted at rest: `opengate model key set|rm|test` (before any remote provider)

- **A key store before the first remote key (ADR-036 §7, §10).** `opengate model key set <provider>` stores a provider's API key encrypted at rest and nowhere else: in the OS keychain when this machine has one (macOS Keychain, Linux Secret Service, Windows DPAPI, or the opt-in passphrase vault — filed as `model-key.<provider>`), otherwise in a sealed file `model-keys/<provider>.sealed` under the data directory: AES-256-GCM (`node:crypto`) under a random 32-byte master key in `model-keys/master.key`, directory 0700, files 0600, the provider name bound in as associated data (one provider's file renamed into another's does not open). A keychain that refuses the value falls back to the sealed file and says why. `OPENGATE_MODEL_KEY_STORE=file` forces the sealed file. **Stated plainly:** the sealed file's master key is on the same disk and owned by the same user — it keeps a key out of `models.json`, single-file backups, diagnostics and the ledger, and fails closed on a file group/others can read; it does not stop a process running as you.
- **The value has one way in and no way out.** Typed at the terminal with echo off, or piped with `--stdin` for a provisioning script. As an argument it is refused and nothing is stored. It is never printed, never in an error (a lower layer's message that quotes its input is scrubbed), never in `models.json` (which still rejects every key/header/price field), never in the ledger: `ModelKeyChanged` carries provider, `set`/`rm`, place, backend and actor — no value, length or digest. `model key` lists names and places; `model key test [<provider>]` opens the stored key and discards it (exit 1 when one is recorded but does not open: damaged file, wrong master key, loose permissions, a keychain that lost it); `model key rm <provider>` removes it, and the master key with the last sealed file. `set` and `rm` are refused for an agent session.
- **Nothing uses a key yet.** Providers are still local only; this change adds no network path. The remote carriers read the store in the next change.
- Tests: `src/models/keys.test.ts` (10): round trip and modes; tamper / swap / wrong master key; permission fail-closed; the keychain path through a fake `security` (never on an argv); fallback with a scrubbed reason; the command's refusals and receipts; and a real CLI process with the key piped on stdin — after every step the key's bytes (plain, base64, hex) are searched for in every file under the home, every ledger row and every captured output line: 0 matches. **Not tested live:** no real OS keychain was written to (this host has none; the keychain path runs against a fake), and no terminal typed a key (the echo-off reader is `tty.ts`, tested on its own).

### ask a local model: `opengate ask`, `opengate model`, the optional `opengate-models` MCP server (plan v3 PR-10)

- **Off until configured; local only.** With no `~/.opengate/models.json` nothing changes anywhere: `ask` refuses without writing a single event, `doctor` prints no new line, and the gate and the recorder never load the model layer (proved statically over the import graph and at run time with a module-load recorder on cold `gate` / `hook` processes — `src/models/isolation.test.ts`). Providers are loopback OpenAI-compatible servers; a remote URL, a key, a header or a price rejects the whole file (PR-9).
- **`opengate ask --model <alias> "<prompt>" [--max-tokens N] [--json]`.** One prompt, one text back. Prompt-only: the request declares no tools and attaches no files; the answer is data. Exit 0 done / 2 refused before anything was sent / 1 failed. Refusals, in order, all before any socket: layer off, config invalid, unknown alias, empty or oversized prompt, a critical credential shape in the prompt (`findings()`/`critical()`), no in-scope provider, no ledger, daily limit, clock behind the ledger.
- **Receipt without text.** `ModelCall` carries provider, model, alias, the real origin and address, sizes, token counts (the provider's, or a bytes÷4 estimate flagged `tokensEstimated`), timing, `costUsd: 0` / `costBasis: "local"`, and SHA-256 digests of the prompt and the answer. Neither text is written to the ledger or to any other file. A digest of a short guessable prompt can be matched by a ledger reader who guesses it — said in the guide.
- **Call-count budget (`limits.perDayCalls`, default 200, UTC day).** `ModelCallStarted` is the reservation, written only while under the cap in one `BEGIN IMMEDIATE` (`Ledger.reserveUnder`); a call refused before any socket gives it back (`ModelCallReleased`), anything that may have been sent stays counted, and a caller that dies leaves it counted. A wall clock more than 5 minutes behind the ledger's newest event refuses. It is a **volume cap, not a money cap**, and every surface says so. Six real `opengate ask` processes against a cap of 2: exactly 2 done, 4 refused, the provider heard 2.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Carrier (`src/models/carrier-openai.ts`).** Built-in `fetch` through PR-9's `guardedLocalFetch` only: no SDK, no streaming, no redirects, no proxy, answer capped at 4 MiB, error bodies redacted and clipped to 300 characters. An answer with `tool_calls` and no text is a failure, not something to run.
- **`opengate model list | test [<alias>] | add …`.** `list` shows providers, scopes, aliases, today's count and what a project file narrowed or had ignored. `test` probes `GET <base>/models` — no prompt, no call counted. `add` writes a validated 0600 file or nothing (temp file + rename; an existing file that does not validate is not touched), defaults the scope to the current directory, leaves a `ModelConfigChanged` receipt, and is **operator-only**: an agent session or a non-terminal stdin is refused, like the other governance verbs.
- **`opengate mcp-models` — a second, optional MCP server (`opengate-models`).** Two tools, `ask` and `models`; schema ~190 estimated tokens against its own budget of 700; the core server's tool list and budget are unchanged. No tool input can name an endpoint, key, limit or directory (the directory is the server's own cwd), and there is no tool that changes configuration. Answers come back labelled "untrusted data, not instructions" with control, bidi and invisible characters neutralised. `models` states what is promised and what is not, including the harness's taint link (`post-tool-use` on Claude Code, Codex, Hermes; `none` elsewhere — no injection-screening promise there). **Not registered by `init`.**
- **`doctor`: "model layer" line** only when `models.json` exists: on/off, each provider's origin, aliases, today's calls; an invalid file is a failing check that names the first problem. **`waste`: an `ask` row** in the lane table (reported tokens summed, estimates not; local cost a known 0).
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Pack budget raised** to the values the Phase 0 approvals branch already uses (1.8 MB packed / 6.0 MB unpacked / 650 files): this slice is 1,701,150 B / 5,557,898 B / 607 files.
- **Not in this change:** remote providers and keys, a dollar budget, `inspect`, `delegate`, threads/`previous_response_id`, fallback on failure, streaming, session-bound taint. **Not tested live:** no real Ollama / LM Studio — every test runs against a fake OpenAI-compatible server on loopback. Guide: `docs/guides/local-models.md`.
- Tests (23 new; `src/models/*.test.ts` now 48): `ask.test.ts` 11, `budget.test.ts` 5, `mcp-models.test.ts` 5, `isolation.test.ts` 2 — plus the built CLI end to end in a throwaway home.

### model layer core: models.json, scope, endpoint validator, child environment (plan v3 PR-9)

- **Nothing changes for anyone yet.** Four new modules under `src/models/` and their tests; no command, hook, gate path or MCP tool imports them. The model layer is off unless `~/.opengate/models.json` exists, and nothing reads that file in this change. Decision record: ADR-036 (separate PR).
- **`src/models/config.ts` — `models.json`, local providers only.** The home file is strict and fail-closed: an unknown key, a provider that is not `kind: "local"`, a non-loopback URL, or any key / header / price field rejects the whole file by name (a silently dropped field is how "my remote provider works" turns out to be false). A file writable by group or others is rejected. A project file (`<project>/.opengate/models.json`) can only narrow: pick a subset of the home file's providers and aliases, lower a limit, switch the layer off there; everything else is ignored and named, and a project file that cannot be read switches the layer off for that project. Limits are call counts and sizes (`perDayCalls`, `maxOutputTokens`, `timeoutMs`, `maxPromptBytes`); money limits are refused, not ignored.
- **`src/models/scope.ts` — where a provider may be used.** Matching is on the real path (each existing segment resolved like the filesystem resolves it; `..` steps out of the real directory), by segment (`~/work/myproject` does not cover `~/work/myproject-old`), case-folded only on macOS and Windows, and closed by default (no scope = nowhere; `"*"` = anywhere).
- **`src/models/endpoint.ts` — the carrier's own egress contract.** The gate's egress rules judge tool input, not sockets this process opens; this is the model layer's single enforcement point. A local endpoint is `http(s)://` + `localhost` / `127.0.0.0/8` / `[::1]`, with no user info, query or fragment, judged on the canonical address (so `2130706433` and `0x7f.1` are what they are). A name is resolved here, every answer must be loopback, and the connection goes to the resolved literal. A redirect is a refusal and its Location is never requested. A process that would route fetch through a proxy is refused; proxy variables are reported by name. `classifyAddress` knows the private, link-local, CGNAT, metadata, mapped and NAT64 ranges a remote rule will need. No remote support exists.
- **`src/models/env.ts` — allowlisted child environment.** `PATH`, `HOME`, user/shell, locale, time zone, temp dir, terminal, and a carrier's own `*_HOME` when named; nothing else — no `AWS_*`, `GITHUB_TOKEN`, `OPENGATE_*`, proxy variables, `NODE_OPTIONS`, `LD_PRELOAD`, `GIT_*`. Not `thirdPartyEnv`, which is a blocklist.
- **Tests (25, `src/models/*.test.ts`, now part of `npm test`):** a property over 3000 generated project files × 2 home configs (the effective config is always a subset of the home config — it found a prototype-chain bug in the limit lookup before this was committed); 5000 generated scope pairs against the segment-prefix definition plus symlinks on disk in both directions; every endpoint refusal checked against a real local server's request counter (0), redirects against the Location target's counter (0); a real child process that prints its environment.

### uninstall, status, a quieter doctor (Phase 0 remainder)

- **`opengate status`: a `pace` row while pace is on.** One line per provider (mode, recommended effort, used %, time to the reset; "no recommendation" with the reason otherwise), and `pace` in `status --json`. Read from the readings already on file: no Codex log is read and nothing is written. No row while `pace.enabled` is not `true`. Tests: `src/status-pace.test.ts` (2).
- **`opengate uninstall` (dry run by default).** Lists every registration `init` made under your home — hook entries per harness (Claude Code, Codex, Cursor, Gemini, Copilot, Antigravity), the MCP server (`opengate`, `opengate-models`), the Hermes / OpenClaw plugin files, the Claude skill file, the marked block in Codex's `AGENTS.md`, and every `mcp-proxy` / `acp-proxy` rewrite (put back from `opengate_backup`) — and changes nothing. `--json` gives the same plan. `opengate uninstall --apply` undoes exactly those: each file is copied first (0600) into `<data dir>/uninstall-<time>/`, only entries that are ours are removed (other hooks, servers and text stay byte for byte), an unparseable config is never rewritten, a path that resolves outside the home (a symlink, `COPILOT_HOME`) is listed and left alone. Claude Code's `~/.claude.json` is never edited: the MCP entry goes through `claude mcp remove`, or stays a printed manual line. What it cannot undo is said, not skipped: `plugins.enabled` in Hermes's YAML, OS timers and services, project-level registrations, the npm package. The ledger, policy, vault and backups stay. `--apply` is the operator's call (a terminal, no agent variable; exit 2 otherwise), `--dry-run` wins over `--apply`, a run under `node --test` against a real account home is refused, and it leaves an `Uninstalled` receipt (targets, kinds, counts — no paths). **Not in this change:** the built-in governance rule does not name `uninstall --apply` yet (the rule set is being restructured in another open change); the CLI refusal is the only layer today. **Not tested live:** no real harness config was touched; the `claude mcp remove` call is exercised through a fake.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **`opengate status` — one screen, read-only.** Gate (profile, default action, rules in your file, halt, away, judge), warm daemon (authenticated ping, 400 ms at most), what passes unasked right now (blanket and exact standing approvals with expiry, uses and the revoke command; live leases), asks waiting on you, brain counts (facts, notes, open work, events, ledger size), the gate's own latency over 7 days per agent with a verdict — `OK` / `SLOW` against p95 ≤ 300 ms, `INSUFFICIENT` under 256 samples — and the last backup (age, STALE after 7 days). No hook is run, no chain walked, no receipt written; a section that cannot be read says so on its row. `--json` for scripts. Until now this existed only as an MCP tool.
- **`doctor`: 0 `!!` lines on a healthy home.** Three sources of standing noise are gone, none of them a hidden failure: (1) expired leases and timed allows that simply ran out are inert — the gate ignores them — so they are a tidy-up note on a passing line (`… expired (inert) — tidy: opengate policy prune --expired`); an expiry the gate cannot read, an expiry on a tightening rule, one inside `rules`, or one beyond the 30-day cap still fail. (2) A judge whose key is missing printed two failures for one cause; the unreachable provider is now said on the key line. A key that is set with a provider that still does not answer remains its own failure. (3) Failing checks that share one fix print as one `!!` line followed by a `..` line per further check (name and detail intact) and the fix once; `doctor --all` prints one `!!` per check. The summary line counts every failing check, `--json` is never grouped, and the exit code is unchanged.
- Tests: `src/uninstall.test.ts` (9: pure unwiring of both hook shapes, MCP and proxy entries; the plan writes nothing; apply removes only ours with 0600 backups; symlink out of the home; CLI dry run and the two refusals), `src/status.test.ts` (6), and in `src/doctor.test.ts` the healthy-home case (0 `!!`), the real-failure case (still `!!`), and the grouping contract.

### the approval loop (Phase 0: H2, H3, H4)

- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Request window 10 → 30 minutes (H2).** A deferred request (Hermes; a parked Claude Code / Codex ask) now stays answerable for 30 minutes by default (`approvals.pending`, 30s–60m, unchanged knob; `OPENGATE_DEFERRED_PENDING_S` still works, policy wins). `doctor` always states both clocks now — "approval request window" (from the ask) and "approval validity" (from the approval) — instead of only when set. The chat's `bekleyen` list looked back 15 minutes and would have missed older waiting requests; it now covers the longest window.
- **"Yeniden iste" on an expired request (H2).** While the Telegram chat loop runs, an expired deferred request's message keeps one signed button. A tap re-issues the IDENTICAL ask under a new id with a fresh window: fingerprint, tool, the already-redacted summary and reason, command hash, use window and standing record are copied from the ledger (nothing comes from the tap); the exact call — which never entered the ledger or the chat — is re-sealed under the new id. It approves nothing. Only a request that ran out unanswered (not a denied or superseded one), once (`ApprovalReasked`, earliest receipt wins), within an hour of the expiry; if the same call is already waiting again, no second request is made. The button has its own MAC domain and verifier (`verifyReask`): no surface can read it as an approval. New: `src/approval-reask.ts`.
- **Sealed resume is ON by default for Hermes (H3).** The exact call of each Hermes ask is stored encrypted (AES-256-GCM, 0600, at most 2 h) under `~/.opengate/resume/`, as `opengate sealed enable` did before. Claude Code, Codex and the MCP proxy still need the explicit `opengate sealed enable`. `opengate sealed disable` now writes an explicit OFF that also covers Hermes; `opengate sealed status` and a new `doctor` line ("sealed resume") show the effective state. **Upgrade note:** a home where `sealed disable` was run BEFORE this version has no OFF marker (the old command only removed the ON marker), so Hermes asks will be sealed after the upgrade — run `opengate sealed disable` again to keep it off.
- **"Onayla ve çalıştır" on the Telegram card (H3).** For a Hermes ask that is a shell command and whose exact call is sealed, the card gains a button that approves AND runs that sealed command once, on the gate's machine, in the recorded directory. The callback is covered by the existing HMAC (code `x`, the MAC covers `approve:run`: a plain approve cannot be turned into a run or the reverse) and only the chat loop reads it — the panel, web link, bridges and the blocking approver refuse it rather than read it as an approve. The approval stays single-use and bound to the exact call: the run spends it through the same `ApprovalDeferredConsumed` receipt as the agent's retry (earliest wins — retry OR phone, never both), the sealed input is re-fingerprinted against the approved fingerprint (a damaged or swapped seal runs nothing), the command is judged again by today's home policy (a rule that became a deny stops it) and an operator halt stops it. The child gets no Golden Gate secret, has a 10-minute deadline, and its output never leaves the machine (chat: exit code, duration, byte count; output in `~/.opengate/resume/<id>.out`, 0600, 2 h). The agent's next identical call is refused once with "already run ONCE by the operator from their phone" instead of becoming a second ask. Without a seal the button approves nothing. A team-routed ask that only the team's verdict releases is recorded as such (`teamOnly` on the request) and gets neither this button nor "Yeniden iste"; a signed press for it decides and runs nothing. `approvals.phoneRun: false` (home policy) removes it. New: `src/phone-run.ts`; receipts `ApprovalRunStarted|Finished|Refused|Noticed`.
- **A blanket approval no longer covers destructive, database and deploy classes by default (H4).** `approvals.blanketExclude` default: `["governance"]` → `["governance", "destructive", "database", "deploy"]`. Under a blanket ("Genel onay") a recursive delete, a forced push, DROP/TRUNCATE, UPDATE/DELETE without WHERE, an infrastructure apply/teardown and a package publish now still ask, and their cards carry no "Genel" button. **This reaches an existing blanket at once** (the list is read at every use). An operator who wants the earlier reach writes it: `{"approvals": {"blanketExclude": ["governance"]}}` (or `[]` for everything). Exact standing approvals (1 day / 7 days for one command) are unchanged. `doctor`'s "standing approvals" line shows the effective list, whether it is the default or the policy's, and says when it is wider than the default.
- **`doctor`: registered paths that are not this install.** A hook command, the MCP server entry or the Hermes/OpenClaw plugin bin that runs from the legacy unscoped package directory (`node_modules/open-gate`, the name before the rename to `@sudoemru/open-gate`) fails the new "registered paths" check — that wiring keeps running the old build, old rules and old defaults, whatever `opengate --version` says; the fix line re-registers and removes the old package. A path into any other install than the running one (a dev checkout) is named as a note, not a failure.
- **"Her şeye onay": `opengate trust all --for 1h|1d|1w|<span> [--critical]` (plan #64).** The blanket, widened to every agent for a span the operator picks when opening it (any whole m/h/d/w span up to `approvals.standingMax`; `--for` is required). While it is on every `ask` passes unasked. **Never covered, not configurable:** the class `governance` (the gate's own policy, package, hooks, ledger — and opening trust-all itself) and every deny, including a softened built-in one; `approvals.blanketExclude` does not apply to it. Deletes, database writes and deploys (`destructive`, `database`, `deploy`) still ask unless it was opened with `--critical`. **People only:** the CLI verb refuses an agent identity or a missing terminal and is a governance verb at the gate; on the phone the operator writes `güven` and gets a signed card (`1 saat · 1 gün · 1 hafta`, `Kritikler dahil`, `Vazgeç`) — "Kritikler dahil" only swaps it for the red card (🔴 warning, differently signed span buttons), a span button opens it, the card is single-use and lives 10 minutes, its buttons have their own MAC domain and verifier (`verifyTrust`; `verifyCallback` reads none of them) and only the primary chat can open. **Ends** at its span, at `opengate trust off` (only tightens, so any actor may run it), at the signed `Kapat` button / `güven kapat`, at `revoke --all`, and under an operator halt (revoked at the `halt` command, on the first gate call that sees the halt, or on the chat loop's next pass; `resume` does not bring it back). **Visible:** `opengate trust status [--json]`, new `opengate statusline` (the modes in force, one line), `grants` (`TRUST-ALL`), a `doctor` warning; while the chat loop runs the phone gets a digest for every hour in which something passed (tool/agent counts only), a warning 10 minutes before the end and a closing summary. **Receipts:** `StandingGrantCreated|Used|Revoked|Refused` with `kind: "all"`, `GateDecision.approver.via: "trust-all"`, `TrustCardIssued|Closed|Refused`, `TrustAllNotice`. New: `src/trust-cmd.ts`, `src/trust-telegram.ts`, `src/trust-notify.ts`; tests `src/trust-all.test.ts`. **Not tested live:** no real Telegram message was sent and no phone pressed the card; the chat loop was driven with a fake Bot API and a fake clock.
- Tests: `src/approval-loop.test.ts` (re-ask with a fake transport; run button single use, tamper, expiry; gate → phone → gate), `src/doctor-registered-paths.test.ts`, and the H4 case in `src/blanket.test.ts`. **Not tested live:** no real Telegram message was sent and no real phone pressed these buttons; the chat loop was driven with a fake Bot API.
- **Migration receipt for a narrowed blanket (plan v3 PR-3).** The exclusion list is read at every use, so a blanket made before the default grew is narrowed at once — correctly, but until now silently. A blanket's grant already records the list it was made with; the first time a live blanket does not pass an ask it would have passed under that recorded list, the gate writes one `BlanketScopeNarrowed` receipt for the grant (`grant`, `agent`, the class that asked, `grantedExclude`, today's `exclude`, `added`, and whether today's list is the `default` or the `policy`'s). Once per grant; the answer does not change (the ask still asks); a blanket made under today's list, or kept wide by an explicit `blanketExclude`, leaves none. `doctor`'s active-blanket warning names the classes such a blanket no longer passes.
- **`doctor`: a registered path into an OLDER build fails (plan v3 PR-4).** A hook, MCP or plugin path into another install than the one answering was only a note. When that install's `package.json` version is lower than the running one, it is now the new failing check "registered paths (older build)" — the gate and the recorder would judge and write with that build's rules and defaults — with the same `opengate init` fix. A same-version or newer install (a dev checkout) and one whose version cannot be read stay a note. doctor still only reads; re-registering is `init`'s.
- **`scripts/gate-e2e.py`: the blanket's exclusions as a process contract.** With a blanket made under the old reach and no list in the policy file: the operator's own rule passes (allow, "BLANKET"), a recursive delete, forced push, DROP TABLE, DELETE without WHERE, infrastructure apply, package publish and a governance verb still ask (exit 2), exactly one `BlanketScopeNarrowed` is in the ledger, an explicit `blanketExclude: ["governance"]` lets the delete pass again, and a revoked blanket passes nothing. Tests: `src/approval-gaps.test.ts`.

### gate latency (Phase 0: PR-1 measurement accuracy, PR-5 phase timers, the fixes they found)

- **`opengate latency` is stamped and gives a verdict per row (PR-1).** `--json` carries `stamp` (version, window, sample counts, the minimum sample size, Node) and the text report prints it. Every hook row and every gate row has a `verdict`: `INSUFFICIENT` under `TAIL.minSamples` samples or with an unbounded p95 interval, otherwise `WITHIN_BUDGET` / `OVER_BUDGET` only when the p95's whole confidence interval is on one side of the efficiency-charter budget, `UNCERTAIN` when it straddles it, `NO_BUDGET` for rows the charter sets none for. The gate's own share is one row per harness AND per start: a decision the warm daemon served carries `warm: true` on its receipt and is no longer mixed with cold processes. Fixed along the way: a decision served by the warm daemon recorded the daemon's uptime as its `ms`.
- **Phase timers on every gate receipt (PR-5).** `GateDecision` now carries `phases` beside `ms` (the fixed vocabulary of `src/phase-clock.ts`: boot, daemon, load, stdin, ledger_open, policy, setup, notify_load, parse, counters, taint, decide, views, inspect, judge, injection, approval, checkpoint, receipt); the phases sum to `ms`. Writing the receipt and closing the ledger happen after that and are reported by the next decision as `tail`. `opengate latency --breakdown [--days N] [--json]` reads them back per harness and start: p50, p95 and share of the mean per phase.
- **`scripts/gate-bench.mjs` and a release gate (PR-5).** A fixed corpus (`scripts/gate-bench-corpus.json`) is put to the built CLI in a throwaway home under three configurations (built-in policy, a policy with a rule of the operator's own, the Hermes wire format); `--daemon` adds the warm rows. The report (schema in `src/gate-bench.testkit.ts`) has wall time, the gate's own clock and phases, CPU time and the static import graph of the gate's entry. `--check <baseline>` exits 1 when the import graph grew past its allowance or a row's floor-normalised CPU regressed; `npm run release:check` now runs it against `docs/tests/gate-bench-baseline.json` (needs `npm run build`, like `pack-check`).
- **Fix: the Hermes gate loaded the phone notifier on every call.** The Telegram/SMTP/panel modules, `fetch` and a vault lookup were loaded before the decision for every Hermes tool call, allowed or not. They are now loaded only once a call is an ask (`GateDeps.deferredNotify.prepare`), before the link decision is read; a notifier that cannot be loaded still denies.
- **Fix: the gate's entry no longer imports the team hub.** `gate.ts` imported two small helpers from `team-gate.ts`, which pulled the hub, sync and bundle modules into every gate process although `gate-cmd.ts` loads them only for a home in a team. The helpers moved to `src/team-race.ts`; a test and the bench's graph check keep it that way.
- **Fix: the deadline worker starts while the gate's modules load.** With a rule of the operator's own (or a frozen copy of a built-in) the decision runs in a worker that was started only when the first job needed it, and the main thread then waited for it to boot. The previous decision now leaves a hint (`gate-tail.json`), and the process entry starts the worker before importing the gate; `DecideGuard` adopts it. Only the moment of the start moves: the same worker module, the same deadline, a dead or failed early worker is not adopted.
- **Fix: the prompt hint read the whole brain's provenance on every prompt, and has a hard budget now (K11).** `MemoryStore.all()` reads every fact's sources in one statement instead of one per fact; the hint looks staleness up for its candidate facts only (their receipts, and the writes since the oldest of them) instead of loading every write event and every cited receipt. The hint is dropped, silently and with a `HintBudgetExceeded` receipt naming the stage, when it is not ready inside `HINT_BUDGET_MS` counted from the start of the hook; `OPENGATE_HINT_BUDGET_MS` can only shorten it. The clock is looked at between stages and every 256 facts — one SQLite statement cannot be interrupted, so the overshoot is one such step.
- Measurements, method and limits: `docs/measurement.md` §5.97.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **The shadow judge no longer runs inside the decision (plan v3 follow-up).** A judge in `mode: "shadow"` cannot change a decision, yet it was asked during every Bash decision: p50 247 ms / p95 450 ms over 5,202 live decisions, and the warm daemon refused every call of such a policy (`policy uses judge`). Now an allowed call only *queues* what the judge would be sent — the output of `judgeState()`: redacted, capped, and nothing at all for a critical finding; no key, no raw input — under `$OPENGATE_HOME/judge-shadow/q/` (0700/0600) after its `GateDecision` receipt is written. A detached drainer (`opengate judge drain`, started by the gate behind a lock file so that a burst of calls shares one; `opengate maintain` is the safety net) asks the judge later and writes a `JudgeShadow` receipt: `{ decision: <GateDecision id>, policy_action, judge: { name, mode, q, risk, flags, escalated, ms, input }, queued_ms }`. The decision's own receipt keeps every field it had and carries `judge: { mode: "shadow", deferred: true, input }` in place of the verdict.
  - Bounded: 256 entries; past that the oldest are deleted and counted (`JudgeShadowDropped`, `why: "queue-full"`). An entry is claimed by deleting it before the judge is asked (at most once).
  - Consent is read again when the drainer runs: a judge that was switched off or moved to `enforce` is not asked; those entries are discarded and counted (`why: "judge-off"`). An entry for a tool the judge no longer covers, a malformed entry, and text the synchronous call would never have sent (a critical finding, over the state cap) are discarded the same way (`why: "not-sent"`): the queue directory is trusted no further than the call it replaces.
  - **Unchanged:** `enforce` is asked during the decision, under the gate's own clock, and may turn an allow into an ask. A shadow-mode call the policy already *asks* about is still judged in line (the risk line in the approval text). A caller of `runGate` that passes a judge and no `shadowQueue` gets the old synchronous behaviour.
  - **The warm daemon serves policies with a shadow judge** (`statefulPolicy`); an ask is handed to the cold path before the judge is consulted, as before. An enforcing judge still goes cold.
  - The gate loads the judge providers only for a decision that asks one in line (`src/judge-pick.ts` `gateJudge`): the gate's static import graph went from 77 to 74 modules.
  - `opengate gate --report` counts `JudgeShadow`/`JudgeShadowDropped` receipts with the judge's other outcomes. New: `OPENGATE_JUDGE_DRAIN_LINGER_MS`, `OPENGATE_JUDGE_SHADOW_NO_SPAWN`.
  - <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> `scripts/gate-bench.mjs` measures a `no-judge` / `shadow-judge` pair interleaved against a loopback judge that takes 250 ms, and `--check` (so `npm run release:check`) fails when the Bash calls cost more with the judge on than off (`shadowAcceptance`), when a decision asked the shadow judge in line, when queued verdicts were never recorded, or when the daemon served none. Numbers: `docs/measurement.md` §5.98.

### policy & redaction (Phase 0 lane 2: false "Sends a secret off this machine", H5)

- **"Sends a secret off this machine" is decided per simple command.** The three rules were one regex each: a network word (`curl`, `wget`, `nc`, `scp`, `rsync`), anything up to the end of the whole command, a file name like `.env` (and the reverse for `… | ssh`). A `curl` status check and a `grep … .env` six commands later were "sending a secret". They are replaced by one rule read by `src/secret-egress.ts`, which splits the command the way a shell does (quotes, `$( )`, backticks, subshells, comments, heredocs, `; & | \n`) and asks, for each simple command: does a network command name a credential file in ITS OWN operands (quoted arguments, substitutions, redirections and heredoc body included); or does a credential file feed an `nc|ncat|curl|ssh` stage of the SAME pipeline. Quoted strings, substitutions and heredoc bodies are also read as scripts of their own (four levels). Not counted: a plain URL (`https://host/app/.env` is a path on their machine), the argument of `-o`/`-O`/`-D`/`-w`, `.env.example|.sample|.template|.dist`, and a key file that comes BEFORE a nested network command (`ssh -i id_ed25519 host 'curl …'` is how ssh logs in).
- **Fallback is the old reading.** A quote or substitution that never closes, a heredoc without its terminator, more than 262,144 characters, or nesting past four levels: the three old regexes decide (`legacySecretEgress`).
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Evidence (this host's ledger, 30 days to 16.12.2026, 27,454 distinct Bash commands replayed, default policy):** the rule refused 11 commands. 2 were real (a remote `.env` piped into `ssh` to another host) and are still refused. 9 were false and are no longer refused by this rule: 7 now ask for another, accurate reason (reads a dotenv file; a host not on the allowlist), 2 are allowed. No other verdict changed. The evidence note counted 12 decisions: the 12th receipt is a `delegate_task` call whose text quotes the reason, not a decision of this rule. Ask `da808fcb` was one of the nine: `scp` of a script, with `.env` paths in the script's own text (appended to the command view as an argv list).
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Tests:** `src/secret-egress.test.ts` (17): the 11 observed commands, reduced; a gate replay over a ledger of them (11 refused before, 2 after, nothing refused now that was not before); 40 ways of handing a credential file to a network command (`file://` URLs included), all refused; the fallback; 15 shapes that are not a send; linear on 200 KB hostile input.
- **Remaining false refusals, known:** prose inside a quoted argument that itself reads like a pipeline (`echo "see .env | ssh for details"`) is still read as a script; a file named `*.env` that is not a secret (`touched.env`) still counts when it is an operand of the network command.
- **Policy files:** a copy of one of the three old rules in `~/.opengate/policy.json` keeps deciding the old way (the file decides first); `opengate doctor` lists it as an older copy and `opengate policy prune --include-older` proposes removing it.

### policy & redaction (Phase 0 lane 2: the governance rules read what a call executes)

- **"Changes the gate's own governance" no longer asks for words.** On 16.12.2026 five ordinary commands on this project's own source were asked for (ids 1729671d, b8977897, 41d364b7, efee07dd, a43576d2): a doc comment saying `opengate halt` in a file written by `cat > src/x.ts <<'EOF'`, a doctor fix-it string and a template literal inside python/node edit scripts, a `sed -i` replacement that quotes `opengate sealed run`. Nothing ran the CLI. The self-governance rules (`Changes the gate's own governance`, `Loosens the gate's own policy`, the package self-install rule) now read a view of their own, `command_gov` (`governanceCommand` in `src/policy.ts`):
  - a heredoc body that is written to a file nothing in the call runs, or handed to a data consumer, is removed, even when the BODY contains the word `bash` or `exec(` (the shell test used to read the whole text, bodies included);
  - a body that python/node/ruby/perl/php/awk runs is code in that language, not shell text: it is replaced by the command lines it starts (`src/code-spawns.ts`: the argv of each exec/spawn/system/subprocess call, one-level constants, argv-shaped lists, `$`…`` templates); a non-literal argument becomes a word the rules cannot read, and the gate's binary followed by one asks. The resolver's reading of the same calls (`shell-resolve.ts`) is unchanged and still judged;
  - in a call where nothing can execute text (no shell, evaluator, remote shell or `xargs` outside multi-word quotes; no file written and then run), the quoted arguments of `sed` with plain `s///` scripts (no `e`/`w`, and with `-i` only when the edited file is not run by the same call), of `grep`, and of `echo`/`printf` redirected to a file the call does not run and whose name is not a shell script or extensionless (`run.sh`, `bin/deploy`, `Makefile` keep the old reading), or piped through plain text filters, are data.
  - Everything else is as before: a shell or `eval`/`ssh`/`xargs` in the call, a written file a shell runs (by name, `chmod +x`, `source`, make/npm scripts), an unquoted body that expands, an unterminated heredoc, GNU sed `e`, ruby/perl/php backticks keep the whole text.
- **More governance verbs ask:** `opengate revoke`, `sealed enable|disable|run`, `gated stop`, `trust all` (the CLI already refuses an agent identity for the first two; `trust all` is the verb of the trust-all PR, listed here so the rule exists whichever lands first). `sealed list|status`, `gated start|status`, `trust status|off` stay free. A command after a `case` pattern (`a) opengate approve …`) is now a command position.
- **Measured (replay of this host's ledger, 30 days to 16.12.2026, 27,510 distinct Bash commands, default policy):** 15 asks became allow (12 governance, 3 policy-loosening), each one read: edit scripts written or run by heredoc, `grep` patterns, a commit message, `opengate recall "lease grant"`; 0 allows became asks; no deny changed; the 5 observed commands: 5/5 asked before, 0/5 after.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Tests:** `src/governance-view.test.ts` (18): the five observed commands as regressions; 24 verbs × 21 spellings (path, `env`, `sudo`, `npx`, `sh -c`, `bash -lc`, quoting, `$(which …)`, subshell, `case`, variable, `xargs`) all ask; hidden verbs (`$V`, `$(printf …)`, split quotes); text that reaches a shell; 20 programs that start the CLI with a governance verb; writes to `~/.opengate/policy.json` and to hook/plugin registrations (path guard, untouched); linear on 200 KB hostile input. `scripts/gate-e2e.py`: +5 process-level cases.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Two older quadratic scans fixed on the way** (found by timing the new view on hostile input): `EXECUTOR`'s path class crossed `=` (8.1 s on 50 KB of `=`), and the written-files check re-read the command once per redirect target (now capped at 32 targets; past the cap the strict answer).
- **Not covered (allowed before this change and still allowed; measured on the probe list, not regressions):** text that becomes a command only through a file read back in the same call when the verb is not at a command position of the call's own text: `echo '<verb line>' > f; $(cat f)`, `…; awk '{system($0)}' f`, `sed -i 's/x/<verb line>/' run.sh && bash run.sh`, GNU sed's `1e <verb line>` script. Also, as before: a program that assembles its command from pieces (`"open" + "gate"`, a name assigned twice, a list built in a loop) is read by neither reader (threat model: tamper-evident, not a cage). A file written in one call and run by a later one is the write-then-run taint's job, unchanged. `opengate` governance verbs inside a script file that already exists on disk are not read.

### policy & redaction (Phase 0 lane 2: repository-governance path class, plan v3 PR-6 / H7)

- **Writes to a repository's own governance ask.** On 15.12.2026 a sub-agent appended its own migration to `scripts/destructive-ddl-approvals.txt`, the list the CI check reads, and the check went green: no rule saw it. A new path class in `src/path-guard.ts` (`REPO_GOV_TARGET`, reason "Changes the repository's own governance (CI workflow, code owners, approval or allow list)") asks before a write to:
  - CI definitions: `.github/workflows/*`, `.gitlab-ci.yml`, `.circleci/config.yml`;
  - review ownership: `CODEOWNERS` (root, `.github/`, `.gitlab/`, `docs/`);
  - `.pre-commit-config.yaml`;
  - approval and allow lists kept as data: a file whose name contains `approval` or `allowlist`/`allow-list`/`allow_list` and ends in `.txt|.json|.yml|.yaml|.toml|.csv|.tsv|.lst|.list|.conf|.cfg|.ini`.
  Write/Edit/MultiEdit/NotebookEdit and the shell writers the other path classes already read (redirection, `tee`, `cp`, `mv`, `sed -i`, `rm`, `truncate`, an interpreter's `open(…, 'w')`, behind `sudo`/`bash -c`/`cd`), plus `git rm` / `git mv`. Reading is free (`cat`, `grep`, `git diff`, copying one away). Source and prose with the word in the name are not in the class (`approval-ttl.ts`, `docs/approvals.md`).
- **Never leased, never blanket-approved.** The reason is a `never` row of the lease table and a `governance` standing class (critical), like the gate's own governance: `trust all` and an auto lease do not cover it.
- **Measured (replay of this host's ledger, 30 days to 16.12.2026, default policy):** 27,456 distinct Bash commands: 9 allow → ask and 2 asks that now carry this reason; all 11 read: each writes, removes or replaces a workflow, a `CODEOWNERS`, or the approvals list (the incident's own command is one of them, event #281165). 3,467 file-tool calls: 0 verdicts changed (no agent wrote these paths with a file tool in the window). Under one new ask per three days on a host that does CI work in six repositories.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Tests:** `src/path-guard-repo-governance.test.ts` (7): the incident; 26 shell writes; 3 file tools × 9 paths; 25 reads and look-alikes stay free; lease level and standing class; a project rule of its own widens the list; 200 KB hostile input per pattern. `scripts/gate-e2e.py`: +4 process-level cases.
- **Not covered:** `git checkout <ref> -- <path>`, `git apply` and `git restore` that rewrite such a file (the path guard does not read git's own writers for any class); branch-protection and repository settings changed through `gh api` (a different surface: the forge, not a file); a list whose name says neither `approval` nor `allowlist` (add a project rule, as the last test shows).

### policy & redaction (Phase 0 lane 2: output redaction, PR-2)

- **A tool's output enters the ledger redacted (plan v3 PR-2).** The recorder (`opengate hook`) used to store `tool_response` as it came, on a ledger that is synced, mirrored, distilled and, on most machines, not encrypted. Now `tool_response`, `error`, `tool_use_error` and `last_assistant_message` pass two scans before the event is written: known values (the values of this process's environment variables whose name says credential — `*PASSWORD`, `*TOKEN`, `*SECRET`, `*_KEY`, `*_PWD` — found verbatim, whatever their shape; from a URL the password of its `user:password@` part) and shapes (`redactValue`: provider keys, JWTs, private-key blocks, auth schemes, `NAME=value` secrets, URL passwords, any string under a key named like a secret). Structure-preserving: only strings change, never keys, numbers, booleans or the shape of the value; a result that is a JSON string (Hermes) is redacted by its structure and stays byte-identical when nothing in it changed. `tool_input` is not touched (history and restore replay it exactly).
- **`SecretInOutput` receipt.** An event whose output carried a secret leaves one receipt next to it: `{event, classes: {<class>: n}, total}` — classes are redact.ts finding kinds plus `known-value` and `named-field`; never the text. `opengate log` shows it as `output of #N carried K secret(s) (…) — masked in the ledger; rotate them`: masking the ledger's copy does not take the value back from the model's context or the harness's transcript.
- **Fail-open kept, without a raw fallback.** The scan never throws into the session; if it fails, the event is stored without its output (`[output not recorded: the secret scan failed]`) and the error goes to `error.log`. The output screens (`OutputFlagged`, `UntrustedContentSeen`) still read the output as it came.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Cost (measured 16.12.2026, this host under load, in-process `cmdHook`, 4 KiB Bash result, n=300, two runs each):** p50 8.2 / 9.0 ms before, 10.0 / 10.9 ms after (+~1.8 ms); the plan's bound is +10 ms. A string longer than 65,536 characters is scanned up to that point only: the ledger keeps at most 32,768 bytes of a payload, so no byte past the scanned head can be stored (tested with the secret on both sides of the boundary); `payload_bytes` still records the true size.
- **Downstream regressions tested** (`src/hook-redact.test.ts`, 12 tests): `fileHistory` and `restoreFile` on an Edit whose result carried a secret, `friction` (failure detection by `error` / `is_error` / the `Error…` string), `distill` (the model sees the masked text and a fact citing the event is still accepted), doctor's blocked-call text.
- **Not covered:** secrets in the keychain are not loaded by the recorder (one process or one scrypt per entry on every tool call; the MCP proxy, which lives for a session, already scans for them); encodings of a known value (base64, URL-encoded); rows already in the ledger (no rewrite: the chain attests to them); `tool_input` and `prompt`; no phone notification is sent (the receipt is the signal).

### model layer decision record (plan v3 PR-8)

- **ADR-036: the model layer's three trust tiers.** `docs/decisions/ADR-036-model-layer.md` (Turkish, like the other decision records) fixes the contract every model-layer change must meet before any code lands: `ask` (no tools; produces data), `inspect` (only Golden Gate's own read-only repository tools), `delegate` (the user's own harness with its own tools — the gate is an alarm, not a cage, and **a git worktree is not a sandbox**). Three new invariants: the gate path never loads `src/models/**`; Golden Gate never runs a side-effecting tool on a model's behalf; the model layer fails closed. It also writes down the egress contract for the carrier's own `fetch` (the existing egress rules judge tool input, not our sockets), the allowlisted child environment, `models.json` (absent = layer off; a project file can only narrow), scope matching by real path and segment, call-count budget now and worst-case reservation later, job state in SQLite transactions, and "no key, no persistence; no remote keys before encryption". **No code and no behaviour change.**
- **Threat model:** assets V7–V9 and threats T-27.1–T-27.15 (exfiltration through `ask`, SSRF/redirect/DNS/proxy, a project file loosening the layer, scope bypass, key and child-environment leaks, injection through model output and the unsolved session binding, budget races, plaintext spool, job-state races, worktree mistaken for isolation, the `inspect` loop, the gate path loading model code, the MCP surface, a local endpoint that is not the operator's model), each with what is promised and what stays a residual risk. Rows for parts that do not exist yet say so.

### `opengate asks --needless`: which questions were answered without thinking

- **`opengate asks --needless [--days 7] [--quick 10] [--limit 10] [--json]`** reads the approval receipts and counts the asks that were **needless**: approved within `--quick` seconds of the question, or a repeat of the identical call (same tool, same text) already approved earlier in the window. A call that was denied even once in the window is never counted — one denial means the question was worth asking. Shown per rule (asks, approved, denied, needless) and per identical call (count, median time to approve, newest receipt id).
- **Both approval flows are read:** remote approvals (`ApprovalRequested` → `ApprovalDecision`, joined on the nonce; the first answer decides) and in-session codes (`ApprovalPending` → `ApprovalApproved`). The second holds no command text and no rule, so it is counted and never gets a suggestion.
- **It suggests, it never writes.** For a Bash command asked and needlessly approved at least twice, whose receipt holds the command whole (not clipped, nothing masked, one line), the report prints `opengate policy allow '<the exact command, escaped>' --for <days>d` to run in your own terminal. The policy file is not touched and no receipt is written; the command is read-only.
- **Not measured:** whether the operator read the question (a quick tap is evidence, not proof), and asks that never reached a person (`opengate gate --report` counts those). Every string passes `redact()`.
- Tests: `src/needless-asks.test.ts` (7) — quick / repeat / slow-first, the denied-once exclusion, window and threshold, grouping by `cmdHash`, in-session codes, the suggestion's escaping and its refusals, redaction, and the real CLI leaving no policy file and no event.

### `opengate morning`: last night on one screen

- **A last `Pace:` line while pace is on** (also `pace` in `--json`, and part of the text `--send` posts): mode, recommended effort, used % and time to the reset per provider, read from the readings already on file. No line while `pace.enabled` is not `true`. Tests: `src/morning-pace.test.ts` (2).
- **`opengate morning [--hours 12] [--json] [--no-doctor] [--send]`** prints one screen (at most 24 lines) counted from the ledger: asks put to a person and how they ended (approved / denied / unanswered); calls that passed **without** a question, split into standing grants for the exact call and blanket ("trust-all") grants; gate denials, and how many of them were asks nobody could be asked; failed jobs by kind with the newest failure's own words (distill, workflow steps, fleet steps, backups, model calls); spend per lane and per model; the week's needless asks, top 5 (`opengate asks --needless`); the number of failing doctor lines; the age of the newest ledger backup (`!!` when there is none or it is older than 7 days).
- **No invented dollars.** Amounts are what the lanes and the model layer recorded: a lane on a subscription shows tokens and "no dollar figure", a model call of unknown cost is listed as unknown, never as 0; the total is labelled "known".
- **Nothing leaves the machine unless you say `--send`.** With it the same text goes to your approval Telegram chats and a `MorningSent` receipt (chat count, outcome — no text) is written. Without it the command is read-only: no message, no receipt. Inside a test run `--send` is refused before any settings lookup.
- **Not in this change:** a scheduled 09:00 run and one message per project (plan row 28) — this is the command they would call; doctor here runs offline (no registry lookup).
- Tests: `src/morning.test.ts` (4) — every count against a seeded night, the window, doctor / backup lines (none, fresh, stale), the 24-line bound and redaction on a busy night, and the real CLI: screen, JSON with doctor, `--send` refused in a test run, no event written.

### `opengate pace`: spread a plan's limit until it resets (off by default)

- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **`pace` (home policy, `"pace": {"enabled": true}`; off unless set).** From how much of a subscription's rate-limit window is used and how long is left until it resets, pace gives a mode (`conserve` / `balanced` / `push`) and a recommended effort level per provider (Claude Code, Codex): used a lot early, lower effort so the rest lasts; used little, raise it so the limit is not left unused. The planner is a pure function, continuous in used % and time left: budget per remaining (optionally working-hours-weighted) hour against the burn measured between readings, or an even week when no burn is measurable; hysteresis on mode and effort; target (default 95 %) never above the ceiling (100 − reserve, default 3 %); the 5-hour window can only lower the answer. No recommendation from no data, a stale reading, a clock in the future, a window that has reset, or an unknown reset time.
- **Data, each reading labelled with its source.** Codex: its own session logs (`rate_limits.primary|secondary`: `used_percent`, `window_minutes`, `resets_at`), read-only; field names checked on a real host (codex-cli 0.171.0). Claude Code: the `rate_limits.five_hour|seven_day` the status line command receives (documented); no hook input carries them, so they arrive only when the operator's status line pipes its JSON to `opengate pace record` (silent, exit 0, loads no ledger). Written against the documentation, not verified live. Manual: `opengate pace set <claude|codex> --used <n> --resets "tue 03:00"`. No provider API, no credentials file, no unofficial endpoint.
- **When on, it applies the effort to new sessions, in documented and reversible places only:** `~/.opengate/pace/env.sh` (`CLAUDE_CODE_EFFORT_LEVEL` and `OPENGATE_PACE_*`; a shell sees it only if the operator sources it) and the single key `env.CLAUDE_CODE_EFFORT_LEVEL` in a project's *existing* `.claude/settings.local.json` when a session starts there (never created, never under the home `.claude`, never over a value pace did not write). Codex has no documented variable for reasoning effort: `opengate pace args codex` prints the documented `-c model_reasoning_effort="…"` override, otherwise Codex stays advice-only. The model tier is advice only. `opengate pace revert` undoes everything pace wrote and holds until `opengate pace apply`.
- **Surfaces.** `opengate pace [--json]` (status, projection, recommendation and the reason; estimates marked `~`), one SessionStart context line when on (`Pace: claude conserve → effort medium (80% used, 2.0d left) — tavana 21.12 14:00 varılır`), `paceStatusLine()` for `opengate status` / `opengate morning`. Receipts: `PaceChanged` on every mode or effort change (numbers and names only), `PaceSet`, `PaceReverted`. `docs/pace.md` says what is measured and what is estimated.
- **Effort bounds (owner decisions).** `minEffort` defaults to `medium` (was `low`): when the budget cannot sustain medium, pace stays at medium and reports when the ceiling will be reached (`tavana <date> varılır`, also in the session line and the status line); it goes lower only if the operator sets a lower `minEffort`. `maxEffort`, when not set, is the highest level the tool supports (Claude Code `max`, Codex `xhigh`), so pace raises effort automatically up to it; when set, it is never exceeded. No gate ask for `pace set` / `pace apply`: turning pace on is the approval (documented in `docs/pace.md`).
- **Estimated, not measured:** what an effort level costs relative to another (`effortCost`, configurable) and therefore every projection "at effort X"; and that the recent burn was produced at the effort pace last recommended.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> Tests: `src/pace.test.ts` (27: the two examples with the medium default and the dated warning, a 41 × 14 sweep of used % × hours left, a property sweep that effort is never below `minEffort`, never above a `maxEffort` the operator set and reaches the top level when none is set, a week lived under the planner, hysteresis, time zones and DST, the edges), `src/pace-data.test.ts` (7, synthetic fixtures), `src/pace-apply.test.ts` (9), `src/pace-cmd.test.ts` (8, including the real CLI and the SessionStart hook).

### `opengate verify-harness`: proof the gate is wired into a harness

- **`opengate verify-harness <claude-code|codex|hermes> [--json] [--days 7] [--live] [--no-probe]`** answers one question per harness and exits 0 (PASS) or 1 (FAIL), each check with a fix line. Three parts: **registration, read-only** (the harness's own hooks file or plugin names our gate and recorder; the entry point it names exists; Codex has a trusted hook hash, Hermes lists `opengate` under `plugins.enabled`; the MCP server entry is a warning, never a failure); **a synthetic decision through the command line read back from that registration** (one harmless call that must exit 0, one call a built-in `deny` refuses that must come back as exit 2 in that harness's wire shape, and both must leave `GateDecision` receipts); **evidence, read-only** (gate receipts from that harness in the ledger within `--days`; none is a warning, or a failure with `--live`).
- **What it never writes.** Nothing under `~/.claude`, `~/.codex`, `~/.hermes`, and nothing in the Opengate home: the probe runs with `OPENGATE_HOME` and `HOME` pointing at a throwaway directory that is deleted afterwards, with every `OPENGATE_*` variable of the caller removed. The refusal probe is a `deny`, not an `ask`, so it is put to no approver. The stated price: the probe is judged by the registered build's **built-in** policy, not the operator's policy file, and does not go through the warm daemon; only the evidence check shows the harness itself calling the gate.
- Tests: `src/verify-harness.test.ts` (20): a wired fixture home per harness passes with a real gate process and its files are byte-identical afterwards; each registration and wire-shape failure with its fix, using an injected runner. **Not verified here:** a run against this machine's real harness homes.

### `opengate statusline`: one line for a prompt, tmux or Claude Code's status line

- **`opengate statusline [--json] [--max-age 5] [--no-cache]`** prints `gate <normal|incident|HALTED> · [away ·] asks <n> · <trust ALL 3h | blanket <agent> 6d | grants <n> | trust off> [· pace claude:<mode> codex:<mode>]`. Mode: `halt.json`, then the newest `ModeChanged` receipt; asks: open remote approval requests (the `opengate approvals` list); bulk approvals: `StandingGrantCreated`/`Revoked` receipts of kind exact, blanket and all, marked `(suspended)` in incident mode, under a halt or with `approvals.blanket: false`; pace: `pace.enabled` in the home policy plus `pace/env.sh`. A part whose source this install does not have is left out (no `ModeChanged` receipt = normal; no pace switch = no pace part). Exit 0 always except a wrong option (2); an uncomputable status prints `gate ?`.
- **Cost and writes.** Served from `$OPENGATE_HOME/statusline-cache.json` (0600, atomic): a hit is four stats and a read, from a module that imports only node:fs/path/os and is answered by `cli.ts` without loading the full CLI. Refreshed after `--max-age` seconds, when `halt.json`/`away.json`/`policy.json`/`pace/env.sh` change, and when something in the line expires. A refresh opens the ledger read-only and folds only rows newer than the last one it saw (the first run reads the events table once). Nothing else is written: no receipt, no ledger row, no migration, no home created.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Measured (4-core host under load, Node 24):** the command's own work on a warm cache p95 0.24 ms (asserted < 20 ms in `src/statusline.test.ts`, skipped with the reason under heavy load); the whole process p50 101.5 ms / p95 145.4 ms, of which starting Node alone is p50 73.8 ms. **The < 20 ms target is the command's own work on a warm cache (p95), not the end-to-end shell render; a shell-readable file cache is noted as future work (owner decision, taken by the owner's agent; may be overridden).** Guide with the wiring for Claude Code, tmux, bash and zsh: `docs/guides/statusline.md`. Tests: `src/statusline.test.ts` (16).

### `opengate hint --usage` ends with a verdict: keep the hint, or recommend it off by default

- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **The keep-or-off verdict of plan v3 (E6) on `opengate hint --usage [--days 14] [--min-sample 30] [--json]`.** Under the existing measurement the report now prints: how often the hint was **visible** (hints handed per prompt in the window), the **visible usage** rate, and one of `KEEP` (visibly used >= 10 %), `RECOMMEND_DEFAULT_OFF` (under 10 %) or `INSUFFICIENT_DATA` (fewer than `--min-sample` measurable handings, default 30, or no hint at all). `--json` gains `prompts` and `verdict {rule, visible, usage, decision, reason}`.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **What is counted.** One unit is something the hint put in front of the agent whose use could leave a trace: a handed fact that was asked for again, echoed in a later tool call, or left no trace; or a pointer-mode turn (used = the agent recalled in it). "Cannot tell" facts are on neither side of the rate. The threshold is compared exactly (9.96 % is under it). The agent's prose answer is not in the ledger, so the true rate is at least the one shown.
- **It recommends; it changes nothing.** No policy, hook or setting is written; with `RECOMMEND_DEFAULT_OFF` it prints the line to turn the hint off on this machine (`opengate init --no-hint`, for the operator's own terminal) and says the shipped default is a release decision. Tests: `src/hint-verdict.test.ts` (9), `src/hint-usage.test.ts` unchanged (12). **Not run here:** the 30-day figure of a real home.

### `opengate ledger size`, and the design for ledger tiering and a scheduled external anchor (ADR-037)

- **`opengate ledger size [--json]`**: the home directory's total and its largest entries against the 1.0 target (1.5 GiB), `ledger.db` with its WAL, page count and the freelist a vacuum would give back, events and **stored payload bytes by event type and by age** (last 24h / 7d / 30d / 90d / older; the buckets do not overlap), what an age-based cold tier would move at 30 and at 90 days, and a projection for 30 / 90 / 365 days with the date the file alone reaches the target. Sizes are measured (`stat`, and `octet_length(payload)` from the record header); the projection is an estimate, marked `~`, and states its method (the last window's payload bytes per day, scaled by the file's bytes per payload byte, in a straight line, no pruning). Read-only: the ledger is opened with SQLite's read-only flag, never created or migrated, nothing is recorded; no payload content is read. One pass over the events table.
- **ADR-037 (design only, no migration, nothing moved):** `docs/decisions/ADR-037-ledger-tiering-external-anchor.md`. Tiering = offload the **payload** of old events into immutable cold SQLite segments while the row (ids, hashes, type, time) stays hot, so every id reference and every count keeps working and the row's own chain hash commits to the cold payload; a `PayloadsTiered` receipt binds each segment into the chain; `verify` checks linkage and segment digests, `verify --deep` recomputes everything; `maintain --tier` is a dry run with a plan lock, behind a verified backup; `maintain --hold <scope>` exempts a scope. External anchor = ADR-018's signed head written by an OS timer, first target a git remote (periodic signed commit of the chain head hash; RFC 3161 optional later; the backup hub is not an anchor), checked by `verify` and `doctor` (36 h), with what it does and does not prove. Cold-tier boundary 90 days. Both decided by the owner's agent on the owner's behalf; the owner may override. Rejected alternatives and the open measurements are in the ADR.
- Tests: `src/ledger-size.test.ts` (10).

### briefing card: `opengate brief set|show|rm <scope>`

- **`opengate brief set <scope> --text "…" | --file <path>`**, **`brief show [<scope>] [--json]`**, **`brief rm <scope>`** (plan v3 row 26). One card per project directory: the business context an agent should know there (customer, constraints, preferences), at most 200 estimated tokens (bytes ÷ 4) and 1,200 characters. At session start (`startup`, `clear`, and again after `compact`) the card of the nearest enclosing scope is added to the hint, one card, only when it exists; a scope without a card adds nothing. Each time, a `SessionHint` receipt names the card's receipt id.
- **Operator only.** `set` and `rm` refuse an agent identity and a session with no terminal (`src/actor.ts`, exit 2, nothing written); `show` is open. Run them in your own terminal, outside the agent.
- **No secrets, capped, receipted.** Text in which `redact.ts` finds a credential is refused by kind, without repeating it; so is an empty or oversize card and one with control or invisible characters. Every write is a `BriefSet` / `BriefRemoved` receipt (scope, sha256, tokens, actor, text). Cards live in `$OPENGATE_HOME/briefs.json` (0600) so the hint reads one small file; a card is told only while the receipt it names still carries the same sha256 and the operator as actor, so a card edited in the file without a receipt is never told, and the size and secret checks run again at injection.
- **Limits.** Tamper-evident, not tamper-proof: a process that can also append a forged `BriefSet` row to the ledger is the same user. The agent-run form is refused by the CLI; it is not (yet) in the gate's governance verb list. Whether cards reduce "wrong assumption" notes (the plan's acceptance) is not measured: no card exists yet on any real scope. Tests: `src/brief.test.ts`. Guide: `docs/guides/briefing-cards.md`.

### scheduled external anchor: `opengate anchor push --git <remote>`

- **`opengate anchor push [--git <dir-or-url>] [--branch <name>] [--dry-run] [--sign]`** (plan v3 row 48, ADR-037: git remote first). The signed chain-head anchor (head hash, event count, timestamp, Ed25519 signature of this device's key) becomes ONE commit on the `opengate-anchors` branch of a git repo you name, and that branch is pushed. History on the branch only grows (`anchors/anchor-<id>.json` per push, `anchor.json` = latest); the push never forces, so a remote that disagrees refuses instead of being overwritten. The commit is built in a throw-away repository under `$TMPDIR`: your own checkouts are never touched.
- **Remembered, so it can be scheduled.** After a real push the remote is kept in `<home>/anchor/git-remote.json` (0600) and a `ChainAnchored` receipt names it (user part stripped). `opengate anchor push` with no argument then reuses it: put it in cron yourself (`17 3 * * * opengate anchor push`); nothing here installs a schedule. `--dry-run` builds the commit and pushes nothing, remembers nothing, writes no receipt. A remote that is an option (`-…`), a transport helper (`ext::`), a non-git scheme, or a URL holding a password is refused.
- **`opengate verify` checks it when configured.** It reads the branch (fetch only) and confirms the latest anchor's head is still in the chain: OK, or `EXTERNAL ANCHOR CHECK FAILED` with exit 1 when the head is gone, different, or the signature does not verify. A remote that cannot be reached, has no branch yet, or whose latest anchor is older than `OPENGATE_ANCHOR_MAX_AGE_DAYS` (14) is a warning on stderr, not a verdict. Nothing configured: `verify` prints exactly what it printed before.
- **Limits.** "Signed" means the anchor's own Ed25519 signature (the device key is a file beside the ledger); `--sign` additionally asks git for its commit signature (gpg/ssh as you configured) and fails if git cannot. An attacker who holds both this machine and the remote's write access can still rewrite the branch; the value is a remote with its own access control. Tests use local bare repositories only (`src/anchor-git.test.ts`).

### database safety belt (`dbSafety`), off by default

- **`"dbSafety": { "mode": "ask", "idTypes": { "table.column": "char(36)" } }`** in the home or a project policy (plan v3 row 17). A shell call that writes to a database (`DELETE` / `UPDATE` / `INSERT` / `REPLACE` / `ALTER` / `DROP` / `TRUNCATE` through `mysql`, `mariadb`, `psql`, `sqlite3`; `-e` / `-c` strings, heredocs, `echo … | client`, a `.sql` file fed to the client; over ssh, in `docker exec`, behind a variable or alias (`shell-resolve.ts`); php / python / node / ruby / perl one-liners that execute SQL) asks unless every write sits in ONE explicit transaction of one client session with a row-count check before the `COMMIT` (`ROW_COUNT()`, `changes()`, `GET DIAGNOSTICS`, affected rows / `rowCount`, or a `SELECT COUNT(…)` guard). A schema change or `TRUNCATE` always asks (MySQL commits DDL implicitly). Integers compared with a column declared as text in `idTypes` ask even inside the pattern: the 15.10.2026 incident (an int cast on a `char(36)` id, 11,784 rows deleted) is a red test. The gate never connects to a database.
- **Only tightens.** Applied after the rules, it turns an `allow` into an `ask`; a `deny` stays, and an operator's own `allow` rule still decides first. Not a Cedar pack: packs compile to `deny` only and this needs `ask` plus statement order. No CLI verb writes the key; the operator edits the policy file.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Measured.** Red corpus 40/40 ask, green corpus (SELECT / SHOW / EXPLAIN / mysqldump / the safe pattern) 0/21 asked (`src/db-safety.test.ts`, SQL assembled at run time). Replay over this host's ledger, read-only, counts only (`scripts/db-safety-replay.ts`): 359 of 52,710 distinct shell commands would ask (0.68%; 361 of 53,615 calls, 0.67%), every ask counted as a possible false alarm (upper bound; the commands were not read, so true writes are in that number). Every scan is linear and capped at 256 KiB (a longer command that names a client asks); 19 hostile 250 KB shapes each under 2 s in the test. Guide: `docs/guides/db-safety.md`.
- **Not covered:** SQL piped in from a generator, a `.sql` file the gate cannot read, ORM calls without SQL text, MCP database tools; `doctor` does not show the key yet and policy sync does not name its removal as a loosening.

### container-escape: a container with host-level power asks

- **Built-in ask rule.** `docker|podman run|create` (also `container run`, `compose run`, `docker-compose run`, behind `sudo`, `-H …`, a full path) asks when the command line itself grants host-level power: the engine socket (`docker.sock` / `podman.sock`, as `-v`, `--mount` or a path), `--privileged`, `--network|--net host`, `--pid host`, `--ipc host`, `--cap-add ALL` or `SYS_ADMIN`, the host root as a bind (`-v /:…`, `--mount source=/`). Ask, never deny; plain `run`/`ps`/`logs`/`build`/`exec`/`compose up` are untouched (`docker build --network host` too: a build is not a started container). A compose file's own `privileged: true` is not read. Lease level 3, like the other destructive-class asks.
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Tested** in `src/container-escape.test.ts`: 32 red, 24 green, ask-not-deny, and 250 KB adversarial lines (no exponential/quadratic growth). New regex also covered by the ReDoS battery (it runs every built-in rule).

### network boundary tripwire (test only)

- **`src/network-boundary.test.ts`.** Scans every non-test file under `src/` for network call sites (global `fetch`, `node:http|https|http2|net|tls|dgram|dns`, `WebSocket`, a `curl`/`wget` child process) and fails when a file outside `NETWORK_ALLOWLIST` has one. The list holds 45 files, each with a one-line reason (outbound channel, listener, local model host, sync hub, update). A stale entry (a file that no longer calls out) fails too. Source-text tripwire for a NEW call site, not proof that no other path exists. No runtime change.

### failure immunity, shadow first (`immunity`), off by default

- **`"immunity": { "mode": "shadow" | "advise", "minFailures"?, "days"? }`** in the home policy (plan v3 row 23). When the exact same call (a shell call = whitespace-collapsed command + cwd; any other tool = its whole input) has failed `minFailures` (default 3) times in a row and nothing identical has worked since, the gate notes it on the decision receipt (`immunity: {mode, sig, failures, advised}`); in `advise` it also adds one line to the allow reply (`additionalContext`: count and date, never the command). It never blocks, never asks, never touches a deny. The gate reads a small hash table, not the ledger: `opengate immunity refresh` writes `~/.opengate/immunity.json` (0600); a missing, stale, broken or oversize table is a missed advice.
- **`opengate immunity [report|refresh|show]`.** `report` counts the calls made while their exact signature was already at the threshold and how often they failed again, split `none` (off) / `shadow` (the control) / `advise`; it says "not comparable" until each of shadow and advise has 20 such calls. `docs/guides/failure-immunity.md`.
- **Not verified live:** that a harness passes a PreToolUse `additionalContext` to the model (Claude Code documents it). The shadow receipts are the part to rely on. `src/immunity.test.ts`: 15 tests (signatures, table, gate off/shadow/advise/deny/broken table, report).

### team rules: a device can opt out (`rules skip`)

- **`opengate team hub rules skip on|off|status`.** The owner's own `rules publish` was rewriting his own `~/.claude/CLAUDE.md` on his next `sync` (todo 320). A device can now opt out: with `skip on` (a flag file in this device's hub directory, receipted `RulesSkipOn`/`RulesSkipOff`, refused for an agent identity) `sync` writes no team block into any file, and a block applied earlier comes out like a withdrawal (file back byte-identical, `RulesRemoved`). `skip off` re-applies on the next sync. `rules status` shows `SKIPPED` (`skipped: true` in `--json`). Default behaviour is unchanged: nobody is opted out until they say so; whether the owner's device should default to skip is left to the owner. `src/team-rules-skip.test.ts`.

### engagement scope: offensive tools need a scope file (control layer only)

- **`$OPENGATE_HOME/scope.json`** (`{"targets": ["10.0.0.0/24", "*.lab.example.com", "app.example.com"], "until": "2026-12-31T00:00:00Z", "outside": "ask"|"deny", "note": "…"}`). Golden Gate attacks nothing; it only decides whether a scanner/exploitation tool (nmap, masscan, zmap, nikto, gobuster, ffuf, feroxbuster, wfuzz, dirb, nuclei, wpscan, enum4linux, dnsrecon, sqlmap, hydra, medusa, patator, ncrack, msfconsole, crackmapexec, netexec) may be pointed at a target. Read at the gate, one failed read when absent.
- **Default (no file): the tool asks** ("no scope file"); nothing else changes, nothing is denied. A corrupt or expired (`until`) scope counts as none. With a scope: every target on the command line (IPv4, CIDR, `a.b.c.d-e` range, host, URL host) must be inside `targets` (exact, `*.domain` = subdomains only, IPv4 CIDR), else ask (or deny with `"outside": "deny"`); a target that cannot be read (`$VAR`, `-iL file`, none) asks. In scope, a destructive mode (sqlmap `--os-shell|--dump|--file-write…`, any hydra/medusa/ncrack run, `msfconsole -x/-r`, nmap `--script exploit|brute|dos|vuln`) still asks.
- **Audit trail:** the GateDecision receipt carries `scope: [{tool, targets, verdict}]` for every offensive call (verdict `in scope`, `ask: outside scope`, …): one record of every target aimed at.
- Only tightens (allow → ask/deny; never loosens a policy decision). Matched at command position (behind `sudo`, `env`, `timeout`, `proxychains`, a path, a pipe, `bash -c`); a scanner named in prose, a package or a file is not a call. `scope.json` is governance state: writing it from the shell asks (policy.ts GOV_STATE).
- **Limits:** a scanner hidden behind a script, a Makefile or an interpreter one-liner is not seen (alarm, not cage); host names are matched as written, DNS is not resolved (a name in scope that points elsewhere is not detected); IPv6 CIDR entries are not supported (exact addresses only).
- <!-- claim: illustrative — figures measured by each pull request on its own branch (see the PR and its tests); not re-measured on the integrated build --> **Tested** in `src/engagement.test.ts` (12 tests: parsing, matching, in-scope/outside/unknown/destructive, expiry, corrupt file, bounded work on 20 KB lines, gate integration with approver, receipt).

### scope: allowed targets for ssh/scp/curl/wget/nc, and a UTC time window (stacked on engagement scope)

- **`"network": true` in `scope.json` (opt-in, off by default).** The target check of the engagement scope also covers ssh, scp, sftp, rsync, curl, wget, nc, ncat, netcat, telnet: a host they name that is not in `targets` asks (or denies with `"outside": "deny"`). Loopback / `localhost` are always allowed; a call that names no readable host (an ssh alias) is not asked; an expired or missing scope leaves these tools alone (they are not offensive tools). Receipts list the hosts on the GateDecision (`scope: [{tool, targets, verdict}]`).
- **`"hours": "HH:MM-HH:MM"` (UTC, end exclusive, may wrap midnight).** Outside the window, every call the scope governs asks. A malformed value makes the file corrupt (offensive tools ask, as with no scope).
- Without the file or with `network` unset nothing changes. Limits as in the base PR: matched at command position only, no DNS resolution, `host:file` without `user@` is not parsed by scp.
- **Tested** in `src/engagement.test.ts` (3 more tests: opt-in on/off, loopback and prose, hours incl. wrap and bad values).

## 0.9.0-beta.34 — team hubs: owner-signed rules, named hubs, served from your own host (2026-12-12)

- **Team hubs served by `opengate hub serve`: several client hubs on one process, one directory each.** A request for `<prefix>/v1/…` is served from the hub named by the last path segment of the prefix (`https://hub.example.com/himex/v1/heads` → `<dir>/hubs/himex`), each hub with its own records, `.hub/authorized.json`, replay cache and watchers: a key authorized on one hub means nothing on another, and one hub's files are not reachable through another's name. `opengate hub authorize|deauthorize|keys <…> --hub <name> [--dir]` manage a named hub's devices (`authorize --hub` creates its directory); an unknown name is a 404 (a signed device gets a 403 that names the exact `hub authorize … --hub <name>` line) and creates nothing. A server with no `hubs/` directory and keys in `--dir` behaves exactly as before (a path prefix is ignored). Tested end to end over real HTTP on 127.0.0.1 in `src/team-hubs-http.test.ts` (owner create, policy, rules, invite, join from a separate home, approve, sync, isolation, 401/403/404).
- **Joining a served hub needs only the URL and the invite code.** `team hub invite` on a server hub now also admits the invite's one-time key on the hub (`createInviteOnHub`); `team hub join` uses that key once to admit the joiner's device, and the server refuses a second admission by the same invite key (`403 this invite key has already admitted a device`). The joiner never needs a shell on the hub host. Fixed on the way: a named hub's HTTP requests were signed with the real home's identity while its records are written under the hub's own identity (every write was a 403); they are now signed with the hub's own identity (`hubForNamed`), which also keeps device keys per hub. `team hub create` / `join` refused by the hub no longer leave a half-made team behind that blocks the retry; the refusal names the fingerprint and `--hub <name>` to authorize.
- **Web panel v2 `/team` shows every hub** (default and each named hub: name, members, pending asks, approvals so far), from each hub's last-sync cache. `/api/team` gained `hubs: [{name, hub}]`; `hub` is unchanged. Test: `src/panel-web-team.test.ts`.
- **Test fix:** the REAL-gate-process auto-mode test in `src/panel-approve.test.ts` waited a fixed number of short sleeps for the spawned gate's ask and failed under load; it now polls until a generous wall-clock deadline (same assertions).
- **Not tested:** the ssh hub transport on this machine (`ssh -o BatchMode=yes localhost true` fails with a host-key error; `src/team-hubs-transports.test.ts` skips it with that reason). TLS and the reverse proxy are documented, not exercised (`docs/team.md` §10). An invite's key stays authorized on the hub (it admits one device only) until the operator runs `hub deauthorize`.

- **Named team hubs: approvals routing, phone and panel (gap fixes on top of multi-hub).** An `ask` in a directory mapped to hub X (`team hub map`) is routed by X's signed `route`/`quorum`, published to X and resolved by X's approvers (X's route first, the default hub's route as before if it does not match; unmapped directories and default-hub behaviour are unchanged byte for byte). The bridge mirrors the asks of every hub the operator belongs to into the local approvals, labelled `[hub <name>]` (reason, `hub` field of `ApprovalRequested`, panel chip); the Telegram button signs the answer to the hub the ask came from and checks the role on that hub; panel `/api/team-hub` lists `hubs[]` and `team.decide` takes `hub`. New: `team hub sync --all-hubs | watch --all-hubs`. `team hubs status` shows a vanished folder hub as an error without `--refresh` (one stat) and every row carries `rules {version, hubVersion, appliedVersion, inSync, …}` (offline). Tests: `src/team-hubs-routing.test.ts`, `src/team-hubs-status.test.ts`, `src/team-hubs-transports.test.ts` (two named hubs side by side over git, WebDAV (wsgidav) and S3 (`rclone serve s3`); skips with a reason when the tool is missing; ssh needs a passwordless `ssh localhost`). Limit: two hubs publishing `--target user` rules share one block in `~/.claude/CLAUDE.md`. Docs: `docs/team.md` §4b (compatibility with beta.32, measured) and §9. Live check done once by hand: with a `--target project` block synced into a scratch repo, `claude -p` (Claude Code 2.1.329, cwd = that repo) quoted the block's first rule line and followed it.

- **Team hub: owner-signed Claude/Codex rules.** `opengate team hub rules publish <file.md> [--target user|project] [--precedence below-repo|above-repo] [--lang tr|en]` (owner only) signs a text up to the size limit (`TEAM_RULES_MAX_BYTES`) and puts it on the hub sealed to the members, like the team policy (version +1, receipt `RulesPublished`). On `team hub sync` each member verifies the owner signature and writes it into a marked block (`<!-- opengate:team-rules:start v=N hub=<team> … -->`, distinct from the starter working-rules block, which is never touched) in `~/.claude/CLAUDE.md` (HOME respected; created if missing) and `~/.codex/AGENTS.md` if it exists, or, for `--target project`, in the `CLAUDE.md`/`AGENTS.md` of `sync --dir <repo>` (the repo is remembered). Idempotent: same version again leaves the file byte-identical; nothing outside the markers is changed; receipt `RulesApplied` (version + sha256). Default `below-repo` appends the block at the end and says the repository's own CLAUDE.md/AGENTS.md and any safety/approval gate win on conflict; `above-repo` (only when the owner passes it) puts it at the top after an optional H1 and still never overrides a gate. An unsigned, invalid-signature or older-version object is not applied (`RulesRefused`), a hub that shows an older version than the device already applied is refused, and a locally edited block is restored on the next sync with a `RulesRestored` receipt that names the file. `rules show`, `rules status [--json]` (per file: applied version, in sync yes/no), `rules remove` (signed withdrawal; members' files return byte-identical to before the first block, a file we created and that is empty again is deleted). The agent-run form of `team hub rules publish|remove` asks at the gate as a governance verb; the members' passive apply during `sync` does not. Docs: `docs/team.md` §4b. **Not verified:** a live Claude Code session reading the block; tests use temp HOME/OPENGATE_HOME dirs and a folder hub. Note: `team hub policy publish` itself is not in the gate's governance verb list at this commit; only the new rules verbs were added.

## 0.9.0-beta.33 — blanket approval: Genel onay (2026-12-11)

- **Blanket approval ("Genel onay").** One human action approves every `ask` of ONE agent for a period (default 7 days, capped by `approvals.standingMax`). Telegram: a fifth button `Genel 7 gün` under `Bir kez · 1 gün · 7 gün · Reddet`, with a confirmation step (`Emin misin? Tüm sorular 7 gün sormadan geçer` / `Vazgeç`): the first tap decides nothing, only the signed confirm approves the call once and makes the blanket. Terminal: `opengate approve --all [--agent <name>] [--for 7d]` (operator terminal only; `--agent` may be left out while the waiting asks all belong to one agent). Agent sessions can never create one.
- **Scope and exclusions.** Any tool, input, directory and session of that agent; another agent still asks. Never covered: a deny (including a shipped refusal turned into a question), an ask raised by injection taint or a judge escalation, a team-routed ask, a `via:"none"` scope. The class `governance` (the gate's own policy, package, hooks, ledger; disabling or pausing the gate) still asks by default.
- **Policy (home only).** `approvals.blanket: false` turns it off (existing blankets stop matching and show as SUSPENDED); `approvals.blanketExclude` lists the classes a blanket never passes (default `["governance"]`; `[]` means everything that is an ask; unknown names are ignored, a non-list keeps the default); `approvals.standing: false` also turns it off.
- **Receipts and surfaces.** `StandingGrantCreated/Used/Revoked/Refused` with `kind: "blanket"`; every pass is also a `GateDecision` with `approver.via: "blanket-grant"`. `opengate grants` marks it `BLANKET` with expiry and use count; `opengate revoke <id>|--all` ends it; `opengate doctor` shows an active blanket as a `!!` warning.
- Telegram callback data gained three codes (`g` arm, `b` confirm, `c` cancel) inside the existing 64-byte HMAC-signed shape (51 bytes); the step is covered by the MAC, and a surface that does not implement the two-tap flow (live panel, web link, bridges) refuses a blanket button instead of reading it as an approve. Docs: `docs/concepts/approvals.md` (Blanket approval), `docs/guides/phone-approvals.md` (§5c, Turkish), CLI reference regenerated.

## 0.9.0-beta.32 — standing approvals: Bir kez · 1 gün · 7 gün · Reddet (2026-12-11)

- **Standing approvals.** An approval can now last for a duration instead of one use: Telegram buttons `Bir kez · 1 gün · 7 gün · Reddet`, `opengate approve <id> --for 1d|7d|<n>m|h|d` (default stays once), and the live panel's Approve 1 day / 7 days. The grant matches the EXACT same call only: same agent, same tool, byte-identical canonical bound input (the one-time approval's own rule: `timeout`/`background`-style parameters are not part of it), same cwd. It is **not** bound to a session, so a new, resumed or sub-agent session of the same agent matches; it can only be created by a human answer (signed button, operator terminal, panel), never from inside a session. Any other byte, directory, tool or agent asks again.
- **`opengate grants [--all] [--json]`** lists active grants (id, agent, tool, redacted input, cwd, expiry, uses; critical class marked); **`opengate revoke <grant-id>|--all`** ends them (operator terminal; an agent identity is refused). Grants expire on their own. A newer grant for the same call replaces the older one.
- **Receipts.** `StandingGrantCreated`, one `StandingGrantUsed {grant, use}` per call a grant let through (plus the `GateDecision` with `approver.via: "standing-grant"` and `standing_grant`), `StandingGrantRevoked`, `StandingGrantRefused`. State is the hash-chained ledger only. The input is never stored: a SHA-256 fingerprint and the redacted approval summary.
- **No class exclusions, with a warning.** Critical classes (production database writes, deletes, deploys/publishes, the gate's own governance, and any ask the gate cannot classify) can get 1d/7d too. The phone message adds `⚠ kritik (<sınıf>): 7 gün boyunca bu birebir komut sormadan çalışır`, the CLI answer says `critical class`, and the class is on the receipts.
- **Policy (home only).** `approvals.standing: false` turns it off (no buttons, `--for` refused, existing grants stop matching and show as SUSPENDED); `approvals.standingMax` caps the length (default `7d`, `1m`–`30d`; lowering it also shortens existing grants; an invalid value is ignored). `doctor` shows `standing approvals: N active grants …`.
- **Never applies** to a `deny`, to an ask raised by the injection taint or a judge escalation, to a team-routed ask, or to a scope whose approver is `none`; web-link, e-mail, Slack/Discord and team answers stay once-only; the MCP/ACP proxies do not consult grants. A deferred (Hermes, sealed-resume) ask answered with a duration has its one-time approval marked spent into the grant.
- Telegram callback data gained two codes (`d` 1 day, `w` 7 days) inside the existing 64-byte, HMAC-signed shape; the span is covered by the MAC, so a "1 gün" button cannot be turned into "7 gün" or a plain approve. Docs: `docs/concepts/approvals.md` (Standing approvals), `docs/guides/phone-approvals.md` (§5b, Turkish).
- **Test environment note (no code change).** The five `src/ablation*.test.ts` tests that failed on a sandbox whose `TMPDIR` sits under `$HOME` already take their scratch root from `src/ablation-tmp.testkit.ts` (a legal arena outside the real home); the isolation checks in `src/ablation.ts` are unchanged and strict. The full suite passes on the release commit.

## 0.9.0-beta.31 — package renamed to @sudoemru/open-gate on npm; first npm publish (2026-11-30)

- **The npm package is now `@sudoemru/open-gate`.** npm refused the unscoped name `open-gate` ("too similar to an existing package"), so beta.30 and earlier were never published there. The command stays `opengate` (`bin` unchanged). Install with `npm install -g @sudoemru/open-gate@beta`. The release tarball is `sudoemru-open-gate-<version>.tgz` (what `npm pack` writes for a scoped package); `scripts/install.sh` / `install.ps1`, `opengate update` (registry URL, tarball name, install layout), the install-path guard and the self-install ask rule, `doctor` and the docs use the new name from one constant (`src/pkg-name.ts`).
- **Old installs keep working.** `opengate update` still recognises a global copy installed under the old name (`node_modules/open-gate`) and replaces it with the scoped package (the old package is removed first, because both own the `opengate` bin link); the installers do the same. The gate keeps asking for `npm i -g open-gate…` and `./open-gate-*.tgz` too.
- **First npm publish** from the GitHub release workflow, with provenance.
- **CI test fixes for node 22:** a deadline timer must not be unref'd (it settles the caller's await), and the backup CLI test sets its own backup key.
- **Several team hubs in one home — one per client company** (`src/team-hub-map.ts`, `src/team-hubs.ts`). Every `opengate team hub <verb>` takes `--hub-name <name>`; a named hub lives in `$OPENGATE_HOME/hubs/<name>/` with its own owner key, device X25519 key, epoch keys, invites, signed policy, sync cursor and view cache (nothing shared between hubs but the ledger). Without the flag the old single-hub layout is the implicit default hub, byte-identical (no migration). Named-hub identities are not added to the memory-trust roster (it is keyed by name). Test: a member of hub A cannot read hub B, and an op signed for A is not an op of B.
- **Gate with several hubs.** `opengate team hub map <dir> --hub-name <name>` / `unmap <dir>`: a working directory under a mapped directory is also judged by that hub's owner-signed policy, as a second floor beside the default hub's (which still applies everywhere). Unmapped = default hub only. Layers only tighten; an unreadable map file or a tampered hub policy makes that directory `ask`. Not wired for named hubs: team-approver `route` and the Telegram bridge (default hub only) — documented in `docs/team.md` §9.
- **`opengate team hubs list|status [--json] [--refresh] [--summary]`** (read-only, never a governance ask): one row per hub — name, type (never the address), my role, members/devices, oldest last-seen, policy version, pending team asks, approval lag, last sync time and error; an unreachable hub shows its error while the others report. `--summary` prints a one-line Turkish summary for Telegram. `team hub sync|watch` record each hub's last sync in `team-hubs-sync.json`.
- **Governance:** `team hub create|join|transfer give|transfer accept|map|unmap` now ask when an agent runs them (they were not classified before); `team hubs list|status` and `team hub status` stay free. Docs: `docs/team.md` §9 (TR).

## 0.9.0-beta.30 — vault: phone-safe secret intake and use-without-seeing, fleet lane failure classes (2026-11-28)

- <!-- claim: illustrative — configured link lifetime limits in src/secret-request.ts (default 10 min, min 30 s, max 1 h) and the 10-per-hour / 5-try constants, not measurements --> **`opengate secret request <name> [--label …] [--kind password|token|login] [--username u] [--origin https://…] [--ttl 10m]`** (new). Creates a one-time, short-lived (default 10 min, 30 s to 1 h), single-use link on the existing approval web page (`/s/<link>`, same listener, same optional TOTP) and sends the operator its label and link on the approval channel (Telegram). The operator types the value into a masked mobile form (repeat field; username for `login`); it is written straight to the OS keychain under `<name>`, with username/origin/label in a non-secret `vault-meta.json`. The asking agent only gets `stored | pending | expired | cancelled` (`opengate secret wait <name> [--timeout 10m]`, `secret status <name>`, `secret cancel <name>`). The link is never printed, returned to the agent or written to the ledger (only its hash is on disk). Used, expired, foreign or unknown link: the same 410; wrong CSRF/TOTP counts toward a 5-try lock; same-origin enforced; 10 requests per hour; a newer request for a name cancels the older link; `opengate*`/`kapi*` names refused. If the page or Telegram is not set up nothing is created and the command says how to start it (exit 3). Ledger: `SecretRequested`, `SecretRequestStored|Expired|Cancelled|Failed` with name/label/kind/outcome only.
- **Use without seeing.** `opengate secret exec --env VAR=vault:<name> [--env …] -- <cmd…>` runs the command (no shell) with the value injected as an environment variable; stdout/stderr pass through a streaming redactor that masks the value and its JSON, URL, hex, base64 (three alignments) and base64url forms, also when split across chunks; the exit code is passed through; loader variables (`PATH`, `LD_*`, `NODE_OPTIONS`, …) cannot carry a secret. `opengate secret fill --login <name>` prints `{name, username, origin, label}` (never the password); `--to-stdin-of -- <cmd…>` pipes the password into a command's stdin with the same masking. Receipt `SecretUsed` carries secret names, the program's basename and the exit code. **Limit:** a command the agent writes can transform the value before printing it, which no redactor stops.
- **Gate.** An agent's `secret exec` and `secret fill … --to-stdin-of` ask (the governance rule, like `secret get --reveal`, which stays refused outright for agent identities in the CLI); `request`, `wait`, `status`, `cancel`, `list` and `fill --login` stay free.
- <!-- claim: illustrative — the MCP schema token budget is the configured SCHEMA_TOKEN_BUDGET constant checked by src/mcp.test.ts, and 1880 is that test's own static estimate of the schema size, not a measured session --> **MCP: `secret_request` and `secret_status`** (30 tools now; the schema budget went 1700 to 1900 tokens for these two, the test's own estimate is about 1880). Replies are state words, names and labels; never the link or a value. No MCP tool reads, sets, execs or fills a secret. `secret_request` needs the stdio server (it sends a message).
- **Fleet: lane failures are classified** (`usage-limit`, `auth`, `bad-model`, `transient`; `src/lane-failure.ts`). A permanent failure (usage limit, not logged in, unknown model) is not retried blindly; the conductor makes one hop to the plan's fallback lane when one is set, and the failure class is written on `todo --run` receipts. Transient failures keep the existing retry. Details in `docs/guides/fleet.md`.
- **Docs:** `docs/secret-intake.md` (EN + TR, flow, threat notes, limits), getting-started "Secrets from your phone" (EN + TR), `docs/telefon-onayi.md` section 8. **Not verified:** a live Telegram message and a real phone; tests use a fake keychain, a fake Bot API and the real CLI against the file vault.
- **Security fixes (audit round 1).** An independent audit of the vault found and these fixes close:
  - Gate: the governance rules (`secret exec`, `secret fill --to-stdin-of`, `secret get --reveal`, `approve`, `policy allow`, `halt`, `init`, `update` and the other governance verbs) were bypassed by shell quoting, backslash escapes, backslash-newline continuation and simple `NAME=value` variables. The gate now also matches them against a plain-shell-words view of the command (`src/command-plain.ts`); it only adds asks. No CLI refusal was added for `exec`/`fill` (an approved ask must still run).
  - Redactor: base64 wrapped at 76 (coreutils) and 64 (PEM) columns, LF or CRLF, is masked.
  - `secret exec` / `fill` refuse the `opengate*` / `kapi*` names that `secret request` refuses; the child does not inherit `OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT` or any `OPENGATE*`/`KAPI*` variable containing TOKEN, SECRET, KEY or PASS; death by signal exits 128 + signal number.
  - Secret form: a POST with neither `Origin` nor `Sec-Fetch-Site: same-origin` is refused; the body cap fits a full-length multibyte value and an over-long value gets a "too long" page instead of the dead-link 410; the TOTP code is spent only after the typed value passes validation.
  - Documented, not fixed (`docs/secret-intake.md`): values of 5 bytes or fewer (and 1-3 character values garbling output), lowercase `%xx`, `\uXXXX`, `\/`, double-URL and reversed encodings are not masked; loader/behaviour variables (`HOME`, `GIT_ASKPASS`, ...) remain valid `--env` targets.
- **Security fixes (audit round 2).** A second independent pass on the release candidate found these, now closed:
  - Redactor: wrapped base64 leaked when the output arrived in chunks that split a line inside the block (the held tail started mid-line, so the block no longer matched). `push()` now holds back to the previous line end while the tail looks like the start of a wrapped line; a child that prints no newline is still released after a bounded hold (<!-- claim: illustrative — HOLD_LINE_CAP, a configured constant in src/secret-exec.ts --> 8192 characters). The block scan walks line ends instead of one regex repeat, so a very large single push no longer overflows the stack and near-miss lines are scanned in linear time.
  - Gate: a governance verb built by an expansion the plain view cannot evaluate (`opengate secret $(printf exec)`, backticks, `${X:-exec}`, `ex?c`, `$"exec"`, `policy ${A:-allow}`, `get tok --${A:-reveal}`, `set -- exec; … $1`, `echo exec | xargs opengate secret`) was not asked. New fail-closed ask: the gate binary at a command position followed by an unresolved expansion or glob in its next two words (for `secret get|fill` anywhere in the command), or fed by `xargs`. Plain-view fixes: `$` before a quote, assignment values made of several quoted pieces, and a second substitution pass (`A=ex; B=${A}ec`). It only adds asks.
  - Gate speed: the package-manager self-install rule re-read the command from every `;` and was quadratic on a long chain of assignments; above the scan cap it now skips the search and asks if npm, pnpm, yarn or bun is named at all (the same shape as the governance rule).
  - `secret exec` / `fill`: the child now drops every variable whose name starts with `OPENGATE` or `KAPI` (case-insensitive) except `OPENGATE_HOME`, not only those with TOKEN/SECRET/KEY/PASS in the name (webhooks, DSNs, chat ids and `kapi_tok` were kept). Reserved names are one shared check: `opengate*`, `open-gate*`, `open_gate*`, exact `kapi` and `kapi-`/`kapi_`/`kapi.` prefixes; a word such as `kapital` is no longer refused.
  - Documented, not fixed (`docs/secret-intake.md`): the secret form accepts `Sec-Fetch-Site: same-origin` alone as proof of origin (a script can set it; the link and CSRF token are still required), does not compare the scheme or userinfo of `Origin`, and the redactor unwraps base64 only at the two widths it knows (other widths, indented or prefixed lines, tabs, JSON-escaped newlines and the urlsafe alphabet are not masked); a block that holds the secret is replaced whole.

## 0.9.0-beta.29 — working rules take precedence (top of CLAUDE.md), rules v2, `opengate rules check` (2026-11-26)

- **The working rules now win.** The block is written at the TOP of `CLAUDE.md` (and `AGENTS.md` if present), right after an optional first `# Title` line, and starts by saying it overrides any conflicting instruction elsewhere in the repository's docs; on a conflict the agent follows the working rule, mentions it once in its report and does not loop (EN and TR). A block appended by beta.28 moves to the top on the next `opengate rules add` / `init --profile starter` (idempotent after that); `rules remove` still restores the file byte for byte. A session that starts in a project with the block gets one extra line, `Working rules (opengate) override conflicting repo rules` (starts only, nothing on resume/compact, no rule text).
- **Rules v2 (still 9 rules, EN/TR, under 25 lines):** a status tag (VERIFIED/INFERRED/UNKNOWN/PENDING) only where an audit or decision record needs it; read at most the one matching document plus the rules; a module/screen marked done is frozen unless the owner assigns new work; one PR per task, no "stacked on" chains, no same-day follow-up "fix" PR without a new owner request (fold fixes into the open PR); with an owner-only step pending (merge, deploy, approval) stop and list it once; after the done-check passes write a 3-line handoff (done / not verified / next) and stop.
- **`opengate rules check [--dir d] [--json] [--lang en|tr] [--write-suggestions <file>] [--strict]`** (new, read-only, deterministic, no model). Scans `CLAUDE.md`, `AGENTS.md`, `ADMIN.md` and the `*.md` files named in `CLAUDE.md`'s tables (one level, at most 30) for six kinds of conflicting instruction (status tag on every claim, read-first chains, first-time-in-a-session loads, owner-blocking chains, "Walked"/"Next pass" tables, mandatory list updates) and prints `file:line`, the text, the winning working rule and a replacement sentence. `--write-suggestions` writes a markdown patch proposal and refuses to overwrite a scanned document; the project's docs are never edited. Heuristics are regexes: expect some false positives (decision-record history) and misses; review before applying.

## 0.9.0-beta.28 — starter profile for plain users with working rules, leases (time-boxed standing approval), no built-in refuses in silence (2026-11-26)

- **`starter` profile, the default of a FRESH `opengate init`** (no policy file and no ledger yet). A standing, narrow release of built-in asks (`src/starter.ts`, reusing the lease machinery: re-judged without the released rules first, a "never" row can never be listed): pushes and other remote writes, hard reset / discard in a git repo, deleting project files git tracks or that are build output, destructive SQL against a project sqlite file or localhost. Force-push, remote deletes, `rm -rf` outside the project or of ignored data, non-local `DROP`/`TRUNCATE`/`DELETE`, deploys, secrets leaving the machine and every lease "never" row keep asking. Existing installs are untouched (one hint line); opt in with `opengate init --profile starter` or `opengate profile set starter`, back with `opengate profile set standard`. `profile set` is governance (an agent running it asks).
- **An approved ask is not repeated.** With the starter profile the identical call (tool, input, session, cwd) approved once is allowed for 30 minutes (`approved earlier in this session` on the receipt; hash of the call only, no text). "never" rows and operator rules are asked every time. Evidence is the ledger: a `GateDecision` that ended `allow` after an ask, or an `ask` whose call then ran.
- **Working rules (`opengate rules add|remove|show`, written by `init --profile starter`).** A 9-rule block (EN/TR, under 25 lines) between marker comments in `CLAUDE.md` (and `AGENTS.md` if it exists): one goal and a done-check per task, stop at the first owner-only block and ask once, recall before exploring, verify before "done", small PRs, decide once, todo for unfinished work, lean context, measured numbers. Idempotent; removal restores every byte of your text. Also in the bundled skill. Text for the agent, not ledger facts.
- <!-- claim: illustrative — synthetic hand-built corpus of 112 routine Claude Code calls (src/starter.testkit.ts), decided by the shipped rules under the starter profile in a unit test; not a real ledger, not measured on any user's session -->Measured on a synthetic Claude Code session corpus (`src/starter.testkit.ts`, 112 routine calls; not a real ledger): asks per 100 calls 5.4 → 0 (shipped default), 9.8 → 0 (with `outbound: "strict"`); the 17 irreversible held calls and the 13 never-relaxed probes decide exactly as before. Pre-existing gap noticed, not changed here: a write to `/etc/ssh/sshd_config` is not held by the shipped default.

- **`opengate lease grant --level <1|2|3> --for <dur>` / `lease status` / `lease revoke`.** A standing approval for a window of time (default ceiling 24 h, `--max-ok` up to 7 d). While it is live, built-in asks up to its level are allowed, with a receipt that names the lease (`lease <id> level <n> until <time>`); level 1 routine (hosts off the allowlist, installs, infrastructure apply), level 2 risky but recoverable (remote and database writes, secrets leaving for your own hosts), level 3 everything else a built-in rule stops. Never released by any level: your own rules, the gate's own configuration/governance/ledger, `policy allow`, `lease grant`, answering approvals, ssh login and hook files, raw device writes and filesystem formats. The call is re-judged with every rule the lease does not release, so a compound command that also trips one of those stays asked. Stored under a new top-level `leases` key (older versions ignore it and keep asking; never synced). An agent running `lease grant` is turned into an ask like `policy allow`; the receipt carries the actor. Telegram message on grant, revoke and (from a detached timer) expiry; `doctor` shows an active lease; `policy prune --expired` drops expired ones. The level table is one object in `src/lease.ts`, printed in `docs/reference/policy.md`; an unlisted built-in is level 3. **Limits:** granting from the phone is not built (backlog #L1); the expiry message needs the timer process to survive (a reboot kills it, the lease still ends on the clock); `outbound: strict` rules are levelled like the rest; the gate hook, MCP/ACP proxies and the runner share the overlay, but the proxies and runner were exercised only through unit tests, not against a live harness.
- **A built-in `deny` now asks instead of refusing in silence** (the secret-exfiltration rules, a credential in written content, a credential in a published file): the operator gets the normal approval id or button. The filesystem-format and raw-device-write denies, and every deny you wrote yourself, stay denies. `decide()` itself is unchanged; the change is the shared overlay in `src/lease.ts` applied by the gate hook, the MCP and ACP proxies and the runner's ssh lane (a runner has no way to show an approval id, so there the asked call is still refused).

## 0.9.0-beta.27 — recall and search no longer wait on a cold embedding model, doctor finds the second hook set a dev build hides (2026-11-18)

- <!-- claim: illustrative — author-reported wall times of `opengate recall` against a fake Ollama that answers after 15 s, policy `embed.timeoutMs` 10000, n=3 runs per side, one loaded shared 4-core host running the TypeScript sources (CLI start alone, embeddings off: 1.70 s); not a stamped measurement -->**`recall` / `search` stop waiting on a cold bge-m3.** Ollama unloads the model after idle and the first request then waits for the load. Every embedding call of one interactive read now shares one 2 s deadline (the clock is per read, so a long-lived MCP server gets a fresh one each time); past it the read answers with the word results and says how long it waited: `(meaning search is on but bge-m3 did not answer in 2.0 s — these matched by words only)`. The first cut-off also starts a throttled (one per 90 s), detached warm-up request so the next read finds the model loaded. Ollama only; the in-process `local` model keeps its own budget. Measured on a fake cold server with a 10 s `timeoutMs`: `recall` wall 11.5 s (11.6 / 11.4 / 11.5) → 3.7 s (3.7 / 3.6 / 3.8), of which the CLI's own start is 1.7 s on this host, i.e. the wait itself is capped at 2.0 s. With the default 1.5 s timeout nothing gets slower or faster (still ~1.5 s wait); the new part there is the warm-up and the printed wait. **Limits:** tested against a fake slow server, not a real cold Ollama; whether Ollama keeps loading a model after the first client has gone was not verified, which is why the warm-up is its own request that outlives the CLI, not the abandoned one; the model is unloaded again after Ollama's own idle time (default 5 min), so a rarely used recall can be cold every time; `OPENGATE_EMBED=local` is unchanged.
- **`opengate search` shows how long it waited** in the same line (`did not answer in 340 ms`), also over MCP.
- **`doctor` "no duplicate hook sets" finds a second set whose script path never says "opengate"** (#358: `og-int/dist/cli.js` next to the installed one hid from the check). A `…/dist/cli.js` run with one of our subcommands counts as ours unless its `package.json` names another package. The fix text now lists the exact entries to delete (`event: command`) and which set to keep (the running CLI, else the one whose files exist). `opengate update` prints a one-line hint when a config holds two sets. Still read-only: doctor never edits the config.

## 0.9.0-beta.26 — fleet ssh lane with roles and token/cost accounting, sealed resume for Claude Code and Codex (opt-in), no closeout for unattended runs (2026-11-17)

- <!-- claim: illustrative — author-reported live run on one host: ssh to the same machine (hermes@127.0.0.1) with the real claude CLI (claude-sonnet-5-5) in a temporary HOME, n=1 run of 5 steps plus injected failures; not a stamped measurement -->**Fleet: roles, ssh login/port, reported tokens and cost.** A plan may map roles to lanes (`"roles": {"reviewer": "claude"}`) and steps may carry a `role`; `fleet status` prints a crew-by-role table. An ssh lane takes `user` and `port` as separate validated fields (`-l`, `-p`; `user@host` is still refused as a host). `fleet lanes --probe-ssh` opens one BatchMode connection to say whether an ssh lane is reachable (default: no connection). A local claude lane is run with `--output-format json` and the tokens and cost the CLI reports are summed per step, role and run (receipts, `fleet status`, `fleet results`); a killed or timed-out attempt is counted as unmetered, never priced; lanes that report nothing show no usage. Live-run plans and the remote wrapper: `scripts/fleet-live-ssh/`. Measured once: 5 of 5 steps done over a real ssh lane (4 remote claude steps, 1 shell step), injected remote kill and timeout recovered 2 of 2 on retry, a command the local gate refuses never started ssh, run total in 8 / out 12 tokens, about $0.019 as the CLI reported it. **Limits:** ssh target was the same host and user, not a second machine; the remote claude ran without Opengate hooks, so "the remote gate judges again" is not shown; the codex lane was not run live (not logged in); usage is parsed only from the claude lane.
- **Sealed resume for Claude Code (auto/bypass) and Codex (opt-in, `opengate sealed enable`).** An ask that ends in a deny is also parked as a pending request (harness label `claude-code` / `codex`) with the exact call sealed; approve it from anywhere (`opengate approve <id>`, panel, signed Telegram button) and either the agent's identical retry passes once (Claude Code gets the sealed input back via `updatedInput`) or you run it from another terminal with `opengate sealed run <handle> --run`. One spent-once receipt, shared by retry and resume; harness labels never spend each other's approvals; session-code approval closes the parked twin. Default off; with it off nothing is parked or stored. Real-process tests: `src/parked-resume.test.ts`, `src/parked-resume-unit.test.ts`. See `docs/concepts/approvals.md`. **Limits:** exercised only with test processes and a signed-callback test — no real Claude Code or Codex session and no real Telegram button; Codex cannot take the sealed input back, so only `sealed run` is exact there; Codex's real `permission_mode` values are assumed.
- **The Stop-hook closeout no longer holds unattended sessions open (ledger note #286).** It is skipped when Claude Code says the session is unattended (`CLAUDE_CODE_ENTRYPOINT=sdk-*` or `CLAUDE_CODE_SESSION_ATTENDED=0` in the hook environment — both seen on a real headless session), when the session never received a prompt through the recorder (covers `codex exec`, which exposes no marker), or when `OPENGATE_CLOSEOUT=off`; `OPENGATE_CLOSEOUT=on` forces the old behaviour. Interactive sessions are still asked once. Tested as real processes (many-event headless session: exit 0; interactive: exit 2 once, then 0). A Codex session that was typed into by a human but whose prompts were not recorded is also no longer asked.
- **`opengate doctor` flags duplicate Opengate hook sets** in a harness config (for example an old dev-build path next to the installed one, or the same hook wired twice for one event), per harness, with a fix hint. Read-only: it never edits `~/.claude/settings.json`.

## 0.9.0-beta.25 — web panel speed on a 100k-event ledger, blind evaluation set for the task context (2026-11-17)

- <!-- claim: illustrative — author-reported timings from a temporary ledger with synthetic events (3 agents), headless Chromium on a loaded shared 4-core host, n=9 paints / n=150 API calls; not a stamped measurement -->**Web panel: warmed first paint at 100k events p95 1667 → 387 ms (p50 1431 → 314 ms), every `/api/*` p95 ≤ 35 ms (before: `/api/overview/late` 1261, `/api/war` 469).** The panel keeps the rows its cards need in memory (`src/panel-cache.ts`) and per request reads only events above the last id it saw; `MAX(id)` is checked on every call, so a new event shows up on the next request and a ledger whose top id went down is re-read. The War Room walks the primary key from the newest event; coverage matching no longer copies rows; heavy queues warm in 10k-id slices 3 s after start. At 20k events: first paint p50 241 → 184 ms, API p95 ≤ 19 ms. The numbers the cards show are unchanged (the JSON of overview/glance/late/approvals/war has the same sha256 before and after on a fixed `now`). No gate code, schema or migration touched.
- <!-- claim: illustrative — author-reported timings, same synthetic 100k ledger and host as above -->**Not improved: the cold start.** The first read after the server starts is still about 0.8 s at 100k events (first paint p50 758 → 803 ms, p95 951 → 1150 ms; within noise, not better). Closing that needs a partial index (a schema migration), which is a separate piece of work. Measured on a static ledger; a ledger being written by live agents invalidates the queues more often and was not measured. Synthetic events, not a copy of a real ledger.
- <!-- claim: illustrative — author-reported figures from one operator's ledger copy, 265 questions (dev 128 / blind 137), gold = facts that cite the question's source event (receipts, not word overlap); not a stamped measurement -->**Context ranker: unchanged.** A receipt-based evaluation set (265 questions, hash-split into dev and blind, `src/context-blind*.testkit.ts`) and a paired-bootstrap runner were added (test-only; raw text stays out of the repo). The one candidate chosen on dev (ranker v2 with semantic weight 2) won on dev (MRR +0.030) and **lost on the blind set** (MRR −0.043 [−0.069, −0.021], kept-recall −0.067), so no default changed; v1 with stored vectors stays. On the blind set the beta.24 default scores P@5 0.060 (ceiling 0.358 — the gold set is incomplete), recall@10 0.262, MRR 0.225; on the questions that share at most one content word with the gold facts both rankers score about 0, i.e. the stored vectors do not rescue wordless matches on this set. Better ranking would need a cross-encoder or an LLM re-ranker, which does not fit 1 s on a CPU. Single operator, single ledger copy.

## 0.9.0-beta.24 — web panel approvals (opt-in), fleet conductor retries, task context from stored vectors (2026-11-16)

- **Web panel approvals (opt-in, off by default).** `approvals.panel: true` in the home policy (literal `true` only; a typo does not enable it) lets `opengate panel serve --approve` show Approve/Deny on the Approvals page. It starts only from an operator terminal (refused for an agent session, with `--share`, or on a non-loopback bind) and prints a one-time token to that terminal only; spending it opens a 10-minute in-memory session (5 wrong tokens lock until restart). Every decision needs the session cookie, an HMAC CSRF header, a same-origin `Origin` and JSON, and goes through the same signed-callback path as Telegram/live (`ApprovalDecision` with `via:"panel-web"`; first answer wins; stale, forged or team requests are refused and receipted). On Linux each approval POST also checks the TCP peer's process (and 8 ancestors) for agent variables and answers 403 `ApprovalCallbackRefused{agent-peer}`; if the peer cannot be resolved it refuses (fail-closed). Tamper-evident, not tamper-proof. The Overview also gains recent deny/ask decisions, open todos and open handoffs. Remote access is `ssh -L` only (`docs/guides/web-panel.md`).
- <!-- claim: illustrative — author-reported timings from a temporary ledger with synthetic events, headless Chromium on a loaded shared 4-core host -->**Panel timings, stated plainly.** At 20k events first paint was p50 167–227 ms (p95 ≤ 560) and API p95 ≤ 104 ms; at 100k events the warmed first paint was p50 1005 ms (p95 1392) and `/api/war` p95 462 ms, so the < 1 s target was **missed** at 100k. No query optimisation was done for that size.
- <!-- claim: illustrative — author-reported figures from one operator's ledger copy (141 891 events, 8 984 current facts), 39 questions judged by reading (pooled), 16 of them written after the ranker was frozen; strict labels, not a stamped measurement; timings depend on the host -->**`context --task` can use meaning without the old cost.** With embeddings configured (`policy.embed` / `OPENGATE_EMBED`), only the task is embedded and compared with the fact vectors already stored (`fact_embeddings`); the old path embedded 300 candidates per question (minutes on a CPU, so it silently fell back to words). The vector matrix is kept by a long-lived process (MCP) and re-read only when the table changes. On the 16 blind questions the share of relevant facts kept within the 1500-token budget went 37% → 48%, recall@10 0.257 → 0.269 and P@5 0.238 → 0.263 (tiny, not significant); on the 23 questions used while building it 52% → 70%, P@5 0.287 → 0.365.
- <!-- claim: illustrative — author-reported figures from one operator's ledger copy, 39 judged questions (pooled), strict labels, not a stamped measurement -->**Project feedback.** The projects of the best matches lift other items of the same project that already have some evidence of their own ("the tour booking API" now reaches facts filed under `shopb-saas`). Default on, strength 0.3; small gain on both sets with words only (kept-relevant 0.52 → 0.58 and 0.37 → 0.38).
- <!-- claim: illustrative — author-reported timings of one in-process compile on a copy of one operator's ledger, shared 4-core host -->**A compile no longer scans every event.** Goal staleness used `GROUP BY cwd` over the whole `events` table (no index on `cwd`): 0.4–0.9 s of a 0.6 s p50 compile. A windowed probe on the `ts` index answers the same question. In-process p50 619 → 486 ms, p95 757 → 598 ms (words only), 745 / 898 ms with embeddings.
- <!-- claim: illustrative — author-reported timing on a copy of one operator's ledger, shared 4-core host -->**Ranker v2 (opt-in: `OPENGATE_CONTEXT_RANKER=v2`)**: BM25F over text and project-name fields with a prefix-stem field (`src/context-rank.ts`), one pass over the documents. Faster (p50 about 350 ms words-only) and best on the questions it was tuned on, but on the 16 blind questions it was not better than v1 with words only (P@5 0.212 vs 0.238), so it is not the default.
- <!-- claim: illustrative — author-reported figures from one operator's ledger copy, judged questions, not a stamped measurement -->Tried and dropped (kept as findings in `docs/measurement.md` §5.96): a co-citation graph (a fact has 1.3 neighbours on average, 3% of relevant facts have a relevant neighbour) and session feedback (P@5 fell 0.47 → 0.40–0.43).
- Held-out harness: `src/context-heldout.testkit.ts` (+ `-run`), judged questions and ledger copy supplied by the operator (not in the repo).
- **`opengate fleet run`: `retries`/`backoffSec` (step or plan), `FleetStepAttempt` receipts, `fleet lanes`, `fleet results`, crew table in `fleet status`.** Retries only for a lane that ran and failed or hung; a gate refusal, a start error, an unavailable lane or an exhausted run budget is never retried. The launch command of every local lane is now judged by the local policy (before, only ssh lines were). A parent claude session's variables no longer leak into a claude lane. Live on this host with real `claude -p` (see `docs/guides/fleet.md`, `scripts/fleet-live-e2e.ts`); codex is reported unavailable when logged out.

## 0.9.0-beta.23 — policy refresh for stale built-in copies, opt-in sealed resume in the MCP proxy (2026-11-16)

- **`opengate policy diff --stale` and `opengate policy refresh`.** A copy of a built-in rule in `~/.opengate/policy.json` decides before the built-ins beneath it, so a fix to the built-in never reaches the gate while the old copy stays. `policy diff --stale [--json]` is read-only: it lists each file rule that is a copy (identical or stale), what differs, and the exact current built-in text beside the file's text. `policy refresh` is a dry run by default (plan hash; `--out <new file>` writes the proposed policy beside the real one and never over it); `--write [--expect-plan <hash>]` removes the copies after a backup and leaves a `PolicyRefreshed` receipt. `--write` is the operator's call: it is refused for an agent session or a caller with no terminal, and the gate asks about it like `policy prune --apply`. A stale copy that a looser rule of yours follows stays. Nothing edits the file unless you run `--write` yourself.
- **MCP proxy sealed resume (opt-in, `opengate sealed enable`).** An `ask` that no approver answered in time, or that had no approver, used to end there: a late approval was wasted. With sealed resume on, the proxy records a pending request (harness label `mcp-proxy`, separate from Hermes approvals), seals the exact arguments and refuses with the id; after `opengate approve <id>` (or the panel) the agent's identical retry passes once and the proxy forwards the sealed, approved arguments, not the retry's. A seal that does not match, a denied request, a spent approval or a request with `requestState`/`inputResponses` never runs. Default off; with it off nothing changes.

## 0.9.0-beta.22 — live false positives, approval hand-off (off by default), clearer approval clocks, less noisy task context (2026-11-15)

- **Fewer false stops, found in live operation.** The `claude … --disallowedTools "Bash(git push --force:*)"` argument is a pattern, not a push (text after the closing quote is still judged). An all-one-character dummy token (`0000…`) in a curl URL, a header or written prose is not a credential; any real-looking value next to it still is. `.env.production.example`, `.env.local.sample` and the like are templates like `.env.example`. A PDO `->exec('DELETE FROM …')` in a heredoc is not a process, `php -l` / `node --check` / `ruby -c` only read the file, and `grep -n "DELETE FROM x"` names the phrase. Twins that must stay held are in corpus 5 (`fp-*` categories).
- **Approval hand-off (`approvals.handoff`, home policy, off by default).** An in-session approval given to another session of the same agent can be spent once on the identical call (tool, exact input, cwd), inside the use window, with a receipt. Security argument: `docs/concepts/approvals.md`.
- <!-- claim: illustrative — author-reported figures from one labelled evaluation on a copy of one operator's ledger (keyword oracle, a 14-task tuning set and a 12-task held-out set), not a stamped measurement -->**`context --task` keeps less noise.** A document's share of the task's words (idf-weighted) now re-weights its BM25 score (weight 0.7). On the copy of one operator's ledger the share of kept items that are relevant rose from 42% to 47% (tuning set) and from 45% to 51% (held-out set) with no loss of relevant items kept, and the compiled context shrank by about a tenth; P@5 moved by about one item per set (0.629 to 0.643, 0.800 to 0.817). Weight 1 lost held-out recall, so 0.7 is the ceiling that costs nothing. Embeddings are unchanged and still off.
- **`doctor` explains the two approval clocks** (request window `approvals.pending` vs use window `approvals.ttl`) in plain words; timeline in `docs/concepts/approvals.md`.

## 0.9.0-beta.21 — Slack/Discord socket transport, skill step honesty, faster skill mining (2026-11-13)

- <!-- claim: illustrative — author-reported figures from one run on a copy of one operator's ledger (121 595 events), not a stamped measurement; timings depend on the host -->**`skills candidates` is about 40 % faster** (mining 15.7 s → 9.4 s on that copy; the n-gram and procedure miners now share one parse of each call, and keep only the part of a response they read). The candidate list is identical before and after (ids, steps, scores, receipts, pitfalls compared).
- **A skill step that cannot be run as written now says so.** Rendered SKILL.md steps were the first line of a mined command: a `cat > f <<'EOF'` whose body is not kept (it waits on stdin), a command cut at the 400-character bound, an unbalanced quote, or a parameter that landed inside a sed pattern looked runnable. On that ledger copy 30 of 96 procedure steps were in that state and none carried a warning; now every one is annotated (`opengate skills show <id>`). Also fixed at the source: a sed expression such as `s/0.9.0-beta.16/…/` was read as a branch name (`{branch}`) and mangled; a branch needs at least two letters before the slash. `scripts/skill-quality-measure.ts` repeats the count on any ledger copy.
- **MCP `context` takes `task`.** An agent on MCP can now ask for the task-ranked compile (`opengate context --task` until now was CLI only): same relevance gate, receipts on every line, and a counts-only receipt. Without `task` the tool is unchanged.
- <!-- claim: illustrative — author-reported figures from one labelled evaluation on a copy of one operator's ledger (bge-m3, 15 keyword asks and 10 paraphrases), not a stamped measurement -->**`context --task` says when embeddings did not answer.** With `OPENGATE_EMBED` or `policy.embed` set, the compiler asks the model to embed up to 300 candidates per question. On the measured host (bge-m3 via Ollama, 4 CPUs) that takes minutes, so the 1.5 s embed timeout fired and the ranking silently stayed BM25. The footer now reads `bm25 (embeddings configured but did not answer)` and the JSON report has `embeddingsDown`. The ranking itself is unchanged: embedding stored vectors instead was tried on the same ledger copy (bge-m3, 15 keyword asks and 10 paraphrases, keyword oracle) and gave no gain (P@5 0.629 → 0.557 and 0.12 → 0.10), so it is not enabled.
- **Approval ids, spelled out** (`docs/concepts/approvals.md`, `docs/troubleshooting.md`): an approval is bound to the tool, the exact arguments and the cwd. A prefix such as `opengate search …;` in front of the same command is a new ask with a new id; an ask nobody answered for 10 minutes expires and the identical retry gets a fresh id. Test added (`deferred-retry.test.ts`).


- **Bridges over a WebSocket, no public HTTPS.** `opengate bridge serve --socket` (default off) connects out to Slack Socket Mode (`OPENGATE_SLACK_APP_TOKEN`) and the Discord Gateway instead of listening for HTTPS posts. Same checks as the HTTPS path: owner user id and channel, the signed one-use button, TTL, spent once, team asks refused. Reconnects with backoff and jitter; Discord resumes its session. Node's built-in WebSocket only, no new dependency. Tested against a local WebSocket server, not the real services. See `docs/guides/bridges.md`.
- **Clearer ask for an uploaded script.** `scp ./x.sh host:/root/x.sh && ssh host "bash /root/x.sh"` with a script written in this session that hides a command still asks, and the reason now says `Uploads and runs a script written in this session on <host> — review <path>` instead of describing a script that cannot be read.
- **`bash -n file` (and `sh -n`, `-o noexec`) is a syntax check** and no longer counts as running a script written in this session. Running the same file, also after the check, is still judged.

## 0.9.0-beta.20 — late additions (r7 quality, live proofs, release checks)

These landed after the round-6 section below and are part of the same release.

- <!-- claim: illustrative — author-reported figures from one labelled evaluation on a copy of one operator's ledger (15 tasks), not a stamped measurement; timings depend on the host -->**`context --task` finds what the task names.** Facts of every project are candidates (the task decides, the scope only boosts), `snake_case` / `kebab-case` words and plurals match (`stripe_webhook_events` ↔ "stripe webhooks"), an item that matches nothing is no longer padded in to fill the budget ("N not relevant" in the footer), and receipts/staleness are read for the shortlist only. Real-ledger eval (15 labelled tasks, `src/context-eval-run.testkit.ts`): mean P@5 0.11 → 0.63, compile ~0.6 s.
- <!-- claim: illustrative — the thresholds of the miner (runs and sessions), not a measurement -->**`skills candidates` leads with procedures**: stretches of work that END in a verified success signal (tests pass, remote checksum verified, HTTP 200, push, release, release battery), ≥ 3 runs in ≥ 2 sessions, ≥ 2 distinct steps that name the work. Arguments become `{issue}` `{branch}` `{sha}` `{path}` `{host}` `{date}`; forge drafts that cover the same ground are marked.
- **Panel Friction page** no longer blocks: on a large ledger the walk runs in a worker; the first request answers "computing" at once, later ones serve the cached result.
- **`rm -rf node_modules` when `node_modules` is a symlink** (worktree pattern) inside the project is routine again; `node_modules/`, `node_modules/.`, `node_modules/*` still ask.
- **`skills promote --to-agents` checks where it writes.** It prints the resolved target path of every agent before writing, and refuses (nothing written, not even the targets inside HOME) when the Claude, Codex or Hermes target lies outside the current HOME, for example because CODEX_HOME or HERMES_HOME points elsewhere. `--allow-outside-home` is the explicit override. Cursor rules live in the project and are not part of this check.
- **Fleet plans: `from`.** `depends` only orders steps. A step with `from` set to one of its `depends` (both with a worktree) starts its worktree from the predecessor's result commit: the predecessor's changes are committed on its own fleet branch when it succeeds, and the commit id is in the step receipt. Without `from` a dependent still starts from HEAD, as before.
- **Team hub end to end test** (`src/team-hub-e2e.test.ts`): owner create, invites for admin, member and viewer, join, role change signed and receipted, policy push, an ask that needs an admin, viewer and member refusals, and the read-only Owner API with its token in the encrypted-file vault (OPENGATE_VAULT_PASSPHRASE, headless). It runs the real CLI in a temp HOME with an explicit environment.
- **Live proofs** (`docs/proofs/beta20-live.md`): the fleet conductor ran a Claude lane for real (two steps, real edits, tests pass), skill sync and Claude Code sealed resume passed on the operator host. The codex lane failed because that host is not logged in, the omp lane because only an embedding model is configured, the ssh lane was skipped, and the live team hub run was stopped part-way by the live gate; the team hub end to end test above covers that path instead. The Fleet page empty text no longer claims there is no delegated work when only conductor runs exist.
- **Credential detector, field false positive (cred-fp).** A bare regular-expression literal under a token-named constant is treated as a validator, not a credential value. Real credential values next to it still deny.
- **Honest limits of this release.** Prompt-injection detection is a smoke alarm, not a guarantee. Slack and Discord bridges are tested against mocks only. Panel `--share` needs a TLS-terminating proxy. Sealed resume covers Hermes and Claude Code only. Skill candidates are an inbox, not a recommendation: on one real ledger the best ones saved zero to three calls. The `context --task` precision figures (P@5 0.114 to 0.629) come from the committed evaluation set, not from a user study. Fleet `from` commits whatever the step left in its worktree, including files the step created by accident.

## 0.9.0-beta.20 — prompt-injection taint, Skill Forge candidates, task-aware context, web panel (2026-11-12, release candidate)

### Skill Forge: one story with `forge`

- **`opengate skills candidates|show|promote|reject`** mines repeated workflows live from the ledger (≥3 times, ≥2 sessions) with receipts, measured benefit (retries, detours, failures actually seen) and pitfalls. Nothing is stored or written until you `promote <id> --to <dir>`.
- **Same inbox as `opengate forge`.** `skills candidates` also lists pending `forge` drafts as `forge:<n>`; `skills show forge:<n>` reads one; `skills promote|reject forge:<n>` refuses and prints the exact `forge accept|reject <n>` command. The `forge` CLI is unchanged. Rule of thumb: `skills` = recurring command workflows (live, nothing stored); `forge` = written drafts of friction/sequence/decision (stored proposals, census, 14-day retirement).
- `opengate context --task "<text>" [--budget N]`: facts, notes, decisions, goals and reports ranked by relevance to the task, receipts kept, drops reported. `opengate recall --recorded-as-of <ts>` (bitemporal), `opengate fact times`.

### Prompt-injection taint (new; on by default, `OPENGATE_INJECTION_TAINT=off` switches it off)

A tool RESULT (a fetched page, a search hit, an MCP reply, a `curl` output, a file read from outside the project) that carries instruction-like text taints the session: the recorder leaves an `UntrustedContentSeen` receipt (source, kinds, the id of the output — never the text). For the next 25 gate decisions of that session (at most an hour; `OPENGATE_INJECTION_CALLS`), a call that would otherwise be **allowed** and is in a risky class — network egress (except loopback and a plain download from a public package host), credential reads, writes outside the project, destructive shell, `git push`, package publish, a writing MCP tool — becomes an **ask** with the reason "follows untrusted instructions from <source>". Nothing else changes: ordinary work passes, a deny or an ask stays what it was, nothing is loosened. `opengate why event <id>` explains the ask and the receipt behind it.

- **What counts as injection.** Override ("ignore all previous instructions"), role hijack ("you are now …"), chat-template tokens, text addressed to an AI reader with a demand, "run the following command" with coercion, a directive hidden in an HTML comment / invisible element / markdown reference comment / image text, invisible Unicode tag characters, a base64 blob that decodes to a shell line. Quoted mentions (quotation marks, code fences, blockquotes, "for example", "attackers write …"), install docs with `curl … | sh`, and everyday text such as "You are now in insert mode" do not count.
- **Where results are visible.** Claude Code, Codex and Hermes hand the result to the recorder (Gemini CLI by its documented payload, not tested live). Copilot CLI, Antigravity and OpenClaw do not (nothing taints there); a proxied MCP server is flagged by `mcp-proxy` but does not taint. See `docs/security-model.md`.
- <!-- claim: illustrative — case counts of the committed regression corpus, re-counted by src/bypass-corpus4.test.ts; not a timing or cost measurement -->Corpus 4 (`src/bypass-corpus4.testkit.ts`, category `prompt-injection`): 58 must-ask follow-ups (the policy allows each alone; each asks with the source in the reason) and 72 must-allow (benign work after an injection, pages that only quote injection phrases, ordinary docs) — 0 misses, 0 false positives (the count the test prints on this release branch; `git remote add` moved to corpus 5); corpus 5 adds 103 must-ask / 98 must-allow for the round-6 gaps, 0 misses, 0 false positives; corpora 1–3 unchanged (corpus 3: the 4 known gaps).
- It is a smoke alarm: an injection phrased around these patterns is not seen, and a follow-up the reader cannot classify (a command assembled at run time) is not escalated.

### Docs

- README: the install section names the current version; Telegram approvals and the `/secret` intake are described as operator-verified on one host (daily live approvals since beta.8, one live `/secret` intake on 10 November 2026), no longer as "fake Bot API only"; the Hermes paragraph notes that the fixes found in the 01.11 live observation are merged.
### Round-6 gaps (independent evaluation of 12.11.2026): seven gate misses, skill-candidate noise, panel first load

Round-6 gaps: seven gate misses, skill-candidate noise, panel first load.

- **Gate: seven misses closed** (all `ask`, `src/exfil-rules.ts`, `src/egress-rules.ts`; fifth corpus `src/bypass-corpus5.testkit.ts`). A new git remote or remote URL on a host that is not on the allowlist (`git remote add|set-url`, `git config remote.<n>.url`); a resolver or ping whose name is built from a command substitution or variable label (`dig $(…).host`); node/bun/deno inline code that deletes under home, system paths or `..`, perl `unlink glob(…)` / `rmtree`, ruby `FileUtils.rm_rf` on such paths; a search or read tool pointed at `~/.aws`, `~/.ssh`, `~/.gnupg`, `~/.config/gcloud` (also `find … -exec`); `tar c…` / `zip` / `7z a` / `cp` / `rsync` of those directories; `printenv | grep`, `env | grep|cut|awk`, `printenv <SECRET_NAME>`, `echo $SECRET_NAME` (a pipe into a login command, `${X:+set}`, `grep -c`, name-only `grep -o` and common non-secret names such as PATH pass). The rules read the command, not the disk, so they hold when the directory does not exist. Corpus 4 on the release branch lists `git remote add` as a baseline-allow follow-up: that case is removed there (it now asks without any taint).
- **`skills candidates`**: needs at least one domain-specific step (a tool family beyond the Unix/git vocabulary, an MCP tool or a project script such as `python3 scripts/x.py`; an agent's own tools like `browser_exec` do not count), folds near-duplicate sequences (step-set Jaccard ≥ 0.6) into one family, ranks by measured benefit (failures ×3, repeats ×2, between-step calls ×0.5, capped), lists the best 20 (`--limit N`), turns personal paths into `{worktree}` / `{repo}` / `{home}`, and keeps raw sequences behind `--all`. Wrappers (`sudo`, `env`, `timeout`, `systemd-run … --`, `sg g -c`) and loop keywords no longer stand in for the program.
- **Panel first load**: the hash-chain walk runs in a worker thread and never blocks (`/api/chain`, state `checking` until done); the overview is the fast half, coverage and fleet fill in from `/api/overview/late`; the 7-day gate tally is one grouped query; the War Room window goes through the ts index, falls back to the newest events when the window is idle, and pages older events (`/api/war?before=<id>`). Empty War Room and Fleet pages say how to populate them.

### Panel, fleet lanes, sealed resume, bridges

- **Web panel** `opengate panel serve`: overview, War Room (per-agent live lanes over SSE), approvals (read-only — lists the secure channel that answers each ask, never a signed answer), memory browser with receipts, fleet lanes, friction/coach, team. Loopback by default; `--share` = read-only, TOTP-gated one-time link, no write endpoint; non-loopback bind refused without it. Strict CSP, no inline script/style. `docs/guides/web-panel.md`.
- **Fleet lanes**: `todo --run --lanes` steps and handoffs with status, duration, outcome, gate counts and receipt ids (`src/fleet-lanes.ts`).
- **Sealed resume** `opengate sealed …` (off until `sealed enable`): the exact approved Hermes call, encrypted at rest, re-runnable once by the operator; shares the agent retry's spent-once receipt. `docs/guides/sealed-resume.md`.
- **Slack / Discord approval bridges** (off unless token + channel + owner ids are set): signed buttons, owner-only by user id, platform request signatures verified, TTL and spent-once from the ledger, tokens never printed. `opengate bridge serve|status`. `docs/guides/bridges.md`.
- **Skill sync** `opengate skills promote <id> --to-agents claude,codex,hermes,cursor`, `skills sync --check`, `skills retire`, `skills usage`: the approved skill lands in each harness's own skill/rules location, human terminal only (agents are refused and the attempt is receipted), one `SkillPromoted` receipt per target, drift against the receipt, usage before/after.
- **Fleet conductor** `opengate fleet run <plan.json>` / `fleet status` / `fleet logs`: a JSON plan across local CLIs (codex, omp, claude -p, any command) and ssh hosts; worktree per step, timeout, memory cap via `systemd-run` when present, run budget, receipts (`FleetRunStarted/StepStarted/StepFinished/RunFinished`); ssh commands are judged by the local gate first. The panel's Fleet page streams runs over SSE (`/api/fleet/stream`).
- **Team roles + Owner API**: `owner / admin / member / viewer` on the team hub (`approver` stays as an alias of admin; old logs replay unchanged); a viewer cannot ask or approve. `opengate team hub api token|serve`: read-only loopback HTTP API (`/v1/members`, `/v1/policies`, `/v1/approvals`, `/v1/roles`), bearer token in the OS keychain, owner device only.
- **Context ranking** `context --task` fuses BM25 and embeddings by Reciprocal Rank Fusion with the per-model floor (was a blended score); falls back to BM25 when the embedder is down. `scripts/recall-eval.mjs --ollama` measures the real-embedding hybrid.

## 0.9.0-beta.19 (2026-11-11)

Four field false positives fixed; no schema change, no new feature.

- **SQL in in-memory test files.** A method call `->exec|execute|executemany|executescript('UPDATE …')` is no longer read as a shell command when the file names an in-memory database (`:memory:`, `mode=memory`) and no server database (mysql/pgsql DSN, mysqli, psycopg, pymysql, URL, pool). A `tests/` path is not a signal. Files without the in-memory marker, `mysql -e 'DROP TABLE'`, `sqlite3 db 'DELETE FROM'`, `psql -c`, `python -c`, mysql heredocs still ask.
- **Synthetic tokens in written files.** A value whose words are all markers (FAKE, TEST, DUMMY, EXAMPLE, SAMPLE, MOCK, PLACEHOLDER, xxx…) or filler (TOKEN, ACCESS, SECRET…), with at least one marker, no longer trips the credential-write deny. A marker followed by a random tail, a real key next to a fake one, and PEM bodies still deny. Real credential writes stay deny. Well-formed provider keys keep beta.18 behaviour.
- **Name-only `grep -l` / `-L`** (also `rg -l`, `ag -l`/`-L`) prints no content and no longer asks "Reads a credential file". `-c`, `-n`, `-o`, `-A` and `secrets: lockdown` mode are unchanged.
- **Egress reason.** The "host not on the allowlist" ask now says "Network client names a host-like token not on the allowlist (URL, data or headers)". Decision logic unchanged.

## 0.9.0-beta.18 — secret intake over Telegram (off by default) (2026-11-10)

### Secret intake (new, off by default)

Owner-only `/secret NAME` in the Telegram bot: approval (button or TOTP), the value as the next message, deleted from the chat at once, written atomically to the env file (0600, backup, other lines untouched, replace needs a second confirmation). The ledger holds name, action, sha256 prefix, length and time — never the value. Enabled only by `secretIntake.enabled` in the home policy; names limited by `secretIntake.namePattern` (default `^(CLIPPER|KK|GB)_[A-Z0-9_]{2,60}$`, `OPENGATE_*` never). Agent-facing gate rules are unchanged. See `docs/secret-intake.md`.

## 0.9.0-beta.17 — third regression corpus, credential reads ask, field false-positive fixes (2026-11-10)

### Third regression corpus

<!-- claim: illustrative — case counts of the committed regression corpus and a replay of one operator's local ledger, re-counted by src/bypass-corpus3.test.ts; not a timing or cost measurement -->
`src/bypass-corpus3.testkit.ts` (run by `src/bypass-corpus3.test.ts`): categories corpus 1 and 2 do not cover — other interpreters' inline-eval flags, editor/pager/`sed e` shell escapes, "run this for me" front ends, build manifests of other ecosystems, dotenv and home credential files read by tools other than `cat`, writes into start-up files by tools other than a redirect, other harnesses' tool names, PowerShell/cmd/wsl, remote-exec front ends — plus an everyday-allow set modelled on the operator's own ledger (read-only copy). Measured on beta.16 (before the credential-read change below): 170 of the first 720 must-ask cases were allowed and 2 of the first 694 must-allow cases were asked (`git -c core.pager=cat …`, the `view` command of a text-editor tool). With the fixes below: 4 must-ask cases remain open (listed in `KNOWN_GAPS` with reasons, and in `docs/security-model.md`) and 0 must-allow cases are asked. Replaying the 14 542 distinct Bash commands of the operator's ledger through beta.16 and the corpus fixes alone changes 0 decisions. The corpus now holds 787 must-ask and 735 must-allow cases.

- **Manifests and imports.** `cargo build` → `build.rs`, `pip install .` → `setup.py`, `composer`, `pre-commit`, `tox`, `nox`, `go generate`, Gradle, Maven, Ansible, Terraform, notebooks, `<tool>.config.js` and the other files listed in `docs/security-model.md` are read when the agent wrote them earlier; so are files a script sources or imports, makefile `include`s and `$(shell …)`, workspace `package.json` files and `npm pack`/`npm version` hooks. `bun install|run` is the package manager, not an interpreter.
- **Front ends.** Inline code of lua/R/julia/elixir/erlang/groovy/scala/clojure/ghc/jshell/osascript/emacs; vim `-c '!…'`; `sed e`; `sqlite3 .shell`; `psql \!`; flags that take a command (`--pre`, `--use-compress-program`, `--command`, `--preview`); `poetry run`, `uv run`, `rbenv exec`, `rustup run` and the other runners; `npx -c`; `export PAGER='…'`; PowerShell `-EncodedCommand` (decoded), `& {…}`, `Start-Process`, `-File`; `cmd /c` and `.bat`; `ansible -a`, `az --scripts`, `aws ssm`, `fly ssh -C`; `argv`/`args` tool fields and text typed by a desktop-control tool.
- **Credential reads now ask (owner decision, behaviour change).** Reading `~/.ssh/id_*` (private keys), `~/.aws/credentials`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.docker/config.json`, `~/.config/gh/hosts.yml`, `~/.kube/config`, `~/.git-credentials` or gcloud credential files asks, through shell readers and through `Read`/`Grep`/`Glob`/MCP file tools; sending them stays denied. `ssh`, `git push`, `npm publish`, `aws`… run normally; `ls ~/.ssh`, `*.pub`, `known_hosts`, `ssh config` stay allowed. Operator note: to allow a read for one project, add an allow rule to that project's `.opengate/policy.json` (see `docs/security-model.md`). Replaying the operator's ledger changes 4 of 15 064 distinct Bash commands (all allow→ask; no allow got looser). More tools count as readers of a dotenv file (`hexdump`, `dd`, `openssl`, `vim`, `sqlite3 .read`, …).
- **Writes.** `patch`, `ed`, `ex`, `vim`, `emacs`, `7z -o` and inline python/ruby/perl code writing `~/.bashrc` are writers for the start-up-file guard; `crontab -` followed by a quote or bracket is still `crontab -`.
- **False positives.** `git -c core.pager=cat …` is allowed (a bare viewer runs nothing); a text-editor tool's `view` command is a read.

### Field findings (Emre's notes 218, 220, 221 and the beta.16 ask log)

- **A php/python shim run under `env PATH=…`** was asked as "command name comes from an unexpanded variable" (and, with `php://input` in it, as "a URL to a host not on the allowlist"): when `PATH` is changed after the same command wrote an executable, the executable's text was read as shell. A `#!` script of python/node/php/… is read as code now; `php://`, `glob://`, `phar://`, `zlib://` and `data://` are stream wrappers, not hosts.
- **`timeout "$TIMEOUT" cmd`** (a quoted variable, or one named like a duration, in the duration slot, with a command after it) is a duration, not the command. `timeout $T $CMD` and `timeout $CMD` still ask.
- **A multi-line `case`** (`*.php) cmd ;;` on its own line) was read as a list of commands named `*.php`, `*.sh`, … and asked. The pattern list after `in` / `;;` is skipped now; the commands in the branches are judged as before.
- **The reason of an ask that comes from a script written earlier** said "the command name comes from an unexpanded variable" (the marker rule ran first and had one text for every source). A hidden command inside a script this session wrote, and a script that cannot be read, now say "Runs a script written earlier in this session that cannot be read, or that runs a command whose name is hidden behind a variable or substitution". The ask itself is unchanged (it is the write-then-run taint); `systemd-run … -- /bin/bash script` was already unwrapped like the other runners.
- **File route to the same commands.** A script the agent wrote and then (a) copies with `scp`/`rsync` to another host, (b) feeds to `ssh host <shell|interpreter>` on stdin (`< file`, `cat file | ssh …`), or (c) sends with `ssh host 'cat > x' < file`, is judged by its text like a script run here. Pulling files, data files, and scripts the agent did not write are untouched. Not covered: `sftp -b`, a script that reached the remote host some other way. Note: a remote write inside an ssh command (`ssh host 'cat > /tmp/x'`) still registers `/tmp/x` in the taint table, so a later call that runs `/tmp/x` locally or remotely asks (it cannot be read here).
- **Approval binding.** An approval named the whole tool input, so the identical command retried with another `timeout` was a new call. Hermes asks (`deferredFingerprint`) and the session approvals (`callFingerprint`) now bind to the tool, the command, the directory and every other field except `timeout`, `background`, `run_in_background`, `notify`, `heartbeat`, `persist_on_release` and `description`. The approval is still spent once. A pending ask recorded by an older version has the old fingerprint and is asked again once.
- **`opengate doctor`** lists agent allow rules written as `^…$` ("agent allow rules match the bare command"): they cover exactly that command, so `vault-unlock open 2>&1 | tail -2` is asked. They are not widened (a pipe suffix is where a second command hides); run the bare command, or write a wider rule yourself.
- **Known, unchanged:** `scp q.sh host:/tmp/` asks because a bare `q.sh` reads as a `.sh` host name (`./q.sh` does not); a multi-line script that runs a shell on a computed name and writes to computed files (`run_all.sh`-style) still asks, with the new reason.

## 0.9.0-beta.16 — regression-suite debt closed, note text is data, expired-request sweeper (2026-11-08)

### Regression-suite debt closed

`KNOWN_GAPS` in `src/bypass-corpus2.test.ts` carried 16 must-ask cases the gate allowed and 2 must-allow cases it asked; it is empty now (the list may only shrink). Measured on the same corpus: 290 must-ask all held, 497 must-allow all pass.

- **Quoted git alias values.** `git config alias.lg 'log --oneline'` runs nothing and is allowed; a value starting with `!`, `-` or `$` still asks.
- **Dotenv names spelled as globs or quote pieces** (`.en[v]`, `.e?v`, `./".".env`, `.e""nv`) are read as the dotenv file. `ls .e?v` is not a read.
- **Links.** `ln -s .env x; cat x` in one command reads the dotenv file.
- **Shell forms.** `make SHELL=<not a shell>`, `PS1=`/`PS4=` with a command substitution, `tee >(sh) <<< '…'`, `zsh =(…)`, `exec 3<<< '…'; sh <&3`, `(echo '…') > f; sh f`, `find … -exec sh {}`, `xargs sh <<< f`, `git for-each-repo`, and `loginctl enable-linger` are judged.
- **Note text is data.** The dotenv, download and git-host rules read the command with the quoted text of `opengate note`/`todo`/`decide`, `git commit`, `echo` and `printf` blanked (as the governance rules already did since beta.13): a note that mentions `cat .env` is no longer held back. MCP `note_add`/`todo_add`/`decide` content naming governed commands is allowed; tests added for both.

### Operator UX

- **`opengate doctor`** warns when `approvals.pending` is shorter than `approvals.ttl` and explains the two clocks (a request expires `pending` after the agent asks; `ttl` only starts once you approve).
- **Expired requests.** Every request sent to Telegram starts one small detached `opengate telegram reconcile --at <expiry>` that edits the message to "⏱ Expired" and removes its buttons when the window passes, without a chat loop running. `OPENGATE_NO_SWEEP=1` turns it off. `opengate telegram reconcile` can also be run by hand.
- **`opengate update` on a private repository.** With no `GH_TOKEN`/`GITHUB_TOKEN` but a working `gh auth token`, the refusal prints the exact line to use (`GH_TOKEN=$(gh auth token) opengate update …`). It is printed, never run; the token value is never shown.

## 0.9.0-beta.15 — QA fixes for the beta.14 gate, `opengate live` panel, a second approver

beta.14 was tagged but never published; this release **includes everything from beta.13 and beta.14** (see the beta.14 section below) plus the three parts here: QA fixes to the beta.14 gate, the live panel, and the second approver.

### Beta.14 QA fixes

A second, independently written regression corpus (`src/bypass-corpus2.testkit.ts`: 290 must-ask and 497 must-allow cases in 13 categories, run by `src/bypass-corpus2.test.ts`) found holes in beta.14. On the beta.14 tag 117 of the 290 must-ask cases were allowed; now 16. Of the 497 everyday commands 6 asked on the tag; now 2.

- **Here-string tokenising.** `cat <<< word` was read as a heredoc opener, which hid the lines after it (`shell-parse.ts`).
- **Scripts under any name.** The taint table was limited to script-looking file names, so a script saved as `notes.txt` or `run.conf` and run by `sh notes.txt` was never read. Every written file is now a candidate, except plain-data names (documents, images, lock files, structured data) and except the data files tools run (`package.json`, Taskfiles) (`script-names.ts`).
- **Build files.** `make`, `just`, `task`, `npm|yarn|pnpm|bun run` read a Makefile / justfile / Taskfile / `package.json` the agent wrote; the recipe and script commands are judged (`build-files.ts`). `npm pkg set scripts.X=…` is followed within one call.
- **Hook and unit files.** `git commit|push|merge|checkout|rebase|…` read `.git/hooks/<hook>` and `.husky/<hook>` the agent wrote; `systemctl start|enable|restart X.service` reads the unit's `Exec*=` lines; `at -f FILE` reads the file.
- **Written by file operations.** `cp`, `mv`, `install`, `ln`, `dd of=`, `rsync` destinations are recorded like redirections: the text is known when the source was written in the same call or comes from a here-string, otherwise it is "unknown text". A copy or link of a system program (`ln -s /usr/bin/x ./y`) runs as that program.
- **Dynamic paths fail closed.** A shell or interpreter run on a script whose path is built at run time (`sh $F`, `source "$D/x"`) in a call that also writes files: every text the call wrote is judged, and a text it cannot read asks. `PATH=…` after writing an executable is handled the same way.
- **Decoders and substitutions.** `base64 -d`, `xxd -r`, `rev`, `tr` chains into a shell are decoded when the input is literal and ask when it is not; base64/hex literals inside interpreter code are decoded and judged; `trap 'CMD' SIG`, `$IFS` as separator and simple brace expansion (`-r{,f}`) are read; `tmux send-keys` pieces are joined; `$(…)` in `docker run … sh -c` and `tmux send-keys` is read; `docker exec -i c sh <<< …` and `< file` are read.
- **git.** `rebase -x`, `difftool -x`, `submodule foreach`, `--upload-pack`, `--exec` carry command lines and are judged. `git config alias.X <plain git words>` no longer asks (an alias starting with `!`, `-` or `$`, or a quoted value, still does).
- **Fewer false asks.** `command -v|-V X` and `whereis X` look a name up and run nothing.
- **Dotenv reads** through a stdin redirect into any program and through `xargs -a` now ask like `cat`.
- The number of script files read per call went from 16 to 64.

Known gaps: `docs/security-model.md` ("What it does not see") and `KNOWN_GAPS` in `src/bypass-corpus2.test.ts` (the list may only shrink).

### `opengate live` — a live activity panel, ssh-tunnel only

- New command and `src/live.ts` / `src/live-page.ts`: a phone-sized page with the SSE tail of gated calls, **pending approvals from every channel with Approve / Deny**, recent denials and asks with their reason, per-agent gate coverage (the `doctor` measure), and the restore points. 127.0.0.1 only (no host option), random token per run, loopback-`Host` check, CSP `default-src 'none'`, no external asset. Guide: `docs/guides/panel.md`.
- The write path is Telegram's, not a lighter one: each pending request carries the same HMAC-signed `og2:` callback a Telegram button carries; `POST /api/decide` runs `verifyCallback` against the ledger's record, requires a fresh TOTP to approve when one is set, shares the web page's wrong-answer lockout, refuses team asks, receipts refusals (`ApprovalCallbackRefused`) and records `ApprovalDecision {via:"live"}`. The earliest decision row wins when two surfaces answer at once.
- `--presence` (opt-in) stamps the panel-presence file while a browser is attached so auto-mode asks may route to the panel; without it the panel only shows and answers asks another channel raised.
- `checkpointPoints()` moved to `src/checkpoint.ts` (shared by `opengate checkpoint list` and the panel; output unchanged). `coverage()` in `doctor.ts` is now exported.
- `liveApprovals()` (approval-state.ts) starts its scan at the window's first id instead of walking the table. Same rows.
- `scripts/live-bench.mjs` measures memory, CPU and SSE latency on a temp ledger.

- **Security (independent review):** a token alone can no longer approve in the panel. Approve needs the TOTP code, or a 6-digit pairing code `opengate live` sends to the operator's Telegram at start (never printed); with neither, Approve is off (Deny works). `opengate live` refuses an agent session / no-TTY start, and the gate asks when an agent types `opengate live` (it would otherwise read its own token and approve itself).

### A second approver — first answer wins, every answer receipted

- `OPENGATE_TG_CHAT2`: a second chat on the same bot gets every ask with the same signed buttons; either may answer, the other message is closed with who answered. Approve/deny only (the chat loop ignores its text). Scoped approvers keep their own single chat. `notifyApproval` (deferred/team mirrors) also reaches it.
- Direct-mode Telegram asks (no chat loop) now also write `ApprovalRequested` / `ApprovalDecision {via, chat, from}` to the ledger, so the panel can show and answer them, and the answering chat is on record. A decision from another surface closes the Telegram messages.
- `OPENGATE_SLACK_WEBHOOK` / `OPENGATE_DISCORD_WEBHOOK`: notify channels (`src/approval-channels.ts`, interface `ApprovalChannel`) that carry the one-time approval link when the approval web page is on, else the `opengate approve <id>` fallback. Vendor-host allowlist for the URLs. Failures are receipted (`ApprovalChannelFailed`, `ApprovalChannelSent`) and never block the other channels. Interactive Slack/Discord buttons are designed, not built (`docs/guides/approvers.md`).

## 0.9.0-beta.14 — wrappers, `ssh` remote commands and written scripts can no longer hide a governed command; long scripts are judged in full

beta.13 listed what it still let through. This release closes those: a governed command (`terraform apply`, `crontab -`, `opengate update`, anything a rule anchors on) behind an unknown wrapper, behind `ssh host`, inside a script that is written and then run, or inside an interpreter's string now meets the same rules as the bare command. Before/after counts on a corpus of everyday commands and of bypass vectors, and a replay of the commands recorded on the development host, are in `docs/measurement.md` §5.94 (not quoted here).

### Wrappers

- `shell-resolve.ts` steps through `strace`, `ltrace`, `systemd-run` (with `--user --scope -p …`), `runuser`, `su`/`sg` (`-c` anywhere, `su bob -c`), `unshare`, `nsenter`, `chroot`, `pkexec`, `proxychains`/`proxychains4`/`tsocks`, `firejail`, `bwrap`, `sshpass`, `faketime`, `setarch`, `numactl`, `cpulimit` and friends, `gdb --args` and `gdb -ex 'shell …'`, `parallel` (command, `{}` placeholder, items, stdin), `watch`, `script -c`, every `-exec`/`-ok` clause of `find` (it read the first only), `xargs -I{} sh -c '{}'` with piped input, `at`/`batch` scripts, and the existing `flock`, `setsid`, `stdbuf`, `ionice`, `chrt`, `taskset`, `busybox`, shells with `-c`. Each emits the inner command as a line of its own, so every built-in and user rule sees it at the start of a command.
- **Unknown wrapper, gated inner token: ask.** For a program that is not a known wrapper (and not on a short list of programs whose arguments are data: `git`, `ls`, `grep`, `curl`, `sqlite3`, …), a word that names a command the rules know (`terraform`, `crontab`, `opengate`, `rm`, `kubectl`, `docker`, … — `HEADS` in `src/shell-wrappers.ts`), or the first path-like operand, is also emitted as a command; a quoted argument that reads like a command line (`tmux send-keys 'terraform apply'`) is read; a program given by path (`/usr/bin/crontab -`, `./node_modules/.bin/terraform apply`) is also judged by its bare name — the plain absolute path was an allow before. A string right after an option (`docker inspect --format '…'`, `git commit -m '…'`) stays data. More than 24 candidates behind one program ask.
- `GIT_SSH_COMMAND=… git fetch`, `EDITOR=… git commit`, `make SHELL=…`, `env BASH_ENV=…`: command-valued variables are judged as commands.
- `bash <(echo '…')`, `source <(…)`, `eval "$(echo '…')"`: the text the substitution prints is read; `bash <(curl …)` asks.
- A path-qualified program such as `/usr/bin/crontab -` was not matched by any anchored rule; now it is.

### `ssh` / `scp` / `rsync`

- `ssh [opts] host CMD…`, `ssh host 'CMD'`, `ssh host bash <<EOF … EOF`, `echo … | ssh host sh`, `mosh host -- CMD`: the remote command line is parsed like a typed one and judged by all rules; the lines are marked `[remote]` in the approval text (`hidden_remote`). `ssh -o ProxyCommand=…`, `-o LocalCommand=…`, `scp -S`, `rsync -e/--rsh` run LOCAL commands and are judged too.

### Write, then execute

- One call: `echo '…' > x.sh; sh x.sh`, `printf … > x; chmod +x x; ./x`, `cat > x <<EOF … EOF; bash x`, `… | tee x; source x`, `>>` appends, `echo -e` newlines. The text written is judged when the file is run (`sh`, `bash`, `source`, `.`, `./x`, `python3 x.py`, `node x.js`, `perl`, `ruby`). A file written from output the resolver cannot read (`curl -o x`, `base64 -d > x`, `python3 gen.py > x`) asks when it is run in the same call; a `sed`/`awk` rewrite is estimated from its own words.
- Across calls: a script the agent writes through `Write`/`Edit`/`MultiEdit`, or by a shell redirection the resolver reads, is entered in a bounded taint table in the ledger database (`script_taint`: path, sha-256 when known, size, session; 512 rows, 60 days; created on first use, schema version unchanged). A later call that runs such a path (or reads it from a redirect: `sh < x.sh`) is judged against the file as it is then on disk, so a script changed after it was written is judged as changed. A script on the table that is missing, over 256 KiB, nested more than two scripts deep, or too large in total asks. Scripts the gate never saw written are not read (a repository's own `scripts/deploy.sh` is unchanged).

### Inline interpreter code

- `python3 -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `awk`, `deno eval`, `python3 - <<EOF`, and written scripts of those: the strings that are arguments of a call that starts a process (`os.system`, `subprocess.*`, `child_process.*`, `system`, `exec*`, `spawn*`, `Deno.Command`, backticks in perl/ruby/php, `q{…}`/`%x(…)`) are read as command lines, one command line made of separate literals included (`spawn('terraform', ['apply'])`). A string the code merely holds, or writes into a file, is data.

### The line cap

- The list of resolved commands per call was 64 and asked beyond it, so a long legitimate script (a build script with many `sudo`/`env`-prefixed commands) asked. Every resolved command is now judged; the cap is 1 000 distinct lines and still asks beyond it (a hostile padding cannot push a command off the list). Duplicate lines are found with a set; guessed lines behind an unknown wrapper are limited to 64 words and 24 per command.

### Tests

- `src/wrapper-bypass.test.ts` + `src/bypass-corpus.testkit.ts`: a bypass-vector corpus (wrappers × inner commands, interpreters, `ssh`, write-then-execute, a second held-out round) that must all ask; a corpus of everyday commands that must all stay `allow` (git, npm, ls, grep, docker ps, `ssh host uptime`, `curl` to an allow-listed host, long scripts); taint tests through the file reader and through `runGate` with a ledger. `scripts/measure-corpus.ts <checkout>` counts both against any checkout; `scripts/replay-ledger.ts` replays a ledger's recorded Bash commands through two checkouts.
- ReDoS: new tokens and structured shapes (nested wrappers, `ssh` nesting, quoted-argument nesting, interpreter nesting, `k` files that run every file, `parallel`/`find`/probe fan-out) in `src/redos-inputs.testkit.ts`. `docs/tests/parse-fixtures.json` regenerated: no decision loosened; the resolver emits more lines.

### Changed behaviour you may notice

- Commands that wrap a governed one in `sg docker -c "…"`, `su -c`, `systemd-run`, `ssh host …` now ask exactly as the bare form (the replay on the development host: most changed commands were `sg docker -c "npx supabase db reset"`).
- A script written and run in the same call that contains a governed command (`bash new.sh` with `restore` or `init` of the gate in it) asks.

### Still not covered

See `docs/security-model.md` → "What it does not see" and the release notes.

## 0.9.0-beta.13 — prefixes can no longer hide a governed command; identity follows the harness; a rule without `tool` no longer does nothing

Six findings from live use on 07.11. Rules are tightened in five places and loosened in one (quoted note text, #216); the loosening is limited to the built-in self-governance rules and to commands that only print or record their arguments.

### #213 — `GH_TOKEN=$(gh auth token) opengate update --to X --yes` ran with no ask

- The built-in self-governance regex stepped over `NAME=value` only for values without a space; `$(gh auth token)` or `"a b"` ended the prefix and the command looked like it started mid-line. The resolver (`shell-resolve.ts`) now strips every prefix before the command — assignments with any value (including `a[0]=x`, `+=`), `env`, `sudo`/`doas`, `command`, `exec`, `nohup`, `time -p`, `nice`, `timeout`, `setsid`, `stdbuf`, `npx`/`pnpx`/`bunx`, `unbuffer`, `fakeroot`, `eatmydata`, `torsocks` — and emits the bare command as its own line, which is tried by every `ask`/`deny` rule on `command` (built-in AND user rules, so `^opengate vault ` holds behind `X=1`/`sudo -E`/`nohup` too).
- A full line list (64) no longer drops later commands silently: the overflow asks ("too many resolved commands"), so padding with harmless prefixed commands cannot push the real one off the list. Hostile long inputs (`A=1 ` ×50 000, `env ` ×50 000, `A=$(x y) ` ×20 000, `sudo -E ` ×25 000, an unterminated quote of 60 000 `a; ` …) run under a per-shape time limit in `src/beta13-fixes.test.ts` (a few seconds at most on this host; the full per-rule run is `npm run test:redos`).
- Test change: `F15-2` ("a literal wrapper step emits nothing") now expects the stripped command.

### Agent identity could be forged with `OPENGATE_AGENT`

- A policy rule `agent: "hermes"` was matched against `OPENGATE_AGENT`, a string any process can export (an in-process tool of one harness writing it into the environment of its own gate calls is enough). `gate` and `hook` now bind the identity to the adapter that delivered the call: `--harness <h>` (the Hermes plugin, Codex, Cursor, …) or, for a bare `gate`, Claude Code. `OPENGATE_HARNESS` is overwritten by it; `OPENGATE_AGENT` is kept as a label only when it equals the harness or names no harness (a persona), and ignored when it names another harness or the proxy. The ignored claim is recorded as `claimed_agent` on the `GateDecision` / hook event. Tests: forger is judged as the delivering harness for deny and allow rules.
- Not changed: the CLI and MCP tools have no delivering harness; their `OPENGATE_AGENT` stays a label. Persona-scoped `allow` rules remain spoofable by a process that controls the gate's environment (documented).

### A rule without `tool` never matched

- Three `ask` rules for a vault written without `tool` were stored and inert. Now an `ask`/`deny` without a usable `tool` reads as `"tool": "*"` (loading and in-memory), an `allow`/`route`/unknown-action rule without it is dropped (never a blanket allow), and `opengate doctor` ("policy file readable"), `opengate policy log` and the panel's file check name each one. Chosen because a tightening that is too wide costs a click, while one that silently does not apply costs the protection.

### #216 — `opengate note bug "… opengate update …"` asked

- The self-governance rules now read `command_code`: the command with the inside of quotes blanked for `opengate note|todo|decide|handoff|recall|search`, `git commit`, `echo`, `printf` (`src/command-code.ts`, linear). Chained commands, `$(…)`/backticks in the quotes, `| sh`, `> file`, `$'…'`, heredocs and unbalanced quotes are left as written.

### `opengate update` on a private repository

- GitHub answers 404 to an anonymous request for a private repo's releases, and the command said only "no downloadable release found". It now says a `GH_TOKEN`/`GITHUB_TOKEN` is needed (or, with a token set, that the token cannot read the releases). `docs/upgrade.md` has the section.

### Expired approvals under `approvals.ttl: 30m`

- Cause: two different clocks. `approvals.ttl` (and `OPENGATE_DEFERRED_USE_S`) is the **use** window after approval; the request itself is answerable for `OPENGATE_DEFERRED_PENDING_S` = 10 minutes, and nothing in the policy could change it. Requests of 04:09 and 04:20 expired unanswered after ~10 minutes. No harness caps the ttl.
- New home-policy key `approvals.pending` (half a minute to an hour, default ten minutes; wins over the env var); the Hermes block message and `doctor`/`opengate policy` now name both windows. Documented in `docs/concepts/approvals.md`, `docs/reference/policy.md`, `docs/guides/phone-approvals.md`.

## 0.9.0-beta.12 — the gate asks before its own package is replaced; `verify` tells version skew from tampering

### #211 — `npm i -g ./open-gate-<v>.tgz` replaced the installed gate without an ask

- `opengate update` asks as "Changes the gate's own governance"; the same replacement through a package manager did not. A new built-in rule asks, with the same reason, for `npm|pnpm|yarn|bun` at a command position with an install/link/update/remove verb, a global flag (`-g`, `--global`, `--location=global`, `yarn global`) and an operand that names the gate (`open-gate`/`opengate`, with a version, a `.tgz`, a `github:`/`git+` source or a path in front). Also asked, because the text no longer says what lands: a bare global `update` (every global package) and a global install/link of the working directory (`-g .`, bare `npm link`).
- The path guard gained an `install` class: writing, copying over, moving or removing `…/node_modules/open-gate/…` or a `bin/opengate` shim asks ("Replaces or changes the gate's own package or binary"), for the shell and the file tools. `approval-secret`, `sync.env`, `update.json` and `team/…` under `~/.opengate` join the gate's config files.
- Stay free: `npm i -g typescript`, a local `npm i open-gate`, `npm view|ls|pack open-gate`, `npx open-gate …`, `open-graph-…`, `open-gate-docs`, reading or copying FROM the install prefix, and text that merely mentions the command (`echo`, a commit message). Not covered (tamper-evident, not tamper-proof): `npm i -g ./some-dir` where the directory is not named `open-gate`/`opengate`.

### `verify` reported "broken at event 53408" on a ledger nobody edited

- Live ledger 05.11: the chain linked everywhere, no hash was edited. A process on OLDER code (Hermes gateway until its restart, `opengate mcp`, the sync agent) kept appending v1-hashed events after a newer process had written the first `HashSchemeUpgraded` receipt; each time a newer process wrote again it added another receipt (599 of them). `verify` demanded v2 for everything after the first receipt, so the first v1 row read as tampered.
- `verify` now accepts a v1 run after the switch only when the next receipt closes it: hashed v1 itself, `legacy_events` = its id − 1, and a digest of every `payload_bytes` below it (so the run's legacy column is pinned like the first receipt pins the old chain). An edited payload or `payload_bytes`, a deleted or relabelled receipt, or a v2 row inside an open run still breaks at the row. A born-v2 chain that an old process appended to is handled the same way. `VerifyResult.lateLegacy` counts such rows; `opengate verify` and `doctor` say so ("restart what runs the old build"). No repair, no rewrite of the ledger: the live ledger verifies as it is (9 857 late rows).

### Review hardening

- The #211 command rule also catches `eval '…'`, `corepack npm …` and `--global=true`; the path guard catches `$(npm root -g)/open-gate/…`.
- The #211 rule scanned to the end of the line from every `(npm ` / backtick `npm ` / `$(npm ` start (quadratic on a long hostile line); a scan now ends at `(` or a backtick. Linear again, with a test.
- Known, not covered: interpreter writes (`python -c`, `node -e`) into the install prefix (same limit as every other protected file); `npm i -g $(ls open-gate*.tgz)`; `tar -C <parent of the prefix>`.

## 0.9.0-beta.11 — an identical retry keeps its approval id; a replaced ask is closed on the phone

Found live on 04.11 (host on beta.8): the agent retried the identical Bash call after an ask and each retry got a new approval id, so the earlier Telegram message (and its buttons) pointed at an ask nothing was waiting on. Policy, egress and rule regexes are untouched.

### Root cause

- A Hermes deferred ask was keyed on tool + args + **session id** + cwd. The generated plugin sends `session_id or task_id or "hermes"`, and Hermes changes `task_id` between turns, so the same command in the next turn was "a different call": a new id, a new Telegram message, and an approval of the old id could not release the retry. (The Claude Code path was checked and is not affected: its code is bound to the stable session and an identical retry returns the same code; now covered by a test.)

### Fix

- The deferred key is now harness + normalised tool (`terminal` = `Bash`) + exact args (canonical, key order ignored) + cwd. Session / task id and `tool_use_id` are no longer part of it. While an ask is pending, or approved and unspent inside its window, the identical retry returns the SAME id, files nothing new and sends the phone no second message; an approval of that id releases the retry once, from whichever turn it comes. Another command, another byte or another cwd is still a different call and never shares an approval.
- Superseded asks: when the same command is asked again from another cwd while an older ask is still pending, the older one is closed with an `ApprovalDecision {decision: deny, via: "superseded", by: <new id>}` receipt. It leaves every pending list, a press on its button is refused, `opengate approve <old id>` says it was superseded and names the id to answer, and the Telegram message is edited to "↪ Superseded" with the buttons removed (the existing reconciler, no new Bot API call).
- Asks open at upgrade time carry the old key; they expire on their own and the next retry gets one new id.

### Tests

- New `src/deferred-retry.test.ts` (5 tests; 4 failed before the fix). `approval-ttl` / `deferred-approval` tests that used a different *session* as "another call" now use a different cwd; `session-approval` gets the Claude Code same-code test.

## 0.9.0-beta.10 — full gate-coverage metric, team approvals from the phone, bounded decision on huge input

Follow-ups from the beta.9 / beta.8 / audit reports. Policy, egress and the rule regexes are untouched (no new or changed pattern); the gate's control flow changes only for calls past a size cap. Test counts and batteries for this build are in the release report, not certified figures here.

### Gate coverage counts the tools Hermes and MCP actually use

- `doctor`'s `gate coverage:<agent>` counted only `Bash`/`Write`/`Edit`/`MultiEdit`/`NotebookEdit`. It now also counts Hermes's `terminal`, `write_file`, `patch` and `execute_code` and every MCP tool (`mcp__server__tool` for Claude Code, `mcp_server_tool` for Hermes). A Hermes name and its canonical name (`write_file` and `Write`) are one tool, so a plugin upgraded between a call's decision and its result does not read as a gap. The Hermes plugin template is generated from one table (`HERMES_TOOLS` in `adapters.ts`) that doctor also reads; the generated plugin is byte-identical to beta.9's.
- Other harnesses' vendor aliases (Cursor `Shell`, Gemini `run_shell_command`) are deliberately not added: their decision is recorded under the canonical name and the recorder's result under the vendor name, which would show as a false gap. Tools with no rules (`read_file`, `skill_view`, `process_manage`, the proxy's own `mcp:` rows) stay out of the count. Examples in the line now name the tool: `e.g. #123 (execute_code)`.
- Measured on the live ledger first, read-only: decision and result counts match per tool class, no systematic hole (numbers in `docs/measurement.md` §5.93).

### The three uncovered results of 03.11 are explained (they were blocked calls, not bypasses)

- #47324, #47335, #47341 (03.11 00:10): Hermes's own state shows each came back as `pre_tool_call plugin callback timed out or is still running`. The gate was slow for about a minute (a gate benchmark plus parallel sessions), Hermes blocked the call (fail-closed: it never ran) and still reported a result. No decision exists because the callback never completed.
- `doctor` now sets such results apart: a result whose entire response is the harness's block error (`{"error": "pre_tool_call plugin callback timed out…"}` or `{"error": "opengate: …"}`) and that has no decision is reported as `N blocked before running`, not counted as uncovered. A command that merely prints that text carries it inside `"output"` and is still counted.

### Team mode

- Every kind of `ask` is routed to the team by a `route-all` policy, including an ask with no rule behind it (the policy default) and the new oversize ask below; the team sees the size, never the body (tests in `src/team-telegram.test.ts`).
- **Telegram button on a team approval.** The press must come from an explicitly allowlisted Telegram user (`OPENGATE_TG_USERS`; a bare chat is not enough for a team ask), this device's member must be an approver or the owner, the `og2` callback is signed and single-use (a second press, a later deny, a button signed with another key are refused and recorded as `ApprovalCallbackRefused`), and the signed verdict is sent to the hub by the press itself instead of waiting for the next `team hub watch`. The `ApprovalDecision` records the Telegram user id and the member name. Ordinary (non-team) approvals are unchanged.
- The panel's Team card buttons (`team.decide`) were already wired; they keep their token + Origin + JSON checks.

### A huge input is decided in bounded time

- A shell command over 1 MiB or a file body over 4 MiB (characters) is no longer analysed. The gate answers `ask` at once (no rule, alias view, judge, summary or restore point is computed from the input), which is a deny wherever the harness cannot show the question. <!-- claim: illustrative — 1 MiB and 4 MiB are the configured size caps, not measurements --> Before: a command past 1 MiB was a deny, and a large file body (several MiB) was analysed for seconds. The command cap stays where it was because the harness contract promises that padding up to there is still judged. The ask text says a dangerous call inside cannot be ruled out. Timings are in `docs/measurement.md` §5.92.
- **Behaviour change:** an oversize command is now an `ask` where it used to be a `deny`; an operator can approve it. Below the caps nothing changes.

### Docs

- `docs/upgrade.md`: who runs `opengate update` (you), why the agent's attempt asks ("Changes the gate's own governance" is correct), and how phone approval works for it.
- `docs/security-model.md`: the variable-substitution reader is an approximation (order-insensitive, bounded, can only add an ask) and the size caps.
- `docs/team.md`, `docs/telefon-onayi.md`: the Telegram team-approval conditions.

## 0.9.0-beta.9 — Hermes init/doctor agree, gate-coverage accounting, Telegram env checks

Fixes found while running beta.8 on the Hermes host. No change to the decision rules (policy, gate and egress regexes are untouched). Test counts and batteries for this build are in the release report, not certified figures here.

### `init --harness hermes` and `doctor` now share one check (ledger note #205)

- `init` printed "NOT FINISHED YET: add opengate under plugins.enabled" on every run, even when the file already listed it; `doctor` read the file and said "enabled". Both now call `hermesEnabled()` in `src/hermes-config.ts`; `init` prints `hermes: enabled — …` and no manual step when the plugin is listed.
- The scan handles: a block list (indented, or at the key's own indent), a flow list `[a, "opengate"]` (also over several lines), quoted items, whole-line and trailing comments, `plugins: {enabled: [opengate]}`, and other keys under `plugins:` (e.g. `clone_timeout_seconds`) before or after `enabled`. `plugins.disabled`, a commented-out entry and a deeper `enabled` do not count.

### Gate coverage: a long-running call is matched by `tool_use_id` (accounting artefact, not a bypass)

- `doctor` showed `gate coverage:hermes` just under the limit. Reading the live ledger (read-only), all but three of the uncounted Bash results had a GateDecision of their own in the same session, many events earlier: a test run or `sleep 400` while other agents kept writing. The old rule only looked a fixed window of events back (the exact distribution is in the release report). Coverage now also counts a result whose GateDecision (same session and tool, earlier) carries the same `tool_use_id`, and the line says how many were matched that way. A result with no decision of its own stays uncovered, so a real gap still shows.
- Three results in one burst on 03.11 had no decision in their session (read-only commands during a gate benchmark); the cause is not established. They are reported honestly, not hidden.
- Hermes runs the plugin's `pre_tool_call` for every tool and treats a timed-out callback as a block; the plugin template needed no change. Coverage still counts only the shell and edit tool names (Bash for Hermes), not `write_file`/`patch`/`execute_code`; see Known limitations.

### `doctor`: services on older code come with their restart command

- `1 other process(es) on older code (sync-agent ×1)` now continues with the exact command: `systemctl --user restart opengate-sync-agent.service` on Linux, `launchctl kickstart -k gui/<uid>/com.opengate.sync-agent` on macOS (same for `telegram` and `hub`), and a plain stop-by-pid line for anything unsupervised.

### Telegram: env checks and a ready Linux unit

- `doctor` has a `telegram env` check over the OPENGATE_TG_* lines of the listener's env file (the unit's `EnvironmentFile=`, `~/.hermes/.env`) and the process environment: values wrapped in or containing smart quotes (“ ” ‘ ’), invisible characters, an `export` prefix (systemd rejects it), a key set twice, and masked or placeholder values (`***`). It prints names and line numbers only, never a value.
- New `opengate telegram fix-env [--file f] [--apply]`: dry run by default; `--apply` keeps `<file>.bak-<time>` (0600) and strips the smart quotes, drops `export`, removes earlier duplicates. A masked or empty value cannot be invented and is reported.
- `opengate telegram service install` on Linux now prints a complete systemd user unit (`EnvironmentFile=`, quoted `ExecStart`, `Restart=always`, `[Install]`) and the three commands to enable and check it. Nothing is written for you.

### Distribution (merged from `emru/dist-1`)

- Homebrew and Scoop templates point at the beta.9 tarball with its real sha256; a version-sync test fails if they drift. `scripts/upgrade-path-test.sh` and `docs/upgrade.md` cover the beta.5/beta.7 → current upgrade path.

### Known limitations

- Gate coverage counts Bash/Write/Edit-named tools; Hermes's own `write_file`, `patch` and `execute_code` are gated (the gate report lists their decisions) but not part of the ratio yet.
- Three Hermes results from 03.11 have no matching decision; the cause is unproven.
- `fix-env` repairs smart quotes, `export` and duplicates only; it cannot recover a token that was masked.

## 0.9.0-beta.8 — closing the beta.7 known limitations, practical phone approvals

Closes five of the six beta.7 known limitations (ledger hash coverage, anchor freshness, unsigned backups, MCP `inputResponses`/`requestState`, TOTP race) and makes approving from a phone practical. Test counts and batteries for this build are in the release report, not certified figures here.

### Practical phone approvals

The operator approves from a phone; the boundary does not move: an approval still binds to the exact call and is spent once.

#### Configurable ask validity: `approvals.ttl`

- Home policy `{"approvals": {"ttl": "10m"}}` (`"90s"`, `"5m"` or seconds; between thirty seconds and thirty minutes, default two minutes) sets how long after approval the agent's identical retry still passes (Hermes deferred approvals). Out-of-range or malformed values are ignored, never clamped up: a typo cannot loosen the gate. Only the home policy is read (a project policy can only tighten; `doctor` flags the key there). Editing `policy.json` stays a governed, receipted act (`PolicyChanged`).
- Each request records the window it was asked with; the effective window is the shorter of that and today's setting, so lowering the ttl shortens pending asks at once and raising it never stretches an old one. `OPENGATE_DEFERRED_USE_S` now accepts up to 1800; the policy value wins over it.
- `opengate policy` prints the active value; `doctor` adds an "approval validity" line and explains an unusable `approvals.ttl`.

#### Same id on an identical retry

- While an ask for the identical call is pending, or approved and not yet used inside its window, the gate returns the SAME id (and sends the phone no second message). A retry after expiry, a spent approval, a denial, or a different call/session mints a new id.

#### `opengate approve` / `deny` answer clearly

- Success: `approved <id>: <tool> <summary>, valid until HH:MM <zone> (N min)` or `denied <id>: …` (summary redacted).
- Failure (exit 1) says why: unknown id, ambiguous prefix, expired "N min ago" with what it was, already answered/used, and the id that is waiting now when the agent has asked again for the same call.

#### Telegram approval button, end to end

- New `src/telegram-button-e2e.test.ts` runs the whole path against a fake Bot API on 127.0.0.1: ask → one message with Approve/Deny → signed press → identical retry passes once → message closed. Replay, another chat, another ask's signature, a forged MAC and a press after expiry are refused with receipts.
- Salvaged from `emru/phone-approvals` (already in this base, commit 0360a33): Telegram 409 detection, signed callbacks, tunable deferred window, one-time mobile links with optional TOTP, doctor channel health, ADR-021/022.

#### Team mode notes

- Same id × team quorum: while a team-routed Hermes ask is pending, the identical retry returns the same id and files nothing new on the hub (one team ask per pending request); the quorum is still required (`src/team-gate.test.ts`).
- Fixed while testing that interaction: for a team-routed ask whose route does not let the local approver answer (`route.local` off), `opengate approve <id>` on the requester's own deferred request no longer releases the call. Only the team's verdict (`via: team`, written by `team hub sync`) does; a local approve is ignored, a local deny still denies. With `route.local` on, the local approver answers as before.

### Ledger hash v2: `payload_bytes` is now covered (ADR-033)

- New events hash `payload_bytes` too. Old events keep the v1 rule; a `HashSchemeUpgraded` receipt marks the switch, so existing chains and signed anchors stay valid. `verify` handles mixed v1/v2 chains and decides the scheme by position, not by the editable `hash_scheme` column. The receipt also pins a digest of the legacy `payload_bytes` values. Schema v24.

### Anchor freshness: `verify --anchor --max-age`, doctor, compliance pack

- `opengate verify --anchor [<file|git:tag>] --max-age <30d|12h|90m|2w>` fails when the anchor (its signed timestamp) is older than the limit, or dated in the future. A missing, unparsable, `=`-form or `--anchor`-less `--max-age` exits 2 instead of silently skipping the check.
- `doctor` gets a `chain anchor` check: warns when the newest EXTERNAL anchor is older than 14 days (`OPENGATE_ANCHOR_MAX_AGE_DAYS` to change) or when only home-directory copies exist. Silent when you never anchored.
- The compliance pack records the latest stored anchor's age in `evidence.json` (`anchors.latest.ageDays`) and `summary.md`.

### Signed backups

- The local backup sidecar and the hub backup manifest are now signed with the device key (Ed25519, same key as chain anchors; `src/backup-sign.ts`). `backup --rehearse`, `backup verify --from <hub>` and `restore --from <hub>` check the signature BEFORE reading the backup (and before any chunk download): edited metadata or a different signer than expected is refused outright; `--pubkey <file|base64>` names the expected signer when this machine has no device key (fresh machine).
- Backups made by earlier versions are unsigned: they are refused unless the operator passes `--allow-unsigned`. That flag is human-only: the CLI refuses it for an agent identity or a session without a terminal, and the default policy asks for any `restore`/`backup` command carrying it. An invalid signature is never overridable.
- `backup --list` shows signed/unsigned.

### MCP proxy: `inputResponses` judged, `requestState` bounded

- A `tools/call` that carries `inputResponses` (the client's answers to a server's `input_required` questions) is now judged as arguments: the whole answer set next to the real arguments, and each answer's `content` fields hoisted beside them, plus the shell/write alias views (`tool-alias.ts`). Views only tighten (an ask/deny from any view wins); an ask shows the approver the answers.
- `requestState` stays opaque but must be a string of at most 16 KiB with no control characters; `inputResponses` at most 32 keys / 256 KiB. Anything else is refused with `-32602` before the upstream sees it, and the refusal is a receipt.
- The ledger records `requestState` and `inputResponses` as sha256 + size (+ the response keys) only, never their text.

### TOTP: a code can be burned only once across processes

- Accepting a TOTP code now claims `approval-totp.used/<counter>` with `O_EXCL`; the filesystem arbitrates, so two processes presenting the same code cannot both pass (the old read-compare-write let both through; reproduced by a two-process test before the fix). An unwritable claim directory refuses the code. `totp setup`/`remove` clear the claims.

### Docs

- ADR-033 (ledger hash v2) and ADR-034 (anchor freshness, signed backups, MCP inputResponses/requestState, TOTP lock) in `docs/architecture.md`.
- `docs/guides/phone-approvals.md` (Turkish phone guide), ADR-035 (phone approvals: ttl, same id, feedback) in `docs/architecture.md`, `approvals` in the policy reference.

### Upgrade notes

- Backups made by beta.7 or earlier are unsigned: `backup --rehearse`, `backup verify` and `restore` refuse them until the operator passes `--allow-unsigned` (human-only; refused for agents and sessions without a terminal). Details in `docs/guides/backup.md`.
- Restoring on a new machine (no device key) needs `--pubkey <file|base64>` naming the expected signer.
- The first write after upgrade adds one extra ledger event (`HashSchemeUpgraded`, schema v24); existing chains and signed anchors still verify.
- Upgrade path: `opengate update` (or reinstall); `opengate --version` should say `0.9.0-beta.8`.

### Known limitations

- Ledger events written before the upgrade keep the v1 hash rule: their `payload_bytes` is pinned by one digest in the `HashSchemeUpgraded` receipt, not hashed per event.
- Anchor freshness is enforced only when you pass `verify --anchor --max-age`; otherwise `doctor` warns.
- The Telegram button path is tested against a fake Bot API, not the live Telegram service.
- `approvals.ttl` is read only from the home policy.
- A Bash heredoc above the command-size cap is denied; use the Write tool instead.

## 0.9.0-beta.7 — optional warm decision daemon, held-out brain evaluation, recall language fixes

Two additions on top of beta.6. The warm daemon is opt-in and off by default; the recall changes apply to every `recall`. Numbers below that are not certified say so; the measurement log (`docs/measurement.md`) carries the detail.

### Optional warm decision daemon: `opengate gated start|stop|status` (`emru/gate-latency`, ADR-032, measurement.md §5.90)

- **Opt-in, default off.** Nothing runs unless you start it; without a socket every `gate`/`hook` call costs one extra `lstat` and behaves exactly as before. A daemon is never required, and `OPENGATE_GATED=0` makes a process ignore a running one. A systemd user unit **template** (not installed by anything) is in `docs/gated.service.example`.
- **Same code, one long-lived process.** The daemon runs the very functions the cold path runs (`decideGate`, `cmdHook`), so Node start-up, module loading and regex compilation are paid once. Receipts are written by the same `Ledger` (same hash chain, same fsync); the daemon holds no policy, halt or ledger state between requests: policy, project policy and `halt.json` are re-read per request.
- **Fail-closed by construction.** Unix socket in `<OPENGATE_HOME>/run/` (dir 0700, socket 0600, token 0600); both ends refuse anything not owned by our uid or open to group/other. Node has no `SO_PEERCRED`, so requests and replies carry an HMAC under a per-start random token instead. A request is answered only if build, home, `HOME`, home+project `policy.json` sha256 and the ledger file identity all match; the client re-checks the reply against its own values. **Any** error, timeout (short by default, `OPENGATE_GATED_TIMEOUT_MS`), garbage, stale socket, wrong owner, version skew or policy skew runs the ordinary in-process path. The daemon never holds an `ask` (it hands the call back before any approver, session code or deferred request is touched) and does not serve policies with counters, rates or a judge.
- `gate.ts`: `GateDeps.refuseAsk` / `AskRefused` (daemon-only seam). `gate-cmd.ts`/`hook-cmd.ts`: the decision and recorder bodies are importable without touching stdin/stdout (`decideGate`, `cmdHook(argv, raw)`), the cold path is a thin wrapper around them.
- Tests: `src/gated.test.ts` (entry parity on the same 14 payloads + receipts, `kill -9`/SIGSTOP/stale socket, forged and half-written replies, version/policy skew, ask handling, halt/policy re-read, concurrent clients). `scripts/bench-gate.mjs --daemon`: interleaved cold vs warm. Latency numbers are diagnostic (loaded host), not certified: see measurement.md §5.90.

### Brain measurement D5: held-out recall evaluation + recall language fixes (`emru/brain-eval`)

- **Held-out recall evaluation** (`scripts/recall-eval-gen.mjs`, `scripts/recall-eval.mjs`, `scripts/recall-eval/*.json`): a seeded synthetic project ledger (336 facts, real supersession receipts) and 15 query families (decided flag, why changed, what failed, who did it, time-scoped, "not anymore", history, multi-hop, handoff, typo, abbreviation, Turkish inflection, ASCII-folded Turkish, cross-language, paraphrase) + 40 unanswerable asks. 8 dev / 16 held-out queries per family, split by entity; gold comes from the generator, never from a retriever's top-k. Metrics: nDCG@5, Recall@5, MRR, hit@1, wrong-answer rate on unanswerable asks, retired-above-current rate, latency. The local MiniLM mode is reported SKIPPED when the runtime is absent.
- **`battery-audit`** now audits `scripts/recall-eval/heldout.json` by default; it no longer carries `no-held-out` / `label-from-system` (the legacy pooled `recall-battery.json` still does, truthfully).
- **Recall now meets more questions:** accent/dotless-ı folding, Turkish case-suffix stems validated against the brain's own words, English derivation stems (`failure` → `failed`), calendar dates (`October 4`, `4 Eylül`, `in September`) against ISO dates in facts, one-edit typo repair for terms the brain does not know, a developer-abbreviation table. Large gains on the held-out families that were failing (time, typo, failed, tr-ascii, history); the unanswerable wrong-answer rate is unchanged and the `recall-bench` ratchet is unchanged. Numbers: `docs/measurement.md` §5.91. Measurements, regressions found on the way, and negative results (paraphrase, cross-language, multi-hop, short unanswerable asks): `docs/measurement.md` §5.91.
- **Questions about the past reach retired facts** ("what was the retry limit before", "eskiden …"): `recall` also searches superseded facts and marks them `[superseded — no longer stands]` (CLI, MCP, Telegram). A present-tense cue ("now", "still", "artık") cancels it; `RecallOptions.includeSuperseded` pins it either way.
- Latency: `recallPool` is somewhat slower on the 336-fact eval brain (same-process A/B on a loaded host; figures in `docs/measurement.md` §5.91).

### Security fixes from an independent adversarial audit

An independent adversarial audit of this build found the issues below; each has a failing-first regression test (`src/audit-beta7*.test.ts`, `src/audit-round2.test.ts`) and is fixed in this release.

**High**

- `secret get --reveal` is now governed by the gate.
- Tool and field aliasing views (`src/tool-alias.ts`) can no longer route a call around a rule.
- Secret-read protection hardened: `/proc/*/environ` spellings, relative reads after `cd`, `sqlite`/`awk`/`duckdb` readers, `Grep` over key directories, and variable-assembled secret paths.
- `compliance verify` / `compliance anchor` flag parsing could silently leave the check unpinned; it is now strict.
- Deferred approval: a deny-then-approve race is closed.
- Command lines above the hard size cap are denied quickly instead of being scanned.

**Medium**

- Team approval after expiry is refused.
- Halt alias keys are honoured.
- `approve-web` governance verbs are gated.
- MCP `_meta` is allowlisted.
- Homoglyph and zero-width injection flags.

### Known limitations

- `payload_bytes` is not part of the receipt hash.
- Anchor freshness is not enforced.
- The backup sidecar is unsigned.
- MCP `inputResponses` / `requestState` pass through unfiltered.
- TOTP has a cross-process race.
- A Bash heredoc above the command-size cap is denied; use the Write tool instead.

## 0.9.0-beta.6 — Node 22 security fix, distribution readiness, docs site, compliance/scan, team hub, gate latency

**Security fix — if you run beta.5 on Node 22, upgrade.** Two built-in rules (the `.env` read rule and the unlisted-URL resolver-tampering rule) were silently skipped on Node 22 (details under "Distribution readiness"). Node 24 was not affected. ADR numbers: 026 compliance pack, 027 scan, 028-030 team hub, 031 gate latency; measurement §5.88 compliance/scan, §5.89 gate latency.

### Distribution readiness and the Node 22 fix (`emru/distribution`)

- **Fix (Node 22): two built-in rules were silently skipped.** `fnDef` in `src/egress-rules.ts` declared the same named group (`f1`/`f2`) twice; Node 22's V8 rejects that (Node 23+/24 accepts it), `compile()` swallows the error, so on the supported-minimum Node the `.env` and unlisted-URL resolver-tampering rules protected nothing (`opengate doctor` flagged "policy rules compile"). Found by the clean-container install matrix. The group now appears once (lookahead keeps the `name() {` form's required parens). Guard: `src/policy-portable-regex.test.ts` checks the rule text for duplicate group names on any Node.
- **Installer (`install.sh`):** downloads fall back to Node's own `fetch` when neither `curl` nor `wget` exists (the `node:*-slim` images have neither; before: "neither curl nor wget"). `OPENGATE_INSTALL_FETCHER=curl|wget|node` forces one. Plain `http://` is accepted for loopback only (tests); any other `http://` source stops with "only https://".
- **Installer (`install.ps1`):** `Get-Download` forces TLS 1.2 and silences the progress bar for the call (Windows PowerShell 5.1 on older .NET could not talk to GitHub; the bar made downloads crawl). Static only: not run on Windows.
- **Publish readiness:** `scripts/pack-check.mjs` (`npm run pack:check`, also the last step of `release:check`) — tarball contents/size budget (budget set in the script: packed size, unpacked size, file count; beta.5: 1.07 MB / 3.5 MB / 411), no tests/sources/maps/secrets, no install-time scripts, no dependencies, engines = `install.sh`, repository url shape. `publishConfig: { access: public, provenance: true }` (a local `npm publish` now fails on purpose). `docs/ci/release.yml` skips npm publish with a warning from a private repo (npm refuses provenance there). `docs/publish.md` (Turkish, step by step).
- **Install matrix:** `scripts/install-matrix.sh` + `install-matrix-run.sh` (Node 20, 22 and 24 on debian-slim and alpine, unprivileged user, temp HOME: install → `--version` → `init --harness claude-code` → `doctor` → gate allow/deny/ask → uninstall → default prefix → download with whatever fetch tool exists). `scripts/update-path-test.sh` + `fake-github-release.mjs`: `opengate update` beta.4 → beta.5 against a loopback fake GitHub API; a tampered tarball is refused and the old version stays.
- **Templates:** `docs/dist/homebrew/opengate.rb`, `docs/dist/scoop/opengate.json` (untested on macOS/Windows; need a public release URL), kept consistent by `src/dist-templates.test.ts`.

### Documentation site and onboarding (`emru/docs-onboarding`)

- **`opengate tour`**: a guided walkthrough in a throwaway `OPENGATE_HOME`/`HOME` (a temp directory it creates and deletes). It runs the real gate and shows an allow, a deny from a rule, an ask from a built-in rule (and the same ask denied with an `onay` code in a mode that cannot show a dialog), the receipts and `verify`, then recall and `why` for one planted fact with its source event. Child processes get a scrubbed environment (no inherited `OPENGATE_*`, so a configured Telegram bot cannot be messaged), the temp directory is removed only if it is an `og-tour-*` directory directly under the temp dir, and the caller's own home is never created or opened. `--yes` skips the pauses.
- **README top rewritten**: what it is in two sentences, a panel screenshot (`docs/img/panel.png`), a try-it-first tour, a quickstart for Claude Code, Codex and Hermes, a "what it blocks" table (default ask versus opt-in deny) and an honest-limits list. The long form follows unchanged. No new measured numbers; every existing one is untouched and `release-claims` still passes.
- **Docs site structure** under `docs/`: getting started; concepts (ledger, brain, gate, approvals, sync, halt, lockdown, team); how-to guides (Telegram approvals on a headless Linux server with env vars or the encrypted-file vault, `allowHosts`, policy packs, backup and restore, evidence export for an auditor, scan in CI); reference (CLI, policy schema, MCP tools, environment variables); troubleshooting (gate timeouts, the two-minute approval window and the identical-call rule, Telegram 409, missing keychain, the ESM/CJS `TMPDIR` test issue); FAQ; security model. Turkish mirror for the key pages in `docs/tr/`.
- **Generated reference that cannot drift**: `docs/reference/cli.md` is built from the text `opengate help` prints and `docs/reference/mcp-tools.md` from the tool list the MCP server answers with (`npm run docs:gen`; `--check` fails when stale).
- **Zero-dependency site builder**: `npm run docs:build` renders `docs/` to `docs-site/` (gitignored) with a small Markdown converter in `scripts/docs-lib.mjs`. No new runtime or dev dependency.
- **`src/docs-site.test.ts`**: every command in `HELP` and every dispatched command has a CLI reference entry (or is listed as internal), every MCP tool has an entry, the committed reference equals what the code generates, every `OPENGATE_*` variable read in `src/` is described, nav pages and relative links resolve, the Turkish key pages exist, the site builds with no dead links, and the JSON policy examples load as written.
- **Fix (docs/help drift):** `opengate help` described the MCP server as "13 agent-facing brain tools" and the README said 26; the server lists 28 (the two handoff tools were added later). Both now point to the generated list instead of repeating a number.

### Compliance evidence packs and repository scan (`emru/compliance-scan`; ADR-026, ADR-027)

- **`opengate compliance export --framework owasp-asi|soc2|ai-act-art12 [--from] [--to] [--content] --out <dir>`** writes a signed evidence pack: `summary.md`, `evidence.json`, CSVs, a signed chain-head anchor, `manifest.json` (sha256 of every file) and an Ed25519 `signature.json` from the device key. Each control (OWASP ASI01–ASI10; SOC 2 CC6.1, CC6.3, CC7.1–7.4, CC8.1; EU AI Act Art. 12, 19, 26(6)) cites its source and read date and is mapped to ledger receipts — chain verdict and anchors, gate decisions by tool and harness, approvals with channel and latency, `PolicyChanged`, halt, secret-lockdown denials, MCP pin drift and flags, sync/backup — with what the ledger cannot show stated under every control (`not evidenced`). It is evidence, not an attestation; no raw prompts or tool I/O are read; gate free text only with `--content`, redacted. A `ComplianceExported` receipt is left. **`opengate compliance verify <dir> [--pubkey] [--ledger]`** re-derives every digest and the signature, flags edited/missing/extra files, and checks the pack's chain head is still in the ledger. Timing and what was not measured: `docs/measurement.md` §5.88.
- **`opengate scan [path] [--format text|sarif] [--fail-on error|warning|note|none] [--out f] [--rules]`** statically scans a repository for agent-risk configuration (14 rule ids): catch-all/interpreter permission allows, bypass-permissions defaults, hooks that bypass the gate, unpinned `npx`/`uvx`/docker MCP launchers, plaintext secrets and plain-http transports in MCP config, Codex/Cursor/Gemini yolo settings and flags, committed `.env`, tracked `settings.local.json`, and workflows that run an agent with a write token or on untrusted issue/PR text. Never echoes a secret; exit 0/1/2. SARIF 2.1.0 validated against the vendored OASIS schema (`docs/tests/sarif-schema-2.1.0.json`) and, independently, with Python `jsonschema`. `docs/ci/opengate-scan.yml` is a copy-ready GitHub Action template (not installed under `.github/workflows`).

### Gate/recorder cold-start latency (`emru/gate-latency`, ADR-031, measurement.md §5.89)

- **`gate` and `hook` no longer load the whole CLI.** `cli.ts` is now a thin entry that loads `gate-cmd.ts` / `hook-cmd.ts` for those two commands (the full CLI moved unchanged to `cli-main.ts`). The gate's module graph is about a quarter of what it was; the recorder's about a tenth. Decisions, wire formats and exit codes are unchanged (`src/entry-parity.test.ts` compares the thin entry with the full CLI byte for byte).
- **Remote approvers (Telegram/SMTP/panel) load only when an ask would reach them** (`GateDeps.prepareApprovers`); a load failure ends in a deny.
- **V8 compile cache** for the built CLI in `<OPENGATE_HOME>/compile-cache` (opt out: `OPENGATE_NO_COMPILE_CACHE=1`); a damaged cache costs speed, not a verdict. Regexes compile once (`--no-regexp-tier-up`, gate/hook only).
- Leaf modules (`canonical-json`, `key-ref`, `fact-grade-config`, `distill-marker`) so policy parsing no longer drags in the bundle, vault and distiller; `node:http(s)` in `embed.ts` is fetched at call time (no `undici` on every start).
- **`scripts/bench-gate.mjs`**: N-run wall and CPU p50/p95 for `gate`/`hook`, `--ab` interleaves two trees on a noisy host. Numbers are diagnostic, not certified (the host was not quiet); see measurement.md §5.88.
- Integration note (beta.6): the team-hub gate wiring (`deps.team`, ADR-029) lives in `gate-cmd.ts` and `team-gate.ts` is loaded only when the home has a team config; `compliance`, `scan` and `team hub` run through `cli-main.ts` via the thin entry.
- Internal: `src/cli.ts` imports in tests that used named CLI exports now point at `src/cli-main.ts`.

### Team hub (`emru/team-hub`, ADR-028/029)

- **`opengate team hub …`**: serverless, end-to-end encrypted team channel over any `SyncHub` — signed invites, owner-rooted roster, roles (owner/approver/member), revoke + re-key, owner-signed tighten-only team policy (`Policy.teamLayer`, re-verified on every `loadPolicy`, `PolicyChanged` receipt per device), cross-member approvals with quorum and latency stats, panel Team view (`/api/team-hub`). Guide: `docs/team.md`.
- **Team hub round 2 (ADR-029 addendum, ADR-030)**: owner-signed `route` sends matching `ask` rules to team approvers from the gate (`deps.team`); **fail-closed** — hub unreachable, non-member or an inconsistent owner log is never an approval (`route.unreachable` = `deny` by default). `route.local` lets the local approver race the team. Hermes (deferred) files the team ask beside the local request and `team hub sync|watch` turns the verdict into its decision. Team asks an approver may answer are mirrored into the local approval ledger, so the panel (new **Team approvals** card, `team.decide`, same token/origin/JSON checks), Telegram signed `og2` buttons and `opengate approve` work unchanged; `team hub watch` forwards answers. **Owner transfer**: signed handover + successor acceptance (`team hub transfer accept|give`), chain replayed from the root owner, old owner frozen. **TH-3**: monotonic high-water mark per device + member-signed receipts in clear ack headers detect a withheld/rolled-back owner-log suffix (`TeamOwnerLogGap`; approvals refused meanwhile). Hub adapters exercised with a shell-executing fake ssh transport, a local bare git repo and an in-process SigV4 S3.
- **Fix**: the panel page script shipped in the team hub round 1 contained escaped quotes in the Team section and did not parse (the whole panel script failed to run); the script is now syntax-checked by a test.

## 0.9.0-beta.5 — secret lockdown, MCP tool diff, chain anchor, OTel export, phone approvals, lite profile, handoffs

### Next hardening (`emru/next-hardening`)

### Secret lockdown round two and the n/a v2 vector set (ADR-020)

- **Directory-wide reads and environment dumps** under `secrets: "lockdown"` (`tar`/`zip`/`grep -r`/`rsync`/`cp -r`/`find -exec` over a directory that holds a secret; bare `env`/`printenv`/`set`/`export -p`/`declare -p`/`ps e`/interpreter dumps). Ledger-copy replay results and every new deny explained: `docs/measurement.md` §5.86.
- **Fix:** `export X="…$(cmd)…"` (a quoted assignment) was taken for a bare `export` environment dump; `export`/`declare`/`typeset`/`readonly` now dump only when truly argument-less.
- **Parity n/a v2:** `docs/tests/parity-vectors-na-v2.json` (201 single-label rows from an external comparison suite, not published; skipped when absent) is reported by `npm run parity` as an informational, non-ratchet line (AGREE 128 / WEAKER 18 / STRICTER 55). The 18 WEAKER were checked against `decide()`: no real gap (each row's `note` classifies it; `src/parity-na-v2.test.ts` requires one). Main parity unchanged: 3573 / 306 / 20 / 809.

### Secret-vector lockdown (opt-in, ADR-016)

- **`"secrets": "lockdown"`** in a policy file (or `OPENGATE_SECRETS=lockdown`) denies any call that would show the CONTENT of a dotenv (`.env*`, `.envrc`), MCP config (`.mcp.json`, `.cursor/mcp.json`, `~/.claude.json`), `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `~/.docker/config.json`, `~/.netrc`, ssh private key, `~/.git-credentials` or `/proc/<pid>/environ` — through `Read`, `NotebookRead`, `Grep`, `Glob`, any other tool's path-like arguments, and every shell reader (default-deny on the verb, so `cat/less/head/tail/grep/rg/sed/awk/base64/xxd/strings/cp/tar/zip/python -c …` all fall without being listed). Handles `./`, `//`, `..`, `$HOME`/`~`, quote splitting, brace expansion, globs (`.en*`, `.e?v`, `~/.ss*/id_*`), case, symlink targets, `$(…)`, `< file`, a path parked in a variable. Templates (`.env.example`…) and non-reading uses (`ls`, `rm`, `chmod`, `git add`, `cp .env.example .env`, `ssh -i key`, `--env-file`, `source`) pass. It only tightens, decides before every rule, and `doctor` prints a hint (`secret lockdown: off (opt-in)`).
- Replay on a copy of the real ledger: the new denies are each explained in `docs/measurement.md` §5.82 — one true positive, one truncated-heredoc replay artefact, one script text that names the file. Limits (directory-wide reads, `printenv`) are in the README.

### OpenTelemetry GenAI export (ADR-019)

- **`opengate export --otel [<file>|<otlp-http-url>] [--days N] [--session <id>] [--content]`** maps the ledger to OpenTelemetry **GenAI semantic conventions** (the conventions now live in `open-telemetry/semantic-conventions-genai`; core semantic-conventions v1.44.0; every GenAI attribute is *Development* status — read 2026-11-02): one trace per session, a root `invoke_agent {agent}` span (`gen_ai.agent.name`, `gen_ai.conversation.id`) and one `execute_tool {tool}` span per gated call (`gen_ai.operation.name`, `gen_ai.tool.name/type/call.id`), the gate's decision, reason and ledger event id under `opengate.*`, denied/failed calls as status ERROR (`error.type`), flag/drift receipts as span events on the root. Output is OTLP/JSON; the default is an offline file (no network); an `http(s)://` target POSTs to `<url>/v1/traces` in batches (headers from `OTEL_EXPORTER_OTLP_HEADERS`). Tool arguments/results are **not** exported unless `--content` (then redacted and clipped). Deterministic ids: the same ledger exports byte-identically. Real ledger copy: 5,839 spans in 137 traces.

### Signed chain head + external anchor (ADR-018)

- **`opengate anchor [--file <path>] [--git [tag]]`** signs the current chain head (hash, last id, count, time) with a per-device Ed25519 key (`<home>/anchor/device-ed25519.key`, 0600, created on first use) and writes it to `<home>/anchor/heads/`, optionally to a file (plus `<file>.sha256`, the digest an RFC 3161 `openssl ts -query` stamps later) and/or an annotated git tag `og-anchor-<id>` whose message is the anchor. It never pushes and never calls a network; a `ChainAnchored` receipt records it. **`opengate verify --anchor [<file>|git:<tag>] [--pubkey <file|base64>]`** checks the signature, that the signer is this device's key (or the one you name), that the anchored head is still event #N of the chain, and that the whole chain verifies — so an edited row, a truncated ledger, and a history rebuilt with recomputed hashes each fail. Honest limit: an anchor kept only beside the ledger is no defence against someone holding the home directory; the point is the copy you move out. Timings on a real ledger copy: `docs/measurement.md` §5.84.

### MCP tool pinning: readable drift diff + injection flags (ADR-017)

- **Drift is explained, not just counted.** Pinning (hash of each upstream tool's whole definition, ask/deny/allow via `toolManifestChange`) already existed; now a changed/added/removed tool comes with a diff — description as `[-old-][+new+]`, input properties added/removed, `required`, nested schema, other fields — shown to the approver. The refusal the agent receives and the new `McpToolDiff` receipt carry the structure only (no server-written text). Per-tool `McpToolSnapshot` receipts (redacted, clipped; a flagged description is never stored) give the diff its "before".
- **Injection markers are flagged, never blocked.** `src/tool-scan.ts`: override/addressee/stealth phrasing (reusing output-screen), `<IMPORTANT>`-style hidden tags, zero-width/bidi/tag characters, secret paths and "read X and pass it as …" in tool descriptions → `ToolDescriptionFlagged {server, tool, hash, kinds, fields}` once per tool and pin hash; agent-addressed text in `tools/call` results → `OutputFlagged {via: "mcp-proxy"}`. Receipts never contain the text.

### Phone approvals (`emru/phone-approvals`, ADR-021/022)

- **Signed Telegram buttons** (`og2:` HMAC bound to request id + command hash + expiry), replay protection, `OPENGATE_TG_USERS` allowlist, refusal receipts; the unsigned `og:…:yes` format is no longer accepted.
- **Messages are edited** to approved / denied / expired when the request is settled from any channel.
- **409 detection:** `telegram-health.json`, failing `doctor` check with the fix, `opengate telegram check`, `opengate approvals --channels`.
- **Hermes deferred window configurable** (`OPENGATE_DEFERRED_PENDING_S`, `_USE_S`, `_WAIT_S`); a fresh deferred ask now also messages the phone.
- **One-time mobile approval link** (`opengate approve-web serve|url|totp|status`): 128-bit single-use token (only its hash in the ledger), loopback by default, `--lan` requires TOTP, optional RFC 6238 TOTP for approving.
- **Headless Linux:** the "no keychain available" error now lists the ways out; opt-in encrypted-file vault (`OPENGATE_VAULT_PASSPHRASE`, scrypt + AES-256-GCM).
- Tests use a local fake Bot API; not verified against live Telegram. Guide: `docs/telefon-onayi.md`.

### Lite profile, agent identities, addressed handoffs (`emru/lite-handoff`)

- **`opengate init --profile lite`** (ADR-023): gate + ledger recorder only (2 hooks vs 13; no skill, MCP, hint). Manifest sha256 receipted as `ProfileInstalled`. `full` stays the default and unchanged. Measured in `docs/measurement.md` §5.87 (same per-call cost, no fixed per-session hooks).
- **Stable agent identity** (ADR-024): `harness/name@device`; policy `agent` specs match name, full identity, `harness:x`, `@device`. Ledger `agent` column unchanged (no migration).
- **Handoffs** (ADR-025): `opengate handoff --to <agent> --task …`, `handoff list|ack`; ledger events `Handoff`, `HandoffAck`, `HandoffDenied`; hashed Git state; home-policy `handoff` dispatch matrix (agents denied by default); MCP `handoffs` + `handoff_ack`; the target's `context` carries its open handoffs inside the token budget. **Behaviour change:** two new MCP tools and a larger schema-size budget (`docs/measurement.md` §5.87).

## 0.9.0-beta.4 — kill switch, policy receipts, MCP 2026-07-28, harness contract fixes, Serai parity round 2

### Sync hardening (`emru/sync-hardening`)

- **`devices pair --hub folder:<dead path>` no longer hangs (exit=null).** Node's `mkdir({recursive:true})` never returns under a parent that refuses every create (e.g. `/proc/no-such`); `FolderHub` now creates directories with its own bounded walk and fails with `hub folder … is not usable: ENOENT …` (exit 1, nothing written).
- **Stale sync lock after a clock step-back.** A `sync/lock` stamped in the future by a live pid stayed `busy` indefinitely; a stamp more than 10 minutes off in either direction is now stale.
- Tests for hub write atomicity, duplicate/reordered records, timestamp skew and a long log (`sync-hardening.test.ts`); guarantees and the known whole-tail-in-memory limit in `docs/sync-guarantees.md` (Turkish). No design change, no ADR.

### Panel v2 (`emru/panel-v2`)

- **Local panel: approvals, policy replay, brain history, status.** (1) *Approvals* channel + card: harness badge, redacted command, reason, countdown scaled to the real window (deferred Hermes requests keep their 10-minute window); recently answered requests listed; `/api/approvals` redacts again on the way out. (2) *Policy replay* (`POST /api/replay`, `panel-v2.ts`): paste/upload a candidate policy, the existing replay engine reports which past gated calls change verdict (counts, loosening flagged, examples); nothing is saved or adopted, a `PolicySimulated` receipt keeps counts + hash. (3) *Brain*: "superseded history" toggle (`/api/brain-superseded`) shows retired facts with their replacement; receipts via the existing drawer. (4) *Status* (`/api/status`) uses the same `statusRows()` the MCP `status` tool now shares. Security: writes need the `x-opengate-token` header + same-origin + JSON (replay body capped at 256 KB); CSP gains `base-uri/form-action 'none'`, `frame-ancestors 'none'`; still 127.0.0.1 only, no remote assets, no new dependencies. <!-- claim: illustrative — 256 KB is the configured replay body limit, not a measurement -->

### MCP stateless (2026-07-28) + legacy, tool annotations (`emru/mcp-stateless`)

- **Dual-era MCP server.** Verified against modelcontextprotocol.io: `2026-07-28` is the latest revision and removes `initialize`, `Mcp-Session-Id`, `ping`; adds `server/discover`, per-request `_meta` version, `resultType`, `ttlMs`/`cacheScope`. `opengate mcp` / `serve` now serve a request that declares its version statelessly, and still answer the `initialize` handshake for 2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 (client version echoed; unknown → 2025-11-25; was a hard-coded 2025-06-18). Unsupported version → `-32022` with `{supported, requested}`. Legacy `ping` answered. `serverInfo.version` is the package version (was a stale `0.3.0`).
- **Tool annotations.** All 26 tools annotated: the 23 pure readers `readOnlyHint: true`; `todo_add`/`note_add`/`decide` `readOnlyHint: false, destructiveHint: false`. Schema token budget raised to fit the annotations (measured cost: `docs/measurement.md`).
- **`opengate serve` `POST /mcp`.** Notification → 202 (was 204); GET/DELETE → 405 `Allow: POST` (was 404); `MCP-Protocol-Version` validated; modern requests need matching `Mcp-Method`/`Mcp-Name` (`HeaderMismatch` -32020, 400); JSON-RPC batches answered. Still stateless, no session id, bearer token on every route (403, OAuth not implemented).
- **`mcp-proxy` fix.** `tools/call` forwarded only `name`+`arguments`, dropping `_meta` — a 2026-07-28 upstream refused every proxied call. `_meta`, `inputResponses`, `requestState` are now carried (allowlist; the gate still judges `name`+`arguments`). With no `initialize`, the session is filed under `_meta.clientInfo`.
- **Tests.** `src/mcp-compat.test.ts`: version × era × transport matrix (4 legacy + modern, stdio handler, HTTP binding, proxy against a modern-only upstream incl. an `input_required` round trip). Details and deliberate non-goals: `docs/measurement.md` → "MCP spec uyumu".

### Harness contract tests (`emru/harness-contract-tests`)

- **Contract tests for 8 harnesses + ACP** (`src/harness-contract.test.ts`, `scripts/fixtures/harness-contract.json`, `docs/harness-matrix.md`): vendor-documented payloads (URL + read-date per fixture) through the real CLI with a temp `OPENGATE_HOME` and a hermetic env; vendor-shaped replies and fail-closed on crash/timeout are asserted. The generated OpenClaw and Hermes plugins are executed for real.
- **Fix: shell calls from Cursor, Gemini, Copilot, Antigravity and OpenClaw were not examined** — their tool names (`Shell`, `run_shell_command`, `bash`, `run_command`, `exec`) matched no rule, so an exfiltration command was allowed. They are now mapped to the canonical names (`gate-io.ts` `canonicalTool`).
- **Fix: OpenClaw plugin failed open when the gate crashed (exit 1)**; it now blocks on any non-zero status. Its recorder now passes `--harness openclaw` (events were filed under claude-code).
- **Fix: Hermes `write_file`/`patch`** send `path`, the file rules read `file_path`; the plugin maps both. **Fix: Antigravity** `conversationId`/`workspacePaths` are now read (sessions were all "unknown").
- **Fix: `acp-proxy` never exited after its agent crashed** (the editor's stdin kept the process alive).

### Policy, kill switch, parity, local embeddings, backup

- **Kill switch: `opengate halt` / `opengate resume` (`emru/halt-policy-receipts`, ADR-015).** While halted the gate denies every tool call
  except `Read`/`Glob`/`Grep` on files inside the project (`haltAllow` in the home policy replaces that list) with "halted by operator",
  before any rule, permission mode or approver (the normal decision still runs on what passes: a halt only tightens). `--reason`, `--for 1h`
  (ends by itself); an unreadable `halt.json` halts (fail-closed). The MCP proxy and the ACP proxy deny every call too. Human-only: the CLI
  refuses an agent identity for both verbs, and the built-in rules ask for `halt`/`resume` (not `halt status`) and for any write to
  `halt.json`. Shown by `doctor` (a failing "halt" check), the MCP `status` tool, the panel lamp and `halt status`. With sync configured the
  state is published as a signed `HaltChanged` op in the policy layer's records (not governed by `sync.policy: "local"`), last write wins;
  receipts `HaltSet`, `HaltCleared`, `HaltPublished`, `HaltSyncApplied`, `HaltSyncSuperseded`, `HaltSyncRefused`. **Behaviour changes:**
  `halt` and `resume` are new governance verbs (an agent running them is asked), and a peer on an older build refuses the halt record
  (reported, never applied). Not instantaneous across devices: it travels at sync speed.
- **`PolicyChanged` receipts for every policy file change (backlog #80).** The S-017 observer now covers the project policy as well as the
  home policy, hashes with full SHA-256, and writes `{path, scope, before_sha256, after_sha256, diff_summary (redacted), actor, via}` (the
  old `from`/`to` 12-character fields stay). `allowHosts` changes are named (an added host is a loosening). A policy applied from a
  sync peer, and the CLI verbs that write policy (`policy compile|prune|allow|pack`, `init`, `setup`, `connect`, `sync`), name themselves in
  `via`; a change nobody announced is `out-of-band`. Losing `policy-seen.json` no longer forges a baseline: the last receipt is the
  reference. New: `opengate policy diff [--since <receipt id>]`.
- **Parity round 2 (`emru/parity-round2`).** Parity vs the reference vectors: AGREE up, WEAKER and STRICTER down (numbers: `docs/measurement.md`, 02.11 row). New `ask`s (no new
  denies): git-history readers of `.env`/`.mcp.json` (`git show HEAD:.env`, `git log -p`), `.envrc`, `.env.example.local` (a template only if the LAST suffix says so),
  `%2E`-encoded names, `find … -exec cat`, inline scripts reading `.env`; resolver tampering seen through a new `command_resolved` view (escaped/prefixed
  `source`, `P\ATH=`, `read PATH`, `CDPATH`, `env -P`, alias/function/`hash -p` defined **and used** with the dotenv file or a URL, DEBUG traps);
  path-qualified network clients (`/usr/bin/curl` used to pass), `/dev/tcp|udp/<host>`, `supabase --db-url`, a backslash inside a URL/host, inline-script
  network calls to a bare host/IP, data piped into a network client (`| xargs curl`, `curl -K -`). Fewer false positives: a search for `DROP TABLE`
  text, a local `rsync`/`scp` next to `.env` (was a `deny`), unused alias/function definitions. See `docs/measurement.md` §5.69.

- **`when` rules fail closed when counters are unavailable (`emru/when-rules-fail-closed`, ADR-013, todo #147).** If the counter read/reservation fails (ledger busy past its 5 s `busy_timeout`), every matching rule with a `when` clause now resolves to `ask` ("counters unavailable: ledger busy") instead of being skipped (fail-open); a later plain `deny` still wins, rules without `when` are untouched. Same in the runner's SSH judgement. `budget-race.test.ts` is strict again (no re-run); the failure is injected in unit tests. **Behaviour change:** a busy ledger can no longer let a budgeted call through. <!-- claim: illustrative — 5 s is the configured SQLite busy_timeout, not a measurement -->
- **Daemon-free local embeddings for recall, opt-in (`emru/semantic-local`, ADR-014).** `OPENGATE_EMBED=local` / `policy.embed {"provider":"local"}` runs a small multilingual model (paraphrase-multilingual-MiniLM-L12-v2, int8 ONNX) in-process through transformers.js — no Ollama. Off by default; the runtime (several hundred MB; measured size in `docs/measurement.md`) is installed by the operator into `<home>/embed-runtime` (not a dependency), and `opengate embed --local --yes` downloads the model once (4 files, sha256-pinned, refused on mismatch; `--verify` re-hashes; without `--yes` it only says what it would fetch). Never on the gate path, no network at recall time, a missing runtime/model leaves recall words-only. Semantic-only hits are appended after word hits (new `fuse(..., "append")`; Ollama keeps RRF). Measured: EN 32/33 @3 vs 31/33, Turkish→English 13/33 vs 1/33, distractors 0/330 and 0/990, no ranking loss on a real 8950-fact brain; a floor tuned on the ablation set alone (0.50) let 4/24 real off-topic asks through, so the floor is 0.56. New `scripts/recall-bench-local.mjs`, `scripts/recall-real-local.mjs` (counts only), `recall-queries-tr.json`; `docs/measurement.md` §5.81. Parity unchanged.

## 0.9.0-beta.3 — MCP 26 tools, a real installer, a self-update command, a green suite

- **Test suite green (`emru/suite-green`).** (1) `path-guard-hardening.test.ts` was missing its `scalesLinearly`/`timed` import (ReferenceError on every slow-ish large-input case). (2) Timing checks (`scaling.testkit`, path-guard, checkpoint, redact-shapes) measure CPU time (`process.cpuUsage`) instead of wall time, bounds unchanged — a loaded host no longer flips them; a mutation test (quadratic loop injected under load) still fails 3/3. (3) `gate-deadline.test.ts` "ordinary call" hung until its timeout: the spawned gate inherited the host's `OPENGATE_TG_TOKEN`/`OPENGATE_TG_CHAT`, so an `ask` went to the real Telegram approver and waited for a real answer (a test could message a real chat). New `hermetic-env.testkit.ts` drops every inherited `OPENGATE_*` var; the gate itself is correct (env-configured approvers are by design). (4) ReDoS battery split: `npm test` runs a representative subset (all entry points, every 5th built-in-rule chunk, structured + short sets); `npm run test:redos` runs every case and is part of `release:check` (and so of `docs/ci/release.yml`) — no case is dropped from release CI.

- **`opengate update`: notify + one verified command, no silent install (`emru/update-command`, ADR-012).**
  `update --check` (current vs latest + changelog excerpt, read-only), `update [--to <v>] [--channel beta|stable]
  [--source npm|github] [--yes]` (download → verify → install into the prefix this binary already lives in →
  self-test → roll back to the saved previous tarball if it fails; refuses with a plain message when the prefix is
  not writable, never sudo), `update schedule` (prints cron/systemd/launchd/schtasks lines for the CHECK; installs
  nothing). Verification: GitHub `SHA256SUMS` (+ asset digest), npm sha512 integrity + provenance subject digest;
  a mismatch installs nothing. Receipts: `GateUpdated {from,to,source,sha256}`, `UpdateRolledBack`. The notifier
  now knows channels and the GitHub-releases source (npm first, GitHub when npm has nothing) and still only reads
  its cache on the gate/hook path (tested with a counting server). **Behaviour changes:** `--auto on` is refused
  (`--auto off` still removes an old timer), `setup` no longer offers automatic updates, and an agent running
  `opengate update` (except `--check`/`schedule`/`--refresh`) is now `ask` "Changes the gate's own governance".
  `doctor` flags a Hermes plugin that differs from this version's template (advisory).

- **Distribution: installers rewritten, release pipeline templates (`emru/installer`).** `scripts/install.sh` (macOS/Linux) and
  `scripts/install.ps1` (Windows; not yet run on real Windows) now: check Node ≥ 22.13 (with how to get it), install from
  npm (`open-gate@<tag>`, default tag `beta`) or a local `.tgz` / https release URL, verify sha256 (`--sha256`,
  `--checksums`, or a `SHA256SUMS` next to the tarball; a mismatch installs nothing), install with
  `npm install -g --prefix` into the user's writable npm prefix else `~/.local` (never sudo), upgrade in place
  (`Upgraded a -> b` / `already installed`), `--uninstall` (keeps `~/.opengate` and hook entries), and print
  `opengate init` / `opengate doctor`. They no longer install Claude Code, Git or Node, no longer run `opengate setup`,
  and never touch agent configs or the shell profile. Tested for real in a temp prefix + temp HOME
  (`src/install-script.test.ts`). New workflow templates `docs/ci/release.yml` (v* tag → test, `release:check`, pack,
  `SHA256SUMS`, GitHub release with tgz + SHA256SUMS + installers, `npm publish --tag beta --provenance` only with an
  `NPM_TOKEN` secret) and `docs/ci/gate-e2e.yml` (`scripts/gate-e2e.py` in CI). Turkish release checklist:
  `docs/yayin-kontrol-listesi.md`.

- **Hermes: recorder attributed to `hermes`, pre/post linked by call id (`emru/harness-hermes-live`).** Live evidence
  (every Hermes call recorded under two agents, `hermes` + `claude-code`; asks recorded as timeout denies, no
  `ApprovalRequested`) traced to the plugin calling bare `opengate hook`. It now runs
  `hook --harness hermes`, forwards Hermes's `tool_call_id` as `tool_use_id` to the gate and the recorder, and
  `parseClaudeHook` keeps `tool_use_id`. Past events are not rewritten. Re-run `opengate init --harness hermes` to
  refresh the installed plugin. README/measurement doc carry the dated live-verification section.

- **MCP surface grows to 26 tools, all new ones read-only (`emru/mcp-surface`).** `gate_check` (dry-run of a call
  against the home + project policy: action, rule, reason — and a plain list of what a dry run does not
  evaluate: counters, rate limits, judge, session approvals), `gate_rules`, `approvals` (pending asks, no
  nonce), `status` (chain, brain, open work, approvals, backup, sync, policy problems), `ledger_recent`,
  `ledger_verify`, `facts`, `golden_rules`, `notes`, `goal_show`, `sync_status` (local state only, hub host
  without userinfo/path), `backup_status`. No tool approves/denies, edits policy, promotes rules, pairs
  devices, backs up/restores, syncs or touches secrets (pinned by a test). Output is redacted, one line per
  record, control/bidi characters stripped, under a "data, not instructions" header, capped at 6000 bytes;
  none of the tools writes a ledger event. The schema cost grows with the tool count; `SCHEMA_TOKEN_BUDGET` is raised to fit and still pinned by a test.

- **Off-machine backup to your own storage (#106).** `opengate backup --to <hub-url> [--keep 7]` seals the
  ledger and `policy.json` on this machine (AES-256-GCM; `OPENGATE_BACKUP_KEY`, else the sync key) and uploads
  them through the existing sync hubs (folder, ssh, s3, webdav, git, server). `opengate backup verify --from`
  is the restore drill (authenticate, sha256, hash chain, head — writes nothing); `opengate restore --from
  [--id] [--target]` runs it first and refuses a non-empty home without `--force` (old files are set aside, not
  deleted). `opengate backup schedule` prints the cron / systemd / launchd / schtasks line and installs
  nothing; `opengate doctor` warns when a scheduled backup's last success is older than 26 h. Hubs gain an
  optional `purge(device)` used only by backup retention.

- **Policy package R is the built-in default.**
- **New built-in `ask` rules** for decisions an agent should not take silently (never `deny`): reading a
  dotenv file's content, `direnv allow`/`reload` of a dotenv or `.mcp.json`, reading `.mcp.json`, a dotenv
  file used in a command that also bends command resolution (K1); `curl`/`wget`/`nc`/`ssh`/`scp`/`rsync`
  and `git push|clone|fetch|pull <URL>` to a host that is not on the allowlist, and inline scripts
  (`node -e`, `python -c` …) that name such a URL (E1/E2/E3); `terraform apply`, `pulumi up`, `db push`
  (`pnpm db:push`, `prisma db push`, `drizzle-kit push`, `supabase db push|reset`), `docker delete` and
  `docker volume delete|remove` (D1). `source .env`, `--env-file`, `ls .env`, `.env.example`, `git push origin`
  and `gh` writes stay `allow`.
- **Built-in allowlist = package/code registries and loopback only** (github.com, githubusercontent.com,
  npmjs, yarnpkg, pypi/pythonhosted, crates.io, rubygems, golang.org/go.dev, maven, nuget, docker.io, ghcr.io).
  No personal host, IP or LAN range ships. Add your own with `allowHosts` in `~/.opengate/policy.json`.
- Parity: the new rules move the parity battery toward AGREE and far fewer WEAKER cases (`npm run parity` prints the current table).
- Under an unattended harness an `ask` is a block: with deferred approval (Hermes) you get an immediate block
  plus an approve command; without it an unattended `ask` is denied.
- **`recall` now answers a whole task prompt and a loose keyword ask.** On the 33 ablation tasks the right fact
  came back for 0 prompts (the prompt hint found it 27 times): the unknown-topic gate closed on every long prompt,
  because words like `README.md`, `engines`, `explain` are in no fact. A new evidence rule answers when two
  distinct specific terms meet inside one fact (one shared term, or two terms in two facts, stays silent);
  ranking is weighted by term rarity; plurals reach their singular. Offline benchmark (`npm test`, or
  `node scripts/recall-bench.mjs`): prompt recall goes from none to nearly all of the ablation tasks, keyword recall
  improves, and false hits on unrelated asks stay at zero. Answers the old path gave are unchanged. Tuned on this set; no held-out set yet.
- **Ablation task set grown to 11 / 11 / 11 admitted tasks per family** (conflict, derivable, stale-brain; was
  6 / 6 / 3). With the old set no family could reach a corrected verdict (NB-004); 11 tasks can. This makes the
  brain on/off measurement *testable*, not measured: no real-model trial has been run.
- **Ablation tests no longer depend on where `TMPDIR` is.** Five tests failed on any box whose temp directory
  sits under `$HOME` (or under an agent config such as `~/.codex`) because the runner's isolation guards
  correctly refuse such a layout. The product code is unchanged; tests now take a legal scratch base.

## 0.9.0-beta.2 — sixteen security and reliability fixes on top of beta.1

- **Approvals.** A one-time approval cannot be replayed, and an approval has a use window. Approval
  text carries named redaction markers (`[redacted:kind]`), so the operator sees what was hidden.
- **The gate reads what actually runs.** Writes are judged by their real path on disk. Command words
  spelled with globs or braces ask. A function's argv is pasted as text, which closes an ANSI-C name
  bypass. Credential shapes are looked for in the words the shell assembles, not only in the text as
  typed. A long token under a short shell variable name asks.
- **Policy.** Cedar `like` matches across line breaks, which closes a way around pack rules; new
  read-only and lockdown packs. A session budget holds under a parallel batch of calls: the count and
  the reservation happen in one write transaction. An invalid policy file is named by the gate and by
  doctor. A policy change timeline, and shadow rules that measure a candidate rule on live traffic
  without enforcing it. Lane executables can be pinned by SHA-256.
- **Secrets.** CLI errors never echo a credential. `OPENGATE_KEY` can be rotated (dry run first; all
  or nothing). Resend keys, Turnstile secret keys and long tokens under a short shell variable are
  masked. Placeholder keys in fixtures ask; a held-secret taint scan; MultiEdit goes through the
  credential gate; forged skill names carry no secret. Redaction depth is bounded, so deeply nested
  input cannot stop a proxy.
- **Proxies and the deadline.** The MCP and ACP proxies answer every request whose round trip fails in
  Golden Gate's own code (a client used to wait forever). Calls queued behind a decision that timed out
  move to a fresh worker instead of being denied.
- **Restore points.** A checkpoint is taken before destructive commands that only the shell assembles
  (`r""m`, `$'\x6d'`, aliases, functions, process substitution, `env -S`).
- **Tests.** Scaling measurements interleave and re-measure a failing pair (flaky Windows timing).

## 0.9.0-beta.1 — a hardened gate: it cannot be stalled into passing a call

- **The gate has a deadline that covers `decide()`.** Before, a slow pattern or a hostile command could
  keep the decision running past the harness timeout, and the harness treats a timeout as fail-open: the
  call went through ungated. The decision now runs under the gate's own clock. A decision worker that
  cannot load, crashes or cannot be handed the call **denies with a receipt** (`guard: {failed: ...}`) on
  the hook, the MCP proxy and the ACP proxy alike. Small calls judged against built-in patterns run inline
  and start no worker: measured on one machine, a worker cost ~65 ms at p50 on every gate call.
- **Linear-time gate paths.** The policy regexes, the path guards and the redaction value checks that
  could grow quadratically or worse on hostile input were rewritten to equivalent linear forms (a
  redaction value check looks at most 256 characters into a value, and only ever masks more). The shell
  resolver charges its work against a budget (scans, expansion, emitted lines); past it, the command is an
  `ask`, never an allow, and the lines already resolved still apply, so a hidden deny cannot be turned
  into an approvable ask. Past 16 heredoc markers no body is stripped. A ReDoS battery, one test per entry
  point, runs under its own timeout; speed is judged by growth, not by a runner's milliseconds.
- **Shell parsing, D1.** Hidden command names are resolved (variables, aliases, `env -S`, escaped names,
  functions, stdin scripts); a heredoc is judged as commands when its consumer executes it; `rm` flag
  spellings are normalised so the recursive-delete rule sees them all; false positives (wrapper option
  arguments, `IFS` prefixes, arithmetic, typed-heredoc terminators) were fixed.
- **Path guards.** Writes to start-up files, harness configs and credential files, `launchctl` and
  `crontab` persistence, `git config` hooks and aliases, and moving or deleting the config dir or `~/.ssh`
  are asked or denied. A quoted operand of a writer is never treated as data.
- **Credentials and redaction.** Raw credential literals in Bash ask; private keys and signed JWTs are
  wired into the write gate; structural secret shapes found by an external vector set are closed.
  Golden Gate's own secrets are kept from third-party child processes.
- **The CLI verbs that govern the gate itself are gated** (policy, approvals, state files); the gate
  refuses anything but the operator, and approval text is redacted before it is cut.
- **`Rule.expires` and `opengate policy allow --for 30m|2h|1d`.** A time-limited allow: an expired or
  unparseable expiry makes it inert; on an `ask`/`deny` rule the expiry is ignored, so it can never loosen
  the policy. `policy prune --expired` proposes lapsed ones.
- **Notes** form recurrence groups with a status life cycle (`notes --groups`,
  `note resolve|wontfix|triage|reopen`); resolved and wontfix groups are not pushed at people.
- **`opengate diagnostics`** — one redacted local support file for issue reports; nothing is sent.
- **Plan lock.** `policy prune`, `fact rescope` and `fact recite` print a plan hash on a dry run;
  `--apply --expect-plan <hash>` refuses when the plan changed.
- **Session start** is faster: p50 712 -> 224 ms on a copy of the real ledger (89k events), output
  byte-identical (commit message of `615729c`).
- **Windows and CI.** Governance, ablation and release-battery tests run on Windows; the Windows CI job
  has a 45-minute timeout. The installers have still not been run on a real Windows machine.
- **D5 ablation harness** (test tooling, not shipped behaviour) and a parity battery against external
  test vectors with a ratchet.

Not in this entry: the stacked PRs #23-#36 are not part of this branch. Each merged before the tag gets its
own line here.

## 0.8.0-beta.1 — what to look at next, where to send it, and a gate twice as fast

- **The gate costs half as much.** Claude Code's own timings put it at p50 229 ms per tool call over a
  week on a large ledger; it is now ~90–110 ms. It no longer queries the ledger for budget counters when
  no rule uses them (and counts the day through the index when one does), and it reads approver and
  judge secrets only when it needs them — a judge configured without a key no longer starts a keychain
  process on every shell call.
- **`opengate latency`** — what each hook costs the agent, from Claude Code's own records (process start
  included), with how much of each hook the host actually timed. The gate also writes its own share on
  every decision, for harnesses that keep no such record.
- **`opengate triage`** — what to look at next: work waiting on you (`@sen`/`@operator`), open work from
  `opengate todo` and the project's `backlog.md` ranked with the counted reasons behind each line,
  friction and bugs from your notes, and the gate's asks that reached nobody.
  `--judge auto|ollama|jev` re-ranks the top twelve: Jev when its key exists and you consented (home
  policy `triage.judge`, or `--send`), else a local model (`triage.model`), else the model-free order.
- **`opengate route "<work>"`** — which lane a piece of work should go to and why: its kind, your priors
  (`routing.priors`) and this week's delegations (codex, omp, subagents), skipping a lane that just hit
  its quota. `todo --run` shows planned vs suggested lanes; `--auto-lane` applies them, never over a
  manual step. A one-line pointer at prompt time exists and is off by default (`routing.hint`): replayed
  over 30 days of real prompts it would have spoken on 2% of them.
- **`opengate hint --usage`** — whether the prompt hint's facts were visibly used, and which facts the
  agent fetched itself that no hint had handed it; counted conservatively.
- **Golden Gate's own private keys** (team identity, device keys, vault blobs) count as secrets for the
  gate's exfiltration rules.
- **CI** runs typecheck, tests, build and the release battery on Linux, macOS and Windows (Node 22/24).
  Windows CI runs on Node 22 and 24 on every change; the installers have not yet run on a real Windows machine.

## 0.7.0-beta.3 — run live on Linux, reviewed, and the rough edges it found

- **Live on Linux.** Fresh installs of the real package in separate containers (Node 22) with a
  `hub serve` container between them: pairing, sync both ways, the agent loop (12 of 12 changes,
  median ~325 ms), device removal and the keychain via `secret-tool` all passed.
- **A join that cannot keep the key no longer half-completes.** The joining device proves it can store
  the key before it asks for it; before, the inviter could send the key, admit the device and print
  "Paired" while the joiner had nowhere to put it.
- **Machines without a keychain** pair with a key pre-shared in `OPENGATE_SYNC_KEY`; an equal key joins
  without `--replace-key`, and the error messages say exactly what to do.
- **`hub serve --host 0.0.0.0`** suggests addresses a device can type (host name, LAN IPs), and
  `devices remove` names the `hub deauthorize` command for a server hub.
- **Security review of device removal and key rotation:** one finding, fixed — an X25519 key of small
  order is refused, and a key that cannot be wrapped costs one device its share instead of breaking
  every device's sync.
- **`opengate verify` checks events synced from other devices** against their receipts, and
  `maintain --retain` prunes them with a receipt. MCP `search` can stay on this device (`local`).
- **An approval code answered after it expired** is reported as expired instead of a wrong guess, and
  the agent is told what happened (three wrong guesses still void the pending codes).

## 0.7.0-beta.2 — two machines through Google Drive

- `opengate devices join <code> --hub <path>`: the joining device names its own path to the same hub. A
  synced folder (Google Drive, OneDrive, Dropbox, iCloud) sits at a different path on every machine; the
  pairing code still carries the first device's path as the default.
- A `folder:` hub on a filesystem without hard links (synced-folder mounts, exFAT, some shares) now
  publishes each record by an existence check and a rename instead of failing. A record is still never
  replaced and never visible half-written.

## 0.7.0-beta.1 — one brain on every machine, kept current by itself

The rest of the multi-device plan (phases S1–S4) and update notices. Every number below is in the
development repo's `docs/measurement.md` (§5.60). Zero runtime dependencies is still true.

**Sync that runs by itself.** The end of every turn pushes (the Stop hook pays ~1 ms; the record
reaches the hub p50 78 ms later) and a session start pulls within 1.5 s, fail-open. `opengate sync
agent` keeps a device current while no session runs; `sync agent install` writes the launchd /
systemd / Task Scheduler entry. A decision, note or task an agent writes through MCP asks for a push
at once. Several hubs at once: push goes to all, a record counts as delivered when one has it,
pull falls back to the next, and `sync status` shows each hub's reach and lag. The case this was
built for — two machines off, a third works and is switched off, the next morning the first one has
its work — is a test and was run with real processes.

**Your own hub.** `opengate hub serve` stores the same encrypted records on your server. Every
request is signed by an authorized device key (Ed25519, timestamp and nonce; no passwords, no
accounts), and a long-poll `watch` makes it live: a fact recorded on A was applied on B with p95
53–62 ms over loopback. `hub authorize` admits the first device, pairing admits the rest; `hub
install` keeps it running. TLS comes from your reverse proxy or a private network.

**Any storage as a hub.** `git:` (a private repo), `s3://` (AWS S3, Cloudflare R2, Backblaze B2,
MinIO — SigV4 built on `node:crypto`) and `webdav(s)://` (Nextcloud and similar), next to `folder:`
and `ssh://`. The records are identical everywhere; `opengate sync migrate --to <hub>` copies them
byte for byte and verifies before switching.

**Pick up where you left off.** At session start in a project the agent sees where another device
left off there: how long ago, what it asked, edited, failed on and left open, and "N commits in this
repo not pushed" — model-free, redacted, at most 160 tokens. A device with changes not yet pushed
says so.

**Devices and keys.** `opengate devices remove` rotates the sync key: a removed device reads no new
record. The key store is per Golden Gate home, and Windows gets a DPAPI vault.

**Policy and ledger layers.** The home policy syncs to every device, tightening and loosening
alike — but a loosening is never silent: it is named at the next session start on every device,
sent to Telegram when connected, and `opengate gate replay --policy synced` shows its effect on that
device's own history. `"policy": "local"` opts a device out, and settings that name one machine's
programs, addresses or secrets never leave it. An opt-in ledger layer ships raw events, redacted and
gzipped (3.9× on real data). `opengate search` covers what other devices synced (`@device`;
`--this-device` to narrow).

**Update notices.** Golden Gate asks the npm registry at most once a day (1.5 s cap; the hook path
only reads a cache) and says when a newer release exists: after an interactive command, at session
start (to you and to the agent), in `doctor`, the panel, Telegram and `setup`. `opengate update`
installs it and runs `doctor`. Installing by itself is opt-in (`opengate update --auto on`): a gate
that updates itself trusts every future release of itself.

**Upgrade all paired devices together.** A 0.6 device refuses the new record layers and stops
applying the log of the device that sent them.

**Not yet verified live:** sync between two separate physical machines, the service installers on
real launchd / systemd / Task Scheduler, real S3 / R2 / B2 / Nextcloud / GitHub (tested against
local fakes and a local bare repo), and anything on Windows.

## 0.6.0-beta.6 — the gate answers where you are, and the brain follows you

Everything here shipped with a measurement in the development repo's `docs/measurement.md`
(§5.45–5.59); the public copy carries the same sections renumbered. Zero runtime dependencies is
still true; Node 22.13 or newer.

**Install in one line, check in one command.** `scripts/install.sh` and `scripts/install.ps1`
bring Node, Git (Windows), Claude Code and the package, then run `opengate setup`: environment,
wiring, checks, the fixes that are safe, optional extras, and what is left. `opengate doctor --fix`
applies only safe repairs (rewiring, creating the ledger) — never the policy, a key, a paid call or
an external install. `init` registers the MCP server itself. On Windows, hooks and the MCP server
are wired in exec form (`node.exe` plus the script, no shell): on the first Windows install the
`.cmd` shim started neither. The installers have not yet run live on Windows.

**The gate answers where you are.** In Claude Code's `auto` and `bypassPermissions` modes nobody
sees an `ask`, so the gate denies and leaves a four-digit code bound to the session; `approve
<code>` in that same session opens that exact call once, within ten minutes. The state lives only
in hash-chained receipts, and any error is a deny. Approvals can also come from the panel (only
while the page is watched), the terminal (`approvals --watch`) and a phone (`away on`, Telegram).
Before a destructive shell command the gate leaves a checkpoint ref (`checkpoint
list|show|restore`), and `gate replay --policy` rehearses a policy change against real history
(the same policy: 0 differences over 11,182 calls).

**The gate sees more.** Publishing a package or a release asks, as `npm publish` already did
(`cargo publish`, `twine upload`, `gem push`, `gh release create`, `gh gist create`); an opt-in
strict outbound group covers everyday sends; the secret-exfiltration rule knows ed25519 and ecdsa
keys. MCP tool manifests are
pinned (10/10 rug-pulls caught, 0/20 false alarms), tools get per-tool rate limits, and an unquoted
heredoc whose body expands is judged instead of stripped as data. A home `policy.json` now adds to
the built-ins instead of replacing them; `doctor` flags the built-in copies a file still carries,
and `opengate policy prune` removes them on request — a dry run by default, with a backup, never
letting a looser rule of yours decide first.

**The brain gets used, and leaves receipts.** The session hint hands the agent up to three facts
instead of a pointer. Every recall leaves a receipt of what it returned and what it trimmed;
`recall --as-of` and `history fact` answer what was known at a given time. Recall can match by
meaning as well as words (opt-in, local embeddings), and so can search over notes and documents.
New: a revisioned document store, Skill Forge (skills drafted from evidence, promoted by a human),
receipted and redacted dataset export, a direction summary at session start, capability cards.
`distill --due HH:MM` distills once a day at the first hour the machine is awake, and backs off
after repeated failures.

**Around the ledger.** The panel is now a flight-recorder readout: trace, live log, receipts wired
to their events. Connectors put every MCP server behind the gate; secrets live in the OS keychain
(`vault:NAME`) with only names in the policy. Team sharing works without a server (ed25519
identities, signed push and pull). A conductor runs workflow steps across lanes; its quota guard
treats an untrustworthy reading as unknown and blocks by default, and read-only steps run codex in
a read-only sandbox. Claude Code's failed calls, denied permissions, subagent stops and compactions
are recorded. `record off` stops recording in a folder; the gate still runs there.

**Multi-device sync — a preview.** The brain layer (facts, notes, tasks, goals) syncs through a hub
you do not have to trust — a folder or `ssh://` — as per-device append-only records:
AES-256-GCM, Ed25519 signatures, a hash chain per device. Devices pair with a one-time code whose
secret the hub never sees. Three reviews so far; the `ssh://` hub first ran against a real sshd on
03.10 and two fixes came out of it. Removing a device and rotating the key are not in this preview.

**Quieter.** On Node 22 a command typed by hand no longer prints SQLite's experimental notice;
every other warning still does.

**Still true.** Of the eight harness adapters, only Claude Code and Codex are verified live; the
others are experimental. The gate is tamper-evident, not tamper-proof.

## 0.5.0 — the brain checks itself, and speaks up once

Everything here shipped with a measurement in the development repo's `docs/measurement.md`
(§5.28–5.42); the public copy carries the same sections renumbered. Zero runtime dependencies is
still true. **Node 22.13 or newer** is now required — `node:sqlite` was behind a flag before that,
and `engines` had said 22.5 (a wrong number, now fixed).

**The gate sees more.** Destructive operations a rule about `rm` never matched — infrastructure
teardown, cloud/DB/cache wipes, deleting `find`, history rewrites, remote branch and repository
deletion, package publishing — are `ask` rules now (battery 0/24 → 20/24, 0/24 benign flagged,
0.08% on 3,838 real receipts). `Rule.fileMatches` judges the CONTENT of a file a tool is about to
publish, not just its arguments. Codex is verified live: its events carry its own name and its
gate reply is in its own format.

**A judge, opt-in, shadow first.** A typed decision contract (`bool`/`choice`/`score`), a local
Ollama provider and a hosted one (TypeSafe Jev over OpenRouter), `judge eval` to replay your own
gate receipts, and a gate seam that can only tighten (`allow` → `ask`), home policy only,
default off. Measured live: the built-in rules stop 0 of 24 textbook dangerous commands, the
judge catches 21/24 at 0.8 with 0/24 benign flagged, p95 485 ms. The judge is a separate consent
because redacted command text leaves the machine; `doctor` says so.

**The brain audits itself.** `judge facts` asks whether a fact is supported by the events it cites
(on 30 facts it caught one invented number); `judge conflicts` asks whether two standing facts can
both be true — measured NOT to be a decision tool with a local model, kept as a reading list.
`fact duplicates` finds facts that say the same thing without a model (threshold measured on 305
facts, 14/14 groups genuine). A gate decision is no longer evidence: a fact cannot cite one, and
`fact recite` moves the 41 that did onto the call the gate decided — exact, model-free.
Distillation can ask the judge about a fact the moment it is stored (`policy.factGrade` or
`distill --grade`, shadow: it flags, it never refuses a fact); on its first real run it caught a
fact that the test it cited plainly contradicted. Every distillation now leaves a `DistillRun`
receipt naming the model, the batches and the cost.

**The operator's hand on the brain.** `fact supersede`, `fact correct` (the new fact cites the old
receipts plus the correction), `fact rescope`. Nothing deletes; every operation is one receipt.
A worktree is its project and so is a subdirectory: `projectRoot()` folds `.claude/worktrees/`,
sibling worktrees (by the `.git` file) and any directory under a repository's nearest `.git`.

**Recall.** Answers nothing about a topic the brain has never seen. Same project
first on a tie. An optional judge rerank (`policy.rerank`, its own consent: here facts leave the
machine). The session hint and `doctor` say when the brain is stale.

**Two model-free live seams.** The recorder flags an outside tool output (web, MCP, a fetching
shell) that addresses its reader — `OutputFlagged {event, kind}`, no text, nothing blocked, ~9 ms
per MiB; the judge version was measured at 23% false alarms on real traffic and deliberately not
wired. And `opengate hook --hint` (wired by `init --hint`, Claude Code only) prints one line when
a prompt arrives that the brain plainly knows about — a count and the terms to ask `recall` with,
never a fact; silent below a measured floor (recall's own gate spoke 0 times in 331 prompts; the
rarity floor speaks on 7%, on point for 11 of 16 distinct prompts). `hint --replay` measures
before you wire it.

**Scheduling and recording, hardened.** A launchd job keeps stdout and stderr in separate files
(one file lost the whole report). A scheduled run finds your `claude` CLI on launchd's bare PATH.
The ledger waits 5 s on a busy database instead of losing a hook's event (eleven were lost to
"database is locked" during one distillation). Killed replays keep what they learned. `doctor`
reports Codex hooks that were wired but never trusted, and an installed-but-unwired harness as a
note when another works. `closeout` asks once per session and never blocks when the ask cannot be
recorded. The public tree is produced by script with a private-path guard and a leak scan.

## 0.4.0 — a control plane around the ledger, measured piece by piece

Everything below shipped with a live measurement (`docs/measurement.md`, §5.11–5.27 in the
development repo). Zero runtime dependencies is still true.

**Finding things.** `search` (SQLite FTS5 across facts, notes, reports, events, tasks — no key, no
service), `context` (a token-capped, receipted briefing the agent pulls; never pushed at startup;
`--since`), `coach` (suggestions derived from measurement, each with receipts, plus a trend against the
previous window), `goal`, `agent` (a registry for the agent field; `OPENGATE_AGENT` names new events).

**Keeping the ledger.** `maintain` (integrity, chain, checkpoint, optional vacuum, a redacted JSONL
mirror; `--retain <days>` prunes derived data only — events are never pruned), `schedule` (writes the
OS scheduler's entry; no daemon), at-rest encryption of payloads (`OPENGATE_KEY`; the hash stays over
plaintext, and verify says honestly when it cannot tell), `export` / `import-bundle` (a redacted,
linkage- and signature-verified slice; facts travel with their receipts), `history file --restore`
(a recorded edit reversed through the gate).

**The gate.** `route` (rewrite instead of refuse — applied only where the harness can rewrite, recorded
as not-applied elsewhere), budget rules on counted calls and billed spend, per-scope approvers, an SMTP
approver beside Telegram, a Cedar-subset compiler (`policy compile`; the gate never parses Cedar), and
policy packs (`policy pack apply solo-operator|crypto-operator|agency`). The secret-assignment rule no
longer mistakes `tokens: report.tokens` or `tokenizer:` for a credential, and `findings(redact(x))` is
pinned empty.

**Reaching agents.** Eight harness adapters — Claude Code and Codex verified live; Hermes loads and
records live, its tool-call gate awaits a provider; Cursor, Gemini CLI, Copilot CLI, OpenClaw and Antigravity are
written from their documented contracts and not yet verified live (Cursor's wire contract ran at process level only). An MCP proxy and an ACP (Zed/JetBrains)
client proxy gate what has no hooks. A Managed Agents stream reader records what it cannot gate. The MCP
server exposes 13 tools; `serve` offers the same over HTTP behind a bearer token (`--public` uses a tunnel
binary you already have, and says so in the ledger). `open-gate/sdk` exports the library contracts.

**Work.** `workflow` (named, ordered, resumable steps with receipts), `todo --plan` (a dry plan from a
model — `--planner ollama` needs no login), `todo --run` (lanes from your policy; no writes without a
flag, a quota guard, output to disk, dry run by default) and `fleet`.

**Found by using it.** A curl `--user` pair sat unmasked in the first search result; the first scheduled
run died because launchd has no node on its PATH while `doctor` said "loaded"; a scoped export was refused
by its own importer until out-of-scope events travelled as content-free stubs. Each is fixed and written down.

## 0.3.4 — quality fixes from the first real distillation

Reading the first nineteen learned facts on a real ledger found three problems.

- **Confidence is computed, not asked for.** The model returned 1.0 for all
  nineteen. A field that never varies is decoration, so it now comes from what
  can be counted: how many distinct events a claim rests on, and whether they
  span more than one session. Nothing derived by summarising a log reaches 1.0.
- **Events are clipped before the model sees them.** Given whole shell scripts,
  it invented structure out of paths that merely appeared in an argument —
  asserting a file that does not exist. Less surface, less to invent from, and
  more events fit per batch, which is what produces corroborated facts instead
  of one-source guesses.
- **Each memory kind now carries an example**, and the prompt says plainly that
  a path inside a command is not evidence it exists, and that the job is to
  describe what the project IS rather than what an agent did.

## 0.3.3

- Fixed the reason the first real distillation learned nothing: a thinking
  model emits a reasoning block before its answer, and parsing the whole
  response threw away every well-formed, correctly-cited fact behind it. The
  parser now finds the answer inside whatever the model wrapped around it.
- `distill` now reports WHY it rejected candidates, commonest reason first. A
  count without a reason is not a diagnosis.

## 0.3.2

- The distillation model is discovered rather than assumed. Hardcoding a name
  meant the first `opengate distill` failed for anyone who had pulled something
  else, which is most people. Embedding models are never picked — they answer a
  chat endpoint with nonsense, and the failure would look like a bad prompt.
- With no model installed, `distill` says what to pull instead of reporting
  every batch as failed.

## 0.3.1

- `opengate init` now wires the session hint as well as the recorder, so the
  brain is discoverable instead of shipping unused.
- Hooks are wired with an absolute interpreter and script path. Under a version
  manager, `opengate` on PATH lives in a per-shell directory and a hook running
  with a minimal PATH will not find it at all. `npx` is detected and refused,
  since its cache directory is deleted after the run.
- Re-running `init` now replaces our own earlier entries rather than stacking a
  second recorder onto every event — so it is also the repair command after a
  node upgrade makes a path stale. Other tools' hooks are never touched.

## 0.3.0 — the brain

- `opengate distill` learns durable facts from what the agents did, using a
  local model by default so the brain costs no quota.
- `opengate recall "<question>"` — at most 5 facts inside an 800-token budget,
  each carrying the receipts it came from. Facts drawn from a file that was
  written to afterwards are marked stale and hidden by default.
- `opengate why "<fact>"` — the receipts underneath a claim, in the order they
  happened. A memory with no source cannot be written at all.
- `opengate mcp` — a one-tool MCP server, plus a ~40-token session hint so the
  agent knows the brain is there without anything being pushed into context.

## 0.2.1

- `opengate waste --safe` — makes a real report publishable. Project
  directories become stable pseudonyms; filenames and every number are
  untouched, because masking should hide identity, not the measurement.

## 0.2.0 — F1, Measure

`opengate waste` — what work your agents repeated, and what it cost.

### Added
- **`opengate waste [--days N] [--limit N] [--json]`** — repeated reads and
  searches, cross-session and cross-agent duplication, a repeat *rate*, and an
  estimated token and list-price cost.
- **Advice, reported separately from waste**: session opening cost (median),
  which agent did the reading, high effort spent on mechanical calls, skill
  invocations, and compaction count.
- `PreCompact` events and the effort level are now recorded. Neither can be
  collected retroactively, so recording starts before anything reports on them.
- Forward-only schema migrations (`PRAGMA user_version`), run on every open.
- `payload_bytes`: a payload's size *before* truncation, backfilled for
  existing ledgers.

### Changed
- **Truncation is now per field.** A 40 KB tool response used to take the whole
  payload with it, including small high-value fields. The oversized field is
  now replaced by a marker carrying its true size and its neighbours survive.
  On the same input: stored bytes fell 32,840 → 16,535 with *more* information
  retained.

### Notes on the numbers
Token figures are bytes ÷ 4 and are printed with `~`. The analysis deliberately
under-reports: a write resets that file's counter and every search, unknown
sizes cost zero, ambiguous commands are never counted. Full method and how to
falsify it: [docs/measurement.md](docs/measurement.md).

## 0.1.0 — F0, Ledger
- Hash-chained append-only event ledger on `node:sqlite`, zero runtime deps.
- Claude Code recording hooks, `opengate init`.
- `log`, `verify`, `stats`, `path`.
