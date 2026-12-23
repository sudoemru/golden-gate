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

## Running processes

A halt denies the *next* call; a build, a dev server or a scan that an agent already started would keep running. So `halt` also stops the child process trees of the governed sessions on this device (SIGTERM, then SIGKILL after about 1.5 s to anything that ignored it), and says how many it stopped.

- The recorder (`opengate hook`) notes, once per session, which harness process it runs under (`pids.json` in the opengate home, mode 0600: pid, start stamp, session). `halt` walks the descendants of each recorded harness that is still the same process. A reused pid is never touched, and neither are the harness itself (it keeps running and is denied), the halting process and its parents, or opengate's own `gate`/`hook` helpers.
- `opengate halt --keep-processes` skips this and only denies calls. The receipt (`HaltSet`) lists what was stopped.
- Limits: a process that detached from its parent (a daemon, a double fork) is no longer in the tree and keeps running; Windows is not covered; the stop is local, the halt record is what syncs.

## With sync

If sync is configured, the halt state travels as a signed, encrypted record to your other devices; the last write wins by origin time. A peer on an older build refuses the record visibly instead of ignoring it. Propagation is as fast as your sync (the sync agent, or the next pull at session start), not instantaneous.

## Limit

Tamper-evident, not tamper-proof. An agent running as you could still edit `halt.json` outside the gate's sight.
