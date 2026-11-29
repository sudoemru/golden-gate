# Halt

`opengate halt` is the kill switch. While it is in force, the gate denies every tool call except reading files inside the project (`Read`, `Glob`, `Grep` by default; `haltAllow` in your home policy changes that list).

```sh
opengate halt --reason "agent is looping" --for 1h
opengate halt status
opengate resume
```

## How it behaves

- It is checked before any rule, mode or approver. An `ask` that a phone approver would accept is still a deny. The normal decision still runs on the reads that pass, so a halt only tightens.
- A timed halt (`--for`) ends by itself. A `halt.json` the gate cannot read counts as a halt.
- `halt` and `resume` are human-only. An agent identity, or a shell with no terminal, is refused. The gate also asks about the command text and about writes to `halt.json`, so an agent can neither stop nor restart the others.
- `doctor`, the MCP `status` tool and the panel lamp show a halt in force.

## With sync

If sync is configured, the halt state travels as a signed, encrypted record to your other devices; the last write wins by origin time. A peer on an older build refuses the record visibly instead of ignoring it. Propagation is as fast as your sync (the sync agent, or the next pull at session start), not instantaneous.

## Limit

Tamper-evident, not tamper-proof. An agent running as you could still edit `halt.json` outside the gate's sight.
