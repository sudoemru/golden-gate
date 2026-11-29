# lockdown

For a session that may only read: the shell, every file-writing tool and the web are denied; Read, Grep and Glob still run.

## Install

```
opengate policy pack apply lockdown
opengate policy compile
```

Add `--project` to write into `.opengate/policy.cedar` instead of the home policy. `opengate policy pack remove lockdown` undoes it.

## What it denies

Bash, Write, Edit, MultiEdit, NotebookEdit, WebFetch and WebSearch — every call, whatever its arguments.

## What it does not cover

Only the tools named above. An MCP server's tools have their own names and are not in this list; gate them with your own rules (or `opengate init --mcp-proxy`). A subagent's tool calls pass through the same gate, so it is held to the same pack.

## Layering

Forbid-only: it adds denies on top of your policy and can never loosen it (a pack with `permit` is refused, ADR-005).
