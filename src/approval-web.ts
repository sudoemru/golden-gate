/**
 * The mobile approval page (ADR-021) — NOT the panel.
 *
 * A separate, tiny listener that serves exactly two routes, both under
 * `/a/<token>`: GET shows one pending request, POST answers it. It never
 * serves the panel, the ledger, search, settings or anything else, so putting
 * it behind a tunnel or on the LAN exposes one approval at a time and nothing
 * more.
 *
 * The token is 128 random bits minted per request; only its hash is in the
 * ledger. GET never changes state (chat apps prefetch links). POST:
 *   - finds the live request by token hash (decided or expired = same 404
 *     page as an unknown token: no oracle),
 *   - requires the page's command hash to match the ledger's (the operator
 *     answers what they saw),
 *   - requires a fresh TOTP code to APPROVE when a second factor is
 *     configured (deny never needs one: refusing weakens nothing),
 *   - counts wrong answers per request and locks it after MAX_WEB_FAILURES,
 *   - then appends the ApprovalDecision. A decided request is not live, so
 *     the link cannot be used twice.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Ledger, opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";
import { LINK_TOKEN, eqHash } from "./approval-sign.ts";
import { MAX_WEB_FAILURES, findByLink, noteWebRefused, recordDecision, shown, webFailures, type ApprovalRecord } from "./approval-state.ts";
import { totpCheck, totpConfigured } from "./totp.ts";
import { markWebServer } from "./approval-health.ts";
import { handleSecretRequest } from "./secret-request-web.ts";
import { FORM_BODY_MAX, type SecretRequest } from "./secret-request.ts";
import type { VaultDeps } from "./vault.ts";

export type WebDeps = {
  home?: string;
  dbPath?: string;
  now?: () => number;
  /** Called after a decision lands, e.g. to edit the Telegram message. Never throws into the response. */
  afterDecision?: (ledger: Ledger) => Promise<unknown>;
  /** Secret intake (`/s/<link>`, secret-request-web.ts): keychain deps for tests, and a hook after a value is stored (never receives it). */
  vault?: VaultDeps;
  afterStore?: (req: SecretRequest) => Promise<unknown>;
};
export type WebRequest = { method: string; path: string; body?: string; ip?: string; headers?: Record<string, string | undefined> };
export type WebResponse = { status: number; headers: Record<string, string>; body: string };

const HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CSS = "body{font:16px system-ui,sans-serif;margin:0;padding:16px;background:#111;color:#eee}main{max-width:32rem;margin:auto}pre{white-space:pre-wrap;word-break:break-word;background:#1c1c1c;padding:12px;border-radius:8px}button{font:inherit;width:100%;padding:16px;margin:8px 0;border:0;border-radius:10px}.y{background:#2e7d32;color:#fff}.n{background:#444;color:#fff}input{font:inherit;width:100%;box-sizing:border-box;padding:12px;margin:8px 0;border-radius:8px;border:1px solid #555;background:#1c1c1c;color:#eee}small{color:#999}";
export const page = (status: number, title: string, inner: string): WebResponse => ({
  status, headers: HEADERS,
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Golden Gate approval</title><style>${CSS}</style></head><body><main><h2>${esc(title)}</h2>${inner}</main></body></html>`,
});
const gone = (): WebResponse => page(404, "Not available", "<p>This link is not valid anymore — it was answered, it ran out, or it never existed. Silence is a deny.</p>");

function form(a: ApprovalRecord, token: string, needCode: boolean, now: number, note = ""): WebResponse {
  const s = shown(a);
  const mins = Math.max(0, Math.round((a.expiresAt - now) / 60_000));
  return page(200, "The gate is asking", `${note}<p><small>${esc(s.harness)} · ${esc(s.toolName)} · expires in ~${mins} min · id ${esc(a.cmdHash.slice(0, 8))}</small></p>
<pre>${esc(s.summary)}</pre><p>${esc(s.reason)}${s.risk ? `<br><small>judge ${esc(s.risk)} (advisory)</small>` : ""}</p>
<form method="post" action="/a/${token}"><input type="hidden" name="h" value="${esc(a.cmdHash.slice(0, 16))}">
${needCode ? '<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="6-digit code (to approve)">' : ""}
<button class="y" name="d" value="approve">Approve once</button><button class="n" name="d" value="deny">Deny</button></form>`);
}

export async function handleApprovalRequest(req: WebRequest, deps: WebDeps = {}): Promise<WebResponse> {
  const home = deps.home ?? opengateHome();
  const now = (deps.now ?? Date.now)();
  if (req.path.startsWith("/s/")) return handleSecretRequest(req, { ...deps, home, now: () => now, render: { page, esc } });
  const m = /^\/a\/([0-9a-f]{32})$/.exec(req.path.split("?")[0] ?? "");
  if (!m || !LINK_TOKEN.test(m[1]!) || (req.method !== "GET" && req.method !== "POST")) return gone();
  const token = m[1]!;
  const ledger = new Ledger(deps.dbPath);
  try {
    const a = findByLink(ledger, token, now);
    if (!a) return gone();
    const needCode = totpConfigured(home);
    if (req.method === "GET") return form(a, token, needCode, now);

    if (webFailures(ledger, a.nonce, now) >= MAX_WEB_FAILURES) {
      return page(429, "Locked", "<p>Too many wrong answers. This request is locked — deny it from the terminal, or let it expire (a deny).</p>");
    }
    if ((req.body ?? "").length > 2048) return gone();
    const f = new URLSearchParams(req.body ?? "");
    const decision = f.get("d");
    if (decision !== "approve" && decision !== "deny") return gone();
    const refuse = (why: string, msg: string): WebResponse => {
      noteWebRefused(ledger, a.nonce, why);
      return form(a, token, needCode, now, `<p><b>${esc(msg)}</b></p>`);
    };
    if (!eqHash(f.get("h") ?? "", a.cmdHash.slice(0, 16))) return refuse("hash-mismatch", "The command changed since this page was shown — read it again.");
    if (decision === "approve" && needCode && !totpCheck(f.get("code") ?? "", home, now)) return refuse("bad-totp", "Wrong or already-used code.");

    const r = recordDecision(ledger, a.nonce, decision, "web", now);
    if (!r.ok) return gone();
    if (deps.afterDecision) await deps.afterDecision(ledger).catch(() => {});
    return page(200, decision === "approve" ? "Approved" : "Denied", `<p>${decision === "approve" ? "Approved once. The agent may continue; this link is now spent." : "Denied. This link is now spent."}</p><p><small>${esc(redact(a.toolName))}</small></p>`);
  } finally {
    ledger.close();
  }
}

/** Per-IP brake on requests that hit no live request (token guessing). */
function limiter(max = 30, windowMs = 60_000, now: () => number = Date.now) {
  const hits = new Map<string, number[]>();
  return (ip: string): boolean => {
    const t = now();
    const arr = (hits.get(ip) ?? []).filter((x) => t - x < windowMs);
    arr.push(t); hits.set(ip, arr);
    return arr.length > max;
  };
}

export function isLoopback(host: string): boolean { return host === "127.0.0.1" || host === "::1" || host === "localhost"; }

export function createApprovalWebServer(deps: WebDeps = {}): Server {
  const over = limiter();
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const ip = req.socket.remoteAddress ?? "?";
    const send = (r: WebResponse): void => { res.writeHead(r.status, r.headers); res.end(r.body); };
    if (over(ip)) { send(page(429, "Slow down", "<p>Too many requests.</p>")); return; }
    const chunks: Buffer[] = []; let size = 0;
    // FORM_BODY_MAX: a secret form posts a 1024-character value twice, url-encoded (multibyte: 12 characters per character).
    // Past the cap the body is replaced by an over-limit marker (a cut value must never be stored; the form says "too long").
    req.on("data", (c: Buffer) => { size += c.length; if (size <= FORM_BODY_MAX) chunks.push(c); });
    req.on("end", () => {
      const h = req.headers;
      const one = (k: string): string | undefined => { const v = h[k]; return Array.isArray(v) ? v[0] : v; };
      handleApprovalRequest({ method: req.method ?? "GET", path: req.url ?? "/", body: size > FORM_BODY_MAX ? "\u0000".repeat(FORM_BODY_MAX + 1) : Buffer.concat(chunks).toString("utf8"), ip, headers: { origin: one("origin"), host: one("host"), "sec-fetch-site": one("sec-fetch-site") } }, deps)
        .then(send, () => send(page(500, "Error", "<p>Something went wrong. Nothing was decided.</p>")));
    });
  });
}

/** Listen and keep the heartbeat doctor reads. Resolves once bound. */
export async function startApprovalWeb(o: { host: string; port: number } & WebDeps): Promise<{ server: Server; port: number; stop: () => void }> {
  const server = createApprovalWebServer(o);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(o.port, o.host, resolve); });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : o.port;
  const beat = (): void => markWebServer({ host: o.host, port, totp: totpConfigured(o.home) }, o.home);
  beat();
  const timer = setInterval(beat, 30_000); timer.unref();
  return { server, port, stop: () => { clearInterval(timer); server.close(); } };
}
