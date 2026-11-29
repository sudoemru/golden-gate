# The web panel (`opengate panel serve`)

A local, read-only browser view of what your agents are doing and what the gate decided. Zero dependencies (Node's built-in `http` and server-sent events), nothing loaded from anywhere else, no telemetry.

```
opengate panel serve [--port 4714] [--host 127.0.0.1] [--share] [--allow-host name] [--secure-cookies]
```

| Page | What it shows |
|---|---|
| **Overview** | Hash-chain status (re-verified at most every 5 min), gate coverage per agent (7 d), allow/ask/deny counts, pending approvals, running fleet steps, whether a second factor is set. |
| **War Room** | One lane per agent: tool calls, gate decisions, approvals, handoffs and workflow steps as they happen (SSE, resumes from `Last-Event-ID`). Pending asks pinned on top. |
| **Approvals** | What waits (id, command, reason, time left), **which secure channel answers it**, the last answers, and the sealed-resume states. Read-only. |
| **Memory** | Facts with a *why* button that lists the receipts behind them; decisions, notes, todos, goals. |
| **Fleet** | Delegated work in lanes (`todo --run --lanes`, handoffs): status, duration, outcome, tokens/cost, gate counts, receipt ids. |
| **Friction** | Failing tools, retries, the 24 h digest and the coach's measured suggestions (never auto-applied). |
| **Team** | Roster and roles from the team hub's last sync, pending team asks, signed-bundle roster. |

## Approving from the panel (opt-in, OFF by default)

Out of the box the panel cannot answer anything. To turn the approve path on you do three things yourself, in your own terminal:

1. Put `"approvals": { "panel": true }` in `~/.opengate/policy.json` (home policy only; only the literal `true` counts; `doctor` flags a typo).
2. Start `opengate panel serve --approve` in a plain shell (not Claude Code's `!` prefix, not an agent). The command refuses to start for an agent session, with `--share`, or on a non-loopback bind.
3. The terminal prints an **approve token** (`XXXXX-XXXXX`, ~50 bits) once. It is in no URL, log, ledger row or API reply. Enter it on the Approvals page: that **spends** it and opens a 10-minute approve session (in memory, `HttpOnly; SameSite=Strict` cookie). Five wrong tokens lock the path until you restart the server.

Every answer then needs: the session cookie, the CSRF header (HMAC bound to your panel cookie), a same-origin `Origin`, a JSON body, and, if a TOTP is configured, a fresh TOTP code to approve (deny never needs one).

**It is the same decision, not a lighter one.** The server mints the signed callback (`og2:` HMAC over nonce + command hash + expiry, keyed by `approval-secret`) from the ledger's own record and verifies it against that record, exactly as Telegram's button and `opengate live` do. So what you approve is the stored call; the gate later spends the approval only for the identical call. Forged, stale, edited, team-signed (needs your device key) or already-answered requests are refused and receipted (`ApprovalCallbackRefused`); the first answer wins. The receipt is the usual `ApprovalDecision {nonce, decision, via}` row, with `via:"panel-web"`.

**Keeping the agent out** (tamper-evident, not tamper-proof; the agent is the same Unix user):
- the server will not start from an agent session (`agentRefusal`: no agent variable AND a real terminal);
- the token exists only on that terminal; the API never returns it;
- on Linux every approve request is checked at the socket: the process owning the client end of the TCP connection, and up to 8 ancestors, must carry no agent variable (`OPENGATE_AGENT`, `CLAUDECODE`, `CODEX_*`, …). An agent hit is a 403 + `ApprovalCallbackRefused {reason:"agent-peer"}`, even with a stolen cookie. If the peer cannot be resolved (not Linux, a root-owned sshd) the request is refused too (`peer-unknown`) unless you start with `--allow-unresolved-peer`;
- what remains: an agent that scrubs its environment, runs outside the process tree **and** reads the token off your terminal has beaten it. Treat this as an alarm, not a cage.

**Where asks are routed.** The gate sends an ask to the panel when the harness cannot show its own dialog and someone is watching: the Approvals page marks presence only while an approve session is unlocked and the page is open. In Claude Code, `auto`/`bypass` asks keep using the in-session `onay <code>` flow first (PR 4); the panel answers asks from other harnesses (Codex, Gemini, Cursor, …), away-mode asks, and any ask already waiting on Telegram/Slack/Discord/the one-time link (all channels share the same request, the first answer wins).

**Remote use: SSH tunnel only.** Never expose the port.
```
ssh -N -L 4714:127.0.0.1:4714 you@host      # on your laptop
# open the URL the server printed, with the same port
```
The ssh daemon's connection arrives from loopback; when sshd runs as root the peer is unresolvable, so start the server with `--allow-unresolved-peer` (an agent-carrying peer is still refused).

## What it can never do

- **Approve anything** (unless you opted in above — then only as described). There is no write endpoint: the server answers `GET` (plus one login `POST` in share mode); everything else is `405`. The Approvals page shows an 8-character id and the exact `opengate approve <id>` command, and names the channel (terminal, Telegram, Slack/Discord, one-time link, `opengate live`). Signed callbacks, full nonces, link hashes and command hashes never leave the machine.
- **Show a secret.** Every string passes `redact()`; sealed (`enc:`) payloads show as `(sealed)`.

## Network posture

- Default: binds `127.0.0.1`, `Host` must be a loopback name (DNS rebinding), a per-run token is swapped on the first visit for an `HttpOnly; SameSite=Strict` cookie and removed from the URL (history, `Referer`).
- A non-loopback `--host` is **refused** unless `--share` is on with a TOTP configured (`opengate approve-web totp setup`).
- CSP: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'` — one served script, no inline script/style/handler; the client builds DOM with `textContent` only. Also `nosniff`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`, `no-store`.

## Share mode (`--share`)

For showing the panel to someone else, read-only:

1. Requires a TOTP. Without one the command refuses to start.
2. Prints ONE link `/s/<128-bit token>` (15 min). Only the token's hash is held, in memory.
3. Opening it shows a code form; a valid TOTP code **spends the link** and starts a 30-minute session (in memory; dies with the process). A TOTP code cannot be reused. Five wrong answers burn the link.
4. The login form carries an HMAC CSRF token bound to the link; a foreign `Origin` is refused; the cookie is `SameSite=Strict`.
5. Every other `POST`/`PUT`/`PATCH`/`DELETE` is `405` — approvals stay on the secure channels.

Plain HTTP: put TLS in front (reverse proxy or tunnel), pass `--allow-host <public name>` and `--secure-cookies`. An agent session cannot start `--share`.

## Compared with `opengate live`

`opengate live` is the phone-sized approval surface (signed Approve/Deny, TOTP or pairing code). The web panel is the whole-picture view and has no approve button at all; the two share the redaction and the ledger, nothing else.

## Speed on a big ledger

The panel keeps the rows its cards need (gate decisions of the week, tool results and their decisions, approvals, workflow steps, handoffs) in memory and, per request, reads only the events above the last one it saw (`src/panel-cache.ts`). It checks `MAX(id)` on every call, so a new event shows up on the next request; a ledger whose top id went down is read again from scratch. The War Room walks the primary key from the newest event instead of the whole time window. Measure it yourself with `node scripts/panel-bench.mjs --events 100000 --runs 7` (headless Chromium via `PLAYWRIGHT_DIR`, seeded temp ledger, never `~/.opengate`).
