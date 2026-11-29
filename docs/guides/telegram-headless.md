# Telegram approvals on a headless Linux server

You want an `ask` to reach your phone when nobody is at the server. Two things usually get in the way: a Telegram `409 Conflict`, and a server with no keychain. This page handles both.

## 1. Use a bot of its own

Do not reuse another program's bot token (the Hermes gateway's, for example). Telegram allows one `getUpdates` consumer per token. The second one gets `409 Conflict`, and button presses never reach the gate.

1. Message @BotFather, send `/newbot`, keep the token.
2. Send `/start` to your new bot from your own account, then find your chat id.

## 2. Give the secrets to the process: environment variables (recommended)

```sh
export OPENGATE_TG_TOKEN='<BOT_TOKEN>'
export OPENGATE_TG_CHAT='<CHAT_ID>'
export OPENGATE_TG_USERS='<USER_ID>'    # optional: in a group chat, only these ids may press buttons
```

The gate and the chat loop must see these variables in **their own** environment. For a systemd unit, use `Environment=` or `EnvironmentFile=` (mode 0600). For Hermes, they must be in the environment Hermes was started with. Setting them in your interactive shell is not enough.

You do not need `opengate telegram setup` on this path.

## 3. If you would rather not keep tokens in the environment

`opengate telegram setup` and `opengate secret set` fail with "no keychain available" on a typical server. Two alternatives:

- **libsecret.** Install `libsecret-tools`, `gnome-keyring` and `dbus-user-session`, and run every `opengate` call, the gate included, inside the same D-Bus session (`dbus-run-session`). It works, and it is a lot of machinery on a server. Prefer the environment.
- **Encrypted file vault (opt-in).** With `OPENGATE_VAULT_PASSPHRASE` set (at least 12 characters), `opengate telegram setup` and `opengate secret set` write to `~/.opengate/vault/*.enc`, sealed with scrypt and AES-256-GCM. The passphrase still lives in the environment, so this is not stronger than the environment itself; it only keeps plaintext secrets out of backups. Lose the passphrase and the secrets are unreadable; set them again. A real keychain, when present, always wins.

## 4. Check it

```sh
opengate telegram check     # one non-consuming poll: is anyone else using this token?
opengate doctor             # look for approval:telegram
```

A conflict makes `doctor` red, with the fix.

## 5. Make the buttons work

Something must poll `getUpdates`: run `opengate telegram chat` in the foreground, or `opengate telegram service install` (macOS launchd). On Linux, run the foreground command under a systemd unit you write yourself. Without a poller the message still arrives with `opengate approve <id>` in the text; only the buttons stay silent. The one-time web link works in that case too.

## 6. Or skip Telegram: a one-time web link

```sh
opengate approve-web url https://gate.your-tailnet.ts.net   # the address your phone reaches (human only)
opengate approve-web totp setup                              # optional second factor
opengate approve-web serve                                   # 127.0.0.1:8787, serves only /a/<token>
```

The link opens a page showing the command, the reason and the time left, with Approve once and Deny. With TOTP on, approving asks for a six-digit code; denying does not. A link works once and dies at expiry; five wrong tries lock it. LAN access (`--host 0.0.0.0 --lan`) is refused without TOTP.

## Hermes timing

`OPENGATE_DEFERRED_PENDING_S` (default 600, range 30 to 3600) is how long a request stays answerable. `OPENGATE_DEFERRED_USE_S` (default 120, range 30 to 900) is how long after approval the identical call may pass. `OPENGATE_DEFERRED_WAIT_S` (default 0, at most 60) makes the gate wait in the hook for your answer; keep it low where the host has a hook timeout. Out-of-range values fall back to the default.

## Honest limits

Anyone who takes over your phone or Telegram account can press the buttons. TOTP protects only the web path. If that worries you, do not run the button loop; use the web link with TOTP. Tested against a local fake Bot API; live use is operator-verified on one host only (daily approvals since beta.8).

See also: [Approvals](../concepts/approvals.md), [Troubleshooting](../troubleshooting.md#telegram-409-conflict), and the Turkish original, `docs/telefon-onayi.md`.
