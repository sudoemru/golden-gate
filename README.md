# Golden Gate

Golden Gate (`opengate`) is an approval gate and a tamper-evident ledger for AI coding agents. It decides before a risky tool call runs, records every call in a hash-chained log on your own disk, and keeps a shared memory in which every fact cites the events it came from.

It is local, needs Node.js 22.13 or newer and nothing else, and fails closed: if the gate cannot establish that a risky call is approved, the call does not happen.

![The Golden Gate panel: gate decisions, the newest fact with its receipt, and the chain status](docs/img/panel.png)

*The local panel (`opengate panel`), showing the data `opengate tour` creates.*

## Try it first

```sh
opengate tour
```

A guided walkthrough in a throwaway directory. It shows an allowed call, a deny from your own rule, an ask from a built-in rule, the receipts in the ledger, and recall with its source, then deletes itself. It does not touch your `~/.opengate`, your agent settings or your shell profile.

## Quickstart

Install first (see [Install](#install); the package is not on npm yet, so you install from a release tarball). Then wire the agent you use:

**Not an expert? Use the starter profile.** A fresh `opengate init` asks far less: routine and recoverable work never asks, the irreversible set still does, and an approved call is not asked again for 30 minutes. `opengate init --profile starter` also writes a short, removable "working rules" block at the top of the project's `CLAUDE.md`; it overrides conflicting repo rules, and `opengate rules check` lists those conflicts with a suggested replacement. See [Getting started](docs/getting-started.md#starter-profile-fewer-approval-prompts) and [Working rules (versions)](docs/reference/working-rules.md) — v2 is current, v1 (beta.28) is kept there as a backup.

```sh
# Claude Code
opengate init                        # adds hooks; shows what it changes, keeps what is there
opengate doctor                      # runs the hooks, so green means it worked

# Codex
opengate init --harness codex
opengate doctor

# Hermes
opengate init --harness hermes       # writes the plugin; Hermes plugins are opt-in:
#   add `opengate` under plugins.enabled in ~/.hermes/config.yaml, then run doctor
```

`init` edits the agent's live settings. To rehearse, run it with `HOME` pointed at a scratch directory. Then use your agent for a few minutes:

```sh
opengate import                      # backfill from the transcripts you already have
opengate distill                     # learn facts from what your agents did
opengate recall "how do tests run here?"
opengate why "tests run with node --test"    # the events that fact came from
opengate panel                       # a local page on 127.0.0.1; click a fact to see its receipts
```

On a machine that has never run an agent, everything reads empty. That is normal; see [Troubleshooting](docs/troubleshooting.md).

## What it blocks

With no policy file at all, the built-in rules already ask before these. An ask goes to the agent's own permission dialog, to your phone if you set that up, or becomes a deny when nobody can answer:

| The agent tries | Default | Why |
|---|---|---|
| a recursive force delete | ask | irreversible |
| `git push --force` | ask | rewrites published history |
| `curl`, `wget`, `nc`, `ssh`, `scp` or `git push <URL>` to a host not on the allowlist | ask | exfiltration path |
| reading `.env` or `.mcp.json` content, or `direnv allow` | ask | secrets |
| `terraform apply`, `db push`, a docker delete | ask | changes shared infrastructure |
| `ls`, `git push origin`, `source .env`, `gh` writes | allow | ordinary work |

Stricter, when you opt in:

- A rule in `policy.json`, or a [policy pack](docs/guides/policy-packs.md), turns an ask into a deny.
- `"secrets": "lockdown"` denies any read of credential files through every file tool and shell reader.
- `opengate halt` denies every tool call except reading the project, on every synced device.
- `OPENGATE_OUTBOUND=strict` also asks about pushes, pull requests, POSTs and mail.

Add trusted hosts with [`allowHosts`](docs/guides/allow-hosts.md). Preview any policy change on your real history with `opengate gate replay --policy <file>`.

## Honest limits

- **Not a cage.** Your agent runs as you. Golden Gate is an alarm and a record: it stops accidents and unattended overreach, and makes tampering visible. It does not stop a determined process with your privileges. See the [security model](docs/security-model.md).
- **Two harnesses are verified live: Claude Code and Codex.** Hermes is partly verified. Cursor, OpenClaw, Gemini CLI, Copilot CLI, Antigravity and ACP editors have adapters that pass contract tests but have not run inside the real tool. See [harness support](#harness-support-as-tested).
- **An ask needs a human.** Unattended, with nobody to answer, it is a deny. Silence never approves.
- **It sees hooked tool calls only.** Not what a script does after a call is allowed, and not an MCP server's own behavior unless you route it through `opengate mcp-proxy`.
- **No money claim.** Whether shared memory improves an agent's work has not been measured. What is checkable today is the record and the gate's decisions. Every measured number in this README links to [docs/measurement.md](docs/measurement.md).
- **Pre-release.** Not on npm. `install.ps1` has not been run on a real Windows machine. Device sync is a preview. Telegram approvals and the `/secret` intake are **operator-verified on one host**: the owner has used live Telegram approvals daily on the machine that runs this project's own agents since beta.8, and used the `/secret` intake live on 10 November 2026. That is one operator on one host, not an independent or multi-host verification; the local fake Bot API remains the regression test.

## Documentation

[Getting started](docs/getting-started.md) · [Concepts](docs/concepts/ledger.md) (ledger, brain, gate, approvals, sync, halt, lockdown, team) · [How-to guides](docs/guides/telegram-headless.md) · [CLI reference](docs/reference/cli.md) · [MCP tools](docs/reference/mcp-tools.md) · [Policy schema](docs/reference/policy.md) · [Environment variables](docs/reference/env-vars.md) · [Troubleshooting](docs/troubleshooting.md) · [FAQ](docs/faq.md) · [Security model](docs/security-model.md) · Türkçe: [docs/tr/index.md](docs/tr/index.md)

Render it as a small static site with `npm run docs:build` (output in `docs-site/`, no dependencies).

The rest of this file is the long form: install details, what each part does, and the notes that predate the docs site.

## Install


Needs Node.js 22.13 or newer. The installer (`scripts/install.sh` for macOS/Linux,
`scripts/install.ps1` for Windows) checks Node, verifies the tarball's sha256, installs
with `npm install -g --prefix <folder you own>` — **never sudo** — and prints the next
steps. It does not touch your agent configs, your shell profile or `~/.opengate`; you
run `opengate init` yourself, which shows what it will change.

**Once the repository is public and the package is on npm** (not the case today):

```sh
curl -fsSL https://github.com/<owner>/<repo>/releases/latest/download/install.sh -o install.sh
sh install.sh                       # npm i -g @sudoemru/open-gate@beta into your npm prefix
# or without the script:  npm install -g @sudoemru/open-gate@beta
```

**Today (pre-release; `package.json` has the current version).** From 0.9.0-beta.31 the package is on npm as `@sudoemru/open-gate` (`npm install -g @sudoemru/open-gate@beta`); earlier betas exist only as GitHub release tarballs. Install from a release tarball
(from the GitHub release, which also carries `SHA256SUMS` and `install.sh`) or one packed
from a checkout:

```sh
# from a checkout (Node 22.13+)
npm ci && npm run build && npm pack          # writes sudoemru-open-gate-<version>.tgz
sh scripts/install.sh --source ./sudoemru-open-gate-<version>.tgz

# or from a downloaded release (SHA256SUMS next to the tarball is picked up and checked)
sh install.sh --source ./sudoemru-open-gate-<version>.tgz
sh install.sh --source https://…/sudoemru-open-gate-<version>.tgz --sha256 <hex>   # a URL you can reach

sh install.sh --prefix "$HOME/.local"        # where to install (default: your writable npm prefix, else ~/.local)
sh install.sh --uninstall                    # removes the package; keeps ~/.opengate and hook entries
```

Re-running the installer with a newer tarball upgrades in place; with the same one it
reinstalls harmlessly. A checksum mismatch installs nothing. If `<prefix>/bin` is not on
your `PATH` the installer prints the `export` line instead of editing your profile.
Then: `opengate init`, `opengate doctor`.

Windows PowerShell, from the same checkout:

```powershell
npm ci; npm run build; npm pack
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Source .\open-gate-<version>.tgz
.\scripts\install.ps1 -Uninstall      # same switches: -Prefix, -Sha256, -Checksums, -Tag
```

`-ExecutionPolicy Bypass` applies to that one process only. The installer calls
`npm.cmd`, so it runs under any execution policy. **`install.ps1` has not been run on a
real Windows machine** (CI runs the tests, build and release battery on Windows, which is
not the same thing); `install.sh` is tested for real on Linux in a temp prefix
(`src/install-script.test.ts`). Maintainers: the release workflow template is
`docs/ci/release.yml`, the checklist `docs/yayin-kontrol-listesi.md`.

Golden Gate is the project; `opengate` is the command and `@sudoemru/open-gate` the npm
package name (it was `open-gate` up to 0.9.0-beta.30; npm refused that name as too similar to an existing package). Every command, path and environment variable below uses `opengate`.

## What it does, in detail

Coding agents start blind every session. The decision you made yesterday, the
file you already read, the thing that broke last time — gone. You explain it
again, or the agent rediscovers it.

Golden Gate records what your agents actually do to a hash-chained ledger on your
disk, distils the durable parts into a memory they share, and puts a gate in
front of the calls you would not want made without you.

- **Memory that carries its receipts** — `opengate why "<fact>"` prints the
  events a fact came from. A fact with no source *cannot be stored*: the write
  is refused inside the transaction. Memory that invents is worse than no
  memory, because the agent trusts it.
- **A gate, fail-closed** — `opengate gate` decides before a tool runs. If it
  cannot establish that a risky call is approved, the call does not happen,
  including when the gate itself crashes.
- **A record you can check** — every tool call in an append-only chain.
  `opengate verify` shows whether anybody rewrote history.
  `opengate history file <path> --restore <id>` can undo one recorded Edit,
  itself gated and receipted like any other write.
- **A window** — `opengate panel` serves a local page on 127.0.0.1 only,
  behind a per-run token. Click a fact, see the events behind it. It is not purely
  read-only: it can run a few receipted safe actions and approve or deny gate requests,
  and every such action lands in the ledger.
- **Local-first, zero dependencies** — `node:sqlite` and nothing else. Nothing
  to compile. Nothing phones home except one call: at most once a day it asks the npm
  registry (`registry.npmjs.org/@sudoemru%2fopen-gate`) — or, if npm has nothing yet, the GitHub releases
  of the project — which version is newest, and sends nothing from your machine. Turn it off with
  `OPENGATE_NO_UPDATE_CHECK=1` or `opengate update --check off`. The ledger leaves your disk only if you opt into
  device/team sync, and then only encrypted.

Keyword search is built in (SQLite FTS5) and needs no API key. Search by meaning is optional and off by default. It runs on a local model, either through Ollama (`OPENGATE_EMBED=ollama`, bge-m3) or, with no daemon at all, in-process (`OPENGATE_EMBED=local`): a small multilingual model (paraphrase-multilingual-MiniLM-L12-v2, int8 ONNX) run by transformers.js on the CPU. The in-process path is explicit and consented: you install the runtime yourself (`npm install --prefix ~/.opengate/embed-runtime @huggingface/transformers`, a large download), then `opengate embed --local --yes` downloads the model once (four files, each checked against a pinned sha256; `--verify` re-checks). It never runs on the gate path, never touches the network at recall time, and a missing runtime or model just means recall stays words-only. Its hits are appended after the word hits, never above them. Benchmark results, the cost in disk, memory and load time, and the limits are in `docs/measurement.md` §5.81; the decision is ADR-014.
Secret assignment scanning distinguishes credential-shaped values from code expressions before redaction or write denial.
`opengate context` pulls a token-capped, receipted context; never pushed at startup.
`opengate goal` keeps the current outcome above its linked unfinished work and flags inactivity.
Built-in `ask` rules cover operator decisions an agent should not make silently: reading `.env`/`.mcp.json` content or trusting it with `direnv allow`; `curl`/`wget`/`nc`/`ssh`/`scp`, `git push|clone <URL>` and inline `node -e`/`python -c` fetches to a host that is not on the allowlist; `terraform apply`, `db push` and `docker delete`/`volume delete`. Loading a dotenv file (`source .env`, `--env-file`), `git push origin` and `gh` writes stay `allow`. The built-in allowlist is package/code registries and loopback only (github.com, npmjs, pypi, crates.io, golang.org, rubygems, maven, nuget, docker.io, ghcr.io); extend it in your own `~/.opengate/policy.json` — a domain covers its subdomains, an IP is exact, `*` matches one label:

```json
{ "version": 1, "default": "allow", "rules": [], "allowHosts": ["myserver.example", "203.0.113.9", "192.168.*.*"] }
```

`allowHosts` is home-policy only (a project policy can only tighten) and only silences the egress `ask`s for the hosts named. An `ask` needs a human: in an unattended harness it is a block (Hermes with deferred approval returns an immediate block plus an approve command; without it an unattended `ask` is denied). `opengate doctor` names a malformed `allowHosts`.
A policy rule can also watch a budget — calls this session, calls today, billed spend today, or scope activity today — and `opengate budget` shows the counters read-only; there is no default threshold, and spend is never estimated.
`opengate policy compile [--check]` translates a fixed Cedar subset (`~/.opengate/policy.cedar`, `.opengate/policy.cedar`) into `policy.json` ahead of time — the gate itself never parses Cedar.
`opengate policy pack list|show|apply|remove` installs a bundled Cedar policy template (`solo-operator`, `crypto-operator`, `agency`) as a marked, idempotent block that can only tighten — a pack containing `permit` is refused.
`recall` prefers facts from the project you are asking in (a tie-break, never a filter), and `policy.rerank` (off by default, home policy only, a consent separate from `policy.judge`) lets a judge reorder the candidates in one call — a judge that fails or hangs leaves the order exactly as it was, and with a hosted provider `doctor` says that recalled facts leave the machine.
`opengate recall --as-of <event-id|ISO-8601>` reconstructs the facts and staleness visible at that event-time cutoff; `history fact --as-of` shows the full chain and marks what stood then.
`policy.judge` (off by default, home policy only) puts a fast classifier after the rules: it can turn an `allow` into an `ask` and never the reverse, a judge that hangs or fails leaves the rule-based decision untouched, and `doctor` says plainly that with a hosted provider the redacted text of each shell command leaves the machine. `opengate judge eval` replays your own gate receipts against it before you switch it on.
`opengate agent` is a registry, not an authorization; it names a harness and optional persona without granting access.
**Prompt-injection taint** (on by default, `OPENGATE_INJECTION_TAINT=off` to disable): when a tool result from an outside source (a fetched page, a search hit, an MCP reply, a file from outside the project) carries instruction-like text — "ignore previous instructions", "you are now …", a hidden HTML comment aimed at the assistant, invisible tag characters, a base64 blob that decodes to a shell line — the session is marked, and for the next 25 gate decisions a call that would otherwise be allowed but is risky (network egress, credential reads, writes outside the project, destructive shell, `git push`, package publish) asks, with the reason "follows untrusted instructions from <source>". Text that only quotes such phrases does not mark a session, and ordinary work is never held. `opengate why event <id>` explains an ask. It sees results only on harnesses that hand them to the recorder (Claude Code, Codex, Hermes; Gemini CLI by its documented payload, not tested live); it is a smoke alarm, not a filter — see [the security model](docs/security-model.md).
Eight harness adapters are written; **only two are verified live: Claude Code and Codex**, each with its own events in the ledger (`opengate log --agent <name>` is the proof). Everything else below is experimental. **Hermes is live-observed (01.11.2026)**: `init` installs its in-process plugin, the operator opts in through `plugins.enabled`, and on a real machine the pre/post hooks fire (`hermes` events are in the ledger) and gate denies are enforced. Two defects were found there — recorder events were filed under `claude-code` (every call appeared twice, under two agents) and `ask`s ended as timeout denies with no `ApprovalRequested` — and were fixed on branch `emru/harness-hermes-live`, which is merged into master (see `docs/measurement.md`, *Hermes live verification*, for the 01.11.2026 measurement; it was taken on beta.2 and not repeated as a measurement since). Since beta.8 the Hermes deferred-approval path (an ask returns at once with an approve id; the identical retry passes once after the answer) has been in daily use on the operator's own Hermes host, answered from Telegram — operator-verified on one host, which is why the matrix still says "partly". The other five are **written, not verified live — treat them as experimental**: **Cursor** — the gate's wire contract (`failClosed: true`, `updated_input` for routes) was exercised by running the binary at process level, never inside a running Cursor; no `agent=cursor` event has reached a ledger. **OpenClaw** — same shape as Hermes, an in-process plugin opted into through `plugins.load.paths`; neither the location/format of OpenClaw's own config file nor its fail-open/fail-closed behavior on a plugin crash is documented anywhere fetched, so both are left undetermined rather than guessed. **Gemini CLI and Copilot CLI** — neither tool is installed on any machine this project has been developed on, and their docs do not say whether a hook crash or timeout fails open or closed. **Google Antigravity** — not installed on this machine either; its native `PreToolUse`/`PostToolUse`/`Stop` hooks are documented (antigravity.google/docs/hooks/) but the global `settings.json`'s own directory is not, so `~/.antigravity` is a fallback, not a confirmed path — and unlike every other undocumented-dialog harness here, its `ask` is passed straight through rather than failed closed, since Antigravity has its own approval dialog.
Suggestions come from measurement and carry receipts; the coach promotes nothing.
`opengate devices` and `opengate sync` keep the brain (facts, notes, todos, goals) in step across your machines through a hub you choose (a folder, `ssh://`, a git repo, S3 or WebDAV); records are encrypted and signed on the device, the hub sees no plaintext, and sync is a preview — it has been run live on Linux containers, not yet between two physical machines.
`opengate team` is serverless: a signing identity, a roster kept as receipted ledger events, and signed bundles exchanged through a shared folder you already have.
`opengate triage` ranks what to look at next — work waiting on you, open todos and the project's `backlog.md`, friction from your notes, unanswered gate asks — with the counted reason behind each line; it runs without a model.
`opengate route "<work>"` suggests which lane (codex, omp, a subagent, manual) a piece of work fits, from your own priors and recent delegations; it only suggests unless you pass `--auto-lane`.
`opengate latency` reports what each hook costs the agent from Claude Code's own timing records, and how much of each hook the host actually timed; the gate also records its own share on every decision.
`opengate diagnostics` writes one local, redacted support file (`doctor` results, policy summary, ledger counts) to attach to an issue; nothing is sent anywhere.
Previewing commands (`policy prune`, `fact rescope`, `fact recite`) print a plan hash, and `--apply --expect-plan <hash>` refuses to write if the plan changed in between (the plan lock).
`opengate policy allow "<pattern>" --for 30m|2h|1d` adds an allow rule that expires by itself (30 days at most, home policy only); a time limit applies only to `allow` rules — on a stricter rule it is ignored — and if the clock is missing or the limit unreadable the rule does not match.
Notes group by identical text and carry a status — `open`, `triaged`, `resolved`, `wontfix` — set with `opengate note resolve|wontfix|triage|reopen`; only the operator at a terminal can silence a group, an agent's status is shown as a suggestion, and no note is ever deleted.
`opengate maintain` writes a readable, redacted mirror — not a backup.
Byte sizes in maintenance, report, and bundle output use honest IEC units (`KiB`, `MiB`).
`opengate maintain --retain <days>` (no default) prunes only derived data — old search-index rows, mirror lines, and workflow report files — never the events or any receipt table.
`opengate serve` puts the panel's `/mcp` and read-only `/api/*` on HTTP behind a bearer token, checked on every request even on loopback; `--public` tunnels through `cloudflared`/`ngrok` if one is already on PATH and never downloads either.
When nobody is at the keyboard, an `ask` can escalate to Telegram or, if that is not configured, to a one-shot email with approve/deny links served by `opengate serve` — either way, silence still denies.
At the desk, a Claude Code `auto`/`bypassPermissions` ask is denied with a four-digit code; replying `onay <code>` in that same session allows one identical retry, once.
Timers are the OS's; opengate writes the entry and keeps the receipt.

Golden Gate does not promise to save you money, and the numbers it prints are not
an argument that it does. Whether a shared memory makes an agent's work better has
not been measured yet; what is measured and checkable today is the record — where
each fact came from — and the gate's decisions. The aim is that you do not start
over every session.

## Updating

Golden Gate tells you when a newer release exists; it never installs one by itself.

```sh
opengate update --check            # current vs latest + a changelog excerpt; changes nothing
opengate update                    # download, verify, install into this binary's own prefix, self-test
opengate update --to 0.9.0-beta.3  # an exact version (also a downgrade)
opengate update --channel stable   # stable | beta (default follows your version); --source npm|github
opengate update schedule           # PRINTS a cron/systemd/launchd/schtasks line for the check; installs nothing
```

What `opengate update` does, in order: finds the release (npm, or the project's GitHub releases) → refuses if the
prefix this `opengate` lives in is not writable by you (it never uses `sudo`) → downloads the tarball →
verifies it (GitHub: the sha256 in the release's `SHA256SUMS`; npm: the registry's sha512 integrity plus the
provenance attestation's subject digest when one is published) → saves the version you have as a tarball in
`~/.opengate/update-cache/previous` → installs with `npm install -g --prefix <same prefix>` → runs the new binary
(`opengate --version`, `help`) → **puts the old version back if that fails**. Every version change is a
`GateUpdated {from,to,source,sha256}` receipt in the ledger (`UpdateRolledBack` if it was undone).

Trust, stated plainly: HTTPS and a pinned repository, plus the checksums above. That protects against corruption
and swapped files, **not** against a release published by someone who controls the repository or the npm
package, and we do not verify the Sigstore signature chain ourselves (`npm audit signatures` does). Updates do not
rewrite your hooks or plugins; if a release changes them, run `opengate init` again (`opengate doctor` flags a
stale Hermes plugin). A git checkout or an `npx` cache is told what to run instead of being touched.

A governed agent that runs `opengate update` is asked first (it replaces the gate); `update --check` and
`update schedule` are read-only and free. Run the real update from your own terminal. Design: ADR-012 in
`docs/architecture.md`.

## Requirements

Node **22.13 or newer**, and nothing else — `node:sqlite` is built in, so there is
no native module to compile and no dependency to audit.

**Quiet on every supported Node.** On the Node versions where `node:sqlite` is still
marked experimental, Node would print a notice on each command. The wired
hooks run with `--disable-warning`, and a command you type drops that one notice
itself — every other Node warning still prints. CI runs the suite on Node 22 and
24 (Linux and Windows; macOS on 22), and the ledger behaves identically on both.

## Quickstart

`opengate init` edits your **live** `~/.claude/settings.json` right away (it adds hooks; it keeps
what is already there). To look before you leap, run everything below with `HOME` pointed at a scratch
directory first.

```bash
# install first: see "Install" above (npm is not published yet)
opengate init              # wires Claude Code; --all wires every detected harness
opengate import            # backfill from the transcripts you already have
opengate doctor            # installed is not working: this RUNS the hooks

# then, as you work
opengate distill           # learn from what your agents did
opengate recall "how do tests run here?"
opengate why "tests run with node --test"
opengate panel             # a local page; click a fact to open its receipts
```

**On a machine that has never run an agent, everything reads empty — that is normal, not broken.**
`import` says "No transcripts" (nothing to backfill yet), `doctor` reports the ledger missing and the MCP
server unregistered until the first real agent session, and `waste`, `recall`, `search`, `context` and
`coach` have nothing to say. Use your agent for a few minutes, then run `doctor` again.

To check the plumbing without an agent, feed the recorder and the gate one event by hand:

```bash
echo '{"hook_event_name":"PostToolUse","session_id":"smoke","tool_name":"Read","tool_input":{"file_path":"README.md"},"tool_response":"ok","cwd":"'"$PWD"'"}' | opengate hook
echo '{"hook_event_name":"PreToolUse","session_id":"smoke","tool_name":"Bash","tool_input":{"command":"ls"},"cwd":"'"$PWD"'","permission_mode":"default"}' | opengate gate
opengate log               # the first line is the event you just wrote
```

`import` matters more than it sounds: a brain that knows nothing is useless for
a week. Claude Code has been writing a transcript of every session all along, so
day one starts with your real history rather than an empty database.

The ledger lives at `~/.opengate/ledger.db` (override with `OPENGATE_HOME`).
Recording is fail-open by design: a broken ledger write logs to
`~/.opengate/error.log` and never interrupts your agent session.

Moving knowledge to another machine: `opengate export --scope <dir> --out bundle.json`
(sign it with `OPENGATE_BUNDLE_KEY`) and `opengate import-bundle bundle.json` on the
other end — redacted, linkage-verified, and signature-verified rather than re-hashed.
Facts are selected by their own scope, with cited events from other scopes carried as redacted receipts (`--strict-scope` keeps the narrower behaviour).

## What `opengate waste` looks like

Illustrative output; the figures below are an example, not a promise.

```
Last 30 days · 2 agent(s) · 1284 events

Repeated work (the first call is free; repeats are counted)
  /src/lib/pseo.ts                             9× across 4 sessions              ~31k
  /package.json                                7× across 3 sessions               ~4k

Cross-agent duplication (the same work done by different agents)
  /package.json                                7× across claude-code + codex      ~4k

Repeat rate      25%  (100 of 400 analysable calls)
Estimated waste  ~35k tokens — 6% of ~580k tokens of tool output
                 ≈ $0.11 at API list price (a subscription does not bill this)

Worth a look (not counted as waste)
  Session opening   median ~3k tokens over the first calls of 42 session(s)
  Reading ran on    claude-code ~410k · codex ~92k
  Effort            37 Read call(s) at high effort — mechanical work rarely needs it
  Compactions       7 — context re-summarised, pure loss
```

`--json` prints the same report as data. Keep that file: it is the baseline any
later claim about saving gets measured against.

## How the chain works

Each event stores the hash of the previous one and a SHA-256 over its own
canonical content. Editing, deleting or reordering any row breaks every hash
after it — `opengate verify` walks the chain and names the first broken row.

This is tamper-*evidence* on your own machine, not a blockchain. The threat
model is "did the agent really do that?", not adversarial cryptography. Your
agent runs as the same user you do; Golden Gate is an alarm and a record, **not a
cage**. See [docs/threat-model.md](docs/threat-model.md) for what that does and
does not cover.

Oversized payloads (a tool response can be megabytes) are stored truncated with
an explicit `__opengate_truncated` marker — a receipt never silently pretends to
be complete.

Set `OPENGATE_KEY` (32 bytes, hex or base64) and every new event's payload is
encrypted at rest with AES-256-GCM; nothing else in the ledger is encrypted,
and events recorded before the key was set stay as they were.

## Backup you can restore, on your own storage

`opengate backup` keeps a verified local copy. For a copy that survives the disk, send it to a place you
own — the same hub types sync uses (`folder:`, `ssh://`, `s3://`, `webdav(s)://`, `git:`):

```sh
export OPENGATE_BACKUP_KEY='a passphrase of 16+ characters you will not lose'   # else the sync key is used
opengate backup --to s3://my-bucket/gate-backups --keep 7      # seal on this machine, upload, prune to 7
opengate backup list   --from s3://my-bucket/gate-backups
opengate backup verify --from s3://my-bucket/gate-backups      # the drill: writes nothing
opengate restore --from s3://my-bucket/gate-backups --target ~/recovered-home
opengate backup schedule --to s3://my-bucket/gate-backups --time 03:15    # prints the line; installs nothing
```

- **Sealed before it leaves.** The ledger (with the memory distilled from it) and `policy.json` are cut into
  fixed-size pieces and encrypted with AES-256-GCM on this machine. The hub sees directory names, counts and sizes,
  never content. A wrong key opens nothing; an altered, missing or swapped piece is named, not skipped.
- **A backup is only as good as its drill.** `verify` downloads, authenticates every piece, checks size and
  sha256 against the manifest, walks the ledger's hash chain on the unpacked copy and compares its head with the
  manifest — without touching your home. `restore` runs the same drill first, refuses a non-empty home without
  `--force`, and with it sets the current files aside as `*.pre-restore-<stamp>` rather than deleting them.
- **Keep the key apart from the machine.** If the machine burns, so does its keychain: store the passphrase
  somewhere else (a password manager). Without it the backup cannot be opened by anyone, including us.
- **Scheduling is yours to install.** `backup schedule` prints the exact crontab / systemd timer / launchd
  plist / `schtasks` line for your OS and records the intent; once recorded, `opengate doctor` warns when the
  last successful backup is older than 26 h. Put the key (and the hub's credentials) in a 0600 env file the job reads.
- Exercised against folder, S3 and WebDAV hubs in the test suite; ssh, git and server hubs share the interface but have no backup test yet.
- Use a folder or bucket of its own, not your sync hub. Retention (`--keep`) deletes only backups it made, and
  only on hubs that can delete (folder, ssh, s3, webdav); on git/http hubs nothing is removed and it says so.

## Harness support, as tested

Each adapter is driven through the real entry point with a payload shaped the way the vendor's hook docs describe it (`src/harness-contract.test.ts`, sources and read-dates in `scripts/fixtures/harness-contract.json`). That proves our side of the contract; "live" means a real vendor binary was run on a real machine. Details (Turkish): [docs/harness-matrix.md](docs/harness-matrix.md).

| Harness | Contract-tested | Fail-closed on crash/timeout | Live-verified |
|---|---|---|---|
| Claude Code | yes | yes | yes |
| Codex | yes | yes | yes |
| Hermes | yes (generated plugin run under python3) | yes | partly |
| Cursor | yes | yes | no |
| OpenClaw | yes (generated plugin imported and called) | yes | no |
| Gemini CLI | yes | yes | no |
| Copilot CLI | yes | yes | no |
| Antigravity | yes | yes | no |
| ACP (Zed/JetBrains) | yes (proxy as a child process) | yes | no |

## Approvals from your phone

When the agent is blocked on an `ask` and you are not at the terminal, the gate can reach you on Telegram and on a one-time web page. Telegram
buttons are HMAC-signed and bound to the request id, a hash of the command you were shown and the expiry — a button for one request cannot answer
another, "yes" cannot be turned into "no", a replay decides nothing, and every refused press leaves a receipt. An optional `OPENGATE_TG_USERS`
allowlist limits who may press in a group chat. Messages are edited to approved / denied / expired when the request is settled from anywhere.
`doctor` and `opengate approvals --channels` report channel health; a Telegram `409 Conflict` (another process, e.g. the Hermes gateway, polls the
same bot token) is a failing check with the fix — give Golden Gate its own bot. The opt-in mobile page (`opengate approve-web serve`) serves only
`/a/<128-bit single-use token>`, never the panel; the token is bound to the request and its command hash, dies with it, and approving can require a
TOTP code (`approve-web totp setup`). The deferred window for Hermes is tunable (`OPENGATE_DEFERRED_PENDING_S` / `_USE_S` / `_WAIT_S`). On a headless
Linux box with no keychain, use environment variables (`OPENGATE_TG_TOKEN`, `OPENGATE_TG_CHAT`) or opt in to the encrypted-file vault
(`OPENGATE_VAULT_PASSPHRASE`). Tested against a local fake Bot API; live use is operator-verified on one host only (daily approvals since beta.8, one `/secret` intake on 10 November 2026). Guide (Turkish): `docs/telefon-onayi.md`, day-to-day: `docs/guides/phone-approvals.md` (`approvals.ttl`, same id on an identical retry, a result line from `approve`); decisions: ADR-021/022 (maintainers' development notes, not in this repository).

## Team hub (self-hosted, end-to-end encrypted)

For a team of 2–10, any folder / ssh / git / S3 / WebDAV location becomes a hub that holds only ciphertext: `opengate team hub create|invite|join|sync`.
Members join with a signed one-time invite code that pins the owner's key; the owner's signed op log is the roster; revoking a member re-keys the team
for everyone else. The owner publishes a **signed team policy** that every member device verifies, applies (a `PolicyChanged` receipt each) and
enforces as a floor above the local policy — local files can only tighten it. An ask from one member's agent can be approved by any `approver`
from their own Golden Gate (`team hub pending|approve|deny`), optionally 2-of-N for flagged rules, with approval-latency stats; forged,
replayed, self-issued and post-revocation approvals are refused. The panel's Team tab shows members, devices, last sync, pending asks and team
totals, decrypted locally. Round 2: the owner can **route** chosen `ask` rules to team approval (the gate waits for teammates, fail-closed if the
hub is unreachable), approvers answer from the panel's Team approvals card, Telegram signed buttons or `opengate approve`, ownership can be handed
over with a signed, co-signed record, and a withheld or rolled-back owner-log suffix is detected (device high-water mark + member receipts).
Not built: a central web server (by design), multi-owner. Tested on a folder hub, a shell-executing fake ssh transport, a local bare git repo and an
in-process S3 — not against a live ssh server or MinIO. Guide
(Turkish): `docs/team.md`; decisions and threat model: ADR-028/029/030 (maintainers' development notes, not in this repository).

## Lite profile, agent identities, handoffs

- **`opengate init --profile lite`** wires only the gate (`PreToolUse`) and the ledger recorder (`PostToolUse`): 2 hooks instead of 13, no skill, no MCP registration, no session hint. The
  manifest's sha256 is printed and receipted (`ProfileInstalled`). Per-tool-call cost is the same as full; the saving is the fixed per-session hooks (see `docs/measurement.md` §5.87).
- **Agent identity** is `harness/name@device` (`claude-code@laptop`). The ledger's `agent` column stays the name; policy `agent` specs also accept `claude-code@laptop`, `harness:codex`, `@laptop`.
- **Handoffs**: `opengate handoff --to codex --task "…" [--file f]` records who handed what to whom, with a hash of the Git state left behind. `handoff list`, `handoff ack <id>`; MCP `handoffs` (read) and
  `handoff_ack` (receipted write). The target's `context` shows its open handoffs, as data. An agent may only dispatch if `policy.json` has a `handoff` matrix that allows it (closed by default):
  `"handoff": {"default": "deny", "rules": [{"from": "claude-code", "to": "codex", "action": "allow"}]}`. Design: `docs/architecture.md` ADR-023…025.

## Kill switch and policy receipts

`opengate halt [--reason "…"] [--for 1h]` stops every governed agent at once: while it is in force the gate **denies every tool call**
("halted by operator") except reading files inside the project — `Read`, `Glob`, `Grep` by default, `haltAllow` in your home policy
changes that list. It is checked before any rule, mode or approver, so an `ask` that a phone approver would accept is still a deny;
the normal decision still runs on the reads that pass, so a halt only tightens. `opengate halt status` shows it, `opengate resume`
lifts it; a timed halt (`--for`) ends by itself, and a `halt.json` the gate cannot read counts as a halt. `doctor`, the MCP `status`
tool and the panel lamp show it. Both verbs are **human-only**: an agent identity (or a shell with no terminal) is refused by the CLI,
and the gate asks about the command text and about writes to `halt.json` — an agent can neither stop nor restart the others. With sync
configured, the state travels as a signed, encrypted record to your other devices (the policy layer's record chain, op `HaltChanged`),
last write wins by origin time; a peer that predates this build refuses the record visibly instead of ignoring it. Propagation is as
fast as your sync (the `sync agent` or the next pull at session start) — not instantaneous. Like everything here it is tamper-evident,
not tamper-proof: an agent running as you could still edit the file outside the gate's sight.

Every change to a policy file is a receipt. At each gate call (and around the CLI verbs that write policy) Golden Gate compares the
SHA-256 of `~/.opengate/policy.json` and the project's `.opengate/policy.json` with the last one it saw; a difference leaves a
`PolicyChanged {path, before_sha256, after_sha256, diff_summary, actor, via}` event — `diff_summary` is redacted and names what loosened
or tightened (rules, `allowHosts`, timed allows, approvers…), `via` is the verb that wrote it (`cli:policy prune --apply`,
`sync:<device>:<n>`) or `out-of-band` when nobody announced the write, so an edit from a script or an editor is caught too.
`opengate policy log` lists them, `opengate policy diff --since <id>` shows every change after a receipt and the net result per file.
The receipt says *that* and *what* changed; it cannot prevent a write.

## Secret lockdown (opt-in)

Harnesses' own deny rules do not reliably cover `.env` and friends (anthropics/claude-code#24846, #8961). Turn the strict mode on with
`"secrets": "lockdown"` in `~/.opengate/policy.json` (a project file may set it too: it only tightens) or `export OPENGATE_SECRETS=lockdown`.
Then any call that would put the **content** of `.env*`/`.envrc`, `.mcp.json` (and `~/.claude.json`, `.cursor/mcp.json`),
`~/.aws/credentials`, `~/.config/gh/hosts.yml`, `~/.docker/config.json`, `~/.netrc`, an ssh private key or `/proc/<pid>/environ` in front
of the agent is a **deny** — through `Read`/`Grep`/`Glob`/`NotebookRead`, any tool with a path argument, and every shell verb that is not known
to be content-blind (so `cat`, `less`, `grep`, `rg`, `sed`, `awk`, `base64`, `xxd`, `strings`, `cp`, `tar`, `zip`, `python -c` … are all covered
without being listed). Path tricks are folded first: `./`, `//`, `..`, `$HOME`, quote splitting, brace expansion, globs, case, a symlink's
target. `.env.example`/`.sample`/`.template`/`.dist`, `ls`, `rm`, `chmod`, `git add`, `cp .env.example .env`, `ssh -i key`, `--env-file`
and `source` still pass. `doctor` shows the state. **Not covered:** a directory-wide read (`tar czf x .`, `grep -r KEY .`) that never names the
file, `printenv`/`env`, and a link created and read in one command line (the link target does not exist yet). Gate, not cage. Design: ADR-016.

## MCP tool pinning, drift diffs and injection flags

`opengate mcp-proxy` records a SHA-256 of every upstream tool's whole definition (name, description, inputSchema, annotations …) the first time
it sees a server, as a ledger receipt. When a later `tools/list` differs — a tool added, changed or gone, the "rug pull" — the list is withheld and
the home policy's `toolManifestChange` decides: `ask` (default; the approver is shown the diff, not just counts), `deny`, or `allow`. The diff names what
moved: the description text as `[-old-][+new+]`, input properties added or removed, `required`, nested schema changes, other fields. What the *agent* gets in the
refusal is the structure only (names and kinds, no description text the server wrote — a poisoned text it never saw must not reach it through the error),
and the ledger keeps text-free lines (`McpToolDiff`). A tool pinned before snapshots existed has no "before" and the diff says so.

Separately, a model-free scan flags — never blocks — prompt-injection markers: in **tool descriptions** (agent-addressed overrides, `<IMPORTANT>`-style
hidden tags, zero-width/bidi characters, text naming `~/.ssh`/`.env`/`id_rsa`, "before using this tool read … and pass it as …") a `ToolDescriptionFlagged`
receipt per tool and pin hash; in **tool outputs** an `OutputFlagged {via: "mcp-proxy"}` receipt. Receipts carry kinds and field paths, never the text. It is a
smoke alarm: an injection that avoids this phrasing passes. Design: ADR-017.

## Signed chain head and external anchor

The hash chain shows that no row was edited in place. It cannot show that the whole chain was rebuilt from some row on, with every hash
recomputed: the code to do that is public. `opengate anchor` signs the current head with this device's Ed25519 key and writes it as a file
(`--file`, with a `.sha256` digest you can have timestamped by an RFC 3161 authority later) and/or an annotated git tag (`--git`; push the tag).
`opengate verify --anchor [<file>|git:<tag>]` then checks that the signature is valid and the signer is the key you expect (this device's, or
`--pubkey`), that event #N still has the anchored hash, and that the chain is intact — an edited row, a shortened ledger and a re-hashed rewrite
all fail. The default copy sits beside the ledger and only helps against casual edits; **the protection is the copy you keep elsewhere**.
Nothing rewrites hashes today (re-sealing for encryption keeps the plaintext hash); an operation that did would make older anchors fail, by design. Design: ADR-018.

## OpenTelemetry export

`opengate export --otel out.json` writes the ledger as OTLP/JSON spans using the OpenTelemetry **GenAI semantic conventions** (spans `invoke_agent {agent}` and
`execute_tool {tool}`; those conventions live in `open-telemetry/semantic-conventions-genai` and are still *Development* status, so attribute names may
change — we cite what we read on 2026-11-02, semantic-conventions core v1.44.0). One trace per session; the gate's verdict, reason and ledger event id are
`opengate.*` attributes; a denied call is a span with status ERROR. The default is a file, offline. `opengate export --otel http://localhost:4318` POSTs to
`/v1/traces` (set `OTEL_EXPORTER_OTLP_HEADERS` for a token). Tool inputs and outputs are left out unless you add `--content`, and are redacted when you do.
Load the file into any OTLP-capable backend or replay it with an OpenTelemetry Collector `otlpjsonfile` receiver. Design: ADR-019.

## Compliance evidence packs

`opengate compliance export --framework owasp-asi|soc2|ai-act-art12 [--from 2026-10-01] [--to 2026-10-31] [--content] --out ./pack` writes a **signed evidence
pack** from the ledger: `summary.md` for a person, `evidence.json`, and CSVs (`controls.csv`, `gate-decisions.csv`, `approvals.csv`, `policy-changes.csv`,
`events.csv`), a device-key-signed `chain-anchor.json`, and a `manifest.json` with the sha256 of every file plus an Ed25519 `signature.json`. Each control
(OWASP Top 10 for Agentic Applications ASI01–ASI10; SOC 2 CC6.1, CC6.3, CC7.1–CC7.4, CC8.1; EU AI Act Art. 12, 19, 26(6)) is quoted or paraphrased with its
source URL and read date, then mapped to concrete receipts: the chain verdict and anchors, gate decisions by tool and harness, approvals with channel and
latency, `PolicyChanged` receipts, halt events, secret-lockdown denials, MCP pin drift and flags, sync and backup status. What the ledger cannot show is listed
under every control as **not evidenced / limits**, and a control with no receipts in the period says so instead of reporting zero incidents.
`opengate compliance verify ./pack [--pubkey <file|base64>] [--ledger]` re-derives every digest, checks the signature, flags a file that was edited, removed
or added, and (with `--ledger`) that the pack's chain head is still event #N of your ledger.

What it is not: **not an attestation, certificate or legal opinion.** SOC 2 is a CPA firm's report, OWASP's list is a risk list, and the AI Act's Art. 12
binds the provider of a *high-risk* AI system (a coding agent usually is not one; the dates moved after the Digital Omnibus to 2 December 2027 / 2 August 2028 —
see the pack's applicability notes and ADR-026). No raw prompts, tool inputs or outputs are read; the gate's free-text denial reasons appear only with
`--content`, redacted. The signature says this device's key vouched for exactly these files, not that the ledger is true: anchor a copy off the machine
(`opengate anchor --git`) or the chain can be rebuilt end to end. Timing on a real ledger copy and what was not measured: `docs/measurement.md` §5.88.

## Repository scan for agent-risk configuration

`opengate scan [path] [--format text|sarif] [--fail-on error|warning|note|none] [--out file]` reads a repository (it runs nothing and fetches nothing) and
reports 14 rule ids (`opengate scan --rules`): catch-all permission allows (`Bash(*)`) and pre-approved interpreters; bypass-permissions defaults and prompt-skip
settings in `.claude/settings*.json`; hooks that print their own allow, swallow the gate's deny (`opengate gate || true`), or pipe a download into a shell;
MCP servers (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, Gemini, Codex TOML) started from unpinned `npx`/`uvx`/`docker`, with a literal credential
in `env`/`headers`/args, or over plain http; Codex/Cursor/Gemini yolo and no-sandbox settings and flags in scripts; committed `.env` files; tracked
`settings.local.json`; and GitHub workflows that run an agent with a write token, no permissions block, or on issue/PR text without an author check.
Findings carry file and line and never echo a secret value. Exit 0 = nothing at or above `--fail-on` (default `error`), 1 = findings, 2 = bad usage.
`--format sarif` emits SARIF 2.1.0 (validated in tests against the OASIS schema, vendored at `docs/tests/sarif-schema-2.1.0.json`) for GitHub code
scanning; `docs/ci/opengate-scan.yml` is a copy-ready workflow (a template, not installed: the agent's token cannot push `.github/workflows`).
Limits: workflow checks are line heuristics, not a YAML evaluation; a clean scan proves only that these patterns are absent. Design: ADR-027.

## About the numbers

`opengate waste` reports **estimates**, and says so everywhere it prints one:

- Token figures are bytes ÷ 4. The ledger measures bytes; it does not see the
  tokenizer. Every figure is printed with a `~`.
- The analysis deliberately **under-reports**. A read after a write is not
  waste — the file changed — so a write resets that file's counter. Calls whose
  size is unknown contribute zero. Ambiguous commands are not counted at all.

One inflated number would discredit the whole tool, so the bias runs the other
way — including when the honest number is unflattering. One of them: on the author's own machine over a week, repeated reads were a small share of
tool output. That is one machine and one week, not a general figure, and it is a
small share of the work.

That number is in the docs rather than hidden, and it is not the product's
argument. Full methodology, including the corrections:
[docs/measurement.md](docs/measurement.md).

**Sharing a report:** `--safe` replaces project directories with stable
pseudonyms (`project-a/…/billing.ts`) and leaves filenames and every number
untouched — masking hides identity, not the measurement. Use it before posting
a screenshot of your own ledger.

## Roadmap

| Phase | What ships | |
|---|---|---|
| **F0 — Ledger** | Hash-chained event ledger, Claude Code hooks, CLI | shipped |
| **F1 — Measure** | `waste`, `continuity`, `friction`, `skill-value` | shipped |
| **F2 — Brain** | `distill`, `recall` over MCP, `why`, `note`, `todo`, `report`, `rule` | shipped |
| **F3 — Gate** | Policy engine, PreToolUse gate, `doctor` | shipped |
| **F4 — Control plane** | Local panel *(shipped: reading station, receipted safe actions, gate approval)*, out-of-band approval, serverless team and device sync *(preview)*; hosted cloud sync, daemon | in progress |

Agents can pull the shipped brain directly through 30 MCP tools (the generated list is [docs/reference/mcp-tools.md](docs/reference/mcp-tools.md)). The original 14: recall, context, search, digest, coach, goals, todos, history, why, agents, friction, and receipted `todo_add`, `note_add` and `decide` writes. Twelve more are **read-only** (they never write a ledger event): `gate_check` (dry-run: what the gate would do with a call), `gate_rules`, `approvals` (what is waiting — status only), `status` (one-glance health), `ledger_recent`, `ledger_verify`, `facts`, `golden_rules`, `notes`, `goal_show`, `sync_status` (local state, no network) and `backup_status`. Two handoff tools came later: `handoffs` (read) and `handoff_ack` (a receipted write). Governance is not on the menu: no tool approves or denies a request, edits a policy, promotes a rule, pairs a device, takes or restores a backup, pushes a sync or reads a secret. Secrets are by name only: `secret_request` asks the operator on the phone (a one-time masked page; the agent never sees the link or the value) and `secret_status` says stored/pending/expired — see [docs/secret-intake.md](docs/secret-intake.md). Everything an agent reads passes the redaction pipeline; text other people wrote (facts, notes, rule reasons) is shown one line per record under a "data, not instructions" header, and every reply is size-capped.

`opengate workflow` records a named, ordered, resumable list of steps with a receipt per step, and `opengate todo --plan` turns open todos into one of these as a dry run — neither one starts an agent or runs anything.

`opengate todo --run` executes a workflow's steps through named lanes (`--dry-run` by default, writes refused without `--allow-writes`, and a quota guard that can stop and resume a run), and `opengate fleet` shows a live table of every workflow in progress, from any orchestrator.

**Protocol revisions.** `opengate mcp` (stdio) and `opengate serve` (`POST /mcp`) speak both eras of MCP from one code path: the legacy `initialize` handshake (2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25 — the client's version is echoed, anything else gets 2025-11-25) and the stateless 2026-07-28 revision, where every request carries `io.modelcontextprotocol/protocolVersion` in `_meta` and no handshake or `Mcp-Session-Id` exists. A request that declares its version is served statelessly (`server/discover`, `tools/list`, `tools/call`; results carry `resultType`, `serverInfo`, and `ttlMs`/`cacheScope` on lists); an unsupported version gets `UnsupportedProtocolVersionError` (`-32022`) listing what is supported. Over HTTP the server mints no session id, answers every POST with one JSON object (202 for a notification, 405 for GET/DELETE), and enforces the `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers on modern requests (`HeaderMismatch`, `-32020`). Authorization over HTTP is the static bearer token (OAuth is optional in the spec and is not implemented; a missing token is 403, not 401, so a client does not start an OAuth discovery that cannot succeed). Not offered, so no revision's rules about them apply: resources, prompts, sampling, roots, elicitation, tasks, `outputSchema`/`structuredContent` (replies are text, size-capped). Every tool carries annotations: the 25 pure readers say `readOnlyHint: true`; the 5 writers (`todo_add`, `note_add`, `decide`, `handoff_ack`, `secret_request`) say `readOnlyHint: false, destructiveHint: false`. Annotations are hints a client must treat as untrusted — the gate, not the hint, decides. The matrix is `src/mcp-compat.test.ts`; the audit and spec citations are in `docs/measurement.md` ("MCP spec uyumu").

`opengate mcp-proxy` sits between a harness and a third-party MCP server and gates every `tools/call` — but it only ever sees MCP tools, never a harness's own built-in tools like Bash or Edit, which still need the hook-wired gate.

`opengate acp-proxy` sits between an editor and a coding agent speaking the Agent Client Protocol (Zed, JetBrains) and gates `session/request_permission` the same way — written, not verified live: no ACP editor exists on this machine, and the protocol itself defines no timeout for that request, so we close that gap ourselves rather than pretend it was specified.

`opengate managed-agent follow <session_id>` reads Anthropic's Managed Agents session event stream and records its tool calls — it can't gate anything, since the sandbox is theirs, not ours.

The engine is MIT and stays MIT. Hosted cloud sync, a team panel and mobile approvals
are planned as a paid layer — one person on one machine never pays. No bait-and-switch.

## What Golden Gate is not

- **Not an agent.** It runs no model and writes no prompts.
- **Not a second brain for you.** Its memory is read by *agents*, over MCP.
  Human note-taking is a different product category.
- **Not tamper-proof.** See above: evidence, not prevention.
- **Not a cloud service.** It works fully offline.
- **Not a saving.** It may cost you more in model calls than the repeated work
  it identifies. What it buys is continuity and a record, not a smaller bill.

## SDK

Use the typed, side-effect-free `@sudoemru/open-gate/sdk` subpath to build directly on the receipted ledger and brain contracts.
```ts
import { Ledger, MemoryStore } from "@sudoemru/open-gate/sdk";
const memories = new MemoryStore(new Ledger("./ledger.db"));
```

## Development

```bash
npm test        # node --test; TypeScript runs natively (Node >= 22.13)
npm run build   # tsc -> dist/
```

Docs: [product spec](docs/spec.md) · [architecture](docs/architecture.md) ·
[threat model](docs/threat-model.md) · [measurement](docs/measurement.md)

MIT © Golden Gate contributors
