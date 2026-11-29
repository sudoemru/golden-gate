// S2 acceptance (plan 2026-09-27 §1 story 4, §11 "a removed device reads 0 new records"):
// device removal, key rotation and key delivery across several homes and one folder hub.
import assert from "node:assert/strict";
import { createPublicKey, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { syncNow, type SyncResult } from "./sync-engine.ts";
import { FolderHub, type HubRecord, type SyncHub } from "./sync-hub.ts";
import { deviceX25519, keyCheck, rotatedKeyId, wrapSyncKey, type SyncKeyStore } from "./sync-keys.ts";
import { beginPair, completePair, joinPair } from "./sync-pair.ts";
import { membersOf, membershipView } from "./sync-members.ts";
import { RecordRefused, openRecord, recordHash, sealRecord, type SyncRecord } from "./sync-record.ts";
import { readSyncState, writeSyncSettings } from "./sync-state.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

type MemoryKeys = SyncKeyStore & { stored: Map<string, Buffer> };
function memoryKeys(base: Buffer): MemoryKeys {
  const stored = new Map<string, Buffer>();
  return { stored, get: () => base, set: () => undefined, description: "test memory", getKey: (id) => stored.get(id), setKey: (id, value) => { stored.set(id, Buffer.from(value)); } };
}

type Dev = { name: string; home: string; ledger: Ledger; identity: Identity; keys: MemoryKeys; fp: string; source: number };

/** `x25519: false` plays a device paired under S0 as its inviter: it never made an X25519 key, so it announces nothing until membership matters. */
function makeDevice(root: string, name: string, hub: SyncHub, base: Buffer, opts: { x25519?: boolean } = {}): Dev {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  if (opts.x25519 !== false) deviceX25519(home, ledger);
  const source = ledger.append({ agent: "test", sessionId: `${name}-work`, eventType: "PostToolUse", cwd: `/scope/${name}`, payload: { ok: true } }).id;
  return { name, home, ledger, identity, keys: memoryKeys(base), fp: identity.fingerprint.replaceAll(":", "").slice(0, 8), source };
}

function trust(devices: Dev[]): void {
  for (const target of devices) for (const peer of devices) {
    if (target !== peer) addMember(target.ledger, { name: peer.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  }
}

function world(t: test.TestContext, prefix: string, names: string[], opts: Record<string, { x25519?: boolean }> = {}) {
  const root = mkdtempSync(join(tmpdir(), `og-sync-s2-${prefix}-`));
  t.after(() => rmTree(root));
  const hubDir = join(root, "hub");
  const hub = new FolderHub(hubDir);
  const base = randomBytes(32);
  const devices = names.map((name) => makeDevice(root, name, hub, base, opts[name]));
  t.after(() => devices.forEach((d) => d.ledger.close()));
  trust(devices);
  const sync = (d: Dev, extra: { remove?: string[]; hubs?: SyncHub[] } = {}): Promise<SyncResult> => syncNow({ home: d.home, ledger: d.ledger, hubs: extra.hubs ?? [hub], keys: d.keys, remove: extra.remove });
  const rounds = async (n: number, who: Dev[] = devices): Promise<void> => { for (let i = 0; i < n; i++) for (const d of who) await sync(d); };
  return { root, hubDir, hub, base, devices, sync, rounds };
}

const fact = (d: Dev, content: string): void => { new MemoryStore(d.ledger).add({ kind: "fact", content, scope: `/scope/${d.name}`, confidence: 1, sourceEventIds: [d.source] }); };
const facts = (d: Dev): string[] => new MemoryStore(d.ledger).current().map((f) => f.content).sort();
const view = (d: Dev) => membershipView(membersOf(readSyncState(d.home)));

function hubFiles(hubDir: string): Map<string, SyncRecord> {
  const out = new Map<string, SyncRecord>();
  for (const device of readdirSync(hubDir)) {
    if (!/^[a-f0-9]{8}$/.test(device)) continue;
    for (const file of readdirSync(join(hubDir, device))) if (file.endsWith(".ogr")) out.set(`${device}/${file}`, JSON.parse(readFileSync(join(hubDir, device, file), "utf8")) as SyncRecord);
  }
  return out;
}

/** The thief: a copy of a removed device's disk, bypassing the client to push one more record with its old key. */
async function thiefPush(hub: FolderHub, hubDir: string, thief: Dev, base: Buffer, content: string): Promise<number> {
  const head = (await hub.heads())[thief.fp] ?? 0;
  const prev = head ? recordHash(JSON.parse(readFileSync(join(hubDir, thief.fp, `${head}.ogr`), "utf8")) as SyncRecord) : null;
  const ts = "2026-10-03T10:00:00.000Z";
  const body = {
    events: [{ ref: { device: thief.fp, id: 900_000 }, ts, agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: null, cwd: null }],
    ops: [{ type: "FactAdded", ref: { device: thief.fp, id: 900_001 }, kind: "fact", content, scope: "/stolen", confidence: 1, citations: [{ device: thief.fp, id: 900_000 }], createdAt: ts }],
  };
  await hub.put(thief.fp, head + 1, Buffer.from(JSON.stringify(sealRecord({ device: thief.fp, seq: head + 1, prev, epoch: 1, layer: "brain" }, body, base, thief.identity.privateKey))));
  return head + 1;
}

/** A hub view that hides one device's records after `upTo`: the other side of a race that has not seen them yet. */
function hiding(inner: FolderHub, device: string, upTo: number): SyncHub {
  return {
    address: inner.address,
    put: (d, s, b) => inner.put(d, s, b),
    heads: async () => { const heads = await inner.heads(); if (heads[device] !== undefined) heads[device] = Math.min(heads[device]!, upTo); return heads; },
    get: async (d, after): Promise<HubRecord[]> => (await inner.get(d, after)).filter((r) => d !== device || r.seq <= upTo),
    list: async (d) => (await inner.list(d)).filter((seq) => d !== device || seq <= upTo),
    pairPut: (m, n, b) => inner.pairPut(m, n, b),
    pairGet: (m, n) => inner.pairGet(m, n),
  };
}

test("S2 acceptance: one of three devices removed — the other two keep syncing at epoch 2, the removed one reads 0 new records, its new records are refused", async (t) => {
  const { hubDir, hub, base, devices: [a, b, c], sync, rounds } = world(t, "accept", ["desk-a", "desk-b", "laptop-c"]);
  for (const d of [a!, b!, c!]) fact(d, `before ${d.name}`);
  await rounds(2);
  for (const d of [a!, b!, c!]) assert.deepEqual(facts(d), ["before desk-a", "before desk-b", "before laptop-c"]);

  const before = new Set(hubFiles(hubDir).keys());
  const started = performance.now();
  const removal = await sync(a!, { remove: [c!.identity.fingerprint] });
  const removalMs = performance.now() - started;
  assert.deepEqual(removal.membership?.removed.map((r) => r.name), ["laptop-c"]);
  assert.equal(removal.membership?.rotated?.epoch, 2);
  assert.deepEqual(removal.membership?.rotated?.delivered, ["desk-b"], "desk-b announced its X25519 key earlier, so the new key reached it in the removal itself");
  assert.deepEqual(removal.membership?.rotated?.pending, []);
  const cFp = c!.fp;
  const cutoff = view(a!).revoked.get(cFp)!.cutoff;
  assert.equal(cutoff, readSyncState(a!.home).applied[cFp]!.seq);

  fact(a!, "after: written on desk-a");
  fact(b!, "after: written on desk-b");
  await rounds(2, [a!, b!]);
  for (const d of [a!, b!]) {
    assert.deepEqual(facts(d).filter((f) => f.startsWith("after")), ["after: written on desk-a", "after: written on desk-b"]);
    assert.equal((await sync(d)).membership?.sealing?.epoch, 2);
  }

  // The removed laptop still has the old key, its identity and the hub. Its honest client stops.
  fact(c!, "after: written on the removed laptop");
  const cRun = await sync(c!);
  assert.ok(cRun.problems.some((p) => p.kind === "removed"), JSON.stringify(cRun.problems));
  assert.equal(facts(c!).some((f) => f.startsWith("after: written on desk")), false);
  assert.equal(c!.keys.stored.size, 0, "no epoch key ever reached it");

  // Cryptographically: every content record sealed after the removal, opened with every key it holds.
  const fresh = [...hubFiles(hubDir)].filter(([name, r]) => !before.has(name) && r.layer === "brain" && r.device !== cFp).map(([, r]) => r);
  assert.ok(fresh.length >= 2);
  const keyOf = (fp: string) => createPublicKey({ key: Buffer.from((fp === a!.fp ? a! : b!).identity.publicKey, "base64"), format: "der", type: "spki" });
  let opened = 0;
  for (const record of fresh) {
    assert.equal(record.epoch, 2);
    for (const key of [base, ...c!.keys.stored.values()]) {
      try { openRecord(record, key, keyOf(record.device), { epoch: record.epoch, prev: record.prev, layer: "brain" }); opened++; } catch (err) { assert.ok(err instanceof RecordRefused && err.reason === "key"); }
    }
  }
  assert.equal(opened, 0);

  // A thief bypassing the client: one more record on the laptop's log, sealed with the old key.
  const thiefSeq = await thiefPush(hub, hubDir, c!, base, "planted by the thief");
  assert.ok(thiefSeq > cutoff);
  const aRun = await sync(a!);
  const bRun = await sync(b!);
  for (const [d, run] of [[a!, aRun], [b!, bRun]] as const) {
    assert.equal(facts(d).includes("planted by the thief"), false);
    assert.ok(run.problems.some((p) => p.kind === "revoked" && p.device === cFp && p.seq === cutoff + 1), JSON.stringify(run.problems));
  }
  const keysRecord = [...hubFiles(hubDir)].find(([name, r]) => !before.has(name) && r.layer === "keys" && r.device === a!.fp)!;
  t.diagnostic(JSON.stringify({ removalRunMs: Math.round(removalMs), rotationRecordBytes: statSync(join(hubDir, keysRecord[0])).size, contentRecordsAfterRemoval: fresh.length, openedByRemovedDevice: opened }));
});

test("S2: two devices removing two different devices at once converge on one new key that neither removed device holds", async (t) => {
  const { hub, devices: [a, b, c, d], sync, rounds } = world(t, "two-removals", ["dev-a", "dev-b", "dev-c", "dev-d"]);
  for (const x of [a!, b!, c!, d!]) fact(x, `before ${x.name}`);
  await rounds(2);
  const aHead = (await hub.heads())[a!.fp]!;
  await sync(a!, { remove: [c!.identity.fingerprint] });
  // dev-b has not seen dev-a's removal when it removes dev-d.
  const bRemoval = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hiding(hub, a!.fp, aHead)], keys: b!.keys, remove: [d!.identity.fingerprint] });
  assert.equal(bRemoval.membership?.rotated?.epoch, 2);
  await rounds(3, [a!, b!]);
  for (const x of [a!, b!]) assert.deepEqual([...view(x).revoked.keys()].sort(), [c!.fp, d!.fp].sort());
  const ids = [(await sync(a!)).membership?.sealing, (await sync(b!)).membership?.sealing];
  assert.equal(ids[0]?.epoch, 3, "each epoch-2 key reached the device the other side removed, so a follow-up rotation followed");
  assert.equal(ids[0]?.id, ids[1]?.id, "both sides seal with the same deterministic winner");
  const safe = view(a!).safe[0]!;
  assert.equal([...safe.holders].some((h) => h === c!.fp || h === d!.fp), false);
  fact(a!, "converged: a");
  fact(b!, "converged: b");
  await rounds(2, [a!, b!]);
  for (const x of [a!, b!]) assert.deepEqual(facts(x).filter((f) => f.startsWith("converged")), ["converged: a", "converged: b"]);
  for (const x of [c!, d!]) {
    const run = await sync(x);
    assert.ok(run.problems.some((p) => p.kind === "removed"));
    assert.equal(facts(x).some((f) => f.startsWith("converged")), false, `${x.name} read a record written after its removal`);
  }
});

test("S2: the same device removed on two devices at once — one revocation, no extra rotation, one winner", async (t) => {
  const { hub, devices: [a, b, c], sync, rounds } = world(t, "same-removal", ["dev-a", "dev-b", "dev-c"]);
  fact(c!, "before c");
  await rounds(2);
  const aHead = (await hub.heads())[a!.fp]!;
  await sync(a!, { remove: [c!.identity.fingerprint] });
  await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hiding(hub, a!.fp, aHead)], keys: b!.keys, remove: [c!.identity.fingerprint] });
  await rounds(2, [a!, b!]);
  const [sa, sb] = [(await sync(a!)).membership?.sealing, (await sync(b!)).membership?.sealing];
  assert.equal(sa?.epoch, 2);
  assert.equal(sa?.id, sb?.id);
  assert.equal(view(a!).maxEpoch, 2, "both new keys exclude dev-c: no follow-up needed");
  assert.deepEqual(view(a!).revoked.get(c!.fp)!.by.sort(), [a!.fp, b!.fp].sort());
  assert.deepEqual(facts(a!), facts(b!));
});

test("S2: two devices removing each other at once both leave, and the rest converge without them", async (t) => {
  const { hub, devices: [a, b, c, x], sync, rounds } = world(t, "mutual", ["dev-a", "dev-b", "dev-c", "dev-x"]);
  await rounds(2);
  const aHead = (await hub.heads())[a!.fp]!;
  await sync(a!, { remove: [x!.identity.fingerprint] });
  await syncNow({ home: x!.home, ledger: x!.ledger, hubs: [hiding(hub, a!.fp, aHead)], keys: x!.keys, remove: [a!.identity.fingerprint] });
  // dev-c hears them in the opposite order to dev-b.
  await sync(c!);
  await rounds(3, [b!, c!]);
  for (const y of [b!, c!]) assert.deepEqual([...view(y).revoked.keys()].sort(), [a!.fp, x!.fp].sort());
  fact(b!, "after the split: b");
  fact(c!, "after the split: c");
  await rounds(2, [b!, c!]);
  for (const y of [b!, c!]) assert.deepEqual(facts(y).filter((f) => f.startsWith("after")), ["after the split: b", "after the split: c"]);
  for (const y of [a!, x!]) {
    assert.ok((await sync(y)).problems.some((p) => p.kind === "removed"));
    assert.equal(facts(y).some((f) => f.startsWith("after")), false);
  }
});

test("S2: a device paired under S0 that never announced an X25519 key upgrades and still receives the new key", async (t) => {
  const { devices: [a, b, c, d], sync, rounds } = world(t, "s0-upgrade", ["dev-a", "dev-b", "old-c", "dev-d"], { "old-c": { x25519: false } });
  fact(c!, "before: old-c");
  await sync(c!); // still S0 behaviour: no X25519 key, no membership seen, so no keys record
  await rounds(2, [a!, b!, d!]);
  const removal = await sync(a!, { remove: [d!.identity.fingerprint] });
  assert.deepEqual(removal.membership?.rotated?.delivered, ["dev-b"]);
  assert.deepEqual(removal.membership?.rotated?.pending, ["old-c"]);
  fact(a!, "after: a");
  await sync(a!);

  fact(c!, "after: written on old-c while it waits for the key");
  const upgrade = await sync(c!);
  assert.ok(upgrade.problems.some((p) => p.kind === "unresolved" && /waiting for the epoch 2 key/.test(p.detail)), JSON.stringify(upgrade.problems));
  assert.ok(view(c!).announced.has(c!.fp), "it announced its X25519 key");
  const shared = await sync(a!);
  assert.equal(shared.membership?.shared, 1);
  const received = await sync(c!);
  assert.equal(received.membership?.sealing?.epoch, 2);
  assert.ok(facts(c!).includes("after: a"));
  await rounds(1, [a!, b!]);
  for (const x of [a!, b!]) assert.ok(facts(x).includes("after: written on old-c while it waits for the key"));
  await sync(d!);
  assert.equal(facts(d!).some((f) => f.startsWith("after")), false);
});

test("S2: a device offline during the removal knows it before it walks the removed device's later records, even when that log is walked first", async (t) => {
  const { hubDir, hub, base, devices: [p, q, e], sync, rounds } = world(t, "walk-order", ["dev-p", "dev-q", "dev-e"]);
  // Logs are walked in fingerprint order: make the removed device the one walked first.
  const [removed, remover] = p!.fp < q!.fp ? [p!, q!] : [q!, p!];
  fact(removed, "before the removal");
  await rounds(2);
  await sync(remover, { remove: [removed.identity.fingerprint] });
  await thiefPush(hub, hubDir, removed, base, "planted while dev-e was away");
  const back = await sync(e!);
  assert.ok(facts(e!).includes("before the removal"));
  assert.equal(facts(e!).includes("planted while dev-e was away"), false);
  assert.ok(back.problems.some((x) => x.kind === "revoked" && x.device === removed.fp));
});

test("S2: a device paired after a rotation receives every epoch key and joins at the current epoch; a removed device cannot be paired back", async (t) => {
  const { root, hub, base, devices: [a, b, c], sync, rounds } = world(t, "pair-after", ["dev-a", "dev-b", "dev-c"]);
  fact(a!, "before: a");
  await rounds(2);
  await sync(a!, { remove: [c!.identity.fingerprint] });
  fact(a!, "after: a");
  await sync(a!);
  await sync(b!);

  // A new device pairs with dev-a.
  const jHome = join(root, "dev-j");
  const jLedger = new Ledger(join(jHome, "ledger.db"));
  t.after(() => jLedger.close());
  const jKeys: MemoryKeys = { ...memoryKeys(base), get() { return this.value; }, set(value: Buffer) { this.value = Buffer.from(value); }, value: undefined as Buffer | undefined } as MemoryKeys & { value?: Buffer };
  const offer = await beginPair({ home: a!.home, ledger: a!.ledger, hub, name: "dev-a", keys: a!.keys });
  const completing = completePair(offer, { home: a!.home, ledger: a!.ledger, hub, keys: a!.keys, pollMs: 2, confirm: async () => true });
  await joinPair(offer.code, { home: jHome, ledger: jLedger, name: "dev-j", keys: jKeys, hub, pollMs: 2 });
  await completing;
  assert.deepEqual(jKeys.get(), base);
  const current = view(a!).safe[0]!;
  assert.equal(current.epoch, 2);
  assert.deepEqual(jKeys.stored.get(current.id), a!.keys.stored.get(current.id), "the epoch 2 key came with the pairing");
  writeSyncSettings(jHome, { deviceName: "dev-j", hubs: [hub.address], epoch: 1 }, jLedger);
  const j = { name: "dev-j", home: jHome, ledger: jLedger, keys: jKeys } as unknown as Dev;
  const first = await sync(j);
  assert.equal(first.membership?.sealing?.epoch, 2, JSON.stringify(first.problems));
  await sync(j);
  assert.ok(facts(j).includes("after: a"), "reads what was written after the removal");
  assert.ok(facts(j).includes("before: a"), "and the history before it");
  assert.equal(first.membership?.shared ?? 0, 0);
  new MemoryStore(jLedger).add({ kind: "fact", content: "written on dev-j", scope: "/scope/j", confidence: 1, sourceEventIds: [jLedger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", payload: {} }).id] });
  await sync(j);
  await rounds(2, [a!, b!]);
  assert.ok(facts(b!).includes("written on dev-j"));
  assert.equal(((await sync(a!)).membership?.shared ?? 0), 0, "dev-j announced the keys it holds: nobody shares them again");

  // The removed laptop tries to come back through a pairing code: refused before any key moves.
  const again = await beginPair({ home: a!.home, ledger: a!.ledger, hub, name: "dev-a", keys: a!.keys });
  const refusing = completePair(again, { home: a!.home, ledger: a!.ledger, hub, keys: a!.keys, pollMs: 2, confirm: async () => true });
  const cKeys = memoryKeys(base);
  const joining = joinPair(again.code, { home: c!.home, ledger: c!.ledger, name: "dev-c", keys: cKeys, hub, pollMs: 2, replaceKey: true });
  await assert.rejects(refusing, /removed from the sync group/);
  await assert.rejects(joining, /refused/);
  assert.equal(cKeys.stored.size, 0);
});

test("S2: a removed device that answers by removing its only remover takes it along — until a second device removes it too", async (t) => {
  const { hubDir, hub, base, devices: [a, b, r], sync, rounds } = world(t, "retaliation", ["dev-a", "dev-b", "dev-r"]);
  await rounds(2);
  await sync(a!, { remove: [r!.identity.fingerprint] });
  await sync(b!);
  // The thief, holding r's disk, answers with a removal of dev-a on r's log (past r's cutoff).
  const head = (await hub.heads())[r!.fp]!;
  const prev = recordHash(JSON.parse(readFileSync(join(hubDir, r!.fp, `${head}.ogr`), "utf8")) as SyncRecord);
  const key = randomBytes(32);
  const id = rotatedKeyId(9, r!.fp, head + 1);
  const ownX = deviceX25519(r!.home, r!.ledger);
  const op = { type: "KeyRotated", epoch: 9, check: keyCheck(key, id), removed: [{ fingerprint: a!.identity.fingerprint, name: "dev-a", upTo: 1 }], wraps: [wrapSyncKey(key, id, r!.fp, r!.fp, ownX.publicKey)] };
  await hub.put(r!.fp, head + 1, Buffer.from(JSON.stringify(sealRecord({ device: r!.fp, seq: head + 1, prev, epoch: 1, layer: "keys" }, { ops: [op], events: [] }, base, r!.identity.privateKey))));
  await sync(b!);
  assert.deepEqual([...view(b!).revoked.keys()].sort(), [a!.fp, r!.fp].sort(), "dev-a was dev-r's only remover: indistinguishable from a mutual removal");
  const aRun = await sync(a!);
  const told = aRun.problems.find((p) => p.kind === "removed");
  assert.match(told?.detail ?? "", /dev-r was removed too; remove it from one more device and this device is reinstated/);
  fact(a!, "written on dev-a while it was out");

  // The remedy: dev-b removes dev-r as well. dev-r's answer now falls past a second remover's cutoff.
  await sync(b!, { remove: [r!.identity.fingerprint] });
  assert.deepEqual([...view(b!).revoked.keys()], [r!.fp]);
  await rounds(3, [a!, b!]);
  assert.deepEqual([...view(a!).revoked.keys()], [r!.fp]);
  fact(b!, "written on dev-b after the remedy");
  await rounds(2, [a!, b!]);
  for (const x of [a!, b!]) assert.deepEqual(facts(x).filter((f) => f.startsWith("written")), ["written on dev-a while it was out", "written on dev-b after the remedy"]);
  const [sa, sb] = [(await sync(a!)).membership?.sealing, (await sync(b!)).membership?.sealing];
  assert.equal(sa?.id, sb?.id);
  assert.equal(view(a!).keys.get(sa!.id)!.holders.has(r!.fp), false);
  await sync(r!);
  assert.equal(facts(r!).some((f) => f.startsWith("written")), false);
});

test("S2: a device paired after a rotation counts as holding every key it was sent, even if it never syncs", async (t) => {
  const { root, hub, base, devices: [a, b, c], sync, rounds } = world(t, "paired-holder", ["dev-a", "dev-b", "dev-c"]);
  await rounds(2);
  await sync(a!, { remove: [c!.identity.fingerprint] });
  await sync(b!);
  const current = view(a!).safe[0]!;
  const jHome = join(root, "dev-j");
  const jLedger = new Ledger(join(jHome, "ledger.db"));
  t.after(() => jLedger.close());
  const jKeys = memoryKeys(base);
  let jBase: Buffer | undefined;
  const store = { ...jKeys, get: () => jBase, set: (v: Buffer) => { jBase = v; } };
  const offer = await beginPair({ home: a!.home, ledger: a!.ledger, hub, name: "dev-a", keys: a!.keys });
  const completing = completePair(offer, { home: a!.home, ledger: a!.ledger, hub, keys: a!.keys, pollMs: 2, confirm: async () => true });
  const joined = await joinPair(offer.code, { home: jHome, ledger: jLedger, name: "dev-j", keys: store, hub, pollMs: 2 });
  await completing;
  const jFp = joined.fingerprint.replaceAll(":", "").slice(0, 8);
  // dev-j never syncs. dev-a's next run records it as a holder of what it was sent.
  const run = await sync(a!);
  assert.equal(run.membership?.shared, 1);
  await sync(b!);
  for (const x of [a!, b!]) assert.equal(view(x).keys.get(current.id)!.holders.has(jFp), true);
  assert.equal((await sync(a!)).membership?.shared ?? 0, 0, "recorded once");
  // Removing dev-j now compromises every key it holds; nothing new is sealed under them.
  await sync(b!, { remove: [joined.fingerprint] });
  await rounds(2, [a!, b!]);
  for (const x of [a!, b!]) {
    assert.equal(view(x).keys.get(current.id)!.compromised, true);
    assert.notEqual((await sync(x)).membership?.sealing?.id, current.id);
  }
});
