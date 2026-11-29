# The live panel

`opengate live` is a small page for the question *"what are my agents doing right now, and is anything waiting for me?"* It is separate from `opengate panel` (the full readout station): fewer things, phone-sized, and it can answer an approval.

```
opengate live                 # random token, 127.0.0.1:4713
opengate live --port 5000
opengate live --presence      # also route auto-mode asks here while the page is open
```

It prints a URL like `http://127.0.0.1:4713/?t=<48 hex>`. The token is new for every run and dies with it.

## What is on it

| Section | Source | Notes |
|---|---|---|
| Waiting for you | `ApprovalRequested` rows with no `ApprovalDecision`, **any channel** (Telegram, panel, Hermes-deferred, web) | Approve once / Deny. Team asks show read-only. |
| Gated calls (live) | SSE tail of `GateDecision` + the approval events | Filter allow / ask / deny. Reconnects resume from `Last-Event-ID`. |
| Recent denials & asks | the newest 2000 gate decisions, non-allow only | Shows the reason and the rule. |
| Gate coverage · 7 days | the same measure as `opengate doctor` | Share of tool calls that had a gate decision, per agent. Cached 5 min. |
| Restore points | checkpoints taken before destructive shell commands | Read-only: restoring stays `opengate checkpoint restore <id> --yes`. |

## Approve / Deny is the Telegram path, not a lighter one

Each pending request carries two **signed callback strings** — the exact `og2:<nonce>:y|n:<mac>` a Telegram button carries (`src/approval-sign.ts`): an HMAC over *nonce + decision + command hash + expiry*, keyed with `~/.opengate/approval-secret`. `POST /api/decide` verifies it against the ledger's own record:

- a button for request A cannot answer B; a Deny cannot be edited into an Approve; a forged or stale string decides nothing and leaves an `ApprovalCallbackRefused` receipt;
- a decided or expired request is not live — a replay gets 409;
- **Approve needs a second factor the URL token cannot give** (Deny never does): your TOTP code if you set one (`opengate approve-web totp setup`; wrong codes count toward the same lockout as the web page, 5), otherwise a 6-digit **pairing code that `opengate live` sends to your Telegram chat when it starts** (never printed, never in the URL or ledger; 5 wrong tries lock Approve until restart). With neither TOTP nor Telegram, Approve is off in the panel (Deny works) and you answer elsewhere. Why: your agent runs as the same Unix user and can find a token (browser history, a terminal log); it must not be able to approve its own ask with it;
- `opengate live` itself refuses an agent session or a non-terminal start, and the gate asks when an agent types it;
- team asks are not answerable here — they need your device key; use Telegram or `opengate approve <id>`;
- two surfaces answering in the same instant: the earliest `ApprovalDecision` row is the verdict, the other gets "someone answered first".

The panel adds a bearer token and the second factor above. Anyone holding the URL can read the stream and Deny, but cannot Approve without the code — keep the port private anyway (below).

Answers are recorded as `ApprovalDecision {via:"live"}`. The gate that is waiting (Telegram approver, panel approver) picks the earliest decision for its nonce, closes its Telegram message(s) ("Approved (panel)"), and the call proceeds exactly as with any other channel.

`--presence` is opt-in: with it, while a browser is attached, an `ask` in `auto`/`bypassPermissions` mode (where the harness shows no dialog and the ask would otherwise be a silent deny) is routed to the panel approver. Without it the panel only *shows and answers* asks that another channel already raised.

## Using it from a phone: ssh tunnel only

The server binds `127.0.0.1` and nothing else — there is no `--host` option. Do not put it behind a reverse proxy or a public tunnel. From the phone (Termius, Blink, a laptop):

```
ssh -N -L 4713:127.0.0.1:4713 you@your-machine
# then open, on the phone:  http://127.0.0.1:4713/?t=<token from the command>
```

(`localhost:<any local port>` works too: the server accepts any loopback `Host`.) With the tunnel closed, the page is simply not reachable. The token is in the URL because `EventSource` cannot send headers; it never leaves the tunnel, and it is not written to the ledger or any log.

What is enforced regardless of the tunnel:

- token required on every request (constant-time compare); writes need it in a **header**, JSON content type, and a same-origin `Origin`;
- `Host` must be a loopback name (DNS-rebinding), `421` otherwise;
- CSP `default-src 'none'` — no external asset, no font, no CDN; every value is inserted with `textContent`, never as markup;
- summaries and reasons are redacted again on the way out; sealed payloads show as `(sealed)`;
- at most 16 open streams; a stalled client is skipped, not buffered.

## Cost (measured)

`node scripts/live-bench.mjs 10000 10 20 3` builds a 10 000-event ledger in a temp home, starts the server as its own process and appends 20 gate decisions/s for 10 s to 3 connected clients. See the numbers in the PR report; the shape: ~115 MB RSS (the same as `opengate panel` — it loads the CLI's modules), ≈0.4 % CPU idle, ≈1 % under load, SSE latency bounded by the 250 ms tail poll (p50 ≈ 125 ms, p95 ≈ 240 ms). The tail poller runs only while a browser is attached. Coverage is the one expensive query (≈1 s on a 95 k-event ledger); it has its own endpoint and a 5-minute cache so it never rides on the 3-second page poll.

## Not in this version

- a hosted/remote panel — by design this is a local tool; the tunnel is the remote story;
- starting or stopping agents, and restoring checkpoints from the page;
- per-member roles in the page (team asks stay on Telegram/terminal).
