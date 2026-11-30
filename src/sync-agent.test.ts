import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { NoteStore } from "./notes.ts";
import {
  acquireAgent, agentAlive, agentPath, agentServiceState, installAgentService, planAgentService, readAgentSettings, releaseAgent,
  removeAgentService, renderAgentState, runSyncAgent, syncRuntimeCli, type AgentRun, type ServiceDeps,
} from "./sync-agent.ts";
import { FolderHub, type HubRecord, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { runPush } from "./sync-runtime.ts";
import { writeSyncSettings } from "./sync-state.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });
type Device = { name: string; home: string; ledger: Ledger; identity: Identity };

function world(t: test.TestContext, prefix: string, names: string[]) {
  const root = mkdtempSync(join(tmpdir(), `og-sync-agent-${prefix}-`));
  t.after(() => rmTree(root));
  const folder = new FolderHub(join(root, "hub"));
  const devices: Device[] = names.map((name) => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    const identity = initIdentity(home, ledger, name);
    addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
    writeSyncSettings(home, { deviceName: name, hubs: [folder.address], epoch: 1 }, ledger);
    return { name, home, ledger, identity };
  });
  t.after(() => devices.forEach((d) => d.ledger.close()));
  for (const target of devices) for (const peer of devices) if (target !== peer) addMember(target.ledger, { name: peer.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  return { root, folder, devices, keys: keys(randomBytes(32)) };
}

/**
 * The server hub's long-poll, faked over a folder: a version that moves on
 * every put; `watch` answers at once for a null or stale cursor (W2a's
 * contract), otherwise when the version moves or the timeout passes.
 */
class WatchHub implements SyncHub {
  readonly address: string;
  version = 0;
  watches = 0;
  private readonly inner: FolderHub;
  private waiters: Array<() => void> = [];
  constructor(inner: FolderHub) { this.inner = inner; this.address = `${inner.address}#watch`; }
  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    await this.inner.put(device, seq, blob);
    this.version++;
    const woken = this.waiters;
    this.waiters = [];
    woken.forEach((wake) => wake());
  }
  heads(): Promise<Record<string, number>> { return this.inner.heads(); }
  get(device: string, after: number): Promise<HubRecord[]> { return this.inner.get(device, after); }
  list(device: string): Promise<number[]> { return this.inner.list(device); }
  pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> { return this.inner.pairPut(token, name, blob); }
  pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> { return this.inner.pairGet(token, name); }
  watch(cursor: string | null, timeoutMs: number): Promise<{ cursor: string; changed: boolean }> {
    this.watches++;
    if (cursor !== String(this.version)) return Promise.resolve({ cursor: String(this.version), changed: true });
    return new Promise((resolve) => {
      const wake = () => { clearTimeout(timer); resolve({ cursor: String(this.version), changed: true }); };
      const timer = setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== wake); resolve({ cursor: String(this.version), changed: false }); }, timeoutMs);
      timer.unref();
      this.waiters.push(wake);
    });
  }
}

const note = (d: Device, content: string) => new NoteStore(d.ledger).add({ kind: "decision", content, sessionId: `${d.name}-work` });
const has = (d: Device, content: string): boolean => d.ledger.database.prepare("SELECT 1 FROM notes WHERE content = ?").get(content) !== undefined;
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await new Promise((done) => setTimeout(done, 2)); }
  return check();
}
const pct = (values: number[], p: number): number => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!; };

test("story 3: a decision recorded on A is applied on B by B's agent within seconds (watch hub, ≥ 20 changes)", async (t) => {
  const { folder, devices: [a, b], keys: k } = world(t, "story3", ["pc-a", "pc-b"]);
  const hub = new WatchHub(folder);
  const stop = new AbortController();
  const runs: AgentRun[] = [];
  // A poll far beyond the test: every pull below is woken by watch, not by the timer.
  const agent = runSyncAgent({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k, signal: stop.signal, pollMs: 10 * 60_000, onRun: (run) => runs.push(run) });
  await until(() => runs.length >= 1, 2000);
  const decide = async (i: number): Promise<number> => {
    const started = performance.now();
    note(a!, `decision ${i}: keep the hub dumb`);
    // A's Stop: the push the hook's detached process runs.
    await runPush({ home: a!.home, ledger: a!.ledger, hubs: [hub], keys: k });
    assert.equal(await until(() => has(b!, `decision ${i}: keep the hub dumb`), 10_000), true, `decision ${i} reached B`);
    return performance.now() - started;
  };
  // Decisions a turn apart (≥ 0.6 s), then back to back — the worst case for the agent's 500 ms run gap.
  const spaced: number[] = [];
  for (let i = 0; i < 20; i++) { spaced.push(await decide(i)); await new Promise((done) => setTimeout(done, 600)); }
  const burst: number[] = [];
  for (let i = 20; i < 30; i++) burst.push(await decide(i));
  stop.abort();
  await agent;
  const summary = (values: number[]) => ({ changes: values.length, p50: Math.round(pct(values, 50)), p95: Math.round(pct(values, 95)), max: Math.round(Math.max(...values)) });
  const report = { spaced: summary(spaced), backToBack: summary(burst), agentRuns: runs.length, pollRuns: runs.filter((r) => r.reason === "poll").length };
  t.diagnostic(JSON.stringify(report));
  assert.ok(report.spaced.p95 <= 5000 && report.backToBack.p95 <= 5000, JSON.stringify(report));
  assert.equal(report.pollRuns, 0, "every pull was woken by watch");
});

test("the agent polls a hub without watch at its interval", async (t) => {
  const { folder, devices: [a, b], keys: k } = world(t, "poll", ["dev-a", "dev-b"]);
  const stop = new AbortController();
  const runs: AgentRun[] = [];
  const agent = runSyncAgent({ home: b!.home, ledger: b!.ledger, hubs: [folder], keys: k, signal: stop.signal, pollMs: 100, onRun: (run) => runs.push(run) });
  note(a!, "polled across");
  await runPush({ home: a!.home, ledger: a!.ledger, hubs: [folder], keys: k });
  assert.equal(await until(() => has(b!, "polled across"), 3000), true);
  stop.abort();
  await agent;
  assert.ok(runs.some((r) => r.reason === "poll"));
});

test("the agent backs off while every hub is down, and recovers", async (t) => {
  const { folder, devices: [b], keys: k } = world(t, "backoff", ["dev-b"]);
  let up = false;
  const flaky: SyncHub = {
    address: folder.address,
    put: (d, s, blob) => up ? folder.put(d, s, blob) : Promise.reject(new Error("ECONNREFUSED")),
    heads: () => up ? folder.heads() : Promise.reject(new Error("ECONNREFUSED")),
    get: (d, after) => up ? folder.get(d, after) : Promise.reject(new Error("ECONNREFUSED")),
    list: (d) => up ? folder.list(d) : Promise.reject(new Error("ECONNREFUSED")),
    pairPut: () => Promise.reject(new Error("no")), pairGet: () => Promise.reject(new Error("no")),
  };
  const stop = new AbortController();
  const at: number[] = [];
  const runs: AgentRun[] = [];
  const agent = runSyncAgent({ home: b!.home, ledger: b!.ledger, hubs: [flaky], keys: k, signal: stop.signal, pollMs: 60_000, baseBackoffMs: 40, maxBackoffMs: 160, onRun: (run) => { at.push(performance.now()); runs.push(run); if (runs.length === 5) up = true; } });
  await until(() => runs.length >= 6, 5000);
  stop.abort();
  await agent;
  const gaps = at.slice(1, 6).map((v, i) => Math.round(v - at[i]!));
  t.diagnostic(JSON.stringify({ gaps }));
  // 40, 80, 160, 160 between the failing runs, then the recovering run.
  assert.ok(gaps[0]! >= 35 && gaps[1]! >= 75 && gaps[2]! >= 150 && gaps[3]! >= 150, `gaps ${gaps.join(", ")}`);
  assert.ok(gaps[3]! < 1000, "the backoff is capped");
  assert.equal(runs[5]?.result?.problems.length, 0, "the hub is back and the run is clean");
});

test("the agent stops promptly on abort, even while a watch is held", async (t) => {
  const { folder, devices: [b], keys: k } = world(t, "abort", ["dev-b"]);
  const hub = new WatchHub(folder);
  const stop = new AbortController();
  const runs: AgentRun[] = [];
  const agent = runSyncAgent({ home: b!.home, ledger: b!.ledger, hubs: [hub], keys: k, signal: stop.signal, pollMs: 60_000, watchMs: 60_000, onRun: (run) => runs.push(run) });
  await until(() => runs.length >= 1 && hub.watches >= 2, 2000);
  const started = performance.now();
  stop.abort();
  await agent;
  assert.ok(performance.now() - started < 200);
});

test("a hub that answers every watch at once cannot spin the agent", async (t) => {
  const { folder, devices: [b], keys: k } = world(t, "flood", ["dev-b"]);
  for (const changed of [true, false]) {
    let watches = 0;
    const flood: SyncHub = { ...readOnlyOf(folder), watch: async () => { watches++; return { cursor: String(watches), changed }; } };
    const stop = new AbortController();
    const runs: AgentRun[] = [];
    const agent = runSyncAgent({ home: b!.home, ledger: b!.ledger, hubs: [flood], keys: k, signal: stop.signal, pollMs: 60_000, onRun: (run) => runs.push(run) });
    await new Promise((done) => setTimeout(done, 1200));
    stop.abort();
    await agent;
    t.diagnostic(JSON.stringify({ changed, runs: runs.length, watches }));
    // 1.2 s: one start run + at most one run per 500 ms; at most four watches a second (+ the priming one).
    assert.ok(runs.length <= (changed ? 4 : 1), `runs ${runs.length}`);
    assert.ok(watches <= 7, `watches ${watches}`);
  }
});

function readOnlyOf(hub: FolderHub): SyncHub {
  return { address: hub.address, put: (d, s, b) => hub.put(d, s, b), heads: () => hub.heads(), get: (d, a) => hub.get(d, a), list: (d) => hub.list(d), pairPut: (x, n, b) => hub.pairPut(x, n, b), pairGet: (x, n) => hub.pairGet(x, n) };
}

test("one agent per home: a live holder keeps the slot; a dead or pre-boot one is replaced", (t) => {
  const home = mkdtempSync(join(tmpdir(), "og-sync-agent-slot-"));
  t.after(() => rmTree(home));
  const first = acquireAgent(home);
  assert.equal(first?.pid, process.pid);
  // Another live process holds it.
  writeFileSync(agentPath(home), JSON.stringify({ pid: process.ppid, startedAt: Date.now(), beat: Date.now() }));
  assert.equal(acquireAgent(home), null);
  // A pid that no longer exists.
  writeFileSync(agentPath(home), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: Date.now(), beat: Date.now() }));
  assert.equal(acquireAgent(home)?.pid, process.pid);
  // A live pid, but recorded before this boot: reused, not us.
  assert.equal(agentAlive({ pid: process.ppid, startedAt: 1000, beat: 1000 }, { bootedAt: 10_000_000 }), false);
  assert.equal(agentAlive({ pid: process.ppid, startedAt: Date.now(), beat: Date.now() }), true);
  releaseAgent(home);
  assert.equal(existsSync(agentPath(home)), false);
});

test("agent settings: pollSeconds from sync.json, bounded, else 60 s", (t) => {
  const home = mkdtempSync(join(tmpdir(), "og-sync-agent-settings-"));
  t.after(() => rmTree(home));
  assert.equal(readAgentSettings(home).pollMs, 60_000);
  const write = (agent: unknown) => writeFileSync(join(home, "sync.json"), JSON.stringify({ deviceName: "x", hubs: ["folder:/x"], epoch: 1, agent }));
  write({ pollSeconds: 15 });
  assert.equal(readAgentSettings(home).pollMs, 15_000);
  for (const bad of [{ pollSeconds: 1 }, { pollSeconds: 99_999 }, { pollSeconds: "15" }, { pollSeconds: 2.5 }, null]) {
    write(bad);
    assert.equal(readAgentSettings(home).pollMs, 60_000, JSON.stringify(bad));
  }
});

// ── the OS service: plans and calls only, never a real service manager ─────

function fakeService(fail: (argv: string[]) => boolean = () => false) {
  const calls: string[][] = [];
  const files = new Map<string, string | Buffer>();
  const deps: ServiceDeps = {
    exec: (argv) => { calls.push(argv); if (fail(argv)) throw new Error(`${argv[0]} failed`); },
    write: (path, content) => { files.set(path, content); },
    remove: (path) => { files.delete(path); },
    exists: (path) => files.has(path),
  };
  return { calls, files, deps };
}
const env = { userHome: "/Users/alice", opengateHome: "/Users/alice/.opengate", node: "/opt/node/bin/node", script: "/opt/og/dist/cli.js", uid: 501 };

test("macOS: a KeepAlive launchd agent running `sync agent`, OPENGATE_HOME carried, bootstrap after a tolerated bootout", () => {
  const plan = planAgentService("darwin", { ...env, envHome: "/Users/alice/.og-alt" });
  assert.equal(plan.path, "/Users/alice/Library/LaunchAgents/com.opengate.sync-agent.plist");
  const text = String(plan.content);
  assert.match(text, /<string>\/opt\/node\/bin\/node<\/string>\s*<string>\/opt\/og\/dist\/cli\.js<\/string>\s*<string>sync<\/string>\s*<string>agent<\/string>/);
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.match(text, /<key>OPENGATE_HOME<\/key>\s*<string>\/Users\/alice\/\.og-alt<\/string>/);
  assert.doesNotMatch(String(planAgentService("darwin", env).content), /OPENGATE_HOME/);
  assert.doesNotMatch(text, /OPENGATE_SYNC_KEY/, "no secret is ever written into a service file");
  const svc = fakeService((argv) => argv[1] === "bootout");
  installAgentService(plan, svc.deps);
  assert.deepEqual(svc.calls, [["launchctl", "bootout", "gui/501", plan.path], ["launchctl", "bootstrap", "gui/501", plan.path]]);
  assert.equal(svc.files.has(plan.path), true);
  removeAgentService(plan, svc.deps);
  assert.equal(svc.files.has(plan.path), false);
});

test("Linux: a systemd user unit, quoted for spaces and specifiers, enabled --now", () => {
  const plan = planAgentService("linux", { ...env, userHome: "/home/alice", node: "/opt/my node/bin/node", script: "/opt/og 100%/cli.js", envHome: "/home/alice/.og" });
  assert.equal(plan.path, "/home/alice/.config/systemd/user/opengate-sync-agent.service");
  const text = String(plan.content);
  assert.match(text, /^ExecStart="\/opt\/my node\/bin\/node" "\/opt\/og 100%%\/cli\.js" "sync" "agent"$/m);
  assert.match(text, /^Environment="OPENGATE_HOME=\/home\/alice\/\.og"$/m);
  assert.match(text, /^Restart=always$/m);
  const svc = fakeService();
  installAgentService(plan, svc.deps);
  assert.deepEqual(svc.calls, [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", "opengate-sync-agent.service"]]);
  assert.match(plan.note ?? "", /enable-linger/);
});

test("Windows: a Task Scheduler XML (UTF-16, battery-proof, no time limit), hidden PowerShell, created then run", () => {
  const plan = planAgentService("win32", { ...env, userHome: "C:\\Users\\alice", opengateHome: "C:\\Users\\alice\\.opengate", node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@sudoemru\\open-gate\\dist\\cli.js" });
  const bytes = plan.content as Buffer;
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  const text = bytes.subarray(2).toString("utf16le");
  assert.match(text, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(text, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(text, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(text, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(text, /-WindowStyle Hidden/);
  assert.match(text, /&amp; 'C:\\Program Files\\nodejs\\node\.exe' 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@sudoemru\\open-gate\\dist\\cli\.js' 'sync' 'agent'/);
  const svc = fakeService();
  installAgentService(plan, svc.deps);
  assert.deepEqual(svc.calls, [["schtasks", "/Create", "/TN", "opengate-sync-agent", "/XML", plan.path, "/F"], ["schtasks", "/Run", "/TN", "opengate-sync-agent"]]);
  svc.calls.length = 0;
  removeAgentService(plan, svc.deps);
  assert.deepEqual(svc.calls.map((c) => c[1]), ["/End", "/Delete"]);
});

test("a failing install command surfaces; status reads the service and the agent record", (t) => {
  const home = mkdtempSync(join(tmpdir(), "og-sync-agent-state-"));
  t.after(() => rmTree(home));
  const plan = planAgentService("linux", { ...env, opengateHome: home });
  assert.throws(() => installAgentService(plan, fakeService(() => true).deps), /systemctl failed/);
  const svc = fakeService();
  installAgentService(plan, svc.deps);
  mkdirSync(join(home, "sync"), { recursive: true });
  const now = Date.now();
  writeFileSync(agentPath(home), JSON.stringify({ pid: process.pid, startedAt: now - 120_000, beat: now - 3000, lastRun: { at: now - 3000, ms: 41, reason: "watch", pushed: 0, pulled: 1, applied: 2, problems: 0 } }));
  const state = agentServiceState(plan, home, svc.deps);
  assert.deepEqual([state.written, state.loaded, state.running], [true, true, true]);
  const text = renderAgentState(state, now);
  assert.match(text, /service  installed · loaded/);
  assert.match(text, /agent    running \(pid \d+/);
  assert.match(text, /last run 3 s ago \(watch, 41 ms\): 0 pushed, 1 pulled, 2 applied/);
  assert.match(renderAgentState({ written: false, loaded: false, running: false, agent: null }), /not installed[\s\S]*not running/);
});

test("sync agent install|status|remove through the CLI body, with a fake service manager", async (t) => {
  const { devices: [a] } = world(t, "cli", ["dev-a"]);
  const svc = fakeService((argv) => argv[1] === "bootout");
  const lines: string[] = [];
  const io = { home: a!.home, ledger: a!.ledger, service: svc.deps, platform: "darwin" as NodeJS.Platform, log: (l: string) => lines.push(l), error: (l: string) => lines.push(`ERR ${l}`) };
  assert.equal(await syncRuntimeCli(["agent", "install"], io), 0);
  assert.equal([...svc.files.keys()].some((p) => p.endsWith("com.opengate.sync-agent.plist")), true);
  assert.equal(existsSync(join(a!.home, "logs")), true);
  assert.equal(await syncRuntimeCli(["agent", "status"], io), 0);
  assert.ok(lines.some((l) => /service  installed/.test(l)));
  assert.ok(lines.some((l) => /^hub .*reachable \d+ ms · lag 0/.test(l)));
  assert.equal(await syncRuntimeCli(["agent", "remove"], io), 0);
  assert.equal(svc.files.size, 0);
  assert.equal(await syncRuntimeCli(["agent", "frobnicate"], io), 2);
  assert.equal(await syncRuntimeCli(["agent", "install"], { ...io, platform: "aix" as NodeJS.Platform }), 1);
  const receipts = a!.ledger.database.prepare("SELECT event_type FROM events WHERE event_type LIKE 'SyncAgentService%' ORDER BY id").all() as Array<{ event_type: string }>;
  assert.deepEqual(receipts.map((r) => r.event_type), ["SyncAgentServiceInstalled", "SyncAgentServiceRemoved"]);
  assert.equal(readFileSync(join(a!.home, "sync.json"), "utf8").includes("deviceName"), true);
});
