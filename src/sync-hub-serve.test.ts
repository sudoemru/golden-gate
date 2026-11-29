import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { syncNow } from "./sync-engine.ts";
import { signRequest, type Signer } from "./sync-hub-auth.ts";
import { HttpHub } from "./sync-hub-http.ts";
import { runHubCommand, startHubServer, type HubLimits, type RunningHub } from "./sync-hub-serve.ts";
import { suggestedUrls } from "./sync-hub-serve.ts";
import { FolderHub, hubFromAddress } from "./sync-hub.ts";
import { beginPair, completePair, joinPair, type SyncKeyStore } from "./sync-pair.ts";
import { sealRecord } from "./sync-record.ts";
import { writeSyncSettings } from "./sync-state.ts";
import { addMember, initIdentity, loadIdentity, type Identity } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

function memoryKeys(initial?: Buffer): SyncKeyStore & { value?: Buffer } {
  return {
    value: initial,
    get() { return this.value; },
    set(value) { this.value = Buffer.from(value); },
    description: "test memory",
  };
}

const signer = (id: Identity): Signer => ({ publicKey: id.publicKey, privateKey: id.privateKey });
const fp8 = (id: { fingerprint: string }): string => id.fingerprint.replaceAll(":", "").slice(0, 8);
const quiet = { log: (_: string) => undefined, err: (_: string) => undefined };
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function scene(t: { after(fn: () => unknown): void }) {
  const root = mkdtempSync(join(tmpdir(), "og-hub-serve-"));
  const ledgers: Ledger[] = [];
  t.after(() => { ledgers.forEach((ledger) => ledger.close()); rmTree(root); });
  const home = (name: string) => {
    const dir = join(root, name);
    const ledger = new Ledger(join(dir, "ledger.db"));
    ledgers.push(ledger);
    return { home: dir, ledger };
  };
  return { root, home };
}

async function hubOn(t: { after(fn: () => unknown): void }, root: string, limits?: Partial<HubLimits>): Promise<RunningHub> {
  const hub = await startHubServer({ dir: join(root, "hub"), host: "127.0.0.1", port: 0, limits });
  t.after(() => hub.close());
  return hub;
}

/** A device with an identity, authorized on the hub the way `opengate hub authorize <fp>` does it. */
async function member(s: ReturnType<typeof scene>, hub: RunningHub, name: string): Promise<{ home: string; ledger: Ledger; id: Identity; client: HttpHub }> {
  const at = s.home(name);
  const id = initIdentity(at.home, at.ledger, name);
  assert.equal(await runHubCommand(["authorize", id.fingerprint, "--dir", hub.dir], quiet), 0);
  return { ...at, id, client: new HttpHub(hub.url, { identity: () => signer(id) }) };
}

test("two devices pair and sync through hub serve end to end; the hub sees only sealed bytes", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = s.home("a");
  const b = s.home("b");
  const idA = initIdentity(a.home, a.ledger, "desk-a");
  // The first device is admitted on the host; the second only through pairing.
  assert.equal(await runHubCommand(["authorize", idA.fingerprint, "--dir", hub.dir], quiet), 0);
  const hubA = new HttpHub(hub.url, { identity: () => signer(idA) });
  const hubB = new HttpHub(hub.url, { identity: () => { const id = loadIdentity(b.home); return id ? signer(id) : null; } });
  const aKeys = memoryKeys();
  const bKeys = memoryKeys();

  const offer = await beginPair({ ...a, hub: hubA, name: "desk-a", keys: aKeys });
  const completing = completePair(offer, { ...a, hub: hubA, keys: aKeys, pollMs: 5, confirm: async () => true });
  const joined = await joinPair(offer.code, { ...b, hub: hubB, name: "laptop-b", keys: bKeys, pollMs: 5 });
  await completing;
  assert.equal(joined.hub, hub.url);
  assert.deepEqual(bKeys.value, aKeys.value);
  assert.equal(hub.keys.has(joined.fingerprint), true, "the inviter admitted the joiner to the hub");
  assert.equal(hub.keys.get(joined.fingerprint)?.by, idA.fingerprint);
  assert.deepEqual(existsSync(join(hub.dir, ".pair")) ? readdirSync(join(hub.dir, ".pair")) : [], [], "the mailbox is gone");

  writeSyncSettings(a.home, { deviceName: "desk-a", hubs: [hub.url], epoch: 1 }, a.ledger);
  writeSyncSettings(b.home, { deviceName: "laptop-b", hubs: [hub.url], epoch: 1 }, b.ledger);
  const receipt = a.ledger.append({ agent: "codex", sessionId: "work", eventType: "PostToolUse", cwd: "/private/project", payload: { result: "proof" } });
  const known = Array.from({ length: 5 }, (_, i) => `hub serve private fact ${i}`);
  for (const content of known) new MemoryStore(a.ledger).add({ kind: "fact", content, scope: "/private/project", confidence: 1, sourceEventIds: [receipt.id] });

  const pushed = await syncNow({ home: a.home, ledger: a.ledger, hubs: [hubA], keys: aKeys });
  assert.deepEqual(pushed.problems, []);
  assert.equal(pushed.pushed, 1);
  const pulled = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hubB], keys: bKeys });
  assert.deepEqual(pulled.problems, []);
  assert.equal(pulled.applied, 5);
  assert.deepEqual(new MemoryStore(b.ledger).current().map((m) => m.content), known);

  // And back: B's fact reaches A through the same hub.
  const bReceipt = b.ledger.append({ agent: "codex", sessionId: "work-b", eventType: "PostToolUse", cwd: "/private/project", payload: { result: "b" } });
  new MemoryStore(b.ledger).add({ kind: "fact", content: "written on laptop b", scope: "/private/project", confidence: 1, sourceEventIds: [bReceipt.id] });
  // S2: besides the brain record a device may seal one membership record (its key-agreement key).
  const bPush = await syncNow({ home: b.home, ledger: b.ledger, hubs: [hubB], keys: bKeys });
  assert.deepEqual(bPush.problems, []);
  assert.equal(bPush.pushed, bPush.membership?.sealedRecord ? 2 : 1);
  const aPull = await syncNow({ home: a.home, ledger: a.ledger, hubs: [hubA], keys: aKeys });
  assert.deepEqual(aPull.problems, []);
  assert.ok(aPull.applied >= 1);
  assert.ok(new MemoryStore(a.ledger).current().some((m) => m.content === "written on laptop b"));

  // Same on-disk layout as folder:, and no plaintext in it.
  const heads = await new FolderHub(hub.dir).heads();
  assert.deepEqual(Object.keys(heads).sort(), [fp8(idA), joined.fingerprint.replaceAll(":", "").slice(0, 8)].sort());
  assert.deepEqual(await hubA.heads(), heads);
  const onDisk = readdirSync(hub.dir, { recursive: true }).map(String).filter((p) => p.endsWith(".ogr")).map((p) => readFileSync(join(hub.dir, p), "utf8")).join("\n");
  assert.equal([...known, "written on laptop b", "/private/project"].filter((v) => onDisk.includes(v)).length, 0);
});

test("an unauthorized key is refused, and admitted once the hub host authorizes it", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const c = s.home("c");
  const idC = initIdentity(c.home, c.ledger, "stranger");
  const hubC = new HttpHub(hub.url, { identity: () => signer(idC) });
  await assert.rejects(hubC.heads(), new RegExp(`refused this device \\(${idC.fingerprint}\\).*opengate hub authorize ${idC.fingerprint}`));
  await assert.rejects(hubC.put(fp8(idC), 1, Buffer.from("sealed")), /not authorized/);
  await assert.rejects(hubC.pairPut("a".repeat(64), "offer", Buffer.from("x")), /not authorized/, "only an authorized device opens a pairing mailbox");
  assert.equal(existsSync(join(hub.dir, fp8(idC))), false);
  assert.equal((await fetch(`${hub.url}/v1/heads`)).status, 401, "an unsigned request is refused");

  assert.equal(await runHubCommand(["authorize", idC.fingerprint.replaceAll(":", ""), "--dir", hub.dir], quiet), 0);
  assert.deepEqual(await hubC.heads(), {});
  assert.equal(await runHubCommand(["deauthorize", idC.fingerprint, "--dir", hub.dir], quiet), 0);
  await assert.rejects(hubC.heads(), /not authorized/);
});

test("a replayed, stale or re-routed request is refused", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const empty = Buffer.alloc(0);
  const headers = signRequest(signer(a.id), "GET", "/v1/heads", empty);
  assert.equal((await fetch(`${hub.url}/v1/heads`, { headers })).status, 200);
  const replay = await fetch(`${hub.url}/v1/heads`, { headers });
  assert.equal(replay.status, 401);
  assert.match(((await replay.json()) as { error: string }).error, /replayed/);

  const stale = signRequest(signer(a.id), "GET", "/v1/heads", empty, Date.now() - 6 * 60_000);
  const old = await fetch(`${hub.url}/v1/heads`, { headers: stale });
  assert.equal(old.status, 401);
  assert.match(((await old.json()) as { error: string }).error, /5-minute window/);

  // A signature binds the route: one made for another path does not open this one.
  const other = signRequest(signer(a.id), "GET", `/v1/seqs/${fp8(a.id)}`, empty);
  assert.equal((await fetch(`${hub.url}/v1/heads`, { headers: other })).status, 401);
  // A replayed record put is refused by the nonce before it can touch the disk.
  const body = Buffer.from("sealed-one");
  const put = signRequest(signer(a.id), "PUT", `/v1/r/${fp8(a.id)}/1`, body);
  assert.equal((await fetch(`${hub.url}/v1/r/${fp8(a.id)}/1`, { method: "PUT", headers: put, body })).status, 201);
  const again = await fetch(`${hub.url}/v1/r/${fp8(a.id)}/1`, { method: "PUT", headers: put, body });
  assert.equal(again.status, 401);
});

test("a tampered body is refused and nothing is stored", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const route = `/v1/r/${fp8(a.id)}/1`;
  const headers = signRequest(signer(a.id), "PUT", route, Buffer.from("sealed-one"));
  const res = await fetch(`${hub.url}${route}`, { method: "PUT", headers, body: Buffer.from("sealed-two") });
  assert.equal(res.status, 401);
  assert.match(((await res.json()) as { error: string }).error, /does not verify/);
  assert.equal(existsSync(join(hub.dir, fp8(a.id), "1.ogr")), false);
  // The honest request still goes through afterwards.
  await a.client.put(fp8(a.id), 1, Buffer.from("sealed-one"));
  assert.equal(readFileSync(join(hub.dir, fp8(a.id), "1.ogr"), "utf8"), "sealed-one");
});

test("logs are append-only: an existing seq is refused; a device writes only its own log", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const mine = fp8(a.id);
  await a.client.put(mine, 1, Buffer.from("one"));
  await assert.rejects(a.client.put(mine, 1, Buffer.from("two")), /already exists/);
  assert.equal(readFileSync(join(hub.dir, mine, "1.ogr"), "utf8"), "one");
  assert.deepEqual(await a.client.heads(), { [mine]: 1 });
  assert.deepEqual((await a.client.get(mine, 0)).map((r) => [r.seq, r.blob.toString()]), [[1, "one"]]);
  assert.deepEqual(await a.client.list(mine), [1]);

  // Another device's log: junk is refused …
  const b = s.home("b");
  const idB = initIdentity(b.home, b.ledger, "laptop-b");
  await a.client.authorize(idB.publicKey, "laptop-b");
  await assert.rejects(a.client.put(fp8(idB), 1, Buffer.from("squatting")), /only its own log/);
  assert.equal(existsSync(join(hub.dir, fp8(idB))), false);
  // … but a record that device signed is carried as it is (sync migrate).
  const record = sealRecord({ device: fp8(idB), seq: 1, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, Buffer.alloc(32, 3), idB.privateKey);
  await a.client.put(fp8(idB), 1, Buffer.from(JSON.stringify(record)));
  const forged = sealRecord({ device: fp8(idB), seq: 2, prev: null, epoch: 1, layer: "brain" }, { ops: [], events: [] }, Buffer.alloc(32, 3), a.id.privateKey);
  await assert.rejects(a.client.put(fp8(idB), 2, Buffer.from(JSON.stringify(forged))), /only its own log/);
});

test("get follows pages, so a large log arrives whole", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root, { pageBytes: 20 });
  const a = await member(s, hub, "desk-a");
  const mine = fp8(a.id);
  for (let seq = 1; seq <= 7; seq++) await a.client.put(mine, seq, Buffer.from(`record-${seq}-xx`));
  const page = await (await fetch(`${hub.url}/v1/r/${mine}?after=0`, { headers: signRequest(signer(a.id), "GET", `/v1/r/${mine}?after=0`, Buffer.alloc(0)) })).json() as { records: unknown[]; more: boolean };
  assert.equal(page.more, true);
  assert.ok(page.records.length < 7);
  assert.deepEqual((await a.client.get(mine, 0)).map((r) => r.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual((await a.client.get(mine, 5)).map((r) => r.blob.toString()), ["record-6-xx", "record-7-xx"]);
});

test("pairing mailboxes: opened only by a member, joinable unsigned, size- and rate-limited", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root, { mailboxBytes: 1024, anonBurst: 8, anonPerSecond: 0.001 });
  const a = await member(s, hub, "desk-a");
  const anon = new HttpHub(hub.url, { identity: () => null });
  const mailbox = "b".repeat(64);
  await assert.rejects(anon.pairPut(mailbox, "offer", Buffer.from("x")), /no identity yet/);
  const unsigned = await fetch(`${hub.url}/v1/pair/${mailbox}/offer`, { method: "PUT", body: "x" });
  assert.equal(unsigned.status, 401, "an unsigned client cannot open a mailbox");
  await assert.rejects(anon.pairPut(mailbox, "request", Buffer.from("x")), /no open pairing mailbox/);
  await a.client.pairPut(mailbox, "offer", Buffer.from("sealed offer"));
  assert.equal((await anon.pairGet(mailbox, "offer"))?.toString(), "sealed offer");
  await assert.rejects(anon.pairPut(mailbox, "request", Buffer.alloc(2048)), /413/);
  await anon.pairPut(mailbox, "request", Buffer.from("sealed request"));
  await assert.rejects(anon.pairPut(mailbox, "request", Buffer.from("second")), /already exists/);
  assert.equal(await anon.pairGet(mailbox, "response"), null);
  // The anonymous budget is spent now; a member is not limited by it.
  await assert.rejects(anon.pairGet(mailbox, "offer"), /429/);
  assert.equal((await a.client.pairGet(mailbox, "request"))?.toString(), "sealed request");
  await a.client.pairClear(mailbox);
  assert.equal(await a.client.pairGet(mailbox, "offer"), null);
});

test("a device the hub does not know cannot start pairing, and is told what to run", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = s.home("a");
  const id = initIdentity(a.home, a.ledger, "desk-a");
  const client = new HttpHub(hub.url, { identity: () => signer(id) });
  await assert.rejects(beginPair({ ...a, hub: client, name: "desk-a", keys: memoryKeys() }), new RegExp(`opengate hub authorize ${id.fingerprint}`));
});

test("watch returns at once on a stale cursor, waits on a current one, and wakes promptly on a put", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const b = await member(s, hub, "laptop-b");
  const mine = fp8(a.id);
  const first = await b.client.watch(null, 10_000);
  assert.equal(first.changed, true);
  const stale = await b.client.watch("stale-cursor", 10_000);
  assert.deepEqual(stale, { cursor: first.cursor, changed: true });
  const started = performance.now();
  const idle = await b.client.watch(first.cursor, 150);
  assert.deepEqual(idle, { cursor: first.cursor, changed: false });
  assert.ok(performance.now() - started >= 120, "an unchanged hub holds the watch until its timeout");

  const notify: number[] = [];
  const delivered: number[] = [];
  let cursor = first.cursor;
  for (let seq = 1; seq <= 25; seq++) {
    const waiting = b.client.watch(cursor, 2_000);
    await sleep(15); // the watch is parked on the hub before the put
    const t0 = performance.now();
    await a.client.put(mine, seq, Buffer.from(`sealed-${seq}`));
    const woke = await waiting;
    const t1 = performance.now();
    assert.equal(woke.changed, true);
    // Woken by the put, not by the watch's own timeout.
    assert.ok(t1 - t0 < 1_500, `watch woke ${Math.round(t1 - t0)} ms after the put`);
    cursor = woke.cursor;
    const got = await b.client.get(mine, seq - 1);
    const t2 = performance.now();
    assert.deepEqual(got.map((r) => r.seq), [seq]);
    notify.push(t1 - t0);
    delivered.push(t2 - t0);
  }
  const pct = (xs: number[], p: number): number => [...xs].sort((x, y) => x - y)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;
  t.diagnostic(`watch wake after put (n=25): p50 ${pct(notify, 50).toFixed(1)} ms, p95 ${pct(notify, 95).toFixed(1)} ms; put→watch→get on B: p50 ${pct(delivered, 50).toFixed(1)} ms, p95 ${pct(delivered, 95).toFixed(1)} ms`);
  assert.ok(pct(delivered, 95) < 5_000, "plan §7: live A → B p95 ≤ 5 s");
});

test("live A → B through hub serve: a fact recorded on A is applied on B after B's watch wakes", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const b = await member(s, hub, "laptop-b");
  for (const [self, peer] of [[a, b], [b, a]] as const) {
    addMember(self.ledger, { name: self.id.name, publicKey: self.id.publicKey, roles: ["contributor", "curator", "device"] });
    addMember(self.ledger, { name: peer.id.name, publicKey: peer.id.publicKey, roles: ["device"] });
    writeSyncSettings(self.home, { deviceName: self.id.name, hubs: [hub.url], epoch: 1 }, self.ledger);
  }
  const keys = memoryKeys(Buffer.alloc(32, 9));
  const receipt = a.ledger.append({ agent: "codex", sessionId: "live", eventType: "PostToolUse", cwd: "/p", payload: { ok: true } });
  let cursor = (await b.client.watch(null, 0)).cursor;
  const live: number[] = [];
  for (let i = 0; i < 20; i++) {
    const watching = b.client.watch(cursor, 5_000);
    await sleep(10);
    const t0 = performance.now();
    new MemoryStore(a.ledger).add({ kind: "fact", content: `live fact ${i}`, scope: "/p", confidence: 1, sourceEventIds: [receipt.id] });
    assert.equal((await syncNow({ home: a.home, ledger: a.ledger, hubs: [a.client], keys })).pushed, 1);
    const woke = await watching;
    assert.equal(woke.changed, true);
    cursor = woke.cursor;
    assert.equal((await syncNow({ home: b.home, ledger: b.ledger, hubs: [b.client], keys })).applied, 1);
    live.push(performance.now() - t0);
  }
  assert.equal(new MemoryStore(b.ledger).current().length, 20);
  const sorted = [...live].sort((x, y) => x - y);
  const p50 = sorted[9]!;
  const p95 = sorted[18]!;
  t.diagnostic(`live A → B (fact on A → push → watch wakes B → pull applied, n=20): p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
  assert.ok(p95 < 5_000, "plan §7: live A → B p95 ≤ 5 s");
});

test("hub addresses: http(s) selects the signing client; other transports have no watch", () => {
  assert.ok(hubFromAddress("http://127.0.0.1:4713") instanceof HttpHub);
  assert.equal(hubFromAddress("https://hub.example.net/og/").address, "https://hub.example.net/og");
  assert.throws(() => hubFromAddress("http://user:pw@hub.example.net"), /supports only/);
  assert.throws(() => hubFromAddress("https://hub.example.net/v1/heads"), /must not contain \/v1/);
  assert.equal(typeof hubFromAddress("http://127.0.0.1:4713").watch, "function");
  assert.equal(new FolderHub("/tmp/x").watch, undefined);
});

test("hub serve behind a path prefix: the signature covers the route from /v1/ on", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  // A proxy that keeps the prefix (/og/v1/...) and one that strips it both verify.
  const kept = new HttpHub(`${hub.url}/og`, { identity: () => signer(a.id) });
  assert.deepEqual(await kept.heads(), {});
});

test("hub authorize accepts a full fingerprint or a key line, never the 8-digit id", async (t) => {
  const s = scene(t);
  const dir = join(s.root, "hub");
  const a = s.home("a");
  const id = initIdentity(a.home, a.ledger, "desk-a");
  const lines: string[] = [];
  const io = { log: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  assert.equal(await runHubCommand(["authorize", fp8(id), "--dir", dir], io), 1);
  assert.match(lines.at(-1)!, /too short/);
  assert.equal(await runHubCommand(["authorize", `opengate-team-ed25519 ${id.publicKey} desk-a`, "--name", "desk-a", "--dir", dir], io), 0);
  assert.equal(await runHubCommand(["keys", "--dir", dir], io), 0);
  assert.match(lines.at(-1)!, new RegExp(`${id.fingerprint}  desk-a`));
  assert.equal(await runHubCommand(["nonsense"], io), 2);
});

test("hub serve runs until stopped and prints how devices reach it", async (t) => {
  const s = scene(t);
  const lines: string[] = [];
  let stop!: () => void;
  const stopped = new Promise<void>((done) => { stop = done; });
  const running = runHubCommand(["serve", "--dir", join(s.root, "hub"), "--port", "0"], { log: (l) => lines.push(l), err: (l) => lines.push(l) }, { stop: stopped });
  while (!lines.length) await sleep(5);
  assert.match(lines[0]!, /^Hub listening on http:\/\/127\.0\.0\.1:\d+ · dir .* · 0 authorized device\(s\)$/);
  assert.ok(lines.some((l) => /opengate hub authorize <fingerprint>/.test(l)));
  stop();
  assert.equal(await running, 0);
});

test("the nonce cache refuses when full instead of forgetting a nonce still inside the window", async () => {
  const { NonceCache, REPLAY_WINDOW_MS } = await import("./sync-hub-auth.ts");
  const cache = new NonceCache(2);
  const now = 1_000_000;
  assert.equal(cache.check("a".repeat(32), now, now), "fresh");
  assert.equal(cache.check("a".repeat(32), now, now), "replay");
  assert.equal(cache.check("b".repeat(32), now, now), "fresh");
  assert.equal(cache.check("c".repeat(32), now, now), "full");
  // Once the first two can no longer pass the time window, they may go.
  assert.equal(cache.check("c".repeat(32), now, now + REPLAY_WINDOW_MS + 1), "fresh");
  assert.equal(cache.size, 1);
});

test("a hub built from an address signs as the device whose home the engine was given", async (t) => {
  const s = scene(t);
  const hub = await hubOn(t, s.root);
  const a = await member(s, hub, "desk-a");
  const stranger = s.home("stranger");
  initIdentity(stranger.home, stranger.ledger, "stranger");
  assert.deepEqual(await hubFromAddress(hub.url, undefined, { home: a.home }).heads(), {});
  await assert.rejects(hubFromAddress(hub.url, undefined, { home: stranger.home }).heads(), /not authorized/);
  // syncStatus builds its hubs from sync.json with the same home.
  writeSyncSettings(a.home, { deviceName: "desk-a", hubs: [hub.url], epoch: 1 }, a.ledger);
  const { syncStatus } = await import("./sync-engine.ts");
  const status = await syncStatus({ home: a.home, ledger: a.ledger });
  // Reachable means the signature was accepted (W3 added reach and lag to each hub's status).
  assert.deepEqual(status.hubs.map((h) => ({ address: h.address, heads: h.heads, reachable: (h as { reachable?: boolean }).reachable })), [{ address: hub.url, heads: {}, reachable: true }]);
});

test("a wildcard bind suggests addresses a device can type, never 0.0.0.0 (W9 live)", () => {
  const interfaces = () => ({
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as never],
    en0: [{ address: "192.168.1.20", family: "IPv4", internal: false } as never, { address: "fe80::1", family: "IPv6", internal: false } as never],
  });
  assert.deepEqual(suggestedUrls("http://0.0.0.0:4713", { hostname: () => "desk", interfaces }), ["http://desk:4713", "http://192.168.1.20:4713"]);
  assert.deepEqual(suggestedUrls("http://[::]:4713", { hostname: () => "desk", interfaces }), ["http://desk:4713", "http://192.168.1.20:4713"]);
  assert.deepEqual(suggestedUrls("http://127.0.0.1:4713"), ["http://127.0.0.1:4713"], "a concrete address is kept as is");
});
