import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("three homes converge through a zero-knowledge folder hub", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-three-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "device-a", hub);
  const b = device(root, "device-b", hub);
  const c = device(root, "device-c", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); c.ledger.close(); });
  trust([a, b, c]);
  const secret = randomBytes(32);
  const receipt = a.ledger.append({ agent: "codex", sessionId: "work", eventType: "PostToolUse", cwd: "/private/project", payload: { result: "proof" } });
  const known = Array.from({ length: 20 }, (_, i) => `known fact string ${i} private scope`);
  for (const content of known) new MemoryStore(a.ledger).add({ kind: "fact", content, scope: "/private/project", confidence: 1, sourceEventIds: [receipt.id] });

  assert.equal((await syncNow({ home: a.home, ledger: a.ledger, hubs: [hub], keys: keys(secret) })).pushed, 1);
  assert.equal((await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keys(secret) })).applied, 20);
  assert.equal((await syncNow({ home: c.home, ledger: c.ledger, hubs: [hub], keys: keys(secret) })).applied, 20);
  assert.deepEqual(new MemoryStore(b.ledger).current().map((m) => m.content), known);
  assert.deepEqual(new MemoryStore(c.ledger).current().map((m) => m.content), known);
  const hubText = readdirSync(join(root, "hub"), { recursive: true }).filter((p) => String(p).endsWith(".ogr"))
    .map((p) => readFileSync(join(root, "hub", String(p)), "utf8")).join("\n");
  assert.equal(known.filter((value) => hubText.includes(value)).length, 0);
  assert.equal(hubText.includes("/private/project"), false);
});

test("pull refuses a forged signature and reports a withheld gap", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-fault-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "fault-a", hub);
  const b = device(root, "fault-b", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  trust([a, b]);
  const secret = randomBytes(32);
  const fp = a.identity.fingerprint.replaceAll(":", "").slice(0, 8);
  const forged = sealRecord({ device: fp, seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, secret, generateKeyPairSync("ed25519").privateKey);
  await hub.put(fp, 1, Buffer.from(JSON.stringify(forged)));
  let result = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keys(secret) });
  assert.equal(result.problems.some((p) => p.kind === "forged"), true);

  const secondHub = new FolderHub(join(root, "gap-hub"));
  const seq2 = sealRecord({ device: fp, seq: 2, prev: "0".repeat(64), epoch: 1, layer: "brain" }, { ops: [], events: [] }, secret, a.identity.privateKey);
  const path = join(root, "gap-hub", fp, "2.ogr");
  mkdirSync(join(root, "gap-hub", fp), { recursive: true });
  writeFileSync(path, JSON.stringify(seq2));
  result = await syncNow({ home: b.home, ledger: b.ledger, hubs: [secondHub], keys: keys(secret) });
  assert.equal(result.problems.some((p) => p.kind === "withheld" && p.seq === 1), true);
});

// --- 29.09 review regressions (findings 2, 3, 4, 6, 7 and the LOW items) --------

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

test("a paired device cannot add, promote or remove roster members through a record (finding 2)", async (t) => {
  const { hub, devices: [a, b, c], secret, sync } = world(t, "roster", ["dev-a", "dev-b", "dev-c"]);
  const evil = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const event = (id: number, eventType: string, payload: unknown) => ({ ref: { device: fp8(a!.identity), id }, ts: at, agent: "x", sessionId: "s", eventType, toolName: null, payload, cwd: null });
  const body = { ops: [], events: [
    event(900, "TeamMemberAdded", { name: "evil", fingerprint: fingerprintOf(evil), publicKey: evil, roles: ["approver:/", "contributor", "curator", "device"] }),
    event(901, "TeamMemberRemoved", { name: "dev-b", fingerprint: b!.identity.fingerprint }),
  ] };
  await hub.put(fp8(a!.identity), 1, Buffer.from(JSON.stringify(sealRecord({ device: fp8(a!.identity), seq: 1, prev: null, epoch: 1, layer: "brain" }, body, secret, a!.identity.privateKey))));
  const before = roster(c!.ledger).members.map((m) => `${m.name}:${m.roles.join("+")}`);
  await sync(c!);
  assert.deepEqual(roster(c!.ledger).members.map((m) => `${m.name}:${m.roles.join("+")}`), before);
});

test("closing and citing the receiver's own entities converges: no stall, no echo, SyncRan every run (finding 3)", async (t) => {
  const { devices: [a, b], sync } = world(t, "cross", ["dev-a", "dev-b"]);
  new TaskStore(a!.ledger).add({ content: "task born on A", sessionId: "s" });
  await sync(a!);
  await sync(b!);
  note(b!, "note born on B");
  new TaskStore(b!.ledger).close(new TaskStore(b!.ledger).all().find((task) => task.content === "task born on A")!.id);
  await sync(b!);
  const first = await sync(a!);
  assert.deepEqual(first.problems, []);
  assert.deepEqual(new TaskStore(a!.ledger).all().map((task) => [task.content, task.closedAt !== null]), [["task born on A", true]]);
  await sync(a!);
  await sync(b!);
  assert.deepEqual(notes(b!), ["note born on B"]);
  assert.deepEqual(notes(a!), ["note born on B"]);
  assert.equal(a!.ledger.scanAll().filter((event) => event.eventType === "SyncRan").length, 3);
});

test("one unresolvable record is reported and does not stop the devices after it (finding 3)", async (t) => {
  const { hub, devices: [x, y, reader], secret, sync } = world(t, "isolate", ["dev-x", "dev-y", "dev-r"]);
  const [bad, good] = fp8(x!.identity) < fp8(y!.identity) ? [x!, y!] : [y!, x!];
  const closeUnknown = { type: "TaskClosed", task: { device: "0badf00d", id: 7 }, closedAt: at };
  await hub.put(fp8(bad.identity), 1, Buffer.from(JSON.stringify(sealRecord({ device: fp8(bad.identity), seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [closeUnknown], events: [] }, secret, bad.identity.privateKey))));
  note(good, "from the good device");
  await sync(good);
  const result = await sync(reader!);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.device, p.seq]), [["unresolved", fp8(bad.identity), 1]]);
  assert.deepEqual(notes(reader!), ["from the good device"]);
  assert.equal(reader!.ledger.scanAll().filter((event) => event.eventType === "SyncRan").length, 1);
});

test("a state.json rolled back behind the hub never seals a used sequence again (finding 4)", async (t) => {
  const { root, devices: [a, b], sync } = world(t, "rollback-state", ["dev-a", "dev-b"]);
  note(a!, "n1"); await sync(a!); await sync(b!);
  const snapshot = readFileSync(statePath(a!.home));
  note(a!, "n2"); await sync(a!);
  const slot2 = readFileSync(join(root, "hub", fp8(a!.identity), "2.ogr"));
  writeFileSync(statePath(a!.home), snapshot);
  note(a!, "n3");
  const after = await sync(a!);
  assert.deepEqual(kinds(after), ["conflict"]);
  assert.equal(readFileSync(join(root, "hub", fp8(a!.identity), "2.ogr")).equals(slot2), true);
  assert.equal(after.queued, 0);
  const reader = await sync(b!);
  assert.deepEqual(reader.problems, []);
  assert.deepEqual(notes(b!), ["n1", "n2"]);
});

// The crash is simulated with a read-only directory, which root writes through anyway (a root container, 04.10),
// and which Windows does not enforce at all (a directory's read-only bit does not stop writes inside it).
test("a crash between sealing and saving state never reuses the sequence (finding 4)", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async (t) => {
  const { devices: [a, b], sync } = world(t, "crash-window", ["dev-a", "dev-b"]);
  note(a!, "n1"); await sync(a!);
  note(a!, "n2");
  const syncDir = join(a!.home, "sync");
  chmodSync(syncDir, 0o500); // state.json cannot be replaced: the run dies mid-record
  try { await assert.rejects(sync(a!)); } finally { chmodSync(syncDir, 0o700); }
  note(a!, "n3");
  const resumed = await sync(a!);
  assert.deepEqual(resumed.problems, []);
  const reader = await sync(b!);
  assert.deepEqual(reader.problems, []);
  assert.deepEqual(notes(b!), ["n1", "n2", "n3"]);
});

test("a queued record the hub already holds with different bytes is a conflict, not unreachable (finding 4)", async (t) => {
  const { hub, devices: [a], sync } = world(t, "conflict", ["dev-a"]);
  const down: SyncHub = { address: hub.address, put: () => Promise.reject(new Error("connect ECONNREFUSED")), heads: () => Promise.reject(new Error("connect ECONNREFUSED")), get: () => Promise.reject(new Error("connect ECONNREFUSED")), list: () => Promise.reject(new Error("connect ECONNREFUSED")), pairPut: () => Promise.reject(new Error("down")), pairGet: () => Promise.reject(new Error("down")) };
  note(a!, "written offline");
  assert.equal((await sync(a!, [down])).queued, 1);
  await hub.put(fp8(a!.identity), 1, Buffer.from("{\"a twin\":true}"));
  const result = await sync(a!);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.seq]), [["conflict", 1]]);
  assert.equal(result.queued, 1);
});

test("a hub that hides a device's whole log is reported as a regression (finding 6)", async (t) => {
  const { root, devices: [a, b], sync } = world(t, "hide", ["dev-a", "dev-b"]);
  note(a!, "n1"); await sync(a!); await sync(b!);
  renameSync(join(root, "hub", fp8(a!.identity)), join(root, "hidden"));
  const result = await sync(b!);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.device]), [["replay", fp8(a!.identity)]]);
});

test("pull reads each record once, not the whole tail per sequence (finding 7)", async (t) => {
  const { hub, devices: [a, b], sync } = world(t, "linear", ["dev-a", "dev-b"]);
  const records = 30;
  for (let i = 0; i < records; i++) { note(a!, `n${i}`); await sync(a!); }
  let blobs = 0;
  let gets = 0;
  const counting: SyncHub = { address: hub.address, put: hub.put.bind(hub), heads: hub.heads.bind(hub), pairGet: hub.pairGet.bind(hub), list: hub.list.bind(hub), pairPut: hub.pairPut.bind(hub),
    async get(d, after) { gets++; const out = await hub.get(d, after); blobs += out.length; return out; } };
  const result = await sync(b!, [counting]);
  assert.equal(result.pulled, records);
  assert.deepEqual({ blobs, gets }, { blobs: records, gets: 1 });
});

test("a forgery is reported as forged even when it also claims another epoch (LOW)", async (t) => {
  const { hub, devices: [a, b], secret, sync } = world(t, "forged-epoch", ["dev-a", "dev-b"]);
  const forged = sealRecord({ device: fp8(a!.identity), seq: 1, prev: null, epoch: 2, layer: "brain" }, { ops: [], events: [] }, secret, generateKeyPairSync("ed25519").privateKey);
  await hub.put(fp8(a!.identity), 1, Buffer.from(JSON.stringify(forged)));
  assert.deepEqual(kinds(await sync(b!)), ["forged"]);
});

test("a genuine record for a layer S0 does not sync is refused (LOW)", async (t) => {
  const { hub, devices: [a, b], secret, sync } = world(t, "layer", ["dev-a", "dev-b"]);
  const smuggled = { type: "NoteAdded", ref: { device: fp8(a!.identity), id: 1 }, kind: "decision", content: "policy smuggled as brain", area: null, sessionId: "s", createdAt: at };
  await hub.put(fp8(a!.identity), 1, Buffer.from(JSON.stringify(sealRecord({ device: fp8(a!.identity), seq: 1, prev: null, epoch: 1, layer: "policy" }, { ops: [smuggled], events: [] }, secret, a!.identity.privateKey))));
  assert.deepEqual(kinds(await sync(b!)), ["refused"]);
  assert.deepEqual(notes(b!), []);
});

test("a forged copy on one hub does not block the genuine copy on another (LOW)", async (t) => {
  const { root, devices: [a, b], secret, sync } = world(t, "mirror", ["dev-a", "dev-b"]);
  const first = new FolderHub(join(root, "first"));
  const second = new FolderHub(join(root, "second"));
  note(a!, "genuine");
  await sync(a!, [second]);
  const forged = sealRecord({ device: fp8(a!.identity), seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, secret, generateKeyPairSync("ed25519").privateKey);
  await first.put(fp8(a!.identity), 1, Buffer.from(JSON.stringify(forged)));
  const result = await sync(b!, [first, second]);
  assert.deepEqual(notes(b!), ["genuine"]);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.hub]), [["forged", first.address]]);
});

// --- 30.09 review 2, finding 1: device introduction ------------------------------

/** A pairs B and C; B and C never met. Sorted ids let a test pick whose folder the hub lists first. */
function gapWorld(t: test.TestContext, prefix: string, cBeforeA: boolean) {
  const root = mkdtempSync(join(tmpdir(), `og-sync-${prefix}-`));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const all = ["dev-x", "dev-y", "dev-z"].map((name) => device(root, name, hub));
  t.after(() => all.forEach((d) => d.ledger.close()));
  all.sort((p, q) => fp8(p.identity).localeCompare(fp8(q.identity)));
  const [a, b, c] = cBeforeA ? [all[2]!, all[1]!, all[0]!] : [all[0]!, all[1]!, all[2]!];
  trust([a, b]);
  trust([a, c]);
  const secret = randomBytes(32);
  const sync = (d: { home: string; ledger: Ledger }) => syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: keys(secret) });
  return { root, hub, a, b, c, secret, sync };
}
const names = (d: { ledger: Ledger }) => roster(d.ledger).members.map((m) => m.name).sort();

for (const cBeforeA of [false, true]) {
  test(`a device paired only to A reaches B through A's introduction, hub lists C ${cBeforeA ? "before" : "after"} A (30.09 finding 1)`, async (t) => {
    const { a, b, c, sync } = gapWorld(t, `gap-${cBeforeA}`, cBeforeA);
    await sync(a);
    note(c, "from-c");
    await sync(c);
    const result = await sync(b);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(names(b), [a.identity.name, b.identity.name, c.identity.name].sort());
    assert.deepEqual(roster(b.ledger).members.find((m) => m.name === c.identity.name)!.roles, ["device"]);
    assert.deepEqual(notes(b), ["from-c"]);
  });
}

test("a device nobody has introduced is reported unresolved, not invalid (30.09 finding 1)", async (t) => {
  const { a, b, c, sync } = gapWorld(t, "unknown", false);
  note(c, "from-c");
  note(a, "from-a");
  await sync(c);
  const result = await sync(b);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.device]), [["unresolved", fp8(c.identity)]]);
  await sync(a);
  assert.deepEqual((await sync(b)).problems, []);
  assert.deepEqual(notes(b), ["from-a", "from-c"]);
});

test("a device paired to B later learns A and C through B (30.09 finding 1)", async (t) => {
  const { root, hub, a, b, c, secret, sync } = gapWorld(t, "late", false);
  await sync(a);
  await sync(c);
  await sync(b);
  await sync(b);
  note(a, "from-a");
  note(c, "from-c");
  await sync(a);
  await sync(c);
  const d = device(root, "dev-d", hub);
  t.after(() => d.ledger.close());
  trust([b, d]);
  const result = await syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: keys(secret) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(names(d), [a, b, c, d].map((x) => x.identity.name).sort());
  assert.deepEqual(notes(d), ["from-a", "from-c"]);
});

test("an introduction grants device only and changes nothing that exists (30.09 finding 1)", async (t) => {
  const { hub, a, c, secret, sync } = gapWorld(t, "powers", false);
  const stranger = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const ops = [
    { type: "DeviceIntroduced", name: "renamed-a", publicKey: a.identity.publicKey, roles: ["curator"] },
    { type: "DeviceIntroduced", name: "newcomer", publicKey: stranger, roles: ["approver:/", "curator", "contributor"], remove: c.identity.name },
  ];
  const id = fp8(a.identity);
  await hub.put(id, 1, Buffer.from(JSON.stringify(sealRecord({ device: id, seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops, events: [] }, secret, a.identity.privateKey))));
  const before = roster(c.ledger).members.map((m) => `${m.name}:${m.fingerprint}:${m.roles.join("+")}`);
  const result = await sync(c);
  assert.deepEqual(result.problems, []);
  const after = roster(c.ledger).members.map((m) => `${m.name}:${m.fingerprint}:${m.roles.join("+")}`);
  assert.deepEqual(after.filter((row) => !before.includes(row)), [`newcomer:${fingerprintOf(stranger)}:device`]);
  assert.deepEqual(before.filter((row) => !after.includes(row)), []);
});

test("introduced names: a taken name gets the record id, a record-id collision is refused (30.09 finding 1)", async (t) => {
  const { a, c } = gapWorld(t, "names", false);
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const twin = { name: a.identity.name, publicKey: other };
  const members = roster(c.ledger).members;
  const plan = planIntroduction(members, twin.name, other);
  assert.deepEqual(plan, { kind: "add", name: `${twin.name}-${fingerprintOf(other).replaceAll(":", "").slice(0, 8)}`, fingerprint: fingerprintOf(other) });
  // A member whose record id equals the newcomer's but whose key differs cannot be forged through the
  // roster (it verifies fingerprint against key), so the collision rule is checked on the plan itself.
  const squatter = { name: "squatter", fingerprint: `${fingerprintOf(other).slice(0, 9)}0000:0000:0000:0000:0000:0000` };
  assert.equal(planIntroduction([squatter], "newcomer", other).kind, "clash");
  assert.deepEqual(planIntroduction(members, "x", a.identity.publicKey), { kind: "known" });
});

// A hub that refuses writes while still serving reads.
const readOnly = (hub: FolderHub): SyncHub => ({ address: hub.address, put: () => Promise.reject(new Error("offline")), heads: () => hub.heads(), get: (d, a) => hub.get(d, a), list: (d) => hub.list(d), pairPut: (t, n, b) => hub.pairPut(t, n, b), pairGet: (t, n) => hub.pairGet(t, n) });

test("a hub that missed a record while offline is repaired from the other hub (30.09 review 2, finding 2)", async (t) => {
  const { root, devices: [a], sync } = world(t, "repair", ["dev-a"]);
  const good = new FolderHub(join(root, "good"));
  const lag = new FolderHub(join(root, "lag"));
  note(a!, "mirror me");
  const first = await sync(a!, [good, readOnly(lag)]);
  assert.equal(first.queued, 0);
  assert.deepEqual(await lag.heads(), {});
  await sync(a!, [good, lag]);
  assert.deepEqual(await lag.heads(), await good.heads());
  assert.equal((await lag.get(fp8(a!.identity), 0))[0]!.blob.equals((await good.get(fp8(a!.identity), 0))[0]!.blob), true);
  const receipts = a!.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'SyncRecordMirrored'").get() as { n: number };
  assert.equal(receipts.n, 1);
});

test("a lagging hub never sees seq N+1 before N when N+1 is queued (30.09 review 2, finding 2)", async (t) => {
  const { root, devices: [a], sync } = world(t, "gap", ["dev-a"]);
  const good = new FolderHub(join(root, "good"));
  const lag = new FolderHub(join(root, "lag"));
  const me = fp8(a!.identity);
  note(a!, "one");
  await sync(a!, [good, readOnly(lag)]);
  note(a!, "two");
  const order: number[] = [];
  const watched: SyncHub = { ...readOnly(lag), put: async (d, s, b) => { order.push(s); await lag.put(d, s, b); } };
  await sync(a!, [good, watched]);
  assert.deepEqual(order, [1, 2]);
  assert.deepEqual(await lag.heads(), { [me]: 2 });
  assert.deepEqual(await good.heads(), { [me]: 2 });
});

test("a forged or foreign blob for the missing slot is not mirrored (30.09 review 2, finding 2)", async (t) => {
  const { root, devices: [a], secret, sync } = world(t, "nomirror", ["dev-a"]);
  const evil = new FolderHub(join(root, "evil"));
  const lag = new FolderHub(join(root, "lag"));
  const me = fp8(a!.identity);
  const forged = sealRecord({ device: me, seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, secret, generateKeyPairSync("ed25519").privateKey);
  await evil.put(me, 1, Buffer.from(JSON.stringify(forged)));
  await sync(a!, [evil, lag]);
  assert.deepEqual(await lag.heads(), {});
});

test("a hub claiming an inflated head does not block the honest hub (30.09 review 2, finding 2)", async (t) => {
  const { root, devices: [a], sync } = world(t, "inflated", ["dev-a"]);
  const good = new FolderHub(join(root, "good"));
  const liar = new FolderHub(join(root, "liar"));
  const me = fp8(a!.identity);
  const lying: SyncHub = { ...readOnly(liar), heads: async () => ({ [me]: 999 }), get: async () => [] };
  note(a!, "one");
  // Sealed and queued first: a hub ahead of our state makes sealing refuse by design (restored-backup guard).
  assert.equal((await sync(a!, [readOnly(good)])).queued, 1);
  const result = await sync(a!, [good, lying]);
  assert.deepEqual(await good.heads(), { [me]: 1 });
  assert.equal(result.problems.some((p) => p.hub === good.address), false);
});

// Finding 4 (30.09 review 2): the earliest close wins on every device, in any arrival order.
for (const kind of ["task", "goal"] as const) {
  for (const order of [["dev-b", "dev-c"], ["dev-c", "dev-b"]]) {
    test(`a ${kind} closed on two devices converges to the earliest close, arrival ${order.join(" then ")} (review 2, finding 4)`, async (t) => {
      const { devices, sync } = world(t, `close-${kind}`, ["dev-a", "dev-b", "dev-c"]);
      const [a, b, c] = devices;
      const by = { "dev-b": b!, "dev-c": c! } as const;
      const store = (d: { ledger: Ledger }) => kind === "task" ? new TaskStore(d.ledger) : new GoalStore(d.ledger);
      const closed = (d: { ledger: Ledger }) => store(d).all()[0]!.closedAt;
      if (kind === "task") new TaskStore(a!.ledger).add({ content: "shared", sessionId: "s" });
      else new GoalStore(a!.ledger).add({ content: "shared", sessionId: "s" });
      for (const d of devices) await sync(d);
      const early = "2099-02-01T00:00:00.000Z";
      const late = "2099-03-01T00:00:00.000Z";
      const closeAt = (d: { ledger: Ledger }, when: string) => kind === "task" ? new TaskStore(d.ledger).close(1, when) : new GoalStore(d.ledger).close(1, undefined, when);
      closeAt(b!, early);
      closeAt(c!, late);
      for (const name of order) await sync(by[name as "dev-b" | "dev-c"]);
      for (const d of devices) await sync(d);
      for (const d of devices) await sync(d);
      assert.deepEqual(devices.map(closed), [early, early, early]);
      // No ping-pong: a further full round leaves no new close receipts.
      const closes = () => devices.map((d) => (d.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type IN ('SyncTaskClosed','SyncGoalClosed')").get() as { n: number }).n);
      const seen = closes();
      for (const d of devices) await sync(d);
      assert.deepEqual(devices.map(closed), [early, early, early]);
      assert.deepEqual(closes(), seen);
    });
  }
}

const cycleKinds = (problems: SyncProblem[]) => problems.filter((p) => p.kind === "cycle");

test("a supersession cycle is reported, not silent, and does not duplicate its receipt (review 2, finding 5)", async (t) => {
  const { hub, devices: [victim, attacker], secret, sync } = world(t, "cycle", ["victim", "attacker"]);
  const evidence = victim!.ledger.append({ agent: "x", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } });
  const store = new MemoryStore(victim!.ledger);
  const one = store.add({ kind: "fact", content: "one", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  const two = store.add({ kind: "fact", content: "two", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  const v = fp8(victim!.identity); const m = fp8(attacker!.identity);
  const ops = [
    { type: "FactSuperseded", old: { device: v, id: one.id }, by: { device: v, id: two.id }, at: "2024-01-02T00:00:00.000Z" },
    { type: "FactSuperseded", old: { device: v, id: two.id }, by: { device: v, id: one.id }, at: "2024-01-02T00:00:00.000Z" },
  ];
  await hub.put(m, 1, Buffer.from(JSON.stringify(sealRecord({ device: m, seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops, events: [] }, secret, attacker!.identity.privateKey))));
  const first = await sync(victim!);
  const cycles = cycleKinds(first.problems);
  assert.equal(cycles.length, 1);
  assert.match(cycles[0]!.detail, /"one".*"two"|"two".*"one"/);
  assert.match(cycles[0]!.detail, /opengate fact correct/);
  assert.deepEqual(store.current(), []);
  const receipts = () => victim!.ledger.scanAll().filter((e) => e.eventType === "SyncFactCycle").length;
  assert.equal(receipts(), 1);
  assert.equal(cycleKinds((await sync(victim!)).problems).length, 0);
  assert.equal(receipts(), 1);
  const status = await syncStatus({ home: victim!.home, ledger: victim!.ledger, hubs: [hub] });
  assert.equal(status.cycles.length, 1);
  assert.match(status.cycles[0]!, /"one"/);
  assert.match(status.cycles[0]!, /"two"/);
});

test("two honest devices superseding in opposite directions converge and both report the cycle (review 2, finding 5)", async (t) => {
  const { devices: [a, b], sync } = world(t, "opposite", ["dev-a", "dev-b"]);
  const evidence = a!.ledger.append({ agent: "x", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } });
  const storeA = new MemoryStore(a!.ledger);
  storeA.add({ kind: "fact", content: "alpha", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  storeA.add({ kind: "fact", content: "beta", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  await sync(a!);
  await sync(b!);
  const storeB = new MemoryStore(b!.ledger);
  const byContent = (s: MemoryStore, c: string) => s.all().find((f) => f.content === c)!.id;
  const who = { agent: "operator", sessionId: "s1", cwd: "/known/scope" };
  assert.deepEqual(supersedeFact(a!.ledger, storeA, byContent(storeA, "alpha"), byContent(storeA, "beta"), who), { ok: true });
  assert.deepEqual(supersedeFact(b!.ledger, storeB, byContent(storeB, "beta"), byContent(storeB, "alpha"), who), { ok: true });
  const reports = [
    ...cycleKinds((await sync(a!)).problems), ...cycleKinds((await sync(b!)).problems),
    ...cycleKinds((await sync(a!)).problems), ...cycleKinds((await sync(b!)).problems),
  ];
  assert.equal(reports.length, 2);
  const shape = (s: MemoryStore) => s.all().map((f) => `${f.content}>${s.get(f.supersededBy ?? -1)?.content ?? "-"}`).sort();
  assert.deepEqual(shape(storeA), shape(storeB));
  assert.deepEqual(storeA.current(), []);
  assert.equal(storeA.cycles().length, 1);
  assert.equal(storeB.cycles().length, 1);
});

test("a second syncNow while the lock is held returns busy and writes nothing (30.09 review 3, hub 5)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-lock-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "lock-a", hub);
  t.after(() => a.ledger.close());
  const before = a.ledger.database.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };
  mkdirSync(join(a.home, "sync"), { recursive: true });
  writeFileSync(join(a.home, "sync", "lock"), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  const result = await syncNow({ home: a.home, ledger: a.ledger, keys: keys(randomBytes(32)), hubs: [hub] });
  assert.deepEqual(result.problems.map((p) => p.kind), ["busy"]);
  assert.equal((a.ledger.database.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, before.n);
  assert.ok(readFileSync(join(a.home, "sync", "lock"), "utf8").includes(String(process.pid)), "the holder's lock is left alone");
});

test("a stale lock is taken over with a receipt and released afterwards (hub 5)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-stale-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "stale-a", hub);
  t.after(() => a.ledger.close());
  mkdirSync(join(a.home, "sync"), { recursive: true });
  writeFileSync(join(a.home, "sync", "lock"), JSON.stringify({ pid: process.pid, startedAt: Date.now() - 11 * 60_000 }));
  const result = await syncNow({ home: a.home, ledger: a.ledger, keys: keys(randomBytes(32)), hubs: [hub] });
  assert.ok(!result.problems.some((p) => p.kind === "busy"));
  assert.ok(a.ledger.database.prepare("SELECT 1 FROM events WHERE event_type = 'SyncLockTakenOver'").get());
  assert.equal(existsSync(join(a.home, "sync", "lock")), false);
});

test("a symlinked record never leaks target bytes into problems or the receipt (hub 3)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-leak-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "leak-a", hub);
  t.after(() => a.ledger.close());
  writeFileSync(join(root, "secret.txt"), "SECRETTOKEN");
  mkdirSync(join(root, "hub", "deadbeef"), { recursive: true });
  symlinkSync(join(root, "secret.txt"), join(root, "hub", "deadbeef", "1.ogr"));
  const result = await syncNow({ home: a.home, ledger: a.ledger, keys: keys(randomBytes(32)), hubs: [hub] });
  assert.ok(!JSON.stringify(result).includes("SECRETTOKE"));
  const receipts = a.ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'SyncRan'").all() as Array<{ payload: string }>;
  assert.ok(receipts.every((r) => !r.payload.includes("SECRETTOKE")));
});

// --- 30.09 review 3, hubs 1-2: a hub that loses part of a device's own log ---------

async function threeRecords(a: { home: string; ledger: Ledger }, sync: (d: { home: string; ledger: Ledger }, hubs?: SyncHub[]) => Promise<unknown>, hubs: SyncHub[]): Promise<void> {
  for (const text of ["one", "two", "three"]) { note(a as never, text); await sync(a, hubs); }
}

test("a hub that rolled back the owner's newest records is reported and refilled from the archive (30.09 review 3, hub 1)", async (t) => {
  const { hub, devices: [a, b], sync } = world(t, "rollback", ["dev-a", "dev-b"]);
  const me = fp8(a!.identity);
  await threeRecords(a!, sync, [hub]);
  assert.deepEqual((await hub.heads())[me], 3);
  rmSync(join(hub.root, me, "2.ogr"));
  rmSync(join(hub.root, me, "3.ogr"));
  const result = await sync(a!);
  const withheld = result.problems.filter((p) => p.kind === "withheld" && p.device === me);
  assert.equal(withheld.length, 1);
  assert.match(withheld[0]!.detail, /2, 3.*restored 2, 3/);
  assert.deepEqual(await hub.list(me), [1, 2, 3]);
  const peer = await sync(b!);
  assert.deepEqual(peer.problems, []);
  assert.deepEqual(notes(b!), ["one", "three", "two"]);
});

test("a hole below a hub's head is repaired from the archive (30.09 review 3, hub 2)", async (t) => {
  const { root, hub, devices: [a, b], sync } = world(t, "hole", ["dev-a", "dev-b"]);
  const other = new FolderHub(join(root, "other"));
  const me = fp8(a!.identity);
  await threeRecords(a!, sync, [hub, other]);
  rmSync(join(hub.root, me, "2.ogr"));
  assert.equal((await hub.heads())[me], 3);
  const result = await sync(a!, [hub, other]);
  assert.equal(result.problems.filter((p) => p.kind === "withheld" && p.hub === hub.address).length, 1);
  assert.equal(result.problems.some((p) => p.hub === other.address), false);
  assert.deepEqual(await hub.list(me), [1, 2, 3]);
  const peer = await sync(b!, [hub]);
  assert.deepEqual(peer.problems, []);
  assert.deepEqual(notes(b!), ["one", "three", "two"]);
});

test("an archive file holding other bytes is never overwritten (30.09 review 3, hub 1)", async (t) => {
  const { hub, devices: [a], sync } = world(t, "archive", ["dev-a"]);
  const me = fp8(a!.identity);
  note(a!, "one");
  await sync(a!);
  const slot = join(a!.home, "sync", "sent", me, "1.ogr");
  const original = readFileSync(slot);
  // A second delivery of the same slot with other bytes: move a different file in.
  const { archiveSent } = await import("./sync-state.ts");
  const other = join(a!.home, "other.ogr");
  writeFileSync(other, "different");
  assert.equal(archiveSent(a!.home, me, 1, other), "conflict");
  assert.equal(readFileSync(slot).equals(original), true);
  assert.equal(readFileSync(slot).equals(readFileSync(join(hub.root, me, "1.ogr"))), true);
});

test("a hub that accepts puts but keeps nothing gets one receipt per seq and a problem each run (30.09 review 3, hub 3)", async (t) => {
  const { root, hub, devices: [a], sync } = world(t, "swallow", ["dev-a"]);
  const sink = new FolderHub(join(root, "sink"));
  const me = fp8(a!.identity);
  const swallowing: SyncHub = { ...readOnly(sink), put: async () => undefined };
  await threeRecords(a!, sync, [hub]);
  const receipts = () => (a!.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'SyncRecordMirrored'").get() as { n: number }).n;
  const counts: number[] = [];
  let last: SyncProblem[] = [];
  for (let run = 0; run < 3; run++) { last = (await sync(a!, [hub, swallowing])).problems; counts.push(receipts()); }
  assert.deepEqual(counts, [3, 3, 3]);
  const p = last.find((x) => x.kind === "withheld" && x.hub === swallowing.address && x.device === me);
  assert.match(p?.detail ?? "", /accepts records but does not keep them/);
});

test("pull refuses an oversized record with the fixed text (30.09 review 3, hub 6)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-big-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const a = device(root, "big-a", hub);
  const b = device(root, "big-b", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  trust([a, b]);
  const fp = a.identity.fingerprint.replaceAll(":", "").slice(0, 8);
  const huge = Buffer.alloc(MAX_BLOB_BYTES + 1, 0x20);
  const serving: SyncHub = { ...readOnly(hub), heads: async () => ({ [fp]: 1 }), list: async () => [1], get: async () => [{ seq: 1, blob: huge }] };
  const result = await syncNow({ home: b.home, ledger: b.ledger, hubs: [serving], keys: keys(randomBytes(32)) });
  const p = result.problems.find((x) => x.kind === "invalid" && x.seq === 1);
  assert.ok(p);
  assert.equal(p.detail, "record is too large");
});

test("an oversized first brain is split into bounded records and a fresh device applies every entity (29.10)", async (t) => {
  const { hub, devices: [a, b], secret } = world(t, "brain-split", ["dev-a", "dev-b"]);
  const taskStore = new TaskStore(a!.ledger);
  for (let i = 0; i < 8; i++) {
    const content = `fact-${i}-${"f".repeat(420)}`;
    const evidence = a!.ledger.append({ agent: "x", sessionId: "split", eventType: "PostToolUse", payload: { content } });
    new MemoryStore(a!.ledger).add({ kind: "fact", content, scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
    note(a!, `note-${i}-${"n".repeat(240)}`);
    const task = taskStore.add({ content: `task-${i}-${"t".repeat(240)}`, sessionId: "split" });
    if (i % 2 === 0) taskStore.close(task.id, `2099-10-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`);
  }
  const facts = new MemoryStore(a!.ledger);
  assert.deepEqual(supersedeFact(a!.ledger, facts, facts.all()[0]!.id, facts.all()[1]!.id, { agent: "operator", sessionId: "split", cwd: "/known" }), { ok: true });
  const limit = 3_000;
  const pushed = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret), brain: { maxBytes: limit } });
  assert.deepEqual(pushed.problems, []);
  const mine = fp8(a!.identity);
  const records = (await hub.get(mine, 0)).map((item) => ({ ...item, layer: (JSON.parse(item.blob.toString("utf8")) as { layer: string }).layer }));
  const brain = records.filter((item) => item.layer === "brain");
  assert.ok(brain.length > 1);
  assert.ok(brain.every((item) => item.blob.length <= limit));

  const pulled = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: keys(secret), brain: { maxBytes: limit } });
  assert.deepEqual(pulled.problems, []);
  const factShape = (ledger: Ledger) => { const store = new MemoryStore(ledger); return store.all().map((x) => `${x.content}>${store.get(x.supersededBy ?? -1)?.content ?? "-"}`).sort(); };
  assert.deepEqual(factShape(b!.ledger), factShape(a!.ledger));
  assert.deepEqual(notes(b!), notes(a!));
  assert.deepEqual(new TaskStore(b!.ledger).all().map((x) => `${x.content}|${x.closedAt}`).sort(), new TaskStore(a!.ledger).all().map((x) => `${x.content}|${x.closedAt}`).sort());
});

test("a crash after one brain batch resumes at the next sequence without reuse (29.10)", async (t) => {
  const { hub, devices: [a], secret } = world(t, "brain-crash", ["dev-a"]);
  for (let i = 0; i < 12; i++) note(a!, `batch-${i}-${"x".repeat(420)}`);
  const limit = 2_000;
  let crashedAt = 0;
  await assert.rejects(syncNow({
    home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret), brain: {
      maxBytes: limit,
      afterSealed: (seq) => { crashedAt = seq; throw new Error("simulated crash between brain records"); },
    },
  }), /simulated crash/);
  assert.ok(crashedAt > 0);
  const queued = readFileSync(join(a!.home, "sync", "queue", fp8(a!.identity), `${crashedAt}.ogr`));
  const committed = JSON.parse(readFileSync(statePath(a!.home), "utf8")) as { ownSeq: number };
  assert.equal(committed.ownSeq, crashedAt);

  const resumed = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret), brain: { maxBytes: limit } });
  assert.deepEqual(resumed.problems, []);
  const seqs = await hub.list(fp8(a!.identity));
  const final = JSON.parse(readFileSync(statePath(a!.home), "utf8")) as { ownSeq: number };
  assert.deepEqual(seqs, Array.from({ length: final.ownSeq }, (_, i) => i + 1));
  assert.equal((await hub.get(fp8(a!.identity), crashedAt - 1))[0]!.blob.equals(queued), true);
  assert.ok(final.ownSeq > crashedAt);
});

test("one oversized brain op is reported and left unpublished without blocking smaller ops (29.10)", async (t) => {
  const { hub, devices: [a, b], secret } = world(t, "brain-one-big", ["dev-a", "dev-b"]);
  note(a!, `too-big-${"z".repeat(4_000)}`);
  note(a!, "small-note");
  const limit = 1_500;
  const first = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: keys(secret), brain: { maxBytes: limit } });
  assert.match(first.problems.find((p) => p.kind === "invalid")?.detail ?? "", /left unpublished/);
  await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: keys(secret), brain: { maxBytes: limit } });
  assert.deepEqual(notes(b!), ["small-note"]);
  const state = JSON.parse(readFileSync(statePath(a!.home), "utf8")) as { brain: { published: { notes: number[] } } };
  assert.equal(state.brain.published.notes.length, 1);
});
