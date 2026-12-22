# Approvals

An approval answers one `ask`. It lets one identical call pass once, inside a short window. It is not a standing permission — unless you say so for that one call: see [Standing approvals](#standing-approvals-1-day-7-days) below (`approve <id> --for 7d`, or the 1 gün / 7 gün button), or [Blanket approval](#blanket-approval-genel-onay) for a whole agent.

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

## Standing approvals (1 day, 7 days)

By default an approval is spent once. For a call you will see again and again (`make deploy` in one project, a weekly job), you can answer with a duration instead: the same exact call then runs without asking until the grant ends.

```
Telegram:  [ Bir kez ] [ 1 gün ] [ 7 gün ] [ Reddet ]
Terminal:  opengate approve <id> --for 1d        (default is once; also 12h, 90m, 7d … up to the cap)
Live panel (`opengate live`): Approve once · Approve 1 day · Approve 7 days   (same second factor as every panel approve; `panel serve --approve` stays once-only)
List:      opengate grants [--all] [--json]       id, agent, tool, input (redacted like an approval text), cwd, expires, uses
End:       opengate revoke <grant-id>  ·  opengate revoke --all
```

**What a grant matches** — and nothing else: the same **agent** (`claude-code` ≠ `codex`), the same **tool**, a **byte-identical canonical bound input** (`make deploy` ≠ `make deploy --prod` ≠ `make deploy ` with a trailing space; key order inside JSON input does not matter; `timeout`/`background`-style parameters that change how a call runs, not what it runs, are not part of it — the same rule as a one-time approval), and the same **working directory**. Any other call asks again, with a fresh id and the same buttons.

**Sessions.** A grant is *not* bound to a session: a new, resumed or sub-agent session of the same agent matches. That is the point of "7 days" and the same reach `approvals.handoff` gives a one-time approval; the difference is that it is a decision you took out of band (Telegram signed button, your terminal, the panel), never a prompt typed inside a session, so a sub-agent cannot create or extend one. An agent session cannot approve or revoke at all (those verbs refuse it).

**Critical classes are not excluded.** Production database writes, deletes, deploys/publishes, the gate's own governance and any ask the gate cannot classify (your own rules) can all get 1d/7d. Because that is a sharp edge, the phone message adds `⚠ kritik (<sınıf>): 7 gün boyunca bu birebir komut sormadan çalışır`, the terminal answer prints `⚠ critical class`, `opengate grants` marks the line, and the class is written to the receipt (`StandingGrantCreated.class` / `.critical`, again on every `StandingGrantUsed`).

**Receipts.** Everything is in the hash-chained ledger; there is no grants file to forge. `StandingGrantCreated` (grant id, SHA-256 fingerprint of the call, agent, tool, redacted summary, cwd, expiry, class, via, request id), one `StandingGrantUsed` per call a grant let through (grant id, use count) plus the ordinary `GateDecision` (`approver.via: "standing-grant"`, `standing_grant: {id, use, until, class}`), `StandingGrantRevoked`, and `StandingGrantRefused` when a duration was asked for and refused. The input text is never stored: only the fingerprint and the same redacted summary an approval shows.

**What it never does.**
- It only applies to an `ask`. A `deny` stays a deny; a changed call, directory or agent asks again.
- It does not apply to an ask raised by fresh evidence — the prompt-injection taint or a judge escalation — nor to a team-routed ask (the team's quorum is the answer), nor to a scope whose approver is `none`.
- It is not offered on the web link, e-mail, Slack/Discord or team asks (they answer once). The Telegram buttons, `approve --for` and the panel need the call fingerprint the gate recorded in the request; an older or foreign request has none and is approved once.
- Harnesses that call the gate through the MCP/ACP proxy do not consult grants (those proxies keep asking).

**Policy** (home policy only; a project policy cannot loosen anything):

```json
{ "approvals": { "standing": false, "standingMax": "3d" } }
```

- `approvals.standing: false` switches the feature off: no buttons, `--for` and the panel refuse (approved once instead, with a `StandingGrantRefused` receipt), and existing grants stop matching at once (listed as SUSPENDED). Only the literal `false` does it.
- `approvals.standingMax` caps the length (`"1m"`–`"30d"`, default `"7d"`). A longer request is refused and approved once; a button over the cap is not shown; **lowering the cap also shortens grants already made** (a grant ends at `created + cap` at the latest). An invalid value is ignored (the default applies), so a typo cannot raise the cap.

`doctor` shows `standing approvals: N active grants (M in a critical class); cap 7d` (or OFF). Making a grant replaces an older grant for the same call. A deferred ask (Hermes, sealed resume) that you answer with a duration has its one-time approval folded into the grant (marked spent), so revoking really stops the call.

Residual risk, stated: a grant lets **any process running as the same agent** replay exactly that call in that directory for as long as it lasts, with no further question. Tamper-evident, not a wall (CLAUDE.md rule 3). Pick the shortest duration that serves you; revoke with `opengate revoke --all` when in doubt.

## Blanket approval ("Genel onay")

A standing grant covers one exact call. When you would rather say "for the next week, stop asking me about everything this agent does", you can make a **blanket**: one human action approves **every `ask` of one agent** for a period (default 7 days, never longer than `approvals.standingMax`).

```
Telegram:  [ Bir kez ] [ 1 gün ] [ 7 gün ] [ Reddet ]
           [ Genel 7 gün ]                     <- tap, then confirm: "Emin misin? Tüm sorular 7 gün sormadan geçer"
Terminal:  opengate approve --all --agent hermes --for 7d     (--for defaults to 7d or the cap; --agent may be left out only while the waiting asks all belong to one agent)
List:      opengate grants          the line starts  <id>  BLANKET  <agent>  every ask (except: governance)  expires …  uses N
End:       opengate revoke <id>  ·  opengate revoke --all
```

**Two taps on the phone.** A blanket is broad, so "Genel 7 gün" decides nothing by itself: it replaces the keyboard with `Emin misin? Tüm sorular 7 gün sormadan geçer` and `Vazgeç`. Only the confirm button (signed, valid only while the ask is still waiting) approves this call once **and** makes the blanket. The confirm data is not in the message as sent, each step is covered by the button's HMAC, and a surface that does not implement the two-tap flow (live panel, web link, bridges) refuses a blanket button instead of reading it as a plain approve. If the policy was switched off between the taps the call is approved once and the answer says `bir kez (genel onay verilmedi)`.

**What it covers.** Any tool, any input, any directory, any session — of that **one agent** (`hermes` ≠ `codex`). Each pass is a `StandingGrantUsed` receipt with `kind: "blanket"` and a `GateDecision` whose `approver.via` is `"blanket-grant"` (`standing_grant: {id, kind, use, until, …}`).

**What it never covers** (these still ask, or still deny):
- a `deny` — an operator deny rule, and a shipped refusal that the gate turned into a question (they carry the deny rule);
- an ask raised by fresh evidence — the injection taint or a judge escalation — a team-routed ask, a scope whose approver is `none`, or an oversized call (the same exclusions as an exact grant);
- the classes named in `approvals.blanketExclude` — by default `["governance", "destructive", "database", "deploy"]`: changes to the gate's own policy, package, hooks and ledger, and disabling or pausing the gate; recursive deletes and other destructive shipped rules; database writes (DROP/TRUNCATE, UPDATE/DELETE without WHERE, schema pushes); infrastructure applies/teardowns and package publishes. (Until 0.9.0-beta.34 the default was `["governance"]` alone.) The other classes are `custom` (your own rules and anything unclassified), `elevated`, `routine`. An exact standing approval (1 day / 7 days for ONE command) is not narrowed by this list. The Telegram button is not shown for an ask of an excluded class.

**Only a person creates one:** the Telegram confirm button, or `opengate approve --all` in your own terminal. An agent session cannot (the verb refuses agent identities and terminal-less shells, exactly like `approve --for`), and neither can a sub-agent. There is no way to name a different agent from the phone: it is the agent of the ask you are looking at.

**Policy** (home policy only):

```json
{ "approvals": { "blanket": true, "blanketExclude": ["governance", "destructive", "database", "deploy"], "standingMax": "7d" } }
```

- `approvals.blanket: false` turns the feature off (no button; `approve --all` refuses; an existing blanket stops matching at once and is listed SUSPENDED). `approvals.standing: false` turns it off too. Only the literal `false` does it.
- `approvals.blanketExclude` — the classes a blanket never passes; default `["governance", "destructive", "database", "deploy"]`. Write `["governance"]` for the earlier reach; `opengate doctor` shows the effective list and says when it is wider than the default. A list without `"governance"` lets even the gate's own governance through; **an empty list means truly everything that is an ask**. Unknown class names are ignored and a value that is not a list keeps the default, so a typo never loosens the gate. It is read at every use, so adding a class takes effect on a blanket that already exists.
- The length is the week or `approvals.standingMax`, whichever is shorter; a longer `--for` is refused with a receipt, and lowering the cap shortens an existing blanket too.

`opengate doctor` shows an active blanket as a warning (`!! blanket approval  WARN — BLANKET approval active: …`, fix `opengate revoke --all`). A newer blanket for the same agent replaces the older one.

Residual risk, stated: while a blanket lasts, **any process running as that agent** can do anything the gate would only ask about, apart from the excluded classes, with no question. Tamper-evident, not a wall (CLAUDE.md rule 3). Make it the shortest period that serves you, and end it with `opengate revoke --all` when the job is done.

## Trust-all ("Her şeye onay", `opengate trust all`)

The blanket, widened to **every agent**, for a span the operator picks when opening it. While it is on, every `ask` passes without anyone being asked. It is off unless a person opens it, and it always ends by itself.

```
opengate trust all --for 1h|1d|1w|<span> [--critical]   # operator terminal only
opengate trust off                                      # ends it now (only tightens: anyone may run it)
opengate trust status [--json]
```

- **Span.** `--for` is required: `1h`, `1d`, `1w`, or any whole `m`/`h`/`d`/`w` span from 1 minute up to `approvals.standingMax` (default 7 days). A span over the cap opens nothing.
- **What it never covers — not configurable.** The class `governance` (the gate's own policy, package, hooks, ledger; opening trust-all itself) and every deny, including a shipped refusal that a policy softened into a question. `approvals.blanketExclude` does not apply to trust-all in either direction. As with every standing approval, an ask raised by injection taint or a judge escalation, a team-routed ask and a `via:"none"` scope are never covered.
- **Critical classes are the operator's choice.** Without `--critical`, asks of class `destructive`, `database` and `deploy` still ask. With `--critical` they pass too; the CLI and the phone card say so in a warning.
- **People only.** `trust all` refuses an agent identity and anything without a terminal (exit 2, nothing written), and the gate asks about the command text when an agent types it (a governance verb). On the phone, the operator writes `güven` (or `/trust`, `her şeye onay`) to the bot and gets a signed card: `1 saat · 1 gün · 1 hafta`, `Kritikler dahil`, `Vazgeç`. "Kritikler dahil" decides nothing: it swaps the card for the red one (a 🔴 warning in the text and on every span button, each carrying a different signed code). Only a span button opens the mode. The card lives 10 minutes and is spent by its first open or cancel; its buttons have their own MAC domain (no approval surface reads one as an approve) and only the primary chat — and, with `OPENGATE_TG_USERS`, only a listed user — can press them.
- **Visible.** `opengate trust status`, `opengate statusline` (one line of the modes in force), `opengate grants` (`TRUST-ALL`), and `opengate doctor` (a `!!` warning while it is on). While the Telegram chat loop runs, the phone gets a digest every hour in which something passed (tool and agent counts, never a command's text), a warning 10 minutes before the end, and a closing summary when it ended.
- **Ending it.** `opengate trust off`; the signed `Kapat` button under the opened card, every digest and the warning; `güven kapat` in the chat; `opengate revoke --all`; and incident mode — an operator `halt` revokes it (at the `halt` command, on the first gate call that sees the halt, or on the chat loop's next pass), and it does not come back at `resume`. The gate reads the ledger on every ask, so the very next call asks again. Switching the blanket off in policy (`approvals.blanket: false` or `approvals.standing: false`) suspends it for as long as that holds.
- **Receipts.** `StandingGrantCreated|Used|Revoked|Refused` with `kind: "all"` (each `StandingGrantUsed` carries the class of the ask that passed); every pass is also a `GateDecision` with `approver.via: "trust-all"`; `TrustCardIssued|Closed|Refused` for the phone card; `TrustAllNotice` for each digest, warning and summary.

## The two clocks (why `doctor` says "pending shorter than ttl")

```
agent asks ──────── REQUEST window (approvals.pending, default 30m) ──────▶ expires if unanswered
                    you approve here ─┐
                                      └── USE window (approvals.ttl, default 2m, max 30m) ──▶ identical call passes once
```

- `approvals.pending` starts when the agent asks. `approvals.ttl` starts when you approve. They never add up, and raising one does not move the other.
- `ttl: 30m` with the default `pending` is a legitimate setting (a long use window after a quick answer), but it is a common misreading: requests are NOT open for 30 minutes. `doctor` flags it so you choose on purpose; set `approvals.pending` as well if you want slow answers (up to 60m).

## Hermes

Hermes has no dialog to wait in. With deferred approval, the gate returns an immediate block plus an approve command. Two clocks run: the **request window** (from the ask until someone answers; default 30 minutes — an expired request's phone message keeps a "Yeniden iste" button that re-asks the identical call — `approvals.pending` in the home policy or `OPENGATE_DEFERRED_PENDING_S`) and the **use window** (from the approval until the identical call is retried; default 2 minutes, `approvals.ttl` or `OPENGATE_DEFERRED_USE_S`). Raising `approvals.ttl` to `30m` does not lengthen the request window: a request nobody answered within 10 minutes expires and the agent has to ask again. `OPENGATE_DEFERRED_WAIT_S` (default 0) is how long the hook may wait in place. The block message names both windows. See [environment variables](../reference/env-vars.md).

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
