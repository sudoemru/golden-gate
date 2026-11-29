import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { describeDevices, removeDevice, resolveDevice } from "./sync-devices.ts";
import { syncNow } from "./sync-engine.ts";
import { FolderHub } from "./sync-hub.ts";
import { deviceX25519, isX25519PublicKey, type SyncKeyStore } from "./sync-keys.ts";
import { validateMembershipBody } from "./sync-members.ts";
import { readSyncState, writeSyncSettings, writeSyncState } from "./sync-state.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

function keysFor(base: Buffer): SyncKeyStore {
  const stored = new Map<string, Buffer>();
  return { get: () => base, set: () => undefined, description: "test", getKey: (id) => stored.get(id), setKey: (id, v) => { stored.set(id, v); } };
}

function scene(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "og-devices-"));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const base = randomBytes(32);
  const make = (name: string) => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    t.after(() => ledger.close());
    const identity = initIdentity(home, ledger, name);
    addMember(ledger, { name, publicKey: identity.publicKey, roles: ["device"] });
    writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
    deviceX25519(home, ledger);
    return { name, home, ledger, identity, keys: keysFor(base) };
  };
  const devices = ["desk", "laptop", "server"].map(make);
  for (const x of devices) for (const y of devices) if (x !== y) addMember(x.ledger, { name: y.name, publicKey: y.identity.publicKey, roles: ["device"] });
  return { hub, devices };
}

const fp = (identity: Identity) => identity.fingerprint;

test("devices are found by name, full fingerprint, or a unique fingerprint prefix", (t) => {
  const { devices: [desk, laptop] } = scene(t);
  assert.equal(resolveDevice(desk!.ledger, "laptop").name, "laptop");
  assert.equal(resolveDevice(desk!.ledger, fp(laptop!.identity)).name, "laptop");
  assert.equal(resolveDevice(desk!.ledger, fp(laptop!.identity).replaceAll(":", "").slice(0, 8).toUpperCase()).name, "laptop");
  assert.throws(() => resolveDevice(desk!.ledger, "phone"), /no paired device/);
  assert.throws(() => resolveDevice(desk!.ledger, "abc"), /no paired device/);
});

test("remove asks first: without a terminal and without --yes nothing happens; a no is a no", async (t) => {
  const { hub, devices: [desk] } = scene(t);
  const base = { home: desk!.home, ledger: desk!.ledger, keys: desk!.keys, hubs: [hub], target: "laptop" };
  const quiet = await removeDevice({ ...base, yes: false, tty: false, ask: async () => true });
  assert.equal(quiet.result, null);
  assert.match(quiet.lines.join("\n"), /--yes/);
  const declined = await removeDevice({ ...base, yes: false, tty: true, ask: async () => false });
  assert.equal(declined.result, null);
  assert.deepEqual(describeDevices(desk!.home, desk!.ledger).filter((l) => /removed/.test(l)), []);
  await assert.rejects(removeDevice({ ...base, target: "desk", yes: true, tty: false, ask: async () => true }), /device you are on/);
});

test("remove --yes records the removal, says who got the new key, and list shows it", async (t) => {
  const { hub, devices: [desk, laptop, server] } = scene(t);
  for (const d of [desk!, laptop!, server!, desk!]) await syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: d.keys });
  const done = await removeDevice({ home: desk!.home, ledger: desk!.ledger, keys: desk!.keys, hubs: [hub], target: "laptop", yes: true, tty: false, ask: async () => false });
  const text = done.lines.join("\n");
  assert.match(text, /^Removed laptop \(/);
  assert.match(text, /New key: epoch 2, delivered to server\./);
  const list = describeDevices(desk!.home, desk!.ledger).join("\n");
  assert.match(list, /laptop .* removed by desk — its records after #\d+ are refused/);
  assert.match(list, /\* desk .* this device/);
  assert.match(list, /key epoch 2 — no removed device holds it/);
  await assert.rejects(removeDevice({ home: desk!.home, ledger: desk!.ledger, keys: desk!.keys, hubs: [hub], target: "laptop", yes: true, tty: false, ask: async () => true }), /already removed/);
});

test("removing a device that a server hub admits names the hub-host command (W9 live)", async (t) => {
  const { hub, devices: [desk, laptop, server] } = scene(t);
  for (const d of [desk!, laptop!, server!, desk!]) await syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: d.keys });
  writeSyncSettings(desk!.home, { deviceName: "desk", hubs: [hub.address, "http://hub.example:4713"], epoch: 1 }, desk!.ledger);
  const done = await removeDevice({ home: desk!.home, ledger: desk!.ledger, keys: desk!.keys, hubs: [hub], target: "laptop", yes: true, tty: false, ask: async () => false });
  const text = done.lines.join("\n");
  assert.match(text, new RegExp(`On the host of http://hub\\.example:4713 also run: opengate hub deauthorize ${fp(laptop!.identity)} --dir`));
  assert.equal(desk!.ledger.scanAll().filter((e) => e.eventType === "HubDeauthorizeSuggested").length, 1);
  // A folder-only group gets no such line.
  const { hub: h2, devices: [d2, l2, s2] } = scene(t);
  for (const d of [d2!, l2!, s2!, d2!]) await syncNow({ home: d.home, ledger: d.ledger, hubs: [h2], keys: d.keys });
  const quiet = await removeDevice({ home: d2!.home, ledger: d2!.ledger, keys: d2!.keys, hubs: [h2], target: "laptop", yes: true, tty: false, ask: async () => false });
  assert.doesNotMatch(quiet.lines.join("\n"), /hub deauthorize/);
});

// S2 review (04.10), finding R1: an X25519 public key of small order passes as a key, and every
// wrap to it throws ("failed during derivation") — one member announcing it broke every other
// member's sync on every run until it was removed.
const LOW_ORDER = Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.alloc(32)]).toString("base64");

test("R1: a small-order X25519 key is not a key, and a keys record announcing one is refused", () => {
  assert.equal(isX25519PublicKey(LOW_ORDER), false);
  assert.equal(isX25519PublicKey(Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), Buffer.from("0100000000000000000000000000000000000000000000000000000000000000", "hex")]).toString("base64")), false, "u = 1 is small order too");
  assert.throws(() => validateMembershipBody({ ops: [{ type: "DeviceKeyAnnounced", x25519: LOW_ORDER, holds: [] }], events: [] }, "deadbeef"), /announcement/);
});

test("R1: a stored announcement that cannot be wrapped to costs that device its share, not everyone's sync", async (t) => {
  const { hub, devices: [desk, laptop, server] } = scene(t);
  for (const d of [desk!, laptop!, server!, desk!]) await syncNow({ home: d.home, ledger: d.ledger, hubs: [hub], keys: d.keys });
  await removeDevice({ home: desk!.home, ledger: desk!.ledger, keys: desk!.keys, hubs: [hub], target: "server", yes: true, tty: false, ask: async () => false });
  // An announcement already in desk's state (from before validation refused such keys).
  const state = readSyncState(desk!.home) as ReturnType<typeof readSyncState> & { members: { ops: unknown[] } };
  state.members.ops.push({ author: "deadbeef", seq: 1, index: 0, op: { type: "DeviceKeyAnnounced", x25519: LOW_ORDER, holds: [] } });
  writeSyncState(desk!.home, state);
  const run = await syncNow({ home: desk!.home, ledger: desk!.ledger, hubs: [hub], keys: desk!.keys });
  assert.ok(run.problems.some((p) => p.kind === "invalid" && /deadbeef/.test(p.detail ?? "") ), JSON.stringify(run.problems));
});
