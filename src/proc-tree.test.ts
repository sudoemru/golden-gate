/**
 * `halt` stops the child process trees of governed sessions (proc-tree.ts). Fake process tables for the rules, one real
 * process tree (a stand-in harness with a shell and sleepers under it) for the behaviour.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { descendants, harnessPid, killLine, killSessionTrees, pidsPath, readPids, realProcView, recordHarnessPid, type ProcView } from "./proc-tree.ts";
import { rmTree } from "./fs.testkit.ts";

type P = { ppid: number; comm: string; cmd?: string; start?: string };
function fake(procs: Record<number, P>): ProcView & { gone: Set<number>; setStart: (pid: number, s: string) => void } {
  const gone = new Set<number>();
  const starts = new Map<number, string>();
  return {
    gone,
    setStart: (pid, s) => starts.set(pid, s),
    table: () => new Map(Object.entries(procs).filter(([k]) => !gone.has(Number(k))).map(([k, v]) => [Number(k), v.ppid])),
    start: (pid) => (procs[pid] && !gone.has(pid) ? starts.get(pid) ?? procs[pid]!.start ?? `s${pid}` : null),
    comm: (pid) => (procs[pid] && !gone.has(pid) ? procs[pid]!.comm : null),
    cmdline: (pid) => procs[pid]?.cmd ?? procs[pid]?.comm ?? "",
  };
}

// 1 init · 100 claude (node) · 101 sh wrapper · 102 opengate hook · 110 bash tool call · 111 sleep · 112 server (child of 111's parent chain) · 200 an unrelated process
const TREE: Record<number, P> = {
  1: { ppid: 0, comm: "systemd" },
  100: { ppid: 1, comm: "claude" },
  101: { ppid: 100, comm: "sh" },
  102: { ppid: 101, comm: "node", cmd: "node /x/node_modules/@sudoemru/open-gate/dist/cli.js hook" },
  103: { ppid: 100, comm: "node", cmd: "node /x/open-gate/dist/cli.js gate --harness claude-code" },
  110: { ppid: 100, comm: "bash" },
  111: { ppid: 110, comm: "npm", cmd: "npm run dev" },
  112: { ppid: 111, comm: "node", cmd: "node server.js" },
  200: { ppid: 1, comm: "sleep" },
};

test("harnessPid: walks up past shell wrappers to the harness; gives up on an unnamed process", () => {
  const proc = fake(TREE);
  assert.equal(harnessPid(101, proc), 100, "sh wrapper → claude");
  assert.equal(harnessPid(100, proc), 100);
  assert.equal(harnessPid(999, proc), null, "no such process");
  assert.equal(harnessPid(101, fake({ 101: { ppid: 1, comm: "sh" }, 1: { ppid: 0, comm: "init" } })), null, "only shells up to init");
});

test("descendants: breadth-first, roots excluded, bounded", () => {
  const t = fake(TREE).table();
  assert.deepEqual(new Set(descendants([100], t)), new Set([101, 102, 103, 110, 111, 112]));
  assert.deepEqual(descendants([200], t), []);
  assert.equal(descendants([1], t, 3).length, 3);
});

test("recordHarnessPid: notes the harness once per session; a second call writes nothing; dead entries are dropped; a pid with no name is not recorded", () => {
  const home = mkdtempSync(join(tmpdir(), "og-pids-"));
  try {
    const proc = fake(TREE);
    const e = recordHarnessPid(home, { session: "s1", agent: "claude-code", ppid: 101, proc, now: 1 });
    assert.equal(e?.pid, 100);
    assert.equal(statSync(pidsPath(home)).mode & 0o777, 0o600);
    const before = readFileSync(pidsPath(home), "utf8");
    recordHarnessPid(home, { session: "s1", agent: "claude-code", ppid: 101, proc, now: 99 });
    assert.equal(readFileSync(pidsPath(home), "utf8"), before, "already recorded: no rewrite");
    recordHarnessPid(home, { session: "s2", agent: "claude-code", ppid: 100, proc });
    assert.equal(readPids(home).length, 2);
    proc.gone.add(100);
    recordHarnessPid(home, { session: "s3", agent: "x", ppid: 200, proc });
    assert.deepEqual(readPids(home).map((x) => x.session), ["s3"], "the vanished harness's entries are pruned");
    assert.equal(recordHarnessPid(home, { session: "s4", agent: "x", ppid: 4242, proc }), null);
  } finally { rmTree(home); }
});

test("killSessionTrees: children of a recorded harness go, deepest first; the harness, its gate/hook helpers and strangers stay", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-pids-"));
  try {
    const proc = fake(TREE);
    recordHarnessPid(home, { session: "s1", agent: "claude-code", ppid: 101, proc });
    const sent: Array<[number, string]> = [];
    const kill = (pid: number, sig: NodeJS.Signals) => { sent.push([pid, sig]); if (sig === "SIGTERM" && pid !== 112) proc.gone.add(pid); };
    const r = await killSessionTrees(home, { proc, kill, sleep: async () => {}, self: 9999 });
    const termed = sent.filter(([, s]) => s === "SIGTERM").map(([p]) => p);
    assert.deepEqual(new Set(termed), new Set([101, 110, 111, 112]), "shell wrapper, tool shell, npm, server — not the hook/gate helpers (102, 103), not the harness, not 200");
    assert.ok(termed.indexOf(112) < termed.indexOf(111) && termed.indexOf(111) < termed.indexOf(110), "deepest first");
    assert.deepEqual(sent.filter(([, s]) => s === "SIGKILL").map(([p]) => p), [112], "only a process that ignored SIGTERM is killed");
    assert.equal(r.skippedOwn, 2);
    assert.equal(r.harnesses.length, 1);
    assert.match(killLine(r), /Stopped 4 child process\(es\) under 1 governed session/);
    assert.match(killLine(r), /harness|agents themselves keep running/);
  } finally { rmTree(home); }
});

test("killSessionTrees: a reused pid (different start stamp) is never touched; the halting process and its ancestors are never targets; nothing recorded = nothing killed", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-pids-"));
  try {
    const proc = fake(TREE);
    const sent: number[] = [];
    const kill = (pid: number) => { sent.push(pid); };
    assert.match(killLine(await killSessionTrees(home, { proc, kill, sleep: async () => {}, self: 9999 })), /No running governed session is known/);
    recordHarnessPid(home, { session: "s1", agent: "a", ppid: 100, proc });
    proc.setStart(100, "reused"); // the pid now belongs to a different process
    const r = await killSessionTrees(home, { proc, kill, sleep: async () => {}, self: 9999 });
    assert.deepEqual(sent, []);
    assert.equal(r.harnesses.length, 0);
    proc.setStart(100, "s100");
    // the operator halts from a shell that happens to sit under the harness: it and its parents survive
    const r2 = await killSessionTrees(home, { proc, kill, sleep: async () => {}, self: 111 });
    assert.ok(!sent.includes(111) && !sent.includes(110), "ancestors of the halting process are protected");
    assert.ok(r2.harnesses.length === 1);
  } finally { rmTree(home); }
});

test("real processes: a stand-in harness with a shell and sleepers under it — the sleepers die, the harness and an outsider live", { skip: process.platform === "win32" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "og-pids-"));
  const kids: ChildProcess[] = [];
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const harness = spawn(process.execPath, ["-e", "const {spawn}=require('node:child_process'); spawn('sh',['-c','sleep 300 & sleep 301; wait'],{stdio:'ignore'}); setInterval(()=>{},1000)"], { stdio: "ignore" });
    const outsider = spawn("sleep", ["302"], { stdio: "ignore" });
    kids.push(harness, outsider);
    const proc = realProcView();
    const deadline = Date.now() + 10_000;
    let tree: number[] = [];
    while (Date.now() < deadline) { tree = descendants([harness.pid!], proc.table()); if (tree.length >= 3) break; await new Promise((r) => setTimeout(r, 50)); }
    assert.ok(tree.length >= 3, `the stand-in tree came up (${tree.length})`);
    const e = recordHarnessPid(home, { session: "real", agent: "test", ppid: harness.pid!, proc });
    assert.equal(e?.pid, harness.pid);
    const r = await killSessionTrees(home, { proc, graceMs: 300 });
    assert.ok(r.killed.length >= 3, JSON.stringify(r));
    await new Promise((res) => setTimeout(res, 300));
    for (const p of tree) assert.equal(alive(p), false, `pid ${p} stopped`);
    assert.equal(alive(harness.pid!), true, "the harness itself keeps running");
    assert.equal(alive(outsider.pid!), true, "an unrelated process is untouched");
  } finally {
    for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* */ } }
    rmTree(home);
  }
});

test("pids.json is only read defensively: junk and wrong shapes are an empty registry", () => {
  const home = mkdtempSync(join(tmpdir(), "og-pids-"));
  try {
    writeFileSync(pidsPath(home), "{ nope");
    assert.deepEqual(readPids(home), []);
    writeFileSync(pidsPath(home), JSON.stringify({ pids: [{ pid: "x" }, null, { pid: 5, session: "s", start: "1", agent: "a", at: "t" }] }));
    assert.equal(readPids(home).length, 1);
  } finally { rmTree(home); }
});
