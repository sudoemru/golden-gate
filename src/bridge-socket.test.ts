/**
 * Socket transports (bridge-socket.ts) against a local WebSocket server written in this file: node:http upgrade + a minimal RFC 6455
 * frame codec. No real Slack, Discord or network. Token-shaped values are built at runtime so no literal looks like a credential.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { bridgeLive, type BridgeConfig } from "./bridge-core.ts";
import { safeSocketUrl, startDiscordSocket, startSlackSocket } from "./bridge-socket.ts";
import { serveBridge } from "./bridge-serve.ts";

const BOT = ["TEST", "VALUE", "0001"].join("-");
const APP = ["TEST", "VALUE", "0002"].join("-");
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const NOVAULT = { hasBinary: () => false, platform: "linux" as const };

// ── a minimal WebSocket server ───────────────────────────────────────────────────────────────────────────────

class Conn {
  texts: string[] = [];
  closedWith: number | null = null;
  private buf = Buffer.alloc(0);
  readonly socket: Duplex;
  readonly req: IncomingMessage;
  private onText: (c: Conn, t: string) => void;
  constructor(socket: Duplex, req: IncomingMessage, onText: (c: Conn, t: string) => void) {
    this.socket = socket; this.req = req; this.onText = onText;
    socket.on("data", (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
    socket.on("error", () => undefined);
  }
  get json(): Array<Record<string, any>> { return this.texts.map((t) => JSON.parse(t) as Record<string, any>); }
  private drain(): void {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const op = b[0]! & 0x0f; let len = b[1]! & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const data = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!;
      this.buf = b.subarray(off + 4 + len);
      if (op === 1) { const t = data.toString("utf8"); this.texts.push(t); this.onText(this, t); }
      else if (op === 9) this.frame(0x0a, data);
      else if (op === 8) { this.closedWith = data.length >= 2 ? data.readUInt16BE(0) : 1005; if (!this.socket.destroyed) { this.frame(0x08, data.subarray(0, 2)); this.socket.end(); } }
    }
  }
  private frame(op: number, payload: Buffer): void {
    if (this.socket.destroyed || !this.socket.writable) return;
    const head = payload.length < 126 ? Buffer.from([0x80 | op, payload.length]) : Buffer.from([0x80 | op, 126, payload.length >> 8, payload.length & 0xff]);
    this.socket.write(Buffer.concat([head, payload]));
  }
  send(v: unknown): void { this.frame(1, Buffer.from(typeof v === "string" ? v : JSON.stringify(v))); }
  close(code: number): void { const p = Buffer.alloc(2); p.writeUInt16BE(code); this.frame(8, p); this.socket.end(); }
}

type WsServer = { url: string; conns: Conn[]; stop: () => Promise<void> };
async function wsServer(onConn: (c: Conn) => void, onText: (c: Conn, t: string) => void = () => undefined): Promise<WsServer> {
  const conns: Conn[] = [];
  const server: Server = createServer((_q, r) => { r.writeHead(426); r.end(); });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    const key = String(req.headers["sec-websocket-key"]);
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}`, "", ""].join("\r\n"));
    const c = new Conn(socket, req, onText);
    conns.push(c);
    onConn(c);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `ws://127.0.0.1:${port}/`, conns, stop: () => new Promise<void>((r) => { for (const c of conns) c.socket.destroy(); server.closeAllConnections?.(); server.close(() => r()); }) };
}

async function until(what: string, fn: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) assert.fail(`timed out waiting for: ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}
const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────

const fresh = () => { const home = mkdtempSync(join(tmpdir(), "og-sock-")); return { home, dbPath: join(home, "ledger.db"), ledger: new Ledger(join(home, "ledger.db")) }; };
const ask = (ledger: Ledger, o: { ttl?: number; team?: boolean } = {}) => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const summary = "Bash: rm -rf build/";
  const expiresAt = Date.now() + (o.ttl ?? 60_000);
  ledger.append({ agent: "opengate", sessionId: "s", eventType: "ApprovalRequested", payload: { via: "telegram", nonce, expiresAt, toolName: "Bash", summary, reason: "Recursive force delete", cmdHash: commandHash("Bash", summary), ...(o.team ? { team: true } : {}) } });
  return { nonce, rec: { nonce, expiresAt, cmdHash: commandHash("Bash", summary) } };
};
const buttons = (home: string, a: ReturnType<typeof ask>) => ({ approve: signCallback(approvalSecret(home), a.rec, "approve"), deny: signCallback(approvalSecret(home), a.rec, "deny") });
const count = (ledger: Ledger, type: string, like = "%"): number => (ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type = ? AND payload LIKE ?").get(type, like) as { c: number }).c;
const scx = (ledger: Ledger): string => (ledger.database.prepare("SELECT group_concat(payload) p FROM events").get() as { p: string | null }).p ?? "";

type Call = { url: string; init: RequestInit };
const recorder = (route: (url: string, n: number) => unknown = () => ({ ok: true })) => {
  const calls: Call[] = [];
  const f = async (url: string, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url, init });
    const out = route(url, calls.length);
    if (out instanceof Error) throw out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, f };
};
const FAST = { minMs: 5, maxMs: 40 };

const slackCfg: BridgeConfig = { platform: "slack", token: BOT, channel: "C0123", users: ["U0OWNER"] };
const slackPress = (user: string, channel: string, value: string) => ({ type: "block_actions", user: { id: user }, channel: { id: channel }, container: { channel_id: channel, message_ts: "1700000000.000100" }, message: { ts: "1700000000.000100" }, actions: [{ value }] });

// ── Slack Socket Mode ────────────────────────────────────────────────────────────────────────────────────────

test("slack socket: app token only in the open call; envelopes acked; owner press decides once; stranger, stale and team asks do not; no token leaks", async () => {
  const { home, dbPath, ledger } = fresh();
  const srv = await wsServer((c) => c.send({ type: "hello", num_connections: 1 }));
  const rec = recorder((url) => (url.endsWith("apps.connections.open") ? { ok: true, url: srv.url } : { ok: true }));
  const logs: string[] = [];
  const h = startSlackSocket({ cfg: slackCfg, appToken: APP, home, dbPath, fetch: rec.f, backoff: FAST, log: (l) => logs.push(l) });
  try {
    await until("hello", () => h.connected());
    assert.equal(rec.calls[0]!.url, "https://slack.com/api/apps.connections.open");
    assert.equal((rec.calls[0]!.init.headers as Record<string, string>).authorization, `Bearer ${APP}`);
    const conn = srv.conns[0]!;

    const a = ask(ledger), b = buttons(home, a);
    // a stranger, then a press from another channel: acked, decided by nobody
    conn.send({ envelope_id: "E1", type: "interactive", payload: slackPress("U0INTRUDER", "C0123", b.approve) });
    conn.send({ envelope_id: "E2", type: "interactive", payload: slackPress("U0OWNER", "C0OTHER", b.approve) });
    conn.send({ envelope_id: "E3", type: "events_api", payload: { event: { type: "message" } } });
    await until("acks", () => conn.json.filter((m) => m.envelope_id).length === 3);
    assert.deepEqual(conn.json.map((m) => m.envelope_id), ["E1", "E2", "E3"]);
    assert.equal(count(ledger, "ApprovalDecision"), 0, "a non-owner / wrong channel decides nothing");
    assert.equal(count(ledger, "ApprovalCallbackRefused", '%"wrong-user"%'), 1);
    assert.equal(count(ledger, "ApprovalCallbackRefused", '%"wrong-channel"%'), 1);

    // the owner approves once
    conn.send({ envelope_id: "E4", type: "interactive", payload: slackPress("U0OWNER", "C0123", b.approve) });
    await until("decision", () => count(ledger, "ApprovalDecision", '%"decision":"approve"%') === 1);
    assert.equal(count(ledger, "ApprovalDecision", '%"via":"slack"%'), 1);
    await until("chat.update", () => rec.calls.some((c) => c.url.endsWith("chat.update")));
    // spent once: the deny button of the same ask is dead, and a replay of the approve changes nothing
    conn.send({ envelope_id: "E5", type: "interactive", payload: slackPress("U0OWNER", "C0123", b.deny) });
    conn.send({ envelope_id: "E6", type: "interactive", payload: slackPress("U0OWNER", "C0123", b.approve) });
    await until("acks 5,6", () => conn.json.filter((m) => m.envelope_id).length === 6);
    await settle(60);
    assert.equal(count(ledger, "ApprovalDecision"), 1);

    // an expired ask and a team ask are not answerable
    const old = ask(ledger, { ttl: 1 });
    const ob = buttons(home, old);
    await settle(20);
    const team = ask(ledger, { team: true });
    conn.send({ envelope_id: "E7", type: "interactive", payload: slackPress("U0OWNER", "C0123", ob.approve) });
    conn.send({ envelope_id: "E8", type: "interactive", payload: slackPress("U0OWNER", "C0123", buttons(home, team).approve) });
    await until("acks 7,8", () => conn.json.filter((m) => m.envelope_id).length === 8);
    await settle(60);
    assert.equal(count(ledger, "ApprovalDecision"), 1, "no decision for an expired or a team ask");
    assert.equal(count(ledger, "ApprovalCallbackRefused", '%"team-not-answerable-here"%'), 1);

    // the bot token only ever goes to chat.update, never to the app-token call; nothing logged or ledgered holds a token
    for (const c of rec.calls) {
      const auth = String((c.init.headers as Record<string, string> | undefined)?.authorization ?? "");
      assert.equal(auth.includes(BOT) && c.url.endsWith("apps.connections.open"), false);
      assert.equal(String(c.init.body ?? "").includes(BOT) || String(c.init.body ?? "").includes(APP), false);
    }
    const everything = scx(ledger) + logs.join("\n");
    assert.equal(everything.includes(BOT) || everything.includes(APP), false);
  } finally { await h.close(); await srv.stop(); ledger.close(); }
});

test("slack socket: a 'disconnect' reconnects (refresh at once, others after backoff) with a fresh URL, and the new connection answers", async () => {
  const { home, dbPath, ledger } = fresh();
  const srv = await wsServer((c) => c.send({ type: "hello" }));
  const rec = recorder((url) => (url.endsWith("apps.connections.open") ? { ok: true, url: srv.url } : { ok: true }));
  const h = startSlackSocket({ cfg: slackCfg, appToken: APP, home, dbPath, fetch: rec.f, backoff: FAST });
  const opens = (): number => rec.calls.filter((c) => c.url.endsWith("apps.connections.open")).length;
  try {
    await until("hello", () => h.connected());
    srv.conns[0]!.send({ type: "disconnect", reason: "refresh_requested" });
    await until("second open", () => opens() === 2 && srv.conns.length === 2 && h.connected());
    srv.conns[1]!.send({ type: "disconnect", reason: "too_many_websockets" });
    await until("third open", () => opens() === 3 && srv.conns.length === 3 && h.connected());
    const a = ask(ledger);
    srv.conns[2]!.send({ envelope_id: "R1", type: "interactive", payload: slackPress("U0OWNER", "C0123", buttons(home, a).deny) });
    await until("decision after reconnect", () => count(ledger, "ApprovalDecision", '%"decision":"deny"%') === 1);
    // the server dropping the socket without a word also reconnects
    srv.conns[2]!.socket.destroy();
    await until("fourth open", () => opens() === 4 && h.connected());
  } finally { await h.close(); await srv.stop(); ledger.close(); }
});

test("slack socket: a refused app token stops the bridge (no retry storm); a transient failure retries; a token inside an error is scrubbed", async () => {
  const { home, dbPath, ledger } = fresh();
  const bad = recorder(() => ({ ok: false, error: "invalid_auth" }));
  const logs: string[] = [];
  const h = startSlackSocket({ cfg: slackCfg, appToken: APP, home, dbPath, fetch: bad.f, backoff: FAST, log: (l) => logs.push(l) });
  await settle(200);
  assert.equal(bad.calls.length, 1);
  assert.equal(h.connected(), false);
  assert.ok(logs.some((l) => /stopped/.test(l)));
  await h.close();

  let n = 0;
  const srv = await wsServer((c) => c.send({ type: "hello" }));
  const flaky = recorder((url) => { n++; return n === 1 ? new Error(`network down for ${APP} and ${BOT}`) : n === 2 ? { ok: false, error: "ratelimited" } : { ok: true, url: srv.url }; });
  const logs2: string[] = [];
  const h2 = startSlackSocket({ cfg: slackCfg, appToken: APP, home, dbPath, fetch: flaky.f, backoff: FAST, log: (l) => logs2.push(l) });
  try {
    await until("connected after retries", () => h2.connected());
    assert.ok(logs2.length >= 2);
    assert.equal(logs2.join("\n").includes(APP) || logs2.join("\n").includes(BOT), false, "tokens are scrubbed from log lines");
  } finally { await h2.close(); await srv.stop(); ledger.close(); }
});

test("socket URLs: wss always, ws only to loopback, nothing else", () => {
  assert.ok(safeSocketUrl("wss://wss-primary.slack.com/link/?ticket=x"));
  assert.ok(safeSocketUrl("ws://127.0.0.1:9/"));
  assert.equal(safeSocketUrl("ws://evil.example.org/"), null);
  assert.equal(safeSocketUrl("https://slack.com/"), null);
  assert.equal(safeSocketUrl("javascript:alert(1)"), null);
  assert.equal(safeSocketUrl(42), null);
});

// ── Discord Gateway ──────────────────────────────────────────────────────────────────────────────────────────

const dcfg: BridgeConfig = { platform: "discord", token: BOT, channel: "123456789012345", users: ["777"] };
const IID = "900000000000001", ITOKEN = "aW50ZXJhY3Rpb24tdG9rZW4tdGVzdA";
const dPress = (user: string, channel: string, custom: string, id = IID) => ({ id, token: ITOKEN, type: 3, channel_id: channel, member: { user: { id: user } }, data: { custom_id: custom } });

/** A gateway: HELLO on connect, READY (with a resume URL pointing back here) on IDENTIFY, ACK for heartbeats unless told not to. */
function gateway(opts: { interval?: number; ack?: () => boolean } = {}) {
  const state = { resumeUrl: "", seq: 0 };
  const interval = opts.interval ?? 40;
  const onConn = (c: Conn): void => { c.send({ op: 10, d: { heartbeat_interval: interval } }); };
  const onText = (c: Conn, t: string): void => {
    const m = JSON.parse(t) as { op: number };
    if (m.op === 2) c.send({ op: 0, t: "READY", s: ++state.seq, d: { session_id: "sess-1", resume_gateway_url: state.resumeUrl } });
    else if (m.op === 6) c.send({ op: 0, t: "RESUMED", s: ++state.seq, d: {} });
    else if (m.op === 1 && (opts.ack?.() ?? true)) c.send({ op: 11 });
  };
  return { state, onConn, onText };
}

test("discord gateway: IDENTIFY, jittered then regular heartbeats, INTERACTION_CREATE → same reply path → callback; stranger refused; replay dead", async () => {
  const { home, dbPath, ledger } = fresh();
  const g = gateway({ interval: 200 });
  const srv = await wsServer(g.onConn, g.onText);
  g.state.resumeUrl = srv.url;
  const rec = recorder((url) => (url.endsWith("/gateway/bot") ? { url: srv.url } : {}));
  const logs: string[] = [];
  const t0 = Date.now();
  const h = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: rec.f, backoff: FAST, rand: () => 0.5, log: (l) => logs.push(l) });
  try {
    await until("ready", () => h.connected());
    assert.equal(rec.calls[0]!.url, "https://discord.com/api/v10/gateway/bot");
    assert.equal((rec.calls[0]!.init.headers as Record<string, string>).authorization, `Bot ${BOT}`);
    const conn = srv.conns[0]!;
    assert.match(conn.req.url ?? "", /v=10/);
    assert.match(conn.req.url ?? "", /encoding=json/);
    const ident = conn.json.find((m) => m.op === 2)!;
    assert.equal(ident.d.token, BOT, "the bot token goes in IDENTIFY, once");
    assert.equal(ident.d.intents, 0);
    await until("first heartbeat", () => conn.json.some((m) => m.op === 1));
    const first = Date.now() - t0;
    assert.ok(first >= 70, `first heartbeat is jittered (rand 0.5 × 200 ms), got ${first} ms`);
    await until("regular heartbeats", () => conn.json.filter((m) => m.op === 1).length >= 3);
    assert.equal(conn.json.filter((m) => m.op === 1).at(-1)!.d, 1, "the heartbeat carries the last sequence number");

    const a = ask(ledger), b = buttons(home, a);
    conn.send({ op: 0, t: "INTERACTION_CREATE", s: 10, d: dPress("666", dcfg.channel, b.approve, "900000000000010") });
    await until("stranger callback", () => rec.calls.some((c) => c.url.endsWith("/900000000000010/" + ITOKEN + "/callback")));
    const refusal = JSON.parse(String(rec.calls.at(-1)!.init.body)) as { type: number; data: { flags: number } };
    assert.deepEqual([refusal.type, refusal.data.flags], [4, 64]);
    assert.equal(count(ledger, "ApprovalDecision"), 0);

    conn.send({ op: 0, t: "INTERACTION_CREATE", s: 11, d: dPress("777", dcfg.channel, b.approve, "900000000000011") });
    await until("owner callback", () => rec.calls.some((c) => c.url.endsWith("/900000000000011/" + ITOKEN + "/callback")));
    const ok = JSON.parse(String(rec.calls.at(-1)!.init.body)) as { type: number; data: { components: unknown[] } };
    assert.equal(ok.type, 7);
    assert.deepEqual(ok.data.components, []);
    assert.equal(count(ledger, "ApprovalDecision", '%"via":"discord"%'), 1);
    assert.equal((rec.calls.at(-1)!.init.headers as Record<string, string>).authorization, undefined, "the callback carries no bot token");

    conn.send({ op: 0, t: "INTERACTION_CREATE", s: 12, d: dPress("777", dcfg.channel, b.deny, "900000000000012") });
    conn.send({ op: 0, t: "INTERACTION_CREATE", s: 13, d: { ...dPress("777", dcfg.channel, b.approve, "900000000000013"), channel_id: "999999999999999" } });
    await settle(120);
    assert.equal(count(ledger, "ApprovalDecision"), 1, "spent once; a press from another channel decides nothing");
    const everything = scx(ledger) + logs.join("\n") + rec.calls.map((c) => String(c.init.body ?? "")).join("\n");
    assert.equal(everything.includes(BOT), false);
  } finally { await h.close(); await srv.stop(); ledger.close(); }
});

test("discord gateway: RECONNECT resumes with session id and last sequence; INVALID_SESSION (not resumable) identifies again", async () => {
  const { home, dbPath, ledger } = fresh();
  const g = gateway({ interval: 5000 });
  const srv = await wsServer(g.onConn, g.onText);
  g.state.resumeUrl = srv.url;
  const rec = recorder((url) => (url.endsWith("/gateway/bot") ? { url: srv.url } : {}));
  const h = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: rec.f, backoff: FAST, rand: () => 0.1 });
  try {
    await until("ready", () => h.connected());
    srv.conns[0]!.send({ op: 0, t: "GUILD_CREATE", s: 5, d: {} });
    srv.conns[0]!.send({ op: 7 });
    await until("resumed", () => srv.conns.length === 2 && srv.conns[1]!.json.some((m) => m.op === 6) && h.connected());
    const resume = srv.conns[1]!.json.find((m) => m.op === 6)!;
    assert.deepEqual([resume.d.token, resume.d.session_id, resume.d.seq], [BOT, "sess-1", 5]);
    assert.equal(srv.conns[1]!.json.some((m) => m.op === 2), false, "a resume does not identify");
    assert.equal(rec.calls.filter((c) => c.url.endsWith("/gateway/bot")).length, 1, "a resume reuses the resume URL");

    srv.conns[1]!.send({ op: 9, d: false });
    await until("identify again", () => srv.conns.length === 3 && srv.conns[2]!.json.some((m) => m.op === 2));
    assert.equal(srv.conns[2]!.json.some((m) => m.op === 6), false);
    assert.equal(rec.calls.filter((c) => c.url.endsWith("/gateway/bot")).length, 2, "a dead session asks for a fresh URL");
  } finally { await h.close(); await srv.stop(); ledger.close(); }
});

test("discord gateway: a heartbeat nobody acknowledges closes the connection and reconnects", async () => {
  const { home, dbPath, ledger } = fresh();
  let ack = false;
  const g = gateway({ interval: 30, ack: () => ack });
  const srv = await wsServer(g.onConn, g.onText);
  g.state.resumeUrl = srv.url;
  const rec = recorder((url) => (url.endsWith("/gateway/bot") ? { url: srv.url } : {}));
  const h = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: rec.f, backoff: FAST, rand: () => 0 });
  try {
    await until("a second connection after the missed ack", () => srv.conns.length >= 2, 3000);
    assert.equal(srv.conns[0]!.closedWith, 4000, "closed with a resumable code, not 1000");
    ack = true;
    await until("stable again", () => h.connected());
    assert.ok(srv.conns.at(-1)!.json.some((m) => m.op === 6 || m.op === 2));
  } finally { await h.close(); await srv.stop(); ledger.close(); }
});

test("discord gateway: a fatal close code (4004 authentication failed) stops; a refused token at /gateway/bot stops; other closes retry", async () => {
  const { home, dbPath, ledger } = fresh();
  const g = gateway({ interval: 5000 });
  const srv = await wsServer((c) => { if (srv.conns.length === 1) c.close(4004); else g.onConn(c); }, g.onText);
  g.state.resumeUrl = srv.url;
  const rec = recorder((url) => (url.endsWith("/gateway/bot") ? { url: srv.url } : {}));
  const h = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: rec.f, backoff: FAST });
  await settle(250);
  assert.equal(srv.conns.length, 1, "no reconnect after 4004");
  assert.equal(h.connected(), false);
  await h.close(); await srv.stop();

  let calls = 0;
  const unauth = async (): Promise<Response> => { calls++; return new Response("{}", { status: 401 }); };
  const h2 = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: unauth, backoff: FAST });
  await settle(150);
  assert.equal(calls, 1);
  await h2.close();

  const srv3 = await wsServer((c) => { if (srv3.conns.length === 1) c.close(4000); else g.onConn(c); }, g.onText);
  g.state.resumeUrl = srv3.url;
  const rec3 = recorder((url) => (url.endsWith("/gateway/bot") ? { url: srv3.url } : {}));
  const h3 = startDiscordSocket({ cfg: dcfg, home, dbPath, fetch: rec3.f, backoff: FAST });
  try { await until("reconnect after an ordinary close", () => h3.connected()); } finally { await h3.close(); await srv3.stop(); ledger.close(); }
});

// ── serve --socket ───────────────────────────────────────────────────────────────────────────────────────────

test("bridge serve --socket: default off; opens no listener; refuses without socket credentials; liveness only while connected; closes cleanly", async () => {
  const { home, dbPath, ledger } = fresh();
  const env = { OPENGATE_SLACK_BOT_TOKEN: BOT, OPENGATE_SLACK_CHANNEL: "C0123", OPENGATE_SLACK_USERS: "U0OWNER", OPENGATE_SLACK_APP_TOKEN: APP };
  // not socket mode: the HTTPS route still needs its signing secret, the app token alone is not enough
  await assert.rejects(() => serveBridge({ home, dbPath, port: 0, env, vault: NOVAULT }), /no bridge is fully configured/);
  // socket mode without the app token (Slack) and without Discord config
  await assert.rejects(() => serveBridge({ home, dbPath, socket: true, env: { ...env, OPENGATE_SLACK_APP_TOKEN: "" }, vault: NOVAULT }), /no bridge is configured for socket mode/);
  assert.equal(bridgeLive(home), false);

  const srv = await wsServer((c) => setTimeout(() => c.send({ type: "hello" }), 60));
  const rec = recorder((url) => (url.endsWith("apps.connections.open") ? { ok: true, url: srv.url } : { ok: true }));
  const handle = await serveBridge({ home, dbPath, socket: true, env, vault: NOVAULT, fetch: rec.f, socketBackoff: FAST, reconcileMs: 0 });
  try {
    assert.deepEqual([handle.port, handle.platforms], [0, ["slack"]]);
    assert.equal(bridgeLive(home), false, "buttons are not offered before the connection is ready");
    await until("connected", () => handle.connected?.().includes("slack") === true);
    assert.equal(bridgeLive(home), true);
  } finally { await handle.close(); await srv.stop(); ledger.close(); }
});
