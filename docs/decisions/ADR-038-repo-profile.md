# ADR-038 · Repo profile: detect a repo's stack and propose per-repo ask rules (Serai NC-001)

**Status:** accepted for implementation (this PR). `opengate repo profile` ships with it.

**Source:** gap NC-001 from the Serai delta (`docs/plans/DEVIR-2026-10-07.md`): Serai inspects a repository at discovery time (stack, test commands, risky paths) and runs with that knowledge; Golden Gate has `policy-pack` (hand-picked presets) and `.opengate/policy.json` (hand-written, pinned by contractHash, ADR-005 tighten-only), but nothing that *reads the repo* and proposes the policy. The delta report itself was not on this host; this ADR relies on the plan text above.

## 1. Context
A project policy today starts from an empty file. The facts needed to write a good one — which package manager, what the test command is, which directories hold migrations, deploy workflows, `.env` files — are already in the repo. Detecting them is mechanical; *applying* them is a trust decision, because a profile arrives with a checkout exactly like `.opengate/policy.json` does (ADR-005, decision #591).

## 2. Decision
1. **Detect** (`src/repo-profile.ts`, pure file reads, no commands run, files over 256 KiB skipped): `package.json` (+ lockfile → npm/pnpm/yarn/bun, `tsconfig.json`), `composer.json` (+ `artisan`, `phpunit.xml`), `pyproject.toml`/`requirements*.txt`/`setup.py`/`Pipfile` (pytest or unittest, alembic, Django `manage.py`), `go.mod`, `Cargo.toml`, `Makefile`. The repo root and its immediate sub-directories are read (mixed repos); `node_modules`, `vendor`, venvs, `dist`, `.git` are not entered. Risky paths are listed only when they exist: `.env*`, CI workflows, Dockerfiles/compose, `deploy/`, `terraform/`, migrations, `wp-config.php`.
2. **Propose** `.opengate/profile.json`: `detected` (facts for the reviewer) + `policy` (ask rules). Rules are generated from facts only: Write/Edit/MultiEdit of a risky path → `ask`; Bash of a deploy-class command (`<pm> run deploy|release|publish|migrate…`, `npm publish`, `php artisan migrate`, `alembic upgrade`, `manage.py migrate`, `make deploy`) → `ask`. The test command is informational; it is never allowed or auto-approved.
3. **Accept like repo-policy.** The profile applies only when its contractHash (same canonicalisation as `repo-policy-pin.ts`) is pinned by `opengate repo profile --accept` — operator terminal only (`agentRefusal`), receipted `RepoProfileAccepted`, pinned in the existing `repo-policy-pins.json` keyed by the profile path, and a governance verb the gate itself asks about (`policy.ts`). **No first-use trust** (unlike policy.json): an unaccepted or edited profile is ignored, because it adds restrictions only and ignoring it is the safe direction; it does not freeze the repo's tools.
4. **Tighten only, enforced at load, not by convention.** `acceptedProfileRules` keeps only `ask`/`deny` rules and copies only `tool`, `argMatches`, `action`, `reason`; `allow`/`route` rules, `default`, `allowHosts`, `expires`, `when` and every other key in the file are discarded. Accepting a hand-edited loosening profile still cannot loosen. The rules are appended to the project layer (`decideLayered`: home decides first; project may only raise).
5. **CLI:** `opengate repo profile [--show | --write | --diff | --accept] [--dir <repo>] [--json]`. `--show` (default) prints the proposal and the acceptance state and writes nothing; `--write` writes the proposal (not applied); `--diff` compares a fresh detection with the file on disk (exit 1 on drift or no file); `--accept` pins.
6. **Gate cost:** `gate-cmd.ts` does one `existsSync(.opengate/profile.json)` per call and imports `repo-profile.ts` dynamically only when it exists. The static graph is unchanged (limit 85, `gate-latency-fixes.test.ts`).

## 3. Not decided / left out
- Allow rules for detected test commands (would loosen; needs its own ADR and an operator-chosen scope).
- Re-detecting on every session or a doctor line for a stale profile; `--diff` is the manual form.
- Deep monorepo walks, language servers, executing the repo's tooling to learn more.

## 4. Consequences
A repo can ship a reviewable profile; the operator sees facts and rules, accepts once, and any later edit (including a hostile `git pull`) silently drops back to the operator's own policy until re-accepted. Cost: one stat per gate call in every repo.
