# Back up and restore

Two kinds of backup, for two failures.

## Local copy

```sh
opengate backup                       # verified copy in ~/.opengate/backups (keeps 3 by default)
opengate backup --list
opengate backup --rehearse latest     # prove the newest one restores
```

A local copy survives a bad edit, not a dead disk.

## Off-machine copy on storage you own

Use a hub type sync uses: `folder:`, `ssh://`, `s3://`, `webdav(s)://`, `git:`. Use a folder or bucket of its own, not your sync hub.

```sh
export OPENGATE_BACKUP_KEY='a passphrase of 16+ characters you will not lose'   # else the sync key is used
opengate backup --to s3://my-bucket/gate-backups --keep 7
opengate backup list   --from s3://my-bucket/gate-backups
opengate backup verify --from s3://my-bucket/gate-backups      # the drill: writes nothing
opengate restore --from s3://my-bucket/gate-backups --target ~/recovered-home
opengate backup schedule --to s3://my-bucket/gate-backups --time 03:15
```

- **Sealed before it leaves.** The ledger (with the memory distilled from it) and `policy.json` are cut into fixed-size pieces and encrypted with AES-256-GCM on this machine. The hub sees directory names, counts and sizes. A wrong key opens nothing; an altered, missing or swapped piece is named, not skipped.
- **A backup is as good as its drill.** `verify` downloads, authenticates every piece, checks size and sha256 against the manifest, walks the ledger's hash chain on the unpacked copy and compares its head with the manifest, without touching your home. `restore` runs the same drill first.
- **Restore is cautious.** It refuses a non-empty home without `--force`, and with it sets current files aside as `*.pre-restore-<stamp>` instead of deleting them. Restoring into a fresh `--target` first is a good habit.
- **Keep the key apart from the machine.** If the machine burns, so does its keychain. Store the passphrase elsewhere, such as a password manager. Without it nobody can open the backup, including us.
- **Scheduling is yours.** `backup schedule` prints the cron, systemd timer, launchd or `schtasks` line and records the intent; it installs nothing. Once recorded, `opengate doctor` warns when the last success is older than 26 hours. Keep the key and hub credentials in a 0600 env file the job reads.
- **Retention** (`--keep`) deletes only backups it made, and only on hubs that can delete (folder, ssh, s3, webdav). On git and http hubs nothing is removed and it says so.

## Upgrading from 0.9.0-beta.7 (ledger hash v2, signed backups)

Rehearsed on a real beta.7 ledger in a throw-away `OPENGATE_HOME` (25 events, one anchor, one local and one hub backup, all made by beta.7):

- **The ledger needs nothing from you.** `opengate verify` passes on the first run. The first event the new build writes is a `HashSchemeUpgraded` receipt; from then on new events carry `payload_bytes` in their hash. Anchors taken before the upgrade still verify (`verify --anchor <old file>`), and so do anchors taken after.
- **Old backups are unsigned.** beta.7 did not sign them. `backup --rehearse`, `backup verify`, and `restore` refuse them with `signature UNSIGNED … refused`, and write nothing.
- **To use one anyway**, run it yourself in a terminal with `--allow-unsigned`:
  `opengate restore --from <hub> --id <id> --target <dir> --allow-unsigned`. The flag is refused for an agent identity and for any session without a terminal ("the operator's call"). Under a pty it restored the beta.7 hub backup (27 events, chain verified) and the restored ledger verified.
- **A signature that is present but wrong is never accepted**, with or without the flag.
- **After the upgrade, take a fresh `opengate backup` (and `backup --to`)**: it is signed with this device's key. A new machine needs `--pubkey <file|base64>` to check it.

## Tested hubs

Folder, S3 and WebDAV hubs are exercised in the test suite. ssh, git and server hubs share the interface but have no backup test yet.

## Not a backup

`opengate maintain` writes a readable, redacted mirror. It is not a backup.
