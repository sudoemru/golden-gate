import assert from "node:assert/strict";
import test from "node:test";
import { S3Hub, parseS3Address, s3Credentials } from "./sync-hub-s3.ts";
import { startFakeS3 } from "./sync-fake-s3.ts";
import { MAX_BLOB_BYTES, hubFromAddress } from "./sync-hub.ts";

const KEY = { accessKeyId: "AKIDTESTKEY", secretAccessKey: "s3cr3t/test+key" };

async function rig(extra: Parameters<typeof startFakeS3>[0] extends infer T ? Partial<T> : never = {}, env: Record<string, string> = {}) {
  const fake = await startFakeS3({ ...KEY, bucket: "gate", ...extra });
  const environment = { AWS_ACCESS_KEY_ID: KEY.accessKeyId, AWS_SECRET_ACCESS_KEY: KEY.secretAccessKey, AWS_REGION: "us-east-1", OPENGATE_S3_ENDPOINT: fake.url, ...env };
  return { fake, hub: new S3Hub("s3://gate/team/sync", { env: environment }), environment };
}

test("s3 hub: put/heads/get/list, append-only, signed requests verified by the fake", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  await hub.put("aaaaaaaa", 1, Buffer.from("one"));
  await hub.put("aaaaaaaa", 2, Buffer.from("two"));
  await hub.put("bbbbbbbb", 1, Buffer.from("bee"));
  await assert.rejects(hub.put("aaaaaaaa", 1, Buffer.from("replace")), /already exists/);
  assert.equal(fake.objects.get("team/sync/aaaaaaaa/1.ogr")!.toString(), "one");
  assert.deepEqual(await hub.heads(), { aaaaaaaa: 2, bbbbbbbb: 1 });
  assert.deepEqual((await hub.get("aaaaaaaa", 1)).map((r) => [r.seq, r.blob.toString()]), [[2, "two"]]);
  assert.deepEqual(await hub.list("aaaaaaaa"), [1, 2]);
  assert.deepEqual(await hub.list("cccccccc"), []);
});

test("s3 hub: a wrong secret is refused by the store and the error carries no credential", async (t) => {
  const { fake, environment } = await rig();
  t.after(() => fake.close());
  const bad = new S3Hub("s3://gate/team", { env: { ...environment, AWS_SECRET_ACCESS_KEY: "wrong-secret-value-123" } });
  await assert.rejects(bad.heads(), (e: Error) => /403/.test(e.message) && !/wrong-secret-value-123|AKIDTESTKEY/.test(e.message));
});

test("s3 hub: listing paginates (ListObjectsV2 continuation tokens)", async (t) => {
  const { fake, hub } = await rig({ pageSize: 3 });
  t.after(() => fake.close());
  for (let seq = 1; seq <= 8; seq++) await hub.put("aaaaaaaa", seq, Buffer.from(`r${seq}`));
  assert.deepEqual(await hub.heads(), { aaaaaaaa: 8 });
  assert.deepEqual(await hub.list("aaaaaaaa"), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.ok(fake.requests.filter((r) => r.includes("list-type=2")).length >= 3);
});

test("s3 hub: a store that ignores If-None-Match is still guarded by the HEAD check", async (t) => {
  const { fake, hub } = await rig({ honourIfNoneMatch: false });
  t.after(() => fake.close());
  await hub.put("aaaaaaaa", 1, Buffer.from("one"));
  await assert.rejects(hub.put("aaaaaaaa", 1, Buffer.from("two")), /already exists/);
  assert.equal(fake.objects.get("team/sync/aaaaaaaa/1.ogr")!.toString(), "one");
});

test("s3 hub: oversized and foreign keys are ignored; names are strict", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  fake.objects.set("team/sync/aaaaaaaa/1.ogr", Buffer.alloc(MAX_BLOB_BYTES + 1));
  fake.objects.set("team/sync/aaaaaaaa/2.ogr", Buffer.from("ok"));
  fake.objects.set("team/sync/aaaaaaaa/notes.txt", Buffer.from("x"));
  fake.objects.set("team/sync/AAAAAAAA/3.ogr", Buffer.from("x"));
  fake.objects.set("team/sync/aaaaaaaa/sub/4.ogr", Buffer.from("x"));
  assert.deepEqual((await hub.get("aaaaaaaa", 0)).map((r) => r.seq), [2]);
  assert.deepEqual(await hub.heads(), { aaaaaaaa: 2 });
  await assert.rejects(hub.put("../x", 1, Buffer.from("x")), /invalid device/);
  await assert.rejects(hub.put("aaaaaaaa", 0, Buffer.from("x")), /invalid record sequence/);
  await assert.rejects(hub.put("aaaaaaaa", 5, Buffer.alloc(MAX_BLOB_BYTES + 1)), /larger than/);
  assert.throws(() => parseS3Address("s3://gate/../etc"), /prefix/);
  assert.throws(() => parseS3Address("s3://Bad_Bucket/x"), /address/);
});

test("s3 hub: pairing mailbox round trip and clear", async (t) => {
  const { fake, hub } = await rig();
  t.after(() => fake.close());
  const box = "d".repeat(64);
  assert.equal(await hub.pairGet(box, "offer"), null);
  await hub.pairPut(box, "offer", Buffer.from("sealed"));
  assert.equal((await hub.pairGet(box, "offer"))?.toString(), "sealed");
  await assert.rejects(hub.pairPut(box, "offer", Buffer.from("again")), /already exists/);
  await hub.pairClear(box);
  assert.equal(await hub.pairGet(box, "offer"), null);
});

test("s3 credentials come from env or the vault, and missing ones say what to set", () => {
  assert.throws(() => s3Credentials({}, () => undefined), /AWS_ACCESS_KEY_ID/);
  const seen: string[] = [];
  const creds = s3Credentials({ AWS_ACCESS_KEY_ID: "vault:S3_ID", AWS_SECRET_ACCESS_KEY: "vault:S3_SECRET", AWS_SESSION_TOKEN: "tok", AWS_REGION: "auto" }, (ref) => { seen.push(ref); return `resolved-${ref}`; });
  assert.deepEqual(seen, ["vault:S3_ID", "vault:S3_SECRET"]);
  assert.equal(creds.accessKeyId, "resolved-vault:S3_ID");
  assert.equal(creds.region, "auto");
  assert.equal(creds.sessionToken, "tok");
});

test("s3 hub: default endpoints are virtual-hosted (dotted buckets path-style) and hubFromAddress wires s3://", async () => {
  const urls: string[] = [];
  const fakeFetch = (async (url: string) => { urls.push(String(url)); return new Response("", { status: 404 }); }) as unknown as typeof fetch;
  const env = { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b", AWS_REGION: "eu-west-1" };
  await new S3Hub("s3://my-bucket/p", { env, fetch: fakeFetch }).pairGet("e".repeat(64), "offer");
  await new S3Hub("s3://my.bucket/p", { env, fetch: fakeFetch }).pairGet("e".repeat(64), "offer");
  assert.ok(urls[0]!.startsWith("https://my-bucket.s3.eu-west-1.amazonaws.com/p/.pair/"));
  assert.ok(urls[1]!.startsWith("https://s3.eu-west-1.amazonaws.com/my.bucket/p/.pair/"));
  assert.equal(hubFromAddress("s3://gate/team").address, "s3://gate/team");
});
