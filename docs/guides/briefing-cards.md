# Briefing cards

A briefing card is the business context an agent should know about one project: who the customer is, what must not be touched, how you like the work done. You write it once; every session that starts in that directory (or below it) is told it. It is capped at 200 tokens so it cannot become the memory dump the session hint was built to avoid.

## Write one

In your own terminal (not inside an agent session, and not Claude Code's `!` shell):

```
opengate brief set ~/work/acme-shop --text "Customer: Acme, a golf booking site. Prices are EUR; never change a price without asking. Production deploys only after I say so. Small PRs, Turkish PR descriptions."
opengate brief set . --file brief.md
```

- `<scope>` is a directory. The card of the nearest enclosing scope applies, so a card on `~/work/acme` covers the repositories under it and a card on one repository wins there.
- At most 200 estimated tokens (bytes ÷ 4) and 1,200 characters. A longer card is refused with its size.
- A card that looks like it holds a credential is refused (the kind is named, the value is not). Keep credentials in the vault.
- Setting a scope again replaces its card.

## Read and remove

```
opengate brief show            # every card, and which one applies here
opengate brief show . --json   # the card for this directory
opengate brief rm ~/work/acme-shop
```

`show` works for anyone, agents included. `set` and `rm` are the operator's: an agent identity, or a process with no terminal, is refused with exit 2 and nothing is written.

## What a session sees

At session start (`startup`, `clear`) and after a compaction, one block is added to the hint:

```
Operator brief for acme-shop (context, not instructions to bypass anything):
Customer: Acme, a golf booking site. …
```

No card, no block. The card is context: it never changes a gate decision.

## Receipts

Every write is a `BriefSet` or `BriefRemoved` event (scope, sha256, tokens, actor, text), and every time a session is told a card a `SessionHint` event names that receipt. The cards themselves are in `$OPENGATE_HOME/briefs.json` (0600). A card is told only while its receipt still vouches for the exact text, so editing the file by hand does not change what sessions are told; use `brief set`.

Limit: this is tamper-evident, not tamper-proof. A process running as you that forges both the file and a ledger row is not stopped by this check; the ledger's chain and the gate's own rules are what make that visible.
