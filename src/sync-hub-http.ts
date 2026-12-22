import { opengateHome } from "./ledger.ts";
import { signRequest, type Signer } from "./sync-hub-auth.ts";
import { MAX_BLOB_BYTES, type HubRecord, type SyncHub } from "./sync-hub.ts";
import { fingerprintOf, loadIdentity } from "./team.ts";

/*
 * The client side of `opengate hub serve` (sync-hub-serve.ts). Every request is
 * signed with this device's Ed25519 identity (sync-hub-auth.ts). The joiner's
 * side of pairing runs before this device is authorized, and before it even has
 * an identity, so those three calls go unsigned when there is no identity yet.
 */

type Slot = "offer" | "request" | "response";
export type HttpHubOptions = {
  /** This device's signing key; default: the identity under `home`, read when first needed. */
  identity?: () => Signer | null;
  /** Where the default identity lives (default OPENGATE_HOME). */
  home?: string;
  fetch?: typeof fetch;
  /** Per-request timeout for everything but watch (ms). */
  timeoutMs?: number;
};

const DEVICE = /^[a-f0-9]{8}$/;
const MAILBOX = /^[a-f0-9]{64}$/;
// A `get` page is ≤ 16 MiB of records server-side; base64 and JSON add a third.
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;

function validDevice(device: string): void { if (!DEVICE.test(device)) throw new Error("invalid device fingerprint"); }
function validSeq(seq: number): void { if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("invalid record sequence"); }
function validMailbox(mailbox: string, slot?: string): void {
  if (!MAILBOX.test(mailbox)) throw new Error("invalid pairing token");
  if (slot !== undefined && !/^(offer|request|response)$/.test(slot)) throw new Error("invalid pairing message");
}

function defaultIdentity(home?: string): () => Signer | null {
  let cached: Signer | null = null;
  return () => {
    if (cached) return cached;
    const id = loadIdentity(home ?? opengateHome());
    if (id) cached = { publicKey: id.publicKey, privateKey: id.privateKey };
    return cached;
  };
}

async function readLimited(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error("sync hub response too large");
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error("sync hub response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export class HttpHub implements SyncHub {
  readonly address: string;
  private readonly base: string;
  private readonly identity: () => Signer | null;
  private readonly doFetch: typeof fetch;
  private readonly timeoutMs: number;

  constructor(address: string, options: HttpHubOptions = {}) {
    let url: URL;
    try { url = new URL(address); } catch { throw new Error("invalid hub address"); }
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("HTTP hub address must start with http:// or https://");
    if (url.username || url.password || url.search || url.hash) throw new Error("HTTP hub address supports only http(s)://host[:port][/prefix]");
    const prefix = url.pathname.replace(/\/+$/, "");
    if (prefix.includes("/v1/") || prefix.endsWith("/v1")) throw new Error("HTTP hub address must not contain /v1 (give the hub's base address)");
    this.base = `${url.protocol}//${url.host}${prefix}`;
    this.address = this.base;
    this.identity = options.identity ?? defaultIdentity(options.home);
    this.doFetch = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private signer(required: boolean): Signer | null {
    const signer = this.identity();
    if (!signer && required) throw new Error(`this device has no identity yet, so hub ${this.address} cannot admit it; pair it first (opengate devices pair / join)`);
    return signer;
  }

  private async request(method: string, route: string, opts: { body?: Buffer; anonymous?: boolean; timeoutMs?: number; max?: number } = {}): Promise<{ status: number; body: Buffer }> {
    const body = opts.body ?? Buffer.alloc(0);
    const signer = this.signer(!opts.anonymous);
    const headers: Record<string, string> = signer ? signRequest(signer, method, route, body) : {};
    if (opts.body) headers["content-type"] = "application/octet-stream";
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${route}`, {
        method,
        headers,
        body: opts.body ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
        redirect: "error",
      });
    } catch (cause) {
      throw new Error(`sync hub ${this.address} unreachable`, { cause });
    }
    const out = await readLimited(res, opts.max ?? MAX_RESPONSE_BYTES);
    if (res.status === 401 || res.status === 403) {
      let detail = "";
      try { detail = String((JSON.parse(out.toString("utf8")) as { error?: unknown }).error ?? ""); } catch { /* not JSON */ }
      const fingerprint = signer ? fingerprintOf(signer.publicKey) : "(no identity)";
      throw new Error(res.status === 403
        ? `sync hub ${this.address} refused this device (${fingerprint}): ${detail || "not authorized"}`
        : `sync hub ${this.address} rejected the request signature: ${detail || "unauthorized"}`);
    }
    return { status: res.status, body: out };
  }

  private static json<T>(body: Buffer): T {
    try { return JSON.parse(body.toString("utf8")) as T; } catch { throw new Error("malformed sync hub response"); }
  }

  private fail(what: string, status: number, body: Buffer): never {
    let detail = "";
    try { detail = String((JSON.parse(body.toString("utf8")) as { error?: unknown }).error ?? ""); } catch { /* not JSON */ }
    throw new Error(`sync hub ${what} failed (${status}${detail ? `: ${detail}` : ""})`);
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    if (blob.length > MAX_BLOB_BYTES) throw new Error("record too large for the hub");
    const res = await this.request("PUT", `/v1/r/${device}/${seq}`, { body: blob });
    if (res.status === 409) throw new Error(`record ${device}/${seq} already exists`);
    if (res.status !== 201 && res.status !== 200) this.fail("put", res.status, res.body);
  }

  async heads(): Promise<Record<string, number>> {
    const res = await this.request("GET", "/v1/heads");
    if (res.status !== 200) this.fail("heads", res.status, res.body);
    const parsed = HttpHub.json<{ heads?: Record<string, unknown> }>(res.body).heads ?? {};
    return Object.fromEntries(Object.entries(parsed).filter(([d, n]) => DEVICE.test(d) && Number.isSafeInteger(n) && Number(n) > 0).map(([d, n]) => [d, Number(n)]));
  }

  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    validDevice(device);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("invalid record cursor");
    const out = new Map<number, Buffer>();
    let cursor = afterSeq;
    for (let page = 0; page < 10_000; page++) {
      const res = await this.request("GET", `/v1/r/${device}?after=${cursor}`);
      if (res.status !== 200) this.fail("get", res.status, res.body);
      const parsed = HttpHub.json<{ records?: Array<{ seq?: unknown; blob?: unknown }>; more?: unknown }>(res.body);
      let last = cursor;
      for (const record of Array.isArray(parsed.records) ? parsed.records : []) {
        const seq = Number(record?.seq);
        if (!Number.isSafeInteger(seq) || seq <= afterSeq || typeof record.blob !== "string") continue;
        const blob = Buffer.from(record.blob, "base64");
        if (blob.length > MAX_BLOB_BYTES) continue;
        out.set(seq, blob);
        last = Math.max(last, seq);
      }
      // A page that does not advance cannot be followed by another one.
      if (parsed.more !== true || last <= cursor) break;
      cursor = last;
    }
    return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([seq, blob]) => ({ seq, blob }));
  }

  async list(device: string): Promise<number[]> {
    validDevice(device);
    const res = await this.request("GET", `/v1/seqs/${device}`);
    if (res.status !== 200) this.fail("list", res.status, res.body);
    const seqs = HttpHub.json<{ seqs?: unknown[] }>(res.body).seqs;
    return (Array.isArray(seqs) ? seqs : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).sort((a, b) => a - b);
  }

  async pairPut(token: string, name: Slot, blob: Buffer): Promise<void> {
    validMailbox(token, name);
    // Opening a mailbox (offer) and answering (response) are an authorized device's acts; the request is the joiner's.
    const res = await this.request("PUT", `/v1/pair/${token}/${name}`, { body: blob, anonymous: name === "request" });
    if (res.status === 409) throw new Error(`pairing ${name} already exists`);
    if (res.status !== 201 && res.status !== 200) this.fail("pairing put", res.status, res.body);
  }

  async pairGet(token: string, name: Slot): Promise<Buffer | null> {
    validMailbox(token, name);
    const res = await this.request("GET", `/v1/pair/${token}/${name}`, { anonymous: true, max: 64 * 1024 });
    if (res.status === 404) return null;
    if (res.status !== 200) this.fail("pairing get", res.status, res.body);
    return res.body;
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox);
    const res = await this.request("DELETE", `/v1/pair/${mailbox}`, { anonymous: true });
    if (res.status !== 204 && res.status !== 200) this.fail("pairing clear", res.status, res.body);
  }

  /** Long-poll: resolves as soon as some head moves, or after `timeoutMs` (the hub caps it at 25 s). */
  async watch(cursor: string | null, timeoutMs: number): Promise<{ cursor: string; changed: boolean }> {
    const wait = Math.max(0, Math.min(Math.floor(timeoutMs), 25_000));
    const query = `timeout=${wait}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const res = await this.request("GET", `/v1/watch?${query}`, { timeoutMs: wait + 15_000, max: 4096 });
    if (res.status !== 200) this.fail("watch", res.status, res.body);
    const parsed = HttpHub.json<{ cursor?: unknown; changed?: unknown }>(res.body);
    if (typeof parsed.cursor !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(parsed.cursor)) throw new Error("malformed sync hub response");
    return { cursor: parsed.cursor, changed: parsed.changed === true };
  }

  /** The same hub, signing with another key (an invite's one-time key). */
  withIdentity(signer: Signer): SyncHub {
    return new HttpHub(this.address, { identity: () => signer, fetch: this.doFetch, timeoutMs: this.timeoutMs });
  }

  /** Admits a newly paired device to this hub. Only an already-authorized device may do this. */
  async authorize(publicKey: string, name: string): Promise<void> {
    const res = await this.request("POST", "/v1/keys", { body: Buffer.from(JSON.stringify({ publicKey, name })) });
    if (res.status !== 201 && res.status !== 200) this.fail("authorize", res.status, res.body);
  }
}
