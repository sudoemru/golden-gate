# agency

For a machine shared across client workspaces: denies any client's secret file and denies the commands that actually ship something to production.

## Install

```
opengate policy pack apply agency
opengate policy compile
```

Add `--project` to write into `.opengate/policy.cedar` instead of the home policy — a per-client repo is a natural place for this.

## What it denies

- Writing or editing `.env*` in any client's directory
- `vercel … --prod`, `netlify deploy … --prod`, `pm2 deploy … production`, `git push … production`

## Per-client approval routing (not in this file)

A real agency wants a different approver per client scope — Cedar compiles to
`Rule[]` only, and has no way to express `policy.approvers` (2.43,
`docs/plans/2026-09-17-p4-approver-scope.md`), so that half has to be
hand-written into the **home** policy (`ADR-005`: a project cannot add
approvers, only the home policy can). Shape:

```json
{
  "approvers": [
    { "scope": "/Users/you/clients/acme", "via": "telegram", "to": "OPENGATE_TG_CHAT_ACME" },
    { "scope": "/Users/you/clients/globex", "via": "smtp", "to": "OPENGATE_SMTP_TO_GLOBEX" }
  ]
}
```

## Why deny, not ask

Cedar's `forbid` compiles to a hard `deny` — this subset has no lesser
severity (`src/cedar.ts`). This pack denies the risks every client shares;
anything that should instead route to a specific human is an `approvers`
scope, not a Cedar rule.

## Layering

This pack only tightens (ADR-005): applying it to a project cannot loosen
whatever the home policy already decided, and a pack containing `permit`
would be refused by `opengate policy pack apply` outright.
