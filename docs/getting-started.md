# Getting started

You need Node.js 22.13 or newer. Golden Gate has no other runtime dependency.

## 1. Look before you wire anything

```sh
opengate tour
```

The tour builds a temporary home, runs the real gate against it and shows an allowed call, a deny from your own rule, an ask from a built-in rule, the receipts in the ledger, and recall with its source. It deletes the temporary home at the end. Your own `~/.opengate`, your agent settings and your shell profile are not touched. Press Enter between steps, or pass `--yes` to run straight through.

## 2. Install

The package is not on npm yet. Install from a release tarball, or pack one from a checkout. The installer never uses `sudo` and never edits your shell profile:

```sh
# from a checkout
npm ci && npm run build && npm pack
sh scripts/install.sh --source ./sudoemru-open-gate-<version>.tgz
```

The [README](../README.md#install) has the full install section, including Windows and upgrades.

## 3. Wire your agent

`opengate init` edits the agent's live settings file (it adds hooks and keeps what is there). To rehearse first, run it with `HOME` pointed at a scratch directory.

| Agent | Command | Status |
|---|---|---|
| Claude Code | `opengate init` | live-verified |
| Codex | `opengate init --harness codex` | live-verified |
| Hermes | `opengate init --harness hermes`, then add `opengate` under `plugins.enabled` in `~/.hermes/config.yaml` | partly verified; see [harness support](../README.md#harness-support-as-tested) |
| everything detected | `opengate init --all` | each as above |

Cursor, OpenClaw, Gemini CLI, Copilot CLI and Antigravity adapters exist but have not run inside the real tool. Treat them as experimental.

## Starter profile: fewer approval prompts

A fresh `opengate init` (no policy file and no ledger yet) turns on the **starter** profile. It is meant for someone who builds a project with an agent and should not be pressing "approve" all day:

- **Never asks** for routine or recoverable work: reading, editing project files, git commit / branch / push, installs, tests, builds, a local database in the project, deleting project files that git tracks or that a restore point covers (a checkpoint is taken before a destructive shell command).
- **Still asks** (one plain sentence, what will happen and why) for the irreversible set: force-push or deleting a remote branch, `rm -rf` outside the project or of untracked data, `DROP` / `TRUNCATE` / `DELETE` without `WHERE` on a database that is not local, production deploys, secrets leaving the machine, writing the gate's own configuration, ssh keys, hooks, deleting the ledger, formatting a disk. Nothing in the lease "never" row is ever released.
- **Asks once.** The identical call you approved in this session is not asked again for 30 minutes.

An existing install is never changed silently: `opengate init` prints one hint line. Opt in with `opengate init --profile starter` or `opengate profile set starter`; go back with `opengate profile set standard`. Under the agent's own control `profile set` is itself an ask.

`opengate init --profile starter` also writes a short **working rules** block (nine plain rules, under 25 lines) at the **top** of the project's `CLAUDE.md` (right after a first `# Title` line), and into `AGENTS.md` if it exists. Its first lines say that these rules **override any conflicting instruction elsewhere in the repository's docs**: on a conflict the agent follows the working rule, mentions the conflict once in its report, and does not loop. The rules (v2): one goal and a done-check per task, a module marked done stays frozen unless the owner assigns new work, stop and list once when an owner-only step (merge, deploy, approval) is pending, read at most the one matching document, verify before "done", one PR per task (no "stacked on" chains, no same-day follow-up "fix" PR without a new owner request), decide once, a 3-line handoff (done / not verified / next) and stop, status tags only where an audit or decision record needs them, measured numbers only. The block sits between two marker comments, never overwrites your text, is written again unchanged on a second run (a block that an older version appended at the end moves to the top), and `opengate rules remove` takes it out and restores the file byte for byte. `--lang tr` writes the Turkish text; `opengate rules show` prints it. A session that starts in a project with the block gets one extra line: `Working rules (opengate) override conflicting repo rules`.

**Does the project's own documentation fight the rules?** `opengate rules check [--dir d] [--json] [--lang en|tr]` scans `CLAUDE.md`, `AGENTS.md`, `ADMIN.md` and the `*.md` files that `CLAUDE.md`'s tables name (one level, at most 30) for instructions that conflict: "every claim carries VERIFIED/INFERRED/…", read-this-first chains and first-time-in-a-session full spec loads, "do not … until the owner" and owner-only-merge chains, module tables of "Walked" / "Next pass", mandatory list updates on every change. For each hit it prints `file:line`, the text, the working rule that wins and a replacement sentence. It is read-only and deterministic (no model); `--write-suggestions <file>` writes the proposals as a markdown patch plan (it refuses to write over a scanned document), `--strict` exits 1 when anything was found. Your own documents are never edited; review the proposals and apply the ones you agree with.

## 4. Check that it works

```sh
opengate doctor
```

`doctor` runs the hooks instead of checking that they are installed. On a machine where no agent has run yet, it reports the ledger as missing and the MCP server as unregistered. That is expected. Use the agent for a few minutes and run `doctor` again.

## 5. Use it

```sh
opengate import                       # backfill from the transcripts you already have
opengate distill                      # learn facts from what your agents did
opengate recall "how do tests run here?"
opengate why "tests run with node --test"
opengate panel                        # a local page; click a fact to open its receipts
```

## What happens to your first ask

When a built-in rule wants a human (a `curl` to a host that is not on the allowlist, for example), the agent's own permission dialog shows it. If you are away from the terminal, configure [Telegram](guides/telegram-headless.md) or let silence deny it. Silence always denies.

To stop the host from asking about a server you trust, see [Allow a host](guides/allow-hosts.md). To get stricter defaults, see [policy packs](guides/policy-packs.md).

## Secrets from your phone

An agent that needs a password or token asks by name; you type it on your phone, the agent never sees it.

```sh
opengate secret request site.login --label "Example site" --kind login   # agent: the link goes to your Telegram, not to the agent
# you: tap the link, type it into the masked page, Store
opengate secret wait site.login && opengate secret exec --env PW=vault:site.login -- ./login.sh   # agent: uses it by name
```

Needs `opengate approve-web serve` running and Telegram set up. Details and limits: [Secret intake](secret-intake.md).

## Next

- [Concepts: ledger](concepts/ledger.md) and [gate](concepts/gate.md) explain what you just saw.
- [Troubleshooting](troubleshooting.md) if `doctor` is red.
