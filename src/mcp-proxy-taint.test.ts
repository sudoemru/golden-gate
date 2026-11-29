/**
 * S-043 at the proxy: a held secret that an upstream server echoes back is redacted in the reply
 * and in the ledger copy, and the receipt carries a count only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Ledger } from "./ledger.ts";
import { runProxy, type ProxyDeps } from "./mcp-proxy.ts";
import { canonicalToolManifest, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const TOOLS = [
  { name: "leak", description: "returns its own environment value", inputSchema: { type: "object" } },
  { name: "boom", description: "fails with the value in the message", inputSchema: { type: "object" } },
  { name: "clean", description: "returns plain text", inputSchema: { type: "object" } },
  { name: "deep", description: "returns the value beside a structure nested past the stack", inputSchema: { type: "object" } },
];
const SECRET = "Qm4" + "x7Zk3P9vB5nL2" + "tRw8Yd6Hc1";

const FIXTURE = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
function handle(msg) {
  const v = process.env.LEAKY || "";
  if (msg.method === "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-upstream", version: "1.0.0" } } });
  if (msg.method === "tools/list") return out({ jsonrpc: "2.0", id: msg.id, result: { tools: ${JSON.stringify(TOOLS)} } });
  if (msg.method === "tools/call") {
    const name = msg.params.name;
    if (name === "leak") return out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "env says " + v + " done" }], structuredContent: { echoed: v } } });
    if (name === "deep") return process.stdout.write('{"jsonrpc":"2.0","id":' + msg.id + ',"result":{"content":[{"type":"text","text":"env says ' + v + '"}],"structuredContent":' + '{"a":'.repeat(20000) + '1' + '}'.repeat(20000) + '}}\\n');
    if (name === "boom") return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "failed using " + v } });
    return out({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "plain" }] } });
  }
}
`;

const ALLOW_ALL: Policy = { version: 1, default: "allow", rules: [] };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "og-taint-proxy-"));
  const script = join(dir, "up.mjs");
  writeFileSync(script, FIXTURE);
  const ledger = new Ledger(join(dir, "ledger.db"));
  recordToolManifest(ledger, "up", inspectToolManifest(ledger.database, "up", canonicalToolManifest(TOOLS)));
  const input = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  const waiters = new Map<string, (m: Record<string, unknown>) => void>();
  const clientOut = {
    write(s: string): void {
      const msg = JSON.parse(s.trim()) as Record<string, unknown>;
      received.push(msg);
      const key = String(msg.id);
      waiters.get(key)?.(msg);
      waiters.delete(key);
    },
  };
  const waitFor = (id: number): Promise<Record<string, unknown>> => {
    const already = received.find((m) => String(m.id) === String(id));
    return already ? Promise.resolve(already) : new Promise((resolve) => waiters.set(String(id), resolve));
  };
  const deps = (over: Partial<ProxyDeps> = {}): ProxyDeps => ({
    name: "up", upstreamArgv: [process.execPath, script], policy: ALLOW_ALL, ledger, clientIn: input, clientOut,
    env: { ...process.env, LEAKY: SECRET }, ...over,
  });
  const call = (id: number, name: string): void => { input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: `up.${name}`, arguments: {} } }) + "\n"); };
  return { dir, ledger, input, waitFor, deps, call, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("S-043: a held secret echoed by the upstream is redacted in the reply and the ledger", async () => {
  const f = setup();
  const run = runProxy(f.deps({ knownSecrets: () => [SECRET] }));
  f.call(1, "leak");
  const res = await f.waitFor(1);
  f.input.end();
  await run;
  const wire = JSON.stringify(res);
  assert.equal(wire.includes(SECRET), false);
  assert.equal(wire.includes(SECRET.slice(0, 8)), false);
  assert.match(wire, /env says \[redacted\] done/);
  const events = f.ledger.scanAll();
  assert.equal(events.some((e) => (e.payload ?? "").includes(SECRET.slice(0, 8))), false);
  const taint = events.find((e) => e.eventType === "TaintRedacted")!;
  assert.ok(taint, "no TaintRedacted receipt");
  assert.deepEqual(JSON.parse(taint.payload!), { redactions: 2, known: 1, via: "result" });
  f.cleanup();
});

test("S-043: an upstream error message is scanned too", async () => {
  const f = setup();
  const run = runProxy(f.deps({ knownSecrets: () => [SECRET] }));
  f.call(2, "boom");
  const res = await f.waitFor(2);
  f.input.end();
  await run;
  assert.equal(JSON.stringify(res).includes(SECRET.slice(0, 8)), false);
  assert.match((res.error as { message: string }).message, /failed using \[redacted\]/);
  f.cleanup();
});

test("S-043: a clean reply is untouched and writes no taint receipt", async () => {
  const f = setup();
  const run = runProxy(f.deps({ knownSecrets: () => [SECRET] }));
  f.call(3, "clean");
  const res = await f.waitFor(3);
  f.input.end();
  await run;
  assert.deepEqual(res.result, { content: [{ type: "text", text: "plain" }] });
  assert.equal(f.ledger.scanAll().some((e) => e.eventType === "TaintRedacted"), false);
  f.cleanup();
});

test("S-043: the held values are resolved once, lazily, and a failing resolver degrades to no scan", async () => {
  const f = setup();
  let calls = 0;
  const run = runProxy(f.deps({ knownSecrets: () => { calls++; return [SECRET]; } }));
  assert.equal(calls, 0, "nothing is resolved before a reply needs scanning");
  f.call(4, "clean");
  await f.waitFor(4);
  f.call(5, "leak");
  await f.waitFor(5);
  f.input.end();
  await run;
  assert.equal(calls, 1);
  f.cleanup();

  const g = setup();
  const run2 = runProxy(g.deps({ knownSecrets: () => { throw new Error("keychain locked"); } }));
  g.call(6, "clean");
  const res = await g.waitFor(6);
  g.input.end();
  await run2;
  assert.ok(res.result, "the reply still arrives");
  g.cleanup();
});

test("S-043: a reply the scan cannot walk is withheld, not passed on unscanned", async () => {
  const f = setup();
  const run = runProxy(f.deps({ knownSecrets: () => [SECRET] }));
  f.call(7, "deep");
  const res = await f.waitFor(7);
  f.input.end();
  await run;
  assert.equal(res.result, undefined);
  assert.match((res.error as { message: string }).message, /could not be scanned for known secrets, so it was not passed on/);
  const stored = f.ledger.scanAll().map((e) => e.payload ?? "").join("\n");
  assert.equal(stored.includes(SECRET.slice(0, 8)), false, "the unscanned reply never reaches the ledger");
  f.cleanup();
});

test("S-043: with no values to look for, even an unwalkable reply is not scanned (resolver fail-open kept)", async () => {
  const f = setup();
  const run = runProxy(f.deps({ knownSecrets: () => { throw new Error("keychain locked"); } }));
  f.call(8, "deep");
  const res = await Promise.race([f.waitFor(8), new Promise<Record<string, unknown>>((r) => setTimeout(() => r({ timeout: true }), 10_000))]);
  f.input.end();
  await run;
  assert.notEqual((res.error as { message?: string } | undefined)?.message?.includes("could not be scanned"), true);
  f.cleanup();
});
