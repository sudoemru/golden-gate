# Lockdown

Lockdown is an opt-in strict mode for secrets. Harnesses' own deny rules do not reliably cover `.env` and similar files, so Golden Gate can refuse to put their content in front of an agent at all.

## Turn it on

```json
{ "version": 1, "default": "allow", "rules": [], "secrets": "lockdown" }
```

in `~/.opengate/policy.json` (a project file may set it too; it only tightens), or export `OPENGATE_SECRETS=lockdown`. `opengate doctor` shows the state.

## What becomes a deny

Any call that would show the content of `.env*`, `.envrc`, `.mcp.json` (and `~/.claude.json`, `.cursor/mcp.json`), `~/.aws/credentials`, `~/.config/gh/hosts.yml`, `~/.docker/config.json`, `~/.netrc`, an ssh private key or `/proc/<pid>/environ`. That covers `Read`, `Grep`, `Glob`, `NotebookRead`, any tool with a path argument, and every shell verb not known to be content-blind. Path tricks are folded first: `./`, `//`, `..`, `$HOME`, quote splitting, brace expansion, globs, case and a symlink's target.

These still pass: `.env.example`, `.sample`, `.template`, `.dist`, `ls`, `rm`, `chmod`, `git add`, `cp .env.example .env`, `ssh -i key`, `--env-file` and `source`.

## What it does not cover

A directory-wide read that never names the file (`tar czf x .`, `grep -r KEY .`), `printenv` and `env`, and a link created and read in one command line. It is a gate, not a cage.

## Lockdown is not the lockdown pack

The bundled `lockdown` [policy pack](../guides/policy-packs.md) is a different thing: it denies the shell, every file-writing tool and the web for a session that may only read. Use `secrets: "lockdown"` to protect credential files, the pack to freeze a session.
