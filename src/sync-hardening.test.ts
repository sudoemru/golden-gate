import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { supersedeFact } from "./fact-ops.ts";
import { syncNow, syncStatus, type SyncProblem } from "./sync-engine.ts";
import { FolderHub, MAX_BLOB_BYTES, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { planIntroduction } from "./sync-ops.ts";
import { sealRecord } from "./sync-record.ts";
import { statePath, writeSyncSettings } from "./sync-state.ts";
import { TaskStore } from "./tasks.ts";
import { addMember, fingerprintOf, initIdentity, roster, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });

function device(root: string, name: string, hub: FolderHub): { home: string; ledger: Ledger; identity: Identity } {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  return { home, ledger, identity };
}

function trust(devices: Array<{ ledger: Ledger; identity: Identity }>): void {
  for (const target of devices) for (const peer of devices) {
    if (target === peer) continue;
    addMember(target.ledger, { name: peer.identity.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  }
}

const fp8 = (identity: Identity): string => identity.fingerprint.replaceAll(":", "").slice(0, 8);
const at = "2026-09-29T08:00:00.000Z";
const note = (d: { ledger: Ledger }, content: string) => new NoteStore(d.ledger).add({ kind: "decision", content, sessionId: "s" });
const notes = (d: { ledger: Ledger }) => new NoteStore(d.ledger).all(1000).map((n) => n.content).sort();
const kinds = (result: { problems: SyncProblem[] }) => result.problems.map((p) => p.kind);

function world(t: test.TestContext, prefix: string, names: string[]) {
  const root = mkdtempSync(join(tmpdir(), `og-sync-${prefix}-`));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const devices = names.map((name) => device(root, name, hub));
  t.after(() => devices.forEach((d) => d.ledger.close()));
  trust(devices);
  const secret = randomBytes(32);
  const sync = (d: { home: string; ledger: Ledger }, hubs: SyncHub[] = [hub]) => syncNow({ home: d.home, ledger: d.ledger, hubs, keys: keys(secret) });
  return { root, hub, devices, secret, sync };
}


test("two writers racing for one sequence: exactly one wins, the record is whole", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-hard-race-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const blobs = Array.from({ length: 8 }, (_, i) => Buffer.from(`writer-${i}`.repeat(1000)));
  const results = await Promise.allSettled(blobs.map((b) => hub.put("deadbeef", 1, b)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const stored = readFileSync(join(root, "hub", "deadbeef", "1.ogr"));
  assert.ok(blobs.some((b) => b.equals(stored)), "the stored record is one writer's complete bytes");
  assert.deepEqual(readdirSync(join(root, "hub", "deadbeef")), ["1.ogr"], "no temp files left behind");
});

test("a stray temp file is not a record; a truncated record is reported and does not stop other devices", async (t) => {
  const { root, hub, devices: [a, b, c], sync } = world(t, "atomic", ["dev-a", "dev-b", "dev-c"]);
  note(a!, "from a"); await sync(a!);
  note(c!, "from c"); await sync(c!);
  writeFileSync(join(root, "hub", fp8(a!.identity), "2.ogr.tmp-1-x"), "half");
  assert.equal((await hub.heads())[fp8(a!.identity)], 1);
  truncateSync(join(root, "hub", fp8(a!.identity), "1.ogr"), 20);
  const result = await sync(b!);
  assert.ok(result.problems.some((p) => p.device === fp8(a!.identity) && p.kind === "invalid"), JSON.stringify(result.problems));
  assert.ok(notes(b!).includes("from c"), "the intact device still applies");
});

test("a lock stamped in the future (clock stepped back) is stale, not busy forever", async (t) => {
  const { devices: [a], hub, secret } = world(t, "skew-lock", ["dev-a"]);
  mkdirSync(join(a!.home, "sync"), { recursive: true });
  writeFileSync(join(a!.home, "sync", "lock"), JSON.stringify({ pid: process.pid, startedAt: Date.now() + 3 * 3600_000 }));
  const result = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret) });
  assert.ok(!result.problems.some((p) => p.kind === "busy"), JSON.stringify(result.problems));
});

test("records whose timestamps are wildly skewed still converge in sequence order", async (t) => {
  const { devices: [a, b], sync } = world(t, "skew", ["dev-a", "dev-b"]);
  const store = new NoteStore(a!.ledger);
  store.add({ kind: "decision", content: "far future", sessionId: "s" });
  await sync(a!);
  a!.ledger.database.prepare("UPDATE events SET ts = '1970-01-01T00:00:00.000Z' WHERE event_type != 'x'").run();
  store.add({ kind: "decision", content: "after the epoch", sessionId: "s" });
  await sync(a!);
  await sync(b!);
  assert.deepEqual(notes(b!), ["after the epoch", "far future"]);
});

test("a second hub populated in reverse order, and a repeated pull, apply every record exactly once", async (t) => {
  const { root, hub, devices: [a, b], secret } = world(t, "reorder", ["dev-a", "dev-b"]);
  for (let i = 1; i <= 4; i++) { note(a!, `n${i}`); await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret) }); }
  const dir = join(root, "hub", fp8(a!.identity));
  const files = readdirSync(dir).filter((f) => f.endsWith(".ogr")).sort().reverse();
  const hub2 = new FolderHub(join(root, "hub2"));
  mkdirSync(join(root, "hub2", fp8(a!.identity)), { recursive: true });
  for (const f of files) copyFileSync(join(dir, f), join(root, "hub2", fp8(a!.identity), f));
  const first = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub2], keys: keys(secret) });
  assert.deepEqual(notes(b!), ["n1", "n2", "n3", "n4"], JSON.stringify(first.problems));
  const again = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub2, hub], keys: keys(secret) });
  assert.equal(again.applied, 0);
  assert.equal(new NoteStore(b!.ledger).all(1000).length, 4);
});

test("a long log is pulled by a fresh device in one run", async (t) => {
  const { devices: [a, b], hub, secret } = world(t, "long", ["dev-a", "dev-b"]);
  const N = 300;
  for (let i = 1; i <= N; i++) { note(a!, `long ${i}`); await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret), push: true, pull: false }); }
  const started = Date.now();
  const r = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: keys(secret) });
  assert.equal(new NoteStore(b!.ledger).all(10_000).length, N, JSON.stringify(r.problems));
  console.log(`# long pull ${N} records ${Date.now() - started} ms, rss ${Math.round(process.memoryUsage().rss / 1e6)} MB`);
});
