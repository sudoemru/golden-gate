/**
 * Owner API — a read-only local HTTP view of the team for the owner's own tooling (dashboards, scripts, a status bar).
 *
 *   GET /v1/ping        {ok, team, role}
 *   GET /v1/members     roster with role, effective role and capabilities; revoked members; owner transfers
 *   GET /v1/policies    the signed team policy now in force (version, hash, quorum, route, rules)
 *   GET /v1/approvals   asks with their state, who answered and how long it took  [?state=pending|approved|denied|expired]
 *   GET /v1/roles       the role/capability matrix
 *
 * POSTURE
 *  - READ-ONLY. There is no route that changes anything and no flag that adds one: roles, revocations and policy
 *    stay with the owner's CLI, where they are signed with the owner's key and receipted. Anything but GET is 405.
 *  - LOOPBACK ONLY. `serveOwnerApi` refuses any host but 127.0.0.1 / ::1, and the Host header must be a loopback
 *    name (DNS rebinding). No CORS headers are ever sent, so a web page cannot read it.
 *  - TOKEN FROM THE KEYCHAIN. The bearer token lives in the OS keychain entry `opengate-owner-api` (vault.ts), never
 *    in policy.json or the environment; it is sent as `Authorization: Bearer …` (never a query string, so it is not
 *    in a URL or a log), compared in constant time, and 20 wrong guesses a minute are answered 429.
 *  - OWNER ONLY. Only the device holding the team's owner key can serve it (`can(role, "owner-api")`).
 *  - Everything leaves through `redactValue`; the ledger gets `OwnerApiStarted`/`OwnerApiStopped` (with a request count)
 *    and `OwnerApiAuthFailed` — never the token, never a response body.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Ledger } from "./ledger.ts";
import { redactValue } from "./redact.ts";
import { isOwner, loadState, resolve as resolveAsk, type Ctx } from "./team-hub.ts";
import { ROLE_SUMMARY, can, capsOf, effectiveRole } from "./team-roles.ts";
import { vaultGet, vaultSet } from "./vault.ts";

export const OWNER_API_SECRET = "opengate-owner-api";
export const OWNER_API_PORT = 4715;
const MIN_TOKEN = 32;

export type OwnerView = {
  ping(): Promise<unknown>;
  members(): Promise<unknown>;
  policies(): Promise<unknown>;
  approvals(state?: string): Promise<unknown>;
};

/** The view over a live team context. Throws unless this device holds the owner key. */
export function ownerView(c: Ctx, cacheMs = 3000): OwnerView {
  if (!isOwner(c) || !can("owner", "owner-api")) throw new Error("the Owner API is served by the team owner's device only");
  let cached: { at: number; st: Awaited<ReturnType<typeof loadState>> } | null = null;
  const state = async () => {
    const now = Date.now();
    if (!cached || now - cached.at > cacheMs) cached = { at: now, st: await loadState(c) };
    return cached.st;
  };
  return {
    ping: async () => ({ ok: true, team: c.cfg.teamId, owner: c.cfg.ownerName, role: "owner" }),
    members: async () => {
      const st = await state();
      return {
        team: c.cfg.teamId, epoch: st.epoch,
        members: st.members.map((m) => ({ name: m.name, device: m.device, fingerprint: m.fp, role: m.role, effectiveRole: effectiveRole(m.role), capabilities: capsOf(m.role), addedAt: m.addedAt, lastSeen: st.lastSeen.get(m.fp) ?? null })),
        revoked: st.revoked.map((r) => ({ name: r.name, device: r.device, fingerprint: r.fp, role: r.role, at: r.at })),
        transfers: st.transfers,
        refused: st.refused.reduce<Record<string, number>>((o, r) => { o[r.reason] = (o[r.reason] ?? 0) + 1; return o; }, {}),
      };
    },
    policies: async () => {
      const st = await state();
      return { team: c.cfg.teamId, current: st.policy ? { version: st.policy.version, hash: st.policy.hash, ts: st.policy.ts, body: st.policy.body } : null, appliedBy: st.policy ? st.acks.filter((a) => a.version === st.policy!.version).map((a) => a.name) : [] };
    },
    approvals: async (want) => {
      const st = await state();
      const now = c.now().getTime();
      const rows = st.asks.map((a) => {
        const r = resolveAsk(st, a.requestId, now);
        return { requestId: a.requestId, requester: a.requester.name, toolName: a.toolName, summary: a.summary, ruleId: a.ruleId, askedAt: a.ts, state: r?.state ?? "unknown", needed: r?.needed ?? null, approvedBy: r?.approvals ?? [], deniedBy: r?.deniedBy ?? null, latencyMs: r?.latencyMs ?? null };
      });
      return { team: c.cfg.teamId, approvals: want ? rows.filter((x) => x.state === want) : rows };
    },
  };
}

export type OwnerApiOptions = { port?: number; host?: string; token: string; view: OwnerView; ledger?: Ledger; sessionId?: string };
export type OwnerApiHandle = { url: string; port: number; requests(): number; close(): Promise<void> };

const eq = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "[::1]"]);
const hostName = (h: string | undefined): string => { const s = (h ?? "").toLowerCase(); return s.startsWith("[") ? s.slice(0, s.indexOf("]") + 1) : s.split(":")[0]!; };

export async function serveOwnerApi(o: OwnerApiOptions): Promise<OwnerApiHandle> {
  const host = o.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new Error(`refusing to bind ${host}: the Owner API is loopback-only`);
  if (o.token.length < MIN_TOKEN) throw new Error(`the Owner API token must be at least ${MIN_TOKEN} characters (opengate team hub api token makes one)`);
  const sessionId = o.sessionId ?? "owner-api";
  const hits: number[] = [];
  let requests = 0, failures = 0;
  const note = (eventType: string, payload: Record<string, unknown>): void => { try { o.ledger?.append({ agent: "opengate", sessionId, eventType, payload }); } catch { /* receipts must not take the API down */ } };

  const send = (res: ServerResponse, code: number, body: unknown, extra: Record<string, string> = {}): void => {
    res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cross-origin-resource-policy": "same-origin", ...extra });
    res.end(JSON.stringify(redactValue(body)));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!LOOPBACK.has(hostName(req.headers.host))) { send(res, 403, { error: "bad Host header: loopback only" }); return; }
    if (req.method !== "GET") { send(res, 405, { error: "read-only API: GET only" }, { allow: "GET" }); return; }
    const now = Date.now();
    while (hits.length && now - hits[0]! > 60_000) hits.shift();
    if (hits.length >= 20) { send(res, 429, { error: "too many failed attempts; wait a minute" }, { "retry-after": "60" }); return; }
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
    if (!m || !eq(m[1]!, o.token)) {
      hits.push(now); failures++;
      if (failures === 1 || failures % 10 === 0) note("OwnerApiAuthFailed", { failures });
      send(res, 401, { error: "missing or wrong bearer token" }, { "www-authenticate": "Bearer" });
      return;
    }
    requests++;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      switch (url.pathname) {
        case "/v1/ping": send(res, 200, await o.view.ping()); return;
        case "/v1/members": send(res, 200, await o.view.members()); return;
        case "/v1/policies": send(res, 200, await o.view.policies()); return;
        case "/v1/approvals": {
          const s = url.searchParams.get("state") ?? undefined;
          if (s !== undefined && !["pending", "approved", "denied", "expired"].includes(s)) { send(res, 400, { error: "state is pending|approved|denied|expired" }); return; }
          send(res, 200, await o.view.approvals(s)); return;
        }
        case "/v1/roles": send(res, 200, { roles: ROLE_SUMMARY, capabilities: Object.fromEntries(["owner", "admin", "member", "viewer"].map((r) => [r, capsOf(r)])) }); return;
        default: send(res, 404, { error: "no such route" });
      }
    } catch (err) {
      send(res, 500, { error: String(err instanceof Error ? err.message : err).slice(0, 200) });
    }
  };

  const server: Server = createServer((req, res) => { void handle(req, res); });
  return await new Promise<OwnerApiHandle>((resolve, reject) => {
    server.on("error", reject);
    server.listen(o.port ?? OWNER_API_PORT, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : (o.port ?? OWNER_API_PORT);
      note("OwnerApiStarted", { port, host, readOnly: true });
      resolve({
        url: `http://${host === "::1" ? "[::1]" : host}:${port}`, port, requests: () => requests,
        close: () => new Promise<void>((done) => { note("OwnerApiStopped", { requests, authFailures: failures }); server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}

/** A fresh token, stored in the OS keychain. The value is returned once so the owner can hand it to their tooling. */
export function provisionOwnerToken(): string {
  const token = randomBytes(32).toString("hex");
  vaultSet(OWNER_API_SECRET, token);
  return token;
}

export const readOwnerToken = (): string | undefined => vaultGet(OWNER_API_SECRET);

