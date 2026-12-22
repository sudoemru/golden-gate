# Database safety belt (`dbSafety`)

Off by default. When you turn it on, a shell command that **writes** to a database asks first, unless it follows the safe pattern. It exists because of one real incident: on 15.10.2026 a `DELETE … WHERE id IN (<integers>)` ran against a `char(36)` id column; MySQL cast every row's id to a number and 11,784 rows were deleted.

## Turn it on

In `~/.opengate/policy.json` (or a project's `.opengate/policy.json`; it only tightens, so a project may set it):

```json
{
  "dbSafety": {
    "mode": "ask",
    "idTypes": { "tee_times.id": "char(36)", "bookings.uuid": "uuid" }
  }
}
```

`"dbSafety": "ask"` is the short form with no declared columns. Remove the key to turn it off. Editing the policy file is yours to do; an agent that edits it is asked by the gate's own rules.

## What asks

A call through `mysql`, `mariadb`, `psql`, `sqlite3` (also `mycli`, `pgcli`, `litecli`), over `ssh`, in `docker exec`, behind `sudo`, with the client name behind a variable or alias, with the SQL in a `-e` / `-c` string, a heredoc, an `echo … | client` pipe or a `.sql` file the call feeds to the client (`< f.sql`, `-f f.sql`, `source f.sql`); and a `php` / `python` / `node` / `ruby` / `perl` / `wp` one-liner that executes SQL (a database library is named, or the SQL literal is the first argument of `query` / `exec` / `execute` / `prepare` / `run`). It asks when the text holds `DELETE FROM`, `UPDATE … SET`, `INSERT INTO`, `REPLACE INTO`, `ALTER`, `DROP` or `TRUNCATE` and one of these is true:

| Reason on the receipt | When |
|---|---|
| `Database write without an explicit transaction and a row-count check (db-safety)` | The writes are not all inside ONE explicit transaction (`BEGIN` / `START TRANSACTION` … `COMMIT`) of one client session, or nothing checks the row count before the `COMMIT`. |
| `Schema change or truncate on a database: a transaction does not protect it (db-safety)` | `ALTER`, `DROP`, `TRUNCATE`: MySQL and MariaDB commit these implicitly, and there is no row count to check. Always asks. |
| `Integer values compared with <table.column>, declared <type>: … (db-safety)` | A column you declared as text in `idTypes` (`char`, `varchar`, `uuid`, `text`, `binary`) is compared with bare integers: `id IN (12, 34)`, `id = 12`, `CAST(id AS UNSIGNED)`, `id + 0`, `id::int`. Asks even inside the safe pattern. |
| `A database command too long to read (db-safety)` | The command names a client and is longer than 256 KiB. |

## The safe pattern (not asked)

```
mysql shop -e "BEGIN; DELETE FROM orders WHERE id = 'a1'; SELECT ROW_COUNT(); COMMIT;"
```

A row-count check is one of `ROW_COUNT()`, `changes()` (sqlite), `GET DIAGNOSTICS`, `affected_rows` / `rowCount` / `rowcount` after the last write, or a `SELECT COUNT(…)` guard inside the transaction. `BEGIN` in one `mysql -e` and `COMMIT` in another is two connections and asks; `psql -c "BEGIN" -c "…" -c "COMMIT"` is one session.

`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN <statement>` (not `EXPLAIN ANALYZE <write>`, which runs it), `mysqldump` and `pg_dump` are never asked by this check.

## Limits

- The gate never connects to a database. Column types are what you declare; an undeclared column gets no id warning.
- It reads the command text. Not covered: SQL another program generates and pipes in (`gen.sh | mysql`), a `.sql` file the gate cannot read, ORM calls with no SQL text, MCP database tools, a script file run by name.
- The pattern shows that a transaction and a count are present, not that the count is right or that anyone reads it. It is a seat belt, not a review.
- It only turns an `allow` into an `ask`. A `deny` stays a deny, and an `allow` rule you wrote yourself still decides first (so a timed `policy allow` for one exact command passes).
- It is a policy key, not a Cedar pack: packs compile `forbid` to `deny` only, and this check needs `ask` plus a reading of the statement order.

## Measure before you turn it on

```
node --no-warnings scripts/db-safety-replay.ts ~/.opengate/ledger.db
```

Read-only, prints counts only (no command text). Every ask is counted as a possible false alarm, so the rate is an upper bound.
