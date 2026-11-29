import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { listBackups, makeBackup, rehearse, witness } from "./backup.ts";
import { doctor } from "./doctor.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

function setup(events = 5) {
  const root = mkdtempSync(join(tmpdir(), "og-backup-test-"));
  const db = join(root, "ledger.db");
  const l = new Ledger(db, {});
  for (let i = 0; i < events; i++) l.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/x", payload: { i } });
  l.close();
  return { root, db, dir: join(root, "backups") };
}
const add = (db: string, n: number) => { const l = new Ledger(db, {}); for (let i = 0; i < n; i++) l.append({ agent: "t", sessionId: "s", eventType: "Note", toolName: null, cwd: null, payload: { n: i } }); l.close(); };
const at = (h: number) => new Date(Date.UTC(2026, 9, 27, h, 0, 0));

test("a backup is a verified copy with a sidecar naming its head, 0600", () => {
  const { root, db, dir } = setup(5);
  try {
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    assert.ok(r.ok, !r.ok ? r.reason : "");
    if (!r.ok) return;
    assert.equal(r.sidecar.events, 5);
    assert.equal(r.sidecar.headId, 5);
    assert.equal(statSync(r.path).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(`${r.path}.json`, "utf8")), r.sidecar);
  } finally { rmTree(root); }
});

test("rehearsal passes on an untouched backup and says what a restore would drop", () => {
  const { root, db, dir } = setup(5);
  try {
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    assert.ok(r.ok);
    add(db, 3);
    const h = rehearse(r.ok ? r.path : "", db, {});
    assert.equal(h.ok, true, JSON.stringify(h.steps));
    assert.equal(h.events, 5);
    assert.equal(h.wouldLose, 3);
    assert.deepEqual(h.steps.map((s) => s.step), ["sidecar", "integrity", "chain", "head", "witness"]);
  } finally { rmTree(root); }
});

test("a backup file changed after it was made fails integrity", () => {
  const { root, db, dir } = setup(3);
  try {
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    if (!r.ok) throw new Error(r.reason);
    const d = new DatabaseSync(r.path);
    d.exec("UPDATE events SET agent = 'x' WHERE id = 2");
    d.close();
    const h = rehearse(r.path, db, {});
    assert.equal(h.ok, false);
    assert.equal(h.steps.at(-1)!.step, "integrity");
  } finally { rmTree(root); }
});

test("a tampered backup whose sidecar was rewritten to match still fails on its chain", () => {
  const { root, db, dir } = setup(3);
  try {
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    if (!r.ok) throw new Error(r.reason);
    const d = new DatabaseSync(r.path);
    d.exec("UPDATE events SET agent = 'x' WHERE id = 2");
    d.close();
    const sc = { ...r.sidecar, sha256: createHash("sha256").update(readFileSync(r.path)).digest("hex") };
    writeFileSync(`${r.path}.json`, JSON.stringify(sc));
    const h = rehearse(r.path, db, {});
    assert.equal(h.ok, false);
    assert.match(h.steps.find((s) => !s.ok)!.detail, /chain breaks at event 2/);
  } finally { rmTree(root); }
});

test("the witness: a live ledger that lost the backup's head, or rewrote it, is caught", () => {
  const { root, db, dir } = setup(5);
  try {
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    if (!r.ok) throw new Error(r.reason);
    // Rolled back: the live ledger is shorter than the backup.
    const d = new DatabaseSync(db);
    d.exec("DELETE FROM events WHERE id > 3");
    d.close();
    assert.match(witness(r.sidecar, db).detail, /no event #5: it lost history/);
    assert.equal(rehearse(r.path, db, {}).ok, false);
    // Rewritten: same id, another hash.
    const fresh = setup(5);
    try {
      const b = makeBackup(fresh.db, fresh.dir, { now: at(1), env: {} });
      if (!b.ok) throw new Error(b.reason);
      const e = new DatabaseSync(fresh.db);
      // Flip the first hex digit; a fixed 'f' left a hash that already began with 'f' unchanged (~1 run in 16).
      e.exec("UPDATE events SET hash = (CASE substr(hash, 1, 1) WHEN 'f' THEN '0' ELSE 'f' END) || substr(hash, 2) WHERE id = 5");
      e.close();
      assert.match(witness(b.sidecar, fresh.db).detail, /different hash/);
    } finally { rmTree(fresh.root); }
  } finally { rmTree(root); }
});

test("rotation keeps the newest N, and only after the new one is in place", () => {
  const { root, db, dir } = setup(2);
  try {
    for (let h = 1; h <= 4; h++) { add(db, 1); assert.ok(makeBackup(db, dir, { now: at(h), keep: 2, env: {} }).ok); }
    const kept = listBackups(dir);
    assert.deepEqual(kept.map((b) => b.sidecar!.events), [6, 5]);
    writeFileSync(join(dir, "notes.txt"), "mine");
    makeBackup(db, dir, { now: at(5), keep: 1, env: {} });
    assert.ok(existsSync(join(dir, "notes.txt")), "a file this module did not name is never removed");
  } finally { rmTree(root); }
});

test("a backup the copy could not verify is refused and nothing is kept", () => {
  const { root, db, dir } = setup(3);
  try {
    const d = new DatabaseSync(db);
    d.exec("UPDATE events SET payload = '{\"i\":99}' WHERE id = 2");
    d.close();
    const r = makeBackup(db, dir, { now: at(1), env: {} });
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : "", /breaks at event 2/);
    assert.equal(listBackups(dir).length, 0);
  } finally { rmTree(root); }
});

test("doctor: no backup, a fresh one, a stale one, and a live ledger behind its backup", () => {
  const { root, db, dir } = setup(3);
  const check = (now: number) => doctor({ ledgerPath: db, backupDir: dir, expectedTails: [], mcpConfigPath: join(root, "none.json"), policy: DEFAULT_POLICY, env: {}, now, runner: () => ({ ok: true, detail: "" }), harnesses: [], acpEditors: [] })
    .find((c) => c.name === "ledger backup")!;
  try {
    assert.equal(check(at(1).getTime()).ok, false);
    assert.equal(check(at(1).getTime()).fix, "opengate backup");
    makeBackup(db, dir, { now: at(1), env: {} });
    assert.equal(check(at(2).getTime()).ok, true);
    assert.equal(check(at(1).getTime() + 8 * 86_400_000).ok, false, "older than seven days");
    const d = new DatabaseSync(db);
    d.exec("DELETE FROM events WHERE id = 3");
    d.close();
    const c = check(at(2).getTime());
    assert.equal(c.ok, false);
    assert.match(c.detail, /lost history/);
  } finally { rmTree(root); }
});

