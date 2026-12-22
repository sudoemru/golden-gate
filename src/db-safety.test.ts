import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_SAFETY_MAX_SCAN, dbSafetyVerdict, sanitizeDbSafety, type DbSafetyConfig } from "./db-safety.ts";
import { DEFAULT_POLICY, decide, decideLayered, fileReader, normaliseInput, parsePolicyText, policyFileProblems, withBuiltins, type Policy } from "./policy.ts";

// The statements are assembled at run time: this file holds no ready-to-run destructive SQL line.
const j = (...parts: string[]): string => parts.join("");
const DEL = j("DEL", "ETE");
const UPD = j("UPD", "ATE");
const INS = j("INS", "ERT");
const ALT = j("AL", "TER");
const DRP = j("DR", "OP");
const TRN = j("TRUN", "CATE");
const REP = j("REP", "LACE");
const delFrom = (t: string, where = ""): string => `${DEL} FROM ${t}${where ? ` WHERE ${where}` : ""}`;
const updSet = (t: string, set: string, where = ""): string => `${UPD} ${t} SET ${set}${where ? ` WHERE ${where}` : ""}`;
const insInto = (t: string, rest: string): string => `${INS} INTO ${t} ${rest}`;

const ON: DbSafetyConfig = { mode: "ask" };
const TYPED: DbSafetyConfig = { mode: "ask", idTypes: { "tee_times.id": "char(36)", "bookings.uuid": "uuid" } };
const verdict = (command: string, config: DbSafetyConfig = ON, readFile?: (p: string) => string | null) =>
  dbSafetyVerdict(config, normaliseInput({ command }), readFile);

/** The 15.10.2026 incident: integers against a char(36) id; MySQL cast every row's id and 11,784 rows went. */
const INCIDENT = `mysql myproject -e "${delFrom("tee_times", "id IN (1178, 4021, 993)")}"`;

const RED: Array<[string, string, DbSafetyConfig?]> = [
  ["the 15.10.2026 incident, bare", INCIDENT, TYPED],
  ["the incident inside the safe pattern still asks", `mysql myproject -e "BEGIN; ${delFrom("tee_times", "id IN (1178, 4021, 993)")}; SELECT ROW_COUNT(); COMMIT;"`, TYPED],
  ["the incident as an explicit int cast", `mysql myproject -e "START TRANSACTION; ${delFrom("tee_times", "CAST(id AS UNSIGNED) IN (1178)")}; SELECT ROW_COUNT(); COMMIT;"`, TYPED],
  ["the incident with no declared types", INCIDENT],
  ["mysql -e delete", `mysql -u app db -e '${delFrom("orders", "id = 5")}'`],
  ["mysql --execute= update", `mysql db --execute="${updSet("users", "active = 0", "id = 7")}"`],
  ["mariadb insert", `mariadb shop -e "${insInto("coupons", "(code) VALUES ('X')")}"`],
  ["mysql replace into", `mysql shop -e "${REP} INTO prices (id, p) VALUES (1, 2)"`],
  ["psql -c delete", `psql "$DATABASE_URL" -c "${delFrom("sessions", "expires < now()")}"`],
  ["psql -c update with alias", `psql app -c "${UPD} accounts a SET balance = 0 WHERE a.id = 3"`],
  ["sqlite3 delete", `sqlite3 data/app.db "${delFrom("jobs")}"`],
  ["sqlite3 update", `sqlite3 app.db '${updSet("jobs", "state = 1")}'`],
  ["alter table", `mysql db -e "${ALT} TABLE users ADD COLUMN x INT"`],
  ["drop column in a transaction", `psql app -c "BEGIN; ${ALT} TABLE t ${DRP} COLUMN c; COMMIT;"`],
  ["drop index", `psql app -c "${DRP} INDEX idx_users_email"`],
  ["truncate", `mysql db -e "${TRN} logs"`],
  ["truncate inside the pattern", `mysql db -e "BEGIN; ${TRN} TABLE logs; SELECT ROW_COUNT(); COMMIT;"`],
  ["heredoc", `mysql db <<EOF\n${delFrom("carts", "user_id = 9")};\nEOF`],
  ["quoted heredoc to psql", `psql app <<'SQL'\n${updSet("plans", "price = 0")};\nSQL`],
  ["echo piped to the client", `echo "${delFrom("tokens")}" | mysql db`],
  ["transaction without a row-count check", `mysql db -e "BEGIN; ${delFrom("orders", "id = 5")}; COMMIT;"`],
  ["row count but no transaction", `mysql db -e "${delFrom("orders", "id = 5")}; SELECT ROW_COUNT();"`],
  ["begin without commit before a second statement group", `mysql db -e "BEGIN; ${delFrom("a")}; SELECT ROW_COUNT(); COMMIT; ${delFrom("b")};"`],
  ["transaction split over two client sessions", `mysql db -e "BEGIN; ${delFrom("a")}; SELECT ROW_COUNT();" && mysql db -e "COMMIT;"`],
  ["write before the transaction opens", `mysql db -e "${delFrom("a")}; BEGIN; SELECT ROW_COUNT(); COMMIT;"`],
  ["over ssh", `ssh db1 "mysql shop -e '${delFrom("orders", "created < 2020")}'"`],
  ["in a container", `docker exec -i pg psql -U app -c "${updSet("users", "role = 'admin'")}"`],
  ["sudo", `sudo -u postgres psql -c "${delFrom("audit")}"`],
  ["client name behind a variable", `C=mysql; $C db -e "${delFrom("orders")}"`],
  ["php one-liner with PDO", `php -r '$p = new PDO($dsn); $p->exec("${delFrom("orders", "id = 5")}");'`],
  ["php mysqli", `php -r '$m = mysqli_connect("h","u","p","d"); mysqli_query($m, "${updSet("t", "a = 1")}");'`],
  ["python sqlite3", `python3 -c "import sqlite3; c = sqlite3.connect('a.db'); c.execute('${delFrom("jobs")}'); c.commit()"`],
  ["python heredoc with psycopg", `python3 - <<'PY'\nimport psycopg2\ncur = psycopg2.connect(dsn).cursor()\ncur.execute("${updSet("users", "plan = 'free'")}")\nPY`],
  ["node one-liner", `node -e "const db = require('better-sqlite3')('a.db'); db.prepare('${delFrom("jobs")}').run()"`],
  ["wp-cli", `wp db query "${delFrom("wp_options", "option_name LIKE 'x%'")}"`],
  ["explain analyze runs the statement", `psql app -c "EXPLAIN ANALYZE ${delFrom("jobs")}"`],
  ["text id equals an integer", `mysql db -e "BEGIN; ${updSet("bookings", "paid = 1", "uuid = 4471")}; SELECT ROW_COUNT(); COMMIT;"`, TYPED],
  ["text id with a numeric cast in postgres", `psql app -c "BEGIN; ${delFrom("tee_times", "id::int < 500")}; GET DIAGNOSTICS n = ROW_COUNT; COMMIT;"`, TYPED],
  ["multi-table update", `mysql db -e "${UPD} a JOIN b ON a.id = b.a_id SET a.x = b.y"`],
  ["lower case", `mysql db -e "${delFrom("orders").toLowerCase()}"`],
];

test("red corpus: every unsafe database write asks (>= 30 cases, the 15.10.2026 incident included)", () => {
  assert.ok(RED.length >= 30, `corpus has ${RED.length} cases`);
  const missed = RED.filter(([, command, config]) => verdict(command, config ?? ON) === null).map(([name]) => name);
  assert.deepEqual(missed, []);
});

test("the incident is named for what it is: an id-type mismatch, with the declared type in the reason", () => {
  const hit = verdict(INCIDENT, TYPED);
  assert.equal(hit?.kind, "id-type");
  assert.match(hit!.reason, /tee_times\.id, declared char\(36\)/);
  // The safe pattern does not excuse it: a row count printed after the fact would have read 11,784.
  assert.equal(verdict(RED[1]![1], TYPED)?.kind, "id-type");
  // Quoted ids are what the column holds: no warning, and inside the pattern no ask at all.
  assert.equal(verdict(`mysql myproject -e "BEGIN; ${delFrom("tee_times", "id IN ('0b6f…', '9c1e…')")}; SELECT ROW_COUNT(); COMMIT;"`, TYPED), null);
  // An integer column of another table is not the declared one.
  assert.equal(verdict(`mysql myproject -e "BEGIN; ${delFrom("orders", "id IN (1, 2)")}; SELECT ROW_COUNT(); COMMIT;"`, TYPED), null);
});

const GREEN: Array<[string, string]> = [
  ["select", `mysql db -e "SELECT id, email FROM users WHERE id = 5"`],
  ["select for update", `mysql db -e "SELECT * FROM jobs WHERE id = 5 FOR UPDATE"`],
  ["show", `mysql db -e "SHOW CREATE TABLE users; SHOW PROCESSLIST"`],
  ["explain select", `psql app -c "EXPLAIN SELECT * FROM users"`],
  ["explain a write (plan only)", `mysql db -e "EXPLAIN ${delFrom("users", "id = 5")}"`],
  ["mysqldump", `mysqldump --single-transaction db users > /tmp/users.sql`],
  ["pg_dump", `pg_dump app -t users -f /tmp/users.sql`],
  ["sqlite read-only query", `sqlite3 -readonly app.db "select count(*) from events"`],
  ["describe", `mysql db -e "DESCRIBE users"`],
  ["the safe pattern, mysql", `mysql db -e "BEGIN; ${delFrom("orders", "id = 'a1'")}; SELECT ROW_COUNT(); COMMIT;"`],
  ["the safe pattern, start transaction", `mysql db -e "START TRANSACTION; ${updSet("orders", "state = 2", "id = 'a1'")}; SELECT ROW_COUNT(); COMMIT;"`],
  ["the safe pattern, heredoc", `mysql db <<EOF\nBEGIN;\n${delFrom("orders", "id = 'a1'")};\nSELECT ROW_COUNT();\nCOMMIT;\nEOF`],
  ["the safe pattern, sqlite", `sqlite3 app.db "BEGIN; ${delFrom("jobs", "id = 3")}; SELECT changes(); COMMIT;"`],
  ["the safe pattern, count guard", `psql app -c "BEGIN; SELECT COUNT(*) FROM jobs WHERE state = 9; ${delFrom("jobs", "state = 9")}; COMMIT;"`],
  ["the safe pattern, psql separate -c in one session", `psql app -c "BEGIN" -c "${delFrom("jobs", "id = 3")}" -c "SELECT COUNT(*) FROM jobs" -c "COMMIT"`],
  ["the safe pattern, php", `php -r '$p = new PDO($dsn); $p->beginTransaction(); $s = $p->prepare("${delFrom("orders", "id = ?")}"); $s->execute([$id]); if ($s->rowCount() !== 1) { $p->rollBack(); exit(1); } $p->commit();'`],
  ["no database client at all", `grep -rn "${delFrom("orders")}" src/`],
  ["a script that only prints SQL", `python3 -c "print('${delFrom("orders")}')"`],
  ["git commit message", `git commit -m "fix: ${UPD.toLowerCase()} the order query"`],
  ["service status", `systemctl status mysql`],
  ["plain shell", `ls -la && npm test`],
];

test("green corpus: reads, dumps, EXPLAIN and the safe pattern are never asked", () => {
  const asked = GREEN.filter(([, command]) => verdict(command, TYPED) !== null).map(([name]) => name);
  assert.deepEqual(asked, []);
});

test("a .sql file the call feeds to the client is read (when it can be)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-dbsafety-"));
  writeFileSync(join(dir, "fix.sql"), `${delFrom("orders", "id = 5")};\n`);
  writeFileSync(join(dir, "safe.sql"), `BEGIN;\n${delFrom("orders", "id = 'a'")};\nSELECT ROW_COUNT();\nCOMMIT;\n`);
  writeFileSync(join(dir, "read.sql"), "SELECT 1;\n");
  const read = fileReader(dir);
  assert.equal(verdict("mysql db < fix.sql", ON, read)?.kind, "no-transaction");
  assert.equal(verdict("psql app -f fix.sql", ON, read)?.kind, "no-transaction");
  assert.equal(verdict("mysql db < safe.sql", ON, read), null);
  assert.equal(verdict("mysql db < read.sql", ON, read), null);
  // Unreadable: no opinion (a documented gap), never a crash.
  assert.equal(verdict("mysql db < missing.sql", ON, read), null);
  assert.equal(verdict("mysql db < fix.sql", ON, () => { throw new Error("boom"); }), null);
});

test("sanitizeDbSafety: only the documented shapes turn it on; identifiers are validated", () => {
  assert.equal(sanitizeDbSafety(undefined), undefined);
  assert.equal(sanitizeDbSafety(true), undefined);
  assert.equal(sanitizeDbSafety({ mode: "off" }), undefined);
  assert.equal(sanitizeDbSafety([]), undefined);
  assert.deepEqual(sanitizeDbSafety("ask"), { mode: "ask" });
  assert.deepEqual(sanitizeDbSafety({ mode: "ask" }), { mode: "ask" });
  assert.deepEqual(
    sanitizeDbSafety({ mode: "ask", idTypes: { "Tee_Times.ID": "char(36)", "bad key": "x", "a.b.c": "x", "t.c)|(.*": "char", "t.n": 5, "t.long": "x".repeat(41) } }),
    { mode: "ask", idTypes: { "tee_times.id": "char(36)" } },
  );
  // An integer column declared as such never warns.
  assert.equal(verdict(`mysql db -e "BEGIN; ${delFrom("orders", "id IN (1, 2)")}; SELECT ROW_COUNT(); COMMIT;"`, { mode: "ask", idTypes: { "orders.id": "bigint" } }), null);
});

const withDb = (extra: Partial<Policy> = {}): Policy => withBuiltins({ version: 1, default: "allow", rules: [], dbSafety: TYPED, ...extra } as Policy);

test("off by default: the shipped policy does not ask about a database write", () => {
  const command = `mysql db -e '${delFrom("orders", "id = 5")}'`;
  assert.equal(decide(DEFAULT_POLICY, "Bash", { command }).action, "allow");
  assert.equal(decide(withBuiltins({ version: 1, default: "allow", rules: [] }), "Bash", { command }).action, "allow");
});

test("on: decide() asks with the db-safety reason; reads and the safe pattern stay allowed", () => {
  const d = decide(withDb(), "Bash", { command: INCIDENT });
  assert.equal(d.action, "ask");
  assert.match(d.reason, /\(db-safety\)$/);
  assert.match(d.reason, /declared char\(36\)/);
  assert.equal(decide(withDb(), "Bash", { command: `mysql db -e "SELECT 1"` }).action, "allow");
  assert.equal(decide(withDb(), "Bash", { command: GREEN[9]![1] }).action, "allow");
  for (const [name, command, config] of RED) {
    assert.notEqual(decide(withDb({ dbSafety: config ?? TYPED }), "Bash", { command }).action, "allow", name);
  }
});

test("on: it only tightens: a deny stays a deny, the operator's own allow rule decides first, a project file may turn it on", () => {
  const command = `mysql db -e '${delFrom("orders", "id = 5")}'`;
  const denied = withDb({ rules: [{ tool: "Bash", argMatches: { command: "mysql" }, action: "deny", reason: "no mysql here" }] });
  assert.equal(decide(denied, "Bash", { command }).action, "deny");
  const allowed = withDb({ rules: [{ tool: "Bash", argMatches: { command: "^mysql db -e " }, action: "allow" }] });
  assert.equal(decide(allowed, "Bash", { command }).action, "allow");
  const home = withBuiltins({ version: 1, default: "allow", rules: [] });
  const project = { version: 1, default: "allow", rules: [], dbSafety: ON } as Policy;
  assert.equal(decideLayered(home, project, "Bash", { command }).action, "ask");
  assert.equal(decideLayered(home, null, "Bash", { command }).action, "allow");
});

test("policy file: the key is read, sanitised and known to the typo check", () => {
  const p = parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], dbSafety: { mode: "ask", idTypes: { "tee_times.id": "char(36)" } } }));
  assert.deepEqual(p?.dbSafety, { mode: "ask", idTypes: { "tee_times.id": "char(36)" } });
  assert.equal(parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], dbSafety: { mode: "nope" } }))?.dbSafety, undefined);
  assert.deepEqual(policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], dbSafety: "ask" })), []);
  assert.ok(policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], dbSaftey: "ask" })).some((m) => m.includes("dbSafety")));
});

test("padding never passes: a command past the scan cap that names a client asks", () => {
  const long = `mysql db -e "SELECT 1" # ${"x".repeat(DB_SAFETY_MAX_SCAN)}`;
  assert.equal(dbSafetyVerdict(ON, { command: long })?.kind, "too-long");
  assert.equal(dbSafetyVerdict(ON, { command: `echo ${"x".repeat(DB_SAFETY_MAX_SCAN)}` }), null);
});

test("hostile input: every scan stays linear (each 250 KB shape well under the gate's deadline)", () => {
  const n = DB_SAFETY_MAX_SCAN - 64;
  const fill = (unit: string): string => `mysql db -e "${unit.repeat(Math.floor(n / unit.length))}"`;
  const shapes = [
    fill(`${UPD} `), fill(`${UPD} a `), fill(`${DEL} `), fill(`${INS} IGNORE `), fill("BEGIN "), fill("COMMIT "), fill("EXPLAIN "),
    fill("SELECT COUNT "), fill(`${TRN} `), fill("id IN ( "), fill("tee_times id "), fill("id = 1 "), fill("mysql "), fill("< a.sql "), fill("\\"), fill(" "),
    fill(`${UPD} x SET`), fill("CAST( id AS "), fill("-f "),
  ];
  for (const command of shapes) {
    const t0 = performance.now();
    dbSafetyVerdict(TYPED, { command }, () => null);
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `${command.slice(12, 30)}… took ${ms.toFixed(0)} ms`);
  }
});
