/**
 * s3://bucket/prefix hub — AWS S3, Cloudflare R2, Backblaze B2, MinIO and anything else speaking S3 + SigV4.
 *
 * Layout is the folder layout as object keys: `<prefix>/<fp8>/<seq>.ogr`, `<prefix>/.pair/<mailbox>/<name>.json`.
 * Credentials: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN / AWS_REGION in the environment; any
 * of the first three may instead hold `vault:NAME` (the OS keychain, see vault.ts). They are read per request and
 * never stored on the object, logged or put in an error. A custom endpoint (R2, B2, MinIO, a test fake) is
 * OPENGATE_S3_ENDPOINT, addressed path-style.
 *
 * APPEND-ONLY: put sends `If-None-Match: *` (S3 and R2 answer 412 when the key exists). A store that ignores the
 * header would overwrite silently, so put first HEADs the key and refuses a record it can see; only a writer that
 * races inside the HEAD-to-PUT window can then slip through on such a store. Every record is Ed25519-signed and
 * hash-chained, so an overwrite is detected by readers as `conflict`/`forged`, never applied silently.
 */
import { redact } from "./redact.ts";
import { MAX_BLOB_BYTES, validDevice, validMailbox, validSeq, type HubRecord, type SyncHub } from "./sync-hub.ts";
import { FP8, readCapped, seqOf, TIMEOUT_MS, xmlUnescape } from "./sync-hub-util.ts";
import { sha256Hex, signV4, uriEncode } from "./sync-sigv4.ts";
import { secretRef } from "./vault.ts";

export type S3Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; region: string };
export type S3Deps = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch; now?: () => Date; resolveSecret?: (ref: string) => string | undefined };

export function s3Credentials(env: NodeJS.ProcessEnv, resolve: (ref: string) => string | undefined): S3Credentials {
  const read = (name: string): string | undefined => {
    const raw = env[name];
    if (!raw) return undefined;
    return raw.startsWith("vault:") ? resolve(raw) : raw;
  };
  const accessKeyId = read("AWS_ACCESS_KEY_ID");
  const secretAccessKey = read("AWS_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) throw new Error("S3 hub credentials are missing: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (or vault:NAME references)");
  return { accessKeyId, secretAccessKey, sessionToken: read("AWS_SESSION_TOKEN"), region: env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1" };
}

export function parseS3Address(address: string): { bucket: string; prefix: string } {
  const m = /^s3:\/\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(address);
  if (!m) throw new Error("S3 hub address must look like s3://bucket/prefix");
  const prefix = (m[2] ?? "").replace(/\/+$/, "");
  if (prefix && !prefix.split("/").every((seg) => /^[A-Za-z0-9._-]+$/.test(seg) && seg !== "." && seg !== "..")) throw new Error("invalid S3 hub prefix");
  return { bucket: m[1]!, prefix };
}

export class S3Hub implements SyncHub {
  readonly address: string;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly resolve: (ref: string) => string | undefined;

  constructor(address: string, deps: S3Deps = {}) {
    const { bucket, prefix } = parseS3Address(address);
    this.address = `s3://${bucket}${prefix ? `/${prefix}` : ""}`;
    this.bucket = bucket;
    this.prefix = prefix;
    this.env = deps.env ?? process.env;
    this.fetcher = deps.fetch ?? fetch;
    this.now = deps.now ?? (() => new Date());
    this.resolve = deps.resolveSecret ?? ((ref) => secretRef(ref));
  }

  private key(rest: string): string { return this.prefix ? `${this.prefix}/${rest}` : rest; }

  private urlFor(key: string, query: string, region: string): string {
    const endpoint = this.env.OPENGATE_S3_ENDPOINT;
    const encoded = key.split("/").map((s) => uriEncode(s)).join("/");
    if (endpoint) return `${endpoint.replace(/\/+$/, "")}/${this.bucket}/${encoded}${query}`;
    // Virtual-hosted style needs a bucket name that fits a TLS wildcard certificate; dotted buckets use path style.
    return this.bucket.includes(".")
      ? `https://s3.${region}.amazonaws.com/${this.bucket}/${encoded}${query}`
      : `https://${this.bucket}.s3.${region}.amazonaws.com/${encoded}${query}`;
  }

  private async request(method: string, key: string, opts: { query?: string; body?: Buffer; headers?: Record<string, string> } = {}): Promise<Response> {
    const creds = s3Credentials(this.env, this.resolve);
    const body = opts.body ?? Buffer.alloc(0);
    const payloadHash = sha256Hex(body);
    const url = this.urlFor(key, opts.query ?? "", creds.region);
    const signed = signV4({
      method, url, headers: { ...(opts.headers ?? {}), "x-amz-content-sha256": payloadHash }, payloadHash,
      accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey, sessionToken: creds.sessionToken, region: creds.region, service: "s3", now: this.now(),
    });
    const headers: Record<string, string> = { ...signed.headers, authorization: signed.authorization };
    delete headers.host; // fetch sets Host itself from the URL
    try {
      return await this.fetcher(url, { method, headers, body: method === "PUT" ? new Uint8Array(body) : undefined, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new Error(redact(`S3 hub ${method} failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private fail(method: string, res: Response): Error { return new Error(`S3 hub ${method} failed (${res.status})`); }

  private async drop(res: Response): Promise<void> { await res.body?.cancel().catch(() => undefined); }

  private async putObject(key: string, blob: Buffer, label: string): Promise<void> {
    if (blob.length > MAX_BLOB_BYTES) throw new Error("record is larger than the hub limit");
    const head = await this.request("HEAD", key);
    await this.drop(head);
    if (head.status === 200) throw new Error(`${label} already exists`);
    if (head.status !== 404) throw this.fail("HEAD", head);
    const res = await this.request("PUT", key, { body: blob, headers: { "if-none-match": "*", "content-type": "application/octet-stream" } });
    await this.drop(res);
    if (res.status === 412) throw new Error(`${label} already exists`);
    if (res.status === 409) throw new Error(`${label} is being written by someone else (409); retry`);
    if (res.status < 200 || res.status > 299) throw this.fail("PUT", res);
  }

  private async listKeys(prefix: string): Promise<Array<{ key: string; size: number }>> {
    const out: Array<{ key: string; size: number }> = [];
    let token: string | undefined;
    for (let page = 0; page < 10_000; page++) {
      const q = `?list-type=2&prefix=${uriEncode(prefix)}${token ? `&continuation-token=${uriEncode(token)}` : ""}`;
      const res = await this.request("GET", "", { query: q });
      if (res.status !== 200) { await this.drop(res); throw this.fail("LIST", res); }
      const body = await readCapped(res, 32 * 1024 * 1024);
      if (!body) throw new Error("S3 hub list response too large");
      const xml = body.toString("utf8");
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(m[1]!)?.[1];
        const size = Number(/<Size>(\d+)<\/Size>/.exec(m[1]!)?.[1] ?? "0");
        if (key !== undefined) out.push({ key: xmlUnescape(key), size });
      }
      const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
      if (/<IsTruncated>true<\/IsTruncated>/.test(xml) && next) token = xmlUnescape(next); else return out;
    }
    throw new Error("S3 hub listing did not finish");
  }

  /** `<fp8>/<seq>.ogr` entries under the hub prefix; any other key is ignored. */
  private async records(device?: string): Promise<Array<{ device: string; seq: number; size: number }>> {
    const found: Array<{ device: string; seq: number; size: number }> = [];
    for (const { key, size } of await this.listKeys(this.key(device ? `${device}/` : ""))) {
      const rel = this.prefix ? key.slice(this.prefix.length + 1) : key;
      const m = /^([a-f0-9]{8})\/([^/]+)$/.exec(rel);
      const seq = m ? seqOf(m[2]!) : null;
      if (m && FP8.test(m[1]!) && seq !== null) found.push({ device: m[1]!, seq, size });
    }
    return found;
  }

  async put(device: string, seq: number, blob: Buffer): Promise<void> {
    validDevice(device);
    validSeq(seq);
    await this.putObject(this.key(`${device}/${seq}.ogr`), blob, `record ${device}/${seq}`);
  }

  async heads(): Promise<Record<string, number>> {
    const heads: Record<string, number> = {};
    for (const r of await this.records()) if (r.seq > (heads[r.device] ?? 0)) heads[r.device] = r.seq;
    return heads;
  }

  async get(device: string, afterSeq: number): Promise<HubRecord[]> {
    validDevice(device);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new Error("invalid record cursor");
    const out: HubRecord[] = [];
    for (const r of (await this.records(device)).filter((x) => x.device === device && x.seq > afterSeq && x.size <= MAX_BLOB_BYTES).sort((a, b) => a.seq - b.seq)) {
      const res = await this.request("GET", this.key(`${device}/${r.seq}.ogr`));
      if (res.status === 404) { await this.drop(res); continue; }
      if (res.status !== 200) { await this.drop(res); throw this.fail("GET", res); }
      const blob = await readCapped(res);
      if (blob) out.push({ seq: r.seq, blob });
    }
    return out;
  }

  async list(device: string): Promise<number[]> {
    validDevice(device);
    return (await this.records(device)).filter((r) => r.device === device).map((r) => r.seq).sort((a, b) => a - b);
  }

  async purge(device: string): Promise<void> {
    validDevice(device);
    for (const r of (await this.records(device)).filter((x) => x.device === device)) {
      const res = await this.request("DELETE", this.key(`${device}/${r.seq}.ogr`));
      await this.drop(res);
      if (res.status !== 404 && (res.status < 200 || res.status > 299)) throw this.fail("DELETE", res);
    }
  }

  async pairPut(token: string, name: "offer" | "request" | "response", blob: Buffer): Promise<void> {
    validMailbox(token, name);
    await this.putObject(this.key(`.pair/${token}/${name}.json`), blob, `pairing ${name}`);
  }

  async pairGet(token: string, name: "offer" | "request" | "response"): Promise<Buffer | null> {
    validMailbox(token, name);
    const res = await this.request("GET", this.key(`.pair/${token}/${name}.json`));
    if (res.status === 404) { await this.drop(res); return null; }
    if (res.status !== 200) { await this.drop(res); throw this.fail("GET", res); }
    return readCapped(res);
  }

  async pairClear(mailbox: string): Promise<void> {
    validMailbox(mailbox, "offer");
    for (const name of ["offer", "request", "response"]) {
      const res = await this.request("DELETE", this.key(`.pair/${mailbox}/${name}.json`));
      await this.drop(res);
      if (res.status !== 404 && (res.status < 200 || res.status > 299)) throw this.fail("DELETE", res);
    }
  }
}
