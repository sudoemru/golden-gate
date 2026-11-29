# Slack and Discord approval bridges

Interactive Approve / Deny buttons in a Slack or Discord channel, built on the Telegram design. **Off by default**: nothing happens until a bot token and a channel are set.

## What is the same as Telegram

- The button carries the same signed `og2:` string (HMAC over request nonce, command hash, expiry and decision, keyed with the local `approval-secret`). A button for request A cannot answer B; approve cannot be turned into deny.
- The answer is checked against the **ledger's** record of the request, not against anything the click supplies. Expired = refused. Answered = refused (spent once; the earliest `ApprovalDecision` row wins a race).
- Every refused press leaves an `ApprovalCallbackRefused` receipt and changes no decision. Team asks are not answerable here (they need the device key).
- Silence is a deny.

## What is stricter

- **Owner-only by user id.** `OPENGATE_SLACK_USERS` / `OPENGATE_DISCORD_USERS` (comma-separated platform user ids) must be set; an empty list answers nothing (Telegram's chat id alone authorises, but a Slack/Discord channel is usually shared). The press must also come from the configured channel.
- **The platform's own signature is verified first**: Slack's signing secret (`v0` HMAC, 5-minute window) and Discord's Ed25519 key, before a byte of the body is parsed.
- **Tokens only from the environment or the OS keychain** (`vault:NAME`). They are sent only in the `Authorization` header and scrubbed from every error; they never reach the ledger, a log, `bridge status` or the panel.

## Setup

| | Slack | Discord |
|---|---|---|
| bot token | `OPENGATE_SLACK_BOT_TOKEN` | `OPENGATE_DISCORD_BOT_TOKEN` |
| channel id | `OPENGATE_SLACK_CHANNEL` | `OPENGATE_DISCORD_CHANNEL` |
| owner ids | `OPENGATE_SLACK_USERS` | `OPENGATE_DISCORD_USERS` |
| request verification | `OPENGATE_SLACK_SIGNING_SECRET` | `OPENGATE_DISCORD_PUBLIC_KEY` (hex, public) |
| endpoint | Interactivity Request URL `https://<host>/slack/interact` | Interactions Endpoint URL `https://<host>/discord/interact` |

```
opengate bridge status      # which platforms are configured (names only)
opengate bridge serve       # 127.0.0.1:4715; front it with HTTPS (tunnel or reverse proxy)
opengate bridge serve --socket   # no listener, no public HTTPS: see "Socket mode" below
```

Slack scopes: `chat:write`. Discord: a bot in the channel with *Send Messages*.

## How a request travels

1. The gate records the ask; the notifier posts the question to every configured channel (Hermes' deferred path and the Telegram approver both do).
2. Buttons are included **only while `bridge serve` is alive** (a heartbeat file, 90 s); otherwise the message carries `opengate approve <id>` instead — a button to a dead endpoint would be worse than none.
3. A press reaches `bridge serve`, which verifies the platform signature, the owner id, the channel, the MAC and the ledger state, then appends the `ApprovalDecision` (`via: slack|discord`) and closes the message. If the ask is answered elsewhere or expires, `bridge serve` edits the message ("answered by …" / "expired").

The existing incoming-webhook channels (`OPENGATE_SLACK_WEBHOOK`, `OPENGATE_DISCORD_WEBHOOK`) still work as notify-and-link only.

## Socket mode: no public HTTPS

`opengate bridge serve --socket` (default off) dials **out** over a WebSocket instead of listening: no port is opened, no tunnel, no reverse proxy, no HTTPS address. It uses Node's built-in WebSocket client (Node 22.13 or newer), no extra dependency.

| | Slack (Socket Mode) | Discord (Gateway) |
|---|---|---|
| extra setting | `OPENGATE_SLACK_APP_TOKEN` (app-level token with `connections:write`) | none (the bot token is enough) |
| app setting | turn on **Socket Mode** and **Interactivity**; leave the Request URL empty | none (button presses arrive as `INTERACTION_CREATE`; leave the Interactions Endpoint URL empty) |
| not needed | `OPENGATE_SLACK_SIGNING_SECRET` | `OPENGATE_DISCORD_PUBLIC_KEY` |

```
opengate bridge serve --socket
```

How it behaves:

- **Slack**: `apps.connections.open` with the app-level token returns a one-time `wss://` URL; every envelope is acknowledged at once; a `disconnect` message (for example `refresh_requested`) opens a fresh connection; failures reconnect with exponential backoff and jitter (1 s up to 60 s). A refused app token stops the bridge instead of retrying.
- **Discord**: `/gateway/bot` gives the URL; the bridge answers HELLO, sends IDENTIFY, heartbeats (the first one jittered, as Discord asks), and resumes with the session id and last sequence after a RECONNECT, a missed heartbeat acknowledgement or a dropped connection. A fatal close code (4004 bad token, 4010–4014 shard, version or intents) stops it. The answer to a press is POSTed to the interaction callback, which also updates the message.
- **The same checks as the HTTPS path.** A press from either socket goes through the same code (`handleSlackPayload`, `discordReply`, `answerSigned`): owner user id **and** configured channel, the signed `og2:` button bound to nonce, command hash, expiry and decision, TTL, spent once, team asks refused. The platform signature of the HTTPS route does not exist here; the connection is the authentication (the one-time URL, or the bot token in IDENTIFY).
- **Buttons are offered only while a connection is ready.** The liveness file is stamped when Slack says hello or Discord says READY/RESUMED, and not while the bridge is reconnecting.
- **Tokens** come from the environment or the keychain only, are sent in an `Authorization` header or the IDENTIFY frame, and never reach a log line, the ledger or an error (everything passes through the same scrubber). A WebSocket URL that is not `wss://` is refused.
- Without `--socket` nothing changes: the HTTPS endpoints above stay as they were. `--socket` and the HTTPS mode are alternatives for one process; run one or the other.

## Limits

Tested against a local WebSocket server only, not against the real Slack or Discord services. The Discord bridge asks for no gateway intents (button presses do not need any), so it cannot read messages and does not.

