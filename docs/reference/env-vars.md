# Environment variables

Every `OPENGATE_*` variable the code reads. A test (`src/docs.test.ts`) fails when the source reads a variable that is missing from this page.

Secrets (`OPENGATE_KEY`, the sync, bundle and backup keys, tokens, passwords) are stripped from the environment of child processes that opengate starts for third-party MCP servers and similar. Variables that only tighten the gate are kept.

## Where things live

| Variable | Meaning |
|---|---|
| `OPENGATE_HOME` | The data directory. Default `~/.opengate`. Holds `ledger.db`, `policy.json`, `halt.json`, backups, the vault and sync state. Tests and `opengate tour` point it at a temp directory. |
| `OPENGATE_KEY` | 32 bytes, hex or base64. Encrypts each new event payload at rest (AES-256-GCM). Needed again to read them. |
| `OPENGATE_NEW_KEY` | With `opengate maintain --rekey`: the key to re-seal the ledger under. The current key stays in `OPENGATE_KEY`. |

## Identity

| Variable | Meaning |
|---|---|
| `OPENGATE_AGENT` | The acting agent's label. The ledger attributes events to it. In a `gate`/`hook` call it counts only if it equals the delivering harness or names no harness; a name another harness owns is ignored and recorded as `claimed_agent`. |
| `OPENGATE_AGENT_CLAIMED` | Set by the gate itself (never read from you): the `OPENGATE_AGENT` value that was ignored. |
| `OPENGATE_HARNESS` | The harness speaking, when it cannot be inferred (`claude-code`, `codex`, `hermes`, …). Inside `gate`/`hook` the `--harness` flag overrides it. |
| `OPENGATE_DEVICE` | A label for this machine in an agent identity (`harness/name@device`). Lowercase letters, digits and dashes; anything else falls back to the hostname. |
| `OPENGATE_WORKFLOW`, `OPENGATE_STEP` | Stamp a workflow id and step onto the gate and recorder receipts of whatever call runs in that environment. Set by `opengate todo --run`. |
| `OPENGATE_STEP_LEASE_TTL_MS` | Test knob: the TTL (1000–3600000 ms) of the job lease a workflow step takes while its lane process runs. Default 15000. A lease's TTL is fixed by whoever claimed it. |
| `OPENGATE_FLEET_RUN`, `OPENGATE_FLEET_STEP`, `OPENGATE_FLEET_LANE`, `OPENGATE_FLEET_ATTEMPT` | Set by `opengate fleet run` in each step's environment so the child's own events can be tied back to the run, step, lane and attempt number. |

## Gate and policy

| Variable | Meaning |
|---|---|
| `OPENGATE_OUTBOUND` | `strict` adds asks for pushes, pull requests, POSTs and mail; a deny in unattended modes. Same as `"outbound": "strict"` in the policy. |
| `OPENGATE_SECRETS` | `lockdown` turns on [secret lockdown](../concepts/lockdown.md) without a policy file. |
| `OPENGATE_DECIDE_DEADLINE_MS` | Shortens the 8-second deadline for evaluating other people's rule patterns. It can never lengthen it. Minimum 100. |
| `OPENGATE_HINT` | `pointer` makes the prompt-time hint one line instead of up to three matching facts. |
| `OPENGATE_HINT_BUDGET_MS` | Shortens the prompt-time hint's hard time budget (800 ms from the start of the hook). It can never lengthen it. Past the budget the hint is dropped and a `HintBudgetExceeded` receipt is left. |
| `OPENGATE_GATE_TRACE` | A file path. Each gate decision appends one JSON line with its phase timings and CPU time (no call content). Used by `scripts/gate-bench.mjs`; not needed in normal use. |
| `OPENGATE_INJECTION_TAINT` | `off` (or `0`, `false`, `no`) switches the prompt-injection taint off in both halves: the recorder writes no `UntrustedContentSeen` receipt and the gate no longer turns a risky call into an ask because of one. See the [security model](../security-model.md). |
| `OPENGATE_INJECTION_CALLS` | How many gate decisions of a session, after a tool result with instruction-like text, a risky call asks for. Default 25; `0` switches the escalation off; values above 500 are ignored. A taint older than an hour is spent whatever the count. |
| `OPENGATE_USD_PER_MTOK` | The price per million tokens `opengate waste` uses for its estimate. Default 3. Overridable so a stale number cannot flatter the tool. |

## Approvals

| Variable | Meaning |
|---|---|
| `OPENGATE_TG_TOKEN` | Your Telegram bot's token. |
| `OPENGATE_TG_CHAT` | The chat id that receives asks. |
| `OPENGATE_TG_CHAT2` | A second chat on the same bot that receives the same asks with the same signed buttons (approve/deny only). First answer wins. |
| `OPENGATE_SLACK_WEBHOOK`, `OPENGATE_DISCORD_WEBHOOK` | Incoming-webhook URLs (vendor hosts only) that get a notice of each ask with the one-time approval link, when that page is on. |
| `OPENGATE_SLACK_BOT_TOKEN`, `OPENGATE_SLACK_CHANNEL`, `OPENGATE_SLACK_USERS`, `OPENGATE_SLACK_SIGNING_SECRET` | Slack approval bridge (off unless token and channel are set; also readable from the keychain as `vault:NAME`). Bot token, channel id, owner user ids (required — empty answers nothing), and the signing secret that verifies Slack's interaction requests. See `docs/guides/bridges.md`. |
| `OPENGATE_SLACK_APP_TOKEN` | Slack Socket Mode for `opengate bridge serve --socket` (app-level token with `connections:write`; environment or keychain `vault:NAME`; never printed). Replaces the signing secret and the public HTTPS URL. |
| `OPENGATE_DISCORD_BOT_TOKEN`, `OPENGATE_DISCORD_CHANNEL`, `OPENGATE_DISCORD_USERS`, `OPENGATE_DISCORD_PUBLIC_KEY` | Discord approval bridge, same rules. The public key (hex, not a secret) verifies Discord's Ed25519 interaction signatures. |
| `OPENGATE_TG_USERS` | Optional comma-separated user ids allowed to press buttons in a group chat. |
| `OPENGATE_TG_CHAT_OPS`, `OPENGATE_TG_CHAT_WORK` | Examples of per-scope chat ids. Any env var name can go in an `approvers[].to` entry; these are the names the docs use. |
| `OPENGATE_TG_API_BASE` | A test seam: point the Telegram client at a fake Bot API. Leave unset. |
| `OPENGATE_SMTP_HOST`, `OPENGATE_SMTP_PORT`, `OPENGATE_SMTP_USER`, `OPENGATE_SMTP_PASS`, `OPENGATE_SMTP_FROM`, `OPENGATE_SMTP_TO` | One-shot email approvals with approve/deny links served by `opengate serve`. |
| `OPENGATE_APPROVE_URL` | The externally reachable base URL of the approval web page. Normally set by `opengate approve-web url`; the variable wins. |
| `OPENGATE_VAULT_PASSPHRASE` | At least 12 characters. Enables the encrypted-file vault where there is no keychain. |
| `OPENGATE_DEFERRED_PENDING_S` | Hermes: how long a request stays answerable. Default 600, range 30 to 3600. The home policy's `approvals.pending` wins over it. This is the window for the operator to answer; `approvals.ttl` only starts once it is answered. |
| `OPENGATE_DEFERRED_USE_S` | Hermes: how long after approval the identical call may pass. Default 120, range 30 to 1800. The home policy's `approvals.ttl` wins over it. |
| `OPENGATE_DEFERRED_WAIT_S` | Hermes: how long the gate waits in the hook for an answer. Default 0, at most 60. |
| `OPENGATE_CLOSEOUT` | `off` stops the Stop-hook closeout from ever holding a session open; `on` forces it even for a session that looks unattended. Default: the closeout is skipped for unattended runs (`claude -p`/SDK, detected from `CLAUDE_CODE_ENTRYPOINT=sdk-*` or `CLAUDE_CODE_SESSION_ATTENDED=0`) and for any session that never received a prompt through the recorder (e.g. `codex exec`); interactive sessions are asked once, as before. |
| `OPENGATE_NO_SWEEP` | Set to `1` to stop the gate from starting the small detached `opengate telegram reconcile --at <expiry>` that edits a request's Telegram message to "Expired" once its answer window has passed. Default: the sweeper runs (only when a request was actually sent to Telegram). |

## Serving and sync

| Variable | Meaning |
|---|---|
| `OPENGATE_SERVE_TOKEN` | A fixed bearer token for `opengate serve`. Unset: a fresh one is generated per run and shown once. |
| `OPENGATE_SYNC_KEY` | The device sync key, for machines without a keychain. |
| `OPENGATE_BUNDLE_KEY` | Signs and verifies exported bundles. |
| `OPENGATE_BACKUP_KEY` | Passphrase (16+ characters) sealing off-machine backups. Falls back to the sync key. |
| `OPENGATE_ANCHOR_MAX_AGE_DAYS` | How old the newest external chain anchor may be before `doctor` warns (default 14). |
| `OPENGATE_S3_ENDPOINT` | A custom S3-compatible endpoint (R2, B2, MinIO), addressed path-style. |
| `OPENGATE_WEBDAV_USER`, `OPENGATE_WEBDAV_PASSWORD` | WebDAV hub credentials. Either may be `vault:NAME`. |

## Models and embeddings

| Variable | Meaning |
|---|---|
| `OPENGATE_MODEL` | Model name for `distill` and related calls. |
| `OPENGATE_EMBED` | `ollama` or `local` turns on semantic recall. `off` disables it. |
| `OPENGATE_EMBED_MODEL` | Embedding model name when using Ollama. |
| `OPENGATE_CONTEXT_RANKER` | `v2` selects the opt-in BM25F ranker for `context --task` (not the default; on the blind questions it was not better than v1). Unset or anything else keeps v1. |
| `OPENGATE_OLLAMA_HOST` | Where Ollama listens, for embeddings, the judge and the planner. |
| `OPENGATE_JUDGE_URL` | A test seam for the hosted judge. Leave unset. |
| `OPENGATE_JUDGE_DRAIN_LINGER_MS` | How long the shadow judge's drainer waits for more queued verdicts after its last one before it exits (default 15000, at most 60000; `0` = one pass). |
| `OPENGATE_JUDGE_SHADOW_NO_SPAWN` | `1` stops the gate from starting the shadow judge's drainer; queued verdicts then wait for `opengate maintain` or `opengate judge drain --once`. For tests and hosts that must not fork from the hook. |
| `OPENGATE_DISTILLING` | An internal marker set on `distill`'s own child runs so the recorder does not distil its own output. Do not set it. |

## Updates

| Variable | Meaning |
|---|---|
| `OPENGATE_NO_COMPILE_CACHE` | `1` turns off the V8 compile cache the built CLI keeps in `<OPENGATE_HOME>/compile-cache` (a cache only changes speed, never a decision). |
| `OPENGATE_GATED` | `0` makes a `gate`/`hook` process ignore a running warm daemon (`opengate gated`) and decide in-process. |
| `OPENGATE_LEASE_NO_WATCH` | `1` stops `opengate lease grant` from starting the detached timer that sends the Telegram "lease expired" message (tests set it; the lease itself still ends on the clock). |
| `OPENGATE_GATED_TIMEOUT_MS` | How long one attempt to use the warm daemon may take before the ordinary path decides (default 150). |
| `OPENGATE_MODEL_KEY_STORE` | `file` makes `opengate model key` use the sealed file (AES-256-GCM, 0600) even when an OS keychain is detected — for a headless box where `secret-tool` is installed but no session bus runs. |
| `OPENGATE_NO_UPDATE_CHECK` | `1` turns off the once-a-day version check and update notices. |
| `OPENGATE_UPDATE_SOURCE` | `npm` or `github`: where `opengate update` looks. |
| `OPENGATE_UPDATE_REGISTRY`, `OPENGATE_UPDATE_GITHUB_API` | Alternative endpoints, mainly for tests and mirrors. |

## Skills

| Variable | Meaning |
|---|---|
| `OPENGATE_FORGE_SKILLS_DIR` | Where `opengate forge accept` writes accepted skills. |
| `OPENGATE_FORGE_AGENTS_FILE` | The agents file it appends its pointer to. |

## Pace

These are **written** by `opengate pace` into `<data dir>/pace/env.sh` when `pace.enabled` is on ([Pace](../pace.md)); opengate does not read them. A shell has them only if it sources that file.

| Variable | Meaning |
|---|---|
| `CLAUDE_CODE_EFFORT_LEVEL` | Claude Code's own variable: the effort level pace recommends for new sessions. |
| `OPENGATE_PACE_CLAUDE_MODE`, `OPENGATE_PACE_CODEX_MODE` | `conserve`, `balanced` or `push`. |
| `OPENGATE_PACE_CODEX_EFFORT` | The recommended Codex reasoning effort, for your own launch lines (`-c model_reasoning_effort="$OPENGATE_PACE_CODEX_EFFORT"`). |
| `OPENGATE_PACE_CLAUDE_MODEL`, `OPENGATE_PACE_CODEX_MODEL` | The model tier pace suggests for the mode, when one is configured. Advice only. |

`CODEX_HOME` (Codex's own variable) tells pace where Codex's session logs are; default `~/.codex`. Read-only.
