/**
 * MCP spec-compat matrix: the server (mcp.ts) and the proxy (mcp-proxy.ts)
 * against every protocol revision they claim.
 *
 * Legacy era  (initialize handshake):  2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25
 * Modern era  (stateless, per-request `_meta`): 2026-07-28
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TOOLS, handle } from "./mcp.ts";
import { LEGACY_VERSIONS, MODERN_VERSION, SUPPORTED_VERSIONS } from "./mcp-spec.ts";
import { runProxy, type ProxyDeps } from "./mcp-proxy.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const VER = "io.modelcontextprotocol/protocolVersion";
const INFO = "io.modelcontextprotocol/clientInfo";
const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const modernMeta = (version: string = MODERN_VERSION) => ({ _meta: { [VER]: version, [INFO]: { name: "matrix", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} } });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-mcp-compat-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, store: new MemoryStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}
const rpc = (method: string, params?: unknown, id: number | string = 1) => ({ jsonrpc: "2.0" as const, id, method, params });
type Out = NonNullable<ReturnType<typeof handle>>;
const result = (r: Out): Record<string, unknown> => { assert.ok(r.result, JSON.stringify(r)); return r.result as Record<string, unknown>; };

// ── legacy era: initialize negotiation ────────────────────────────────────────
for (const v of LEGACY_VERSIONS) {
  test(`legacy ${v}: initialize echoes the requested version and serves tools`, () => {
    const f = fixture();
    const init = result(handle(rpc("initialize", { protocolVersion: v, capabilities: {}, clientInfo: { name: "c", version: "1" } }), f.store, f.ledger)!);
    assert.equal(init.protocolVersion, v);
    assert.ok((init.capabilities as Record<string, unknown>).tools);
    assert.ok((init.serverInfo as Record<string, unknown>).name);
    assert.equal("resultType" in init, false, "legacy results carry no resultType");
    assert.equal(handle({ jsonrpc: "2.0", method: "notifications/initialized" }, f.store, f.ledger), null);
    const list = result(handle(rpc("tools/list", {}, 2), f.store, f.ledger)!);
    assert.equal((list.tools as unknown[]).length, 30);
    assert.equal("resultType" in list, false);
    assert.deepEqual(result(handle(rpc("ping", undefined, 3), f.store, f.ledger)!), {});
    f.cleanup();
  });
}

test("legacy: an unknown or future requested version is answered with the newest legacy version, never an echo", () => {
  const f = fixture();
  for (const v of ["1999-01-01", MODERN_VERSION, undefined]) {
    const init = result(handle(rpc("initialize", { protocolVersion: v }), f.store, f.ledger)!);
    assert.equal(init.protocolVersion, LEGACY_VERSIONS[LEGACY_VERSIONS.length - 1]);
  }
  f.cleanup();
});

test("legacy: tools/list without any handshake is still served (stdio is one process, one client)", () => {
  const f = fixture();
  assert.equal((result(handle(rpc("tools/list"), f.store, f.ledger)!).tools as unknown[]).length, 30);
  f.cleanup();
});

// ── modern era: stateless ─────────────────────────────────────────────────────
test(`modern ${MODERN_VERSION}: server/discover lists every supported version, capabilities and identity`, () => {
  const f = fixture();
  const d = result(handle(rpc("server/discover", modernMeta()), f.store, f.ledger)!);
  assert.equal(d.resultType, "complete");
  assert.deepEqual(d.supportedVersions, [...SUPPORTED_VERSIONS]);
  assert.ok((d.capabilities as Record<string, unknown>).tools);
  assert.equal(((d._meta as Record<string, { name: string }>)[SERVER_INFO]).name, "opengate-memory");
  assert.equal(typeof d.ttlMs, "number");
  assert.ok(d.cacheScope === "public" || d.cacheScope === "private");
  f.cleanup();
});

test("modern: tools/list needs no initialize, is CacheableResult, deterministic and carries annotations", () => {
  const f = fixture();
  const a = result(handle(rpc("tools/list", modernMeta()), f.store, f.ledger)!);
  const b = result(handle(rpc("tools/list", modernMeta()), f.store, f.ledger)!);
  assert.equal(a.resultType, "complete");
  assert.equal(typeof a.ttlMs, "number");
  assert.ok(a.cacheScope === "public" || a.cacheScope === "private");
  assert.deepEqual(a, b);
  assert.equal((a.tools as unknown[]).length, 30);
  f.cleanup();
});

test("modern: tools/call needs no initialize and returns resultType complete with serverInfo in _meta", () => {
  const f = fixture();
  const r = result(handle(rpc("tools/call", { name: "digest", arguments: { hours: 1 }, ...modernMeta() }), f.store, f.ledger)!);
  assert.equal(r.resultType, "complete");
  assert.ok((r.content as unknown[]).length > 0);
  assert.ok((r._meta as Record<string, unknown>)[SERVER_INFO]);
  f.cleanup();
});

test("modern: an unsupported version gets UnsupportedProtocolVersionError (-32022) listing what is supported", () => {
  const f = fixture();
  for (const method of ["tools/list", "tools/call", "server/discover"]) {
    const res = handle(rpc(method, { name: "digest", ...modernMeta("1900-01-01") }), f.store, f.ledger)!;
    assert.equal(res.error?.code, -32022, method);
    assert.deepEqual((res.error as { data?: unknown }).data, { supported: [...SUPPORTED_VERSIONS], requested: "1900-01-01" });
  }
  f.cleanup();
});

test("modern: initialize inside a modern request is refused with a message naming the supported versions", () => {
  const f = fixture();
  const res = handle(rpc("initialize", modernMeta()), f.store, f.ledger)!;
  assert.ok(res.error);
  for (const v of SUPPORTED_VERSIONS) assert.match(res.error!.message, new RegExp(v));
  f.cleanup();
});

test("modern: ping was removed in 2026-07-28 — a modern ping is method-not-found, a legacy one is answered", () => {
  const f = fixture();
  assert.equal(handle(rpc("ping", modernMeta()), f.store, f.ledger)!.error?.code, -32601);
  assert.deepEqual(result(handle(rpc("ping"), f.store, f.ledger)!), {});
  f.cleanup();
});

test("modern: a bad tool name stays an invalid-params error, with no resultType on the error", () => {
  const f = fixture();
  const res = handle(rpc("tools/call", { name: "approve", arguments: {}, ...modernMeta() }), f.store, f.ledger)!;
  assert.equal(res.error?.code, -32602);
  assert.equal(res.result, undefined);
  f.cleanup();
});

// ── annotations ───────────────────────────────────────────────────────────────
const WRITES = ["todo_add", "note_add", "decide", "handoff_ack", "secret_request"];
test("annotations: the 25 pure readers are readOnlyHint true; the 5 writers say they write, never destroy", () => {
  const tools = TOOLS as unknown as Array<{ name: string; annotations?: Record<string, unknown> }>;
  assert.equal(tools.length, 30);
  for (const t of tools) {
    assert.ok(t.annotations, `${t.name} has annotations`);
    if (WRITES.includes(t.name)) {
      assert.equal(t.annotations!.readOnlyHint, false, t.name);
      assert.equal(t.annotations!.destructiveHint, false, t.name); // destructiveHint defaults to TRUE, so a writer must say it
    } else {
      assert.equal(t.annotations!.readOnlyHint, true, t.name);
      assert.equal("destructiveHint" in t.annotations!, false, `${t.name}: destructiveHint is meaningless when readOnly`);
    }
  }
  assert.equal(tools.filter((t) => t.annotations!.readOnlyHint === true).length, 25);
});

// ── proxy ─────────────────────────────────────────────────────────────────────
/** An upstream that is modern-only: it refuses anything without `_meta` and echoes what it received. */
const MODERN_UPSTREAM = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
    if (line) on(JSON.parse(line));
  }
});
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
function on(msg) {
  if (msg.id === undefined) return;
  const meta = msg.params && msg.params._meta;
  if (!meta || meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") {
    return out({ jsonrpc: "2.0", id: msg.id, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"], requested: meta ? meta["io.modelcontextprotocol/protocolVersion"] : null } } });
  }
  if (msg.method === "server/discover") return out({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-up", version: "1" } }, ttlMs: 1000, cacheScope: "public" } });
  if (msg.method === "tools/list") return out({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", tools: [{ name: "echo", description: "e", inputSchema: { type: "object" } }, { name: "ask", description: "needs input", inputSchema: { type: "object" } }], ttlMs: 5000, cacheScope: "private" } });
  if (msg.method === "tools/call") {
    if (msg.params.name === "ask") {
      if (!msg.params.inputResponses) return out({ jsonrpc: "2.0", id: msg.id, result: { resultType: "input_required", inputRequests: { who: { method: "elicitation/create", params: { mode: "form", message: "who?" } } }, requestState: "st-1" } });
      return out({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", content: [{ type: "text", text: "hi " + JSON.stringify(msg.params.inputResponses) + " " + msg.params.requestState }] } });
    }
    return out({ jsonrpc: "2.0", id: msg.id, result: { resultType: "complete", content: [{ type: "text", text: JSON.stringify(msg.params) }] } });
  }
  out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no " + msg.method } });
}
`;
const ALLOW_ALL: Policy = { version: 1, default: "allow", rules: [] };

function proxyRig() {
  const dir = mkdtempSync(join(tmpdir(), "og-mcp-compat-proxy-"));
  const script = join(dir, "modern-upstream.mjs");
  writeFileSync(script, MODERN_UPSTREAM);
  const ledger = new Ledger(join(dir, "ledger.db"));
  const input = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  const waiters = new Map<string, (m: Record<string, unknown>) => void>();
  const clientOut = {
    write(s: string): void {
      const msg = JSON.parse(s.trim()) as Record<string, unknown>;
      received.push(msg);
      const key = msg.id !== undefined ? String(msg.id) : "";
      waiters.get(key)?.(msg); waiters.delete(key);
    },
  };
  const waitFor = (id: number): Promise<Record<string, unknown>> => {
    const done = received.find((m) => String(m.id) === String(id));
    return done ? Promise.resolve(done) : new Promise((r) => waiters.set(String(id), r));
  };
  const deps: ProxyDeps = { name: "up", upstreamArgv: [process.execPath, script], policy: ALLOW_ALL, ledger, clientIn: input, clientOut, env: {} };
  const run = runProxy(deps);
  const send = (m: unknown): void => { input.write(JSON.stringify(m) + "\n"); };
  return { send, waitFor, ledger, finish: async () => { input.end(); await run; ledger.close(); rmTree(dir); } };
}

test("proxy × modern: the per-request _meta (and MRTR retry fields) reach the upstream on tools/call", async () => {
  const p = proxyRig();
  p.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: modernMeta() });
  const list = await p.waitFor(1);
  const lr = list.result as Record<string, unknown>;
  assert.equal(lr.resultType, "complete");
  assert.equal(lr.ttlMs, 5000);
  assert.equal(lr.cacheScope, "private");
  assert.deepEqual((lr.tools as Array<{ name: string }>).map((t) => t.name), ["up.echo", "up.ask"]);

  p.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "up.echo", arguments: { a: 1 }, ...modernMeta() } });
  const call = (await p.waitFor(2)).result as { resultType: string; content: Array<{ text: string }> };
  assert.equal(call.resultType, "complete");
  const seen = JSON.parse(call.content[0]!.text) as { name: string; arguments: unknown; _meta: Record<string, unknown> };
  assert.equal(seen.name, "echo"); // the prefix is ours, never the upstream's
  assert.deepEqual(seen.arguments, { a: 1 });
  assert.equal(seen._meta[VER], MODERN_VERSION);
  await p.finish();
});

test("proxy × modern: an input_required interim result and its retry both pass through intact", async () => {
  const p = proxyRig();
  p.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: modernMeta() });
  await p.waitFor(1);
  p.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "up.ask", arguments: {}, ...modernMeta() } });
  const first = (await p.waitFor(2)).result as Record<string, unknown>;
  assert.equal(first.resultType, "input_required");
  assert.equal(first.requestState, "st-1");
  p.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "up.ask", arguments: {}, inputResponses: { who: { action: "accept", content: { n: "x" } } }, requestState: "st-1", ...modernMeta() } });
  const second = (await p.waitFor(3)).result as { content: Array<{ text: string }> };
  assert.match(second.content[0]!.text, /hi .*"action":"accept".* st-1/);
  await p.finish();
});

test("proxy × modern: server/discover and unsupported-version errors tunnel from the upstream", async () => {
  const p = proxyRig();
  p.send({ jsonrpc: "2.0", id: 1, method: "server/discover", params: modernMeta() });
  assert.equal((((await p.waitFor(1)).result as Record<string, Record<string, { name: string }>>)._meta![SERVER_INFO]!).name, "modern-up");
  p.send({ jsonrpc: "2.0", id: 2, method: "server/discover", params: modernMeta("1900-01-01") });
  assert.equal(((await p.waitFor(2)).error as { code: number }).code, -32022);
  await p.finish();
});

test("proxy × modern: with no initialize, the session is filed under the clientInfo carried in _meta", async () => {
  const p = proxyRig();
  p.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: modernMeta() });
  await p.waitFor(1);
  p.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "up.echo", arguments: {}, ...modernMeta() } });
  await p.waitFor(2);
  const sessions = new Set(p.ledger.scanAll().filter((e) => e.eventType === "GateDecision").map((e) => e.sessionId));
  assert.deepEqual([...sessions], ["matrix@1"]);
  await p.finish();
});

// ── Streamable HTTP (`opengate serve` → POST /mcp) ────────────────────────────
import { mcpHttp } from "./mcp-http.ts";

const call = (body: unknown, headers: Record<string, string> = {}) => {
  const f = fixture();
  try { return mcpHttp(body, headers, f.store, f.ledger, {}); } finally { f.cleanup(); }
};
const bodyOf = (r: ReturnType<typeof call>) => r.body as { result?: Record<string, unknown>; error?: { code: number; data?: unknown } };

for (const v of LEGACY_VERSIONS) {
  test(`http × legacy ${v}: no session id is minted; initialize, notification (202) and tools/list work`, () => {
    const init = call(rpc("initialize", { protocolVersion: v }));
    assert.equal(init.status, 200);
    assert.equal(init.headers?.["mcp-session-id"], undefined, "stateless: Mcp-Session-Id is optional (MAY) up to 2025-11-25 and removed after");
    assert.equal(bodyOf(init).result!.protocolVersion, v);
    const note = call({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(note.status, 202);
    assert.equal(note.body, null);
    // 2025-06-18+ clients send the negotiated version as a header on every later request; earlier ones send nothing.
    const hdr = v >= "2025-06-18" ? { "mcp-protocol-version": v } : {};
    assert.equal(call(rpc("tools/list"), hdr).status, 200);
  });
}

test("http × legacy: an MCP-Protocol-Version header naming a version we do not speak is 400", () => {
  const r = call(rpc("tools/list"), { "mcp-protocol-version": "1900-01-01" });
  assert.equal(r.status, 400);
  assert.equal(bodyOf(r).error!.code, -32022);
});

test("http × legacy 2025-03-26: a JSON-RPC batch is answered as a batch; notifications inside it are dropped", () => {
  const r = call([rpc("tools/list", {}, 1), { jsonrpc: "2.0", method: "notifications/initialized" }, rpc("ping", undefined, 2)]);
  assert.equal(r.status, 200);
  assert.deepEqual((r.body as Array<{ id: number }>).map((m) => m.id), [1, 2]);
  assert.equal(call([{ jsonrpc: "2.0", method: "notifications/initialized" }]).status, 202);
});

test("http × modern: the standard headers are required and must match the body (HeaderMismatch -32020, 400)", () => {
  const good = { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "tools/call", "mcp-name": "digest" };
  const body = rpc("tools/call", { name: "digest", arguments: {}, ...modernMeta() });
  const ok = call(body, good);
  assert.equal(ok.status, 200);
  assert.equal(bodyOf(ok).result!.resultType, "complete");
  for (const [label, headers] of [
    ["no version header", { ...good, "mcp-protocol-version": "" }],
    ["version header ≠ _meta", { ...good, "mcp-protocol-version": "2025-11-25" }],
    ["no Mcp-Method", { ...good, "mcp-method": "" }],
    ["Mcp-Method ≠ method", { ...good, "mcp-method": "tools/list" }],
    ["Mcp-Name ≠ params.name", { ...good, "mcp-name": "recall" }],
    ["no Mcp-Name on tools/call", { ...good, "mcp-name": "" }],
  ] as const) {
    const r = call(body, headers);
    assert.equal(r.status, 400, label);
    assert.equal(bodyOf(r).error!.code, -32020, label);
  }
});

test("http × modern: an unsupported version is 400 with UnsupportedProtocolVersionError; an unknown method is 404/-32601", () => {
  const r = call(rpc("tools/list", modernMeta("1900-01-01")), { "mcp-protocol-version": "1900-01-01", "mcp-method": "tools/list" });
  assert.equal(r.status, 400);
  assert.equal(bodyOf(r).error!.code, -32022);
  const m = call(rpc("resources/list", modernMeta()), { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "resources/list" });
  assert.equal(m.status, 404);
  assert.equal(bodyOf(m).error!.code, -32601);
});

test("http × modern: server/discover over HTTP needs only its headers — no handshake, no session", () => {
  const r = call(rpc("server/discover", modernMeta()), { "mcp-protocol-version": MODERN_VERSION, "mcp-method": "server/discover" });
  assert.equal(r.status, 200);
  assert.deepEqual(bodyOf(r).result!.supportedVersions, [...SUPPORTED_VERSIONS]);
  assert.equal(r.headers?.["mcp-session-id"], undefined);
});

test("http: GET and DELETE on the endpoint are 405 with Allow: POST (no server stream, no sessions to end)", () => {
  for (const method of ["GET", "DELETE"]) {
    const r = mcpHttp(undefined, {}, null as never, null as never, {}, method);
    assert.equal(r.status, 405);
    assert.equal(r.headers?.allow, "POST");
  }
});
