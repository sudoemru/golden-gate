import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { loadPolicyFile, policyPath } from "./policy.ts";
import { indexPending, search } from "./search.ts";
import { syncNow, type SyncProblem } from "./sync-engine.ts";
import { FolderHub, type SyncHub } from "./sync-hub.ts";
import { policyNotice, syncedPolicyChange } from "./sync-layers.ts";
import { projectionHash, projectionOfText } from "./sync-policy.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { sealRecord } from "./sync-record.ts";
import { deviceOrigins } from "./sync-search.ts";
import { readSyncState, writeSyncSettings } from "./sync-state.ts";
import { addMember, initIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const keys = (key: Buffer): SyncKeyStore => ({ get: () => key, set: () => undefined, description: "test" });
const fp8 = (identity: Identity): string => identity.fingerprint.replaceAll(":", "").slice(0, 8);
type Device = { name: string; home: string; ledger: Ledger; identity: Identity };

function world(t: test.TestContext, prefix: string, names: string[], extra: Record<string, Record<string, unknown>> = {}) {
  const root = mkdtempSync(join(tmpdir(), `og-layers-${prefix}-`));
  t.after(() => rmTree(root));
  const hub = new FolderHub(join(root, "hub"));
  const devices: Device[] = names.map((name) => {
    const home = join(root, name);
    const ledger = new Ledger(join(home, "ledger.db"));
    const identity = initIdentity(home, ledger, name);
    addMember(ledger, { name, publicKey: identity.publicKey, roles: ["contributor", "curator", "device"] });
    writeSyncSettings(home, { deviceName: name, hubs: [hub.address], epoch: 1 }, ledger);
    if (extra[name]) {
      const path = join(home, "sync.json");
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...extra[name] }));
    }
    return { name, home, ledger, identity };
  });
  t.after(() => devices.forEach((d) => d.ledger.close()));
  for (const target of devices) for (const peer of devices) {
    if (target !== peer) addMember(target.ledger, { name: peer.identity.name, publicKey: peer.identity.publicKey, roles: ["device"] });
  }
  const secret = randomBytes(32);
  const sent: string[] = [];
  const sync = (d: Device, hubs: SyncHub[] = [hub]) => syncNow({ home: d.home, ledger: d.ledger, hubs, keys: keys(secret), layers: { notify: async (text) => { sent.push(`${d.name}: ${text}`); } } });
  return { root, hub, devices, secret, sync, sent };
}

const writePolicy = (d: Device, policy: unknown, mtime?: Date) => {
  writeFileSync(policyPath(d.home), JSON.stringify(policy, null, 2));
  if (mtime) utimesSync(policyPath(d.home), mtime, mtime);
};
const readPolicy = (d: Device) => JSON.parse(readFileSync(policyPath(d.home), "utf8")) as Record<string, unknown>;
const events = (d: Device, type: string) => d.ledger.scanAll().filter((e) => e.eventType === type).map((e) => ({ ...e, body: JSON.parse(e.payload ?? "null") as Record<string, unknown> }));
const kinds = (r: { problems: SyncProblem[] }) => r.problems.map((p) => p.kind);
const deny = (command: string, reason: string) => ({ tool: "Bash", argMatches: { command }, action: "deny", reason });
const strict = { version: 1, default: "ask", rules: [deny("rm -rf", "no rm"), deny("git push --force", "no force push"), deny("curl .*\\| *sh", "no pipe to shell")] };

test("a loosening on B is applied on A, named at A's next session start and sent to Telegram", async (t) => {
  const { devices: [a, b], sync, sent } = world(t, "loosen", ["laptop", "desktop"]);
  writePolicy(a!, { ...strict, lanes: { codex: ["/opt/a/codex"] } }, new Date(Date.now() - 3_600_000));
  await sync(a!); // first run: A publishes its policy
  await sync(b!); // B adopts it
  assert.deepEqual(readPolicy(b!).rules, strict.rules);
  assert.equal(readPolicy(b!).lanes, undefined, "a lane names a binary of A; it never travels");

  // On B the operator removes two rules and moves the default to allow.
  writePolicy(b!, { version: 1, default: "allow", rules: [strict.rules[0]] });
  const pushed = await sync(b!);
  assert.equal(pushed.problems.length, 0);
  const result = await sync(a!);
  assert.deepEqual(kinds(result), []);
  const applied = readPolicy(a!);
  assert.equal(applied.default, "allow");
  assert.deepEqual(applied.rules, [strict.rules[0]]);
  assert.deepEqual(applied.lanes, { codex: ["/opt/a/codex"] }, "A keeps its own lanes");
  const receipt = events(a!, "PolicySyncApplied").at(-1)!;
  assert.deepEqual(receipt.body.loosened, ["default ask → allow", "2 rules removed"]);
  assert.equal(receipt.body.from, "desktop");
  const backup = readdirSync(a!.home).find((name) => name.startsWith("policy.json.bak-sync-"))!;
  assert.deepEqual(JSON.parse(readFileSync(join(a!.home, backup), "utf8")).rules, strict.rules, "the replaced file is kept");

  // Telegram (fake sender): A's sync sent it, B (the origin) did not.
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^laptop: .*policy loosened by desktop: default ask → allow, 2 rules removed/);
  assert.equal(events(a!, "PolicyLooseningSent").at(-1)!.body.ok, true);

  // Named once at the next session start, by the real hook process.
  const hint = (source: string) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "session-hint"], {
    input: JSON.stringify({ source, cwd: a!.home, session_id: `s-${source}` }), env: { ...process.env, OPENGATE_HOME: a!.home }, encoding: "utf8",
  });
  const first = hint("startup");
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout) as { hookSpecificOutput: { additionalContext: string }; systemMessage?: string };
  assert.match(out.hookSpecificOutput.additionalContext, /Policy loosened by desktop .*: default ask → allow, 2 rules removed/);
  assert.match(out.systemMessage ?? "", /Policy loosened by desktop/);
  const second = hint("startup");
  assert.doesNotMatch(second.stdout, /Policy loosened/, "named once, not at every start");

  // The origin device names its own loosening too ("every device").
  assert.match(policyNotice(b!.ledger, b!.home, "s-b") ?? "", /Policy loosened on this device \(desktop\)/);

  // gate replay --policy synced compares before and after on this device's own calls.
  const change = syncedPolicyChange(a!.ledger, a!.home)!;
  assert.equal(change.from, "desktop");
  assert.equal(change.before.default, "ask");
  assert.equal(change.after.default, "allow");
  a!.ledger.append({ agent: "claude-code", sessionId: "w", eventType: "GateDecision", toolName: "Bash", cwd: "/p", payload: { decision: "deny", summary: "Bash: git push --force origin main" } });
  const replay = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "gate", "replay", "--policy", "synced", "--json"], { env: { ...process.env, OPENGATE_HOME: a!.home }, encoding: "utf8", cwd: a!.home });
  assert.equal(replay.status, 0, replay.stderr);
  const report = JSON.parse(replay.stdout) as { calls: number; loosened: number; synced: { from: string } };
  assert.equal(report.synced.from, "desktop");
  assert.equal(report.calls, 1);
  assert.equal(report.loosened, 1, "the force push the old policy denied is looser after the synced change");
});

test("a tightening is applied quietly, with a receipt", async (t) => {
  const { devices: [a, b], sync, sent } = world(t, "tighten", ["laptop", "desktop"]);
  writePolicy(a!, strict, new Date(Date.now() - 3_600_000));
  await sync(a!);
  await sync(b!);
  writePolicy(b!, { ...strict, default: "deny", rules: [...strict.rules, deny("sudo", "no sudo")] });
  await sync(b!);
  await sync(a!);
  assert.equal(readPolicy(a!).default, "deny");
  const receipt = events(a!, "PolicySyncApplied").at(-1)!;
  assert.deepEqual(receipt.body.loosened, []);
  assert.deepEqual(receipt.body.tightened, ["default ask → deny", "1 rule added"]);
  assert.deepEqual(sent, []);
  assert.equal(policyNotice(a!.ledger, a!.home, "s"), null);
});

test("a broken policy op is refused and the old file stays; the device's log keeps flowing", async (t) => {
  const { hub, devices: [a, b], secret, sync } = world(t, "broken", ["laptop", "desktop"]);
  writePolicy(a!, strict);
  await sync(a!); // baseline + publish
  const before = readFileSync(policyPath(a!.home), "utf8");
  const bad = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "allow", argMatches: { command: "([" } }] };
  const at = new Date(Date.now() + 60_000).toISOString();
  const op = { type: "PolicyChanged", hash: projectionHash(bad as never), base: null, at, policy: bad, changes: { loosened: [], tightened: [], other: [] } };
  const id = fp8(b!.identity);
  await hub.put(id, 1, Buffer.from(JSON.stringify(sealRecord({ device: id, seq: 1, prev: null, epoch: 1, layer: "policy" }, { ops: [op], events: [] }, secret, b!.identity.privateKey))));
  const result = await sync(a!);
  assert.deepEqual(kinds(result), ["refused"]);
  assert.equal(readFileSync(policyPath(a!.home), "utf8"), before, "the old file stays");
  assert.match(String(events(a!, "PolicySyncRefused").at(-1)!.body.reason), /does not compile/);
  assert.equal(readSyncState(a!.home).applied[id]?.seq, 1, "the record is consumed, not a wall in front of the device's later records");
  // And a wrong hash is refused the same way.
  const lying = { ...op, policy: { version: 1, default: "deny", rules: [] } };
  const prev = (await import("./sync-record.ts")).recordHash(JSON.parse(readFileSync(join(hub.address.replace(/^folder:/, ""), id, "1.ogr"), "utf8")));
  await hub.put(id, 2, Buffer.from(JSON.stringify(sealRecord({ device: id, seq: 2, prev, epoch: 1, layer: "policy" }, { ops: [lying], events: [] }, secret, b!.identity.privateKey))));
  assert.deepEqual(kinds(await sync(a!)), ["refused"]);
  assert.match(String(events(a!, "PolicySyncRefused").at(-1)!.body.reason), /hash/);
  assert.equal(readFileSync(policyPath(a!.home), "utf8"), before);
});

test("a device with sync.policy \"local\" neither applies nor publishes policy", async (t) => {
  const { devices: [a, b], sync } = world(t, "optout", ["laptop", "desktop"], { desktop: { policy: "local" } });
  writePolicy(a!, strict);
  await sync(a!);
  writePolicy(b!, { version: 1, default: "allow", rules: [] });
  await sync(b!);
  assert.deepEqual(readPolicy(b!).rules, [], "B keeps its own file");
  assert.equal(events(b!, "PolicySyncIgnored").length, 1);
  writePolicy(b!, { version: 1, default: "allow", rules: [{ tool: "*", action: "allow" }] });
  await sync(b!);
  await sync(a!);
  assert.deepEqual(readPolicy(a!).rules, strict.rules, "nothing from B reached A");
  assert.equal(events(b!, "PolicyChangePublished").length, 0);
});

test("concurrent policy edits converge on the same winner (last by origin time, then device)", async (t) => {
  const { devices: [a, b, c], sync } = world(t, "converge", ["dev-a", "dev-b", "dev-c"]);
  writePolicy(a!, strict, new Date(Date.now() - 7_200_000));
  await sync(a!);
  await sync(b!);
  await sync(c!);
  const early = new Date(Date.now() - 600_000);
  const late = new Date(Date.now() - 300_000);
  writePolicy(a!, { ...strict, default: "deny" }, late);
  writePolicy(b!, { ...strict, default: "allow" }, early);
  await sync(b!);
  await sync(a!);
  await sync(b!);
  await sync(c!);
  for (const d of [a!, b!, c!]) assert.equal(readPolicy(d).default, "deny", `${d.name} converged`);
  const hashes = [a!, b!, c!].map((d) => projectionHash(projectionOfText(readFileSync(policyPath(d.home), "utf8"))!));
  assert.equal(new Set(hashes).size, 1);
  assert.equal(events(b!, "PolicySyncApplied").at(-1)!.body.from, "dev-a");
  assert.ok(events(a!, "PolicySyncSuperseded").length >= 1, "A received B's older edit and kept its own");
});

test("the ledger layer ships redacted, gzipped events; imports stay out of the local hash chain", async (t) => {
  const { hub, devices: [a, b], secret, sync } = world(t, "ledger", ["laptop", "desktop"], { laptop: { layers: { ledger: true } }, desktop: { layers: { ledger: true } } });
  await sync(a!); // the layer starts at enable time: nothing old is shipped
  const secretValue = `sk-ant-api03-${"x".repeat(40)}`;
  for (let i = 0; i < 300; i++) a!.ledger.append({ agent: "claude-code", sessionId: "work", eventType: "PostToolUse", toolName: "Bash", cwd: "/work/zebra", payload: { tool_input: { command: `deploy zebra-${i} --token ${secretValue}` }, tool_response: { stdout: "ok ".repeat(50) } } });
  const before = b!.ledger.verify();
  const chainRows = b!.ledger.lastId();
  await sync(a!);
  const hubFiles = readdirSync(join(hub.address.replace(/^folder:/, ""), fp8(a!.identity)));
  const ledgerRecords = hubFiles.map((f) => JSON.parse(readFileSync(join(hub.address.replace(/^folder:/, ""), fp8(a!.identity), f), "utf8"))).filter((r) => r.layer === "ledger");
  assert.equal(ledgerRecords.length, 1);
  assert.ok(Buffer.from(ledgerRecords[0].ciphertext, "base64").length < 300 * 150 / 4, "gzip shrank the batch");
  const result = await sync(b!);
  assert.deepEqual(kinds(result), []);
  const rows = b!.ledger.database.prepare("SELECT device_name, event_type, tool_name, payload FROM sync_foreign_events ORDER BY origin_id").all() as Array<{ device_name: string; event_type: string; tool_name: string; payload: string }>;
  assert.equal(rows.length, 300);
  assert.equal(rows[0]!.device_name, "laptop");
  assert.equal(rows.some((r) => r.payload.includes(secretValue)), false, "redacted before it left A");
  assert.match(rows[7]!.payload, /zebra-7/);
  // Not one imported event entered B's chain: one receipt for the whole batch.
  assert.equal(b!.ledger.verify().ok, before.ok);
  const added = b!.ledger.database.prepare("SELECT event_type FROM events WHERE id > ?").all(chainRows) as Array<{ event_type: string }>;
  assert.equal(added.filter((r) => r.event_type === "SyncLedgerImported").length, 1);
  assert.equal(added.filter((r) => r.event_type === "SyncEvent").length, 0);
  // Re-applying is a no-op.
  await sync(b!);
  assert.equal((b!.ledger.database.prepare("SELECT COUNT(*) AS n FROM sync_foreign_events").get() as { n: number }).n, 300);
  // A's own receipts never echo back as ledger events.
  await sync(a!);
  assert.equal(readdirSync(join(hub.address.replace(/^folder:/, ""), fp8(a!.identity))).length, hubFiles.length, "a quiet run ships nothing new");
  // A peer's redaction is never trusted: a genuine record carrying a raw secret is redacted again on import.
  const id = fp8(a!.identity);
  const state = readSyncState(a!.home);
  const raw = { ref: { device: id, id: 999_999 }, ts: new Date().toISOString(), agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { command: `echo ${secretValue}` }, cwd: null };
  await hub.put(id, state.ownSeq + 1, Buffer.from(JSON.stringify(sealRecord({ device: id, seq: state.ownSeq + 1, prev: state.ownPrev, epoch: 1, layer: "ledger" }, { ops: [], events: [raw] }, secret, a!.identity.privateKey))));
  await sync(b!);
  const stored = b!.ledger.database.prepare("SELECT payload FROM sync_foreign_events WHERE origin_id = 999999").get() as { payload: string };
  assert.equal(stored.payload.includes(secretValue), false);
});

test("search finds a fact and an event from another device, marked with its name; --this-device hides them", async (t) => {
  const { devices: [a, b], sync } = world(t, "search", ["laptop", "desktop"], { laptop: { layers: { ledger: true } }, desktop: { layers: { ledger: true } } });
  await sync(a!);
  const ev = a!.ledger.append({ agent: "claude-code", sessionId: "w", eventType: "PostToolUse", toolName: "Bash", cwd: "/work", payload: { tool_input: { command: "kubectl rollout restart quokka-api" } } });
  new MemoryStore(a!.ledger).add({ kind: "fact", content: "The quokka service deploys from the main branch", scope: "/work", confidence: 1, sourceEventIds: [ev.id] });
  new MemoryStore(b!.ledger).add({ kind: "fact", content: "Local quokka notes live in the wiki", scope: "/work", confidence: 1, sourceEventIds: [b!.ledger.append({ agent: "x", sessionId: "s", eventType: "PostToolUse", payload: {} }).id] });
  await sync(a!);
  await sync(b!);
  indexPending(b!.ledger.database, b!.ledger.key);
  const origins = deviceOrigins(b!.ledger);
  const hits = search(b!.ledger.database, "quokka", { origins, limit: 20 });
  const fact = hits.find((h) => h.kind === "memory" && /main branch/.test(h.snippet))!;
  assert.equal(fact.device, "laptop");
  const peerEvent = hits.find((h) => h.kind === "peer-event")!;
  assert.match(peerEvent.snippet, /rollout/);
  assert.equal(peerEvent.device, "laptop");
  const mine = hits.find((h) => h.kind === "memory" && /wiki/.test(h.snippet))!;
  assert.equal(mine.device, undefined);
  const local = search(b!.ledger.database, "quokka", { origins, limit: 20, thisDevice: true });
  assert.ok(local.length >= 1);
  assert.equal(local.some((h) => h.device !== undefined || h.kind === "peer-event"), false);
});

test("first runs: a device without a policy adopts its peer's; a device that opted in later is never overwritten by an older file", async (t) => {
  const { devices: [a, b], sync } = world(t, "first", ["laptop", "desktop"]);
  // Both have files before pairing; B's was edited later, so B's wins on both.
  writePolicy(a!, strict, new Date(Date.now() - 86_400_000));
  writePolicy(b!, { ...strict, default: "deny" }, new Date(Date.now() - 3_600_000));
  await sync(a!);
  await sync(b!);
  await sync(a!);
  assert.equal(readPolicy(a!).default, "deny");
  assert.equal(readPolicy(b!).default, "deny");
  assert.ok(existsSync(policyPath(a!.home)));
  // The gate reads what sync wrote.
  assert.equal(loadPolicyFile(policyPath(a!.home))!.default, "deny");
});
