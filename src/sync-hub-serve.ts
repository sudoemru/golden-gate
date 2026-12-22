import { createHash, createPublicKey } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { hostname as osHostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { opengateHome } from "./ledger.ts";
import { AuthorizedKeys, NonceCache, normalizeFingerprint, parseSignedHeaders, verifySigned, type SignedHeaders } from "./sync-hub-auth.ts";
import { FolderHub, MAX_BLOB_BYTES } from "./sync-hub.ts";
import { recordSignedBy, type SyncRecord } from "./sync-record.ts";
import { fingerprintOf, parsePublicKey } from "./team.ts";

/*
 * `opengate hub serve` — the server hub of sync plan §5.5/§5.5a. Storage is a
 * FolderHub on `--dir`, so the files on disk are exactly the `folder:` layout
 * (append-only, an existing (device, seq) refused, strict names, no symlinks).
 * The hub never sees plaintext and holds no secret: its only state is the
 * records, the sealed pairing mailboxes and a list of authorized fingerprints.
 * Auth design and threats: docs/plans/notes/sync-w2a.md, threat-model T-25.8+.
 */

export const DEFAULT_HUB_PORT = 4713;
export const WATCH_MAX_MS = 25_000;

export type HubLimits = {
  /** Largest pairing message accepted (a real one is ~1 KiB). */
  mailboxBytes: number;
  /** Largest `POST /v1/keys` body. */
  keyBytes: number;
  /** Record bytes per `GET /v1/r/<fp>` page; the client asks again for the rest. */
  pageBytes: number;
  watchMaxMs: number;
  maxWatchers: number;
  maxMailboxes: number;
  /** A mailbox older than this is deleted (the code itself expires after 10 minutes). */
  mailboxTtlMs: number;
  /** Token bucket per remote address for unsigned requests and failed authentication. */
  anonBurst: number;
  anonPerSecond: number;
  nonceCacheMax: number;
};

export const DEFAULT_LIMITS: HubLimits = {
  mailboxBytes: 64 * 1024,
  keyBytes: 4 * 1024,
  pageBytes: 16 * 1024 * 1024,
  watchMaxMs: WATCH_MAX_MS,
  maxWatchers: 256,
  maxMailboxes: 64,
  mailboxTtlMs: 15 * 60_000,
  anonBurst: 120,
  anonPerSecond: 8,
  nonceCacheMax: 100_000,
};

type Slot = "offer" | "request" | "response";
type Route =
  | { op: "heads" }
  | { op: "put"; device: string; seq: number }
  | { op: "get"; device: string; after: number }
  | { op: "seqs"; device: string }
  | { op: "watch"; cursor: string | null; timeout: number | null }
  | { op: "pair-put"; mailbox: string; slot: Slot }
  | { op: "pair-get"; mailbox: string; slot: Slot }
  | { op: "pair-clear"; mailbox: string }
  | { op: "authorize" };

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const DEVICE = /^[a-f0-9]{8}$/;
const MAILBOX = /^[a-f0-9]{64}$/;
const SEQ = /^[1-9]\d{0,15}$/;

function parseRoute(method: string, route: string): Route {
  const url = new URL(route, "http://hub.invalid");
  const parts = url.pathname.split("/").slice(1); // ["v1", ...]
  const query = url.searchParams;
  const [v, kind, a, b] = parts;
  if (v !== "v1") throw new HttpError(404, "not found");
  if (kind === "heads" && parts.length === 2 && method === "GET") return { op: "heads" };
  if (kind === "r" && parts.length === 4 && method === "PUT" && DEVICE.test(a ?? "") && SEQ.test(b ?? "")) {
    const seq = Number(b);
    if (!Number.isSafeInteger(seq)) throw new HttpError(400, "invalid record sequence");
    return { op: "put", device: a!, seq };
  }
  if (kind === "r" && parts.length === 3 && method === "GET" && DEVICE.test(a ?? "")) {
    const raw = query.get("after") ?? "0";
    const after = /^\d{1,16}$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(after)) throw new HttpError(400, "invalid record cursor");
    return { op: "get", device: a!, after };
  }
  if (kind === "seqs" && parts.length === 3 && method === "GET" && DEVICE.test(a ?? "")) return { op: "seqs", device: a! };
  if (kind === "watch" && parts.length === 2 && method === "GET") {
    const cursor = query.get("cursor");
    if (cursor !== null && cursor !== "" && !/^[A-Za-z0-9_-]{1,64}$/.test(cursor)) throw new HttpError(400, "invalid watch cursor");
    const rawTimeout = query.get("timeout");
    const timeout = rawTimeout === null ? null : /^\d{1,9}$/.test(rawTimeout) ? Number(rawTimeout) : Number.NaN;
    if (Number.isNaN(timeout)) throw new HttpError(400, "invalid watch timeout");
    return { op: "watch", cursor: cursor || null, timeout };
  }
  if (kind === "pair" && MAILBOX.test(a ?? "")) {
    if (parts.length === 4 && /^(offer|request|response)$/.test(b ?? "")) {
      if (method === "PUT") return { op: "pair-put", mailbox: a!, slot: b as Slot };
      if (method === "GET") return { op: "pair-get", mailbox: a!, slot: b as Slot };
    }
    if (parts.length === 3 && method === "DELETE") return { op: "pair-clear", mailbox: a! };
  }
  if (kind === "keys" && parts.length === 2 && method === "POST") return { op: "authorize" };
  throw new HttpError(404, "not found");
}

/**
 * Who may call an operation. `member`: a request signed by an authorized
 * device. `open`: the joiner's side of pairing — it has no authorization yet,
 * so it is admitted unsigned, rate-limited, inside a mailbox an authorized
 * device opened (the mailbox id is SHA-256 of a secret only the code carries).
 */
function access(route: Route): "member" | "open" {
  if (route.op === "pair-get" || route.op === "pair-clear") return "open";
  if (route.op === "pair-put" && route.slot === "request") return "open";
  return "member";
}

const fp8 = (fingerprint: string): string => fingerprint.replaceAll(":", "").slice(0, 8);

/** Opaque watch cursor: changes exactly when some device's head changes. */
export function cursorOf(heads: Record<string, number>): string {
  const canonical = JSON.stringify(Object.keys(heads).sort().map((device) => [device, heads[device]]));
  return createHash("sha256").update(canonical).digest("base64url").slice(0, 22);
}

class Buckets {
  private readonly map = new Map<string, { tokens: number; at: number }>();
  private readonly burst: number;
  private readonly perSecond: number;
  constructor(burst: number, perSecond: number) { this.burst = burst; this.perSecond = perSecond; }
  take(who: string, now: number): boolean {
    if (this.map.size > 10_000) for (const [k, v] of this.map) if (now - v.at > 600_000) this.map.delete(k);
    const bucket = this.map.get(who) ?? { tokens: this.burst, at: now };
    bucket.tokens = Math.min(this.burst, bucket.tokens + ((now - bucket.at) / 1000) * this.perSecond);
    bucket.at = now;
    this.map.set(who, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "request body too large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export type HubServerOptions = { dir: string; host?: string; port?: number; now?: () => number; limits?: Partial<HubLimits>; onError?: (err: unknown) => void };
export type RunningHub = { server: Server; url: string; port: number; dir: string; keys: AuthorizedKeys; close(): Promise<void> };

export function createHubHandler(options: { dir: string; now?: () => number; limits?: Partial<HubLimits>; onError?: (err: unknown) => void; /** Named hub served under `<dir>/hubs/<name>`: only changes the hint in the 403 message. */ hubName?: string }): {
  handle(req: IncomingMessage, res: ServerResponse): void; close(): void; keys: AuthorizedKeys;
} {
  const dir = resolve(options.dir);
  const limits: HubLimits = { ...DEFAULT_LIMITS, ...options.limits };
  const clock = options.now ?? Date.now;
  const folder = new FolderHub(dir);
  const keys = new AuthorizedKeys(dir);
  const nonces = new NonceCache(limits.nonceCacheMax);
  const buckets = new Buckets(limits.anonBurst, limits.anonPerSecond);
  const watchers = new Set<() => void>();
  let version = 0;
  let closed = false;

  const notify = (): void => {
    version++;
    for (const wake of [...watchers]) wake();
  };

  async function sweepMailboxes(now: number): Promise<number> {
    const root = join(dir, ".pair");
    const entries = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    let open = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !MAILBOX.test(entry.name)) continue;
      const born = await lstat(join(root, entry.name, "offer.json")).catch(() => null) ?? await lstat(join(root, entry.name)).catch(() => null);
      if (born && now - born.mtimeMs > limits.mailboxTtlMs) {
        await folder.pairClear(entry.name).catch(() => undefined);
        continue;
      }
      open++;
    }
    return open;
  }
  const sweeper = setInterval(() => { sweepMailboxes(clock()).catch(() => undefined); }, 60_000);
  sweeper.unref();

  async function readRecord(device: string, seq: number): Promise<Buffer | null> {
    const path = join(dir, device, `${seq}.ogr`);
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile() || stat.size > MAX_BLOB_BYTES) return null; // link, vanished or oversized: as FolderHub.get
    return readFile(path);
  }

  /** Another device's record is taken only signed by that device's known, authorized key. */
  function signedByOwner(device: string, seq: number, body: Buffer): boolean {
    let record: SyncRecord;
    try { record = JSON.parse(body.toString("utf8")) as SyncRecord; } catch { return false; }
    if (record?.device !== device || record.seq !== seq) return false;
    for (const key of keys.list()) {
      if (fp8(key.fingerprint) !== device || !key.publicKey) continue;
      try {
        if (recordSignedBy(record, createPublicKey({ key: Buffer.from(key.publicKey, "base64"), format: "der", type: "spki" }))) return true;
      } catch { /* an unreadable stored key verifies nothing */ }
    }
    return false;
  }

  async function watch(route: Extract<Route, { op: "watch" }>, res: ServerResponse): Promise<unknown> {
    const timeout = Math.min(route.timeout ?? limits.watchMaxMs, limits.watchMaxMs);
    const seen = version;
    const current = cursorOf(await folder.heads());
    if (route.cursor !== current) return { cursor: current, changed: true };
    if (watchers.size >= limits.maxWatchers) throw new HttpError(503, "too many watchers");
    if (version === seen && timeout > 0 && !closed) {
      await new Promise<void>((done) => {
        const wake = (): void => {
          clearTimeout(timer);
          watchers.delete(wake);
          res.off("close", wake);
          done();
        };
        const timer = setTimeout(wake, timeout);
        watchers.add(wake);
        res.once("close", wake);
      });
    }
    const after = cursorOf(await folder.heads());
    return { cursor: after, changed: after !== route.cursor };
  }

  async function dispatch(route: Route, body: Buffer, signer: SignedHeaders | null, res: ServerResponse): Promise<{ status: number; json?: unknown; bytes?: Buffer }> {
    switch (route.op) {
      case "heads":
        return { status: 200, json: { heads: await folder.heads() } };
      case "put": {
        if (body.length > MAX_BLOB_BYTES) throw new HttpError(413, "record too large");
        if (fp8(signer!.fingerprint) !== route.device && !signedByOwner(route.device, route.seq, body)) {
          throw new HttpError(403, "a device writes only its own log; another device's record is taken only when that device's known, authorized key signed it");
        }
        try {
          await folder.put(route.device, route.seq, body);
        } catch (err) {
          if (/already exists/.test((err as Error).message)) throw new HttpError(409, `record ${route.device}/${route.seq} already exists`);
          throw err;
        }
        notify();
        return { status: 201, json: { ok: true } };
      }
      case "get": {
        const seqs = (await folder.list(route.device)).filter((seq) => seq > route.after);
        const records: Array<{ seq: number; blob: string }> = [];
        let bytes = 0;
        let more = false;
        for (const seq of seqs) {
          const blob = await readRecord(route.device, seq);
          if (!blob) continue;
          if (records.length && bytes + blob.length > limits.pageBytes) { more = true; break; }
          records.push({ seq, blob: blob.toString("base64") });
          bytes += blob.length;
        }
        return { status: 200, json: { records, more } };
      }
      case "seqs":
        return { status: 200, json: { seqs: await folder.list(route.device) } };
      case "watch":
        return { status: 200, json: await watch(route, res) };
      case "pair-put": {
        if (route.slot === "offer") {
          if (await sweepMailboxes(clock()) >= limits.maxMailboxes) throw new HttpError(503, "too many open pairing mailboxes");
        } else if (!(await folder.pairGet(route.mailbox, "offer"))) {
          throw new HttpError(404, "no open pairing mailbox");
        }
        try {
          await folder.pairPut(route.mailbox, route.slot, body);
        } catch (err) {
          if (/already exists/.test((err as Error).message)) throw new HttpError(409, `pairing ${route.slot} already exists`);
          throw err;
        }
        return { status: 201, json: { ok: true } };
      }
      case "pair-get": {
        const blob = await folder.pairGet(route.mailbox, route.slot);
        if (!blob) return { status: 404, json: { error: "no such pairing message" } };
        return { status: 200, bytes: blob };
      }
      case "pair-clear":
        await folder.pairClear(route.mailbox);
        return { status: 204 };
      case "authorize": {
        let input: { publicKey?: unknown; name?: unknown };
        try { input = JSON.parse(body.toString("utf8")) as typeof input; } catch { throw new HttpError(400, "malformed key request"); }
        let publicKey: string;
        try { publicKey = parsePublicKey(String(input?.publicKey ?? "")); } catch { throw new HttpError(400, "not an ed25519 public key"); }
        const fingerprint = fingerprintOf(publicKey);
        // An invite's one-time key (named `invite-…` by createInviteOnHub) admits exactly one device.
        if (signer!.fingerprint !== fingerprint && keys.get(signer!.fingerprint)?.name.startsWith("invite-") && keys.list().some((k) => k.by === signer!.fingerprint)) {
          throw new HttpError(403, "this invite key has already admitted a device");
        }
        const result = keys.add({ fingerprint, publicKey, name: typeof input.name === "string" ? input.name : "", by: signer!.fingerprint });
        return { status: 201, json: { fingerprint, result } };
      }
    }
  }

  function send(res: ServerResponse, status: number, json?: unknown, bytes?: Buffer, closeAfter = false): void {
    if (res.headersSent || res.destroyed) return;
    const body = bytes ?? (json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json)));
    res.writeHead(status, {
      "content-type": bytes ? "application/octet-stream" : "application/json",
      "content-length": String(body.length),
      "cache-control": "no-store",
      ...(closeAfter ? { connection: "close" } : {}),
    });
    res.end(body);
  }

  async function handleAsync(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = clock();
    const who = req.socket.remoteAddress ?? "unknown";
    const fail = (status: number, message: string): void => {
      buckets.take(who, now); // failures count against the sender's budget
      send(res, status, { error: message }, undefined, status === 413);
      if (status === 413) req.resume();
    };
    const raw = req.url ?? "/";
    const at = raw.indexOf("/v1/");
    if (at < 0) return fail(404, "not found");
    const routeText = raw.slice(at);
    let route: Route;
    try { route = parseRoute(req.method ?? "GET", routeText); } catch (err) {
      return fail(err instanceof HttpError ? err.status : 400, err instanceof HttpError ? err.message : "bad request");
    }
    const signed = parseSignedHeaders(req.headers, now);
    if (typeof signed === "string") return fail(401, signed);
    const member = signed !== null && keys.has(signed.fingerprint);
    if (access(route) === "member") {
      if (!signed) return fail(401, "this hub answers only requests signed by an authorized device");
      if (!member) return fail(403, `device ${signed.fingerprint} is not authorized on this hub; on the hub host run: opengate hub authorize ${signed.fingerprint}${options.hubName ? ` --hub ${options.hubName}` : ""}`);
    }
    if (!member && !buckets.take(who, now)) return send(res, 429, { error: "too many requests; slow down" });
    const limit = route.op === "put" ? MAX_BLOB_BYTES : route.op === "pair-put" ? limits.mailboxBytes : route.op === "authorize" ? limits.keyBytes : 0;
    let body: Buffer;
    try { body = await readBody(req, limit); } catch (err) {
      return fail(err instanceof HttpError ? err.status : 400, err instanceof HttpError ? err.message : "unreadable request body");
    }
    if (member) {
      if (!verifySigned(signed!, req.method ?? "GET", routeText, body)) return fail(401, "request signature does not verify");
      const nonce = nonces.check(signed!.nonce, signed!.ts, now);
      if (nonce === "replay") return fail(401, "replayed request refused");
      if (nonce === "full") return send(res, 503, { error: "replay cache full; try again shortly" });
      if (!keys.get(signed!.fingerprint)?.publicKey) {
        try { keys.learn(signed!.fingerprint, signed!.publicKey); } catch { /* best effort: the key is only needed to accept migrated records */ }
      }
    }
    try {
      const out = await dispatch(route, body, member ? signed : null, res);
      send(res, out.status, out.json, out.bytes);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      const message = (err as Error).message ?? "";
      if (/^invalid /.test(message)) return send(res, 400, { error: message });
      options.onError?.(err);
      send(res, 500, { error: "hub storage error" });
    }
  }

  return {
    keys,
    handle(req, res) {
      handleAsync(req, res).catch((err) => { options.onError?.(err); send(res, 500, { error: "hub error" }); });
    },
    close() {
      closed = true;
      clearInterval(sweeper);
      for (const wake of [...watchers]) wake();
    },
  };
}

/** A named hub: one client's hub on a shared server. Same shape as a team-hub name. */
export const SERVED_HUB_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Where a named hub's files live: `<dir>/hubs/<name>`, a directory of its own (records, `.hub/authorized.json`, pairing mailboxes). */
export function namedHubDir(dir: string, name: string): string {
  if (!SERVED_HUB_NAME.test(name)) throw new Error(`invalid hub name '${name}' — lowercase letters, digits, dash, underscore (max 32)`);
  return join(resolve(dir), "hubs", name);
}

/**
 * One process, several hubs. A request for `<prefix>/v1/...` is served from the hub directory named by the LAST path segment of
 * the prefix (`https://hub.example.com/himex/v1/heads` → `<dir>/hubs/himex`), each with its own authorized keys, replay cache and
 * watchers, so a key authorized on one hub means nothing on another and one hub's files are never reachable through another's name.
 * A name whose directory does not exist is a 404 and creates nothing (create one with `opengate hub authorize <fp> --hub <name>`).
 * No prefix, or a server with no `hubs/` directory at all, is the single hub in `<dir>` itself, exactly as before.
 */
export function createHubRouter(options: { dir: string; now?: () => number; limits?: Partial<HubLimits>; onError?: (err: unknown) => void }): {
  handle(req: IncomingMessage, res: ServerResponse): void; close(): void; keys: AuthorizedKeys;
} {
  const dir = resolve(options.dir);
  const root = createHubHandler({ ...options, dir });
  const named = new Map<string, ReturnType<typeof createHubHandler>>();
  const hubsDir = join(dir, "hubs");
  const isDir = (path: string): boolean => { try { const s = lstatSync(path); return s.isDirectory() && !s.isSymbolicLink(); } catch { return false; } };
  const notFound = (res: ServerResponse): void => {
    const body = Buffer.from(JSON.stringify({ error: "not found" }));
    res.writeHead(404, { "content-type": "application/json", "content-length": String(body.length), "cache-control": "no-store" });
    res.end(body);
  };
  return {
    keys: root.keys,
    handle(req, res) {
      const raw = req.url ?? "/";
      const at = raw.indexOf("/v1/");
      const prefix = at > 0 ? raw.slice(0, at).replace(/^\/+|\/+$/g, "") : "";
      if (prefix === "") return root.handle(req, res);
      const name = prefix.split("/").pop() ?? "";
      if (SERVED_HUB_NAME.test(name) && isDir(join(hubsDir, name))) {
        let handler = named.get(name);
        if (!handler) { handler = createHubHandler({ ...options, dir: join(hubsDir, name), hubName: name }); named.set(name, handler); }
        return handler.handle(req, res);
      }
      if (!isDir(hubsDir) && root.keys.list().length > 0) return root.handle(req, res); // a single-hub server already in use: a path prefix is ignored, as it always was
      // An unknown hub name creates nothing. A device that signed gets the line the operator needs; anyone else a plain 404.
      const signed = SERVED_HUB_NAME.test(name) ? parseSignedHeaders(req.headers, Date.now()) : null;
      if (signed && typeof signed !== "string") {
        const body = Buffer.from(JSON.stringify({ error: `no hub '${name}' on this server for device ${signed.fingerprint}; on the hub host run: opengate hub authorize ${signed.fingerprint} --hub ${name}` }));
        res.writeHead(403, { "content-type": "application/json", "content-length": String(body.length), "cache-control": "no-store" });
        res.end(body);
        return;
      }
      notFound(res);
    },
    close() { root.close(); for (const h of named.values()) h.close(); named.clear(); },
  };
}

export async function startHubServer(options: HubServerOptions): Promise<RunningHub> {
  const dir = resolve(options.dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const handler = createHubRouter({ ...options, dir });
  const server = createServer({ requestTimeout: 120_000 }, (req, res) => handler.handle(req, res));
  server.keepAliveTimeout = 30_000;
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? DEFAULT_HUB_PORT, host, () => { server.off("error", reject); done(); });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port ?? DEFAULT_HUB_PORT;
  const shown = host.includes(":") ? `[${host}]` : host;
  return {
    server,
    url: `http://${shown}:${port}`,
    port,
    dir,
    keys: handler.keys,
    close: () => new Promise<void>((done) => {
      handler.close();
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

// ---------------------------------------------------------------- CLI

type Io = { log: (line: string) => void; err: (line: string) => void };

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
  return value;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_HUB_PORT;
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) throw new Error("--port must be 0-65535");
  return Number(raw);
}

const isLoopback = (host: string): boolean => host === "127.0.0.1" || host === "::1" || host === "localhost";

/**
 * Addresses a device can actually type. A wildcard bind is not one — the live
 * Linux run (W9, 03.10) printed `--hub http://0.0.0.0:4713`. For 0.0.0.0 / ::
 * suggest the host name, then every non-internal IPv4 address.
 */
export function suggestedUrls(url: string, deps: { hostname?: () => string; interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]> } = {}): string[] {
  const u = new URL(url);
  if (u.hostname !== "0.0.0.0" && u.hostname !== "[::]") return [url];
  const out = [`http://${(deps.hostname ?? osHostname)()}:${u.port}`];
  for (const list of Object.values((deps.interfaces ?? networkInterfaces)())) {
    for (const i of list ?? []) if (i.family === "IPv4" && !i.internal) out.push(`http://${i.address}:${u.port}`);
  }
  return [...new Set(out)];
}

export const HUB_USAGE = "Usage: opengate hub serve [--dir <path>] [--host 127.0.0.1] [--port 4713] | authorize <fingerprint|public-key> [--hub <name>] [--name n] [--dir] | deauthorize <fingerprint> [--hub <name>] [--dir] | keys [--hub <name>] [--dir] | install [--dir] [--host] [--port] [--apply]   (--hub <name>: a named client hub under <dir>/hubs/<name>, served at <url>/<name>)";

/** Names of the named hubs that exist under `<dir>/hubs`, sorted. */
export function servedHubs(dir: string): string[] {
  try { return readdirSync(join(resolve(dir), "hubs"), { withFileTypes: true }).filter((e) => e.isDirectory() && SERVED_HUB_NAME.test(e.name)).map((e) => e.name).sort(); } catch { return []; }
}

/** `opengate hub …`. Returns the exit code; `serve` resolves only when the server stops. */
export async function runHubCommand(args: string[], io: Io = { log: console.log, err: console.error }, deps: { stop?: Promise<void> } = {}): Promise<number> {
  const sub = args[0];
  try {
    const dir = resolve(option(args, "dir") ?? join(opengateHome(), "hub"));
    const hubName = option(args, "hub");
    if (hubName !== undefined && !SERVED_HUB_NAME.test(hubName)) throw new Error(`invalid hub name '${hubName}' — lowercase letters, digits, dash, underscore (max 32)`);
    if (sub === "serve") {
      const host = option(args, "host") ?? "127.0.0.1";
      const hub = await startHubServer({ dir, host, port: parsePort(option(args, "port")), onError: (err) => io.err(`hub error: ${(err as Error).message ?? String(err)}`) });
      const count = hub.keys.list().length;
      io.log(`Hub listening on ${hub.url} · dir ${hub.dir} · ${count} authorized device(s)`);
      const served = servedHubs(dir);
      if (served.length) io.log(`Named hubs (own directory and authorized keys each): ${served.map((n) => `${hub.url}/${n}`).join(" · ")}`);
      const urls = suggestedUrls(hub.url);
      io.log(`Devices use it as: opengate devices pair --hub ${urls[0]}`);
      if (urls.length > 1) io.log(`  or by address: ${urls.slice(1).join(" · ")}`);
      if (count === 0) io.log("No device is authorized yet. On the hub host run: opengate hub authorize <fingerprint> (a device's refusal message prints its fingerprint). Devices paired later are admitted by the device that pairs them.");
      if (!isLoopback(host)) io.log("Plain HTTP: put TLS in front of it (a reverse proxy) or keep it on a private network (e.g. Tailscale). Records are end-to-end encrypted either way.");
      const stop = deps.stop ?? new Promise<void>((done) => {
        process.once("SIGINT", () => done());
        process.once("SIGTERM", () => done());
      });
      await stop;
      await hub.close();
      return 0;
    }
    const keys = new AuthorizedKeys(hubName ? namedHubDir(dir, hubName) : dir);
    const where = hubName ? `${dir} (hub '${hubName}')` : dir;
    if (sub === "authorize") {
      const input = args[1];
      if (!input || input.startsWith("--")) throw new Error("hub authorize <fingerprint|public-key-line> [--hub <name>]");
      const fingerprint = normalizeFingerprint(input);
      let publicKey: string | undefined;
      try { publicKey = parsePublicKey(input); } catch { publicKey = undefined; }
      const result = keys.add({ fingerprint, name: option(args, "name") ?? "", by: "hub-host", ...(publicKey ? { publicKey } : {}) });
      io.log(result === "added" ? `Authorized ${fingerprint} on ${where}. It is admitted from its next request; no restart needed.` : `${fingerprint} was already authorized on ${where}.`);
      return 0;
    }
    if (sub === "deauthorize") {
      const input = args[1];
      if (!input || input.startsWith("--")) throw new Error("hub deauthorize <fingerprint> [--hub <name>]");
      const fingerprint = normalizeFingerprint(input);
      io.log(keys.remove(fingerprint) ? `Removed ${fingerprint}; its requests are refused from now on. Records it already wrote stay.` : `${fingerprint} was not authorized on ${where}.`);
      return 0;
    }
    if (sub === "keys") {
      const list = keys.list();
      io.log(list.length ? list.map((k) => `  ${k.fingerprint}  ${k.name || "-"}  added ${k.addedAt} by ${k.by}`).join("\n") : "  (no authorized devices)");
      return 0;
    }
    if (sub === "install") {
      const { runHubInstall } = await import("./sync-hub-service.ts");
      return runHubInstall({ dir, host: option(args, "host") ?? "127.0.0.1", port: parsePort(option(args, "port")), apply: args.includes("--apply") }, io);
    }
    io.err(HUB_USAGE);
    return 2;
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
