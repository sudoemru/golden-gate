/**
 * webdav://host[:port]/path and webdavs:// hub — Nextcloud, ownCloud, Apache/nginx DAV, and similar.
 *
 * Same layout as folder: (`<fp8>/<seq>.ogr`, `.pair/<mailbox>/<name>.json`). Folders are made with MKCOL, listing is
 * PROPFIND Depth 1, reads are GET. Publication is torn-write-proof and append-only on any compliant server: the
 * record is PUT to a unique `.part-*` name with `If-None-Match: *`, then MOVEd onto its final name with
 * `Overwrite: F` (an existing target answers 412). A HEAD before the PUT covers servers that ignore both headers.
 * Credentials: OPENGATE_WEBDAV_USER / OPENGATE_WEBDAV_PASSWORD (either may be `vault:NAME`); sent as HTTP Basic,
 * never stored on the object, never logged. An address carrying userinfo is refused. Redirects are not followed,
 * so credentials cannot be bounced to another host. webdav:// is plain HTTP: use it only on a private network.
 */
import { randomBytes } from "node:crypto";
import { redact } from "./redact.ts";
import { MAX_BLOB_BYTES, validDevice, validMailbox, validSeq, type HubRecord, type SyncHub } from "./sync-hub.ts";
import { FP8, readCapped, seqOf, TIMEOUT_MS, xmlUnescape } from "./sync-hub-util.ts";
import { secretRef } from "./vault.ts";

export type WebDavDeps = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; resolveSecret?: (ref: string) => string | undefined };

export function webdavCredentials(env: NodeJS.ProcessEnv, resolve: (ref: string) => string | undefined): { user: string; password: string } {
  const read = (name: string): string | undefined => { const raw = env[name]; return raw?.startsWith("vault:") ? resolve(raw) : raw || undefined; };
  const user = read("OPENGATE_WEBDAV_USER");
  const password = read("OPENGATE_WEBDAV_PASSWORD");
  if (!user || password === undefined) throw new Error("WebDAV hub credentials are missing: set OPENGATE_WEBDAV_USER and OPENGATE_WEBDAV_PASSWORD (or vault:NAME references)");
  return { user, password };
}

export function parseWebDavAddress(address: string): { base: string; display: string } {
  if (!/^webdavs?:\/\//.test(address)) throw new Error("WebDAV hub address must start with webdav:// or webdavs://");
  // URL() would quietly resolve `..`, so the raw path is judged first.
  if (/(^|\/)\.\.?(\/|$|[?#])/.test(address.replace(/^webdavs?:\/\/[^/]*/, ""))) throw new Error("invalid WebDAV hub path");
  const url = new URL(address.replace(/^webdav/, "http"));
  if (url.username || url.password || url.search || url.hash) throw new Error("WebDAV hub address supports only webdav(s)://host[:port]/path (credentials come from OPENGATE_WEBDAV_USER/PASSWORD)");
  const segments = decodeURIComponent(url.pathname).split("/").filter(Boolean);
  if (!segments.every((s) => /^[A-Za-z0-9._ @+-]+$/.test(s) && s !== "." && s !== "..")) throw new Error("invalid WebDAV hub path");
  const secure = address.startsWith("webdavs");
  const path = segments.map((s) => encodeURIComponent(s)).join("/");
  return { base: `${secure ? "https" : "http"}://${url.host}${path ? `/${path}` : ""}`, display: `${secure ? "webdavs" : "webdav"}://${url.host}${path ? `/${path}` : ""}` };
}

export class WebDavHub implements SyncHub {
  readonly address: string;
  private readonly base: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetcher: typeof fetch;
  private readonly resolve: (ref: string) => string | undefined;
  private readonly made = new Set<string>();

  constructor(address: string, deps: WebDavDeps = {}) {
    const { base, display } = parseWebDavAddress(address);
    this.base = base;
    this.address = display;
    this.env = deps.env ?? process.env;
    this.fetcher = deps.fetch ?? fetch;
    this.resolve = deps.resolveSecret ?? ((ref) => secretRef(ref));
  }

  private url(rest: string): string { return rest ? `${this.base}/${rest.split("/").map((s) => encodeURIComponent(s)).join("/")}` : this.base; }

  private async request(method: string, rest: string, opts: { body?: Buffer; headers?: Record<string, string> } = {}): Promise<Response> {
    const { user, password } = webdavCredentials(this.env, this.resolve);
    const headers = { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`, ...(opts.headers ?? {}) };
    try {
      return await this.fetcher(this.url(rest), { method, headers, body: opts.body ? new Uint8Array(opts.body) : undefined, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new Error(redact(`WebDAV hub ${method} failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private async drop(res: Response): Promise<void> { await res.body?.cancel().catch(() => undefined); }
  private fail(method: string, res: Response): Error { return new Error(`WebDAV hub ${method} failed (${res.status})`); }

  /** MKCOL every missing collection down to `rest` (relative to the hub root, which itself must be creatable or exist). */
  private async ensureDir(rest: string): Promise<void> {
    const parts = rest.split("/").filter(Boolean);
    for (let i = 0; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("/");
      if (this.made.has(path)) continue;
      const res = await this.request("MKCOL", path);
      await this.drop(res);
      // 201 created; 405 already exists (RFC 4918); 301 some servers on an existing collection. Anything else is real.
      if (res.status !== 201 && res.status !== 405 && res.status !== 301 && res.status !== 200) throw this.fail("MKCOL", res);
      this.made.add(path);
    }
  }

  private async exists(rest: string): Promise<boolean> {
    const head = await this.request("HEAD", rest);
    await this.drop(head);
    if (head.status === 200) return true;
    if (head.status === 404) return false;
    throw this.fail("HEAD", head);
  }

  private async publish(dir: string, name: string, blob: Buffer, label: string): Promise<void> {
    if (blob.length > MAX_BLOB_BYTES) throw new Error("record is larger than the hub limit");
    await this.ensureDir(dir);
    const final = `${dir}/${name}`;
    if (await this.exists(final)) throw new Error(`${label} already exists`);
    const part = `${dir}/${name}.part-${randomBytes(6).toString("hex")}`;
    const put = await this.request("PUT", part, { body: blob, headers: { "if-none-match": "*", "content-type": "application/octet-stream" } });
    await this.drop(put);
    if (put.status < 200 || put.status > 299) throw this.fail("PUT", put);
    const move = await this.request("MOVE", part, { headers: { destination: this.url(final), overwrite: "F" } });
    await this.drop(move);
    if (move.status >= 200 && move.status <= 299) return;
    await this.drop(await this.request("DELETE", part).catch(() => new Response()));
    if (move.status === 412) throw new Error(`${label} already exists`);
    throw this.fail("MOVE", move);
  }

  /** Entries one level below `rest`: `{ name, collection, size }`; a missing collection is empty. */
  private async propfind(rest: string): Promise<Array<{ name: string; collection: boolean; size: number }>> {
    const res = await this.request("PROPFIND", rest, { headers: { depth: "1", "content-type": "application/xml" }, body: Buffer.from('<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>') });
    if (res.status === 404) { await this.drop(res); return []; }
    if (res.status !== 207 && res.status !== 200) { await this.drop(res); throw this.fail("PROPFIND", res); }
    const body = await readCapped(res, 32 * 1024 * 1024);
    if (!body) throw new Error("WebDAV hub listing too large");
    const self = decodeURIComponent(new URL(this.url(rest)).pathname).replace(/\/+$/, "");
    const out: Array<{ name: string; collection: boolean; size: number }> = [];
    for (const m of body.toString("utf8").matchAll(/<(?:\w+:)?response\b[^>]*>([\s\S]*?)<\/(?:\w+:)?response>/g)) {
      const block = m[1]!;
      const href = /<(?:\w+:)?href\b[^>]*>([\s\S]*?)<\/(?:\w+:)?href>/.exec(block)?.[1];
      if (!href) continue;
      let path: string;
      try { path = decodeURIComponent(new URL(xmlUnescape(href).trim(), "http://x").pathname); } catch { continue; }
      const trimmed = path.replace(/\/+$/, "");
      if (trimmed === self || !trimmed.startsWith(`${self}/`)) continue; // the collection itself, or something outside it
      const name = trimmed.slice(self.length + 1);
      if (name.includes("/")) continue;
      const collection = /<(?:\w+:)?collection\b/.test(block) || path.endsWith("/");
      out.push({ name, collection, size: Number(/<(?:\w+:)?getcontentlength\b[^>]*>(\d+)</.exec(block)?.[1] ?? "0") });
    }
    return out;
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    await this.publish(device, `${seq}.ogr`, blob, `record ${device}/${seq}`);
  }

  async heads(): Promise<Record<string, number>> {
    const heads: Record<string, number> = {};
    for (const dir of (await this.propfind("")).filter((e) => e.collection && FP8.test(e.name))) {
      const seqs = (await this.propfind(dir.name)).filter((e) => !e.collection).map((e) => seqOf(e.name)).filter((n): n is number => n !== null);
      if (seqs.length) heads[dir.name] = Math.max(...seqs);
    }
    return heads;
  }

  async list(device: string): Promise<number[]> {
    validDevice(device);
    return (await this.propfind(device)).filter((e) => !e.collection).map((e) => seqOf(e.name)).filter((n): n is number => n !== null).sort((a, b) => a - b);
  }

  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    validDevice(device);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("invalid record cursor");
    const out: HubRecord[] = [];
    const files = (await this.propfind(device)).filter((e) => !e.collection && e.size <= MAX_BLOB_BYTES)
      .map((e) => ({ seq: seqOf(e.name), name: e.name })).filter((e): e is { seq: number; name: string } => e.seq !== null && e.seq > afterSeq).sort((a, b) => a.seq - b.seq);
    for (const f of files) {
      const res = await this.request("GET", `${device}/${f.name}`);
      if (res.status === 404) { await this.drop(res); continue; }
      if (res.status !== 200) { await this.drop(res); throw this.fail("GET", res); }
      const blob = await readCapped(res);
      if (blob) out.push({ seq: f.seq, blob });
    }
    return out;
  }

  async purge(device: string): Promise<void> {
    validDevice(device);
    for (const e of (await this.propfind(device)).filter((x) => !x.collection && seqOf(x.name) !== null)) {
      const res = await this.request("DELETE", `${device}/${e.name}`);
      await this.drop(res);
      if (res.status !== 404 && (res.status < 200 || res.status > 299)) throw this.fail("DELETE", res);
    }
    const res = await this.request("DELETE", device); // an empty collection; a server that refuses leaves it, harmlessly
    await this.drop(res);
    this.made.delete(device);
  }

  async pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> {
    validMailbox(token, name);
    await this.ensureDir(".pair");
    await this.publish(`.pair/${token}`, `${name}.json`, blob, `pairing ${name}`);
  }

  async pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> {
    validMailbox(token, name);
    const res = await this.request("GET", `.pair/${token}/${name}.json`);
    if (res.status === 404) { await this.drop(res); return null; }
    if (res.status !== 200) { await this.drop(res); throw this.fail("GET", res); }
    return readCapped(res);
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox, "offer");
    for (const name of ["offer", "request", "response"]) {
      const res = await this.request("DELETE", `.pair/${mailbox}/${name}.json`);
      await this.drop(res);
      if (res.status !== 404 && (res.status < 200 || res.status > 299)) throw this.fail("DELETE", res);
    }
    const res = await this.request("DELETE", `.pair/${mailbox}`);
    await this.drop(res);
    if (res.status !== 404 && (res.status < 200 || res.status > 299)) throw this.fail("DELETE", res);
    this.made.delete(`.pair/${mailbox}`);
  }
}
