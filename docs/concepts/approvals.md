# Approvals

An approval answers one `ask`. It lets one identical call pass once, inside a short window. It is not a standing permission.

## Channels

| Channel | Needs | Strength |
|---|---|---|
| Terminal: `opengate approve <id>` or `opengate approvals --watch` | nothing | strongest: a human at a terminal |
| Agent's own dialog (Claude Code `default` mode) | nothing | the host's dialog |
| Telegram signed buttons | your own bot, `OPENGATE_TG_TOKEN` and `OPENGATE_TG_CHAT` | chat id, optional user allowlist, HMAC-signed button |
| One-time web link: `opengate approve-web serve` | a tunnel, Tailscale or LAN | 128-bit single-use token, optional TOTP |
| Email with approve/deny links | `OPENGATE_SMTP_*` and `opengate serve` | links to the serve page |

If none is live, an ask waits in the terminal. If nobody answers, it is denied.

## The rules that keep it honest

- A Telegram button is bound to the request id, a hash of the command you were shown and the expiry. A button for one request cannot answer another, "yes" cannot become "no", a replay decides nothing, and every refused press leaves a receipt.
- The window is two minutes for the identical retry. Change one character of the command and it is a new ask.
- **What "identical" covers.** The approval is bound to the tool, the exact arguments and the working directory, not to the session. So `opengate search …; make deploy` is a different call from `make deploy` (a new id, a new button), and so is the same text from another directory. The original stays approved and passes once if it is retried unchanged inside the use window. If a request nobody answered expires (10 minutes), the identical retry asks again with a fresh id; the old id answers nothing.
- Messages are edited to approved, denied or expired when the request settles from anywhere.
- `approve`, `deny`, `halt`, `resume` and the approval-web setup verbs are human-only: an agent identity or a shell with no terminal is refused.

## Approving from the web panel (`approvals.panel`, off by default)

`opengate panel serve --approve` adds Approve/Deny to the panel's Approvals page, only when the home policy says `"approvals": { "panel": true }`, only on loopback (use `ssh -L`), only started by the operator's own terminal, and only after a one-time token printed there is spent. The answer is the same signed, receipted decision as Telegram's button (`ApprovalDecision`, `via:"panel-web"`); the gate spends it only for the identical call. Requests from processes carrying an agent identity are refused on Linux. Details and limits: `docs/guides/web-panel.md`.

## Approval hand-off (`approvals.handoff`, off by default)

An in-session approval (`onay <code>`) is bound to the exact call **and** the session that was asked. When the work moves to another session of the same agent (a sub-agent with its own session id, a resumed session), the identical retry gets a new code even though you already said yes. Opt in, in the **home** policy only:

```json
{ "approvals": { "handoff": true } }
```

With it on, a session whose own approval lookup finds nothing may spend an approval you gave to **another** session if all of these hold: same agent (`claude-code` ≠ `codex`), same tool, byte-identical bound input (same canonical JSON, so `make deploy` ≠ `make deploy --prod`), same working directory, the approval was typed by a human in its own main-thread session (a sub-agent's prompt never approves), it is not consumed, not voided, and still inside its use window (`approvals.ttl`, default 2 minutes) and the code's own 10-minute expiry. It is spent once, atomically, in the same ledger transaction that writes the receipt: an `ApprovalConsumed` filed under the origin session with `handoff: {to_session, agent}`; the origin session's own retry then finds it spent. `doctor` shows "approval hand-off" when it is on.

Security argument, short. (1) *What is authorised does not grow:* the operator authorised one exact call; the hand-off keys on a hash of tool + canonical input + cwd, so a different byte of the command, another directory or another tool matches nothing. (2) *Who authorised does not change:* the only way to create the approval is a human `onay <code>` prompt in a main-thread session (`approvePrompt` ignores `agent_id`), and that is the receipt being spent; an agent cannot mint one. (3) *Once:* spend is a single `BEGIN IMMEDIATE` transaction over the approval events; two sessions racing for one approval get one winner. (4) *When:* the use window is unchanged. (5) *Everything is on the chain:* spend and recipient are in the hash-chained ledger. (6) *Off means off:* the key must be the JSON boolean `true` in the home policy; a project policy cannot set it (it can only tighten, ADR-005), and `"true"`/`1` are ignored. Residual risk, stated: a malicious session of the same agent that learns the pending call text can, within the 2-minute window, replay exactly that call in the same directory — which is the call you approved, but not necessarily the session you meant. Hence off by default. The Hermes deferred path is unchanged: its fingerprint never contained the session.

## The two clocks (why `doctor` says "pending shorter than ttl")

```
agent asks ──────── REQUEST window (approvals.pending, default 10m) ──────▶ expires if unanswered
                    you approve here ─┐
                                      └── USE window (approvals.ttl, default 2m, max 30m) ──▶ identical call passes once
```

- `approvals.pending` starts when the agent asks. `approvals.ttl` starts when you approve. They never add up, and raising one does not move the other.
- `ttl: 30m` with the default `pending` is a legitimate setting (a long use window after a quick answer), but it is a common misreading: requests are NOT open for 30 minutes. `doctor` flags it so you choose on purpose; set `approvals.pending` as well if you want slow answers (up to 60m).

## Hermes

Hermes has no dialog to wait in. With deferred approval, the gate returns an immediate block plus an approve command. Two clocks run: the **request window** (from the ask until someone answers; default 10 minutes, `approvals.pending` in the home policy or `OPENGATE_DEFERRED_PENDING_S`) and the **use window** (from the approval until the identical call is retried; default 2 minutes, `approvals.ttl` or `OPENGATE_DEFERRED_USE_S`). Raising `approvals.ttl` to `30m` does not lengthen the request window: a request nobody answered within 10 minutes expires and the agent has to ask again. `OPENGATE_DEFERRED_WAIT_S` (default 0) is how long the hook may wait in place. The block message names both windows. See [environment variables](../reference/env-vars.md).

## Away mode

`opengate away on --for 2h` routes Claude Code's permission dialogs to Telegram while you are gone. Silence keeps the dialog.

## Limits

Whoever controls your Telegram account can press the buttons; TOTP protects only the web path. `approval-secret` and `approval-totp.json` belong to your user, so an agent running as you can read them. These are receipt-grade protections, not walls. Tested against a local fake Bot API; live use is operator-verified on one host only (daily approvals since beta.8).

Setup: [Telegram approvals on a headless server](../guides/telegram-headless.md).

## MCP proxy sealed resume (`opengate sealed enable`, off by default)

`opengate mcp-proxy` asks its approvers (Telegram, e-mail) and waits up to its deadline. If nobody answers, or no approver is configured, the call is refused. With sealed resume on, the refusal also files a pending request (same receipts and the same `opengate approve <id>` / panel path as a deferred Hermes ask, harness label `mcp-proxy`) and seals the exact arguments (AES-256-GCM, 0600, never in the ledger). After you approve it, the agent's identical retry (tool, arguments without the non-semantic fields, cwd) passes once, inside the use window (`approvals.ttl`); the proxy forwards the sealed arguments, so a field the fingerprint ignores cannot change between approval and run. An explicit refusal by an approver files nothing. Not covered: calls carrying `requestState` or `inputResponses`, other harnesses, and the remote-approver race where the approver answers after the deadline (that answer is not reused). Same limit as everywhere: an agent that can reach your terminal can approve for itself; the gate asks about that.

## Parked asks: Claude Code (auto/bypass) and Codex (`opengate sealed enable`, off by default)

Until now only a Hermes ask could be approved later and re-run. With sealed resume on, an ask from Claude Code (auto/bypass modes, where the in-session `onay <code>` already exists) or from Codex (which has no dialog and used to wait for an approver, then lose a late answer) ends in a deny that is **also** filed as a pending request: harness label `claude-code` or `codex`, the exact call sealed (AES-256-GCM, 0600, never in the ledger), the phone told when a Telegram approver is configured. You answer it from anywhere the existing paths reach: `opengate approve <id>`, the panel, a signed Telegram button. Then one of two things happens, never both (one `ApprovalDeferredConsumed` receipt, the earliest wins):

- the agent's identical retry passes once, from any session of the same agent (Claude Code: the sealed input replaces what the retry re-sent, via `updatedInput`; Codex cannot take a replacement, so the retry runs as it sent it); or
- you re-run it yourself from another terminal: `opengate sealed list` shows a handle, `opengate sealed run <handle> --run` runs the exact approved command in its recorded directory (non-shell tools: the input is printed).

What this does not change: a call still needs your own `ApprovalDecision`; an explicit human refusal parks nothing; Hermes, Claude Code, Codex and the MCP proxy never spend each other's approvals (the harness label is part of the fingerprint); `sealed` is refused for an agent session; if the call is approved and run with the in-session code, its parked twin is closed so a late tap cannot run it again; a damaged or foreign seal denies. Known residuals: a parked approval can be spent by *another* session of the same agent running the identical command in the same directory (that is the feature, and why it is opt-in and short-lived); if you resume with `sealed run` the agent's `onay <code>` for the same call can still be typed later by you.
