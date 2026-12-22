# Ask a remote model

`opengate ask` can also send a prompt to a provider on the internet: the Anthropic Messages API (`kind: "anthropic"`) or
any OpenAI-compatible chat API (`kind: "openai"`). Two things are different from a [local model](local-models.md), and
every surface says so:

- **The prompt leaves this machine**, to the one host the provider's entry names.
- **The call costs money.** Before anything is sent, the call's worst case is checked against limits you wrote.

Everything else is the same: prompt only (no tools, no files), the answer is untrusted text, the receipt holds no text,
and the gate never reads the configuration.

## Set it up

In your own terminal (an agent session is refused):

```bash
opengate model add claude --kind anthropic --url https://api.anthropic.com \
  --model <model-id> --alias smart \
  --price-in <USD per million input tokens> --price-out <USD per million output tokens> \
  --per-call-usd 0.5 --per-session-usd 3 --per-day-usd 10 \
  --scope ~/work/myproject
opengate model key set claude          # type or paste the key; nothing is echoed
opengate model test smart              # GET /v1/models with the key: no prompt, nothing billed
opengate ask --model smart "2+2?"
```

The prices and the three limits are **yours to write**: there is no built-in price table and no default ceiling. A remote
provider without a price for its model, or a file without the three money limits, rejects the whole file — the layer stays
off and `opengate doctor` says why. The numbers above are an example, not a recommendation.

`~/.opengate/models.json` then holds:

```json
{
  "version": 1,
  "providers": {
    "claude": {
      "kind": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "scope": ["~/work/myproject"],
      "prices": { "asOf": "2026-12-17", "perMTok": { "<model-id>": { "in": 3, "out": 15 } } }
    }
  },
  "aliases": { "smart": ["claude/<model-id>"] },
  "limits": { "perCallUsd": 0.5, "perSessionUsd": 3, "perDayUsd": 10 }
}
```

| Field | Meaning |
|---|---|
| `kind` | `"anthropic"` (key sent as `x-api-key`) or `"openai"` (key sent as `Authorization: Bearer`). |
| `baseUrl` | `https://` and a public host name. No address literal, no user info, no query string. |
| `hosts` | The egress map entry: the only hosts this provider may be reached at. Default: `api.anthropic.com` / `api.openai.com`. Another host (a gateway, another OpenAI-compatible vendor) must be listed here by you. |
| `key` | Where the key comes from — a **reference**, never a value: `"store"` (default; `opengate model key set <name>`), `"env:NAME"` or `"vault:NAME"`. A key, token or header written into this file rejects it, and the value is not echoed in the error. |
| `prices.perMTok.<model>` | US dollars per million tokens, `in` and `out`, both above zero. The models listed here are the only ones the provider may be asked for. |
| `prices.asOf` | The day you read those prices. After 60 days amounts are shown with `~`. |
| `allowProxy` | `true` lets this provider be reached through the process's proxy (`HTTPS_PROXY` with `NODE_USE_ENV_PROXY`). Default `false`: a proxied process is refused. |
| `limits.perCallUsd` / `perSessionUsd` / `perDayUsd` | Ceilings for one call, one session within 24 hours, and one UTC day. |
| `localOnly` (top level) | Directories where **no remote provider is used**, whatever a provider's own scope says. |

## The budget

```
input tokens~  = request bytes ÷ 4 × 1.25                      an estimate, shown with ~
worst case     = input tokens~ × in-price + max_tokens × out-price
```

`max_tokens` is sent with every request, so the output side of the worst case is a hard cap. A call is accepted only when

- its worst case is at most `perCallUsd`,
- this session's charges in the last 24 hours plus the worst case are at most `perSessionUsd`,
- today's (UTC) charges plus the worst case are at most `perDayUsd`,

decided and written in **one** ledger write transaction, so parallel calls cannot both take the last of the budget. A call
that does not fit is refused **before anything is sent** (exit 2), with the numbers.

A "session" groups calls for `perSessionUsd`:

- a call from an agent session (Claude Code, Codex) belongs to that harness session;
- a call typed in a plain terminal belongs to **that terminal**: the process that ran `opengate` (your shell, or the
  script that called it). Two terminal windows are two sessions; closing a terminal ends its session;
- an agent that passes no session id shares one session per agent name (`agent:<name>`), so opening a subshell does not
  give it a fresh ceiling;
- the optional MCP server without a harness id is one session per server process.

A new terminal gets a new session ceiling. What covers **everything together** is the day: `perDayUsd` (and
`perDayCalls`) count every session of the UTC day.

What a call is charged afterwards:

| Outcome | Charged |
|---|---|
| Refused before sending (endpoint, proxy, DNS check) | nothing — the reservation is released |
| Done, the provider reported its tokens | tokens × your price table |
| The provider refused the request (HTTP 4xx) | a known $0 |
| HTTP 5xx, a broken or oversized answer, no usage reported, the caller died | **the whole reservation** — an unknown cost is never booked as zero |

**What this promises:** no call is *accepted* past the limits known at that moment. **What it does not:** that the
provider's invoice equals these amounts. The input side is a byte estimate before sending, the cost afterwards is computed
from *your* price table, and a provider bills by its own rules (caching, tiers, minimums).

## Client repositories

Two ways to keep a repository's prompts on this machine:

```json
// <project>/.opengate/models.json — travels with the repository
{ "version": 1, "remote": false }
```

```json
// ~/.opengate/models.json — the operator's own list; cannot be undone by a project file
{ "localOnly": ["~/work/clients"] }
```

With either, an alias that has only remote providers is refused there (`remote-off`), and an alias with a local fallback
uses the local one. A project file can also narrow the egress map to some of its hosts (`"egress": ["api.anthropic.com"]`)
and lower any limit. It can never add a provider, a host, a model, or raise a limit: what it asks for beyond the home file
is ignored and named by `opengate model list`.

## What is recorded

`ModelCallStarted` (the reservation) and `ModelCall` (the outcome) carry: provider, kind, model, alias, the origin, the
egress entry (`host` and the allowed list), the addresses the name resolved to, sizes, token counts, the reserved amount,
the price used and its date, the cost and its basis (`table` / `provider-refused` / `not-sent` / `unknown`), timing, and
SHA-256 digests of the prompt and the answer. **No prompt text, no answer text, no key.** `opengate waste` sums the known
costs in its `ask` row.

## What is not promised

- **What the provider does with your prompt** — retention, training, logging — is the provider's policy, not something
  Golden Gate controls or can verify.
- **A credential in the prompt is refused by pattern.** One that matches no pattern is sent like any other text.
- **The address check is a guard, not a pin.** Before sending, the host name must resolve to public addresses only (a name
  that resolves to a private, loopback, link-local or metadata address is refused) and redirects are never followed. The
  connection itself is made by Node's `fetch`, which resolves the name again; what binds it to the provider is the TLS
  certificate for that host name.
- **A key in the sealed file is not hidden from a process running as you** (see the key section of the
  [local guide](local-models.md)).
- **Not tested live.** Every test of this path runs against a fake provider on loopback; no real Anthropic or OpenAI
  endpoint was called while building it. Run `opengate model test` and one small `ask` yourself before relying on it.
