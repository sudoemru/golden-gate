import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FolderHub, MAX_BLOB_BYTES, SshHub, publishNew, type SshExecutor } from "./sync-hub.ts";
import { rmTree } from "./fs.testkit.ts";

test("folder hub is append-only and reports heads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-"));
  t.after(() => rmTree(dir));
  const hub = new FolderHub(dir);
  await hub.put("deadbeef", 1, Buffer.from("one"));
  await hub.put("deadbeef", 2, Buffer.from("two"));
  await assert.rejects(hub.put("deadbeef", 1, Buffer.from("replace")), /already exists/);
  assert.deepEqual(await hub.heads(), { deadbeef: 2 });
  assert.deepEqual((await hub.get("deadbeef", 0)).map((x) => [x.seq, x.blob.toString()]), [[1, "one"], [2, "two"]]);
  assert.equal(readFileSync(join(dir, "deadbeef", "1.ogr"), "utf8"), "one");
});

test("ssh hub uses fixed non-forwarding flags and an injected executor", async () => {
  const calls: Array<{ argv: string[]; input?: Buffer }> = [];
  const exec: SshExecutor = async (argv, input) => { calls.push({ argv, input }); return { code: 0, stdout: Buffer.from(argv.at(-1)!.includes("heads") ? "{}" : "") }; };
  const hub = new SshHub("box", "/srv/gate", exec);
  await hub.put("deadbeef", 1, Buffer.from("sealed"));
  await hub.heads();
  assert.ok(calls.every((c) => c.argv.includes("BatchMode=yes") && c.argv.includes("ClearAllForwardings=yes") && c.argv.includes("-a") && c.argv.includes("-x")));
  assert.ok(calls.every((c) => c.argv[0] === "ssh" && c.argv.includes("box")));
  assert.equal(calls[0].input?.toString(), "sealed");
  // Every remote command opens with an inert `: <name>;` label — a bare `put;` ran
  // as a program on the host (live, 03.10) and could have read the record on stdin.
  await hub.get("deadbeef", 0);
  await hub.list("deadbeef");
  await hub.pairPut("a".repeat(64), "offer", Buffer.from("x"));
  await hub.pairGet("a".repeat(64), "offer");
  await hub.pairClear("a".repeat(64));
  assert.deepEqual(calls.map((c) => /^: ([a-z-]+);/.exec(c.argv.at(-1)!)?.[1]), ["put", "heads", "get", "list", "pair-put", "pair-get", "pair-clear"]);
  // The record's directory is created under umask 077 too, not only the file.
  assert.match(calls[0].argv.at(-1)!, /umask 077; mkdir -p -- "\$d"/);
});

test("folder hub refuses to write through a symlinked device or mailbox folder", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-link-"));
  t.after(() => rmTree(dir));
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere);
  mkdirSync(join(dir, "hub", ".pair"), { recursive: true });
  symlinkSync(elsewhere, join(dir, "hub", "deadbeef"));
  symlinkSync(elsewhere, join(dir, "hub", ".pair", "a".repeat(64)));
  const hub = new FolderHub(join(dir, "hub"));
  await assert.rejects(hub.put("deadbeef", 1, Buffer.from("x")), /symbolic link/);
  await assert.rejects(hub.pairPut("a".repeat(64), "offer", Buffer.from("x")), /symbolic link/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("a cleared pairing mailbox is gone from folder and SSH hubs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-clear-"));
  t.after(() => rmTree(dir));
  const hub = new FolderHub(join(dir, "hub"));
  const box = "b".repeat(64);
  await hub.pairPut(box, "offer", Buffer.from("sealed"));
  await hub.pairPut(box, "request", Buffer.from("sealed"));
  await hub.pairClear(box);
  assert.equal(existsSync(join(dir, "hub", ".pair", box)), false);
  await hub.pairClear(box); // already gone: no error

  const calls: string[] = [];
  const ssh = new SshHub("box", "/srv/gate", async (argv) => { calls.push(argv.at(-1)!); return { code: 0, stdout: Buffer.alloc(0) }; });
  await ssh.pairClear(box);
  assert.match(calls[0]!, /^: pair-clear; d='\/srv\/gate\/\.pair\/b{64}'; rm -f -- "\$d\/offer\.json"/);
  assert.doesNotMatch(calls[0]!, /rm -rf|rm -r /);
  await assert.rejects(ssh.pairClear("../../etc"), /invalid pairing/);
});

test("a folder pairing message is never visible half-written", async (t) => {
  // A reader polling the mailbox stops at the first non-null read; a torn file
  // then fails JSON parsing and surfaces as "failed authentication" (02.10 flake).
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-torn-"));
  t.after(() => rmTree(dir));
  const hub = new FolderHub(dir);
  const box = "c".repeat(64);
  const blob = Buffer.alloc(8 * 1024 * 1024, 0x61); // writeFile flushes this in many chunks
  let done = false;
  const writing = hub.pairPut(box, "response", blob).finally(() => { done = true; });
  const torn: number[] = [];
  while (!done) {
    const seen = await hub.pairGet(box, "response");
    if (seen && seen.length !== blob.length) torn.push(seen.length);
    await new Promise((r) => setImmediate(r));
  }
  await writing;
  assert.deepEqual(torn, []);
  assert.equal((await hub.pairGet(box, "response"))?.length, blob.length);
  assert.deepEqual(readdirSync(join(dir, ".pair", box)), ["response.json"]); // no temp left behind
  await assert.rejects(hub.pairPut(box, "response", Buffer.from("replace")), /already exists/);
  assert.deepEqual(readdirSync(join(dir, ".pair", box)), ["response.json"]);
});

test("folder hub ignores a symlinked N.ogr and a symlinked device dir (30.09 review 3, hub 3)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-rd-"));
  t.after(() => rmTree(dir));
  writeFileSync(join(dir, "secret.txt"), "SECRETTOKEN");
  mkdirSync(join(dir, "elsewhere"));
  writeFileSync(join(dir, "elsewhere", "1.ogr"), "SECRETTOKEN");
  mkdirSync(join(dir, "deadbeef"));
  symlinkSync(join(dir, "secret.txt"), join(dir, "deadbeef", "1.ogr"));
  symlinkSync(join(dir, "elsewhere"), join(dir, "cafebabe"));
  const hub = new FolderHub(dir);
  assert.deepEqual(await hub.heads(), {});
  assert.deepEqual(await hub.get("deadbeef", 0), []);
  assert.deepEqual(await hub.get("cafebabe", 0), []);
});

test("folder hub skips an oversized blob (hub 6)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-hub-big-"));
  t.after(() => rmTree(dir));
  mkdirSync(join(dir, "deadbeef"));
  writeFileSync(join(dir, "deadbeef", "1.ogr"), Buffer.alloc(8 * 1024 * 1024 + 1));
  writeFileSync(join(dir, "deadbeef", "2.ogr"), "ok");
  assert.deepEqual((await new FolderHub(dir).get("deadbeef", 0)).map((r) => r.seq), [2]);
});

test("ssh put and pair-put write a temp file then ln it into place (hub 4)", async () => {
  const calls: string[] = [];
  const ssh = new SshHub("box", "/srv/gate", async (argv) => { calls.push(argv.at(-1)!); return { code: 0, stdout: Buffer.alloc(0) }; });
  await ssh.put("deadbeef", 1, Buffer.from("x"));
  await ssh.pairPut("b".repeat(64), "offer", Buffer.from("x"));
  for (const c of calls) {
    assert.match(c, /cat > "\$t" && ln -- "\$t" "\$f"/);
    assert.match(c, /trap 'rm -f -- "\$t"' EXIT/);
    assert.doesNotMatch(c, /set -C|cat > "\$f"/);
  }
});

test("ssh get skips oversized files remotely and drops any oversized blob locally (30.09 review 3, hub 6)", async () => {
  const calls: string[] = [];
  const big = Buffer.alloc(MAX_BLOB_BYTES + 1, 1).toString("base64");
  const out = `1 ${Buffer.from("ok").toString("base64")}\n2 ${big}\n`;
  const ssh = new SshHub("box", "/srv/gate", async (argv) => { calls.push(argv.at(-1)!); return { code: 0, stdout: Buffer.from(out) }; });
  const got = await ssh.get("deadbeef", 0);
  assert.ok(calls[0]!.includes(`[ "$(wc -c < "$f")" -le ${MAX_BLOB_BYTES} ] || continue;`));
  assert.deepEqual(got.map((r) => [r.seq, r.blob.toString()]), [[1, "ok"]]);
});

test("folder and SSH puts refuse oversized records before writing or executing (29.10)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-hub-put-big-"));
  t.after(() => rmTree(root));
  const blob = Buffer.alloc(MAX_BLOB_BYTES + 1);
  const folder = new FolderHub(join(root, "hub"));
  await assert.rejects(folder.put("deadbeef", 1, blob), /larger than the hub limit/);
  assert.equal(existsSync(join(folder.root, "deadbeef", "1.ogr")), false);
  let calls = 0;
  const ssh = new SshHub("example.test", "/srv/hub", async () => { calls++; return { code: 0, stdout: Buffer.alloc(0) }; });
  await assert.rejects(ssh.put("deadbeef", 1, blob), /larger than the hub limit/);
  assert.equal(calls, 0);
});

test("a synced folder without hard links still gets whole, never-replaced records (Drive, OneDrive, exFAT)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "og-sync-nolink-"));
  t.after(() => rmTree(dir));
  const noLink = async () => { throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" }); };
  writeFileSync(join(dir, "a.tmp"), "first");
  await publishNew(join(dir, "a.tmp"), join(dir, "1.ogr"), noLink);
  assert.equal(readFileSync(join(dir, "1.ogr"), "utf8"), "first");
  assert.equal(existsSync(join(dir, "a.tmp")), false, "the temp file became the record");
  writeFileSync(join(dir, "b.tmp"), "second");
  await assert.rejects(publishNew(join(dir, "b.tmp"), join(dir, "1.ogr"), noLink), (e: NodeJS.ErrnoException) => e.code === "EEXIST");
  assert.equal(readFileSync(join(dir, "1.ogr"), "utf8"), "first", "an existing record is never replaced");
  // A real permission or I/O error is not mistaken for "no hard links".
  const broken = async () => { throw Object.assign(new Error("disk on fire"), { code: "EIO" }); };
  await assert.rejects(publishNew(join(dir, "b.tmp"), join(dir, "2.ogr"), broken), /disk on fire/);
  assert.equal(existsSync(join(dir, "2.ogr")), false);
  // Where hard links exist the default path is used, temp file removed.
  await publishNew(join(dir, "b.tmp"), join(dir, "2.ogr"));
  assert.equal(readFileSync(join(dir, "2.ogr"), "utf8"), "second");
  assert.deepEqual(readdirSync(dir).sort(), ["1.ogr", "2.ogr"]);
});
