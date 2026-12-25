# ADR-037 · Ledger tiering (payload offload to cold segments) and a scheduled external anchor

**Status:** decision A **first layer implemented, off by default** (`src/ledger-tier.ts`, `opengate maintain --tier`,
`opengate verify --deep`; see §7). Decision B (scheduled external anchor), holds, anchor v2 and the other readers are not
implemented. Before this layer the only code was the read-only report `opengate ledger size` (`src/ledger-size.ts`).

**Plan:** v3 §3 rows 42 (data life cycle: tiering + hold) and 48 (external anchor), §7.2 F2 acceptance
(`du -sh ~/.opengate` ≤ 1.5 GiB after tiering), ledger E20 (hot ledger ≤ 300 MiB, home ≤ 1.5 GiB).

## 1. Context

Measured for plan v3 on the development host (not re-measured for this ADR): `ledger.db` 1,165,123,584 bytes plus a
64,164,912-byte WAL, 288,019 events (about 3.8 KiB of file per event), the whole home 4.4 GiB. The same plan lists
the gate's latency on that host with the ledger size as one suspected cause. Two facts about the ledger today:

1. **Nothing ever leaves `events`.** `maintain --retain` prunes derived data only (search index, the JSONL mirror,
   report files). That is the right contract for receipts, and it means the file only grows.
2. **The chain proves order, not survival.** `verify` shows that no row was edited one by one. A chain rebuilt from
   some point with every hash recomputed verifies too; ADR-018 closes that with a signed head (`opengate anchor`)
   that is worth as much as the place it is copied to. Today that copy is made by hand, and `doctor` warns only
   after 14 days.

Constraints that are not negotiable here: the hash material is a fixed contract (ADR-003; rule 6), there are no
runtime dependencies (rule 7), the recorder stays fail-open and the gate fail-closed (rule 1), and the ledger is
tamper-evident, not tamper-proof (rule 3).

## 2. Decision A — offload payloads, keep rows

**The cold-tier boundary is 90 days** (owner's agent, on the owner's behalf; may be overridden). **Events older than the boundary keep their row in the hot ledger and lose only their `payload` text, which moves into
immutable cold segment files.** The row skeleton stays: `id`, `ts`, `agent`, `session_id`, `event_type`,
`tool_name`, `cwd`, `payload_bytes`, `prev_hash`, `hash`.

Why rows stay:

- **Every id-based reference keeps working with no query change.** `memory_sources.event_id` is a real foreign key
  (the ledger opens with `foreign_keys = ON`); facts, notes, tasks and approvals cite event ids. Moving whole rows
  would need those references rewritten or the key dropped.
- **Counting stays in one place.** Coverage, latency, waste, the gate report and budgets count rows by type, agent
  and time. With the skeleton hot none of them needs to union two stores.
- **The row's own `hash` already commits to the payload.** The chain hash is computed over the plaintext payload
  (ADR-003). A cold payload that was altered no longer reproduces the `hash` stored in the hot row, so the cold
  store needs no trust of its own.

### 2.1 What a cold segment is

`$OPENGATE_HOME/cold/payloads-<firstId>-<lastId>.db`: a standalone SQLite file with one table
`payloads(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)`, holding each payload **exactly as it was stored** (a
payload sealed at rest stays sealed with the same associated data, so `OPENGATE_KEY` still opens it). Written once,
then mode 0400. Beside it a manifest with the same name and a `.json` suffix: id range, row count, bytes, SHA-256 of the file, schema version,
creation time, signed with the device key that signs anchors.

SQLite, not a new format: it is the one storage engine the project already has, a segment can be attached read-only
by the existing code, and a point lookup by id is a primary-key read. Segments beyond a second, later boundary may be
gzip-compressed with `node:zlib` ("frozen"); a frozen segment has to be expanded before it can be read.

### 2.2 What ties a segment to the chain

1. The hot row's `hash` (above): the per-row commitment, already there.
2. A receipt in the chain, `PayloadsTiered {segment, firstId, lastId, count, bytes, sha256}`, appended in the same
   transaction that clears the payloads. From then on every later hash, and so every later anchor, covers the
   segment's identity.
3. The anchor (decision B) carries a digest over the ordered list of segment manifests.

### 2.3 What stays hot regardless of age

- **State the gate or the brain reads from events:** standing grants and their revocations, approval requests and
  decisions inside their windows, budget counters, policy-change receipts, note-group status, capability cards,
  sync handoffs, operating-mode changes. The list is a named constant, reviewed like the recorder's event list; a
  type that is not on it and is read as state is a bug the tiering tests have to catch.
- **Receipts cited by a standing fact, an open task or an unresolved note.** `why` must show them without a cold
  read. How many bytes that pins is **not measured yet** and decides whether this exemption is affordable (§6).
- **Anything under a hold** (§2.6).

### 2.4 The operation

`opengate maintain --tier [--older-than 30d] [--apply [--expect-plan <hash>]]`, operator only, a governance verb
at the gate (it rewrites the ledger).

1. Dry run by default: prints what would move (the same numbers as `ledger size`) and a plan hash
   (`plan-hash.ts`); `--apply --expect-plan` refuses if the plan changed.
2. Refuses without a verified backup newer than the newest event it would touch, and without free disk for the
   segment.
3. Writes the segment to a temporary name, `fsync`, then **re-reads every payload from the segment and recomputes
   each row's chain hash against the hot row.** One mismatch and nothing is cleared.
4. Renames the segment into place, then in one transaction: sets those payloads to NULL with a marker column
   naming the segment, and appends `PayloadsTiered`.
5. `VACUUM` is a separate, optional step (it needs free space of about the file's size).

A crash before step 4 leaves the hot ledger untouched and a segment file to delete or reuse; a crash after it
leaves a complete state. Re-running is idempotent: rows already marked are skipped.

Needs a schema migration (the marker column and a `tiers` table), so it ships behind an explicit command and
never runs by itself in the first release.

### 2.5 Reading and verifying

- **Readers.** One function returns an event's payload: from the row, else from the segment the marker names.
  Callers that need old payloads (`why`, `history`, `bundle export`, `compliance`, `restore`) go through it. A
  missing or frozen segment reads as "payload offloaded to `<segment>`, not present here", never as an empty payload.
- **`verify` (default).** Hot rows with a payload: full recomputation, as today. Offloaded rows: link check
  (`prev_hash` equals the previous row's `hash`) plus the segment file's SHA-256 against the `PayloadsTiered`
  receipt. It says in its output that offloaded rows were checked by linkage and segment digest.
- **`verify --deep`.** Recomputes every hash, reading cold payloads. A segment that is absent is reported as
  absent with the id range that cannot be verified here; that is a different finding from a mismatch, and both
  are non-zero exits under `--deep`.
- **Re-keying** (`maintain --rekey`) has to re-seal cold segments too. They are rewritten as new files with new
  manifests and the receipt lists old → new digests; the plaintext hash, and so the chain, is unchanged.
- **Backup.** `backup` copies the hot file as today and lists the segments by digest; a segment is immutable, so
  it is copied once. The restore rehearsal checks that every listed segment is present and matches.

### 2.6 Hold

`opengate maintain --hold <scope>` / `--release <id>` (operator only, receipts `HoldSet` / `HoldReleased`): a
scope — a project directory, a session, an agent, a time range — is exempt from offload and from `--retain`
until released. `doctor` and `ledger size` show active holds and what they pin.

### 2.7 Alternatives rejected

| Alternative | Why not |
|---|---|
| Move whole rows to cold files | Breaks the `memory_sources` foreign key and every id lookup; every count over a window longer than the boundary would have to read two stores. |
| Delete old events (`--retain` on `events`) | Receipts are the product. A ledger that forgets cannot answer "why". |
| Compress payloads in place | The file does not shrink without a vacuum, every read pays CPU, and it is still one large file on the gate's path. Can be added later on top of offload. |
| Store less up front (redacted output + hash instead of raw output) | Worth doing and listed in the plan (E20), but it only slows growth; it does not shrink the 1.1 GiB that exists. Complementary. |
| A new segment format (JSONL + zstd, Parquet) | zstd and Parquet are dependencies (rule 7); a format of our own is a parser to maintain and to attack. |

## 3. Decision B — a scheduled external anchor

**The signed chain head is written to at least one place outside this machine every day, by an OS timer, and
`verify` and `doctor` check it.** The mechanism is ADR-018's; what changes is who runs it and how often.

- **Schedule.** Through the existing receipted scheduler (`schedule.ts`): `opengate anchor --to <target>` daily.
  Installing the timer stays an operator action; a machine without a timer keeps today's behaviour and today's
  14-day warning.
- **Targets**, any number, named in `$OPENGATE_HOME/anchor.json` (not the policy file; secrets only as
  environment or vault references):
  1. **first target:** a git remote the operator names, receiving a periodic signed commit of the chain head hash;
  2. a file path (a mounted disk, a synced folder);
  3. optional, later: an RFC 3161 time-stamp over the anchor's digest (only the digest leaves the machine).

  The remote backup hub (`backup-remote.ts`) is deliberately **not** an anchor target.
- **What is anchored.** Anchor v1's fields (`head`, `lastId`, `count`, `ts`, key id, signature) plus, once
  tiering exists, `segments`: a SHA-256 over the ordered segment manifests. That is anchor **v2**; a v1 anchor
  stays valid and verifiable, and the new field is inside the signed material.
- **Verification.** `verify` also checks the newest local anchor (is that head still in the chain, at that id).
  `verify --anchor external` fetches the newest anchor from each target and checks signature, containment and
  freshness. `doctor` "external anchor": once a schedule is recorded, `!!` when the newest external anchor is
  older than 36 hours (a day plus slack).
- **Receipts.** `ChainAnchored` (exists; gains the target kinds it reached) and `AnchorFailed {target, why}`. A
  target that is unreachable is retried on the next run; an anchor run never blocks a hook or the gate.

### 3.1 What it proves, and what it does not

- With a daily anchor, a rewrite of history is detectable back to the last anchor: the window an attacker has is at
  most a day, instead of "since the operator last remembered".
- The witness is only as strong as the target. The agent runs as the same user (rule 3): a git remote it can
  force-push to, or a folder it can write, is evidence against an accident and a casual edit, not against an
  attacker holding the home directory. Targets with real witness value are the ones the local user cannot rewrite:
  protected tags, object lock, a time-stamp authority. The setup text has to say which kind a target is.
- The device key sits beside the ledger (0600). The signature says "this device", not "a hardware key".
- An anchor carries no content, but it does carry the event count and the time: activity volume is visible to
  whoever holds the target.

## 4. Order of work

1. `opengate ledger size` (this change): the numbers, read-only.
2. Scheduled external anchor (decision B, v1 anchors): small, no schema change, independent of tiering.
3. Payload offload behind the explicit command, with `verify --deep`, the reader function and the backup
   listing; rehearsed on a copy of a real ledger before any real one.
4. Hold.
5. Anchor v2 (segment digest), then the question of running the offload on a schedule.

## 5. Acceptance (from the plan)

- `du -sh ~/.opengate` ≤ 1.5 GiB and the hot ledger ≤ 300 MiB after tiering, on the host measured in §1.
- `opengate verify` and `opengate verify --deep` pass after an offload; a flipped byte in a segment fails both.
- A daily external anchor exists and `verify` checks it; `doctor` shows its age.
- The gate's p95 does not regress after tiering (`opengate latency --compare`).

## 6. Open, to be measured or decided before step 3

- **How much the "cited receipts stay hot" rule pins.** If most old payload bytes are cited, the exemption defeats
  the purpose and the rule has to become "cited payloads are offloaded too, `why` reads cold". `ledger size` does
  not report this yet.
- **The boundary.** ~~30 or 90 days~~ **Resolved: 90 days** (decided by the owner's agent on the owner's behalf; the
  owner may override). `ledger size` still shows the bytes behind 30 and 90 days on a real ledger.
- **Whether old rows' skeletons alone meet the 300 MiB target** on the measured ledger (the other tables and the
  indexes are in the same file; `ledger size` shows the share that is not payload).
- **The first external target on the development host.** **Resolved: a git remote** — a periodic signed commit of
  the chain head hash. An RFC 3161 time-stamp authority is an optional later target. The backup hub is **not**
  used as an anchor (it is written by the same user and holds the data being witnessed). Decided by the owner's
  agent on the owner's behalf; the owner may override.

## 7. What the first layer does (implemented) and what it leaves

`opengate maintain --tier [--older-than 90d] [--apply [--expect-plan <hash>]]`: a dry run by default; `--apply` is
operator-only (refused for an agent identity, asked by the gate) and nothing schedules it.

- **Allow list, not block list.** Only `PostToolUse`, `PreToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`,
  `SubagentStop`, `Notification` and `PreCompact` payloads move (`TIERABLE_TYPES`). §2.3's "named constant of state
  types that stay hot" is inverted for safety: a type nobody listed stays hot. Calls of the write tools
  (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`) never move because the staleness timeline reads them at any age.
- **Cited receipts stay hot** (§2.3): any row named by an `event_id` in a `*_sources` table (facts, notes, tasks,
  reports, goals, agents). How many bytes that pins on a real ledger is still the open measurement of §6.
- **Schema.** One nullable column `events.payload_tier` (the segment name), added lazily by `--apply` itself. A ledger
  that never tiers keeps its schema byte for byte; there is no migration step in `migrate.ts`.
- **Segment.** `<home>/cold/payloads-<first>-<last>.db` (SQLite, `payloads(id, payload)`, exactly as stored, so sealed
  stays sealed), mode 0400, beside a signed manifest `.json`. Before anything is cleared every row's payload is
  re-hashed against its stored hash (either hash scheme); one mismatch aborts with nothing written.
- **Commit.** One transaction clears the payloads (each guarded by `payload = <the value read>`), sets the marker and
  appends `PayloadsTiered {segment, firstId, lastId, count, bytes, sha256}`. Refused without a verified backup whose
  head is at or past the newest id to move, without free disk, and on `--expect-plan` mismatch.
- **Verify.** `verify` checks linkage for offloaded rows and, per segment, receipt coverage, row counts and the file's
  SHA-256 (a flipped byte fails). An absent segment is listed with its id range and does not fail the default check.
  `verify --deep` re-hashes every offloaded row from its segment; an absent segment or a changed payload fails it
  (absent is reported as absent, changed as the broken row).
- **Readers.** `payloadOf(ledger, home, id)` (src/ledger-cold.ts) returns the row's payload, else the segment's. `attachCold(ledger)`
  makes the ledger's event readers (`scanAll`, `getMany`, `recent`, `eventsSince`, `ofType*`, `writeEvents`) use it. Routed
  through it: `why` (chain + single receipt + fact), `history` (fact, file, `--restore`), `bundle export`, `compliance export`,
  `restore`, and the backup sidecar, which lists the cold segments by SHA-256 (`segments`, only on a tiered ledger) and whose
  rehearsal fails on a missing or changed segment; the backup also keeps its own copy under `<backups>/cold/` (immutable, copied once). `maintain --rekey` refuses on a ledger that has cold payloads (re-sealing segments is not built yet). A reader that never calls `attachCold` (the analytics scans: friction,
  gate report, distill, ...) still sees `payload: null` + `offloadedTo` on an offloaded row. Tests (`ledger-tier-readers.test.ts`)
  compare a tiered ledger with an untiered twin for each routed reader, plain and sealed.
