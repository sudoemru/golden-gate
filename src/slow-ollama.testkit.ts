/**
 * A stand-in for a COLD Ollama: it accepts /api/embed and answers only after `delayMs`
 * (a model being loaded). Records every request so a test can see the background warm-up.
 */
import { createServer, type Server } from "node:http";

export type SlowOllama = { url: string; requests: Array<{ at: number; model: string; inputs: number }>; close(): Promise<void> };

export async function startSlowOllama(delayMs: number): Promise<SlowOllama> {
  const requests: SlowOllama["requests"] = [];
  const timers = new Set<NodeJS.Timeout>();
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let model = "";
      let inputs = 0;
      try {
        const b = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; input?: unknown[] };
        model = b.model ?? "";
        inputs = Array.isArray(b.input) ? b.input.length : 0;
      } catch { /* not JSON: still a request */ }
      requests.push({ at: Date.now(), model, inputs });
      const t = setTimeout(() => {
        timers.delete(t);
        try {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ embeddings: Array.from({ length: inputs }, () => [1, 0, 0, 0]) }));
        } catch { /* client already gone */ }
      }, delayMs);
      timers.add(t);
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => {
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      server.close(() => r());
    }),
  };
}
