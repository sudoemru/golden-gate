/**
 * `opengate serve` — the panel's surface, generalised over HTTP for agents
 * instead of a browser: `POST /mcp` (the same JSON-RPC `handle()` the stdio
 * server speaks) plus a read-only, redacted `GET /api/*` mirroring the MCP
 * pull tools.
 *
 * THREE THINGS MAKE THIS A DIFFERENT THREAT MODEL FROM THE PANEL, not a copy
 * of it (docs/threat-model.md T-18):
 *
 *  - `--bind` can leave loopback. The panel refuses to; this command lets the
 *    operator choose, and prints a warning the moment they do.
 *  - The bearer token is checked on EVERY request — including loopback,
 *    including when `--bind` is left at its default. A ledger reachable
 *    without a live human URL is a different risk than one behind a page you
 *    clicked through.
 *  - `--public` hands the port to a tunnel binary (cloudflared, then ngrok —
 *    found on PATH, never downloaded) so the operator's own machine becomes
 *    reachable from the internet. That is the single most consequential
 *    thing this file can do, so every `--public` start writes a ledger
 *    receipt and the panel/doctor both raise it for 24 hours.
 *
 * The bearer value itself is never written to the ledger — only the boolean
 * `token_set`. Same rule as everywhere else: secrets live in the environment,
 * never in a row that outlives the process.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, join as joinPath } from "node:path";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore, renderGoals } from "./goals.ts";
import { ReportStore } from "./reports.ts";
import { RuleStore } from "./rules.ts";
import { NoteStore } from "./notes.ts";
import { AgentStore, renderAgents } from "./agents.ts";
import { compileContext } from "./context.ts";
import { coach, renderCoach } from "./coach.ts";
import { indexPending, renderSearch, search } from "./search.ts";
import { mcpHttp } from "./mcp-http.ts";
import { newToken, tokenMatches } from "./panel.ts";

export const DEFAULT_PORT = 4712;
const LOOPBACK = "127.0.0.1";
const MAX_BODY_BYTES = 1_048_576;

// ── the token ────────────────────────────────────────────────────────────

/**
 * OPENGATE_SERVE_TOKEN, or a fresh one. The caller (`cmdServe`) prints the
 * generated case once; a value the operator already set is theirs already.
 */
export function resolveServeToken(env: NodeJS.ProcessEnv = process.env): { token: string; generated: boolean } {
  const given = env.OPENGATE_SERVE_TOKEN;
  if (given && given.trim()) {
    const t = given.trim();
    return { token: t, generated: false };
  }
  const t = newToken();
  return { token: t, generated: true };
}

/** An explicit `opts.token` wins over the environment; only the shape differs. */
function chooseToken(given: string | undefined, env: NodeJS.ProcessEnv): { token: string; generated: boolean } {
  if (given) return { token: given, generated: false };
  return resolveServeToken(env);
}

function presentedToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header || Array.isArray(header)) return undefined;
  const parts = header.split(" ");
  return parts.length === 2 && parts[0]!.toLowerCase() === "bearer" ? parts[1] : undefined;
}

// ── receipts (T-18): the bearer value never goes in, only whether one was set ──

function recordServeStarted(
  dbPath: string | undefined,
  sessionId: string,
  info: { bind: string; public: boolean; port: number; url?: string },
): void {
  try {
    const ledger = new Ledger(dbPath);
    try {
      ledger.append({
        agent: "opengate",
        sessionId,
        eventType: "ServeStarted",
        payload: { bind: info.bind, public: info.public, port: info.port, token_set: true, ...(info.url ? { url: info.url } : {}) },
      });
    } finally {
      ledger.close();
    }
  } catch {
    // Recorder contract: fail open. A receipt that cannot be written must
    // never stop the server that is already up.
  }
}

function recordServeStopped(dbPath: string | undefined, sessionId: string): void {
  try {
    const ledger = new Ledger(dbPath);
    try {
      ledger.append({ agent: "opengate", sessionId, eventType: "ServeStopped", payload: {} });
    } finally {
      ledger.close();
    }
  } catch {
    // Same contract on the way down: a lost receipt is not a reason to hang.
  }
}

/**
 * Was the most recent `--public` start within the last 24h, and how long ago?
 * Shared by the panel (a red line) and `doctor` (a warning) — one definition
 * of "still worth asking about", per docs/threat-model.md T-18.
 */
export function recentPublicServe(events: LedgerEvent[], now: Date = new Date()): { open: boolean; ts: string | null } {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.eventType !== "ServeStarted") continue;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(event.payload ?? "{}") as Record<string, unknown>;
    } catch {
      return { open: false, ts: null };
    }
    const ageHours = (now.getTime() - Date.parse(event.ts)) / 3_600_000;
    return { open: payload.public === true && ageHours < 24, ts: event.ts };
  }
  return { open: false, ts: null };
}

// ── the tunnel (`--public`) ─────────────────────────────────────────────

const TUNNEL_BINARIES = ["cloudflared", "ngrok"] as const;
type TunnelBinaryName = (typeof TUNNEL_BINARIES)[number];

/** cloudflared, then ngrok — found on PATH, never downloaded. */
export function findTunnelBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): { name: TunnelBinaryName; path: string } | null {
  const dirs = (env.PATH ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  // Windows: cloudflared.exe / ngrok.exe, and Node reports no execute bits there at all — the old
  // `mode & 0o111` check meant `serve --public` could never find a tunnel on Windows (04.10 CI).
  const win = platform === "win32";
  for (const name of TUNNEL_BINARIES) {
    for (const dir of dirs) {
      const candidate = joinPath(dir, win ? `${name}.exe` : name);
      try {
        const st = statSync(candidate);
        if (st.isFile() && (win || (st.mode & 0o111) !== 0)) return { name, path: candidate };
      } catch {
        // Not in this PATH entry — keep looking.
      }
    }
  }
  return null;
}

export class TunnelBinaryMissingError extends Error {
  constructor() {
    super(
      [
        "opengate serve --public needs cloudflared or ngrok on PATH — neither was found.",
        "opengate never downloads these for you. Install one, then retry:",
        "  cloudflared  https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
        "  ngrok        https://ngrok.com/download",
      ].join("\n"),
    );
    this.name = "TunnelBinaryMissingError";
  }
}

function tunnelArgs(name: TunnelBinaryName, port: number): string[] {
  return name === "cloudflared" ? ["tunnel", "--url", `http://${LOOPBACK}:${port}`] : ["http", String(port)];
}

const URL_RE = /https:\/\/[^\s"'<>]+/;

/** Read the tunnel's own stdout/stderr for the URL it prints, or give up. */
export function captureTunnelUrl(child: ChildProcess, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = URL_RE.exec(buf);
      if (m) { cleanup(); resolve(m[0]); }
    };
    const onExit = (code: number | null) => { cleanup(); reject(new Error(`tunnel process exited (code ${code}) before printing a URL`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("timed out waiting for the tunnel to print its URL")); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

// ── the read-only API (same library calls the MCP tools use) ───────────────

type ApiPayload = { status: number; body: unknown };

function apiContext(ledger: Ledger, params: URLSearchParams): ApiPayload {
  const scope = params.get("scope") ?? process.cwd();
  try {
    const out = compileContext(
      {
        store: new MemoryStore(ledger), tasks: new TaskStore(ledger), goals: new GoalStore(ledger),
        reports: new ReportStore(ledger), ledger, db: ledger.database,
      },
      { scope, golden: new RuleStore(ledger).goldenIds(scope) },
    );
    return { status: 200, body: { text: out.text } };
  } catch {
    return { status: 200, body: { text: "No context available." } };
  }
}

function apiSearch(ledger: Ledger, params: URLSearchParams): ApiPayload {
  const q = params.get("q") ?? "";
  if (!q.trim()) return { status: 400, body: { error: "q is required" } };
  indexPending(ledger.database, ledger.key);
  const hits = search(ledger.database, q, {
    ...(params.get("kind") ? { kind: params.get("kind")! } : {}),
    ...(params.get("scope") ? { scope: params.get("scope")! } : {}),
    ...(params.get("limit") ? { limit: Number(params.get("limit")) } : {}),
  });
  return { status: 200, body: { text: renderSearch(hits) } };
}

function apiCoach(ledger: Ledger, params: URLSearchParams): ApiPayload {
  const days = params.get("days") ? Number(params.get("days")) : 30;
  const report = coach(
    { events: ledger.scanAll(), ruleStore: new RuleStore(ledger), noteStore: new NoteStore(ledger) },
    { days, ...(params.get("scope") ? { scope: params.get("scope")! } : {}) },
  );
  return { status: 200, body: { text: renderCoach(report) } };
}

function apiGoals(ledger: Ledger, params: URLSearchParams): ApiPayload {
  const scope = params.get("scope") ?? undefined;
  return { status: 200, body: { text: renderGoals(new GoalStore(ledger).list(undefined, scope)) } };
}

function apiAgents(ledger: Ledger): ApiPayload {
  return { status: 200, body: { text: renderAgents(new AgentStore(ledger).seen(ledger.scanAll())) } };
}

export function routeApi(pathname: string, params: URLSearchParams, ledger: Ledger): ApiPayload {
  switch (pathname) {
    case "/api/context": return apiContext(ledger, params);
    case "/api/search": return apiSearch(ledger, params);
    case "/api/coach": return apiCoach(ledger, params);
    case "/api/goals": return apiGoals(ledger, params);
    case "/api/agents": return apiAgents(ledger);
    default: return { status: 404, body: { error: "no such route" } };
  }
}

// ── approve/deny links (2.47): the two GET routes an SMTP approval mail sends ──
//
// These carry their own one-shot id in the URL and are the ONLY routes that do
// NOT require the bearer token — the human clicking from their mail client has
// no way to know it. The id is the authorisation instead, which is why the
// mail (approver-smtp.ts) only ever puts it behind HTTPS/loopback/a tunnel.
//
// approver-smtp.ts and this file run in different processes and share no
// memory, so the pending request itself travels through the ledger (the
// `ApprovalRequested` event `ask()` wrote before sending the mail). Whether a
// pair was already used is read from the ledger too (S-398): an
// `ApprovalDecision` for its nonce means used, so a link clicked again after
// `serve` restarts cannot record a second, contradicting answer. This set only
// remembers what this process answered or refused as expired (no row for that).
const consumedApprovals = new Set<string>();

const APPROVE_DENY_RE = /^\/(approve|deny)\/([A-Za-z0-9_-]{6,128})$/;

function findApprovalRequest(ledger: Ledger, id: string): { nonce: string; expiresAt: number; decided: boolean } | null {
  const events = ledger.scanAll();
  // Newest first: every decision on a request is newer than the request itself.
  const decided = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.eventType === "ApprovalDecision") {
      try {
        const n = (JSON.parse(e.payload ?? "{}") as { nonce?: unknown }).nonce;
        if (typeof n === "string") decided.add(n);
      } catch { /* not a decision anyone can read, so not one that used a link */ }
      continue;
    }
    if (e.eventType !== "ApprovalRequested") continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.approveId === id || payload.denyId === id) {
      const nonce = payload.nonce;
      const expiresAt = payload.expiresAt;
      if (typeof nonce === "string" && typeof expiresAt === "number") return { nonce, expiresAt, decided: decided.has(nonce) };
      return null;
    }
  }
  return null;
}

export function routeApproval(kind: "approve" | "deny", id: string, ledger: Ledger, now: number): ApiPayload {
  const found = findApprovalRequest(ledger, id);
  if (!found) return { status: 404, body: { error: "unknown link" } };
  if (found.decided || consumedApprovals.has(found.nonce)) return { status: 410, body: { error: "already used" } };
  if (now > found.expiresAt) {
    consumedApprovals.add(found.nonce);
    return { status: 410, body: { error: "expired" } };
  }
  consumedApprovals.add(found.nonce);
  try {
    ledger.append({
      agent: "opengate",
      sessionId: "smtp-approval",
      eventType: "ApprovalDecision",
      payload: { nonce: found.nonce, decision: kind },
    });
  } catch (err) {
    return { status: 500, body: { error: `could not record the decision: ${err instanceof Error ? err.message : String(err)}` } };
  }
  return { status: 200, body: { decision: kind, message: `${kind === "approve" ? "Approved" : "Denied"}. You can close this tab.` } };
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { reject(new Error("request body too large")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ── the server ───────────────────────────────────────────────────────────

export type ListenFn = (server: Server, port: number, bind: string) => Promise<{ port: number }>;

const defaultListen: ListenFn = (server, port, bind) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => {
      const addr = server.address();
      resolve({ port: typeof addr === "object" && addr ? addr.port : port });
    });
  });

export type ServeOptions = {
  port?: number;
  /** Anything other than loopback prints a warning and still starts. */
  bind?: string;
  token?: string;
  dbPath?: string;
  public?: boolean;
  sessionId?: string;
  env?: NodeJS.ProcessEnv;
  /** Injected so `--bind 0.0.0.0` can be tested without opening a real socket. */
  listen?: ListenFn;
};

export type ServeHandle = {
  /** The local base URL — always loopback, whatever `bind` was, since that is
   * where an operator on this machine can actually reach it. */
  url: string;
  publicUrl: string | null;
  token: string;
  /** True when no OPENGATE_SERVE_TOKEN/`opts.token` was given, so this run
   * minted its own — the case `cmdServe` prints once. */
  generated: boolean;
  bindWarning: string | null;
  /** The tunnel child's pid, for tests that want to confirm it dies with the
   * server. Null when `--public` was not used. */
  tunnelPid: number | null;
  close: () => Promise<void>;
};

/**
 * Start the HTTP surface. Bearer-token gated on every request, `--bind`
 * beyond loopback warned about (never refused — it is the operator's call),
 * `--public` tunnelled through whatever is on PATH.
 */
export async function serve(opts: ServeOptions = {}): Promise<ServeHandle> {
  const env = opts.env ?? process.env;
  const bind = opts.bind ?? LOOPBACK;
  const port = opts.port ?? DEFAULT_PORT;
  const sessionId = opts.sessionId ?? "manual";
  const { token, generated } = chooseToken(opts.token, env);
  const bindWarning = bind === LOOPBACK
    ? null
    : `Warning: --bind ${bind} exposes this beyond loopback. Only the bearer token stands between it and anyone who can reach that address.`;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
      const send = (status: number, body: unknown) => {
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(body === null ? "" : JSON.stringify(body));
      };

      // GET /approve/<id> and GET /deny/<id> are the one deliberate exception
      // to "bearer token on every route" (see the block comment above
      // routeApproval): the id in the URL is itself the authorisation.
      const approvalMatch = req.method === "GET" ? APPROVE_DENY_RE.exec(url.pathname) : null;
      if (approvalMatch) {
        const ledger = new Ledger(opts.dbPath);
        try {
          const { status, body } = routeApproval(approvalMatch[1] as "approve" | "deny", approvalMatch[2]!, ledger, Date.now());
          send(status, body);
        } finally {
          ledger.close();
        }
        return;
      }

      // 403 on every other route, including loopback, including /mcp — a
      // check that only guards some paths is a hole shaped like the others.
      if (!tokenMatches(presentedToken(req), token)) {
        send(403, { error: "opengate serve: missing or invalid bearer token" });
        return;
      }

      const ledger = new Ledger(opts.dbPath);
      try {
        if (req.method === "POST" && url.pathname === "/mcp") {
          let raw: string;
          try {
            raw = await readBody(req, MAX_BODY_BYTES);
          } catch (err) {
            send(413, { error: String(err instanceof Error ? err.message : err) });
            return;
          }
          let msg: unknown;
          try {
            msg = JSON.parse(raw);
          } catch {
            send(400, { error: "invalid JSON" });
            return;
          }
          const lower = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
          const out = mcpHttp(msg, lower, new MemoryStore(ledger), ledger, env);
          // 202 + no body for a notification (every revision's rule); the answer is always one JSON object.
          if (out.body === null) { res.writeHead(out.status, { "cache-control": "no-store" }); res.end(); return; }
          send(out.status, out.body);
          return;
        }
        if (url.pathname === "/mcp") { // GET would open a server stream and DELETE would end a session; neither exists here
          const out = mcpHttp(undefined, {}, null as never, null as never, env, req.method ?? "GET");
          res.writeHead(out.status, { "content-type": "application/json; charset=utf-8", ...out.headers });
          res.end(JSON.stringify(out.body));
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/api/")) {
          const { status, body } = routeApi(url.pathname, url.searchParams, ledger);
          send(status, body);
          return;
        }
        send(404, { error: "no such route" });
      } catch (err) {
        send(500, { error: String(err instanceof Error ? err.message : err) });
      } finally {
        ledger.close();
      }
    })();
  });

  const listenFn = opts.listen ?? defaultListen;
  const { port: actualPort } = await listenFn(server, port, bind);

  let tunnel: { child: ChildProcess; url: string } | null = null;
  if (opts.public) {
    const bin = findTunnelBinary(env);
    if (!bin) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new TunnelBinaryMissingError();
    }
    const child = spawn(bin.path, tunnelArgs(bin.name, actualPort), { stdio: ["ignore", "pipe", "pipe"] });
    try {
      tunnel = { child, url: await captureTunnelUrl(child) };
    } catch (err) {
      try { child.kill(); } catch { /* already gone */ }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw err;
    }
  }

  recordServeStarted(opts.dbPath, sessionId, { bind, public: !!opts.public, port: actualPort, ...(tunnel ? { url: tunnel.url } : {}) });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    // The tunnel dies with serve, not after it: kill it before the receipt.
    if (tunnel) { try { tunnel.child.kill(); } catch { /* already gone */ } }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    recordServeStopped(opts.dbPath, sessionId);
  };

  return {
    url: `http://${LOOPBACK}:${actualPort}`,
    publicUrl: tunnel?.url ?? null,
    token,
    generated,
    bindWarning,
    tunnelPid: tunnel?.child.pid ?? null,
    close,
  };
}
