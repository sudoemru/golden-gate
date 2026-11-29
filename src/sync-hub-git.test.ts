import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitHub, validGitUrl, type GitExecutor, realGit } from "./sync-hub-git.ts";
import { MAX_BLOB_BYTES, hubFromAddress } from "./sync-hub.ts";
import { rmTree } from "./fs.testkit.ts";

function setup(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "og-git-hub-"));
  t.after(() => rmTree(root));
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
  return { root, bare, a: new GitHub(bare, join(root, "homeA")), b: new GitHub(bare, join(root, "homeB")) };
}

test("git hub: two clones are two devices; append-only; heads/get/list", async (t) => {
  const { a, b } = setup(t);
  await a.put("aaaaaaaa", 1, Buffer.from("one"));
  await b.put("bbbbbbbb", 1, Buffer.from("bee"));
  await a.put("aaaaaaaa", 2, Buffer.from("two"));
  assert.deepEqual(await b.heads(), { aaaaaaaa: 2, bbbbbbbb: 1 });
  assert.deepEqual((await b.get("aaaaaaaa", 1)).map((r) => [r.seq, r.blob.toString()]), [[2, "two"]]);
  assert.deepEqual(await b.list("aaaaaaaa"), [1, 2]);
  await assert.rejects(b.put("aaaaaaaa", 1, Buffer.from("replace")), /already exists/);
  assert.equal((await a.get("aaaaaaaa", 0))[0]!.blob.toString(), "one");
});

test("git hub: concurrent pushes from two devices both land", async (t) => {
  const { a, b } = setup(t);
  await a.put("aaaaaaaa", 1, Buffer.from("seed"));
  await b.heads();
  await Promise.all([a.put("aaaaaaaa", 2, Buffer.from("a2")), b.put("bbbbbbbb", 1, Buffer.from("b1"))]);
  assert.deepEqual(await a.heads(), { aaaaaaaa: 2, bbbbbbbb: 1 });
});

test("git hub: pairing mailbox round trip and clear", async (t) => {
  const { a, b } = setup(t);
  const box = "c".repeat(64);
  await a.pairPut(box, "offer", Buffer.from("sealed"));
  assert.equal((await b.pairGet(box, "offer"))?.toString(), "sealed");
  assert.equal(await b.pairGet(box, "response"), null);
  await b.pairClear(box);
  assert.equal(await a.pairGet(box, "offer"), null);
});

test("git hub: strict names, no passwords in the address, argv-only execution", async (t) => {
  const { root, bare } = setup(t);
  assert.throws(() => validGitUrl("https://user:token@example.com/r.git"), /password/);
  assert.throws(() => validGitUrl("-oProxyCommand=x"), /invalid/);
  assert.throws(() => validGitUrl("ext::sh -c id"), /invalid|unsupported/);
  validGitUrl("git@github.com:me/r.git");
  validGitUrl("ssh://git@example.com/r.git");
  const calls: string[][] = [];
  const exec: GitExecutor = async (argv, o) => { calls.push(argv); return realGit(argv, o); };
  const hub = new GitHub(bare, join(root, "homeC"), exec);
  await assert.rejects(hub.put("../etc", 1, Buffer.from("x")), /invalid device/);
  await assert.rejects(hub.put("deadbeef", 0, Buffer.from("x")), /invalid record sequence/);
  await hub.put("deadbeef", 1, Buffer.from("x"));
  assert.ok(calls.length > 0 && calls.every((c) => c.includes("core.hooksPath=/dev/null")));
  assert.ok(calls.some((c) => c.includes("clone") && c.includes("--") && c.indexOf("--") < c.indexOf(bare)));
});

test("git hub: failure messages never carry URL passwords", async (t) => {
  const { root } = setup(t);
  const exec: GitExecutor = async () => ({ code: 128, stdout: "", stderr: "fatal: unable to access 'https://bob:hunter2secret@example.com/r.git/'" });
  const hub = new GitHub("https://bob@example.com/r.git", join(root, "h"), exec);
  await assert.rejects(hub.heads(), (e: Error) => !/hunter2secret/.test(e.message));
  assert.ok(MAX_BLOB_BYTES > 0);
});

test("hubFromAddress understands git:", () => {
  const hub = hubFromAddress("git:git@example.com:me/gate.git");
  assert.equal(hub.address, "git:git@example.com:me/gate.git");
});
