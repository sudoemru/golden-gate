# Sync

Sync keeps your brain (facts, notes, todos, goals) and your policy in step across your own machines, through a hub you choose. It is a preview: it has been run live between Linux containers, not yet between two physical machines.

## How it works

- Pair devices once: `opengate devices pair --hub <hub>` on the first machine prints a code, `opengate devices join <code> --hub <hub>` on the second. The sync key is transferred once, during pairing.
- Every record is encrypted and signed on the device before it leaves. The hub sees directory names, counts and sizes, never plaintext.
- `opengate sync now` pushes, then pulls. Failed pushes stay queued. `opengate sync status` shows each hub's reach and lag. `opengate sync agent install` keeps a device in step when no session runs.
- Ordering rests on each device's record chain (`device`, `seq`, `prev-hash`), not on clocks, so a device with a wrong clock does not break convergence.

## Hubs

| Hub | Form |
|---|---|
| a folder | `folder:<path>` |
| any SSH host | `ssh://host/path` |
| a git repo | `git:<url>` |
| S3-compatible storage | `s3://bucket/prefix` (custom endpoint: `OPENGATE_S3_ENDPOINT`) |
| WebDAV | `webdav(s)://host/path` |
| one you run | `opengate hub serve`, devices use `http(s)://host:port` |

## What syncs by default

The brain layer and policy. Raw ledger events stay home unless you opt in with `"layers": {"ledger": true}` in `sync.json`. Put `"policy": "local"` there to opt out of policy sync. A policy change that arrives from a peer is a receipt (`PolicyChanged` with `via` set to `sync:<device>:<n>`), and `opengate gate replay --policy synced` shows what it would do to your real calls.

## Removing a device

`opengate devices remove <name>` from any device. The removed device reads nothing new (the others move to a new epoch key) and its new records are refused.

## Limits

Pulling loads an unapplied queue per hub into memory; a very large first sync should use a deadline. The full list of what is and is not guaranteed is in [Sync guarantees](../sync-guarantees.md) (Turkish).
