import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Ledger, MAX_PAYLOAD_BYTES } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { SCHEMA_VERSION, migrate } from "./migrate.ts";
import { factHistory, renderFactHistory } from "./history.ts";
import { renderWhy, why } from "./why.ts";
import { rmTree } from "./fs.testkit.ts";

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "og-mig-"));
  return { path: join(dir, "ledger.db"), cleanup: () => rmTree(dir) };
}

function downgradeValidityToV22(db: DatabaseSync): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_memories_validity;
    ALTER TABLE memories DROP COLUMN invalidated_by_event;
    ALTER TABLE memories DROP COLUMN valid_from_event;
    PRAGMA user_version = 22;
  `);
}

test("a fresh ledger lands on the current schema version", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  l.close();
  const raw = new DatabaseSync(path);
  const v = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  raw.close();
  assert.equal(v, SCHEMA_VERSION);
  cleanup();
});

test("migrate is idempotent — running it twice changes nothing", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  l.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { x: 1 } });
  l.close();
  const raw = new DatabaseSync(path);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  const cols = (raw.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.equal(cols.filter((c) => c === "payload_bytes").length, 1);
  raw.close();
  cleanup();
});

test("v13 adds only the mirror high-water state table", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  ledger.close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE mirror_state; PRAGMA user_version = 12");
  const before = (raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  const after = (raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
  const columns = (raw.prepare("PRAGMA table_info(mirror_state)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(after.filter((name) => !before.includes(name)), ["mirror_state"]);
  assert.deepEqual(columns, ["kind", "last_id", "updated_at"]);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM mirror_state").get() as { n: number }).n, 0);
  raw.close();
  cleanup();
});

test("v14 adds only goal closing receipts", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  ledger.close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE goal_close_sources; PRAGMA user_version = 13");
  const before = (raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  const after = (raw.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(after.filter((name) => !before.includes(name)), ["goal_close_sources"]);
  const columns = (raw.prepare("PRAGMA table_info(goal_close_sources)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(columns, ["goal_id", "event_id"]);
  raw.close();
  cleanup();
});

test("v15 adds only schedules and their receipt links", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  ledger.close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE schedule_sources; DROP TABLE schedules; PRAGMA user_version = 14");
  const before = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  const after = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);
  assert.deepEqual(after.filter((name) => !before.includes(name)), ["schedule_sources", "schedules"]);
  assert.deepEqual(
    (raw.prepare("PRAGMA table_info(schedules)").all() as Array<{ name: string }>).map((row) => row.name),
    ["name", "spec", "argv_json", "path", "session_id", "created_at"],
  );
  raw.close();
  cleanup();
});

test("payload_bytes records the size before truncation", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  const small = l.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { a: 1 } });
  const big = l.append({
    agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
    payload: { data: "x".repeat(MAX_PAYLOAD_BYTES * 2) },
  });
  assert.equal(small.payloadBytes, Buffer.byteLength('{"a":1}', "utf8"));
  // The stored payload is truncated, but the recorded size is the original.
  assert.ok(big.payloadBytes! > MAX_PAYLOAD_BYTES * 2);
  assert.ok(Buffer.byteLength(big.payload!, "utf8") <= MAX_PAYLOAD_BYTES + 200);
  l.close();
  cleanup();
});

test("an event with no payload records no size, rather than zero", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  const e = l.append({ agent: "a", sessionId: "s", eventType: "SessionStart" });
  assert.equal(e.payload, null);
  assert.equal(e.payloadBytes, null);
  l.close();
  cleanup();
});

test("migrating an existing v1 ledger backfills payload_bytes and keeps the chain valid", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  l.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { a: 1 } });
  l.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { b: 22 } });
  l.close();
  // Simulate a pre-migration database.
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE events DROP COLUMN payload_bytes; PRAGMA user_version = 1;");
  raw.close();
  const l2 = new Ledger(path); // opening runs the migration
  const rows = l2.scanAll();
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.payloadBytes, Buffer.byteLength('{"a":1}', "utf8"));
  // The migration must never disturb the hash chain.
  assert.equal(l2.verify().ok, true);
  l2.close();
  cleanup();
});

test("backfill recovers the true size of an already-truncated row", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  l.append({
    agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
    payload: { data: "y".repeat(MAX_PAYLOAD_BYTES * 3) },
  });
  l.close();
  const raw = new DatabaseSync(path);
  raw.exec("ALTER TABLE events DROP COLUMN payload_bytes; PRAGMA user_version = 1;");
  raw.close();
  const l2 = new Ledger(path);
  // Without reading __opengate_truncated.originalBytes this would report ~32KB.
  assert.ok(l2.scanAll()[0]!.payloadBytes! > MAX_PAYLOAD_BYTES * 3);
  l2.close();
  cleanup();
});

test("scanAll returns every event oldest-first", () => {
  const { path, cleanup } = tempDb();
  const l = new Ledger(path);
  for (let i = 0; i < 5; i++) {
    l.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { i } });
  }
  const rows = l.scanAll();
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((r) => r.id), [1, 2, 3, 4, 5]);
  l.close();
  cleanup();
});

test("v22 adds MCP pin tables and indexes without changing event hashes, and reruns as a no-op", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  ledger.append({ agent: "a", sessionId: "s", eventType: "SessionStart", payload: { ok: true } });
  const hashes = ledger.scanAll().map((e) => e.hash);
  ledger.close();
  const raw = new DatabaseSync(path);
  raw.exec("DROP TABLE mcp_tool_pins; PRAGMA user_version = 21");
  assert.equal(migrate(raw), SCHEMA_VERSION);
  assert.deepEqual((raw.prepare("PRAGMA table_info(mcp_tool_pins)").all() as Array<{ name: string }>).map((r) => r.name), ["server", "tool", "hash", "first_event", "active"]);
  const indexes = (raw.prepare("PRAGMA index_list(mcp_tool_pins)").all() as Array<{ name: string }>).map((r) => r.name);
  assert.ok(indexes.includes("idx_mcp_tool_pins_active"));
  assert.ok(indexes.includes("idx_mcp_tool_pins_server"));
  assert.deepEqual((raw.prepare("SELECT hash FROM events ORDER BY id").all() as Array<{ hash: string }>).map((r) => r.hash), hashes);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  raw.close();
  cleanup();
});

test("v23 adds fact validity, backfills the newest source Stamp, preserves hashes, and reopens idempotently", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  const earlierIdLaterTime = ledger.append(
    { agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { n: 1 } },
    { ts: "2026-01-02T00:00:00.000Z" },
  );
  const laterIdEarlierTime = ledger.append(
    { agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { n: 2 } },
    { ts: "2026-01-01T00:00:00.000Z" },
  );
  const store = new MemoryStore(ledger);
  const fact = store.add({ kind: "fact", content: "newest stamp wins", scope: "/p", confidence: 1, sourceEventIds: [laterIdEarlierTime.id, earlierIdLaterTime.id] });
  const hashes = ledger.scanAll().map((event) => event.hash);
  ledger.close();

  const raw = new DatabaseSync(path);
  downgradeValidityToV22(raw);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  const columns = (raw.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(columns.includes("valid_from_event"));
  assert.ok(columns.includes("invalidated_by_event"));
  const indexes = (raw.prepare("PRAGMA index_list(memories)").all() as Array<{ name: string }>).map((row) => row.name);
  assert.ok(indexes.includes("idx_memories_validity"));
  const validity = raw.prepare("SELECT valid_from_event FROM memories WHERE id = ?").get(fact.id) as { valid_from_event: number };
  assert.equal(validity.valid_from_event, earlierIdLaterTime.id);
  assert.deepEqual((raw.prepare("SELECT hash FROM events ORDER BY id").all() as Array<{ hash: string }>).map((row) => row.hash), hashes);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  raw.close();

  const reopened = new Ledger(path);
  assert.equal((reopened.database.prepare("SELECT valid_from_event FROM memories WHERE id = ?").get(fact.id) as { valid_from_event: number }).valid_from_event, earlierIdLaterTime.id);
  assert.deepEqual(reopened.scanAll().map((event) => event.hash), hashes);
  reopened.close();
  cleanup();
});

test("v23 uses the earliest matching fact receipt as the historic invalidation boundary", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  const sourceA = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-01-01T00:00:00.000Z" });
  const sourceB = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-01-02T00:00:00.000Z" });
  const store = new MemoryStore(ledger);
  const old = store.add({ kind: "fact", content: "old", scope: "/p", confidence: 1, sourceEventIds: [sourceA.id] });
  const fresh = store.add({ kind: "fact", content: "fresh", scope: "/p", confidence: 1, sourceEventIds: [sourceB.id] });
  const receipt = ledger.append({ agent: "opengate", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } }, { ts: "2026-01-03T00:00:00.000Z" });
  ledger.append({ agent: "opengate", sessionId: "s", eventType: "FactCorrected", payload: { old: old.id } }, { ts: "2026-01-04T00:00:00.000Z" });
  ledger.database.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(fresh.id, old.id);
  const eventCount = ledger.scanAll().length;
  ledger.close();

  const raw = new DatabaseSync(path);
  downgradeValidityToV22(raw);
  migrate(raw);
  const row = raw.prepare("SELECT invalidated_by_event FROM memories WHERE id = ?").get(old.id) as { invalidated_by_event: number };
  assert.equal(row.invalidated_by_event, receipt.id);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, eventCount);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'FactValidityBackfilled'").get() as { n: number }).n, 0);
  raw.close();
  cleanup();
});

test("v23 closes receipt-less legacy supersessions at the replacement valid start without appending an event", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  const sourceA = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-01-01T00:00:00.000Z" });
  const sourceB = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-01-02T00:00:00.000Z" });
  const store = new MemoryStore(ledger);
  const old = store.add({ kind: "fact", content: "legacy old", scope: "/p", confidence: 1, sourceEventIds: [sourceA.id] });
  const fresh = store.add({ kind: "fact", content: "legacy fresh", scope: "/p", confidence: 1, sourceEventIds: [sourceB.id] });
  ledger.database.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(fresh.id, old.id);
  const eventCount = ledger.scanAll().length;
  ledger.close();

  const raw = new DatabaseSync(path);
  downgradeValidityToV22(raw);
  migrate(raw);
  const rows = raw.prepare("SELECT id, valid_from_event, invalidated_by_event FROM memories ORDER BY id").all() as Array<{ id: number; valid_from_event: number; invalidated_by_event: number | null }>;
  assert.equal(rows.find((row) => row.id === old.id)!.invalidated_by_event, rows.find((row) => row.id === fresh.id)!.valid_from_event);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, eventCount);
  assert.equal(migrate(raw), SCHEMA_VERSION);
  assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, eventCount);
  raw.close();
  cleanup();
});

test("v23 fallback before the retired fact's own start is an empty interval: never stands, and says so", () => {
  const { path, cleanup } = tempDb();
  const ledger = new Ledger(path);
  const ev = (ts: string) => ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts });
  const shared = ev("2026-01-01T00:00:00.000Z");
  const middle = ev("2026-01-03T00:00:00.000Z");
  const late = ev("2026-01-05T00:00:00.000Z");
  const store = new MemoryStore(ledger);
  // A base-era relearn: the replacement cites an older subset of the old fact's evidence.
  const old = store.add({ kind: "fact", content: "relearned away", scope: "/p", confidence: 1, sourceEventIds: [shared.id, late.id] });
  const fresh = store.add({ kind: "fact", content: "relearned into", scope: "/p", confidence: 1, sourceEventIds: [shared.id, middle.id] });
  ledger.database.prepare("UPDATE memories SET superseded_by = ? WHERE id = ?").run(fresh.id, old.id);
  ledger.close();

  const raw = new DatabaseSync(path);
  downgradeValidityToV22(raw);
  migrate(raw);
  raw.close();

  const reopened = new Ledger(path);
  const memories = new MemoryStore(reopened);
  const migrated = memories.get(old.id)!;
  assert.equal(migrated.validFromEvent, late.id);
  assert.equal(migrated.invalidatedByEvent, middle.id, "the fallback is kept as is");
  for (const e of [shared, middle, late]) {
    assert.equal(memories.at({ ts: e.ts, id: e.id }).some((m) => m.id === old.id), false, `stood at #${e.id}`);
  }
  assert.equal(memories.at({ ts: "2026-02-01T00:00:00.000Z", id: Number.MAX_SAFE_INTEGER }).some((m) => m.id === old.id), false);

  const events = reopened.scanAll();
  const history = factHistory(memories, events, String(old.id), { asOf: { ts: late.ts, id: late.id } })!;
  const link = history.chain.find((l) => l.memory.id === old.id)!;
  assert.equal(link.stoodAtCutoff, false);
  const text = renderFactHistory(history);
  assert.match(text, /never stood: invalidated by #\d+ \([^)]*\) before its valid start/);
  assert.doesNotMatch(text, new RegExp(`valid from #${late.id} \\([^)]*\\) until`));
  assert.match(renderWhy(why(memories, events, String(old.id))), /never stood: invalidated by event #\d+ \([^)]*\) before its valid start/);
  reopened.close();
  cleanup();
});
