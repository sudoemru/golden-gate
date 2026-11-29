# read-only

For a session that should look but not change anything: every file-writing tool is denied, and the shell's common writers are denied by pattern.

## Install

```
opengate policy pack apply read-only
opengate policy compile
```

Add `--project` to write into `.opengate/policy.cedar` instead of the home policy. `opengate policy pack remove read-only` undoes it.

## What it denies

- **Exactly:** the Write, Edit, MultiEdit and NotebookEdit tools, whatever the path.
- **By pattern (best effort):** in a Bash command, any `>` (redirects, including `2>/dev/null`), `tee`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `sed -i`, `ln`, `chmod`, `git commit|push|checkout|reset|apply`, and `npm install`, `pnpm add`, `yarn add`, `pip install`.

## What it does not promise

A shell can change a file in more ways than any list can name — an interpreter one-liner, a build tool, a program that writes on its own. The tool half of this pack is exact; the shell half is a strong filter, **not proof that nothing is written through Bash**. If that proof matters, use `lockdown`, which refuses the shell entirely.

The patterns are plain substrings, so they are strict: `2>/dev/null` counts as a redirect, and `scp` contains `cp`. That is deliberate for a read-only session.

## Layering

Forbid-only: it adds denies on top of your policy and can never loosen it (a pack with `permit` is refused, ADR-005).
