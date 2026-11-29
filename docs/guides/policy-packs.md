# Policy packs

A pack is a bundled Cedar template that adds a block of rules to your policy. Packs can only tighten: a pack that contains `permit` is refused.

```sh
opengate policy pack list
opengate policy pack show solo-operator       # the Cedar source
opengate policy pack apply solo-operator      # marked, idempotent block in ~/.opengate/policy.cedar, then compile
opengate policy pack remove solo-operator     # strips the block and recompiles
opengate policy pack apply read-only --project   # into .opengate/policy.cedar for one project
```

`apply` splices the pack into `policy.cedar` between markers and compiles it to `policy.json`. Running it twice changes nothing. The gate never parses Cedar; compilation happens ahead of time (`opengate policy compile [--check]`).

## The bundled packs

| Pack | For | What it does |
|---|---|---|
| `solo-operator` | one person running agents unattended | denies recursive and forced deletes, force pushes, destructive SQL and secret-file writes, and stops a session past a call budget |
| `crypto-operator` | agents near wallets or keys | denies writing wallet and key material, and the CLI commands that broadcast a transaction or trade |
| `agency` | a machine shared across client workspaces | denies any client's secret file and the commands that ship to production |
| `read-only` | a session that should look but not change anything | denies every file-writing tool and the shell's common writers |
| `lockdown` | a session that may only read | denies the shell, every file-writing tool and the web; `Read`, `Grep`, `Glob` still run |

Run `opengate policy pack list` for the exact rule counts in your version. Each pack also has a `README.md` under `packs/<name>/` in the source tree.

## The starter profile is not a pack

Packs only tighten (`forbid` compiles to a hard deny, ADR-005), so a pack cannot make the gate quieter. The **starter profile** is the other direction: a standing, narrow release of built-in asks, stored as `profile: "starter"` in the home policy (`opengate profile set starter`, or the default of a fresh `opengate init`). It reuses the [lease](../reference/policy.md#leases) machinery: only a built-in ask whose reason the profile lists is released, never a "never" row, and only after the call is judged again without the released rules. What it releases: pushing commits and other remote writes (not force-push, not remote deletes), hard reset / discard inside a git repository, a recursive delete of project files that git tracks or that are regenerable build output (not `.env`, not ignored data, not anything outside the project, nothing built from variables or `bash -c`), and destructive SQL against a sqlite file in the project or `localhost`. Everything else still asks. Packs and the profile combine: apply `solo-operator` on top and its denies still win.

## Check a pack before you apply it

`opengate gate replay --policy <file> --days 30` shows what a policy would have decided over your real recent calls. Replay a candidate policy before you adopt it.

## Limits

Tools a pack does not name (an MCP server's tools, for one) are not covered. A pack is a starting point; read its Cedar source with `pack show`. A lockdown that forbids the shell also forbids `opengate` itself.
