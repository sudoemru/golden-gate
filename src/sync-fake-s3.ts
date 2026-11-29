/** A small in-memory S3 on 127.0.0.1 for tests and latency runs. It verifies every SigV4 signature it receives. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex, signV4 } from "./sync-sigv4.ts";

export type FakeS3 = { server: Server; url: string; objects: Map<string, Buffer>; requests: string[]; close(): Promise<void> };

export async function startFakeS3(opts: { accessKeyId: string; secretAccessKey: string; region?: string; bucket: string; honourIfNoneMatch?: boolean; pageSize?: number; maxPut?: number }): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const region = opts.region ?? "us-east-1";
  const send = (res: ServerResponse, status: number, body: Buffer | string = "", headers: Record<string, string> = {}): void => { res.writeHead(status, headers); res.end(body); };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    requests.push(`${req.method} ${url.pathname}${url.search}`);
    // Re-sign what we received and compare: proves the client's canonicalisation, not just its presence.
    const auth = req.headers.authorization ?? "";
    const signedNames = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(";") ?? [];
    const headers: Record<string, string> = {};
    for (const n of signedNames) headers[n] = String(req.headers[n] ?? "");
    const stamp = String(req.headers["x-amz-date"] ?? "");
    const expect = signV4({ method: req.method ?? "GET", url: `http://${req.headers.host}${req.url}`, headers, payloadHash: sha256Hex(body), accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey, region, service: "s3", now: new Date(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")) });
    if (expect.authorization !== auth || req.headers["x-amz-content-sha256"] !== sha256Hex(body)) return send(res, 403, "<Error><Code>SignatureDoesNotMatch</Code></Error>");
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    if (parts[0] !== opts.bucket) return send(res, 404, "<Error><Code>NoSuchBucket</Code></Error>");
    const key = parts.slice(1).join("/");
    if (req.method === "GET" && key === "" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = url.searchParams.get("continuation-token") ? keys.findIndex((k) => k > Buffer.from(url.searchParams.get("continuation-token")!, "base64").toString()) : 0;
      const size = opts.pageSize ?? 1000;
      const page = start < 0 ? [] : keys.slice(start, start + size);
      const truncated = start >= 0 && start + size < keys.length;
      const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      return send(res, 200, `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${page.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join("")}${truncated ? `<NextContinuationToken>${Buffer.from(page.at(-1)!).toString("base64")}</NextContinuationToken>` : ""}</ListBucketResult>`, { "content-type": "application/xml" });
    }
    if (req.method === "PUT") {
      if ((opts.honourIfNoneMatch ?? true) && req.headers["if-none-match"] === "*" && objects.has(key)) return send(res, 412, "<Error><Code>PreconditionFailed</Code></Error>");
      if (opts.maxPut !== undefined && body.length > opts.maxPut) return send(res, 400);
      objects.set(key, body);
      return send(res, 200, "", { etag: '"x"' });
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const found = objects.get(key);
      if (!found) return send(res, 404, req.method === "HEAD" ? "" : "<Error><Code>NoSuchKey</Code></Error>");
      return send(res, 200, req.method === "HEAD" ? "" : found, { "content-length": String(found.length) });
    }
    if (req.method === "DELETE") { objects.delete(key); return send(res, 204); }
    return send(res, 405);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, requests, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}
