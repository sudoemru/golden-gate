import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { maintain } from "./maintain.ts";
import { pruneForeign, renderForeignVerify, verifyForeign } from "./sync-foreign.ts";
import { applyLedgerRecord, FOREIGN_TABLE } from "./sync-layers.ts";
import { rmTree } from "./fs.testkit.ts";

const DEV = "ab12cd34";
const DAY = 86_400_000;

function fixture(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "og-foreign-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  t.after(() => { ledger.close(); rmTree(home); });
  const importRecord = (seq: number, count: number, ageDays: number, first = 1) => {
    const events = Array.from({ length: count }, (_, i) => ({
      ref: { device: DEV, id: first + i }, ts: new Date(Date.now() - ageDays * DAY).toISOString(), agent: "claude-code", sessionId: "s",
      eventType: "PostToolUse", toolName: "Bash", payload: { n: first + i }, cwd: "/p",
    }));
    return applyLedgerRecord({ home, ledger, state: {} as never, layer: "ledger", device: DEV, seq, name: "laptop", self: null, body: { ops: [], events } });
  };
  const raw = (sql: string, ...args: Array<string | number>) => ledger.database.prepare(sql).run(...args);
  return { home, ledger, importRecord, raw };
}

test("a ledger that never imported anything has no foreign section", (t) => {
  const f = fixture(t);
  assert.equal(verifyForeign(f.ledger), null);
  assert.deepEqual(renderForeignVerify(null), []);
});

test("intact foreign events match their digest receipts", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 0); await f.importRecord(2, 2, 0, 10);
  const v = verifyForeign(f.ledger)!;
  assert.equal(v.ok, true);
  assert.deepEqual([v.receipts, v.rows, v.pruned], [2, 5, 0]);
  assert.match(renderForeignVerify(v)[0]!, /5 rows in 2 imported record\(s\) — match/);
  assert.equal(f.ledger.verify().ok, true, "the main chain is untouched");
});

test("an edited foreign row is reported as a mismatch", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 0);
  f.raw(`UPDATE ${FOREIGN_TABLE} SET payload = '{"n":999}' WHERE origin_id = 2`);
  const v = verifyForeign(f.ledger)!;
  assert.equal(v.ok, false);
  assert.deepEqual(v.mismatched, [{ device: DEV, seq: 1 }]);
  assert.match(renderForeignVerify(v).join("\n"), /TAMPERED — record ab12cd34#1/);
});

test("a deleted foreign row, or a whole deleted record, is missing; an unvouched row is an orphan", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 0); await f.importRecord(2, 2, 0, 10);
  f.raw(`DELETE FROM ${FOREIGN_TABLE} WHERE origin_id = 1`);
  f.raw(`DELETE FROM ${FOREIGN_TABLE} WHERE record_seq = 2`);
  f.raw(`INSERT INTO ${FOREIGN_TABLE} (device, device_name, origin_id, record_seq, ts, agent, session_id, event_type, aad, imported_at) VALUES (?, 'x', 77, 9, ?, 'a', 's', 'e', 'aad', ?)`, DEV, new Date().toISOString(), new Date().toISOString());
  const v = verifyForeign(f.ledger)!;
  assert.deepEqual(v.missing, [{ device: DEV, seq: 1, expected: 3, found: 2 }, { device: DEV, seq: 2, expected: 2, found: 0 }]);
  assert.equal(v.orphanRows, 1);
  assert.equal(v.ok, false);
  assert.match(renderForeignVerify(v).join("\n"), /ORPHAN — 1 row/);
});

test("prune removes only whole old records, leaves receipts, and verify calls them pruned", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 40); await f.importRecord(2, 2, 1, 10);
  const before = f.ledger.lastId();
  const out = pruneForeign(f.ledger, new Date(Date.now() - 30 * DAY).toISOString());
  assert.deepEqual(out, { records: 1, rows: 3, kept: 0 });
  assert.equal((f.ledger.database.prepare(`SELECT COUNT(*) AS n FROM ${FOREIGN_TABLE}`).get() as { n: number }).n, 2);
  assert.equal(f.ledger.lastId(), before + 1, "one prune receipt, no event deleted");
  assert.equal(f.ledger.verify().ok, true);
  const v = verifyForeign(f.ledger)!;
  assert.equal(v.ok, true);
  assert.equal(v.pruned, 1);
  assert.match(renderForeignVerify(v)[0]!, /1 pruned by retain/);
  assert.deepEqual(pruneForeign(f.ledger, new Date(Date.now() - 30 * DAY).toISOString()), { records: 0, rows: 0, kept: 0 }, "idempotent");
});

test("a tampered record is kept by prune, and a removal without a prune receipt stays missing", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 40); await f.importRecord(2, 2, 40, 10);
  f.raw(`UPDATE ${FOREIGN_TABLE} SET agent = 'evil' WHERE origin_id = 1`);
  const out = pruneForeign(f.ledger, new Date().toISOString());
  assert.deepEqual(out, { records: 1, rows: 2, kept: 1 });
  assert.deepEqual(verifyForeign(f.ledger)!.mismatched, [{ device: DEV, seq: 1 }]);
  f.raw(`DELETE FROM ${FOREIGN_TABLE}`);
  assert.deepEqual(verifyForeign(f.ledger)!.missing, [{ device: DEV, seq: 1, expected: 3, found: 0 }]);
});

test("maintain --retain prunes foreign records and reports them", async (t) => {
  const f = fixture(t);
  await f.importRecord(1, 3, 40); await f.importRecord(2, 2, 1, 10);
  const report = maintain(f.ledger, { home: f.home, mirror: false, retainDays: 30 });
  const step = report.steps.find((s) => s.name === "retain")!;
  assert.equal(step.ok, true);
  assert.match(step.detail, /3 foreign rows in 1 record\(s\) pruned/);
  assert.equal(verifyForeign(f.ledger)!.ok, true);
  const again = maintain(f.ledger, { home: f.home, mirror: false, retainDays: 30 });
  assert.doesNotMatch(again.steps.find((s) => s.name === "retain")!.detail, /foreign/);
  const plain = maintain(f.ledger, { home: f.home, mirror: false });
  assert.match(plain.steps.find((s) => s.name === "retain")!.detail, /skipped/);
});

test("opengate verify prints a separate foreign section and fails on tampering; no table = today's output", async (t) => {
  const f = fixture(t);
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "verify"], { env: { ...process.env, OPENGATE_HOME: f.home, OPENGATE_DB: join(f.home, "ledger.db") }, encoding: "utf8" });
  let r = run();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^OK — \d+ events, hash chain intact\.\n$/);
  await f.importRecord(1, 2, 0);
  r = run();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Foreign events: 2 rows in 1 imported record\(s\) — match/);
  f.raw(`UPDATE ${FOREIGN_TABLE} SET payload = '{"n":5}' WHERE origin_id = 1`);
  r = run();
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /OK — \d+ events, hash chain intact\./);
  assert.match(r.stderr, /TAMPERED — record ab12cd34#1/);
});
