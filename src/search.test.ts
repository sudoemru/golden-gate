import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { ReportStore } from "./reports.ts";
import { TaskStore } from "./tasks.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import {
  EVENT_BODY_CHARS,
  indexPending,
  payloadText,
  reindex,
  renderSearch,
  search,
  toMatchQuery,
} from "./search.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-search-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return {
    dir,
    ledger,
    db: ledger.database,
    cleanup: () => {
      ledger.close();
      rmTree(dir);
    },
  };
}

function addEvent(f: ReturnType<typeof fixture>, text: string, scope = "/project") {
  return f.ledger.append({
    agent: "test",
    sessionId: "search-session",
    eventType: "PostToolUse",
    toolName: "Read",
    payload: { result: text },
    cwd: scope,
  });
}

function insertMemory(f: ReturnType<typeof fixture>, content: string, scope = "/project") {
  const info = f.db.prepare(
    "INSERT INTO memories (kind, content, scope, confidence, created_at) VALUES ('fact', ?, ?, 0.9, ?)",
  ).run(content, scope, "2026-09-09T10:00:00.000Z");
  return Number(info.lastInsertRowid);
}

function insertNote(f: ReturnType<typeof fixture>, content: string, area: string | null = "/project") {
  const info = f.db.prepare(
    "INSERT INTO notes (kind, content, area, session_id, created_at) VALUES ('idea', ?, ?, 's', ?)",
  ).run(content, area, "2026-09-09T10:01:00.000Z");
  return Number(info.lastInsertRowid);
}

function insertTask(f: ReturnType<typeof fixture>, content: string, scope: string | null = "/project", area: string | null = null) {
  const info = f.db.prepare(
    "INSERT INTO tasks (content, area, scope, session_id, created_at) VALUES (?, ?, ?, 's', ?)",
  ).run(content, area, scope, "2026-09-09T10:02:00.000Z");
  return Number(info.lastInsertRowid);
}

test("a fresh database has empty search tables and an intact chain after migration", () => {
  const f = fixture();
  assert.equal((f.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  const names = new Set((f.db.prepare(
    "SELECT name FROM sqlite_master WHERE name IN ('search_index', 'search_state')",
  ).all() as Array<{ name: string }>).map((row) => row.name));
  assert.deepEqual(names, new Set(["search_index", "search_state"]));
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM search_index").get() as { n: number }).n, 0);
  assert.equal(f.ledger.verify().ok, true);
  f.cleanup();
});

test("indexPending indexes all five sources incrementally and is idempotent", () => {
  const f = fixture();
  const event = addEvent(f, "event needle");
  const memory = new MemoryStore(f.ledger).add({
    kind: "fact",
    content: "memory needle",
    scope: "/project",
    confidence: 0.9,
    sourceEventIds: [event.id],
  });
  const note = new NoteStore(f.ledger).add({ kind: "idea", content: "note needle", area: "search", sessionId: "search-session" });
  const task = new TaskStore(f.ledger).add({ content: "task needle", area: "fallback-area", scope: null, sessionId: "search-session" });
  const reportPath = join(f.dir, "needle.md");
  writeFileSync(reportPath, "# Search report\n");
  const report = new ReportStore(f.ledger).add({ path: reportPath, title: "report needle", scope: "/project" });

  assert.equal(indexPending(f.db), 5);
  assert.equal(indexPending(f.db), 0);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM search_index").get() as { n: number }).n, 5);
  const state = Object.fromEntries((f.db.prepare("SELECT kind, last_id FROM search_state").all() as Array<{ kind: string; last_id: number }>)
    .map((row) => [row.kind, row.last_id]));
  // "doc" is a sixth source (docs.ts) with nothing to index in this fixture —
  // its cursor still advances to 0 so a later doc revision is picked up.
  assert.deepEqual(state, { event: event.id, memory: memory.id, note: note.id, report: report.id, task: task.id, doc: 0 });
  assert.equal((f.db.prepare("SELECT scope FROM search_index WHERE kind = 'task'").get() as { scope: string }).scope, "fallback-area");
  assert.equal(f.ledger.verify().ok, true);
  f.cleanup();
});

test("reindex clears and rebuilds the whole index", () => {
  const f = fixture();
  addEvent(f, "rebuild event");
  insertNote(f, "rebuild note");
  assert.equal(indexPending(f.db), 2);
  f.db.prepare("INSERT INTO search_index (kind, ref_id, scope, ts, body) VALUES ('note', '999', '', '', 'phantom')").run();
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM search_index").get() as { n: number }).n, 3);
  assert.equal(reindex(f.db), 2);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM search_index").get() as { n: number }).n, 2);
  assert.equal(search(f.db, "phantom").length, 0);
  f.cleanup();
});

test("payloadText flattens only JSON strings, omits the truncation marker, and caps event bodies", () => {
  const payload = JSON.stringify({
    first: "alpha",
    nested: { second: "beta", count: 7, enabled: true, __opengate_truncated: true },
    list: ["gamma", false, 9],
  });
  assert.equal(payloadText(payload), "alpha beta gamma");
  assert.doesNotMatch(payloadText(payload), /opengate_truncated|7|true|false|9/);
  const capped = payloadText(JSON.stringify({ text: "x".repeat(EVENT_BODY_CHARS + 50) }));
  assert.equal(capped.length, EVENT_BODY_CHARS);
});

test("toMatchQuery quotes every term, escapes quotes, prefixes the last term, and rejects punctuation-only input", () => {
  assert.equal(toMatchQuery("paydesk.php voucher"), '"paydesk.php" AND "voucher"*');
  assert.equal(toMatchQuery('a"b'), '"a""b"*');
  assert.equal(toMatchQuery(""), null);
  assert.equal(toMatchQuery("... ( ) !!!"), null);
});

test("malformed FTS-looking user input never reaches MATCH as syntax", () => {
  const f = fixture();
  addEvent(f, "OR AND NOT are ordinary searchable words");
  indexPending(f.db);
  assert.doesNotThrow(() => search(f.db, 'OR AND NOT ( "'));
  f.cleanup();
});

test("search orders by bm25 and kind filtering returns only the requested source", () => {
  const f = fixture();
  addEvent(f, "rankingword");
  insertMemory(f, "rankingword rankingword rankingword rankingword");
  indexPending(f.db);
  const hits = search(f.db, "rankingword");
  assert.deepEqual(hits.map((hit) => hit.kind), ["memory", "event"]);
  assert.ok(hits[0]!.score <= hits[1]!.score);
  assert.deepEqual(search(f.db, "rankingword", { kind: "memory" }).map((hit) => hit.kind), ["memory"]);
  f.cleanup();
});

test("scope is exact, the default limit is 10, and caller limits are capped at 100", () => {
  const f = fixture();
  for (let i = 0; i < 105; i++) insertNote(f, `limitword note ${i}`, i === 0 ? "/other" : "/project");
  indexPending(f.db);
  assert.equal(search(f.db, "limitword").length, 10);
  assert.equal(search(f.db, "limitword", { limit: 1000 }).length, 100);
  const scoped = search(f.db, "limitword", { scope: "/other", limit: 100 });
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0]!.scope, "/other");
  f.cleanup();
});

test("unicode61 diacritic folding lets gunaydin find Günaydın", () => {
  const f = fixture();
  const id = insertNote(f, "Günaydın İstanbul");
  indexPending(f.db);
  assert.equal(search(f.db, "gunaydin")[0]?.id, id);
  f.cleanup();
});

test("provider keys in event snippets are redacted before human and JSON output", () => {
  const f = fixture();
  const fixtureKey = "sk-proj-" + "abcdef1234567890abcdef";
  addEvent(f, `deploy result ${fixtureKey}`);
  indexPending(f.db);
  const hits = search(f.db, "deploy");
  const human = renderSearch(hits);
  const json = JSON.stringify(hits);
  assert.match(human, /\[redacted\]/);
  assert.doesNotMatch(human, /abcdef1234567890/);
  assert.doesNotMatch(json, /abcdef1234567890/);
  f.cleanup();
});

test("authorization headers in memory snippets are redacted before render and JSON", () => {
  const f = fixture();
  const auth = "eyJhbGciOiJIUzI1NiJ9.payload.sig";
  insertMemory(f, `curl Authorization: Bearer ${auth} https://x`);
  indexPending(f.db);
  const hits = search(f.db, "curl");
  assert.match(hits[0]!.snippet, /Bearer \[redacted\]/);
  assert.doesNotMatch(renderSearch(hits), /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(JSON.stringify(hits), /eyJhbGciOiJIUzI1NiJ9/);
  f.cleanup();
});

test("superseded memories and closed tasks are hidden unless all is requested", () => {
  const f = fixture();
  const oldMemory = insertMemory(f, "lifecycleword old fact");
  const newMemory = insertMemory(f, "lifecycleword current fact");
  f.db.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(newMemory, oldMemory);
  const closedTask = insertTask(f, "lifecycleword closed task");
  const openTask = insertTask(f, "lifecycleword open task");
  f.db.prepare("UPDATE tasks SET closed_at = ? WHERE id = ?").run("2026-09-09T11:00:00.000Z", closedTask);
  indexPending(f.db);

  const current = search(f.db, "lifecycleword", { limit: 100 });
  assert.deepEqual(new Set(current.map((hit) => `${hit.kind}:${hit.id}`)), new Set([`memory:${newMemory}`, `task:${openTask}`]));
  const all = search(f.db, "lifecycleword", { all: true, limit: 100 });
  assert.equal(all.length, 4);
  assert.equal(all.find((hit) => hit.kind === "memory" && hit.id === oldMemory)?.stale, true);
  assert.equal(all.find((hit) => hit.kind === "task" && hit.id === closedTask)?.closed, true);
  f.cleanup();
});

// ── at-rest encryption ──────────────────────────────────────────────────────

test("with a key, an encrypted event's FTS body is indexed as plaintext — it is findable", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-search-enc-"));
  const key = "a1".repeat(32);
  const ledger = new Ledger(join(dir, "ledger.db"), { OPENGATE_KEY: key });
  const event = ledger.append({
    agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash",
    payload: { tool_input: { command: "grep unobtaniumword file.txt" } },
  });
  indexPending(ledger.database, ledger.key);
  const hits = search(ledger.database, "unobtaniumword");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.id, event.id);
  ledger.close();
  rmTree(dir);
});

test("without the key, an encrypted event's ciphertext never reaches the FTS index", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-search-enc-"));
  const key = "b2".repeat(32);
  const path = join(dir, "ledger.db");
  const sealed = new Ledger(path, { OPENGATE_KEY: key });
  sealed.append({
    agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash",
    payload: { tool_input: { command: "grep secretproject file.txt" } },
  });
  sealed.close();

  const noKey = new Ledger(path, {});
  const indexed = indexPending(noKey.database, noKey.key);
  assert.equal(indexed, 1);
  // The plaintext word must not be searchable — it was never indexed.
  assert.equal(search(noKey.database, "secretproject").length, 0);
  // The event is still surfaced as "[encrypted]", never dropped silently.
  const hits = search(noKey.database, "encrypted");
  assert.equal(hits.length, 1);
  const row = noKey.database.prepare("SELECT body FROM search_index WHERE kind = 'event'").get() as { body: string };
  assert.doesNotMatch(row.body, /enc:v1:/);
  assert.match(row.body, /\[encrypted\]/);
  noKey.close();
  rmTree(dir);
});

test("a query mixing an i-word with other words is valid FTS5: explicit AND between a group and a phrase", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize='unicode61')");
  db.exec("INSERT INTO t VALUES ('database is locked here'), ('günaydın istanbul')");
  const count = (q: string): number => (db.prepare("SELECT count(*) n FROM t WHERE t MATCH ?").get(toMatchQuery(q)!) as { n: number }).n;
  // Found by the first user: these three threw "fts5: syntax error".
  assert.equal(count("is locked"), 1);
  assert.equal(count("database is"), 1);
  assert.equal(count("this is"), 0);
  assert.equal(count("database locked"), 1);
  assert.equal(count("gunaydin istanbul"), 1, "the dotless variant still finds Turkish");
  assert.equal(count("nothing here"), 0);
  db.close();
});

test("any: a query names a topic — a hit needs one of the words, ranked, not all of them", () => {
  const f = fixture();
  addEvent(f, "the sync-public script mirrors the tree");
  addEvent(f, "a guard blocks private paths");
  addEvent(f, "unrelated words entirely");
  indexPending(f.db);
  assert.equal(search(f.db, "sync-public guard", { kind: "event" }).length, 0, "AND: no event has both");
  assert.equal(search(f.db, "sync-public guard", { kind: "event", any: true }).length, 2);
  assert.equal(toMatchQuery("sync-public guard", "OR"), '("sync-public" OR "sync-publıc") OR "guard"*');
});
