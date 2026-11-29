// Per-operation latency of the S4 transports against their in-process fakes (127.0.0.1, or a local bare repo).
// Run: node scripts/sync-w2b-latency.ts   — numbers are medians of N runs, milliseconds.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHub } from "../src/sync-hub-git.ts";
import { S3Hub } from "../src/sync-hub-s3.ts";
import { WebDavHub } from "../src/sync-hub-webdav.ts";
import { FolderHub, type SyncHub } from "../src/sync-hub.ts";
import { startFakeS3 } from "../src/sync-fake-s3.ts";
import { startFakeWebDav } from "../src/sync-fake-webdav.ts";

const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
async function time(n: number, fn: (i: number) => Promise<unknown>): Promise<number> {
  const xs: number[] = [];
  for (let i = 0; i < n; i++) { const t = performance.now(); await fn(i); xs.push(performance.now() - t); }
  return Math.round(median(xs) * 100) / 100;
}
async function measure(name: string, hub: SyncHub, n: number): Promise<void> {
  const blob = Buffer.alloc(2048, 7);
  const put = await time(n, (i) => hub.put("aaaaaaaa", i + 1, blob));
  const heads = await time(n, () => hub.heads());
  const get = await time(n, () => hub.get("aaaaaaaa", n - 1)); // one record
  const getAll = await time(Math.max(3, n >> 2), () => hub.get("aaaaaaaa", 0));
  const list = await time(n, () => hub.list("aaaaaaaa"));
  console.log(`| ${name} | ${put} | ${heads} | ${get} | ${getAll} (${n} records) | ${list} |`);
}

const root = mkdtempSync(join(tmpdir(), "og-lat-"));
const creds = { accessKeyId: "AKIDLAT", secretAccessKey: "lat-secret" };
console.log("| transport | put | heads | get (1 record) | get (all) | list |\n|---|---|---|---|---|---|");
await measure("folder: (reference)", new FolderHub(join(root, "folder")), 20);
const s3 = await startFakeS3({ ...creds, bucket: "gate" });
await measure("s3:// (fake, 127.0.0.1)", new S3Hub("s3://gate/p", { env: { AWS_ACCESS_KEY_ID: creds.accessKeyId, AWS_SECRET_ACCESS_KEY: creds.secretAccessKey, OPENGATE_S3_ENDPOINT: s3.url } }), 20);
await s3.close();
const dav = await startFakeWebDav({ user: "u", password: "p", root: "/dav" });
await measure("webdav:// (fake, 127.0.0.1)", new WebDavHub(`webdav://${dav.url}/dav`, { env: { OPENGATE_WEBDAV_USER: "u", OPENGATE_WEBDAV_PASSWORD: "p" } }), 20);
await dav.close();
const bare = join(root, "r.git");
execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
await measure("git: (local bare repo)", new GitHub(bare, join(root, "home")), 12);
rmSync(root, { recursive: true, force: true });
