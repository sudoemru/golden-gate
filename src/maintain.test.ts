import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentStore } from "./agents.ts";
import { GoalStore } from "./goals.ts";
import { Ledger, MAX_PAYLOAD_BYTES } from "./ledger.ts";
import { maintain, mirrorEvents, MIRROR_DIR, renderMaintain } from "./maintain.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { ReportStore } from "./reports.ts";
import { indexPending, search } from "./search.ts";
import { TaskStore } from "./tasks.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "og-maintain-"));
  const path = join(home, "ledger.db");
  const ledger = new Ledger(path);
  const event = (payload: unknown = { n: 1 }) => ledger.append({
    agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload,
  });
  return {
    home, path, ledger, event,
    cleanup: () => { ledger.close(); rmTree(home); },
  };
}

const step = (report: ReturnType<typeof maintain>, name: string) => report.steps.find((item) => item.name === name)!;
const lines = (path: string): string[] => {
  const text = readFileSync(path, "utf8");
  return text ? text.trimEnd().split("\n") : [];
};

test("healthy maintenance runs integrity, chain, checkpoint, and search in contract order", () => {
  const f = fixture();
  f.event(); f.event({ n: 2 });
  const report = maintain(f.ledger, { home: f.home, mirror: false });
  assert.equal(report.ok, true);
  assert.deepEqual(report.steps.map((item) => item.name), ["integrity", "chain", "checkpoint", "vacuum", "mirror", "retain", "search"]);
  assert.equal(step(report, "integrity").detail, "ok");
  assert.equal(step(report, "chain").detail, "ok · 2 events");
  assert.match(step(report, "checkpoint").detail, /^ok · wal .+ → .+$/);
  assert.equal(step(report, "search").detail, "2 behind");
  for (const item of report.steps) assert.ok(Number.isFinite(item.ms) && item.ms >= 0);
  assert.match(renderMaintain(report, f.path), /^# opengate maintain — /);
  f.cleanup();
});

test("a broken hash chain skips vacuum and mirror and makes the report fail", () => {
  const f = fixture();
  f.event(); f.event({ n: 2 });
  const raw = new DatabaseSync(f.path);
  raw.prepare("UPDATE events SET hash = ? WHERE id = 1").run("f".repeat(64));
  raw.close();
  const report = maintain(f.ledger, { home: f.home, vacuum: true, mirror: true, retainDays: 1 });
  assert.equal(report.ok, false);
  assert.equal(step(report, "chain").ok, false);
  assert.match(step(report, "chain").detail, /broken at event 1/);
  assert.equal(step(report, "vacuum").skipped, true);
  assert.equal(step(report, "mirror").skipped, true);
  assert.equal(step(report, "retain").skipped, true);
  assert.match(step(report, "retain").detail, /skipped \(integrity\/chain failed\)/);
  assert.equal(existsSync(join(f.home, MIRROR_DIR)), false, "a broken ledger must not be copied");
  f.cleanup();
});

test("vacuum is opt-in and does not grow the database", () => {
  const f = fixture();
  f.event();
  f.ledger.database.exec("CREATE TABLE disposable (value BLOB); INSERT INTO disposable VALUES (zeroblob(1048576)); DELETE FROM disposable; PRAGMA wal_checkpoint(TRUNCATE);");
  const before = statSync(f.path).size;
  const without = maintain(f.ledger, { home: f.home, mirror: false });
  assert.equal(step(without, "vacuum").skipped, true);
  assert.equal(step(without, "vacuum").detail, "skipped (--vacuum)");
  const withVacuum = maintain(f.ledger, { home: f.home, mirror: false, vacuum: true });
  assert.equal(step(withVacuum, "vacuum").ok, true);
  assert.equal(step(withVacuum, "vacuum").skipped, undefined);
  assert.ok(withVacuum.dbBytes <= before);
  f.cleanup();
});

test("event mirroring appends only rows beyond mirror_state.last_id", () => {
  const f = fixture();
  f.event({ n: 1 }); f.event({ n: 2 });
  const file = join(f.home, MIRROR_DIR, "events.jsonl");
  const first = maintain(f.ledger, { home: f.home });
  assert.match(step(first, "mirror").detail, /^\+2 events /);
  assert.equal(lines(file).length, 2);
  const second = maintain(f.ledger, { home: f.home });
  assert.match(step(second, "mirror").detail, /^\+0 events /);
  assert.equal(lines(file).length, 2);
  f.event({ n: 3 });
  const third = maintain(f.ledger, { home: f.home });
  assert.match(step(third, "mirror").detail, /^\+1 event /);
  assert.equal(lines(file).length, 3);
  assert.equal((f.ledger.database.prepare("SELECT last_id FROM mirror_state WHERE kind = 'events'").get() as { last_id: number }).last_id, 3);
  f.cleanup();
});

test("event mirror redacts provider keys and secret-named payload fields", () => {
  const f = fixture();
  const secret = "sk-proj-" + "abcdef1234567890abcdef";
  f.event({ message: `key=${secret}`, access_token: "ordinary-but-secret" });
  maintain(f.ledger, { home: f.home });
  const text = readFileSync(join(f.home, MIRROR_DIR, "events.jsonl"), "utf8");
  assert.doesNotMatch(text, /abcdef1234567890|ordinary-but-secret/);
  assert.match(text, /\[redacted\]/);
  f.cleanup();
});

test("all five small tables are fully rewritten with private modes", () => {
  const f = fixture();
  const source = f.event();
  new MemoryStore(f.ledger).add({ kind: "fact", content: "remember", scope: "/p", confidence: 0.9, sourceEventIds: [source.id] });
  new NoteStore(f.ledger).add({ kind: "idea", content: "note", area: "core", sessionId: "s" });
  new TaskStore(f.ledger).add({ content: "task", scope: "/p", sessionId: "s" });
  new GoalStore(f.ledger).add({ content: "goal", scope: "/p", sessionId: "s" });
  new AgentStore(f.ledger).register("worker", { harness: "other", persona: "careful", sessionId: "s" });
  maintain(f.ledger, { home: f.home });

  const dir = join(f.home, MIRROR_DIR);
  if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700); // Windows keeps no POSIX mode bits
  for (const name of ["events", "memories", "notes", "tasks", "goals", "agents"]) {
    const file = join(dir, `${name}.jsonl`);
    assert.equal(lines(file).length, 1, name);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600, name); // Windows keeps no POSIX mode bits
    if (name !== "events") writeFileSync(file, '{"stale":true}\n', { flag: "a" });
  }
  chmodSync(dir, 0o755);
  maintain(f.ledger, { home: f.home });
  if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700); // Windows keeps no POSIX mode bits
  for (const name of ["memories", "notes", "tasks", "goals", "agents"]) {
    const file = join(dir, `${name}.jsonl`);
    assert.equal(lines(file).length, 1, name);
    assert.doesNotMatch(readFileSync(file, "utf8"), /stale/);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600, name); // Windows keeps no POSIX mode bits
  }
  assert.deepEqual(JSON.parse(lines(join(dir, "memories.jsonl"))[0]!).sourceEventIds, [source.id]);
  f.cleanup();
});

test("renderMaintain follows the compact human output contract", () => {
  const report = {
    ok: true,
    dbBytes: 240.2 * 1024 ** 2,
    steps: [
      { name: "integrity" as const, ok: true, detail: "ok", ms: 12 },
      { name: "chain" as const, ok: true, detail: "ok · 30302 events", ms: 410 },
      { name: "checkpoint" as const, ok: true, detail: "ok · wal 4.1 MiB → 0 B", ms: 8 },
      { name: "vacuum" as const, ok: true, detail: "skipped (--vacuum)", ms: 0, skipped: true },
      { name: "mirror" as const, ok: true, detail: "+1204 events → mirror/events.jsonl (54.2 MiB) · 5 tables rewritten", ms: 1900 },
      { name: "search" as const, ok: true, detail: "0 behind", ms: 1 },
    ],
  };
  const output = renderMaintain(report, "/tmp/opengate/ledger.db");
  assert.match(output, /^# opengate maintain — \/tmp\/opengate\/ledger\.db$/m);
  assert.match(output, /^integrity +ok +12 ms$/m);
  assert.match(output, /^chain +ok · 30302 events +410 ms$/m);
  assert.match(output, /^checkpoint +ok · wal 4\.1 MiB → 0 B +8 ms$/m);
  assert.match(output, /^vacuum +skipped \(--vacuum\)$/m);
  assert.match(output, /^mirror +\+1204 events → mirror\/events\.jsonl \(54\.2 MiB\) · 5 tables rewritten +1\.9 s$/m);
  assert.match(output, /^search +0 behind$/m);
  assert.match(output, /^db +240\.2 MiB$/m);
});

test("mirror lines are valid JSON in ascending id order and keep truncation markers", () => {
  const f = fixture();
  f.event({ n: 1 });
  f.event({ n: 2 });
  f.event({ response: "x".repeat(MAX_PAYLOAD_BYTES * 2) });
  maintain(f.ledger, { home: f.home });
  const rows = lines(join(f.home, MIRROR_DIR, "events.jsonl")).map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((row) => row.id), [1, 2, 3]);
  assert.equal(rows[2].payload.response.__opengate_truncated, true);
  assert.ok(rows[2].payload.response.originalBytes > MAX_PAYLOAD_BYTES);
  f.cleanup();
});

test("maintain CLI supports flags, JSON, help, and exit 2 on a broken chain", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-maintain-cli-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  let result = run("maintain", "--no-mirror", "--json");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.steps.find((item: { name: string }) => item.name === "mirror").skipped, true);
  assert.match(run("help").stdout, /opengate maintain \[--vacuum\] \[--no-mirror\] \[--retain <days>\] \[--json\]/);

  const ledger = new Ledger(join(home, "ledger.db"));
  ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse" });
  ledger.database.prepare("UPDATE events SET hash = ? WHERE id = 1").run("e".repeat(64));
  ledger.close();
  result = run("maintain", "--vacuum");
  assert.equal(result.status, 2, result.stdout + result.stderr);
  rmTree(dir);
});

// ── retention (P5) ───────────────────────────────────────────────────────────
// Design fixed by docs/plans/2026-09-17-p5-retain-brief.md: only derived data is
// pruned. `events` and every receipt table are never touched.

test("retain prunes only stale search_index rows and mirror lines; events and the chain are untouched", () => {
  const f = fixture();
  const now = Date.now();
  const oldTs = new Date(now - 40 * 86_400_000).toISOString();
  const newTs = new Date(now).toISOString();
  for (let i = 0; i < 30; i++) {
    f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { marker: "stale-event", i } }, { ts: oldTs });
  }
  for (let i = 0; i < 70; i++) {
    f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { marker: "fresh-event", i } }, { ts: newTs });
  }
  indexPending(f.ledger.database);
  assert.equal((f.ledger.database.prepare("SELECT COUNT(*) AS c FROM search_index").get() as { c: number }).c, 100);
  assert.ok(search(f.ledger.database, "stale-event").length > 0);

  const report = maintain(f.ledger, { home: f.home, mirror: true, retainDays: 30, now });
  assert.equal(report.ok, true);
  assert.equal(step(report, "retain").skipped, undefined);
  assert.equal(step(report, "retain").detail, "ok · 30 index rows, 30 mirror lines, 0 report files pruned (>30 days)");

  // the derived index no longer finds the pruned event ...
  assert.equal((f.ledger.database.prepare("SELECT COUNT(*) AS c FROM search_index").get() as { c: number }).c, 70);
  assert.equal(search(f.ledger.database, "stale-event").length, 0);
  assert.ok(search(f.ledger.database, "fresh-event").length > 0);

  // ... but the ledger itself is untouched: same event count, chain still verifies.
  assert.equal((f.ledger.database.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c, 100);
  assert.equal(f.ledger.verify().ok, true);

  // mirror/events.jsonl was rewritten keeping only the newer lines.
  assert.equal(lines(join(f.home, MIRROR_DIR, "events.jsonl")).length, 70);
  assert.equal((f.ledger.database.prepare("SELECT last_id FROM mirror_state WHERE kind = 'events'").get() as { last_id: number }).last_id, 100);
  f.cleanup();
});

test("retain deletes old workflow report files; the reports row survives, flagged missing", () => {
  const f = fixture();
  const dir = join(f.home, "reports", "workflow-1");
  mkdirSync(dir, { recursive: true });
  const oldFile = join(dir, "step-0.md");
  const newFile = join(dir, "step-1.md");
  writeFileSync(oldFile, "# old step\n", "utf8");
  writeFileSync(newFile, "# new step\n", "utf8");
  const oldTime = new Date(Date.now() - 40 * 86_400_000);
  utimesSync(oldFile, oldTime, oldTime);
  const store = new ReportStore(f.ledger);
  store.add({ path: oldFile, sessionId: "s" });
  store.add({ path: newFile, sessionId: "s" });

  const report = maintain(f.ledger, { home: f.home, mirror: false, retainDays: 30 });
  assert.equal(step(report, "retain").detail, "ok · 0 index rows, 0 mirror lines, 1 report files pruned (>30 days)");
  assert.equal(existsSync(oldFile), false, "the old report file is deleted");
  assert.equal(existsSync(newFile), true, "the newer report file survives");

  const listed = store.list([]);
  assert.equal(listed.find((r) => r.path === oldFile)?.missing, true, "the row survives, flagged missing");
  assert.equal(listed.find((r) => r.path === newFile)?.missing, false);
  f.cleanup();
});

test("a maintain run with no --retain flag prunes nothing", () => {
  const f = fixture();
  const oldTs = new Date(Date.now() - 40 * 86_400_000).toISOString();
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/p", payload: { n: 1 } }, { ts: oldTs });
  indexPending(f.ledger.database);
  const dir = join(f.home, "reports", "workflow-1");
  mkdirSync(dir, { recursive: true });
  const oldFile = join(dir, "step-0.md");
  writeFileSync(oldFile, "# old\n", "utf8");
  const oldTime = new Date(Date.now() - 400 * 86_400_000);
  utimesSync(oldFile, oldTime, oldTime);
  new ReportStore(f.ledger).add({ path: oldFile, sessionId: "s" });

  const indexBefore = (f.ledger.database.prepare("SELECT COUNT(*) AS c FROM search_index").get() as { c: number }).c;
  const report = maintain(f.ledger, { home: f.home, mirror: true });
  assert.equal(step(report, "retain").skipped, true);
  assert.equal(step(report, "retain").detail, "skipped (--retain <days>)");
  assert.equal((f.ledger.database.prepare("SELECT COUNT(*) AS c FROM search_index").get() as { c: number }).c, indexBefore);
  assert.equal(lines(join(f.home, MIRROR_DIR, "events.jsonl")).length, 1);
  assert.equal(existsSync(oldFile), true, "flagless run must not delete anything, however old");
  f.cleanup();
});

test("maintain --retain via the CLI: flag has no default, and the help line documents it", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-maintain-retain-cli-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  assert.match(run("help").stdout, /opengate maintain \[--vacuum\] \[--no-mirror\] \[--retain <days>\] \[--json\]/);

  const ledger = new Ledger(join(home, "ledger.db"));
  const oldTs = new Date(Date.now() - 100 * 86_400_000).toISOString();
  ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/p" }, { ts: oldTs });
  ledger.close();

  let result = run("maintain", "--json");
  assert.equal(result.status, 0, result.stderr);
  let report = JSON.parse(result.stdout);
  assert.equal(report.steps.find((item: { name: string }) => item.name === "retain").skipped, true);

  result = run("maintain", "--retain", "30", "--json");
  assert.equal(result.status, 0, result.stderr);
  report = JSON.parse(result.stdout);
  const retainStep = report.steps.find((item: { name: string }) => item.name === "retain");
  assert.equal(retainStep.skipped, undefined);
  assert.match(retainStep.detail, /^ok · \d+ index rows, \d+ mirror lines, \d+ report files pruned \(>30 days\)$/);
  rmTree(dir);
});

// ── at-rest encryption ──────────────────────────────────────────────────────

test("mirrorEvents writes the literal \"[encrypted]\" when it cannot open a sealed row", () => {
  const home = mkdtempSync(join(tmpdir(), "og-maintain-enc-"));
  const path = join(home, "ledger.db");
  const key = "c3".repeat(32);
  const sealed = new Ledger(path, { OPENGATE_KEY: key });
  sealed.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { note: "do-not-leak-this" } });
  sealed.close();

  const noKey = new Ledger(path, {});
  mirrorEvents(noKey, join(home, MIRROR_DIR));
  const text = readFileSync(join(home, MIRROR_DIR, "events.jsonl"), "utf8");
  assert.doesNotMatch(text, /do-not-leak-this/);
  const row = JSON.parse(text.trimEnd());
  assert.equal(row.payload, "[encrypted]");
  noKey.close();
  rmTree(home);
});

test("mirrorEvents writes real content when the key is present", () => {
  const home = mkdtempSync(join(tmpdir(), "og-maintain-enc-"));
  const path = join(home, "ledger.db");
  const key = "d4".repeat(32);
  const ledger = new Ledger(path, { OPENGATE_KEY: key });
  ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { note: "visible-with-key" } });
  mirrorEvents(ledger, join(home, MIRROR_DIR));
  const row = JSON.parse(readFileSync(join(home, MIRROR_DIR, "events.jsonl"), "utf8").trimEnd());
  assert.deepEqual(row.payload, { note: "visible-with-key" });
  ledger.close();
  rmTree(home);
});

test("a sealed ledger opened without a key is unverifiable, not broken: mirror and vacuum still run", () => {
  // Measured 16.09: with `ok` alone as the gate, a keyless machine could never
  // mirror its own ledger. "Cannot tell" and "tampered" are different states.
  const home = mkdtempSync(join(tmpdir(), "og-maintain-enc-"));
  const path = join(home, "ledger.db");
  const sealed = new Ledger(path, { OPENGATE_KEY: "e5".repeat(32) });
  sealed.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { note: "sealed-content" } });
  sealed.close();

  const noKey = new Ledger(path, {});
  const report = maintain(noKey, { vacuum: true, mirror: true, home });
  assert.equal(step(report, "chain").ok, false);
  assert.match(step(report, "chain").detail, /could not be verified/);
  assert.equal(step(report, "vacuum").skipped, undefined);
  assert.equal(step(report, "mirror").skipped, undefined);
  const text = readFileSync(join(home, MIRROR_DIR, "events.jsonl"), "utf8");
  assert.doesNotMatch(text, /sealed-content/);
  assert.match(text, /\[encrypted\]/);
  noKey.close();
  rmTree(home);
});
