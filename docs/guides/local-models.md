# Ask a local model

`opengate ask` sends one prompt to a model **you** configured and hands the answer back as data. This page is the local
case:

- **A local provider.** The endpoint must be loopback (`localhost`, `127.0.0.0/8`, `[::1]`) and speak the
  OpenAI-compatible `chat/completions` API (Ollama, LM Studio, llama.cpp server, vLLM…). A local provider has no key and
  no price, and nothing leaves this machine. A provider on the internet is a different kind with its own rules:
  [Ask a remote model](remote-models.md).
- **Prompt only, plus the files you name.** No tools are offered to the model. Nothing is attached unless you pass
  `--file <path>` (repeatable, terminal only — the MCP tool takes no files): files of the project you are in, sent
  after the redaction pass, at most `limits.maxFileBytes` (default 262144) together. A credential file (`.env`,
  `*.pem`, `id_*`, a keychain…), anything under `.ssh`, `.opengate`, `.hermes` and the like, or a file outside the
  project (the real path decides) refuses the whole call. The receipt lists each file's path, size and SHA-256 — never
  its text. The scan knows credential shapes and the values Golden Gate holds; a secret in a shape nobody knows is
  not masked. Whatever comes back is text.
- **Off until you configure it.** With no `~/.opengate/models.json` nothing changes anywhere, and the gate never reads
  that file.

The design and its limits are written down in the model layer decision record (ADR-036) and the threat model (T-27.x).

## Set it up

Run this in your own terminal (an agent session is refused: who may talk to which model is the operator's call):

```bash
opengate model add ollama --url http://127.0.0.1:11434/v1 --model qwen3:14b --alias local --scope ~/work/myproject
opengate model test local        # GET <base>/models: sends no prompt, counts no call
opengate ask --model local "2+2?"
```

That writes `~/.opengate/models.json` (mode 0600):

```json
{
  "version": 1,
  "providers": {
    "ollama": { "kind": "local", "baseUrl": "http://127.0.0.1:11434/v1", "scope": ["~/work/myproject"] }
  },
  "aliases": { "local": ["ollama/qwen3:14b"] },
  "limits": { "perDayCalls": 200, "maxOutputTokens": 1024, "timeoutMs": 120000, "maxPromptBytes": 200000 }
}
```

| Field | Meaning |
|---|---|
| `providers.<name>.scope` | Directories the provider may be called from. Matched on the real path, by segment (`~/work/app` does not cover `~/work/app-old`). **No scope = usable nowhere**; `"*"` = anywhere. `model add` defaults to the current directory. |
| `providers.<name>.models` | Optional: the only model names this provider may be asked for. |
| `aliases.<alias>` | Ordered `provider/model` targets. The first one whose provider is in scope is called. There is no automatic fallback on failure yet. |
| `limits.perDayCalls` | Accepted calls per UTC day, all models together. **A volume cap, not a money cap.** |
| `limits.maxOutputTokens` | Sent as `max_tokens` with every request. |
| `enabled: false` | Switches the layer off without deleting the file. |

A project may carry `<project>/.opengate/models.json`. It can only **narrow**: pick a subset (`"providers": ["ollama"]`,
`"aliases": ["local"]`), lower a limit, or switch the layer off there (`"enabled": false`). Anything else in it is ignored
and named by `opengate model list`.

## What you get back

```bash
opengate ask --model local "2+2?" --json
# {"status":"done","text":"4","alias":"local","model":"ollama/qwen3:14b","origin":"http://127.0.0.1:11434",
#  "usage":{"inputTokens":7,"outputTokens":1,"estimated":false,"costUsd":0,"costBasis":"local"},"receipt":42,…}
```

Exit code 0 = done, 2 = refused before anything was sent, 1 = failed. When the provider does not report token counts they
are a bytes÷4 **estimate** (`"estimated": true`, shown with `~`).

Each call leaves a `ModelCall` receipt: provider, model, the real origin, sizes, token counts, timing, and SHA-256 digests
of the prompt and the answer. **The text itself is not stored** — not in the ledger, not in any other file. A digest of a
short, guessable prompt can be matched by someone who can read the ledger and guesses the prompt.

`opengate doctor` shows a "model layer" line once the file exists; `opengate waste` has an `ask` row.

## Keys for a remote provider

A [remote provider](remote-models.md) needs an API key. It never goes in `models.json` (a key, token or header field
there rejects the file) — it lives in the key store:

```bash
opengate model key set anthropic        # type or paste it; nothing is echoed
printf '%s' "$KEY" | opengate model key set anthropic --stdin    # from a provisioning script
opengate model key                      # names and places — never a value
opengate model key test anthropic       # opens it and discards it; shows nothing, sends nothing
opengate model key rm anthropic
```

- **Where it goes.** The OS keychain when this machine has one (macOS Keychain, Linux Secret Service, Windows DPAPI, or
  the passphrase vault you opted into). Otherwise a sealed file: `model-keys/<provider>.sealed` under the data directory,
  AES-256-GCM under a random master key in `model-keys/master.key`; directory 0700, files 0600. `OPENGATE_MODEL_KEY_STORE=file`
  forces the sealed file (a headless box where `secret-tool` is installed but no session bus runs).
- **What the sealed file is worth.** The master key is on the same disk and belongs to the same user. The file keeps a key
  out of `models.json`, out of a backup or sync of a single file, out of a diagnostics bundle and out of the ledger, and it
  refuses to open when group or others can read it. It does not keep the key from a process running as you.
- **What never happens.** The value is never a command-line argument (`model key set <provider> <value>` is refused and
  stores nothing), never printed, never in an error message, never in the ledger: the `ModelKeyChanged` receipt carries the
  provider, `set`/`rm`, the place and who did it. An agent session cannot set or remove a key.

## From an agent (MCP)

The model tools live in a **separate, optional** MCP server so the core server's schema does not grow:

```bash
claude mcp add opengate-models -- opengate mcp-models
```

It has two tools: `models` (what is usable from here, and what is and is not promised) and `ask` (an alias and a prompt).
No tool input can name an endpoint, a key, a limit or a directory, and there is no tool that changes configuration. The
answer comes back labelled as untrusted data, with control and invisible characters neutralised.

## What is not promised

- **The answer is untrusted text.** It can be wrong and it can contain instructions. Nothing in Golden Gate runs anything
  on a model's behalf; if the host agent acts on an answer, that is the host's own tool call and the gate judges it.
- **Injection screening does not reliably follow a model answer.** On Claude Code, Codex and Hermes the recorder sees tool
  results, so an answer is screened like any other tool result (a smoke alarm, not a filter). On other harnesses no such
  promise is made; the `models` tool says which case applies.
- **"Local" is a promise about the address, not about who listens there.** A port forward on loopback carries the request
  elsewhere, and another process of your user can own the port.
- **A prompt that looks like it carries a credential is refused**, by pattern. A secret that matches no pattern is sent
  to the local model like any other text.
