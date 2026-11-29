/**
 * Socket transports for the chat approval bridges: Slack Socket Mode and the Discord Gateway. The bridge dials OUT over a
 * WebSocket, so nothing needs a public HTTPS address (no tunnel, no reverse proxy, no open port).
 *
 * Only the transport is new. A press that arrives here goes through the very same code as the HTTPS path:
 *  - Slack: an `interactive` envelope's payload → `handleSlackPayload` (→ `answerSigned`);
 *  - Discord: `INTERACTION_CREATE` → `discordReply` (→ `answerSigned`), the reply is POSTed to the interaction callback.
 * So owner-only (user allowlist + channel), the signed `og2:` button (nonce, command hash, expiry, decision), TTL and
 * spent-once are not re-implemented, they are the one path. The platform signature check of the HTTPS route has no
 * counterpart: the connection itself is the authentication (Slack: a one-time URL from `apps.connections.open` with the
 * app-level token; Discord: the bot token in IDENTIFY).
 *
 * Node's built-in WebSocket client only (Node >= 22), no dependency. Tokens come from the environment or the keychain, are
 * sent only in an `Authorization` header or the IDENTIFY frame, and every line that could echo one passes through `scrub`.
 * Reconnects back off exponentially with jitter; a fatal refusal (bad token, missing intents) stops that platform.
 */
import { scrub, type BridgeConfig, type Platform } from "./bridge-core.ts";
import { handleSlackPayload, type SlackPayload } from "./bridge-slack.ts";
import { discordReply, type DiscordInteraction } from "./bridge-discord.ts";
import { Ledger } from "./ledger.ts";

/** The part of a browser-style WebSocket this file uses (Node's global `WebSocket` satisfies it). */
export type SocketLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: { data?: unknown; code?: number }) => void): void;
};
export type SocketFactory = (url: string) => SocketLike;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export const defaultSocketFactory: SocketFactory = (url) => {
  const W = (globalThis as { WebSocket?: new (u: string) => SocketLike }).WebSocket;
  if (typeof W !== "function") throw new Error("this Node has no built-in WebSocket (Node >= 22 is required for --socket)");
  return new W(url);
};

export type SocketOptions = {
  home: string;
  dbPath?: string;
  fetch?: Fetch;
  ws?: SocketFactory;
  now?: () => number;
  /** Reconnect delay: min * 2^attempt (capped at max), then jittered to 50–100 %. Defaults 1 s / 60 s. */
  backoff?: { minMs?: number; maxMs?: number };
  /** Jitter source in [0,1); tests pin it. */
  rand?: () => number;
  /** Status lines (never a token); silent by default. */
  log?: (line: string) => void;
  /** A connection became ready (the bridge stamps its liveness file). */
  onUp?: () => void;
};
export type SocketHandle = { platform: Platform; connected: () => boolean; close: () => Promise<void> };

const SLACK_API = "https://slack.com/api";
const DISCORD_API = "https://discord.com/api/v10";
const MAX_FRAME = 8 * 1024 * 1024;
const SLACK_FATAL = new Set(["invalid_auth", "account_inactive", "token_revoked", "not_allowed_token_type", "missing_scope", "not_authed", "token_expired"]);
/** Close codes after which retrying cannot help: auth failed, bad shard/version, invalid or disallowed intents. */
const DISCORD_FATAL = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes that end the session (a resume would be refused). */
const DISCORD_NO_RESUME = new Set([4007, 4009]);

/** A WebSocket URL a platform handed back: wss:// always; ws:// only to a loopback address (the tests' local server). */
export function safeSocketUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === "wss:") return u.toString();
    if (u.protocol === "ws:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")) return u.toString();
  } catch { /* fall through */ }
  return null;
}

/** Shared reconnect scheduling: exponential, jittered, reset once a connection is ready. */
function makeBackoff(o: SocketOptions) {
  const min = o.backoff?.minMs ?? 1000, max = o.backoff?.maxMs ?? 60_000, rand = o.rand ?? Math.random;
  let attempt = 0;
  return {
    min, rand,
    next: (): number => { const d = Math.min(max, min * 2 ** Math.min(attempt, 16)); attempt++; return Math.round(d * (0.5 + rand() / 2)); },
    reset: (): void => { attempt = 0; },
  };
}

const textOf = (data: unknown): string | null => (typeof data === "string" && data.length <= MAX_FRAME ? data : null);

// ── Slack Socket Mode ─────────────────────────────────────────────────────────────────────────────────────────

export type SlackSocketOptions = SocketOptions & { cfg: BridgeConfig; appToken: string };

export function startSlackSocket(o: SlackSocketOptions): SocketHandle {
  const f: Fetch = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  const make = o.ws ?? defaultSocketFactory;
  const now = o.now ?? Date.now;
  const clean = (s: string): string => scrub(scrub(s, o.appToken), o.cfg.token);
  const log = (s: string): void => { try { o.log?.(clean(s)); } catch { /* logging never breaks the bridge */ } };
  const back = makeBackoff(o);
  let stopped = false, up = false, sock: SocketLike | null = null, timer: ReturnType<typeof setTimeout> | null = null, immediate = false;

  const schedule = (): void => {
    if (stopped || timer) return;
    const wait = immediate ? 0 : back.next();
    immediate = false;
    timer = setTimeout(() => { timer = null; void connect(); }, wait);
    timer.unref?.();
  };

  const openUrl = async (): Promise<string> => {
    const res = await f(`${SLACK_API}/apps.connections.open`, { method: "POST", headers: { authorization: `Bearer ${o.appToken}`, "content-type": "application/x-www-form-urlencoded" } });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; url?: unknown; error?: unknown };
    if (!res.ok || !j.ok) { const err = typeof j.error === "string" ? j.error : `http ${res.status}`; const e = new Error(`apps.connections.open: ${err}`); (e as { fatal?: boolean }).fatal = SLACK_FATAL.has(err); throw e; }
    const url = safeSocketUrl(j.url);
    if (!url) throw new Error("apps.connections.open: no usable WebSocket URL");
    return url;
  };

  const onMessage = (s: SocketLike, raw: string): void => {
    let m: { type?: string; envelope_id?: string; payload?: unknown; reason?: string };
    try { m = JSON.parse(raw) as typeof m; } catch { return; }
    if (!m || typeof m !== "object") return;
    if (m.type === "hello") { up = true; back.reset(); log("slack socket: connected"); o.onUp?.(); return; }
    if (m.type === "disconnect") {
      // refresh_requested / warning-then-close: Slack wants a new connection. Reconnect now (a refresh is routine), not after a backoff.
      log(`slack socket: disconnect (${typeof m.reason === "string" ? m.reason.slice(0, 40) : "no reason"})`);
      immediate = m.reason === "refresh_requested";
      try { s.close(1000); } catch { /* already closing */ }
      return;
    }
    // Acknowledge every envelope at once (Slack retries an unacknowledged one), then act on the interactive ones only.
    if (typeof m.envelope_id === "string" && m.envelope_id) { try { s.send(JSON.stringify({ envelope_id: m.envelope_id })); } catch { /* connection went away */ } }
    if (m.type !== "interactive" || !m.payload || typeof m.payload !== "object") return;
    let ledger: Ledger | null = null;
    void (async () => {
      try {
        ledger = new Ledger(o.dbPath);
        await handleSlackPayload(m.payload as SlackPayload, { ledger, home: o.home, cfg: o.cfg, fetch: f }, now());
      } catch (e) { log(`slack socket: press failed (${e instanceof Error ? e.message : "error"})`); } finally { ledger?.close(); }
    })();
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    let url: string;
    try { url = await openUrl(); } catch (e) {
      log(`slack socket: ${e instanceof Error ? e.message : "connect failed"}`);
      if ((e as { fatal?: boolean }).fatal) { stopped = true; log("slack socket: stopped (the app-level token was refused)"); return; }
      schedule(); return;
    }
    if (stopped) return;
    let s: SocketLike;
    try { s = make(url); } catch (e) { log(`slack socket: ${e instanceof Error ? e.message : "connect failed"}`); schedule(); return; }
    sock = s;
    s.addEventListener("message", (ev) => { const t = textOf(ev.data); if (t !== null && sock === s) onMessage(s, t); });
    s.addEventListener("error", () => { /* a close event follows */ });
    s.addEventListener("close", () => { if (sock !== s) return; sock = null; up = false; if (!stopped) { log("slack socket: closed, reconnecting"); schedule(); } });
  };

  void connect();
  return {
    platform: "slack",
    connected: () => up,
    close: async () => { stopped = true; up = false; if (timer) { clearTimeout(timer); timer = null; } const s = sock; sock = null; try { s?.close(1000); } catch { /* gone */ } },
  };
}

// ── Discord Gateway ───────────────────────────────────────────────────────────────────────────────────────────

export type DiscordSocketOptions = SocketOptions & { cfg: BridgeConfig };
const SNOWFLAKE = /^\d{5,25}$/;
const INTERACTION_TOKEN = /^[\w.-]{8,512}$/;

export function startDiscordSocket(o: DiscordSocketOptions): SocketHandle {
  const f: Fetch = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  const make = o.ws ?? defaultSocketFactory;
  const now = o.now ?? Date.now;
  const clean = (s: string): string => scrub(s, o.cfg.token);
  const log = (s: string): void => { try { o.log?.(clean(s)); } catch { /* never breaks the bridge */ } };
  const back = makeBackoff(o);
  const headers = { "content-type": "application/json", "user-agent": "opengate-bridge (https://github.com/sudoemru/opengate, 1)" };
  let stopped = false, up = false, sock: SocketLike | null = null, timer: ReturnType<typeof setTimeout> | null = null;
  let hb: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null = null;
  let seq: number | null = null, sessionId: string | null = null, resumeUrl: string | null = null, acked = true, nextDelay: number | null = null;

  const stopBeat = (): void => { if (hb) { clearTimeout(hb); clearInterval(hb); hb = null; } };
  const schedule = (): void => {
    if (stopped || timer) return;
    const wait = nextDelay ?? back.next();
    nextDelay = null;
    timer = setTimeout(() => { timer = null; void connect(); }, wait);
    timer.unref?.();
  };

  const gatewayUrl = async (): Promise<string> => {
    const res = await f(`${DISCORD_API}/gateway/bot`, { headers: { ...headers, authorization: `Bot ${o.cfg.token}` } });
    const j = (await res.json().catch(() => ({}))) as { url?: unknown };
    if (res.status === 401) { const e = new Error("gateway/bot: 401 (the bot token was refused)"); (e as { fatal?: boolean }).fatal = true; throw e; }
    const url = res.ok ? safeSocketUrl(j.url) : null;
    if (!url) throw new Error(`gateway/bot: no usable URL (http ${res.status})`);
    return url;
  };
  const withQuery = (u: string): string => { const x = new URL(u); x.searchParams.set("v", "10"); x.searchParams.set("encoding", "json"); return x.toString(); };

  const answer = (d: DiscordInteraction & { id?: string; token?: string }): void => {
    void (async () => {
      let ledger: Ledger | null = null;
      try {
        ledger = new Ledger(o.dbPath);
        const reply = discordReply(d, { ledger, home: o.home, cfg: o.cfg }, now());
        if (d.type === 1) return; // a PING needs no callback over the gateway
        if (typeof d.id !== "string" || !SNOWFLAKE.test(d.id) || typeof d.token !== "string" || !INTERACTION_TOKEN.test(d.token)) return;
        await f(`${DISCORD_API}/interactions/${d.id}/${d.token}/callback`, { method: "POST", headers, body: JSON.stringify(reply) }).catch(() => undefined);
      } catch (e) { log(`discord gateway: press failed (${e instanceof Error ? e.message : "error"})`); } finally { ledger?.close(); }
    })();
  };

  const beat = (s: SocketLike): void => {
    // No acknowledgement since the last heartbeat: a zombied connection. Close with a non-1000 code so the session can be resumed.
    if (!acked) { log("discord gateway: heartbeat not acknowledged, reconnecting"); try { s.close(4000); } catch { /* gone */ } return; }
    acked = false;
    try { s.send(JSON.stringify({ op: 1, d: seq })); } catch { /* close follows */ }
  };

  const onMessage = (s: SocketLike, raw: string): void => {
    let m: { op?: number; d?: unknown; s?: number | null; t?: string | null };
    try { m = JSON.parse(raw) as typeof m; } catch { return; }
    if (!m || typeof m !== "object") return;
    if (typeof m.s === "number") seq = m.s;
    switch (m.op) {
      case 10: { // HELLO
        const every = Number((m.d as { heartbeat_interval?: unknown } | null)?.heartbeat_interval);
        if (!Number.isFinite(every) || every < 1) { try { s.close(4000); } catch { /* gone */ } return; }
        stopBeat(); acked = true;
        // The first heartbeat is jittered (interval × random), later ones are regular (Discord's documented pattern).
        hb = setTimeout(() => { beat(s); hb = setInterval(() => beat(s), every); hb.unref?.(); }, Math.floor(every * back.rand()));
        hb.unref?.();
        try {
          s.send(JSON.stringify(sessionId && seq !== null
            ? { op: 6, d: { token: o.cfg.token, session_id: sessionId, seq } }
            : { op: 2, d: { token: o.cfg.token, intents: 0, properties: { os: process.platform, browser: "opengate", device: "opengate" } } }));
        } catch { /* close follows */ }
        return;
      }
      case 11: acked = true; return; // HEARTBEAT_ACK
      case 1: beat(s); return; // the server asks for a heartbeat now
      case 7: try { s.close(4000); } catch { /* gone */ } return; // RECONNECT: resume on a new connection
      case 9: // INVALID_SESSION: d = may it be resumed?
        if (m.d !== true) { sessionId = null; seq = null; resumeUrl = null; }
        nextDelay = Math.round(back.min * (1 + back.rand() * 4)); // 1–5 s as Discord asks
        try { s.close(4000); } catch { /* gone */ }
        return;
      case 0:
        if (m.t === "READY") {
          const d = (m.d ?? {}) as { session_id?: unknown; resume_gateway_url?: unknown };
          sessionId = typeof d.session_id === "string" ? d.session_id : null;
          resumeUrl = safeSocketUrl(d.resume_gateway_url);
          up = true; back.reset(); log("discord gateway: connected"); o.onUp?.();
        } else if (m.t === "RESUMED") { up = true; back.reset(); log("discord gateway: resumed"); o.onUp?.(); }
        else if (m.t === "INTERACTION_CREATE" && m.d && typeof m.d === "object") answer(m.d as DiscordInteraction);
        return;
      default: return;
    }
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    let url: string;
    try { url = resumeUrl && sessionId ? resumeUrl : await gatewayUrl(); } catch (e) {
      log(`discord gateway: ${e instanceof Error ? e.message : "connect failed"}`);
      if ((e as { fatal?: boolean }).fatal) { stopped = true; log("discord gateway: stopped (the bot token was refused)"); return; }
      schedule(); return;
    }
    if (stopped) return;
    let s: SocketLike;
    try { s = make(withQuery(url)); } catch (e) { log(`discord gateway: ${e instanceof Error ? e.message : "connect failed"}`); schedule(); return; }
    sock = s;
    s.addEventListener("message", (ev) => { const t = textOf(ev.data); if (t !== null && sock === s) onMessage(s, t); });
    s.addEventListener("error", () => { /* a close event follows */ });
    s.addEventListener("close", (ev) => {
      if (sock !== s) return;
      sock = null; up = false; stopBeat();
      const code = typeof ev.code === "number" ? ev.code : 0;
      if (DISCORD_FATAL.has(code)) { stopped = true; log(`discord gateway: stopped (close ${code}: the token, intents or version were refused)`); return; }
      if (DISCORD_NO_RESUME.has(code)) { sessionId = null; seq = null; resumeUrl = null; }
      if (!stopped) { log(`discord gateway: closed (${code || "no code"}), reconnecting`); schedule(); }
    });
  };

  void connect();
  return {
    platform: "discord",
    connected: () => up,
    close: async () => { stopped = true; up = false; stopBeat(); if (timer) { clearTimeout(timer); timer = null; } const s = sock; sock = null; try { s?.close(1000); } catch { /* gone */ } },
  };
}
