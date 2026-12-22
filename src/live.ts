/**
 * `opengate live` — a LIVE activity panel for the gate. Not the readout (`opengate panel`): this one is small,
 * phone-sized, and answers the question "what is my agent doing right now, and is anything waiting for me?".
 *
 *  - SSE tail of the gated calls (GateDecision) and of the approval traffic, from the ledger — no extra state.
 *  - Pending approvals from ANY channel (Telegram, panel, Hermes-deferred, web), with Approve / Deny buttons.
 *  - Recent denials and asks with the reason, per-agent gate coverage, the restore points (checkpoints).
 *
 * THE WRITE PATH IS THE SAME ONE TELEGRAM USES, not a lighter one. A button here carries the very same HMAC
 * callback (`signCallback`, approval-sign.ts) a Telegram button carries: bound to nonce, command hash, expiry and
 * decision, keyed with the local `approval-secret`. `POST /api/decide` hands that string to `verifyCallback`
 * against the ledger's own record; a forged, stale, edited or replayed one is refused and receipted
 * (`ApprovalCallbackRefused`). On top, the same gates the one-time web page applies: a fresh TOTP code to APPROVE
 * when one is configured (deny never needs one), and the shared wrong-answer lockout. Team asks are NOT answerable
 * here (they need the device key + role check of the Telegram/terminal path) — they show read-only.
 * The only thing the panel adds is a bearer token: no token, no page, no buttons.
 *
 * Network posture (docs/guides/panel.md): binds 127.0.0.1 and nothing else — there is no host option, on purpose.
 * Reach it from a phone through `ssh -L`. Host header must be a loopback name (DNS rebinding), a POST must carry
 * the token in a header, JSON, and a same-origin `Origin`. Nothing is loaded from anywhere (CSP default-src 'none').
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { opengateHome, Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { newToken, tokenMatches } from "./panel.ts";
import { approvalChats, makeApi, type Api, type TelegramEnv } from "./approver-telegram.ts";
import { randomInt } from "node:crypto";
import { approvalSecret, signCallback, verifyCallback } from "./approval-sign.ts";
import { grantFromRequest } from "./standing.ts";
import { BUTTON_SPANS } from "./standing.ts";
import { parseStandingSpan, standingEnabled, standingMaxMs } from "./approval-ttl.ts";
import { loadPolicy } from "./policy.ts";
import { MAX_WEB_FAILURES, liveApprovals, noteWebRefused, webFailures, shown } from "./approval-state.ts";
import { totpCheck, totpConfigured } from "./totp.ts";
import { markPresence } from "./approver-panel.ts";
import { checkpointPoints } from "./checkpoint.ts";
import { COVERAGE_TOOLS, coverage } from "./doctor.ts";
import { livePage } from "./live-page.ts";

export const LIVE_DEFAULT_PORT = 4713;
const MAX_CLIENTS = 16;
const MAX_BODY = 4096;
const STREAM_TYPES = ["GateDecision", "ApprovalRequested", "ApprovalDecision", "ApprovalChannelFailed", "ApprovalCallbackRefused", "CheckpointRestored"];

export type LiveOptions = {
  port?: number;
  token?: string;
  dbPath?: string;
  home?: string;
  /** SSE tail poll interval. */
  pollMs?: number;
  /** Stamp `panel-presence.json` while a browser is attached, so `ask`s in auto mode may be routed to the panel (approver-panel.ts). Off by default. */
  presence?: boolean;
  /**
   * The pairing code (second factor for APPROVE when no TOTP is configured). It exists only in this process and on the
   * operator's phone (sendPairCode); it is never printed, never in the URL, never in the ledger. Absent = Approve is
   * disabled in the panel (Deny still works): a token alone must not be able to approve (see decide()).
   */
  pairCode?: string;
  now?: () => number;
};

type Row = { id: number; ts: string; agent: string; session_id: string; event_type: string; tool_name: string | null; payload: string | null };
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One stream/list item. Strings are redacted and clipped; a sealed payload shows as such. */
export function liveItem(r: Row): Record<string, unknown> {
  const base = { id: r.id, ts: r.ts, agent: r.agent, session: r.session_id.slice(0, 8), type: r.event_type, tool: r.tool_name };
  if (!r.payload || r.payload.startsWith("enc:")) return { ...base, summary: r.payload ? "(sealed)" : "" };
  let p: Record<string, unknown>;
  try { p = JSON.parse(r.payload) as Record<string, unknown>; } catch { return { ...base, summary: "" }; }
  const s = (v: unknown, n: number): string => (typeof v === "string" ? redact(clip(v, n)) : "");
  if (r.event_type === "GateDecision") {
    const judge = p.judge as { risk?: unknown } | undefined;
    return {
      ...base, decision: String(p.decision ?? ""), reason: s(p.reason, 300), summary: s(p.summary, 240),
      ...(typeof p.rule === "string" ? { rule: s(p.rule, 80) } : {}),
      ...(typeof judge?.risk === "number" ? { risk: judge.risk } : {}),
      ...(p.checkpoint ? { checkpoint: true } : {}),
    };
  }
  if (r.event_type === "ApprovalRequested") return { ...base, nonce8: s(p.nonce, 24).slice(0, 8), via: s(p.via, 20), summary: s(p.summary, 240), reason: s(p.reason, 200) };
  if (r.event_type === "ApprovalDecision") return { ...base, nonce8: s(p.nonce, 24).slice(0, 8), decision: String(p.decision ?? ""), via: s(p.via, 20), ...(typeof p.chat === "string" ? { chat: s(p.chat, 20) } : {}), summary: "" };
  return { ...base, summary: s(p.reason ?? p.detail ?? p.why ?? p.checkpoint, 200) };
}

/** The last non-allow gate decisions, newest first. Bounded: it reads the newest 2000 decisions, never the whole table. */
export function recentNonAllow(ledger: Ledger, limit = 40, candidateIds?: readonly number[]): Array<Record<string, unknown>> {
  // `candidateIds` (newest first): the panel already knows which of the newest 2000 gate rows can match and asks only for those.
  const rows = candidateIds
    ? (candidateIds.length ? ledger.database.prepare(`SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE id IN (${candidateIds.map(() => "?").join(",")}) ORDER BY id DESC`).all(...candidateIds) as Row[] : [])
    : ledger.database.prepare("SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE event_type = 'GateDecision' ORDER BY id DESC LIMIT 2000").all() as Row[];
  const out: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    if (!r.payload || r.payload.startsWith("enc:") || !/"decision":"(?:deny|ask)"/.test(r.payload)) continue;
    out.push(liveItem(r));
    if (out.length >= limit) break;
  }
  return out;
}

export type CoverRowOut = { agent: string; total: number; covered: number; pct: number };
export function coverageByAgent(ledger: Ledger, days = 7, now = Date.now()): CoverRowOut[] {
  return aggregateCoverage(coverage(ledger, new Date(now - days * 86_400_000).toISOString(), COVERAGE_TOOLS).rows);
}

/** Per-agent totals from paired coverage rows (shared with the web panel, which pairs rows it keeps in memory). */
export function aggregateCoverage(rows: ReadonlyArray<{ agent: string; covered: boolean; blocked?: number | null }>): CoverRowOut[] {
  const by = new Map<string, { total: number; covered: number }>();
  for (const r of rows) {
    if (!r.covered && r.blocked === 1) continue; // the call never ran: neither an execution nor a bypass
    const t = by.get(r.agent) ?? by.set(r.agent, { total: 0, covered: 0 }).get(r.agent)!;
    t.total++;
    if (r.covered) t.covered++;
  }
  return [...by.entries()].map(([agent, t]) => ({ agent, ...t, pct: t.total ? t.covered / t.total : 1 })).sort((a, b) => b.total - a.total);
}

/** Pending asks from every channel, each with its signed buttons. The signature is minted here, per request, from the local secret. */
export function pendingView(ledger: Ledger, home: string, now: number): unknown[] {
  const secret = approvalSecret(home);
  let spans: Array<"1d" | "7d"> = [];
  try { const pol = loadPolicy({ home }); spans = standingEnabled(pol) ? BUTTON_SPANS.filter((x) => (parseStandingSpan(x) ?? Infinity) <= standingMaxMs(pol)) : []; } catch { spans = []; }
  return liveApprovals(ledger, now).map((a) => {
    const rec = { nonce: a.nonce, cmdHash: a.cmdHash, expiresAt: a.expiresAt };
    return {
      nonce: a.nonce, id8: a.nonce.slice(0, 8), via: a.via, askedAt: a.askedAt, expiresAt: a.expiresAt, ...shown(a),
      team: a.team === true,
      ...(a.team ? {} : { approve: signCallback(secret, rec, "approve"), deny: signCallback(secret, rec, "deny") }),
      // 1 gün / 7 gün (standing.ts): only for an ask that carries the gate's fingerprint, and only what the policy's cap allows.
      ...(!a.team && a.standing && spans.length ? { approveFor: Object.fromEntries(spans.map((sp) => [sp, signCallback(secret, rec, "approve", sp)])) } : {}),
    };
  });
}

export type DecideResult = { status: number; body: { ok: boolean; message: string } };

/** Wrong pairing codes a run tolerates before Approve locks until `opengate live` is restarted. */
export const PAIR_MAX_FAILS = 5;
/** The server's second-factor state for APPROVE when no TOTP is set. Default (`{}`): Approve is refused. */
export type SecondFactor = { pairCode?: string | null; pairFails?: { n: number } };

/** A fresh pairing code: 6 digits from the CSPRNG. */
export const newPairCode = (): string => String(randomInt(100_000, 1_000_000));

/** Send the pairing code to the operator's Telegram chat(s). Returns how many chats got it; 0 = no way to pair (Approve stays off). */
export async function sendPairCode(env: TelegramEnv, code: string, api?: Api, now = Date.now()): Promise<number> {
  const chats = approvalChats(env);
  if (!env.token?.trim() || !chats.length) return 0;
  const call = api ?? makeApi(env, (u, i) => globalThis.fetch(u, { ...i, signal: AbortSignal.timeout(5000) }));
  let sent = 0;
  for (const c of chats) {
    try {
      await call("sendMessage", { chat_id: c.id, text: `Golden Gate live panel opened (${new Date(now).toISOString().slice(11, 16)} UTC).\nPairing code for Approve in the panel: ${code}\nIf you did not open it, ignore this — nothing is approved without the code.` });
      sent++;
    } catch { /* one chat failing does not stop the next */ }
  }
  return sent;
}

/** What the panel asks for before an Approve: the TOTP code if one is configured, else the Telegram pairing code, else nothing can approve here. */
export function approveFactor(home: string, f: SecondFactor): "totp" | "pair" | "none" {
  if (totpConfigured(home)) return "totp";
  return f.pairCode && (f.pairFails?.n ?? 0) < PAIR_MAX_FAILS ? "pair" : "none";
}

/**
 * Answer a pending ask with a signed callback string. The sequence mirrors telegram-chat.ts handleUpdate and
 * approval-web.ts; every refusal that is evidence (forged/stale/locked) leaves a receipt, none changes a decision.
 */
export function decide(ledger: Ledger, home: string, input: { data?: unknown; code?: unknown }, now = Date.now(), factor: SecondFactor = {}, via = "live"): DecideResult {
  const refuse = (status: number, message: string, reason: string, nonce?: string): DecideResult => {
    ledger.append({ agent: "opengate", sessionId: "live-approval", eventType: "ApprovalCallbackRefused", payload: { reason, via, ...(nonce ? { nonce } : {}) } });
    return { status, body: { ok: false, message } };
  };
  if (typeof input.data !== "string" || input.data.length > 80) return refuse(400, "not a signed answer", "malformed");
  const v = verifyCallback(input.data, approvalSecret(home), (n) => liveApprovals(ledger, now).find((a) => a.nonce === n) ?? null, now);
  if (!v.ok) {
    return refuse(v.reason === "malformed" ? 400 : v.reason === "unknown" || v.reason === "expired" ? 409 : 403,
      v.reason === "unknown" || v.reason === "expired" ? "No longer waiting — answered, or it ran out (silence is a deny)." : "Refused — this button is not valid.", v.reason, v.nonce);
  }
  const live = liveApprovals(ledger, now).find((a) => a.nonce === v.nonce);
  if (!live) return refuse(409, "No longer waiting — answered, or it ran out (silence is a deny).", "unknown", v.nonce);
  if (live.team) return refuse(403, "A team ask is answered with your device key — use Telegram or `opengate approve`.", "team-not-answerable-here", v.nonce);
  if (webFailures(ledger, v.nonce, now) >= MAX_WEB_FAILURES) return refuse(429, "Too many wrong answers. This request is locked — deny it from the terminal, or let it expire (a deny).", "locked", v.nonce);
  if (v.decision === "approve") {
    // The bearer token alone must never approve: an agent runs as the same Unix user and can find a token (browser
    // history, a terminal log, a panel it started itself). So Approve needs a secret the agent cannot read: the TOTP
    // code, or the pairing code that went to the operator's phone. Neither available = no Approve here (Deny works).
    const kind = approveFactor(home, factor);
    if (kind === "none") {
      const locked = (factor.pairFails?.n ?? 0) >= PAIR_MAX_FAILS;
      return refuse(locked ? 429 : 403, locked ? "Too many wrong pairing codes. Approve is locked until `opengate live` is restarted." : "Approve is off in the panel: it needs a TOTP code (opengate approve-web totp setup) or a Telegram pairing code. Answer in Telegram or `opengate approve`; Deny works here.", locked ? "pair-locked" : "no-second-factor", v.nonce);
    }
    if (kind === "totp") {
      if (!totpCheck(String(input.code ?? ""), home, now)) {
        noteWebRefused(ledger, v.nonce, "bad-totp");
        return { status: 401, body: { ok: false, message: "Wrong or already-used code." } };
      }
    } else {
      const given = String(input.code ?? "").trim();
      if (!tokenMatches(given, factor.pairCode!)) {
        if (factor.pairFails) factor.pairFails.n++;
        ledger.append({ agent: "opengate", sessionId: "live-approval", eventType: "ApprovalCallbackRefused", payload: { reason: "bad-pairing-code", via, nonce: v.nonce } });
        return { status: 401, body: { ok: false, message: "Wrong pairing code (the one Telegram sent when the panel opened)." } };
      }
    }
  }
  const mine = ledger.append({ agent: "opengate", sessionId: "live-approval", eventType: "ApprovalDecision", payload: { nonce: v.nonce, decision: v.decision, via, ...(v.span ? { for: v.span } : {}) } }).id;
  // First answer wins: two surfaces can both pass the liveness check in the same instant. The earliest row is the verdict.
  const first = ledger.database.prepare("SELECT id FROM events WHERE event_type = 'ApprovalDecision' AND payload LIKE ? ORDER BY id LIMIT 1").get(`%"nonce":"${v.nonce}"%`) as { id: number } | undefined;
  if (first && first.id !== mine) return { status: 409, body: { ok: false, message: "Someone answered first — that answer stands." } };
  let standingNote = "";
  if (v.span) {
    const g = grantFromRequest(ledger, v.nonce, parseStandingSpan(v.span) ?? 0, { via: "panel", policy: loadPolicy({ home }), now });
    standingNote = g.ok ? ` — standing grant ${g.grant.id} for ${v.span} (opengate grants / revoke)` : ` — ${g.message}`;
  }
  return { status: 200, body: { ok: true, message: `${v.decision === "approve" ? (v.span && standingNote.includes("standing grant") ? "Approved" : "Approved once") : "Denied"}: ${redact(live.toolName)} (${v.nonce.slice(0, 8)})${standingNote}` } };
}

const loopbackHost = (h: string): boolean => /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(h);

export function serveLive(opts: LiveOptions = {}): Promise<{ url: string; port: number; token: string; close: () => Promise<void> }> {
  const token = opts.token ?? newToken();
  const home = opts.home ?? opengateHome();
  const pollMs = opts.pollMs ?? 250;
  const now = opts.now ?? Date.now;
  const pairFails = { n: 0 };
  const factor = (): SecondFactor => ({ pairCode: opts.pairCode ?? null, pairFails });

  const clients = new Set<ServerResponse>();
  let reader: Ledger | null = null;
  let tail: Ledger | null = null;
  let timer: NodeJS.Timeout | null = null;
  let last = 0;
  let presenceTick = 0;
  const cache = new Map<string, { at: number; value: unknown }>();
  const cached = <T,>(key: string, ttlMs: number, make: () => T): T => {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value as T;
    const value = make();
    cache.set(key, { at: now(), value });
    return value;
  };

  const SQL = `SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE id > ? AND event_type IN (${STREAM_TYPES.map((t) => `'${t}'`).join(",")}) ORDER BY id LIMIT 200`;
  const frame = (item: Record<string, unknown>): string => `id: ${String(item.id)}\ndata: ${JSON.stringify(item)}\n\n`;

  const pump = (): void => {
    if (!tail) return;
    try {
      // Read the high-water mark FIRST: a row of ours that lands between the two queries is then picked up next tick, never skipped.
      const maxSeen = (tail.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
      const rows = tail.database.prepare(SQL).all(last) as Row[];
      for (const r of rows) {
        last = r.id;
        const f = frame(liveItem(r));
        for (const c of clients) if (!c.writableNeedDrain) c.write(f); // a stalled phone is skipped, not buffered without bound
      }
      // Rows of other types advance nothing; keep `last` from re-scanning a long run of them.
      if (!rows.length) last = Math.max(last, maxSeen);
      if (opts.presence && ++presenceTick % Math.max(1, Math.round(5000 / pollMs)) === 0) markPresence(home, now());
    } catch { /* a read error is not worth killing the stream */ }
  };
  const startTail = (): void => {
    if (timer) return;
    tail = new Ledger(opts.dbPath);
    last = (tail.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m;
    timer = setInterval(pump, pollMs);
    if (opts.presence) markPresence(home, now());
  };
  const stopTail = (): void => {
    if (timer) clearInterval(timer);
    timer = null;
    tail?.close();
    tail = null;
  };
  const beat = setInterval(() => { for (const c of clients) if (!c.writableNeedDrain) c.write(": keep-alive\n\n"); }, 15_000);
  beat.unref();

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, type: string, body: string): void => {
      res.writeHead(status, {
        "content-type": type,
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "x-robots-tag": "noindex, nofollow",
      });
      res.end(body);
    };
    const json = (status: number, body: unknown): void => send(status, "application/json; charset=utf-8", JSON.stringify(body));
    const host = String(req.headers.host ?? "");
    if (!loopbackHost(host)) { json(421, { ok: false, message: "host not allowed" }); return; }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST") {
      if (url.pathname !== "/api/decide") { json(404, { ok: false, message: "no such endpoint" }); return; }
      if (!tokenMatches(String(req.headers["x-opengate-token"] ?? ""), token)) { json(403, { ok: false, message: "bad or missing token header" }); return; }
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) { json(403, { ok: false, message: "cross-origin request refused" }); return; }
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) { json(415, { ok: false, message: "send JSON" }); return; }
      let raw = "";
      let big = false;
      req.on("data", (c: Buffer) => { raw += c.toString("utf8"); if (!big && raw.length > MAX_BODY) { big = true; json(413, { ok: false, message: "the body is too large" }); req.destroy(); } });
      req.on("end", () => {
        if (big) return;
        let body: { data?: unknown; code?: unknown };
        try { body = JSON.parse(raw) as typeof body; } catch { json(400, { ok: false, message: "the body is not JSON" }); return; }
        const ledger = new Ledger(opts.dbPath);
        try {
          const r = decide(ledger, home, body && typeof body === "object" ? body : {}, now(), factor());
          json(r.status, r.body);
        } catch (err) {
          json(500, { ok: false, message: String(err instanceof Error ? err.message : err) });
        } finally {
          ledger.close();
        }
      });
      return;
    }
    if (req.method !== "GET") { json(405, { ok: false, message: "method not allowed" }); return; }
    if (!tokenMatches(url.searchParams.get("t") ?? undefined, token)) {
      send(403, "text/plain; charset=utf-8", "opengate live: bad or missing token. Use the URL the command printed.\n");
      return;
    }
    if (url.pathname === "/") { send(200, "text/html; charset=utf-8", livePage()); return; }

    if (url.pathname === "/api/stream") {
      if (clients.size >= MAX_CLIENTS) { json(503, { ok: false, message: "too many open streams" }); return; }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      // A reconnect resumes where it stopped: replay what the ledger holds past Last-Event-ID (bounded), then go live.
      const resumeRaw = req.headers["last-event-id"] ?? url.searchParams.get("last");
      const resume = typeof resumeRaw === "string" && /^\d{1,15}$/.test(resumeRaw) ? Number(resumeRaw) : -1;
      if (!timer) startTail();
      if (resume >= 0 && resume < last) {
        const missed = tail!.database.prepare(SQL).all(resume) as Row[];
        for (const r of missed) res.write(frame(liveItem(r)));
      }
      res.write(`: live after #${last}\n\n`);
      clients.add(res);
      req.on("close", () => { clients.delete(res); if (!clients.size) stopTail(); });
      return;
    }

    // GETs only read: one handle for the server's life (opening per request cost more than the queries). Writes (decide) open their own.
    const ledger = (reader ??= new Ledger(opts.dbPath));
    try {
      const t = now();
      if (url.pathname === "/api/snapshot") {
        json(200, {
          now: t,
          pending: pendingView(ledger, home, t),
          totp: totpConfigured(home),
          factor: approveFactor(home, factor()),
          recent: cached("recent", 1000, () => recentNonAllow(ledger)),
          checkpoints: cached("checkpoints", 15_000, () => checkpointPoints(ledger, 30).map((c) => ({ id: c.cp.id, ts: c.ts, kind: c.cp.kind, copied: c.cp.copied, summary: redact(c.summary).slice(0, 160), root: redact(c.cp.root ?? c.cwd ?? "") }))),
          lastId: (ledger.database.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM events").get() as { m: number }).m,
        });
        return;
      }
      if (url.pathname === "/api/coverage") {
        // Its own endpoint and a 5-minute cache: it walks 7 days of tool results (about 1 s on a 95k-event ledger), so it must not ride on the 3-second poll.
        json(200, { coverage: cached("coverage", 300_000, () => coverageByAgent(ledger, 7, t)) });
        return;
      }
      if (url.pathname === "/api/recent") {
        const n = Math.min(200, Math.max(1, Number(url.searchParams.get("n") ?? 40) || 40));
        const rows = ledger.database.prepare(`SELECT id, ts, agent, session_id, event_type, tool_name, payload FROM events WHERE event_type IN (${STREAM_TYPES.map((x) => `'${x}'`).join(",")}) ORDER BY id DESC LIMIT ?`).all(n) as Row[];
        json(200, { items: rows.reverse().map(liveItem) });
        return;
      }
      json(404, { error: "no such endpoint" });
    } catch (err) {
      json(500, { error: String(err instanceof Error ? err.message : err) });
    }
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(opts.port ?? LIVE_DEFAULT_PORT, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? LIVE_DEFAULT_PORT);
      resolve({
        url: `http://127.0.0.1:${port}/?t=${token}`, port, token,
        close: () => new Promise<void>((done) => {
          clearInterval(beat);
          stopTail();
          reader?.close();
          reader = null;
          for (const c of clients) c.end();
          clients.clear();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}
