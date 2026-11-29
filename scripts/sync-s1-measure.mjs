// Sync S1 runtime, measured in real processes (docs/plans/notes/sync-w3.md).
//
//   node scripts/sync-s1-measure.mjs [--n 40]
//
// Temp homes only: OPENGATE_HOME per device, a folder hub, the sync key from
// OPENGATE_SYNC_KEY. PATH is emptied for every child so the key store finds no
// `security`/`secret-tool` and never touches the OS keychain.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Ledger } from "../src/ledger.ts";
import { NoteStore } from "../src/notes.ts";
import { MemoryStore } from "../src/memory.ts";
import { FolderHub } from "../src/sync-hub.ts";
import { requestPush } from "../src/sync-runtime.ts";
import { writeSyncSettings } from "../src/sync-state.ts";
import { addMember, initIdentity } from "../src/team.ts";

const N = Number(process.argv[process.argv.indexOf("--n") + 1]) || 40;
const cli = resolve(import.meta.dirname, "..", "src", "cli.ts");
const root = mkdtempSync(join(tmpdir(), "og-s1-measure-"));
const emptyPath = join(root, "empty-path");
mkdirSync(emptyPath);
const key = randomBytes(32).toString("hex");
const hub = new FolderHub(join(root, "hub"));

const pct = (values, p) => { const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };
const stats = (values) => ({ n: values.length, p50: +pct(values, 50).toFixed(1), p95: +pct(values, 95).toFixed(1), max: +Math.max(...values).toFixed(1) });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function makeDevice(name, synced = true) {
  const home = join(root, name);
  const ledger = new Ledger(join(home, "ledger.db"));
  const identity = initIdentity(home, ledger, name);
  addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
  if (synced) writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
  const source = ledger.append({ agent: "measure", sessionId: `${name}-work`, eventType: "PostToolUse", cwd: "/repo", payload: { ok: true } }).id;
  return { name, home, ledger, identity, source, fp: identity.fingerprint.replaceAll(":", "").slice(0, 8) };
}
const envFor = (home) => ({ OPENGATE_HOME: home, OPENGATE_SYNC_KEY: key, PATH: emptyPath, HOME: process.env.HOME ?? root });
function run(home, args, stdin) {
  const started = performance.now();
  const out = spawnSync(process.execPath, [cli, ...args], { input: stdin, env: envFor(home), encoding: "utf8" });
  return { ms: performance.now() - started, status: out.status, stdout: out.stdout, stderr: out.stderr };
}
async function untilHead(device, seq, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (((await hub.heads())[device.fp] ?? 0) >= seq) return true; await sleep(5); }
  return false;
}

const a = makeDevice("pc-a");
const b = makeDevice("pc-b");
const c = makeDevice("pc-c");
const plain = makeDevice("no-sync", false);
for (const target of [a, b, c]) for (const peer of [a, b, c]) if (target !== peer) addMember(target.ledger, { name: peer.name, publicKey: peer.identity.publicKey, roles: ["device"] });

// 1. The Stop hook's added cost, in the hook's own process: requestPush with the real detached spawn.
//    2. Delivery: from the request to the record on the hub (node start + key + push), per turn.
process.env.OPENGATE_HOME = c.home;
process.env.OPENGATE_SYNC_KEY = key;
process.env.PATH = emptyPath;
const hookMs = [];
const deliveryMs = [];
for (let i = 1; i <= N; i++) {
  new NoteStore(c.ledger).add({ kind: "decision", content: `turn ${i} decided something`, sessionId: "pc-c-work" });
  const started = performance.now();
  const asked = requestPush(c.home, { command: process.execPath, args: [cli, "sync", "push", "--quiet"] });
  hookMs.push(asked.ms);
  if (!asked.requested) throw new Error(`push not requested: ${asked.error}`);
  if (!await untilHead(c, i)) throw new Error(`turn ${i} never reached the hub`);
  deliveryMs.push(performance.now() - started);
}

// 3. The whole closeout process, with and without sync configured (context: node start dominates).
const stopInput = JSON.stringify({ session_id: "measure-stop", stop_hook_active: true });
const withSync = [];
const without = [];
for (let i = 0; i < 15; i++) {
  without.push(run(plain.home, ["closeout"], stopInput).ms);
  const one = run(c.home, ["closeout"], stopInput);
  if (one.status !== 0) throw new Error(`closeout exited ${one.status}: ${one.stderr}`);
  withSync.push(one.ms);
}
await sleep(1500); // let the last detached pushes finish before C goes "off"

// 4. Story 2 in real processes: C's three last turns end in a Stop; C is off; A starts a session.
for (const [i, content] of ["the staging db is on port 5433", "use node:sqlite", "next: wire the agent service"].entries()) {
  if (i === 0) new MemoryStore(c.ledger).add({ kind: "fact", content, scope: "/repo", confidence: 1, sourceEventIds: [c.source] });
  else new NoteStore(c.ledger).add({ kind: "decision", content, sessionId: "pc-c-work" });
  const before = (await hub.heads())[c.fp] ?? 0;
  if (run(c.home, ["closeout"], stopInput).status !== 0) throw new Error("closeout failed");
  if (!await untilHead(c, before + 1)) throw new Error(`story 2 turn ${i} never reached the hub`);
}
const startInput = JSON.stringify({ source: "startup", cwd: "/repo", session_id: "measure-start" });
const startA = run(a.home, ["session-hint"], startInput);
const aLedger = new Ledger(join(a.home, "ledger.db"));
const receipt = aLedger.database.prepare("SELECT payload FROM events WHERE event_type = 'SyncStartPull' ORDER BY id DESC LIMIT 1").get();
const story2 = {
  fact: new MemoryStore(aLedger).current().some((f) => f.content === "the staging db is on port 5433"),
  notes: ["use node:sqlite", "next: wire the agent service", `turn ${N} decided something`].every((content) => aLedger.database.prepare("SELECT 1 FROM notes WHERE content = ?").get(content)),
  bHasNothing: !b.ledger.database.prepare("SELECT 1 FROM notes LIMIT 1").get(),
};
aLedger.close();

// 5. Session start, whole process: B pulls everything C ever pushed (cold), then an idle start, then no sync at all.
const cold = run(b.home, ["session-hint"], startInput);
const bLedger = new Ledger(join(b.home, "ledger.db"));
const coldReceipt = bLedger.database.prepare("SELECT payload FROM events WHERE event_type = 'SyncStartPull' ORDER BY id DESC LIMIT 1").get();
bLedger.close();
const idle = [];
const noSync = [];
for (let i = 0; i < 10; i++) { idle.push(run(b.home, ["session-hint"], startInput).ms); noSync.push(run(plain.home, ["session-hint"], startInput).ms); }

console.log(JSON.stringify({
  turns: N,
  stopHookAddedMs: stats(hookMs),
  stopToHubMs: stats(deliveryMs),
  closeoutProcessMs: { withSync: stats(withSync), withoutSync: stats(without) },
  story2ProcessLevel: { ...story2, startPullReceipt: receipt ? JSON.parse(receipt.payload) : null, sessionHintMs: Math.round(startA.ms), printed: startA.stdout.trim().length > 0 },
  sessionStart: {
    coldPullOfAllRecords: { processMs: Math.round(cold.ms), receipt: coldReceipt ? JSON.parse(coldReceipt.payload) : null },
    idleWithSync: stats(idle),
    noSync: stats(noSync),
  },
}, null, 2));

for (const d of [a, b, c, plain]) d.ledger.close();
rmSync(root, { recursive: true, force: true });
