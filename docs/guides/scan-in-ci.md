# Scan in CI

Golden Gate has a few commands that make useful CI checks because they exit non-zero on a problem and print nothing sensitive. None needs a model, an account or the network.

## Keep credentials out of what you publish

```sh
opengate redact path/to/file --check
```

Prints each finding by kind (`secret-assignment`, for example), never the value. Exit 0 means clean, exit 2 means a credential is present. Run it over anything you attach to an issue, commit as a fixture or publish: exported bundles, diagnostics files, copied logs.

```sh
for f in docs/fixtures/*.txt; do opengate redact "$f" --check || exit 1; done
```

`opengate diagnostics` writes one local, redacted support file you can attach to an issue; nothing is sent anywhere.

## Check that a ledger has not been rewritten

If you ship a ledger or a backup as a CI artifact:

```sh
OPENGATE_HOME=./artifact-home opengate verify
```

Exit 0 means the hash chain is intact. Pair it with `opengate anchor` (signs the chain head, which you store outside the machine) and `opengate verify --anchor <file>` to prove an anchored head is still in the chain.

## Keep generated policy in step with its source

If you author policy in Cedar (`.opengate/policy.cedar`), fail the build when `policy.json` is out of date:

```sh
opengate policy compile --check
```

## See what a policy change would have done

```sh
opengate gate replay --policy ./candidate-policy.json --days 30
```

Replays your real recent calls against a candidate policy and prints the differences. It changes nothing. It needs a ledger with history, so it fits a workstation job better than a clean runner.

## Check that an install works

```sh
opengate doctor --json
```

Exit 1 means at least one check failed; the JSON lists each check with its fix. On a runner with no agent installed, expect "no supported harness found". Run it after `opengate init` in the job, or look at specific checks.

## A GitHub Actions sketch

```yaml
- uses: actions/setup-node@v4
  with: { node-version: 22 }
- run: npm install -g ./sudoemru-open-gate-0.9.0-beta.7.tgz      # from your release artifact
- run: opengate redact build/diagnostics.txt --check
- run: opengate policy compile --check
```

Use your own tarball path; the package is not on npm yet.

## Do not

Do not run governance commands (`approve`, `halt`, `policy allow`) from CI against a real home. Use a temporary `OPENGATE_HOME`.
