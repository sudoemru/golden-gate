import assert from "node:assert/strict";
import test from "node:test";
import { WebDavHub, parseWebDavAddress, webdavCredentials } from "./sync-hub-webdav.ts";
import { startFakeWebDav } from "./sync-fake-webdav.ts";
import { MAX_BLOB_BYTES, hubFromAddress } from "./sync-hub.ts";

const CRED = { user: "gate", password: "p@ss/word:1" };
const env = { OPENGATE_WEBDAV_USER: CRED.user, OPENGATE_WEBDAV_PASSWORD: CRED.password };

async function rig(opts: { honourPrecondition?: boolean } = {}) {
  const fake = await startFakeWebDav({ ...CRED, root: "/dav/gate", ...opts });
  fake.dirs.add("/dav");
  return { fake, hub: new WebDavHub(`webdav://${fake.url}/dav/gate`, { env }) };
}

test("webdav hub: put/heads/get/list, append-only, MKCOL-created folders, no torn finals", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  await hub.put("aaaaaaaa", 1, Buffer.from("one"));
  await hub.put("aaaaaaaa", 2, Buffer.from("two"));
  await hub.put("bbbbbbbb", 1, Buffer.from("bee"));
  await assert.rejects(hub.put("aaaaaaaa", 1, Buffer.from("replace")), /already exists/);
  assert.equal(fake.files.get("/dav/gate/aaaaaaaa/1.ogr")!.toString(), "one");
  assert.deepEqual([...fake.files.keys()].filter((k) => k.includes(".part-")), []);
  assert.deepEqual(await hub.heads(), { aaaaaaaa: 2, bbbbbbbb: 1 });
  assert.deepEqual((await hub.get("aaaaaaaa", 1)).map((r) => [r.seq, r.blob.toString()]), [[2, "two"]]);
  assert.deepEqual(await hub.list("aaaaaaaa"), [1, 2]);
  assert.deepEqual(await hub.list("cccccccc"), []);
  assert.deepEqual(await new WebDavHub(`webdav://${fake.url}/dav/missing`, { env }).heads(), {});
});

test("webdav hub: a server that ignores If-None-Match is still guarded by the existence check and Overwrite: F", async (t) => {
  const { fake, hub } = await rig({ honourPrecondition: false });
  t.after(() => fake.close());
  await hub.put("aaaaaaaa", 1, Buffer.from("one"));
  await assert.rejects(hub.put("aaaaaaaa", 1, Buffer.from("two")), /already exists/);
  assert.equal(fake.files.get("/dav/gate/aaaaaaaa/1.ogr")!.toString(), "one");
});

test("webdav hub: wrong password is a 401 with no credential in the message", async (t) => {
  const { fake } = await rig();
  t.after(() => fake.close());
  const bad = new WebDavHub(`webdav://${fake.url}/dav/gate`, { env: { ...env, OPENGATE_WEBDAV_PASSWORD: "nope-nope-nope" } });
  await assert.rejects(bad.heads(), (e: Error) => /401/.test(e.message) && !/nope-nope-nope|gate:/.test(e.message));
});

test("webdav hub: oversized, foreign and nested entries are ignored; names are strict", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  await hub.put("aaaaaaaa", 2, Buffer.from("ok"));
  fake.files.set("/dav/gate/aaaaaaaa/1.ogr", Buffer.alloc(MAX_BLOB_BYTES + 1));
  fake.files.set("/dav/gate/aaaaaaaa/notes.txt", Buffer.from("x"));
  assert.deepEqual((await hub.get("aaaaaaaa", 0)).map((r) => r.seq), [2]);
  await assert.rejects(hub.put("../x", 1, Buffer.from("x")), /invalid device/);
  await assert.rejects(hub.put("aaaaaaaa", 9, Buffer.alloc(MAX_BLOB_BYTES + 1)), /larger than/);
  assert.throws(() => parseWebDavAddress("webdav://user:pw@host/p"), /credentials come from/);
  assert.throws(() => parseWebDavAddress("webdav://host/a/../b"), /invalid WebDAV hub path/);
  assert.equal(parseWebDavAddress("webdavs://cloud.example.com/remote.php/dav/files/me/gate").base, "https://cloud.example.com/remote.php/dav/files/me/gate");
});

test("webdav hub: pairing mailbox round trip and clear", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  const box = "f".repeat(64);
  assert.equal(await hub.pairGet(box, "offer"), null);
  await hub.pairPut(box, "offer", Buffer.from("sealed"));
  assert.equal((await hub.pairGet(box, "offer"))?.toString(), "sealed");
  await assert.rejects(hub.pairPut(box, "offer", Buffer.from("again")), /already exists/);
  await hub.pairClear(box);
  assert.equal(await hub.pairGet(box, "offer"), null);
  assert.equal(fake.dirs.has(`/dav/gate/.pair/${box}`), false);
});

test("webdav credentials come from env or the vault; hubFromAddress wires both schemes", () => {
  assert.throws(() => webdavCredentials({}, () => undefined), /OPENGATE_WEBDAV_USER/);
  const c = webdavCredentials({ OPENGATE_WEBDAV_USER: "vault:U", OPENGATE_WEBDAV_PASSWORD: "vault:P" }, (r) => `r-${r}`);
  assert.deepEqual(c, { user: "r-vault:U", password: "r-vault:P" });
  assert.equal(hubFromAddress("webdav://h:8080/x").address, "webdav://h:8080/x");
  assert.equal(hubFromAddress("webdavs://h/x/y").address, "webdavs://h/x/y");
});
