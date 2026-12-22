/**
 * A fake OpenAI-compatible provider on 127.0.0.1 for tests: POST <base>/chat/completions and GET <base>/models, every
 * request recorded. Nothing here is a real model; `respond` decides what a "model" says.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export type Seen = { method: string; path: string; headers: IncomingMessage["headers"]; body: string; json: Record<string, unknown> | null };
export type Reply = { status?: number; headers?: Record<string, string>; body?: string; json?: unknown; delayMs?: number; hang?: boolean };

export type FakeProvider = {
  port: number;
  /** `http://127.0.0.1:<port>/v1` */
  baseUrl: string;
  requests: Seen[];
  /** Chat requests only. */
  chats: () => Seen[];
  /** Replace how chat requests are answered. */
  respond: (fn: (req: Seen, n: number) => Reply) => void;
  close: () => Promise<void>;
};

/** A well-formed completion carrying `content`. `usage: null` omits the usage block (some local servers do). */
export function completion(content: string, o: { model?: string; usage?: { prompt_tokens: number; completion_tokens: number } | null; finish?: string } = {}): unknown {
  return {
    id: "chatcmpl-fake", object: "chat.completion", model: o.model ?? "fake-1",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: o.finish ?? "stop" }],
    ...(o.usage === null ? {} : { usage: o.usage ?? { prompt_tokens: 7, completion_tokens: 3 } }),
  };
}

/** A well-formed Anthropic Messages answer carrying `text`. `usage: null` omits the usage block. */
export function anthropicMessage(text: string, o: { model?: string; usage?: { input_tokens: number; output_tokens: number } | null; stop?: string; extraBlocks?: unknown[] } = {}): unknown {
  return {
    id: "msg_fake", type: "message", role: "assistant", model: o.model ?? "fake-claude",
    content: [...(o.extraBlocks ?? []), { type: "text", text }], stop_reason: o.stop ?? "end_turn",
    ...(o.usage === null ? {} : { usage: o.usage ?? { input_tokens: 11, output_tokens: 5 } }),
  };
}

/**
 * Test seams that make a fake provider on loopback stand in for a REMOTE one: `fetch` sends a request addressed to
 * `https://<host>` to the fake's loopback port instead (and records the URL that was asked for), `lookup` answers a public
 * documentation address. No name is resolved, no socket leaves this machine, no real provider is ever contacted.
 */
export function asRemote(fake: { port: number }, host: string): { fetch: typeof fetch; lookup: (hostname: string) => Promise<Array<{ address: string; family: number }>>; asked: string[]; lookups: string[] } {
  const asked: string[] = [], lookups: string[] = [];
  const viaFake = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    asked.push(url.href);
    if (url.protocol !== "https:" || url.hostname !== host) throw new TypeError(`the test fetch only stands in for https://${host} (asked: ${url.origin})`);
    return fetch(`http://127.0.0.1:${fake.port}${url.pathname}${url.search}`, init);
  }) as typeof fetch;
  return { fetch: viaFake, lookup: async (hostname) => { lookups.push(hostname); return [{ address: "93.184.216.34", family: 4 }]; }, asked, lookups };
}

export async function fakeProvider(models: string[] = ["fake-1", "fake-2"]): Promise<FakeProvider> {
  const requests: Seen[] = [];
  let respond: (req: Seen, n: number) => Reply = () => ({ json: completion("4") });
  let chatCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> | null = null;
      try { json = JSON.parse(body) as Record<string, unknown>; } catch { json = null; }
      const seen: Seen = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body, json };
      requests.push(seen);
      const send = (r: Reply): void => {
        if (r.hang) return;
        const text = r.json !== undefined ? JSON.stringify(r.json) : r.body ?? "";
        res.writeHead(r.status ?? 200, { "content-type": r.json !== undefined ? "application/json" : "text/plain", ...(r.headers ?? {}) });
        res.end(text);
      };
      if (seen.method === "GET" && seen.path === "/v1/models") return send({ json: { object: "list", data: models.map((id) => ({ id, object: "model" })) } });
      if (seen.method === "POST" && (seen.path === "/v1/chat/completions" || seen.path === "/v1/messages")) {
        const r = respond(seen, ++chatCount);
        if (r.delayMs) { setTimeout(() => send(r), r.delayMs); return; }
        return send(r);
      }
      send({ status: 404, body: "not found" });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  return {
    port, baseUrl: `http://127.0.0.1:${port}/v1`, requests,
    chats: () => requests.filter((r) => r.path === "/v1/chat/completions" || r.path === "/v1/messages"),
    respond: (fn) => { respond = fn; },
    close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }),
  };
}
