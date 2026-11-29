import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { beginPair, completePair, joinPair, pairCodeSecret, sealPairMessage, type SyncKeyStore } from "./sync-pair.ts";
import { FolderHub, type SyncHub } from "./sync-hub.ts";
import { addMember, fingerprintOf, initIdentity, loadIdentity, roster } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

function memoryKeys(initial?: Buffer): SyncKeyStore & { value?: Buffer } {
  return {
    value: initial,
    get() { return this.value; },
    set(value) { this.value = Buffer.from(value); },
    description: "test memory",
  };
}

const allow = async (): Promise<boolean> => true;

function scene(t: { after(fn: () => void): void }, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const ledgers: Ledger[] = [];
  t.after(() => { ledgers.forEach((ledger) => ledger.close()); rmTree(root); });
  const home = (name: string) => {
    const dir = join(root, name);
    const ledger = new Ledger(join(dir, "ledger.db"));
    ledgers.push(ledger);
    return { home: dir, ledger };
  };
  return { root, hubDir: join(root, "hub"), hub: new FolderHub(join(root, "hub")), home };
}

// Records every mailbox write, so a test can say what the hub was ever shown.
function recording(inner: FolderHub): SyncHub & { seen: Buffer[] } {
  const seen: Buffer[] = [];
  return {
    seen,
    address: inner.address,
    put: (d, s, b) => inner.put(d, s, b),
    heads: () => inner.heads(),
    get: (d, a) => inner.get(d, a),
    list: (d) => inner.list(d),
    pairPut: (m, n, b) => { seen.push(Buffer.from(b)); return inner.pairPut(m, n, b); },
    pairGet: (m, n) => inner.pairGet(m, n),
    pairClear: (m) => inner.pairClear(m),
  };
}

test("one-time pairing wraps the sync key, adds the device role and leaves nothing on the hub", async (t) => {
  const s = scene(t, "og-pair-");
  const a = s.home("a");
  const b = s.home("b");
  const hub = recording(s.hub);
  const key = Buffer.alloc(32, 7);
  const aKeys = memoryKeys(key);
  const bKeys = memoryKeys();
  const offer = await beginPair({ ...a, hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  let asked: { name: string; fingerprint: string } | undefined;
  const completing = completePair(offer, { ...a, hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: async (peer) => { asked = peer; return true; } });
  const joined = await joinPair(offer.code, { ...b, hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  const completed = await completing;
  assert.deepEqual(bKeys.value, key);
  assert.deepEqual(asked, { name: "laptop-b", fingerprint: joined.fingerprint });
  assert.equal(joined.fingerprint, completed.peerFingerprint);
  assert.equal(joined.peerFingerprint, completed.fingerprint);
  assert.equal(roster(a.ledger).members.some((m) => m.fingerprint === joined.fingerprint && m.roles.includes("device")), true);
  assert.equal(roster(b.ledger).members.some((m) => m.fingerprint === completed.fingerprint && m.roles.includes("device")), true);

  // The hub was shown only sealed bytes: no name, key or fingerprint of either side.
  const shown = Buffer.concat(hub.seen).toString("utf8");
  const aPublic = roster(a.ledger).members.find((m) => m.fingerprint === completed.fingerprint)!.publicKey;
  const bPublic = roster(b.ledger).members.find((m) => m.fingerprint === joined.fingerprint)!.publicKey;
  for (const secret of ["desktop-a", "laptop-b", aPublic, bPublic, completed.fingerprint, joined.fingerprint]) {
    assert.equal(shown.includes(secret), false, `hub saw ${secret}`);
  }
  // ...and the mailbox is gone once the joiner has the key.
  assert.deepEqual(existsSync(join(s.hubDir, ".pair")) ? readdirSync(join(s.hubDir, ".pair")) : [], []);

  const c = s.home("c");
  await assert.rejects(joinPair(offer.code, { ...c, name: "third-c", keys: memoryKeys(), pollMs: 2, now: () => 1_001 }), /already used/);
  assert.equal(a.ledger.scanAll().some((e) => e.eventType === "DevicePaired"), true);
});

test("pairing codes expire after ten minutes", async (t) => {
  const s = scene(t, "og-pair-expire-");
  const a = s.home("a");
  const b = s.home("b");
  const offer = await beginPair({ ...a, hub: s.hub, name: "a", keys: memoryKeys(Buffer.alloc(32)), now: 1_000 });
  await assert.rejects(joinPair(offer.code, { ...b, name: "b", keys: memoryKeys(), now: () => 601_001 }), /expired/);
});

test("a hub that writes its own join request gets no key and no roster entry", async (t) => {
  // Review finding (29.09): the token was the mailbox name, so the hub knew
  // everything in the code and could answer in the joiner's place.
  const s = scene(t, "og-pair-mitm-");
  const a = s.home("a");
  const aKeys = memoryKeys(Buffer.alloc(32, 9));
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  const attacker = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const forged = { v: 2, name: "laptop-b", publicKey: attacker, fingerprint: fingerprintOf(attacker), x25519: attacker, sig: "" };
  await s.hub.pairPut(offer.mailbox, "request", Buffer.from(JSON.stringify(forged)));
  const before = roster(a.ledger).members.length;
  await assert.rejects(completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: allow }), /failed authentication/);
  assert.equal(roster(a.ledger).members.length, before);
  assert.equal(await s.hub.pairGet(offer.mailbox, "response"), null);
});

test("a leaked code still cannot pose as another device: the request must be signed by its key", async (t) => {
  const s = scene(t, "og-pair-leak-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 11));
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  // The real joiner's public identity is not secret; its private key is.
  const victim = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const x = generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const request = { v: 2, name: "laptop-b", publicKey: victim, fingerprint: fingerprintOf(victim), x25519: x, sig: randomBytes(64).toString("base64") };
  const secret = pairCodeSecret(offer.code);
  await s.hub.pairPut(offer.mailbox, "request", sealPairMessage(secret, "request", request));
  await assert.rejects(completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: allow }), /signature/);
  assert.equal(await s.hub.pairGet(offer.mailbox, "response"), null);
  void b;
});

test("a hub that swaps the offer cannot pose as the first device", async (t) => {
  const s = scene(t, "og-pair-offer-");
  const a = s.home("a");
  const b = s.home("b");
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: memoryKeys(Buffer.alloc(32, 13)), now: 1_000 });
  const offerFile = join(s.hubDir, ".pair", offer.mailbox, "offer.json");
  // Even sealed with the leaked secret, another identity is not the one the code names.
  const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  writeFileSync(offerFile, sealPairMessage(pairCodeSecret(offer.code), "offer", { v: 2, expires: offer.expires, name: "desktop-a", publicKey: other, fingerprint: fingerprintOf(other) }));
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: memoryKeys(), pollMs: 2, now: () => 1_001 }), /does not match the code/);
  writeFileSync(offerFile, JSON.stringify({ v: 2, nonce: "AAAA", ciphertext: "AAAA" }));
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: memoryKeys(), pollMs: 2, now: () => 1_001 }), /failed authentication/);
});

test("the first device is asked before the key leaves, and a refusal sends nothing", async (t) => {
  const s = scene(t, "og-pair-refuse-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 17));
  const bKeys = memoryKeys();
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: async () => false });
  const joining = joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  await assert.rejects(completing, /refused/);
  await assert.rejects(joining, /refused/);
  assert.equal(bKeys.value, undefined);
  assert.equal(roster(a.ledger).members.some((m) => m.name === "laptop-b"), false);
  assert.equal(a.ledger.scanAll().some((e) => e.eventType === "DevicePairingRefused"), true);
});

test("pairing keeps a member's existing roles and receipts a newly made sync key", async (t) => {
  const s = scene(t, "og-pair-roles-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys();
  const bKeys = memoryKeys();
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  assert.equal(a.ledger.scanAll().filter((e) => e.eventType === "SyncKeyCreated").length, 1);
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: async (peer) => {
    // B was already a curator on A before it became a device.
    const known = roster(b.ledger).members.find((m) => m.fingerprint === peer.fingerprint)!;
    addMember(a.ledger, { name: known.name, publicKey: known.publicKey, roles: ["contributor", "curator"] });
    return true;
  } });
  await joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  const done = await completing;
  const member = roster(a.ledger).members.find((m) => m.fingerprint === done.peerFingerprint)!;
  assert.deepEqual([...member.roles].sort(), ["contributor", "curator", "device"]);
});

test("a device name that could redraw the confirmation screen is refused", async (t) => {
  const s = scene(t, "og-pair-name-");
  const a = s.home("a");
  const b = s.home("b");
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: memoryKeys(Buffer.alloc(32, 19)), now: 1_000 });
  const fake = "laptop\u001b[2K\rDevice \"laptop-b\" wants to join: 0000:0000";
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: fake, keys: memoryKeys(), pollMs: 2, now: () => 1_001 }), /device name/);
  await assert.rejects(beginPair({ ...b, hub: s.hub, name: "x\ny", keys: memoryKeys(Buffer.alloc(32)), now: 1_000 }), /device name/);
});

const edKey = (): string => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
const fp8 = (fingerprint: string): string => fingerprint.replaceAll(":", "").slice(0, 8);
const pending = (s: { hubDir: string }): number => { try { return readdirSync(join(s.hubDir, ".pair")).length; } catch { return 0; } };

test("a device that already holds a sync key refuses to join unless replaceKey, and then leaves a receipt", async (t) => {
  // 30.09 review 3, pairing 1
  const s = scene(t, "og-pair-replace-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  const bKeys = memoryKeys(Buffer.alloc(32, 9));
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  const rec = recording(s.hub);
  await assert.rejects(joinPair(offer.code, { ...b, hub: rec, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 }), /already belongs to a sync group.*--replace-key/);
  assert.deepEqual(bKeys.value, Buffer.alloc(32, 9));
  assert.equal(rec.seen.length, 0);
  assert.equal(await s.hub.pairGet(offer.mailbox, "request"), null);
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: allow });
  await joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001, replaceKey: true });
  await completing;
  assert.deepEqual(bKeys.value, Buffer.alloc(32, 1));
  const receipt = b.ledger.scanAll().find((e) => e.eventType === "SyncKeyReplaced");
  assert.ok(receipt);
  assert.equal(JSON.stringify(receipt).includes(Buffer.alloc(32, 9).toString("base64")), false);
});

test("a joiner whose name is taken by another key on the inviter is added under a suffixed name", async (t) => {
  // 30.09 review 3, pairing 2
  const s = scene(t, "og-pair-name-inv-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  addMember(a.ledger, { name: "laptop-b", publicKey: edKey(), roles: ["contributor"] });
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  let shown = "";
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: async (p) => { shown = p.name; return true; } });
  const bKeys = memoryKeys();
  await joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  const done = await completing;
  const joiner = roster(a.ledger).members.find((m) => m.fingerprint === done.peerFingerprint)!;
  assert.equal(joiner.name, `laptop-b-${fp8(done.peerFingerprint)}`);
  assert.equal(shown, joiner.name);
  assert.ok(bKeys.value);
});

test("an inviter name taken by another key on the joiner is added under a suffixed name", async (t) => {
  const s = scene(t, "og-pair-name-join-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  addMember(b.ledger, { name: "desktop-a", publicKey: edKey(), roles: ["contributor"] });
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: allow });
  const bKeys = memoryKeys();
  await joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  await completing;
  assert.ok(bKeys.value);
  assert.ok(roster(b.ledger).members.some((m) => m.fingerprint === offer.fingerprint && m.name === `desktop-a-${fp8(offer.fingerprint)}`));
});

test("an unresolvable name clash on the inviter is refused before the key moves", async (t) => {
  const s = scene(t, "og-pair-clash-inv-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  const bKeys = memoryKeys();
  const joinerId = initIdentity(b.home, b.ledger, "laptop-b", "test");
  addMember(a.ledger, { name: "laptop-b", publicKey: edKey(), roles: ["contributor"] });
  addMember(a.ledger, { name: `laptop-b-${fp8(joinerId.fingerprint)}`, publicKey: edKey(), roles: ["contributor"] });
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  let asked = false;
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => 1_001, confirm: async () => { asked = true; return true; } });
  const joining = joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  await assert.rejects(completing, /both taken/);
  await assert.rejects(joining, /refused/);
  assert.equal(asked, false);
  assert.equal(bKeys.value, undefined);
  assert.equal(pending(s), 0);
  assert.ok(a.ledger.scanAll().some((e) => e.eventType === "DevicePairingRefused"));
});

test("an unresolvable name clash on the joiner is refused before the key is stored, and the mailbox is cleared", async (t) => {
  const s = scene(t, "og-pair-clash-join-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  const bKeys = memoryKeys();
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  addMember(b.ledger, { name: "desktop-a", publicKey: edKey(), roles: ["contributor"] });
  addMember(b.ledger, { name: `desktop-a-${fp8(offer.fingerprint)}`, publicKey: edKey(), roles: ["contributor"] });
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 }), /both taken/);
  assert.equal(bKeys.value, undefined);
  assert.equal(loadIdentity(b.home) !== null, true);
  assert.equal(pending(s), 0);
});

test("a confirmation that outlasts the code is refused at wrap time and no key leaves", async (t) => {
  // 30.09 review 3, pairing 3
  const s = scene(t, "og-pair-late-");
  const a = s.home("a");
  const b = s.home("b");
  const aKeys = memoryKeys(Buffer.alloc(32, 1));
  const bKeys = memoryKeys();
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: aKeys, now: 1_000 });
  let clock = 1_001;
  const completing = completePair(offer, { ...a, hub: s.hub, keys: aKeys, pollMs: 2, now: () => clock, confirm: async () => { clock = offer.expires + 1; return true; } });
  const joining = joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: bKeys, pollMs: 2, now: () => 1_001 });
  await assert.rejects(completing, /expired while waiting for confirmation/);
  await assert.rejects(joining, /refused/);
  assert.equal(bKeys.value, undefined);
  assert.equal(roster(a.ledger).members.some((m) => m.name === "laptop-b"), false);
});

// ── W10: live Linux findings ──────────────────────────────────────────────────

test("W10: a joiner whose key store cannot store a key sends nothing and burns nothing", async (t) => {
  const s = scene(t, "og-pair-probe-");
  const a = s.home("a");
  const b = s.home("b");
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: memoryKeys(Buffer.alloc(32, 3)), now: 1_000 });
  const broken: SyncKeyStore = { get: () => undefined, set: () => { throw new Error("never reached"); }, probe: () => { throw new Error("keychain locked"); }, description: "broken" };
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: broken, pollMs: 2, now: () => 1_001 }), /keychain locked/);
  assert.equal(await s.hub.pairGet(offer.mailbox, "request"), null, "no request was posted");
  assert.notEqual(await s.hub.pairGet(offer.mailbox, "offer"), null, "the code is not spent");
  assert.equal(b.ledger.scanAll().some((e) => e.eventType === "DevicePairingRequested"), false);
});

test("W10: an env-only store that already holds the delivered key joins without --replace-key", async (t) => {
  const s = scene(t, "og-pair-envsame-");
  const a = s.home("a");
  const b = s.home("b");
  const key = Buffer.alloc(32, 5);
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: memoryKeys(key), now: 1_000 });
  const stored: Buffer[] = [];
  const envOnly: SyncKeyStore = { get: () => key, set: (v) => { stored.push(v); if (!v.equals(key)) throw new Error("differs"); }, envOnly: true, description: "env" };
  const completing = completePair(offer, { ...a, hub: s.hub, keys: memoryKeys(key), pollMs: 2, now: () => 1_001, confirm: allow });
  await joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: envOnly, pollMs: 2, now: () => 1_001 });
  await completing;
  assert.equal(stored.length, 1);
  assert.equal(b.ledger.scanAll().some((e) => e.eventType === "SyncKeyReplaced"), false, "nothing was replaced");
});

test("W10: an env-only store holding a different key still refuses", async (t) => {
  const s = scene(t, "og-pair-envdiff-");
  const a = s.home("a");
  const b = s.home("b");
  const offer = await beginPair({ ...a, hub: s.hub, name: "desktop-a", keys: memoryKeys(Buffer.alloc(32, 5)), now: 1_000 });
  const other = Buffer.alloc(32, 6);
  const envOnly: SyncKeyStore = { get: () => other, set: () => { throw new Error("differs"); }, envOnly: true, description: "env" };
  const completing = completePair(offer, { ...a, hub: s.hub, keys: memoryKeys(Buffer.alloc(32, 5)), pollMs: 2, now: () => 1_001, confirm: allow });
  completing.catch(() => {});
  await assert.rejects(joinPair(offer.code, { ...b, hub: s.hub, name: "laptop-b", keys: envOnly, pollMs: 2, now: () => 1_001 }), /differ|OPENGATE_SYNC_KEY/);
});
