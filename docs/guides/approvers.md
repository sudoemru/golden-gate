# A second approver: another phone, Slack, Discord

An approval can go to more than one place. The rule is the same for all of them: **first answer wins, every answer is a receipt, silence is a deny.** A channel carries the question out and, at most, a way back the ledger can check — it never decides anything itself.

## Second Telegram chat (works today)

Same bot, another chat (your other phone, a partner, a small group):

```
export OPENGATE_TG_CHAT2=<chat id>          # or: opengate secret set OPENGATE_TG_CHAT2
export OPENGATE_TG_USERS=111,222            # optional: only these Telegram user ids may press (applies to both chats)
```

- Every ask is sent to both chats with the same signed buttons. A press from either chat decides; the other message is edited to *"Approved (Alice, second chat)"* and loses its buttons.
- **If the second chat is a group, set `OPENGATE_TG_USERS`**: without it any member of either chat who can press a button can approve (the user list is shared by both chats).
- The second chat is **approve/deny only**: it cannot talk to the brain (`yardım`, questions) — the chat loop ignores its text.
- A press from any chat that is neither of the two, or from a user not on `OPENGATE_TG_USERS`, decides nothing and leaves an `ApprovalCallbackRefused` receipt.
- If the second chat fails (bot blocked, wrong id) the first still gets the ask; the failure is an `ApprovalChannelFailed` receipt, and `opengate doctor` is unchanged.
- Scoped approvers (`policy.approvers[].to`) keep their own chat: `OPENGATE_TG_CHAT2` is **not** added to them.
- Receipts: `ApprovalRequested {channels:["telegram:primary","telegram:second"]}`, then `ApprovalDecision {via:"telegram", chat:"second", from:<telegram user id>}`.

In "direct mode" (no `opengate telegram chat` loop running) the approver polls `getUpdates` itself and now *also* writes the request and the answer to the ledger, so the live panel (`opengate live`) can show and answer the same ask. Whichever surface answers first wins; the Telegram messages are closed either way.

## Slack and Discord (notify + one-time link)

```
export OPENGATE_SLACK_WEBHOOK=https://hooks.slack.com/services/T…/B…/…
export OPENGATE_DISCORD_WEBHOOK=https://discord.com/api/webhooks/…/…
```

An **incoming webhook can post a message but cannot receive a button press**, so these channels are notify-only plus a way back:

- with the one-time approval page on (`opengate approve-web url <https://…>` then `opengate approve-web serve`; see `docs/telefon-onayi.md`) the message carries the one-time `/a/<token>` link — command-hash check, TOTP for Approve, 5-failure lockout, spent after one answer;
- without it the message says `opengate approve <id8>` and nothing else — it is a heads-up for a second person, who then answers in the terminal.

**Whoever can read the Slack/Discord channel can open the one-time link and approve** (the link carries no identity): use a private channel and set a TOTP (`opengate approve-web totp setup`) so the link also asks for a code.

Only the vendors' own hosts are accepted (`hooks.slack.com/services/…`, `discord.com/api/webhooks/…`, https, no port or credentials in the URL), so a mistyped or hostile value cannot turn the gate into an SSRF. A bad value is skipped and reported, never thrown into the gate. Discord's message is edited to the outcome when the ask is answered; a Slack webhook cannot edit, but its link is spent. `@everyone` cannot be triggered from a command line (`allowed_mentions: none`). The text is redacted like Telegram's.

## Interface (to add another channel)

`src/approval-channels.ts`:

```ts
interface ApprovalChannel {
  readonly id: string;                                   // "slack", "discord", …
  send(req: { nonce; expiresAt; cmdHash; text; linkUrl? }): Promise<{ channel; ref? } | null>;
  close(handle, outcome: { status: "approve"|"deny"|"expired"; via? }): Promise<void>;
}
```

Pass it as `telegramApprover(env, { channels: [...] })`. The approver calls `send` for each after the Telegram message, records `ApprovalChannelSent` / `ApprovalChannelFailed`, waits for the first `ApprovalDecision` for the nonce, then `close`s every handle.

## Design: interactive Slack / Discord buttons (not built)

Real buttons need a public HTTPS endpoint that the platform calls, which is a bigger exposure than anything above, so it is a separate decision:

1. Slack app with Interactivity, or a Discord application with an Interactions endpoint, pointing at a small route on the approval web server (`src/approval-web.ts` already serves `/a/<token>` only; this would add `/slack/interact`, `/discord/interact`).
2. The route **must** verify the platform's signature first — Slack `X-Slack-Signature` (HMAC-SHA256 of `v0:timestamp:body` with the signing secret, 5-minute window), Discord `X-Signature-Ed25519` (Ed25519 over `timestamp+body` with the application public key).
3. The button value is the same `og2:` callback string (`signCallback`), so the existing `verifyCallback` binds nonce + decision + command hash + expiry; a Slack user allowlist (`OPENGATE_SLACK_USERS`) plays the role of `OPENGATE_TG_USERS`.
4. The handler calls the same `recordDecision` and edits the message. Nothing else changes in the gate.

The panel's `POST /api/decide` already is this shape (signed string in, `verifyCallback`, TOTP, lockout), which is why the design is a small step rather than a new trust path.
