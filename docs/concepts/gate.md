# Gate

`opengate gate` is wired as the agent's pre-tool hook. Before a tool runs, the agent hands the gate the tool name and arguments. The gate answers allow, ask or deny, and writes a receipt either way.

## Order of decision

1. A [halt](halt.md), if one is in force, denies everything except project reads.
2. Your policy rules, home policy first, then the project's (a project policy can only tighten).
3. Time-limited allows (`opengate policy allow "<pattern>" --for 2h`).
4. The built-in rules, which run beneath your policy file unless you set `"extends": "none"`.
5. The policy default.

Built-in `ask` rules cover decisions an agent should not make silently: reading `.env` or `.mcp.json` content, `direnv allow`, `curl`/`wget`/`nc`/`ssh`/`scp` or `git push <URL>` to a host that is not on the allowlist, recursive force deletes, force pushes, `terraform apply`, `db push` and similar. Loading a dotenv file, `git push origin` and `gh` writes stay allowed. Add your own hosts with [allowHosts](../guides/allow-hosts.md).

## Fail-closed

If the gate cannot establish that a risky call is approved, the call does not happen. That includes the gate crashing, an unreadable `policy.json`, a rule whose regex runs away, and a `halt.json` it cannot parse. Rules written by someone else run in a worker under an 8-second deadline (`OPENGATE_DECIDE_DEADLINE_MS` can shorten it, never lengthen it); a pattern that blows it is killed and the call is denied with a receipt that says so.

## An ask needs a human

What an `ask` becomes depends on who can answer:

| Situation | Result |
|---|---|
| Claude Code in `default` mode | the agent's own permission dialog |
| `auto` or `bypassPermissions` mode (no dialog) | deny, with a four-digit code; replying `onay <code>` in that session allows one identical retry, once |
| Phone approver configured | Telegram buttons or a one-time web link; see [Approvals](approvals.md) |
| Nobody can answer | deny. Silence never approves |

## Optional warm daemon: `opengate gated`

Every tool call starts a fresh Node process for the gate and another for the recorder. `opengate gated start` runs the same decision code in one long-lived process so that start-up, module loading and regex compilation are paid once. It is **off unless you start it**; nothing else starts it, and `opengate gated stop` removes it. `opengate gated status` shows whether it runs and why requests fell back.

- **It can only fall back, never loosen.** If the daemon is absent, slow (short timeout, `OPENGATE_GATED_TIMEOUT_MS`), stale, owned by someone else, answers with garbage, or disagrees on build, home, policy files or ledger identity, the ordinary in-process path decides. `OPENGATE_GATED=0` makes a process ignore a running daemon.
- **Same code, same receipts.** Policy, project policy and `halt.json` are re-read on every request; the same ledger writes the same chain.
- **It never holds an ask.** An `ask` (including one an owner-signed team policy routes to [team approvers](team.md)) is handed back before any approver, hub, session code or deferred request is touched, and the ordinary path puts the question. Policies with counters, rates or a judge are not served by the daemon either.
- **Local only.** A unix socket in `<OPENGATE_HOME>/run/` (directory 0700, socket and token 0600); requests and replies carry an HMAC under a per-start token because Node cannot read peer credentials. Not available on Windows. A systemd user unit template is in `docs/gated.service.example`.

Latency effect and its limits: [measurement.md](../measurement.md) §5.90 (diagnostic, not certified). Design: ADR-032 in [architecture](../architecture.md).

## Dry runs

- `opengate gate replay --policy <file> --days 30` shows what a policy edit would have decided over your real calls and changes nothing.
- The MCP tool `gate_check` tells an agent what the gate would say about a call.
- `opengate gate --report` summarises decisions by mode and rule, and counts asks that never reached a human.

## What the gate cannot see

It sees tool calls that pass through the hook. It does not see what a shell script does once started (except a script the same call wrote, and a script the agent wrote earlier through this gate, which are read before they run — [security model](../security-model.md#what-it-does-not-see)), an MCP server's built-in behavior (use `opengate mcp-proxy` for third-party servers), or anything an agent running as you does outside the hooks. It is a gate, not a cage.
