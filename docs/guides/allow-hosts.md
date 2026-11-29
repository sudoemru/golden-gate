# Allow a host

Built-in rules ask before `curl`, `wget`, `nc`, `ssh`, `scp`, `git push|clone <URL>` and inline `node -e` or `python -c` fetches reach a host that is not on the allowlist. The built-in list is package and code registries plus loopback: github.com, npmjs, pypi, crates.io, golang.org, rubygems, maven, nuget, docker.io, ghcr.io.

To stop being asked about a server you trust, add it to `allowHosts` in your **home** policy, `~/.opengate/policy.json`:

```json
{
  "version": 1,
  "default": "allow",
  "rules": [],
  "allowHosts": ["myserver.example", "203.0.113.9", "192.168.*.*"]
}
```

## Matching

- A domain covers its subdomains: `myserver.example` also allows `api.myserver.example`.
- An IP is exact.
- `*` matches one label: `192.168.*.*` matches any address in that range.

## Constraints

- Home policy only. A project's `.opengate/policy.json` can only tighten, so its `allowHosts` is never read.
- It only silences the egress asks for the hosts named. Secret-exfiltration denies and every other rule are unchanged.
- An `ask` still needs a human. For an unattended agent that is a block, so this is how you let a known host through without one.
- `opengate doctor` names a malformed `allowHosts`.

## One-off instead

For a temporary exception, `opengate policy allow "curl https://myserver.example" --for 2h` adds an allow rule that expires by itself (30 days at most, home policy only). If the clock is missing or the limit is unreadable, the rule does not match.

## Stricter instead

`OPENGATE_OUTBOUND=strict`, or `"outbound": "strict"` in the policy, also asks about pushes, pull requests, POSTs and mail. In `auto` and `bypassPermissions` those become denies, which is the point for an unattended agent.
