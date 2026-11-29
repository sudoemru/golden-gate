# Team

`opengate team` works without a server. Each member has an ed25519 signing identity, the roster is kept as receipted ledger events, and members exchange signed bundles through a shared folder you already have (a synced drive, a network share, a git checkout).

```sh
opengate team init --name ana
opengate team add bo --pubkey ./bo.pub --role contributor
opengate team push ./shared-folder --scope /path/to/project
opengate team pull ./shared-folder
opengate team list
```

## What a bundle is

A scope exported as a signed JSON bundle (`opengate export --scope <dir> --out bundle.json`, signed with `OPENGATE_BUNDLE_KEY`) and imported on the other end with `opengate import-bundle`. Imports are redacted, linkage-verified and signature-verified rather than re-hashed. Facts are selected by their own scope, with cited events from other scopes carried as redacted receipts; `--strict-scope` keeps the narrower behavior.

## Team versus device sync

[Sync](sync.md) is one person across several machines, and shares the encryption key. `team` is several people, each with their own key, exchanging signed bundles. Use sync for your laptop and your server; use team for a colleague.

## Limits

There is no team panel and no hosted service. Hosted cloud sync, a team panel and mobile approvals are planned as a paid layer; the engine stays MIT, and one person on one machine never pays.
