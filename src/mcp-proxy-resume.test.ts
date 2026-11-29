import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Ledger } from "./ledger.ts";
import { runProxy, type ProxyDeps } from "./mcp-proxy.ts";
import { canonicalToolManifest, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import type { Policy } from "./policy.ts";
import type { Approver } from "./approver.ts";
import { rmTree } from "./fs.testkit.ts";
import { answerById } from "./approver-panel.ts";
import { DeferredApprovals, deferredFingerprint } from "./deferred-approval.ts";
import { proxyResume, setResumeEnabled, PROXY_HARNESS } from "./sealed-resume.ts";

const TOOLS = [{ name: "echo", description: "echoes its arguments", inputSchema: { type: "object" } }];
const FIXTURE = `
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
function handle(msg) {
  if (msg.method === "initialize") return reply(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
  if (msg.method === "tools/list") return reply(msg.id, { tools: ${JSON.stringify(TOOLS)} });
  if (msg.method === "tools/call") return reply(msg.id, { content: [{ type: "text", text: JSON.stringify(msg.params.arguments ?? {}) }] });
}
`;
const ASK: Policy = { version: 1, default: "allow", rules: [{ tool: "mcp:up.echo", action: "ask", reason: "test ask" }] };
const NO_APPROVER: Approver = { available: () => false, ask: async () => ({ approved: false, via: "none", detail: "" }) };

function setup(opts: { enabled: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "og-mcp-resume-"));
  const script = join(dir, "up.mjs");
  writeFileSync(script, FIXTURE);
  const ledger = new Ledger(join(dir, "ledger.db"));
  recordToolManifest(ledger, "up", inspectToolManifest(ledger.database, "up", canonicalToolManifest(TOOLS)));
  if (opts.enabled) setResumeEnabled(dir, true);
  const resume = proxyResume(ledger, dir, { pendingMs: 600_000, useMs: 120_000 });
  let n = 0;
  /** One proxy connection per call: the agent restarts / rephrases / retries on a fresh stdio session. */
  async function call(args: unknown, over: Partial<ProxyDeps> = {}): Promise<Record<string, unknown>> {
    const input = new PassThrough();
    let got: Record<string, unknown> | undefined;
    const id = ++n;
    const deps: ProxyDeps = {
      name: "up", upstreamArgv: [process.execPath, script], policy: ASK, ledger, resume, approver: NO_APPROVER,
      clientIn: input, clientOut: { write: (s: string) => { const m = JSON.parse(s.trim()) as Record<string, unknown>; if (m.id === id) got = m; } },
      ...over,
    };
    const run = runProxy(deps);
    input.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "up.echo", arguments: args } }) + "\n");
    const until = Date.now() + 15_000;
    while (!got && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    input.end();
    await run;
    assert.ok(got, "the proxy answered");
    return got!;
  }
  const requests = () => ledger.scanAll().filter((e) => e.eventType === "ApprovalRequested").map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
  return { dir, ledger, call, requests, cleanup: () => { ledger.close(); rmTree(dir); } };
}
const msg = (r: Record<string, unknown>): string => (r.error as { message?: string } | undefined)?.message ?? "";
const echoed = (r: Record<string, unknown>): unknown => JSON.parse(((r.result as { content: Array<{ text: string }> }).content[0]!.text));

test("sealed resume off (the default): an unanswerable ask denies and files nothing — as before", async () => {
  const s = setup({ enabled: false });
  try {
    const r = await s.call({ text: "a" });
    assert.match(msg(r), /no out-of-band approver is configured/);
    assert.doesNotMatch(msg(r), /pending request/);
    assert.equal(s.requests().length, 0);
    assert.equal(readdirSync(s.dir).includes("resume"), false, "no seal directory");
  } finally { s.cleanup(); }
});

test("enabled: a parked ask is approved later; the identical retry runs ONCE with the SEALED arguments", async () => {
  const s = setup({ enabled: true });
  try {
    const first = await s.call({ text: "a", timeout: 5 });
    const id8 = /pending request \(([0-9a-f]{8})\)/.exec(msg(first))?.[1];
    assert.ok(id8, msg(first));
    assert.equal(s.requests().length, 1);
    assert.equal(s.requests()[0]!.harness, PROXY_HARNESS);
    // Not approved yet: the same call is refused with the SAME id (no second request).
    const again = await s.call({ text: "a", timeout: 5 });
    assert.match(msg(again), new RegExp(id8!));
    assert.equal(s.requests().length, 1);
    // A different call is not covered by anything.
    assert.match(msg(await s.call({ text: "b" })), /pending request/);
    assert.equal(s.requests().length, 2);
    // The operator approves the first one.
    assert.equal(answerById(s.ledger, id8!, "approve").ok, true);
    // The retry rephrases a NON-semantic field (timeout): the fingerprint matches, the sealed arguments are what runs.
    const done = await s.call({ text: "a", timeout: 9999 });
    assert.equal(done.error, undefined, msg(done));
    assert.deepEqual(echoed(done), { text: "a", timeout: 5 }, "the approved arguments, not the retry's");
    const decisions = s.ledger.scanAll().filter((e) => e.eventType === "GateDecision").map((e) => JSON.parse(e.payload ?? "{}") as { decision: string; reason: string });
    assert.match(decisions.at(-1)!.reason, /approved earlier \(sealed resume\)/);
    // Spent once: a third try is refused and asks anew.
    const third = await s.call({ text: "a", timeout: 5 });
    assert.match(msg(third), /pending request/);
    assert.equal(s.ledger.scanAll().filter((e) => e.eventType === "ApprovalDeferredConsumed").length, 1);
  } finally { s.cleanup(); }
});

test("a denied request never releases the call", async () => {
  const s = setup({ enabled: true });
  try {
    const id8 = /pending request \(([0-9a-f]{8})\)/.exec(msg(await s.call({ text: "x" })))?.[1]!;
    assert.equal(answerById(s.ledger, id8, "deny").ok, true);
    assert.match(msg(await s.call({ text: "x" })), /pending request/);
    assert.equal(s.ledger.scanAll().filter((e) => e.eventType === "ApprovalDeferredConsumed").length, 0);
  } finally { s.cleanup(); }
});

test("an approver that times out parks the ask; one that refuses does not", async () => {
  const s = setup({ enabled: true });
  try {
    const slow: Approver = { available: () => true, ask: () => new Promise(() => {}) };
    const timedOut = await s.call({ text: "t" }, { approver: slow, deadlineMs: 30 });
    assert.match(msg(timedOut), /nobody answered in time; recorded as a pending request/);
    const refuses: Approver = { available: () => true, ask: async () => ({ approved: false, via: "telegram", detail: "denied" }) };
    const refused = await s.call({ text: "r" }, { approver: refuses });
    assert.doesNotMatch(msg(refused), /pending request/);
    assert.equal(s.requests().length, 1, "only the timeout was filed");
  } finally { s.cleanup(); }
});

test("a tampered or swapped seal denies the call instead of running it", async () => {
  const s = setup({ enabled: true });
  try {
    const id8 = /pending request \(([0-9a-f]{8})\)/.exec(msg(await s.call({ text: "safe" })))?.[1]!;
    answerById(s.ledger, id8, "approve");
    const seal = readdirSync(join(s.dir, "resume")).find((f) => f.endsWith(".ccseal"))!;
    const p = join(s.dir, "resume", seal);
    const o = JSON.parse(readFileSync(p, "utf8")) as { ct: string };
    o.ct = o.ct.slice(0, -2) + (o.ct.endsWith("00") ? "01" : "00");
    writeFileSync(p, JSON.stringify(o));
    const r = await s.call({ text: "safe" });
    assert.match(msg(r), /sealed arguments do not match the approval/);
    assert.equal(readdirSync(join(s.dir, "resume")).some((f) => f.endsWith(".ccseal")), false, "the seal is gone either way");
  } finally { s.cleanup(); }
});

test("a request carrying requestState / inputResponses is never parked or resumed", async () => {
  const s = setup({ enabled: true });
  try {
    const input = new PassThrough();
    let got: Record<string, unknown> | undefined;
    const run = runProxy({
      name: "up", upstreamArgv: [process.execPath, join(s.dir, "up.mjs")], policy: ASK, ledger: s.ledger, approver: NO_APPROVER,
      resume: proxyResume(s.ledger, s.dir, { pendingMs: 600_000, useMs: 120_000 }), clientIn: input,
      clientOut: { write: (x: string) => { const m = JSON.parse(x.trim()) as Record<string, unknown>; if (m.id === 77) got = m; } },
    });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "up.echo", arguments: {}, inputResponses: { q: { a: 1 } } } }) + "\n");
    const until = Date.now() + 15_000;
    while (!got && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    input.end(); await run;
    assert.ok(got); assert.doesNotMatch(msg(got!), /pending request/);
    assert.equal(s.requests().length, 0);
  } finally { s.cleanup(); }
});

test("Hermes and proxy approvals never spend each other (separate fingerprints and labels)", () => {
  const s = setup({ enabled: true });
  try {
    const call = { agent: "x", sessionId: "s", cwd: "/w", toolName: "mcp:up.echo", toolInput: { text: "a" } };
    assert.notEqual(deferredFingerprint(call), deferredFingerprint(call, PROXY_HARNESS));
    const hermes = new DeferredApprovals(s.ledger);
    const req = hermes.request(call, { summary: "s", reason: "r" });
    answerById(s.ledger, req.nonce.slice(0, 8), "approve");
    const proxy = new DeferredApprovals(s.ledger, { harness: PROXY_HARNESS });
    assert.equal(proxy.consume(call), false, "a Hermes approval is not a proxy approval");
    assert.equal(hermes.consume(call), true, "and Hermes still spends its own");
  } finally { s.cleanup(); }
});
