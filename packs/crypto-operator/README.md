# crypto-operator

For anyone running an agent near wallets or keys: denies writing wallet/key material and denies the CLI commands that actually broadcast a transaction or a trade.

## Install

```
opengate policy pack apply crypto-operator
opengate policy compile
```

Add `--project` to write into `.opengate/policy.cedar` instead of the home policy.

## What it denies

- Writing or editing anything matching `*wallet*`, `*keystore*`, `*.pem`, or `*private*key*`
- `cast send`, `forge script … --broadcast`, `forge create … --broadcast`
- `solana transfer`, `spl-token transfer`
- `curl` straight at a known RPC provider (Infura, Alchemy) or an `eth_sendRawTransaction` call

## Why deny, not ask

Cedar's `forbid` compiles to a hard `deny` — this subset has no lesser
severity (`src/cedar.ts`). A broadcast transfer is not something to
reconsider after the fact, so this pack refuses outright rather than asking.

## What it does not cover

Trading and RPC tooling is too varied to enumerate; the patterns above cover
the common CLIs (Foundry, Solana) as a starting point. Extend
`packs/crypto-operator/policy.cedar` with more `forbid` statements for
whatever else runs on this machine, then re-apply.

## Layering

This pack only tightens (ADR-005): applying it to a project cannot loosen
whatever the home policy already decided, and a pack containing `permit`
would be refused by `opengate policy pack apply` outright.
