import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import {
  BASE_KEY_ID, DefaultSyncKeyStore, SYNC_KEY_NAME, decodePairKeyring, deviceX25519, encodePairKeyring, keyCheck, keyCheckMatches,
  parseKeyId, readDeviceX25519, rotatedKeyId, syncKeyName, unwrapSyncKey, wrapSyncKey,
} from "./sync-keys.ts";
import { validSecretName, type ExecFn, type VaultDeps } from "./vault.ts";
import { rmTree } from "./fs.testkit.ts";

/** A fake macOS keychain shared by every store built on it (one OS user, many homes). */
function fakeKeychain() {
  const items = new Map<string, string>();
  const exec: ExecFn = (cmd, args, input) => {
    assert.equal(cmd, "security");
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0] === "add-generic-password") { items.set(account, (input ?? "").split("\n")[0]!); return ""; }
    if (args[0] === "find-generic-password") { if (!items.has(account)) throw new Error("not found"); return `${items.get(account)}\n`; }
    throw new Error(`unexpected ${args[0]}`);
  };
  return { items, deps: (dir: string): VaultDeps => ({ platform: "darwin", hasBinary: () => true, exec, indexPath: join(dir, "vault-index.json") }) };
}

test("keychain names: the default home keeps the plain name, any other home gets its own suffix, every epoch key its own entry", () => {
  const def = join(homedir(), ".opengate");
  assert.equal(syncKeyName(def), SYNC_KEY_NAME, "backward compatible: ~/.opengate still reads OPENGATE_SYNC_KEY");
  const a = syncKeyName("/tmp/og-home-a");
  const b = syncKeyName("/tmp/og-home-b");
  assert.notEqual(a, b);
  assert.notEqual(a, SYNC_KEY_NAME);
  assert.match(a, /^OPENGATE_SYNC_KEY\.h[a-f0-9]{12}$/);
  assert.equal(syncKeyName("/tmp/og-home-a/../og-home-a"), a, "the resolved path decides");
  const e2 = syncKeyName(def, rotatedKeyId(2, "0badcafe", 7));
  assert.equal(e2, "OPENGATE_SYNC_KEY.e2.0badcafe-7");
  assert.notEqual(syncKeyName("/tmp/og-home-a", rotatedKeyId(2, "0badcafe", 7)), e2);
  for (const name of [a, b, e2, syncKeyName("/tmp/og-home-a", rotatedKeyId(12345, "ffffffff", 99999))]) assert.equal(validSecretName(name), true, name);
  assert.equal(syncKeyName(def, BASE_KEY_ID), SYNC_KEY_NAME);
  assert.throws(() => syncKeyName(def, "2:nothex-1"), /invalid key id/);
});

test("key ids: base is epoch 1, rotated ids carry epoch, author and record seq", () => {
  assert.deepEqual(parseKeyId(BASE_KEY_ID), { epoch: 1, author: null, seq: 0 });
  assert.deepEqual(parseKeyId("3:0badcafe-12"), { epoch: 3, author: "0badcafe", seq: 12 });
  for (const bad of ["1:0badcafe-1", "0:0badcafe-1", "2:0BADCAFE-1", "2:0badcafe-0", "2:0badcafe", "x", "2:0badcafe-1 ", "02:0badcafe-1"]) assert.equal(parseKeyId(bad), null, bad);
  assert.throws(() => rotatedKeyId(1, "0badcafe", 1), /invalid key id/);
});

test("two homes of the same OS user hold two sync keys and never see each other's (03.10 live finding)", (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-keys-homes-"));
  t.after(() => rmTree(root));
  const chain = fakeKeychain();
  const homeA = join(root, "a");
  const homeB = join(root, "b");
  const storeA = new DefaultSyncKeyStore({}, homeA, chain.deps(homeA));
  const storeB = new DefaultSyncKeyStore({}, homeB, chain.deps(homeB));
  const keyA = randomBytes(32);
  storeA.set(keyA);
  assert.equal(storeB.get(), undefined, "home B is not 'already in a sync group' because home A is");
  const keyB = randomBytes(32);
  storeB.set(keyB);
  assert.deepEqual(storeA.get(), keyA);
  assert.deepEqual(storeB.get(), keyB);
  const rotated = randomBytes(32);
  storeA.setKey(rotatedKeyId(2, "0badcafe", 3), rotated);
  assert.deepEqual(storeA.getKey(rotatedKeyId(2, "0badcafe", 3)), rotated);
  assert.equal(storeA.getKey(rotatedKeyId(2, "0badcafe", 4)), undefined);
  assert.equal(storeB.getKey(rotatedKeyId(2, "0badcafe", 3)), undefined, "epoch keys are per home too");
  assert.equal(chain.items.size, 3);
  assert.match(storeA.description, /OS keychain/);
});

test("without a keychain the base key still comes from the environment; rotated keys cannot be stored there", () => {
  const key = randomBytes(32);
  const store = new DefaultSyncKeyStore({ [SYNC_KEY_NAME]: key.toString("base64") }, "/tmp/og-env-home", { platform: "freebsd", hasBinary: () => false });
  assert.deepEqual(store.get(), key);
  assert.equal(store.getKey(rotatedKeyId(2, "0badcafe", 1)), undefined);
  assert.throws(() => store.setKey(rotatedKeyId(2, "0badcafe", 1), randomBytes(32)), /no supported keychain/);
});

test("a wrapped epoch key opens only for its recipient, its id and its sender", () => {
  const recipient = generateKeyPairSync("x25519");
  const own = { privateKey: recipient.privateKey, publicKey: recipient.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const key = randomBytes(32);
  const id = rotatedKeyId(2, "0badcafe", 5);
  const wrap = wrapSyncKey(key, id, "0badcafe", "11223344", own.publicKey);
  assert.equal(JSON.stringify(wrap).includes(key.toString("base64")), false);
  assert.deepEqual(unwrapSyncKey(wrap, id, "0badcafe", "11223344", own), key);
  assert.equal(unwrapSyncKey(wrap, rotatedKeyId(2, "0badcafe", 6), "0badcafe", "11223344", own), null, "moved to another key id");
  assert.equal(unwrapSyncKey(wrap, id, "deadbeef", "11223344", own), null, "claimed by another sender");
  assert.equal(unwrapSyncKey({ ...wrap, to: "55667788" }, id, "0badcafe", "55667788", own), null, "re-addressed");
  const other = generateKeyPairSync("x25519");
  const stranger = { privateKey: other.privateKey, publicKey: other.publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  assert.equal(unwrapSyncKey(wrap, id, "0badcafe", "11223344", stranger), null, "another device's X25519 key");
  assert.equal(unwrapSyncKey({ ...wrap, ciphertext: Buffer.from("garbage").toString("base64") }, id, "0badcafe", "11223344", own), null);
  assert.throws(() => wrapSyncKey(key, id, "0badcafe", "11223344", generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64")), /X25519/);
});

test("a key commitment pins which bytes a key id names", () => {
  const key = randomBytes(32);
  const id = rotatedKeyId(4, "0badcafe", 9);
  const check = keyCheck(key, id);
  assert.match(check, /^[a-f0-9]{64}$/);
  assert.equal(keyCheckMatches(key, id, check), true);
  assert.equal(keyCheckMatches(randomBytes(32), id, check), false);
  assert.equal(keyCheckMatches(key, rotatedKeyId(4, "0badcafe", 10), check), false);
  assert.equal(keyCheckMatches(key, id, "zz"), false);
});

test("the pairing keyring: an S0 peer still sends and reads the bare 32-byte key; a rotated group sends every epoch", () => {
  const base = randomBytes(32);
  assert.deepEqual(encodePairKeyring({ base, keys: [] }), base);
  assert.deepEqual(decodePairKeyring(base), { base, keys: [] });
  const keys = [{ id: rotatedKeyId(2, "0badcafe", 3), key: randomBytes(32) }, { id: rotatedKeyId(3, "11223344", 8), key: randomBytes(32) }];
  const wire = encodePairKeyring({ base, keys });
  assert.notEqual(wire.length, 32);
  assert.deepEqual(decodePairKeyring(wire), { base, keys });
  for (const bad of [Buffer.alloc(31), Buffer.from("{}"), Buffer.from(JSON.stringify({ v: 1, base: base.toString("base64"), keys: [{ id: "1:base", key: base.toString("base64") }] })),
    Buffer.from(JSON.stringify({ v: 1, base: base.toString("base64"), keys: [{ id: keys[0]!.id, key: "AAAA" }] }))]) {
    assert.throws(() => decodePairKeyring(bad), /pairing keyring/);
  }
});

test("the device X25519 key is made once, 0600, and read back without a ledger", (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-keys-x-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  t.after(() => { ledger.close(); rmTree(root); });
  assert.equal(readDeviceX25519(root), null);
  const first = deviceX25519(root, ledger);
  const again = deviceX25519(root, ledger);
  assert.equal(first.publicKey, again.publicKey);
  assert.equal(readDeviceX25519(root)?.publicKey, first.publicKey);
  if (process.platform !== "win32") assert.equal(statSync(join(root, "sync", "device-x25519.key")).mode & 0o777, 0o600); // Windows keeps no POSIX mode bits
  assert.equal(ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = 'DeviceKeyCreated'").get()!.n, 1);
});

// ── W10 ───────────────────────────────────────────────────────────────────────

test("W10: probe round-trips a probe entry through the keychain and removes it", () => {
  const items = new Map<string, string>();
  const exec: ExecFn = (_cmd, args, input) => {
    const account = args[args.indexOf("-a") + 1]!;
    if (args[0] === "add-generic-password") { items.set(account, (input ?? "").split("\n")[0]!); return ""; }
    if (args[0] === "find-generic-password") { if (!items.has(account)) throw new Error("not found"); return `${items.get(account)}\n`; }
    if (args[0] === "delete-generic-password") { items.delete(account); return ""; }
    throw new Error(`unexpected ${args[0]}`);
  };
  const dir = mkdtempSync(join(tmpdir(), "og-probe-"));
  try {
    const store = new DefaultSyncKeyStore({}, dir, { platform: "darwin", hasBinary: () => true, exec, indexPath: join(dir, "vault-index.json") });
    store.probe();
    assert.equal(items.size, 0, "the probe entry is gone");
    const refusing = new DefaultSyncKeyStore({}, dir, { platform: "darwin", hasBinary: () => true, exec: () => { throw new Error("Object does not exist at path /org/freedesktop/secrets/collection/login"); }, indexPath: join(dir, "vault-index.json") });
    assert.throws(() => refusing.probe(), /login keyring.*OPENGATE_SYNC_KEY/s);
  } finally { rmTree(dir); }
});

test("W10: env-only probe wants the variable, and the messages say what to do", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-probe-env-"));
  const deps: VaultDeps = { platform: "freebsd", hasBinary: () => false, indexPath: join(dir, "vault-index.json") };
  try {
    const none = new DefaultSyncKeyStore({}, dir, deps);
    assert.equal(none.envOnly, true);
    assert.throws(() => none.probe(), /set OPENGATE_SYNC_KEY to the same value on both machines/);
    assert.throws(() => none.set(Buffer.alloc(32, 1)), /same value on both machines/);
    assert.doesNotMatch((() => { try { none.set(Buffer.alloc(32, 1)); return ""; } catch (e) { return String(e); } })(), /run join again/);
    new DefaultSyncKeyStore({ OPENGATE_SYNC_KEY: Buffer.alloc(32, 1).toString("base64") }, dir, deps).probe();
  } finally { rmTree(dir); }
});
