# Policy schema

The gate reads `~/.opengate/policy.json` (home) and `<project>/.opengate/policy.json` (project). A project file can only tighten. Keys marked "home only" are ignored in a project file.

`opengate policy` shows the policy in force. `opengate doctor` names malformed keys. A broken rule or an unreadable key is dropped or denied, never silently widened.

```json
{
  "version": 1,
  "default": "allow",
  "rules": [
    { "tool": "Bash", "argMatches": { "command": "git push --force" }, "action": "deny", "reason": "no force pushes" },
    { "tool": "Write", "argMatches": { "file_path": "(^|/)\\.github/workflows/" }, "action": "ask", "reason": "CI changes need a human" }
  ],
  "allowHosts": ["myserver.example"]
}
```

## Top level

| Key | Type | Meaning |
|---|---|---|
| `version` | `1` | Required. |
| `default` | `allow` \| `ask` \| `deny` \| `route` | What happens when no rule matches. |
| `rules` | rule[] | First match wins, in order. See below. |
| `extends` | `"builtin"` \| `"none"` | Home only. Absent or `builtin`: the current built-in rules run beneath yours, always. `none`: your file is the whole rule set. |
| `timedAllows` | rule[] | Written by `opengate policy allow --for`. Each needs a readable `expires`. Evaluated after your rules and before the built-ins. |
| `leases` | lease[] | Written by `opengate lease grant`. Home only, never synced; older versions ignore the key and keep asking. See [Leases](#leases). |
| `shadow` | rule[] | Home only. Candidate `ask` or `deny` rules judged after the real decision. They never change it; a match leaves `would_have` on the receipt and `gate --report` counts them. |
| `allowHosts` | string[] | Home only. Extra hosts the egress asks stay quiet about. See [Allow a host](../guides/allow-hosts.md). |
| `outbound` | `"core"` \| `"strict"` | `strict` adds asks for pushes, pull requests, POSTs and mail. |
| `secrets` | `"lockdown"` | Opt-in [secret lockdown](../concepts/lockdown.md). May appear in a project file. |
| `dbSafety` | `"ask"` \| `{mode, idTypes}` | Opt-in [database safety belt](../guides/db-safety.md): a database write outside one transaction with a row-count check asks; `idTypes` (`"table.column": "char(36)"`) warns when integers are compared with a text id. Only turns an allow into an ask. May appear in a project file. |
| `immunity` | `{mode, minFailures, days}` | Opt-in [failure immunity](../guides/failure-immunity.md): `shadow` records, `advise` also tells the agent, before an exact call that has failed several times in a row. Never blocks or asks. Home policy only. |
| `haltAllow` | string[] | Home only. Tools that still work during a [halt](../concepts/halt.md), for files inside the project. Default `Read`, `Glob`, `Grep`. |
| `loopGuard` | `{mode, window, denied, calls}` | Home only. The loop guard, shadow only: a `LoopSuspected` receipt when the identical call is denied/asked `denied` times (default 3) or decided `calls` times (default 12) within `window` (default `"10m"`). It never blocks. `mode: "off"` switches it off. |
| `approvers` | `{scope, via, to}`[] | Home only. Who is asked per project scope. `via` is `telegram`, `smtp` or `none`; `to` names an environment variable or `vault:NAME`. |
| `approver`, `approverWhen` | | Which channel asks, and whether only when the host has no dialog (`no-dialog`) or always. |
| `approvals` | `{ttl, pending}` | Home only. `ttl` (`"90s"`, `"5m"`; 30s to 30m, default `2m`): how long after you approve (Hermes) the agent's identical retry still passes. `pending` (30s to 60m, default `30m`): how long a Hermes request stays answerable, counted from the ask — **a different clock**: `ttl` does not move it. `blanketExclude` (default `["governance", "destructive", "database", "deploy"]`): the classes a blanket approval never passes. `phoneRun: false` removes the phone's "Onayla ve çalıştır" button. `separateDuties` (`"approver"` or `true`: a job lease needs a named approver who is neither its requester nor its executor; `"all"`: all three named and different; absent: the names are recorded only — `opengate job claim`). The approval stays bound to the exact call and is spent once. A value outside the range is ignored. See [phone approvals](../guides/phone-approvals.md). |
| `checkpoints` | `"off"` | Stops the restore points the gate takes before destructive shell commands. |
| `handoff` | `{default, rules[]}` | Home only. Which agent may hand work to which; closed by default. |
| `judge`, `rerank`, `embed`, `factGrade` | objects | Optional model-backed helpers, all off by default. `judge` can turn an allow into an ask, never the reverse. In `mode: "shadow"` it changes nothing and is asked after the decision, off the hot path (a `JudgeShadow` receipt names the decision); `mode: "enforce"` is asked during the decision. |
| `mcpUpstreams`, `acpAgents`, `toolManifestChange` | | Proxy configuration written by `init --mcp-proxy` and `init --acp`. |
| `lanes`, `quota*`, `laneProviders`, `stepTimeoutSec` | | The workflow runner's lanes and quota guard. |

## A rule

| Key | Type | Meaning |
|---|---|---|
| `tool` | string | Exact tool name (case sensitive) or `*`. **Required.** A rule without a usable `tool` used to be stored and never match. Since 0.9.0-beta.13: an `ask`/`deny` without `tool` is read as `"*"` (every tool: too wide costs a click, silently not applying costs the protection); an `allow`/`route` without `tool` is ignored (an allow for every tool would be a blanket loosening nobody wrote). `opengate doctor` and `opengate policy log` name each such rule. Add `"tool": "Bash"` to say what it judges. |
| `agent` | string | Only this acting agent. Also `harness:codex`, `@laptop`, `claude-code@laptop`. The harness part is bound to the adapter that delivered the call (`gate|hook --harness <h>`; a bare `gate` is Claude Code), not to what `OPENGATE_AGENT` says: a label that names another harness is ignored (see [identity](#identity-and-prefixes)). A persona name (`emru-fable`) is a self-asserted label, so use it to tighten, never to grant. |
| `argMatches` | `{field: regex}` | Every field must match. Non-string values match against their JSON. A `(?i)` prefix makes it case-insensitive. |
| `fileMatches` | `{field: regex}` | Tested against the content of the file the field names. For tools that publish something already on disk. |
| `when` | `{key: ">N"}` | A budget condition: `calls_this_session`, `calls_today`, `spend_usd_today`, `events_this_scope_today`, compared with `>` or `>=` only. |
| `rate` | `{window_s, max}` | A rolling-window guard. |
| `action` | `allow` \| `ask` \| `deny` \| `route` | `route` rewrites a field using `rewrite`. |
| `reason` | string | Shown to the agent and written to the receipt. |
| `expires` | ISO 8601 UTC | Only on `allow`. After it, the rule is inert. Unreadable counts as expired; on an `ask` or `deny` it is ignored, so an expiry can never loosen a policy. |
| `rewrite` | `{field, pattern, replacement}` | For `route` only. |

Patterns run in a worker under a deadline. A pattern that runs away is killed and the call is denied, with a receipt.

## Identity and prefixes

- **Identity is bound to the harness that delivered the call.** `gate --harness hermes` (the Hermes plugin) speaks as `hermes`; the unflagged `gate` Claude Code wires speaks as `claude-code`. `OPENGATE_AGENT` is a label: kept when it equals the delivering harness or names no harness (a persona such as `emru-fable`), dropped when it names another harness (`hermes`, `codex`, `mcp-proxy`, …). The dropped claim is written to the receipt as `claimed_agent`. `OPENGATE_HARNESS` is overwritten by the flag. Limit (tamper-evident, not tamper-proof): whoever controls the hook's own environment or edits the wiring controls the flag; and the CLI (`opengate note …`) and MCP tools have no delivering harness, so what they record is a label.
- **Prefixes are stripped before any Bash rule is matched.** Leading assignments with any value (`GH_TOKEN=$(gh auth token) cmd`, `A="x y" cmd`, `a[0]=x cmd`), `env`, `sudo`/`doas`, `command`, `exec`, `nohup`, `time`, `nice`, `timeout`, `setsid`, `stdbuf`, `npx`, `unbuffer`, … leave the bare command on a line of its own that every `ask`/`deny` rule on `command` (built-in and yours) is also tried on. A rule written `^opengate update` therefore holds behind them. More than 64 distinct resolved commands in one call, or input the resolver cannot read in budget, asks.
- **Quoted text of a data command is data.** For the built-in self-governance rules only, the inside of quotes of `opengate note|todo|decide|handoff|recall|search`, `git commit`, `echo` and `printf` is not read as commands: `opengate note bug '… opengate update …'` no longer asks. Unquoted chains (`…; opengate update`), `$(…)`/backticks inside the quotes, a pipe or redirection after the data command, and anything the reader is unsure of (`$'…'`, heredocs, unbalanced quotes) are judged as written.

## Writing policy without JSON

You can author in a fixed Cedar subset (`~/.opengate/policy.cedar`, `.opengate/policy.cedar`) and run `opengate policy compile`; the gate itself never parses Cedar. [Policy packs](../guides/policy-packs.md) ship as Cedar.

## Leases

A lease is a standing approval for a window of time: "the gate is too strict at night, stop asking for N hours".

```
opengate lease grant --level <1|2|3> --for <30m|6h|1d> [--agent <name>] [--note "…"] [--max-ok]
opengate lease status      # level, expiry, time left
opengate lease revoke [<id>]
```

`--level` and `--for` are both required. The limit is 24 h; `--max-ok` raises it to 7 d and nothing goes past that. The lease is stored under the top-level `leases` key of the home policy (`id`, `expires`, `level`, `actor`, `created`, optional `agent`, `note`). A gate from before this key ignores it and keeps asking.

While a lease is live, a built-in `ask` whose level is at or below the lease's level is allowed, and the receipt says `lease <id> level <n> until <time>`. The call is first judged again, with every rule the lease does not release, and the lease applies only if that comes out `allow` — so `curl … | sh; opengate policy allow …` stays an ask even at level 3. A lease is a post-processing step on the verdict: `decide()` is unchanged and a lease never loosens a rule that is not a shipped built-in.

| Level | Releases | Examples |
|---|---|---|
| 1 | routine asks | pipe a download into a shell, a host not on the allowlist (ssh, curl, git), infrastructure apply, world-writable permissions |
| 2 | level 1 + risky but recoverable | pushes and other remote writes, sending data or mail, a database schema push, `UPDATE` without `WHERE`, hard reset, **secrets leaving for your own hosts (`Sends a secret off this machine`)**, raw credential in a command or written content, dotenv and credential-file reads |
| 3 | everything else a built-in rule stops | recursive deletes (including home or broad paths), force push, publishing a package, dropping a table, tearing down infrastructure, cron and other persistence, hidden command names |
| never | no level releases it | the gate's own configuration, package, governance state and ledger; `policy allow`, `lease grant`, answering approvals (`approve`, `deny`, `init`…); ssh login (`authorized_keys`, sshd) and shell, git and agent hooks; raw device write; filesystem format |

The one table is `LEVEL_TABLE` in `src/lease.ts`, keyed by the rule's reason. A built-in whose reason is not in it counts as level 3, and a test fails when a new built-in is not listed. Your own rules (deny and ask), a project policy, a team policy, `secrets: lockdown` and the kill switch are not built-ins and no lease touches them.

**No built-in refuses in silence.** With or without a lease, a built-in `deny` (the secret-exfiltration rules, a credential in written content) is turned into an `ask`: you get the usual approval id (`opengate approve <id>`, the phone button, or `onay <code>` in auto mode). The "never" rows that are denies (filesystem format, raw device write) and every deny you wrote yourself stay denies. The gate hook, the MCP and ACP proxies and the runner's ssh lane share this one overlay; the runner cannot show an approval id, so there the asked call stays a deny.

**Self-loosening.** An agent that runs `opengate lease grant` is turned into an `ask` by a built-in rule (in auto/bypass: a deny plus a code you answer), exactly like `policy allow`. The grant receipt (`LeaseGranted`) carries the actor from the environment (`operator` only from a real terminal outside the agent). Grant from your own terminal, not from Claude Code's `!` shell. A grant sends a Telegram message when Telegram is set up; a detached timer sends one when it expires (it dies with a reboot; the lease itself still ends on the clock). `opengate doctor` shows an active lease with its time left; `opengate policy prune --expired` drops expired ones.

Not built: granting a lease from the phone. See the backlog item for the plan.

## Receipts

Every change to a policy file is a `PolicyChanged` receipt with before and after hashes, a redacted summary of what loosened or tightened, and who wrote it (`cli:policy prune --apply`, `sync:<device>:<n>`, or `out-of-band`). `opengate policy log` lists them.

Preview a change before it lands: `opengate gate replay --policy <file> --days 30`.

## Starter profile

`opengate profile set starter|standard` (home policy key `profile: "starter"`; the default of a fresh `opengate init`). A permanent, narrower cousin of a lease: the built-in asks it releases are listed in `src/starter.ts` (`STARTER_RELEASED_REASONS`), a "never" row can never be listed (pinned by a test), and the call is re-judged without the released rules first. It also lets an identical call that you approved in this session pass for 30 minutes (receipt: `approved earlier in this session`); "never" rows and your own rules are asked every time. `profile set` is itself the gate's own governance: an agent that runs it gets an ask. See [Getting started](../getting-started.md#starter-profile-fewer-approval-prompts).
