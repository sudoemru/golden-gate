/**
 * `opengate bridge serve` — receives Slack interactivity and Discord interaction POSTs, answers through the signed
 * callback path (bridge-core.ts), keeps the bridges' messages tidy, and stamps the heartbeat that lets the notifier
 * offer buttons at all.
 *
 * Binds 127.0.0.1 by default: point a TLS reverse proxy or tunnel at it (Slack and Discord require HTTPS). It serves
 * exactly two POST routes, each verified against the platform's own request signature before a byte is parsed;
 * everything else is 404/405. Off unless a platform is fully configured.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Ledger, opengateHome } from "./ledger.ts";
import { OUTCOME, bridgeConfig, markBridgeLive, type BridgeConfig, type Platform } from "./bridge-core.ts";
import { slackBotChannel, handleSlackInteraction } from "./bridge-slack.ts";
import { discordBotChannel, handleDiscordInteraction } from "./bridge-discord.ts";
import { startDiscordSocket, startSlackSocket, type SocketFactory, type SocketHandle } from "./bridge-socket.ts";
import type { ApprovalChannel } from "./approval-channels.ts";
import { secretRef, type VaultDeps } from "./vault.ts";

export const BRIDGE_DEFAULT_PORT = 4715;
const MAX_BODY = 16 * 1024;

export type BridgeServeOptions = {
  port?: number; host?: string; home?: string; dbPath?: string; env?: NodeJS.ProcessEnv; vault?: VaultDeps;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>; now?: () => number;
  /** Close stale messages every this many ms (default 30 s; 0 = off). */
  reconcileMs?: number;
  /** Socket transport (Slack Socket Mode, Discord Gateway): dial out, no HTTP listener, no public HTTPS. Default off. */
  socket?: boolean;
  socketFactory?: SocketFactory;
  socketBackoff?: { minMs?: number; maxMs?: number };
  socketRand?: () => number;
  /** Status lines of the socket transports (never a token). */
  log?: (line: string) => void;
};

export type BridgeHandle = { port: number; host: string; platforms: Platform[]; close: () => Promise<void>; reconcile: () => Promise<number>; /** Socket mode: platforms whose connection is ready right now. */ connected?: () => Platform[] };

type SocketCtx = {
  opts: BridgeServeOptions; env: NodeJS.ProcessEnv; home: string; now: () => number; pull: (name: string) => string | undefined;
  slack: BridgeConfig | null; discord: BridgeConfig | null;
};

/** `bridge serve --socket`: no listener at all; each configured platform dials out. The liveness stamp is kept only while a connection is ready. */
async function serveSockets(c: SocketCtx): Promise<BridgeHandle> {
  const { opts, home, now } = c;
  const appToken = c.pull("OPENGATE_SLACK_APP_TOKEN")?.trim();
  const channels = new Map<string, ApprovalChannel>();
  const handles: SocketHandle[] = [];
  const common = { home, ...(opts.dbPath ? { dbPath: opts.dbPath } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.socketFactory ? { ws: opts.socketFactory } : {}), now, ...(opts.socketBackoff ? { backoff: opts.socketBackoff } : {}), ...(opts.socketRand ? { rand: opts.socketRand } : {}), ...(opts.log ? { log: opts.log } : {}) };
  const stamp = (): void => { if (handles.some((h) => h.connected())) markBridgeLive(home, now()); };
  if (!(c.slack && appToken) && !c.discord) throw new Error("no bridge is configured for socket mode. Slack: OPENGATE_SLACK_BOT_TOKEN, OPENGATE_SLACK_CHANNEL, OPENGATE_SLACK_USERS, OPENGATE_SLACK_APP_TOKEN (app-level token, connections:write). Discord: OPENGATE_DISCORD_BOT_TOKEN, OPENGATE_DISCORD_CHANNEL, OPENGATE_DISCORD_USERS (each in the environment or the keychain as vault:NAME).");
  if (c.slack && appToken) { channels.set("slack-bot", slackBotChannel(c.slack, opts.fetch)); handles.push(startSlackSocket({ ...common, cfg: c.slack, appToken, onUp: stamp })); }
  if (c.discord) { channels.set("discord-bot", discordBotChannel(c.discord, opts.fetch)); handles.push(startDiscordSocket({ ...common, cfg: c.discord, onUp: stamp })); }
  const beat = setInterval(stamp, 30_000);
  beat.unref();
  const reconcile = async (): Promise<number> => {
    const ledger = new Ledger(opts.dbPath);
    try { return await reconcileBridges(ledger, channels, now()); } finally { ledger.close(); }
  };
  const every = opts.reconcileMs ?? 30_000;
  const rec = every > 0 ? setInterval(() => { void reconcile().catch(() => undefined); }, every) : null;
  rec?.unref();
  return {
    port: 0, host: "socket", platforms: handles.map((h) => h.platform), reconcile,
    connected: () => handles.filter((h) => h.connected()).map((h) => h.platform),
    close: async () => { clearInterval(beat); if (rec) clearInterval(rec); await Promise.all(handles.map((h) => h.close())); },
  };
}

/** Close every bridge message whose request was decided elsewhere (terminal, Telegram, link) or ran out. */
export async function reconcileBridges(ledger: Ledger, channels: Map<string, ApprovalChannel>, now = Date.now()): Promise<number> {
  const since = new Date(now - 2 * 3600_000).toISOString();
  const rows = ledger.database.prepare("SELECT event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalNotified','ApprovalBridgeClosed') ORDER BY id").all(since) as Array<{ event_type: string; payload: string | null }>;
  const expires = new Map<string, number>(), decision = new Map<string, { d: string; via: string }>(), closed = new Set<string>();
  const notified: Array<{ nonce: string; channel: string; ref: string }> = [];
  for (const r of rows) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    const nonce = typeof p.nonce === "string" ? p.nonce : "";
    if (!nonce) continue;
    if (r.event_type === "ApprovalRequested" && typeof p.expiresAt === "number") expires.set(nonce, p.expiresAt);
    else if (r.event_type === "ApprovalDecision") { if (!decision.has(nonce)) decision.set(nonce, { d: String(p.decision), via: String(p.via ?? "") }); }
    else if (r.event_type === "ApprovalBridgeClosed") closed.add(`${nonce}:${String(p.channel)}`);
    else if (r.event_type === "ApprovalNotified" && typeof p.channel === "string" && typeof p.ref === "string") notified.push({ nonce, channel: p.channel, ref: p.ref });
  }
  let n = 0;
  for (const m of notified) {
    if (closed.has(`${m.nonce}:${m.channel}`)) continue;
    const ch = channels.get(m.channel);
    if (!ch) continue;
    const d = decision.get(m.nonce);
    const exp = expires.get(m.nonce);
    const status: keyof typeof OUTCOME | null = d ? (d.d === "approve" ? "approve" : "deny") : exp !== undefined && exp <= now ? "expired" : null;
    if (!status) continue;
    await ch.close({ channel: m.channel, ref: m.ref }, { status, ...(d?.via ? { via: d.via } : {}) }).catch(() => undefined);
    ledger.append({ agent: "opengate", sessionId: "bridge-approval", eventType: "ApprovalBridgeClosed", payload: { nonce: m.nonce, channel: m.channel, status } });
    closed.add(`${m.nonce}:${m.channel}`);
    n++;
  }
  return n;
}

export async function serveBridge(opts: BridgeServeOptions = {}): Promise<BridgeHandle> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? opengateHome();
  const host = opts.host ?? "127.0.0.1";
  const now = opts.now ?? Date.now;
  const pull = (name: string): string | undefined => env[name] || secretRef(`vault:${name}`, { ...(opts.vault ?? {}), env });
  const slack = bridgeConfig("slack", env, opts.vault);
  const discord = bridgeConfig("discord", env, opts.vault);
  if (opts.socket) return serveSockets({ opts, env, home, now, pull, slack, discord });
  const slackSecret = pull("OPENGATE_SLACK_SIGNING_SECRET")?.trim();
  const discordKey = pull("OPENGATE_DISCORD_PUBLIC_KEY")?.trim();
  const active: Array<{ platform: Platform; cfg: BridgeConfig }> = [];
  if (slack && slackSecret) active.push({ platform: "slack", cfg: slack });
  if (discord && discordKey) active.push({ platform: "discord", cfg: discord });
  if (!active.length) throw new Error("no bridge is fully configured. Slack: OPENGATE_SLACK_BOT_TOKEN, OPENGATE_SLACK_CHANNEL, OPENGATE_SLACK_USERS, OPENGATE_SLACK_SIGNING_SECRET. Discord: OPENGATE_DISCORD_BOT_TOKEN, OPENGATE_DISCORD_CHANNEL, OPENGATE_DISCORD_USERS, OPENGATE_DISCORD_PUBLIC_KEY (each in the environment or the keychain as vault:NAME).");
  const channels = new Map<string, ApprovalChannel>();
  if (slack) channels.set("slack-bot", slackBotChannel(slack, opts.fetch));
  if (discord) channels.set("discord-bot", discordBotChannel(discord, opts.fetch));

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: string, type = "text/plain; charset=utf-8"): void => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" });
      res.end(body);
    };
    const path = (req.url ?? "").split("?")[0];
    const target = path === "/slack/interact" ? "slack" : path === "/discord/interact" ? "discord" : null;
    if (!target) { send(404, "not found"); return; }
    if (req.method !== "POST") { send(405, "POST only"); return; }
    const on = active.find((a) => a.platform === target);
    if (!on) { send(404, "not configured"); return; }
    let raw = ""; let big = false;
    req.on("data", (c: Buffer) => { raw += c.toString("utf8"); if (!big && raw.length > MAX_BODY) { big = true; send(413, "too large"); req.destroy(); } });
    req.on("end", () => {
      if (big) return;
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
      const ledger = new Ledger(opts.dbPath);
      const done = (a: { status: number; body: string; type?: string }): void => { ledger.close(); send(a.status, a.body, a.type); };
      try {
        if (target === "slack") {
          void handleSlackInteraction(raw, headers, { ledger, home, cfg: on.cfg, signingSecret: slackSecret!, ...(opts.fetch ? { fetch: opts.fetch } : {}), now }).then(done, () => done({ status: 500, body: "error" }));
        } else done(handleDiscordInteraction(raw, headers, { ledger, home, cfg: on.cfg, publicKey: discordKey!, now }));
      } catch { done({ status: 500, body: "error" }); }
    });
  });

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(opts.port ?? BRIDGE_DEFAULT_PORT, host, resolve); });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? BRIDGE_DEFAULT_PORT);
  markBridgeLive(home, now());
  const beat = setInterval(() => markBridgeLive(home, now()), 30_000);
  beat.unref();
  const reconcile = async (): Promise<number> => {
    const ledger = new Ledger(opts.dbPath);
    try { return await reconcileBridges(ledger, channels, now()); } finally { ledger.close(); }
  };
  const every = opts.reconcileMs ?? 30_000;
  const rec = every > 0 ? setInterval(() => { void reconcile().catch(() => undefined); }, every) : null;
  rec?.unref();
  return {
    port, host, platforms: active.map((a) => a.platform), reconcile,
    close: () => new Promise<void>((done) => { clearInterval(beat); if (rec) clearInterval(rec); server.closeAllConnections?.(); server.close(() => done()); }),
  };
}
