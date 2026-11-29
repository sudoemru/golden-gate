import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { migrateHubs } from "./sync-migrate.ts";
import { FolderHub } from "./sync-hub.ts";
import { readSyncSettings, writeSyncSettings } from "./sync-state.ts";
import { rmTree } from "./fs.testkit.ts";

function rig(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "og-migrate-"));
  const ledger = new Ledger(join(root, "home", "ledger.db"));
  t.after(() => { ledger.close(); rmTree(root); });
  const old = new FolderHub(join(root, "old"));
  const next = new FolderHub(join(root, "new"));
  writeSyncSettings(join(root, "home"), { deviceName: "d", hubs: [old.address], epoch: 3 }, ledger);
  return { root, home: join(root, "home"), ledger, old, next };
}

test("migrate copies records byte for byte, skips existing ones and adds the hub", async (t) => {
  const { home, ledger, old, next } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from([0, 1, 2, 255]));
  await old.put("aaaaaaaa", 2, Buffer.from("two"));
  await old.put("bbbbbbbb", 1, Buffer.from("bee"));
  await next.put("aaaaaaaa", 1, Buffer.from([0, 1, 2, 255])); // already there
  const r = await migrateHubs({ home, ledger, to: next.address });
  assert.deepEqual([r.copied, r.skipped, r.verified, r.changed], [2, 1, 3, true]);
  assert.deepEqual(await next.heads(), { aaaaaaaa: 2, bbbbbbbb: 1 });
  assert.deepEqual((await next.get("aaaaaaaa", 0))[0]!.blob, Buffer.from([0, 1, 2, 255]));
  assert.deepEqual(readSyncSettings(home).hubs, [old.address, next.address]);
  assert.equal(readSyncSettings(home).epoch, 3);
  const again = await migrateHubs({ home, ledger, to: next.address, sources: [old] });
  assert.deepEqual([again.copied, again.skipped, again.changed], [0, 3, false]);
  assert.equal(ledger.ofTypeAfter("SyncHubMigrated", 0).length, 2);
});

test("migrate --replace puts the new hub in place of the old ones", async (t) => {
  const { home, ledger, old, next } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  const r = await migrateHubs({ home, ledger, to: next.address, replace: true });
  assert.deepEqual(r.hubs, [next.address]);
  assert.deepEqual(readSyncSettings(home).hubs, [next.address]);
});

test("migrate refuses a target that holds a different record, and leaves sync.json alone", async (t) => {
  const { home, ledger, old, next } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  await next.put("aaaaaaaa", 1, Buffer.from("different"));
  await assert.rejects(migrateHubs({ home, ledger, to: next.address }), /different record/);
  assert.deepEqual(readSyncSettings(home).hubs, [old.address]);
});

test("migrate: a failed verification never changes sync.json", async (t) => {
  const { home, ledger, old, next } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  const lossy = Object.create(next) as FolderHub;
  lossy.get = async () => [];
  lossy.put = async () => undefined; // pretends to store
  await assert.rejects(migrateHubs({ home, ledger, to: next.address, target: lossy }), /verification failed/);
  assert.deepEqual(readSyncSettings(home).hubs, [old.address]);
});

test("migrate --replace refuses when a source cannot be read; without it the gap is reported and the rest copies", async (t) => {
  const { home, ledger, old, next } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  const dead = new FolderHub(join(home, "dead"));
  dead.heads = async () => { throw new Error("unreachable"); };
  await assert.rejects(migrateHubs({ home, ledger, to: next.address, replace: true, sources: [old, dead] }), /cannot read/);
  const r = await migrateHubs({ home, ledger, to: next.address, sources: [old, dead] });
  assert.equal(r.copied, 1);
  assert.equal(readFileSync(join(next.root, "aaaaaaaa", "1.ogr"), "utf8"), "one");
});

test("migrate refuses when two sources disagree about a record", async (t) => {
  const { home, ledger, old, next, root } = rig(t);
  const other = new FolderHub(join(root, "other"));
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  await other.put("aaaaaaaa", 1, Buffer.from("uno"));
  await assert.rejects(migrateHubs({ home, ledger, to: next.address, sources: [old, other] }), /disagree/);
});

test("opengate sync migrate runs from the CLI and leaves a receipt", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { home, ledger, old, next, root } = rig(t);
  await old.put("aaaaaaaa", 1, Buffer.from("one"));
  void ledger;
  const run = spawnSync(process.execPath, [join(process.cwd(), "src/cli.ts"), "sync", "migrate", "--to", next.address, "--json"], { env: { ...process.env, OPENGATE_HOME: home }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).copied, 1);
  assert.deepEqual(readSyncSettings(home).hubs, [old.address, next.address]);
  const bad = spawnSync(process.execPath, [join(process.cwd(), "src/cli.ts"), "sync", "migrate"], { env: { ...process.env, OPENGATE_HOME: home }, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage: opengate sync migrate/);
  void root;
});
