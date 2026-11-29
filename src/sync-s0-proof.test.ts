import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { supersedeFact } from "./fact-ops.ts";
import { GoalStore } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { syncNow, type SyncProblem } from "./sync-engine.ts";
import { FolderHub, type HubRecord, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { sealRecord } from "./sync-record.ts";
import { readSyncState, writeSyncSettings } from "./sync-state.ts";
import { TaskStore } from "./tasks.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keyStore = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "proof" });

class NoisyHub implements SyncHub {
  readonly address: string;
  private turn = 0;
  private readonly inner: FolderHub;
  // Node's type stripping has no parameter properties; assign by hand.
  constructor(inner: FolderHub) { this.inner = inner; this.address = inner.address; }
  put(device: string, seq: number, blob: Buffer): Promise<void> { return this.inner.put(device, seq, blob); }
  heads(): Promise<Record<string, number>> { return this.inner.heads(); }
  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    const records = await this.inner.get(device, afterSeq);
    const duplicated = records.flatMap((record) => [record, { seq: record.seq, blob: Buffer.from(record.blob) }]);
    this.turn++;
    return duplicated.sort((a, b) => ((a.seq * 17 + this.turn * 13) % 23) - ((b.seq * 17 + this.turn * 13) % 23));
  }
  pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> { return this.inner.pairPut(token, name, blob); }
  pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> { return this.inner.pairGet(token, name); }
}

type Device = { name: string; home: string; ledger: Ledger; identity: Identity; source: number };

function makeDevice(root: string, name: string, hub: SyncHub): Device {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  const source = ledger.append({ agent: "proof", sessionId: `${name}-work`, eventType: "PostToolUse", cwd: `/scope/${name}`, payload: { proof: true } }).id;
  return { name, home, ledger, identity, source };
}

function trustAll(devices: Device[]): void {
  for (const device of devices) for (const peer of devices) if (device !== peer) {
    addMember(device.ledger, { name: peer.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  }
}

function normalized(device: Device): unknown {
  const memories = new MemoryStore(device.ledger).all();
  const factById = new Map(memories.map((fact) => [fact.id, fact.content]));
  const goals = new GoalStore(device.ledger).all();
  const goalById = new Map(goals.map((goal) => [goal.id, goal.content]));
  return {
    facts: memories.map((fact) => [fact.content, fact.supersededBy === null ? null : factById.get(fact.supersededBy)]).sort(),
    notes: new NoteStore(device.ledger).all(1_000_000).map((note) => [note.kind, note.content]).sort(),
    tasks: new TaskStore(device.ledger).all(1_000_000).map((task) => [task.content, task.closedAt !== null, task.goalId === null ? null : goalById.get(task.goalId)]).sort(),
    goals: goals.map((goal) => [goal.content, goal.closedAt !== null]).sort(),
  };
}

test("S0 proof: 200 random brain ops converge across three homes with shuffled duplicate delivery", async (t) => {
  const started = performance.now();
  const root = mkdtempSync(join(tmpdir(), "og-sync-property-"));
  t.after(() => rmTree(root));
  const folder = new FolderHub(join(root, "hub"));
  const hub = new NoisyHub(folder);
  const devices = [makeDevice(root, "alpha", hub), makeDevice(root, "bravo", hub), makeDevice(root, "charlie", hub)];
  t.after(() => devices.forEach((device) => device.ledger.close()));
  trustAll(devices);
  const key = Buffer.alloc(32, 19);
  const problems: SyncProblem[] = [];
  const sync = async (device: Device): Promise<void> => {
    const result = await syncNow({ home: device.home, ledger: device.ledger, hubs: [hub], keys: keyStore(key) });
    problems.push(...result.problems.map((problem) => ({ ...problem, detail: `${device.name}: ${problem.detail}` })));
  };
  let seed = 0x5eed1234;
  const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T>(items: T[]): T | undefined => items.length ? items[Math.floor(random() * items.length)] : undefined;
  // Ops act on whatever the device holds, wherever it was born: a device closes,
  // supersedes and cites entities that arrived from its peers (29.09 review, finding 3).
  const foreign = { closes: 0, supersedes: 0, citations: 0, tasksUnderForeignGoals: 0 };
  const imported = (device: Device, kind: "facts" | "tasks" | "goals", id: number): boolean =>
    Object.values(readSyncState(device.home).brain.refs[kind]).includes(id);

  for (let i = 0; i < 200; i++) {
    const device = devices[Math.floor(random() * devices.length)]!;
    const choice = Math.floor(random() * 7);
    const memories = new MemoryStore(device.ledger);
    const openTasks = new TaskStore(device.ledger).all(1_000_000).filter((task) => task.closedAt === null);
    const openGoals = new GoalStore(device.ledger).all().filter((goal) => goal.closedAt === null);
    if (choice === 0) {
      const peerEvents = (device.ledger.database.prepare("SELECT id FROM events WHERE source_uuid LIKE 'sync:event:%'").all() as Array<{ id: number }>).map((row) => row.id);
      const cite = random() < 0.5 ? pick(peerEvents) : undefined;
      if (cite !== undefined) foreign.citations++;
      memories.add({ kind: "fact", content: `fact-${device.name}-${i}`, scope: `/scope/${device.name}`, confidence: 1, sourceEventIds: [cite ?? device.source] });
    } else if (choice === 1) {
      new NoteStore(device.ledger).add({ kind: i % 2 ? "decision" : "idea", content: `note-${device.name}-${i}`, sessionId: `${device.name}-work` });
    } else if (choice === 2) {
      new GoalStore(device.ledger).add({ content: `goal-${device.name}-${i}`, scope: `/scope/${device.name}`, sessionId: `${device.name}-work` });
    } else if (choice === 3) {
      const goal = pick(openGoals);
      if (goal && imported(device, "goals", goal.id)) foreign.tasksUnderForeignGoals++;
      new TaskStore(device.ledger).add({ content: `task-${device.name}-${i}`, scope: `/scope/${device.name}`, sessionId: `${device.name}-work`, goalId: goal?.id ?? null });
    } else if (choice === 4 && memories.current().length >= 2) {
      const current = memories.current();
      const old = pick(current)!;
      const by = pick(current.filter((fact) => fact.id !== old.id))!;
      if (imported(device, "facts", old.id)) foreign.supersedes++;
      assert.deepEqual(supersedeFact(device.ledger, memories, old.id, by.id, { agent: "operator", sessionId: `${device.name}-work`, cwd: `/scope/${device.name}` }), { ok: true });
    } else if (choice === 5 && openTasks.length) {
      const task = pick(openTasks)!;
      if (imported(device, "tasks", task.id)) foreign.closes++;
      new TaskStore(device.ledger).close(task.id);
    } else if (choice === 6 && openGoals.length) {
      const goal = pick(openGoals)!;
      if (imported(device, "goals", goal.id)) foreign.closes++;
      new GoalStore(device.ledger).close(goal.id, `${device.name}-work`);
    } else {
      new NoteStore(device.ledger).add({ kind: "idea", content: `fallback-${device.name}-${i}`, sessionId: `${device.name}-work` });
    }
    if ((i + 1) % 5 === 0) await sync(device);
  }
  // Quiescence takes two rounds: the first pushes every device's tail, the
  // second lets the devices that pulled early see the tails pushed after them.
  for (let round = 0; round < 2; round++) for (const device of devices) await sync(device);
  assert.deepEqual(problems, []);
  assert.ok(foreign.closes > 0 && foreign.supersedes > 0 && foreign.citations > 0 && foreign.tasksUnderForeignGoals > 0, JSON.stringify(foreign));
  const states = devices.map(normalized);
  assert.deepEqual(states[1], states[0]);
  assert.deepEqual(states[2], states[0]);
  const records = Object.values(await folder.heads()).reduce((sum, value) => sum + value, 0);
  const applied = devices.map((device) => Object.values(readSyncState(device.home).applied).reduce((sum, head) => sum + head.seq, 0));
  t.diagnostic(JSON.stringify({ generatedOps: 200, devices: 3, records, duplicateDeliveriesPerFetch: 2, appliedRemoteRecords: applied, foreign, elapsedMs: Math.round(performance.now() - started) }));
});

test("S0 proof: hub contains zero of 20 known plaintexts, paths, and scopes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-zk-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const devices = [makeDevice(root, "zero-a", hub), makeDevice(root, "zero-b", hub), makeDevice(root, "zero-c", hub)];
  t.after(() => devices.forEach((device) => device.ledger.close()));
  trustAll(devices);
  const key = Buffer.alloc(32, 23);
  const needles = Array.from({ length: 20 }, (_, i) => `plaintext-${i}-scope-/private/path-${i}`);
  for (const [i, content] of needles.entries()) new MemoryStore(devices[0]!.ledger).add({ kind: "fact", content, scope: `/private/path-${i}`, confidence: 1, sourceEventIds: [devices[0]!.source] });
  await syncNow({ home: devices[0]!.home, ledger: devices[0]!.ledger, hubs: [hub], keys: keyStore(key) });
  await syncNow({ home: devices[1]!.home, ledger: devices[1]!.ledger, hubs: [hub], keys: keyStore(key) });
  await syncNow({ home: devices[2]!.home, ledger: devices[2]!.ledger, hubs: [hub], keys: keyStore(key) });
  const blobs = readdirSync(join(root, "hub"), { recursive: true }).filter((path) => String(path).endsWith(".ogr"))
    .map((path) => readFileSync(join(root, "hub", String(path)), "utf8")).join("\n");
  const hits = needles.filter((needle) => blobs.includes(needle)).length;
  const pathHits = needles.filter((_needle, i) => blobs.includes(`/private/path-${i}`)).length;
  assert.equal(hits + pathHits, 0);
  t.diagnostic(JSON.stringify({ knownStrings: 20, factHits: hits, pathOrScopeHits: pathHits }));
});

test("S0 proof: forged, wrong-epoch, replayed, rolled-back and withheld records are refused and counted", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-refuse-"));
  t.after(() => rmTree(root));
  const key = Buffer.alloc(32, 29);
  const counts = { forged: 0, unresolved: 0, replay: 0, withheld: 0 } as Record<string, number>;
  let leaked = 0; // facts in B that no genuine, accepted record carried
  const opened: Ledger[] = [];
  t.after(() => opened.forEach((ledger) => ledger.close()));

  // Each case gets a fresh hub and a fresh reader B; A writes genuine records,
  // then the test plays the untrusted hub and edits A's files in place.
  const scene = async (name: string, records: number) => {
    const hubDir = join(root, name, "hub");
    const hub = new FolderHub(hubDir);
    const a = makeDevice(join(root, name), "writer", hub);
    const b = makeDevice(join(root, name), "reader", hub);
    opened.push(a.ledger, b.ledger);
    trustAll([a, b]);
    for (let i = 1; i <= records; i++) {
      new MemoryStore(a.ledger).add({ kind: "fact", content: `${name}-fact-${i}`, scope: "/scope/writer", confidence: 1, sourceEventIds: [a.source] });
      await syncNow({ home: a.home, ledger: a.ledger, hubs: [hub], keys: keyStore(key) });
    }
    const fp = a.identity.fingerprint.replaceAll(":", "").slice(0, 8);
    const slot = (seq: number) => join(hubDir, fp, `${seq}.ogr`);
    const pull = async () => {
      const result = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keyStore(key) });
      for (const problem of result.problems) counts[problem.kind] = (counts[problem.kind] ?? 0) + 1;
      return { result, facts: new MemoryStore(b.ledger).current().map((fact) => fact.content).sort() };
    };
    const expect = (facts: string[], genuine: string[]) => {
      leaked += facts.filter((fact) => !genuine.includes(fact)).length;
      assert.deepEqual(facts, genuine);
    };
    return { a, slot, pull, expect };
  };

  // Tampered in transit: one ciphertext character flipped in record 1.
  {
    const { slot, pull, expect } = await scene("forged", 1);
    const record = JSON.parse(readFileSync(slot(1), "utf8"));
    record.ciphertext = (record.ciphertext[0] === "A" ? "B" : "A") + record.ciphertext.slice(1);
    writeFileSync(slot(1), JSON.stringify(record));
    const { result, facts } = await pull();
    assert.deepEqual(result.problems.map((p) => [p.kind, p.seq]), [["forged", 1]]);
    expect(facts, []);
  }
  // A writer on another key epoch (after a rotation this reader missed). Since S2 the epoch
  // in sync.json no longer picks the key, so the writer's genuine record is re-sealed at epoch 2
  // under a key the reader never received: it waits as `unresolved` (the key may still arrive
  // by a share) and applies nothing. `wrong-epoch` is now a keys record outside epoch 1.
  {
    const { a, slot, pull, expect } = await scene("epoch", 1);
    const fp = a.identity.fingerprint.replaceAll(":", "").slice(0, 8);
    const resealed = sealRecord({ device: fp, seq: 1, prev: null, epoch: 2, layer: "brain" }, { ops: [], events: [] }, randomBytes(32), a.identity.privateKey);
    writeFileSync(slot(1), JSON.stringify(resealed));
    const { result, facts } = await pull();
    assert.deepEqual(result.problems.map((p) => [p.kind, p.seq]), [["unresolved", 1]]);
    expect(facts, []);
  }
  // Replay: after B applied 1 and 2, the hub serves record 1 again as seq 3.
  {
    const { slot, pull, expect } = await scene("replay", 2);
    assert.deepEqual((await pull()).facts, ["replay-fact-1", "replay-fact-2"]);
    copyFileSync(slot(1), slot(3));
    const { result, facts } = await pull();
    assert.deepEqual(result.problems.map((p) => [p.kind, p.seq]), [["replay", 3]]);
    expect(facts, ["replay-fact-1", "replay-fact-2"]);
  }
  // Rollback: after B applied 1..3, the hub drops 2 and 3 (head goes back to 1).
  {
    const { slot, pull, expect } = await scene("rollback", 3);
    assert.equal((await pull()).facts.length, 3);
    unlinkSync(slot(3));
    unlinkSync(slot(2));
    const { result, facts } = await pull();
    assert.deepEqual(result.problems.map((p) => p.kind), ["replay"]);
    expect(facts, ["rollback-fact-1", "rollback-fact-2", "rollback-fact-3"]);
  }
  // Withheld: the hub keeps 1 and 3 but not 2; B applies 1 and stops.
  {
    const { slot, pull, expect } = await scene("withheld", 3);
    unlinkSync(slot(2));
    const { result, facts } = await pull();
    assert.deepEqual(result.problems.map((p) => [p.kind, p.seq]), [["withheld", 2]]);
    expect(facts, ["withheld-fact-1"]);
  }
  t.diagnostic(JSON.stringify({ refused: counts, factsFromRefusedRecords: leaked }));
});

test("S0 proof: a hub that is down queues the push, the next sync delivers it; a killed put leaves nothing a reader counts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-down-"));
  t.after(() => rmTree(root));
  const hubDir = join(root, "hub");
  const hub = new FolderHub(hubDir);
  const down: SyncHub = {
    address: hub.address,
    put: () => Promise.reject(new Error("connect ECONNREFUSED")),
    heads: () => Promise.reject(new Error("connect ECONNREFUSED")),
    get: () => Promise.reject(new Error("connect ECONNREFUSED")),
    list: () => Promise.reject(new Error("connect ECONNREFUSED")),
    pairPut: () => Promise.reject(new Error("connect ECONNREFUSED")),
    pairGet: () => Promise.reject(new Error("connect ECONNREFUSED")),
  };
  const a = makeDevice(root, "laptop", hub);
  const b = makeDevice(root, "desktop", hub);
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  trustAll([a, b]);
  const key = Buffer.alloc(32, 31);
  new MemoryStore(a.ledger).add({ kind: "fact", content: "written while the hub was down", scope: "/scope/laptop", confidence: 1, sourceEventIds: [a.source] });

  const offline = await syncNow({ home: a.home, ledger: a.ledger, hubs: [down], keys: keyStore(key) });
  assert.equal(offline.pushed, 0);
  assert.equal(offline.queued, 1);
  assert.ok(offline.problems.every((p) => p.kind === "unreachable"));
  const online = await syncNow({ home: a.home, ledger: a.ledger, hubs: [hub], keys: keyStore(key) });
  assert.equal(online.pushed, 1);
  assert.equal(online.queued, 0);

  // A put killed between writing its temp file and the link leaves the temp.
  const fp = a.identity.fingerprint.replaceAll(":", "").slice(0, 8);
  writeFileSync(join(hubDir, fp, "2.ogr.tmp-4242-killed"), "{\"v\":1,\"dev");
  const headsAfterKill = await hub.heads();
  assert.deepEqual(headsAfterKill, { [fp]: 1 });
  const pulled = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hub], keys: keyStore(key) });
  assert.deepEqual(pulled.problems, []);
  assert.deepEqual(new MemoryStore(b.ledger).current().map((fact) => fact.content), ["written while the hub was down"]);
  t.diagnostic(JSON.stringify({ queuedWhileDown: offline.queued, deliveredOnRetry: online.pushed, headWithTempFile: headsAfterKill[fp], readerProblems: pulled.problems.length }));
});
