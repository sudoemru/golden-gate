# Troubleshooting

Start with `opengate doctor`. It runs the hooks, so a green line means the thing worked, not just that a file exists. `opengate diagnostics` writes one local, redacted file you can attach to an issue.

## The agent says a call was blocked and to run `opengate approve <id>`

That is an `ask` with nobody to answer it in the dialog, usually because the host is in `auto` or `bypassPermissions` mode, or the agent is Hermes. Two rules decide what happens next:

- **The identical-call rule.** Approving lets one identical call pass, once. The agent must retry the exact same command. A different flag, a different path, a reformatted command or a prefix such as `opengate search …;` in front of it is a new ask with a new id. The same command from another directory is too.
- **The two-minute window.** The retry has to arrive within about two minutes of the approval. After that the approval has expired and the call asks again. An ask nobody answered for 30 minutes (`approvals.pending`) expires the same way: the identical retry gets a fresh id.

In Claude Code's `auto` or `bypassPermissions` mode the block message carries a four-digit code: reply `onay <code>` in that same session, and one identical retry is allowed, once. From a terminal you can approve with `opengate approve <id>`, or watch and answer with `opengate approvals --watch`. If nobody answers, the call stays denied. That is the design.

To stop being asked about a host you trust, see [Allow a host](guides/allow-hosts.md).

## Gate timeouts

Three different timeouts get confused:

- **A rule pattern ran away.** Patterns that someone else wrote are evaluated in a worker under an 8-second deadline. When one blows it, the call is denied and the receipt says the evaluation timed out and was denied to stay closed. Find the pattern with `opengate policy`, fix its regex. `OPENGATE_DECIDE_DEADLINE_MS` can shorten the deadline (to reproduce the problem faster); it cannot lengthen it.
- **The host's hook timeout.** Each harness gives the hook a time limit, and a Claude Code PreToolUse timeout (600 seconds) fails open. So the gate sets a hard deadline of its own, 120 seconds, and decides before the host can give up: when it is reached, the call is denied. If a slow keychain or a slow disk eats the time, `opengate latency` shows what each hook costs.
- **An approval nobody answered.** After the window the ask is a deny. Check `opengate approvals --channels` to see which channels are live.

A gate that times out denies. It does not fall through to allow.

## Telegram 409 conflict

`opengate telegram check` or `opengate doctor` reports `409`: another process is polling the same bot token. Usually that is the Hermes gateway, or a second copy of `opengate telegram chat`. Telegram allows one `getUpdates` consumer per token. Create a bot just for Golden Gate (@BotFather, `/newbot`) and put its token in `OPENGATE_TG_TOKEN`. Messages still arrive in the meantime, but button presses do not. A webhook set on the bot causes the same symptom: delete it or use a separate bot. `unauthorized` means the token was rejected: set it again.

Full setup: [Telegram approvals on a headless server](guides/telegram-headless.md).

## "no keychain available"

`opengate secret set` or `opengate telegram setup` refuses on a server without a keychain. Options, best first:

1. Put the values in the environment of the gate and the chat loop (`OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT`). No `setup` needed.
2. Set `OPENGATE_VAULT_PASSPHRASE` (12+ characters) to use the encrypted-file vault.
3. Install libsecret, gnome-keyring and `dbus-user-session` and run everything in one D-Bus session.

Details are in the [Telegram guide](guides/telegram-headless.md#3-if-you-would-rather-not-keep-tokens-in-the-environment).

## Tests fail with `require is not defined` (ESM/CJS and TMPDIR)

If you work on Golden Gate itself: the test suite writes small fake-agent scripts into a temp directory. Node decides whether such an extensionless or `.js` file is ESM or CommonJS from the nearest `package.json` above it. When `TMPDIR` points inside a `"type": "module"` project, the scripts were treated as ESM and `require` was undefined. The helper `fakeBin` now writes a `package.json` with `{"type":"commonjs"}` next to every fake script, so the tests pass whatever `TMPDIR` is. If you see this in a different test, add the same pin where that test creates its scripts, or point `TMPDIR` outside the project.

## `doctor` says the ledger is missing, or everything reads empty

On a machine that has never run an agent, `import` says "No transcripts", `doctor` reports the ledger missing and the MCP server unregistered, and `recall`, `search`, `waste` and `coach` have nothing to say. That is normal. Use your agent for a few minutes, then run `doctor` again.

## `init` changed my settings and I want to look first

`opengate init` edits the live settings file, adding hooks and keeping what is there. To rehearse, run it with `HOME` pointed at a scratch directory. `opengate tour` shows the gate without touching anything.

## A node warning appears on every command

On Node versions where `node:sqlite` is still marked experimental, the wired hooks run with `--disable-warning` and a command you type drops that one notice itself. If you see it, you are likely running an older Node; upgrade to 22.13 or newer.

## The ledger says the chain is broken

`opengate verify` names the first event whose hash does not match. Compare against an anchor (`opengate verify --anchor`) or a backup drill (`opengate backup verify`). A break means the file was edited, truncated or corrupted. It does not tell you which.

## Everything is denied

Check `opengate halt status`. A halt denies every tool call except project reads until `opengate resume`. A `halt.json` the gate cannot read counts as a halt.
