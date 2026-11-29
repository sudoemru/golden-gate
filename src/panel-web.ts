/**
 * `opengate panel serve` — the web panel: overview, War Room (live stream by agent lane), approvals (read-only),
 * memory browser with receipts, friction/coach, team, fleet lanes.
 *
 * LOCAL-FIRST, READ-ONLY, AND IT CANNOT APPROVE. There is no endpoint that changes anything: the server only answers
 * GET (plus one login POST in share mode). Approvals stay on the secure channels (signed Telegram/Slack/Discord
 * buttons, the one-time web page, `opengate approve`, `opengate live`); this panel lists what waits and which channel
 * answers it. An agent that reads the panel's token therefore learns nothing it could approve with.
 *
 * Network posture:
 *  - default: binds 127.0.0.1; Host must be a loopback name (DNS rebinding); a per-run token, exchanged on first visit
 *    for an HttpOnly SameSite=Strict cookie and then removed from the URL (history, Referer).
 *  - `--share`: a read-only mode for showing the panel to someone else. Needs a configured TOTP. The operator gets ONE
 *    link `/s/<128-bit token>` (only its hash is kept). Opening it shows a code form; a valid TOTP code spends the
 *    link and starts a time-boxed session. Five wrong codes burn the link. Sessions are in memory and die with the
 *    process. Binding a non-loopback host is refused unless `--share` is on with TOTP configured — and even then the
 *    traffic is plain HTTP, so put TLS (a reverse proxy, a tunnel) in front.
 *
 * Headers: CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'` — the page runs one
 * served script, no inline script/style/handler — plus nosniff, no-referrer, frame denial, no-store.
 * CSRF: no state-changing endpoint exists; the login form carries an HMAC token bound to its link, the cookie is
 * SameSite=Strict, and a POST with a foreign Origin is refused.
 */
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Ledger, opengateHome } from "./ledger.ts";
import { totpCheck, totpConfigured } from "./totp.ts";
import { redact, redactValue as redactDeep } from "./redact.ts";
import { PANEL_CSS, PANEL_JS } from "./panel-web-assets.ts";
import { fleetRunsView } from "./fleet-conductor.ts";
import { markPresence } from "./approver-panel.ts";
import { loadPolicy } from "./policy.ts";
import { approvalPanel } from "./approval-ttl.ts";
import { APPROVE_SESSION_MS, linuxPeerCheck, makeApproveGate, type PeerCheck } from "./panel-approve.ts";
import { WAR_ROWS_SQL, warmTails, approvalsView, chainStatus, factReceipts, fleetView, frictionView, memoryView, overviewGlance, overviewLate, overviewView, stopChainCheck, stopFrictionWorker, teamView, warItem, warSnapshot } from "./panel-web-data.ts";

export const WEB_DEFAULT_PORT = 4714;
const MAX_CLIENTS = 16;
const SHARE_FAILS = 5;
const PAGES: ReadonlyArray<[string, string]> = [["/", "Overview"], ["/war", "War Room"], ["/approvals", "Approvals"], ["/memory", "Memory"], ["/fleet", "Fleet"], ["/friction", "Friction"], ["/team", "Team"]];
const PAGE_KEY: Record<string, string> = { "/": "overview", "/war": "war", "/approvals": "approvals", "/memory": "memory", "/fleet": "fleet", "/friction": "friction", "/team": "team" };

export class PanelBindError extends Error {}
export const isLoopbackHost = (h: string): boolean => h === "127.0.0.1" || h === "::1" || h === "localhost" || h === "[::1]";

/** The bind rule in one place so the CLI and the tests agree: loopback always; anything else only as `--share` with TOTP. */
export function checkBind(host: string, share: boolean, home: string): void {
  if (share && !totpConfigured(home)) throw new PanelBindError("--share needs a TOTP second factor: run `opengate approve-web totp setup` first. Without it the panel stays local-only.");
  if (!isLoopbackHost(host) && !share) throw new PanelBindError(`refusing to bind ${host}: the panel is loopback-only. A non-loopback bind needs --share (read-only, TOTP-gated one-time link).`);
}

/** `--approve` rules in one place: policy opt-in, loopback only, never together with the share link. */
export function checkApprove(host: string, share: boolean, home: string): void {
  if (share) throw new PanelBindError("--approve cannot be combined with --share: a shared read-only link must never be able to answer an ask.");
  if (!isLoopbackHost(host)) throw new PanelBindError("--approve needs a loopback bind: reach the panel from another machine through `ssh -L`, never by exposing it.");
  if (!approvalPanel(loadPolicy({ home }))) throw new PanelBindError('panel approvals are off. Opt in with `"approvals": { "panel": true }` in ~/.opengate/policy.json (home policy; the default is off), then start `opengate panel serve --approve` in your own terminal.');
}

export type WebPanelOptions = {
  port?: number; host?: string; home?: string; dbPath?: string; share?: boolean;
  /** Fixed token for tests; default is random per run. */
  token?: string;
  now?: () => number; pollMs?: number;
  /** Share sessions last this long (default 30 min), absolute. */
  sessionMs?: number;
  /** The share link is valid this long (default 15 min). */
  linkMs?: number;
  /** Host names accepted besides loopback (share mode behind a proxy). */
  allowHosts?: string[];
  /** Include `Secure` on cookies (set when a TLS proxy fronts the panel). */
  secureCookies?: boolean;
  /**
   * The opt-in approve path (panel-approve.ts). Needs the home policy's `approvals.panel: true`, loopback, and no `--share`.
   * Off = `/api/approve/*` is a 404 and the page shows no button.
   */
  approve?: boolean;
  /** Fixed approve token for tests; default is random per run. */
  approveToken?: string;
  /** Who is on the other end of an approve request. Default: the Linux /proc check. */
  peerCheck?: PeerCheck;
  /** Let an approve request through when the peer cannot be resolved (non-Linux, a root-owned sshd). Operator's choice at start. */
  allowUnresolvedPeer?: boolean;
};
export type WebPanelHandle = { approveToken?: string; url: string; shareUrl?: string; port: number; host: string; token: string; close: () => Promise<void> };

const eq = (a: string, b: string): boolean => { const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest(); return timingSafeEqual(x, y); };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const SECURITY: Record<string, string> = {
  "content-security-policy": CSP, "referrer-policy": "same-origin", "x-content-type-options": "nosniff", "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow", "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "geolocation=(), camera=(), microphone=()", "cache-control": "no-store",
};

function shell(page: string, share: boolean, title: string, approve = false): string {
  const nav = PAGES.map(([href, label]) => `<a href="${href}"${PAGE_KEY[href] === page ? ' class="on"' : ""}>${esc(label)}</a>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Golden Gate</title><link rel="stylesheet" href="/assets/panel.css"></head><body data-page="${page}"><header><span class="brand">Golden Gate</span><nav>${nav}</nav><span class="mode${share ? " share" : ""}">${share ? "share · read-only" : approve ? "local · approve ON" : "local · read-only"}</span></header><main id="app"><div class="empty">Loading…</div></main><footer>${approve ? "Approve is ON for this run: answering needs the one-time token from the terminal." : "Read-only. Approvals are answered on secure channels, never here."}</footer><script src="/assets/panel.js" defer></script></body></html>`;
}

const loginPage = (action: string, csrf: string, note = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Golden Gate · read-only share</title><link rel="stylesheet" href="/assets/panel.css"></head><body><form class="login" method="post" action="${esc(action)}"><h1>Golden Gate</h1><p class="dim">Read-only view. Enter the 6-digit code from the owner's authenticator.</p>${note ? `<p class="bad">${esc(note)}</p>` : ""}<input type="hidden" name="csrf" value="${esc(csrf)}"><input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="123456" autofocus><button type="submit">Open</button></form></body></html>`;

export async function serveWebPanel(opts: WebPanelOptions = {}): Promise<WebPanelHandle> {
  const home = opts.home ?? opengateHome();
  const host = opts.host ?? "127.0.0.1";
  const share = opts.share === true;
  checkBind(host, share, home);
  if (opts.approve) checkApprove(host, share, home);
  const gate = opts.approve ? makeApproveGate({ ...(opts.approveToken ? { token: opts.approveToken } : {}) }) : null;
  const peerCheck = opts.peerCheck ?? linuxPeerCheck;
  const now = opts.now ?? Date.now;
  const pollMs = opts.pollMs ?? 500;
  const token = opts.token ?? randomBytes(24).toString("hex");
  const serverKey = randomBytes(32);
  const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${opts.secureCookies ? "; Secure" : ""}`;
  const allowHosts = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()));

  // share-mode state (memory only)
  const link = share ? { token: randomBytes(16).toString("hex"), until: now() + (opts.linkMs ?? 15 * 60_000), fails: 0, spent: false } : null;
  const sessions = new Map<string, number>();
  const csrfFor = (t: string): string => createHmac("sha256", serverKey).update(`csrf\0${t}`).digest("hex").slice(0, 32);
  const ipHits = new Map<string, number[]>();
  const limited = (ip: string): boolean => { const t = now(); const a = (ipHits.get(ip) ?? []).filter((x) => t - x < 60_000); a.push(t); ipHits.set(ip, a); return a.length > 600; };

  const clients = new Set<ServerResponse>();
  const fleetStreams = new Set<ServerResponse>();
  let reader: Ledger | null = null;
  let tail: Ledger | null = null;
  let timer: NodeJS.Timeout | null = null;
  let last = 0;
  const frame = (item: Record<string, unknown>): string => `id: ${String(item.id)}\ndata: ${JSON.stringify(item)}\n\n`;
  type Row = Parameters<typeof warItem>[0];

  const pump = (): void => {
    if (!tail) return;
    try {
      const maxSeen = (tail.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
      const rows = tail.database.prepare(WAR_ROWS_SQL).all(last) as Row[];
      for (const r of rows) { last = r.id; const f = frame(warItem(r)); for (const c of clients) if (!c.writableNeedDrain) c.write(f); }
      if (!rows.length) last = Math.max(last, maxSeen);
    } catch { /* one bad tick does not end the stream */ }
  };
  const startTail = (): void => {
    if (timer) return;
    tail = new Ledger(opts.dbPath);
    last = (tail.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
    timer = setInterval(pump, pollMs);
  };
  const stopTail = (): void => { if (timer) clearInterval(timer); timer = null; tail?.close(); tail = null; };
  const beat = setInterval(() => { for (const c of clients) if (!c.writableNeedDrain) c.write(": keep-alive\n\n"); }, 15_000);
  beat.unref();

  const cookieOf = (req: IncomingMessage, name: string): string => {
    for (const part of String(req.headers.cookie ?? "").split(";")) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim(); }
    return "";
  };
  const authed = (req: IncomingMessage, url: URL): boolean => {
    if (share) {
      const sid = cookieOf(req, "og_share");
      const exp = sid ? sessions.get(sid) : undefined;
      if (exp === undefined) return false;
      if (exp <= now()) { sessions.delete(sid); return false; }
      return true;
    }
    return eq(cookieOf(req, "og_panel"), token) || eq(String(req.headers["x-opengate-token"] ?? ""), token) || eq(url.searchParams.get("t") ?? "", token);
  };
  const hostOk = (h: string): boolean => {
    const name = h.toLowerCase();
    if (/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(name)) return true;
    return allowHosts.size > 0 ? allowHosts.has(name.replace(/:\d{1,5}$/, "")) || allowHosts.has(name) : (share && !isLoopbackHost(host));
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, type: string, body: string, extra: Record<string, string | string[]> = {}): void => {
      res.writeHead(status, { "content-type": type, ...SECURITY, ...extra });
      res.end(body);
    };
    const json = (status: number, body: unknown): void => send(status, "application/json; charset=utf-8", JSON.stringify(body));
    const hostHeader = String(req.headers.host ?? "");
    if (!hostOk(hostHeader)) { json(421, { error: "host not allowed" }); return; }
    if (limited(req.socket.remoteAddress ?? "?")) { json(429, { error: "slow down" }); return; }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;

    // ── the opt-in approve path (panel-approve.ts): unlock with the one-time token, then answer by id ──
    if (req.method === "POST" && path.startsWith("/api/approve/")) {
      if (!gate || (path !== "/api/approve/unlock" && path !== "/api/approve/decide")) { json(404, { error: "no such endpoint" }); return; }
      if (!authed(req, url)) { json(401, { error: "not signed in" }); return; }
      const ledger = (reader ??= new Ledger(opts.dbPath));
      const refuse = (status: number, message: string, reason: string): void => {
        // a locked path stops writing: the first five wrong tokens are the evidence, the rest would only be ledger spam
        if (reason !== "unlock-locked") try { ledger.append({ agent: "opengate", sessionId: "panel-web-approval", eventType: "ApprovalCallbackRefused", payload: { reason, via: "panel-web", path } }); } catch { /* the refusal still stands */ }
        json(status, { ok: false, message });
      };
      // same-origin: a browser sends Origin on every POST; a missing or foreign one is not our page
      if (req.headers.origin !== `http://${hostHeader}`) { refuse(403, "cross-origin request refused", "origin"); return; }
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) { json(415, { ok: false, message: "JSON only" }); return; }
      if (!eq(String(req.headers["x-opengate-csrf"] ?? ""), csrfFor(`approve:${token}`))) { refuse(403, "missing or wrong CSRF token", "csrf"); return; }
      const peer = peerCheck(req.socket);
      if (peer === "agent") { refuse(403, "refused: the request comes from a process carrying an agent identity. Approvals are the operator's call.", "agent-peer"); return; }
      if (peer === "unknown" && !opts.allowUnresolvedPeer) { refuse(403, "refused: could not tell who is on the other end of this connection (start with --allow-unresolved-peer if that is only your ssh tunnel).", "peer-unknown"); return; }
      let raw = ""; let big = false;
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); if (!big && raw.length > 2048) { big = true; json(413, { ok: false, message: "too large" }); req.destroy(); } });
      req.on("end", () => {
        if (big) return;
        let body: Record<string, unknown>;
        try { const b: unknown = JSON.parse(raw); body = b && typeof b === "object" && !Array.isArray(b) ? b as Record<string, unknown> : {}; } catch { json(400, { ok: false, message: "bad JSON" }); return; }
        const t = now();
        try {
          if (path === "/api/approve/unlock") {
            const r = gate.unlock(String(body.token ?? "").slice(0, 40), t);
            if (!r.ok) { refuse(r.status, r.message, r.status === 429 ? "unlock-locked" : "bad-token"); return; }
            ledger.append({ agent: "opengate", sessionId: "panel-web-approval", eventType: "PanelApproveUnlocked", payload: { via: "panel-web", expiresAt: r.expires } });
            send(200, "application/json; charset=utf-8", JSON.stringify({ ok: true, message: "Unlocked.", expiresInSec: Math.round(APPROVE_SESSION_MS / 1000) }), { "set-cookie": `og_approve=${r.sid}; ${cookieFlags}; Max-Age=${Math.round(APPROVE_SESSION_MS / 1000)}` });
            return;
          }
          const sid = cookieOf(req, "og_approve");
          const r = gate.answer(ledger, home, { id8: String(body.id ?? ""), decision: String(body.decision ?? ""), ...(typeof body.code === "string" ? { code: body.code.slice(0, 16) } : {}) }, sid, t);
          json(r.status, r.body);
        } catch (err) {
          json(500, { ok: false, message: redact(String(err instanceof Error ? err.message : err)).slice(0, 200) });
        }
      });
      return;
    }

    // ── the single POST in the whole panel (besides approve): the share login ──
    if (req.method === "POST") {
      const m = /^\/s\/([0-9a-f]{32})$/.exec(path);
      if (!share || !link || !m) { json(405, { error: "this panel is read-only: it has no write endpoint" }); return; }
      const origin = req.headers.origin;
      if (origin && origin !== `http://${hostHeader}` && origin !== `https://${hostHeader}`) { json(403, { error: "cross-origin request refused" }); return; }
      let raw = ""; let big = false;
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); if (!big && raw.length > 512) { big = true; json(413, { error: "too large" }); req.destroy(); } });
      req.on("end", () => {
        if (big) return;
        const t = m[1]!;
        const f = new URLSearchParams(raw);
        const gone = (): void => send(404, "text/html; charset=utf-8", loginPage("/", "", "This link is no longer valid."));
        if (link.spent || link.fails >= SHARE_FAILS || now() > link.until || !eq(t, link.token)) { gone(); return; }
        if (!eq(f.get("csrf") ?? "", csrfFor(t))) { link.fails++; send(403, "text/html; charset=utf-8", loginPage(`/s/${t}`, csrfFor(t), "Form expired — reload and try again.")); return; }
        if (!totpCheck(String(f.get("code") ?? ""), home, now())) {
          link.fails++;
          send(401, "text/html; charset=utf-8", loginPage(`/s/${t}`, csrfFor(t), link.fails >= SHARE_FAILS ? "Too many wrong codes — this link is burned." : "Wrong or already-used code."));
          return;
        }
        link.spent = true;
        const sid = randomBytes(24).toString("hex");
        sessions.set(sid, now() + (opts.sessionMs ?? 30 * 60_000));
        send(303, "text/plain; charset=utf-8", "", { location: "/", "set-cookie": `og_share=${sid}; ${cookieFlags}; Max-Age=${Math.round((opts.sessionMs ?? 30 * 60_000) / 1000)}` });
      });
      return;
    }
    if (req.method !== "GET") { json(405, { error: "this panel is read-only: it has no write endpoint" }); return; }

    // static assets carry nothing private
    if (path === "/assets/panel.css") { send(200, "text/css; charset=utf-8", PANEL_CSS); return; }
    if (path === "/assets/panel.js") { send(200, "text/javascript; charset=utf-8", PANEL_JS); return; }

    // ── share login page ──
    if (share && link) {
      const m = /^\/s\/([0-9a-f]{32})$/.exec(path);
      if (m) {
        if (link.spent || link.fails >= SHARE_FAILS || now() > link.until || !eq(m[1]!, link.token)) { send(404, "text/html; charset=utf-8", loginPage("/", "", "This link is no longer valid.")); return; }
        send(200, "text/html; charset=utf-8", loginPage(`/s/${m[1]!}`, csrfFor(m[1]!)));
        return;
      }
    }

    // ── local token exchange: ?t=… becomes a cookie and disappears from the URL ──
    if (!share && eq(url.searchParams.get("t") ?? "", token) && !path.startsWith("/api/")) {
      url.searchParams.delete("t");
      send(303, "text/plain; charset=utf-8", "", { location: `${url.pathname}${url.search}`, "set-cookie": `og_panel=${token}; ${cookieFlags}` });
      return;
    }
    if (!authed(req, url)) {
      if (path.startsWith("/api/")) json(401, { error: "not signed in" });
      else send(share ? 403 : 403, "text/plain; charset=utf-8", share ? "opengate panel: this is a read-only share. Open the one-time link the owner sent you.\n" : "opengate panel: bad or missing token. Use the URL the command printed.\n");
      return;
    }

    if (PAGE_KEY[path]) { send(200, "text/html; charset=utf-8", shell(PAGE_KEY[path]!, share, PAGES.find((p) => p[0] === path)![1], !!gate)); return; }

    if (path === "/api/fleet/stream") {
      if (clients.size + fleetStreams.size >= MAX_CLIENTS) { json(503, { error: "too many open streams" }); return; }
      res.writeHead(200, { "content-type": "text/event-stream", ...SECURITY, connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      let seen = -1;
      const tick = (): void => {
        try {
          const v = fleetRunsView(home);
          if (v.rev === seen) return;
          seen = v.rev;
          res.write(`id: ${v.rev}\ndata: ${JSON.stringify(redactDeep(v))}\n\n`);
        } catch { /* one bad tick does not end the stream */ }
      };
      tick();
      const iv = setInterval(tick, pollMs);
      fleetStreams.add(res);
      req.on("close", () => { clearInterval(iv); fleetStreams.delete(res); });
      return;
    }

    if (path === "/api/stream") {
      if (clients.size >= MAX_CLIENTS) { json(503, { error: "too many open streams" }); return; }
      res.writeHead(200, { "content-type": "text/event-stream", ...SECURITY, connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      const resumeRaw = req.headers["last-event-id"] ?? url.searchParams.get("last");
      const resume = typeof resumeRaw === "string" && /^\d{1,15}$/.test(resumeRaw) ? Number(resumeRaw) : -1;
      if (!timer) startTail();
      if (resume >= 0 && resume < last) for (const r of tail!.database.prepare(WAR_ROWS_SQL).all(resume) as Row[]) res.write(frame(warItem(r)));
      res.write(`: live after #${last}\n\n`);
      clients.add(res);
      req.on("close", () => { clients.delete(res); if (!clients.size) stopTail(); });
      return;
    }

    const ledger = (reader ??= new Ledger(opts.dbPath));
    const t = now();
    try {
      switch (path) {
        case "/api/meta":
          json(200, gate
            ? { mode: "local", readOnly: false, approve: true, unlocked: gate.session(cookieOf(req, "og_approve"), t), csrf: csrfFor(`approve:${token}`), totp: totpConfigured(home), locked: gate.locked }
            : { mode: share ? "share" : "local", readOnly: true, approve: false });
          return;
        case "/api/overview": json(200, overviewView(ledger, home, t, opts.dbPath)); return;
        case "/api/overview/glance": json(200, overviewGlance(ledger)); return;
        case "/api/overview/late": json(200, overviewLate(ledger, t)); return;
        case "/api/chain": json(200, chainStatus(t, opts.dbPath)); return;
        case "/api/war": {
          const b = url.searchParams.get("before");
          const before = b !== null && /^\d{1,15}$/.test(b) ? Number(b) : undefined;
          json(200, warSnapshot(ledger, { now: t, ...(before !== undefined ? { before } : {}) }));
          return;
        }
        case "/api/approvals":
          // An operator who has unlocked approving and is looking at this page IS the "someone is watching" the gate's panel approver
          // waits for (approver-panel.ts): asks in auto/bypass mode are routed here instead of auto-denied. Never without an unlocked session.
          if (gate && url.searchParams.get("watch") === "1" && gate.session(cookieOf(req, "og_approve"), t)) markPresence(home, t);
          json(200, approvalsView(ledger, home, t));
          return;
        case "/api/memory": json(200, memoryView(ledger, { q: url.searchParams.get("q"), kind: url.searchParams.get("kind") })); return;
        case "/api/fact": {
          const id = Number(url.searchParams.get("id"));
          const f = Number.isInteger(id) && id > 0 ? factReceipts(ledger, id) : null;
          if (!f) json(404, { error: "no such fact" }); else json(200, f);
          return;
        }
        case "/api/friction": json(200, frictionView(ledger, t, 14, opts.dbPath)); return;
        case "/api/team": json(200, teamView(ledger, home)); return;
        case "/api/fleet": json(200, fleetView(ledger, t)); return;
        case "/api/fleet/runs": json(200, redactDeep(fleetRunsView(home))); return;
        default: json(404, { error: "no such page" });
      }
    } catch (err) {
      json(500, { error: redact(String(err instanceof Error ? err.message : err)).slice(0, 200) });
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(opts.port ?? WEB_DEFAULT_PORT, host, () => {
      // Start the chain walk now, in a worker: by the time someone opens the page it may already be done.
      chainStatus(now(), opts.dbPath);
      // Same for the Friction page on a large ledger: its worker starts now, the page finds the result waiting.
      try { frictionView((reader ??= new Ledger(opts.dbPath)), now(), 14, opts.dbPath); } catch { /* the page will say so */ }
      void warmTails((reader ??= new Ledger(opts.dbPath)), home, opts.dbPath, now);
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? WEB_DEFAULT_PORT);
      const shown = host === "::1" ? "[::1]" : host;
      resolve({
        url: share ? `http://${shown}:${port}/` : `http://${shown}:${port}/?t=${token}`,
        ...(link ? { shareUrl: `http://${shown}:${port}/s/${link.token}` } : {}),
        port, host, token,
        ...(gate ? { approveToken: gate.token } : {}),
        close: () => new Promise<void>((done) => {
          clearInterval(beat); stopTail(); stopChainCheck(); stopFrictionWorker(); reader?.close(); reader = null;
          for (const c of clients) c.end();
          for (const c of fleetStreams) c.end();
          clients.clear(); fleetStreams.clear(); sessions.clear();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}
