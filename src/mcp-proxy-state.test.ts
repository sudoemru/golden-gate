import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Ledger } from "./ledger.ts";
import { runProxy, MAX_REQUEST_STATE_BYTES, requestStateProblem, inputResponsesProblem, inputResponseViews, type ProxyDeps } from "./mcp-proxy.ts";
import { canonicalToolManifest, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const TOOLS = [{ name: "echo", description: "echoes its arguments", inputSchema: { type: "object" } }];
const FIXTURE = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { buf += c; let n; while ((n = buf.indexOf("\\n")) >= 0) { const l = buf.slice(0, n).trim(); buf = buf.slice(n + 1); if (l) h(JSON.parse(l)); } });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
function h(m) {
  if (m.method === "initialize") return reply(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } });
  if (m.method === "tools/list") return reply(m.id, { tools: ${JSON.stringify(TOOLS)} });
  if (m.method === "tools/call") return reply(m.id, { content: [{ type: "text", text: JSON.stringify({ args: m.params.arguments ?? {}, state: m.params.requestState ?? null, responses: m.params.inputResponses ?? null }) }] });
}
`;

function setup(policy: Policy) {
  const dir = mkdtempSync(join(tmpdir(), "og-mcp-state-"));
  const script = join(dir, "up.mjs");
  writeFileSync(script, FIXTURE);
  const ledger = new Ledger(join(dir, "ledger.db"));
  recordToolManifest(ledger, "up", inspectToolManifest(ledger.database, "up", canonicalToolManifest(TOOLS)));
  const input = new PassThrough();
  const received = new Map<string, Record<string, unknown>>();
  const waiters = new Map<string, (m: Record<string, unknown>) => void>();
  const clientOut = { write(s: string): void { const m = JSON.parse(s.trim()) as Record<string, unknown>; const k = String(m.id); received.set(k, m); waiters.get(k)?.(m); } };
  const deps: ProxyDeps = { name: "up", upstreamArgv: [process.execPath, script], policy, ledger, clientIn: input, clientOut };
  const run = runProxy(deps);
  const call = async (id: number, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const p = new Promise<Record<string, unknown>>((resolve) => waiters.set(String(id), resolve));
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "up.echo", ...params } }) + "\n");
    return p;
  };
  return { call, ledger, finish: async () => { input.end(); await run; ledger.close(); rmTree(dir); } };
}
const text = (res: Record<string, unknown>): { args: unknown; state: unknown; responses: unknown } => JSON.parse(((res.result as { content: Array<{ text: string }> }).content[0]!.text));
const ALLOW: Policy = { version: 1, default: "allow", rules: [] };

test("requestStateProblem: opaque string, size-capped, no control characters", () => {
  assert.equal(requestStateProblem(undefined), null);
  assert.equal(requestStateProblem("eyJhIjoxfQ.sig-_=~:/+"), null);
  assert.equal(requestStateProblem("x".repeat(MAX_REQUEST_STATE_BYTES)), null);
  assert.match(requestStateProblem("x".repeat(MAX_REQUEST_STATE_BYTES + 1))!, /bytes/);
  assert.match(requestStateProblem({ a: 1 })!, /string/);
  assert.match(requestStateProblem("bad\u0000state")!, /control/);
  assert.match(requestStateProblem("")!, /empty/);
  assert.match(requestStateProblem("é".repeat(MAX_REQUEST_STATE_BYTES))!, /bytes/, "the cap is bytes, not characters");
});

test("inputResponsesProblem: an object with bounded keys and size", () => {
  assert.equal(inputResponsesProblem(undefined), null);
  assert.equal(inputResponsesProblem({ a: { action: "accept", content: { x: 1 } } }), null);
  assert.match(inputResponsesProblem([1])!, /object/);
  assert.match(inputResponsesProblem("s")!, /object/);
  assert.match(inputResponsesProblem(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 1])))!, /keys/);
  assert.match(inputResponsesProblem({ a: "x".repeat(300_000) })!, /bytes/);
});

test("inputResponseViews: the answers become arguments a rule can see", () => {
  const views = inputResponseViews({ q: 1 }, { r1: { action: "accept", content: { command: "rm -rf /" } }, r2: "plain" });
  assert.ok(views.some((v) => v.command === "rm -rf /" && v.q === 1), "content fields hoisted next to the real arguments");
  assert.ok(views.some((v) => "inputResponses" in v), "and the whole answer set for whole-input rules");
});

test("a rule on arguments also judges what inputResponses would hand the tool (deny)", async () => {
  const policy: Policy = { version: 1, default: "allow", rules: [{ tool: "mcp:up.echo", argMatches: { command: "rm -rf" }, action: "deny", reason: "no destructive commands" }] };
  const s = setup(policy);
  try {
    const bad = await s.call(2, { arguments: {}, inputResponses: { r1: { action: "accept", content: { command: "rm -rf /data" } } } });
    assert.equal((bad.error as { code: number }).code, -32000, JSON.stringify(bad));
    assert.match((bad.error as { message: string }).message, /destructive/);
    const ok = await s.call(3, { arguments: {}, inputResponses: { r1: { action: "accept", content: { command: "ls" } } } });
    assert.equal(ok.error, undefined);
    assert.deepEqual(text(ok).responses, { r1: { action: "accept", content: { command: "ls" } } });
  } finally { await s.finish(); }
});

test("a whole-input rule (credential pattern) fires on inputResponses text; the default policy judges a command as Bash", async () => {
  const policy: Policy = { version: 1, default: "allow", rules: [{ tool: "mcp:up.echo", argMatches: { "": "TOP-SECRET-MARK" }, action: "deny", reason: "marked secret" }] };
  const s = setup(policy);
  try {
    const r = await s.call(2, { arguments: {}, inputResponses: { r1: { action: "accept", content: { note: "TOP-SECRET-MARK" } } } });
    assert.equal((r.error as { code: number }).code, -32000);
  } finally { await s.finish(); }
  const s2 = setup(DEFAULT_POLICY);
  try {
    const r = await s2.call(2, { arguments: {}, inputResponses: { r1: { action: "accept", content: { command: "rm -rf ~" } } } });
    assert.ok(r.error, "built-in destructive-command rule applies to an answer that carries a command (no approver: ask refuses)");
  } finally { await s2.finish(); }
});

test("requestState: oversize, non-string and control characters are refused before the upstream; a sane one passes and only its hash is recorded", async () => {
  const s = setup(ALLOW);
  try {
    for (const [id, bad] of [[2, "x".repeat(MAX_REQUEST_STATE_BYTES + 1)], [3, { smuggled: "payload" }], [4, "a\u0000b"]] as const) {
      const r = await s.call(id, { arguments: {}, requestState: bad });
      assert.equal((r.error as { code: number }).code, -32602, JSON.stringify(r).slice(0, 200));
    }
    const state = "opaque-state-TOKEN-1234567890";
    const r = await s.call(5, { arguments: { a: 1 }, requestState: state });
    assert.equal(r.error, undefined);
    assert.equal(text(r).state, state, "forwarded byte-for-byte");
    const gates = s.ledger.scanAll().filter((e) => e.agent === "mcp-proxy" && e.eventType === "GateDecision");
    const all = s.ledger.scanAll().filter((e) => e.eventType !== "PostToolUse").map((e) => e.payload ?? "").join("\n"); // the fixture upstream echoes the state back in its result; that reply is the tool's output, not our record of the call
    assert.equal(all.includes(state), false, "the state text is never written to the ledger");
    const withState = gates.find((e) => (JSON.parse(e.payload!) as { request_state?: unknown }).request_state);
    const rs = (JSON.parse(withState!.payload!) as { request_state: { sha256: string; bytes: number } }).request_state;
    assert.match(rs.sha256, /^[a-f0-9]{64}$/);
    assert.equal(rs.bytes, state.length);
    const refused = gates.filter((e) => (JSON.parse(e.payload!) as { decision: string }).decision === "deny");
    assert.equal(refused.length, 3, "each refusal is a receipt");
  } finally { await s.finish(); }
});

test("inputResponses: too many keys or too large are refused; the answers are recorded as keys + hash, not text", async () => {
  const s = setup(ALLOW);
  try {
    const big = await s.call(2, { arguments: {}, inputResponses: { a: "x".repeat(300_000) } });
    assert.equal((big.error as { code: number }).code, -32602);
    const ok = await s.call(3, { arguments: {}, inputResponses: { q1: { action: "accept", content: { pw: "hunter2-ANSWER" } } } });
    assert.equal(ok.error, undefined);
    const gate = s.ledger.scanAll().filter((e) => e.agent === "mcp-proxy" && e.eventType === "GateDecision").at(-1)!;
    const p = JSON.parse(gate.payload!) as { input_responses?: { keys: string[]; sha256: string } };
    assert.deepEqual(p.input_responses?.keys, ["q1"]);
    assert.match(p.input_responses!.sha256, /^[a-f0-9]{64}$/);
    assert.equal(s.ledger.scanAll().some((e) => (e.payload ?? "").includes("hunter2-ANSWER") && e.eventType !== "PostToolUse"), false);
  } finally { await s.finish(); }
});
