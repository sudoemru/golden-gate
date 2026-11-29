import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { GoalStore } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { syncNow, syncStatus } from "./sync-engine.ts";
import { FolderHub, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { guardHub, pushRequestPath, readPushRequest, requestPush, runCovering, runPush, sessionStartPull } from "./sync-runtime.ts";
import { readSyncSettings, writeSyncSettings } from "./sync-state.ts";
import { TaskStore } from "./tasks.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });
type Device = { name: string; home: string; ledger: Ledger; identity: Identity; source: number };
const fp8 = (d: Device): string => d.identity.fingerprint.replaceAll(":", "").slice(0, 8);
const count = (d: Device, type: string): number => (d.ledger.database.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = ?").get(type) as { n: number }).n;

function world(t: test.TestContext, prefix: string, names: string[], hubNames: string[] = ["hub"]) {
  const root = mkdtempSync(join(tmpdir(), `og-sync-rt-${prefix}-`));
  t.after(() => rmTree(root));
  const hubs = hubNames.map((name) => new FolderHub(join(root, name)));
  const devices: Device[] = names.map((name) => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    const identity = initIdentity(home, ledger, name);
    addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
    writeSyncSettings(home, { deviceName: name, hubs: hubs.map((hub) => hub.address), epoch: 1 }, ledger);
    const source = ledger.append({ agent: "test", sessionId: `${name}-work`, eventType: "PostToolUse", cwd: `/scope/${name}`, payload: { ok: true } }).id;
    return { name, home, ledger, identity, source };
  });
  t.after(() => devices.forEach((d) => d.ledger.close()));
  for (const target of devices) for (const peer of devices) if (target !== peer) addMember(target.ledger, { name: peer.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  const secret = randomBytes(32);
  return { root, hubs, hub: hubs[0]!, devices, secret, keys: keys(secret) };
}

const note = (d: Device, content: string, kind: "decision" | "idea" = "decision") => new NoteStore(d.ledger).add({ kind, content, sessionId: `${d.name}-work` });
const notes = (d: Device) => new NoteStore(d.ledger).all(1000).map((n) => n.content).sort();
/** For tests about WHAT a pull applies, not how fast: a loaded machine must not cut a healthy pull (the budget is proven on the virtual clock below). */
const GENEROUS_BUDGET_MS = 60_000;
/** A hub that never answers. */
const hung = (address: string): SyncHub => {
  const never = () => new Promise<never>(() => undefined);
  return { address, put: never, heads: never, get: never, list: never, pairPut: never, pairGet: never };
};
/** A hung hub that counts how many calls reached it (a cut hub must see exactly one). */
const hungCounting = (address: string): { hub: SyncHub; calls: () => number } => {
  let n = 0;
  const never = () => { n++; return new Promise<never>(() => undefined); };
  return { hub: { address, put: never, heads: never, get: never, list: never, pairPut: never, pairGet: never }, calls: () => n };
};
const realTick = (): Promise<void> => new Promise((done) => setImmediate(done));
/**
 * Run `work` on a virtual clock (setTimeout + Date), so a budget is proven by
 * the timers the code armed, not by how fast a loaded machine happens to run.
 * Virtual time advances only once `ready()` says the hung call is in flight,
 * by the budget the code must cut it at; real I/O after that needs no time.
 * Returns the result and the virtual ms that passed. Real-time watchdog only
 * catches a true hang.
 */
async function onVirtualClock<T>(t: test.TestContext, ready: () => boolean, advance: number, work: () => Promise<T>): Promise<{ value: T; virtualMs: number }> {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  t.after(() => mock.timers.reset());
  const t0 = Date.now();
  let done = false;
  const running = work().finally(() => { done = true; });
  const realStart = performance.now();
  while (!ready() && !done) {
    assert.ok(performance.now() - realStart < 30_000, "hung hub was never called: the run is stuck");
    await realTick();
  }
  mock.timers.tick(advance);
  while (!done) {
    assert.ok(performance.now() - realStart < 30_000, "the run did not finish after its budget fired: a hang");
    await realTick();
  }
  const value = await running;
  return { value, virtualMs: Date.now() - t0 };
}
/** A hub that refuses every call. */
const down = (address: string): SyncHub => {
  const fail = () => Promise.reject(new Error("connect ECONNREFUSED"));
  return { address, put: fail, heads: fail, get: fail, list: fail, pairPut: fail, pairGet: fail };
};

// ── engine options (additive, sync-engine.ts) ───────────────────────────────

test("syncNow pull:false pushes without applying; push:false pulls without sealing", async (t) => {
  const { devices: [a, b], hub, keys: k } = world(t, "modes", ["dev-a", "dev-b"]);
  note(a!, "from a");
  note(b!, "from b");
  const pushedB = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k, pull: false });
  assert.equal(pushedB.pushed, 1);
  const pushOnly = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, pull: false });
  assert.equal(pushOnly.pushed, 1);
  assert.equal(pushOnly.applied, 0);
  assert.deepEqual(notes(a!), ["from a"]);
  note(a!, "second from a");
  const pullOnly = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, push: false });
  assert.equal(pullOnly.pushed, 0);
  assert.equal(pullOnly.applied > 0, true);
  assert.deepEqual(notes(a!), ["from a", "from b", "second from a"]);
  assert.deepEqual(await hub.heads(), { [fp8(a!)]: 1, [fp8(b!)]: 1 }, "nothing new was sealed or pushed by the pull-only run");
});

test("syncNow stops pulling at a passed deadline and says so", async (t) => {
  const { devices: [a, b], hub, keys: k } = world(t, "deadline", ["dev-a", "dev-b"]);
  note(a!, "later");
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k });
  const cut = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k, push: false, deadline: Date.now() - 1 });
  assert.equal(cut.deadlineHit, true);
  assert.equal(cut.applied, 0);
  assert.deepEqual(cut.problems, [], "a device cut short is not reported as waiting");
  const full = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k, push: false });
  assert.equal(full.deadlineHit, undefined);
  assert.deepEqual(notes(b!), ["later"]);
});

test("receipt on-change: an idle run leaves no SyncRan, a run that moved something does", async (t) => {
  const { devices: [a], hub, keys: k } = world(t, "receipt", ["dev-a"]);
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, receipt: "on-change" });
  assert.equal(count(a!, "SyncRan"), 0);
  note(a!, "something");
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, receipt: "on-change" });
  assert.equal(count(a!, "SyncRan"), 1);
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k });
  assert.equal(count(a!, "SyncRan"), 2, "the default still writes a receipt every run");
});

test("writeSyncSettings keeps keys it does not own (the agent's poll interval)", async (t) => {
  const { devices: [a] } = world(t, "settings", ["dev-a"]);
  const path = join(a!.home, "sync.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), agent: { pollSeconds: 15 } }));
  const current = readSyncSettings(a!.home);
  writeSyncSettings(a!.home, { ...current, epoch: 2 });
  const raw = JSON.parse(readFileSync(path, "utf8")) as { epoch: number; agent?: { pollSeconds: number } };
  assert.equal(raw.epoch, 2);
  assert.deepEqual(raw.agent, { pollSeconds: 15 });
});

// ── push at every Stop ──────────────────────────────────────────────────────

test("requestPush: nothing without sync.json; with it, a request and one detached push", (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-rt-request-"));
  t.after(() => rmTree(root));
  const spawned: string[][] = [];
  const spawn = (command: string, args: string[]) => { spawned.push([command, ...args]); };
  assert.deepEqual({ ...requestPush(root, { spawn }), ms: 0 }, { requested: false, ms: 0 });
  assert.equal(spawned.length, 0);
  writeFileSync(join(root, "sync.json"), JSON.stringify({ deviceName: "x", hubs: ["folder:/nowhere"], epoch: 1 }));
  const asked = requestPush(root, { spawn, command: "/node", args: ["/cli.js", "sync", "push", "--quiet"], now: () => 1234 });
  assert.equal(asked.requested, true);
  assert.deepEqual(spawned, [["/node", "/cli.js", "sync", "push", "--quiet"]]);
  assert.equal(readPushRequest(root), 1234);
  const broken = requestPush(root, { spawn: () => { throw new Error("spawn EAGAIN"); } });
  assert.equal(broken.requested, false);
  assert.match(broken.error ?? "", /EAGAIN/);
});

test("the default push command re-runs this CLI with `sync push --quiet`", (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-rt-argv-"));
  t.after(() => rmTree(root));
  writeFileSync(join(root, "sync.json"), JSON.stringify({ deviceName: "x", hubs: ["folder:/nowhere"], epoch: 1 }));
  let seen: string[] = [];
  requestPush(root, { spawn: (command, args) => { seen = [command, ...args]; } });
  assert.equal(seen[0], process.execPath);
  assert.deepEqual(seen.slice(-3), ["sync", "push", "--quiet"]);
});

test("runCovering runs again for a request made while it ran, not for one made before", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-rt-cover-"));
  t.after(() => rmTree(root));
  mkdirSync(join(root, "sync"));
  let clock = 100;
  const now = () => clock;
  const empty = { pushed: 0, pulled: 0, applied: 0, queued: 0, problems: [] };
  writeFileSync(pushRequestPath(root), "50");
  let runs = 0;
  let outcome = await runCovering(root, async () => { runs++; clock += 10; return empty; }, { now });
  assert.deepEqual([runs, outcome.rounds, outcome.busy], [1, 1, false]);
  runs = 0;
  outcome = await runCovering(root, async () => {
    runs++;
    // A Stop fires while the first round holds the lock.
    if (runs === 1) writeFileSync(pushRequestPath(root), String(clock + 5));
    clock += 10;
    return empty;
  }, { now });
  assert.deepEqual([runs, outcome.rounds], [2, 2]);
  outcome = await runCovering(root, async () => ({ ...empty, problems: [{ hub: "local", kind: "busy" as const, detail: "held" }] }), { now });
  assert.equal(outcome.busy, true);
});

test("a push that finds the lock held waits behind it once; a second one leaves it to the waiter", async (t) => {
  const { devices: [a], hub, keys: k } = world(t, "waiter", ["dev-a"]);
  mkdirSync(join(a!.home, "sync"), { recursive: true });
  const lock = join(a!.home, "sync", "lock");
  // Held by a live process that does not serve push requests (a session-start pull, a manual `sync now`).
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  note(a!, "said while the lock was held");
  const waiting = runPush({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, pollMs: 20 });
  await new Promise((done) => setTimeout(done, 60));
  const second = await runPush({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, pollMs: 20 });
  assert.equal(second.servedBy, "waiter");
  assert.deepEqual(await hub.heads(), {}, "nothing pushed while the lock is held");
  unlinkSync(lock);
  const first = await waiting;
  assert.equal(first.servedBy, "this");
  assert.equal(first.result?.pushed, 1);
  assert.deepEqual(await hub.heads(), { [fp8(a!)]: 1 });
  assert.equal(existsSync(join(a!.home, "sync", "push-waiter")), false);
});

// ── several hubs at once (§5.5a) ────────────────────────────────────────────

test("several hubs: delivered once one hub took it, the lagging mirror catches up, status shows the lag", async (t) => {
  const { devices: [a, b], hubs: [main, mirror], keys: k } = world(t, "mirror", ["dev-a", "dev-b"], ["main", "mirror"]);
  note(a!, "while the mirror is down");
  const first = await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [main!, down(mirror!.address)], keys: k });
  assert.equal(first.pushed, 1);
  assert.equal(first.queued, 0, "one acknowledgement is delivery");
  const pushed = a!.ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'SyncRecordPushed'").get() as { payload: string };
  assert.deepEqual(JSON.parse(pushed.payload).hubs, [main!.address]);
  const lagging = await syncStatus({ home: a!.home, ledger: a!.ledger, hubs: [main!, mirror!] });
  assert.deepEqual(lagging.hubs.map((h) => [h.reachable, h.lag, h.ownMissing]), [[true, 0, 0], [true, 1, 1]]);
  const unreachable = await syncStatus({ home: a!.home, ledger: a!.ledger, hubs: [main!, down(mirror!.address)] });
  assert.deepEqual(unreachable.hubs.map((h) => [h.reachable, h.lag]), [[true, 0], [false, null]]);
  assert.match(unreachable.hubs[1]!.error ?? "", /ECONNREFUSED/);
  // The mirror is back: the next run refills it from the local archive.
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [main!, mirror!], keys: k });
  const caught = await syncStatus({ home: a!.home, ledger: a!.ledger, hubs: [main!, mirror!] });
  assert.deepEqual(caught.hubs.map((h) => h.lag), [0, 0]);
  // B reads from the mirror alone and gets A's note.
  await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [mirror!], keys: k });
  assert.deepEqual(notes(b!), ["while the mirror is down"]);
});

test("several hubs: pull falls back to the next hub when the first is down or hangs", async (t) => {
  const { devices: [a, b, c], hubs: [first, second], keys: k } = world(t, "fallback", ["dev-a", "dev-b", "dev-c"], ["first", "second"]);
  note(a!, "on both hubs");
  await syncNow({ home: a!.home, ledger: a!.ledger, hubs: [first!, second!], keys: k });
  const viaDown = await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [down(first!.address), second!], keys: k });
  assert.equal(viaDown.problems.every((p) => p.kind === "unreachable" && p.hub === first!.address), true);
  assert.deepEqual(notes(b!), ["on both hubs"]);
  const stuck = hungCounting(first!.address);
  const { value: viaHung, virtualMs } = await onVirtualClock(t, () => stuck.calls() >= 1, 100, () => syncNow({ home: c!.home, ledger: c!.ledger, hubs: [guardHub(stuck.hub, 100), second!], keys: k }));
  assert.equal(virtualMs, 100, "the hung hub is abandoned at its guard timeout, and nothing else waited");
  assert.equal(stuck.calls(), 1, "a hung hub costs one guard timeout, not one per call");
  assert.equal(viaHung.problems.some((p) => /did not answer/.test(p.detail)), true);
  assert.deepEqual(notes(c!), ["on both hubs"]);
});

// ── bounded pull at session start ───────────────────────────────────────────

test("sessionStartPull: nothing without sync.json", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "og-sync-rt-nostart-"));
  t.after(() => rmTree(root));
  const ledger = new Ledger(join(root, "ledger.db"));
  t.after(() => ledger.close());
  const pulled = await sessionStartPull({ home: root, ledger });
  assert.equal(pulled.ran, false);
  assert.equal(count({ ledger } as Device, "SyncStartPull"), 0);
});

test("sessionStartPull applies what landed, names whose records they were, and leaves a receipt", async (t) => {
  const { devices: [a, b], hub, keys: k } = world(t, "start", ["dev-a", "dev-b"]);
  note(b!, "b decided this");
  await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k });
  const pulled = await sessionStartPull({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, sessionId: "s-1", budgetMs: GENEROUS_BUDGET_MS });
  assert.equal(pulled.ran, true);
  assert.equal(pulled.cut, false);
  assert.equal(pulled.deadlineHit, false);
  assert.deepEqual(pulled.devices, [{ device: fp8(b!), name: "dev-b", from: 0, to: 1 }]);
  assert.ok(pulled.ms <= pulled.budgetMs);
  assert.deepEqual(notes(a!), ["b decided this"]);
  assert.equal(count(a!, "SyncStartPull"), 1);
  assert.deepEqual(await hub.heads(), { [fp8(b!)]: 1 }, "session start pushes nothing");
});

test("sessionStartPull never takes longer than its budget: a hung hub is cut and the mirror still answers", async (t) => {
  const { devices: [a, b], hubs: [stuck, mirror], keys: k } = world(t, "budget", ["dev-a", "dev-b"], ["stuck", "mirror"]);
  note(b!, "from the mirror");
  await syncNow({ home: b!.home, ledger: b!.ledger, hubs: [mirror!], keys: k });
  const virtual: number[] = [];
  for (let i = 0; i < 5; i++) {
    const stuckHub = hungCounting(stuck!.address);
    const run = await onVirtualClock(t, () => stuckHub.calls() >= 1, 300, () => sessionStartPull({ home: a!.home, ledger: a!.ledger, hubs: [stuckHub.hub, mirror!], keys: k, budgetMs: 600 }));
    mock.timers.reset();
    virtual.push(run.virtualMs);
    assert.equal(run.value.cut, true, "the hung hub was cut");
    assert.equal(run.value.deadlineHit, false, "the mirror answered before the hard deadline");
    assert.equal(stuckHub.calls(), 1, "the hung hub is abandoned after one call; the mirror gets the rest");
  }
  t.diagnostic(JSON.stringify({ budgetMs: 600, virtualMs: virtual }));
  // Each hung call is cut at half the budget (300): the mirror keeps the other half.
  assert.ok(virtual.every((v) => v <= 600), `every start within budget on the virtual clock: ${virtual.join(", ")}`);
  assert.equal(virtual.length, 5);
  assert.deepEqual(notes(a!), ["from the mirror"]);
  const lone = hungCounting(stuck!.address);
  const alone = await onVirtualClock(t, () => lone.calls() >= 1, 300, () => sessionStartPull({ home: a!.home, ledger: a!.ledger, hubs: [lone.hub], keys: k, budgetMs: 300 }));
  assert.equal(alone.value.cut, true);
  assert.ok(alone.virtualMs <= 300, `one hung hub, budget 300: ${alone.virtualMs} virtual ms`);
});

test("sessionStartPull is fail-open: a missing key or a broken hub address returns an error, never throws", async (t) => {
  const { devices: [a], hub } = world(t, "failopen", ["dev-a"]);
  const noKey: SyncKeyStore = { get: () => undefined, set: () => undefined, description: "empty" };
  const pulled = await sessionStartPull({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: noKey });
  assert.equal(pulled.ran, true);
  assert.match(pulled.error ?? "", /sync key is unavailable/);
  writeFileSync(join(a!.home, "sync.json"), JSON.stringify({ deviceName: "dev-a", hubs: ["carrier-pigeon://x"], epoch: 1 }));
  const broken = await sessionStartPull({ home: a!.home, ledger: a!.ledger, keys: noKey });
  assert.match(broken.error ?? "", /unsupported sync hub/);
});

// ── story 2 (sync plan §1): two off, one on, then off too ───────────────────

test("story 2: A and B off, C works and pushes at every Stop, C off; A starts and has C's work", async (t) => {
  const { devices: [a, b, c], hub, keys: k } = world(t, "story2", ["pc-a", "pc-b", "pc-c"]);
  // C's turns. Each Stop asks for a push; the detached `sync push` is run here in-process.
  const stop = async (d: Device) => {
    let ran: Promise<unknown> = Promise.resolve();
    const asked = requestPush(d.home, { spawn: () => { ran = runPush({ home: d.home, ledger: d.ledger, hubs: [hub], keys: k }); } });
    assert.equal(asked.requested, true);
    await ran;
  };
  new MemoryStore(c!.ledger).add({ kind: "fact", content: "the staging db is on port 5433", scope: "/repo", confidence: 1, sourceEventIds: [c!.source] });
  note(c!, "use node:sqlite, not better-sqlite3");
  await stop(c!);
  const goal = new GoalStore(c!.ledger).add({ content: "ship S1", scope: "/repo", sessionId: "pc-c-work" });
  new TaskStore(c!.ledger).add({ content: "measure the stop hook", scope: "/repo", sessionId: "pc-c-work", goalId: goal.id });
  await stop(c!);
  // The last turn before C is switched off.
  note(c!, "next: wire the agent service", "idea");
  await stop(c!);
  // C is off now: nothing of C runs below. A starts a session; B stays off.
  const pulled = await sessionStartPull({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k, budgetMs: GENEROUS_BUDGET_MS });
  assert.equal(pulled.cut, false);
  assert.deepEqual(pulled.devices.map((d) => [d.name, d.to]), [["pc-c", 3]]);
  assert.deepEqual(new MemoryStore(a!.ledger).current().map((f) => f.content), ["the staging db is on port 5433"]);
  assert.deepEqual(notes(a!), ["next: wire the agent service", "use node:sqlite, not better-sqlite3"]);
  assert.deepEqual(new TaskStore(a!.ledger).all(100).map((task) => task.content), ["measure the stop hook"]);
  assert.deepEqual(new GoalStore(a!.ledger).all().map((g) => g.content), ["ship S1"]);
  assert.deepEqual(notes(b!), [], "B was off and did nothing");
  assert.deepEqual(new MemoryStore(b!.ledger).current(), []);
});

// ── the hooks, as real processes (cli.ts wiring) ────────────────────────────

test("the Stop hook (closeout) returns at once and its detached push reaches the hub; session-hint pulls it", async (t) => {
  const { root, devices: [a, c], hub, secret } = world(t, "process", ["pc-a", "pc-c"]);
  // An empty PATH: the key store finds no keychain tool and reads OPENGATE_SYNC_KEY (no OS keychain is touched).
  const emptyPath = join(root, "empty-path");
  mkdirSync(emptyPath);
  const cli = join(import.meta.dirname, "cli.ts");
  const run = (home: string, args: string[], input: string) => spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8", env: { OPENGATE_HOME: home, OPENGATE_SYNC_KEY: secret.toString("hex"), PATH: emptyPath, HOME: root } });
  note(c!, "said on C before its last Stop");
  const stop = run(c!.home, ["closeout"], JSON.stringify({ session_id: "c-1", stop_hook_active: true }));
  assert.equal(stop.status, 0, stop.stderr);
  const end = Date.now() + 15_000;
  while (Date.now() < end && !(await hub.heads())[fp8(c!)]) await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(await hub.heads(), { [fp8(c!)]: 1 }, "the detached push delivered C's record");
  const start = run(a!.home, ["session-hint"], JSON.stringify({ source: "startup", cwd: "/scope/pc-a", session_id: "a-1" }));
  assert.equal(start.status, 0, start.stderr);
  assert.deepEqual(notes(a!), ["said on C before its last Stop"]);
  assert.equal(count(a!, "SyncStartPull"), 1);
});
