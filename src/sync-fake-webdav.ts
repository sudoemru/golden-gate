/** A small in-memory WebDAV (MKCOL, PUT, MOVE, DELETE, GET, HEAD, PROPFIND Depth 1) on 127.0.0.1 for tests and latency runs. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeDav = { server: Server; url: string; files: Map<string, Buffer>; dirs: Set<string>; requests: string[]; close(): Promise<void> };

export async function startFakeWebDav(opts: { user: string; password: string; root?: string; honourPrecondition?: boolean }): Promise<FakeDav> {
  const root = opts.root ?? "";
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>([root]);
  const requests: string[] = [];
  const parentOf = (p: string): string => p.slice(0, p.lastIndexOf("/"));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname).replace(/\/+$/, "");
    requests.push(`${req.method} ${path}`);
    const send = (status: number, text: string | Buffer = "", headers: Record<string, string> = {}): void => { res.writeHead(status, headers); res.end(text); };
    if (req.headers.authorization !== `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString("base64")}`) return send(401, "", { "www-authenticate": 'Basic realm="x"' });
    switch (req.method) {
      case "MKCOL":
        if (dirs.has(path) || files.has(path)) return send(405);
        if (!dirs.has(parentOf(path))) return send(409);
        dirs.add(path);
        return send(201);
      case "PUT":
        if (!dirs.has(parentOf(path))) return send(409);
        if ((opts.honourPrecondition ?? true) && req.headers["if-none-match"] === "*" && files.has(path)) return send(412);
        files.set(path, body);
        return send(201);
      case "MOVE": {
        const target = decodeURIComponent(new URL(String(req.headers.destination)).pathname);
        const data = files.get(path);
        if (!data) return send(404);
        if (files.has(target) && req.headers.overwrite === "F") return send(412);
        files.set(target, data);
        files.delete(path);
        return send(201);
      }
      case "DELETE":
        if (files.delete(path)) return send(204);
        if (dirs.has(path)) { dirs.delete(path); for (const f of [...files.keys()]) if (f.startsWith(`${path}/`)) files.delete(f); return send(204); }
        return send(404);
      case "GET": case "HEAD": {
        const data = files.get(path);
        if (!data) return send(404);
        return send(200, req.method === "HEAD" ? "" : data, { "content-length": String(data.length) });
      }
      case "PROPFIND": {
        if (!dirs.has(path)) return send(404);
        const esc = (s: string): string => encodeURI(s).replace(/&/g, "&amp;");
        const items = [`<d:response><d:href>${esc(`${path}/`)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`];
        for (const d of dirs) if (d !== path && parentOf(d) === path) items.push(`<d:response><d:href>${esc(`${d}/`)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`);
        for (const [f, data] of files) if (parentOf(f) === path) items.push(`<d:response><d:href>${esc(f)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${data.length}</d:getcontentlength></d:prop></d:propstat></d:response>`);
        return send(207, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${items.join("")}</d:multistatus>`, { "content-type": "application/xml" });
      }
      default: return send(405);
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { server, url: `127.0.0.1:${(server.address() as AddressInfo).port}`, files, dirs, requests, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
}
