# Upgrading

Three ways to move to a newer release. All of them keep `~/.opengate` (ledger, policy, vault, sync state) untouched; the installer never edits it.

| Way | When | Verifies |
|---|---|---|
| `opengate update` | You installed with `install.sh`, npm or a release tarball | `SHA256SUMS` (GitHub) or `dist.integrity` (npm) before anything is replaced |
| `install.sh --source <new.tgz>` over the old install | Offline, or a pinned file | `--sha256` / `--checksums` if you pass them |
| Homebrew / Scoop | Once a tap or bucket is published (templates in `docs/dist/`, not published) | the formula's / manifest's sha256 |

## `opengate update`

```sh
opengate update --check      # reports installed vs newest; changes nothing
opengate update              # asks, then installs into the prefix this binary lives in
```

- Nothing runs on its own. No background request, no schedule unless you set one up (`opengate update schedule` only *prints* a check-only line). The gate never touches the network.
- The download must match its line in the release's `SHA256SUMS`. A mismatch, a missing `SHA256SUMS`, or a missing entry for the file stops the update before anything is installed: the old version stays, nothing is left behind.
- After installing it runs the new binary; if that fails it puts the previous version back and records `UpdateRolledBack`.
- What the checksum does **not** prove: `SHA256SUMS` and the tarball come from the same release, so this catches corruption, truncation and a swapped asset, not a release published by someone who controls the repository.

### Private repository: a token is needed

While the repository is private, GitHub answers **404** (not 401) to an anonymous request for its releases, which looks exactly like "no such release". `opengate update` then needs a token that can read the repository's releases in `GH_TOKEN` or `GITHUB_TOKEN`:

```sh
GH_TOKEN=$(gh auth token) opengate update --check
GH_TOKEN=$(gh auth token) opengate update
```

Without one the command stops with "no downloadable release found: GitHub answered 404 without a token. If the repository is private, set GH_TOKEN or GITHUB_TOKEN …"; with a token that cannot read it, the message says the token cannot read the releases (a fine-grained token needs "Contents: read" on the repository). The token is sent only to the GitHub API host and is never written to the ledger or the update cache. Since 0.9.0-beta.13 the gate asks for this form exactly like the bare command (a `VAR=$(…)` prefix used to hide it, #213).

### Who runs it: you, not the agent

`opengate update` changes the gate itself, so the default policy treats it as "Changes the gate's own governance" and **asks** (the same for `opengate update --to <version>`; `update --check` and `update schedule` do not ask). When an agent (Claude Code, Codex, Hermes) is the one that types it, the ask is correct and is meant to stop it. Do not whitelist it.

- Run it yourself, in your own terminal: `opengate update --check`, then `opengate update`.
- If you would rather have the agent do it, let the ask happen and answer it. The agent hands you an id; approve it from the phone (the Telegram approval button, when the approver is set up: see `docs/telefon-onayi.md`) or with `opengate approve <id>` in a terminal on that machine. Then the agent re-runs the byte-identical command within the approval window (about two minutes, or the `approvals.ttl` you set); any edit to the command makes a new id.
- Chain nothing behind it: an approval binds to the exact command, so `opengate update && opengate init` is one approval for one call, and it is spent by the first retry.
- After the update: `opengate --version`, then `opengate doctor`. If `doctor` says a harness plugin differs from the template, re-run `opengate init --harness <name>` and restart that harness.

## What an upgrade keeps (tested)

`scripts/upgrade-path-test.sh <old.tgz> <new.tgz>` installs the old release, wires a throwaway Claude Code home, writes a custom policy, makes gate calls, installs the new release over it and checks. Results for the published releases against 0.9.0-beta.8:

| Check | beta.5 → beta.8 | beta.7 → beta.8 |
|---|---|---|
| `opengate --version` is the new one | pass | pass |
| `opengate verify`: same events, hash chain intact | pass | pass |
| `policy.json` byte-identical, custom `deny` still denies, `ls` still allowed | pass | pass |
| hook entries unchanged and pointing at the new `cli.js` (same prefix) | pass | pass |
| `opengate doctor`: only the two environment warnings (no `claude` CLI, no first backup) | pass | pass |
| no leftover package directories | pass | pass |
| install moved to a second prefix: `opengate init` repoints the hooks, no duplicates, policy untouched | pass | pass |

`scripts/update-path-test.sh` does the same through `opengate update` against a loopback stand-in for the GitHub release API, including a **tampered tarball that is refused while the old version keeps running** (node 22 alpine, node 24 debian).

### Things to know

- **Same prefix:** the hooks hold the absolute path of `dist/cli.js` inside the prefix. Upgrading in place needs no `init`.
- **Moved or reinstalled elsewhere** (different prefix, new Node manager version): run `opengate init` again. It repoints existing entries instead of adding new ones.
- **Node:** 0.9.0-beta.x needs Node 22.13 or newer. Node 20 is refused with a clear message and nothing is installed.
- **Downgrade:** `opengate update --to <version>` pins an exact version. The upgrade tests only go forward; a downgrade over a ledger written by a newer release is not covered.
- **Old tarballs** keep working with `install.sh --source`; keep the `.tgz` you rely on.

## Türkçe özet

- **`opengate update`'i operatör çalıştırır.** Kapının kendi yönetimini değiştirdiği için varsayılan politika "Changes the gate's own governance" diye **sorar**; ajan yazarsa bu doğrudur. İki yol: kendi terminalinde çalıştır, ya da ask'ın gelmesine izin ver ve telefondan (Telegram onay düğmesi) ya da `opengate approve <id>` ile onayla; ajan **bayt bayt aynı** komutu ~2 dk içinde yeniden dener. `update --check` sormaz.

- `opengate update --check` yalnızca bakar; `opengate update` onay ister, indirdiği tarball'ı sürümün `SHA256SUMS` dosyasıyla doğrular. Uyuşmazlık, eksik `SHA256SUMS` ya da dosya için satır yoksa **hiçbir şey kurulmaz**, eski sürüm çalışmaya devam eder. Arka planda ağ isteği yoktur; zamanlama yalnızca yazdırılır.
- Yükseltme `~/.opengate` içindeki ledger'a, `policy.json`'a ve kasaya dokunmaz. beta.5→beta.8 ve beta.7→beta.8 için test edildi: `verify` zincir sağlam, politika bayt bayt aynı, özel kural hâlâ engelliyor, hook'lar yeni `cli.js`'e işaret ediyor, `doctor` yalnızca ortam uyarılarını veriyor.
- Aynı prefix'te yerinde yükseltme `init` istemez. Kurulumu başka prefix'e taşırsanız `opengate init` yeniden çalıştırılır; mevcut girdileri yeniden yönlendirir, çoğaltmaz.
- Node 22.13+ gerekir; Node 20'de kurulum net mesajla reddedilir.
- Homebrew/Scoop şablonları `docs/dist/` altında, yayınlanmadı; her sürümde `url`, `version`, `sha256` güncellenir (test, sürümün `package.json` ile aynı olmasını ister).
