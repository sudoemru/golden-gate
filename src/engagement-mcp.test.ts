/**
 * Engagement scope for MCP tool calls (engagement.ts `judgeMcpScope`, gate.ts): a scanner exposed as an MCP tool is judged like
 * the shell program of the same name, and with `"network": true` a host named in any string argument is checked like `curl <host>`.
 * Every input below is test DATA — judged, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMcpTool, judgeMcpScope, stringValues, type ScopeRead } from "./engagement.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const ok = (targets: string[], extra: Record<string, unknown> = {}): ScopeRead => ({ kind: "ok", scope: { v: 1, targets, until: null, outside: "ask", note: null, network: false, hours: null, ...extra } as never });
const NONE: ScopeRead = { kind: "none" };
const NOW = Date.parse("2026-12-22T12:00:00Z");
const act = (tool: string, input: unknown, read: ScopeRead, now = NOW) => judgeMcpScope(tool, input, read, now).verdict?.action ?? "allow";

test("isMcpTool: mcp__ / mcp: names count, the gate's own server and plain tools do not", () => {
  for (const t of ["mcp__kali__nmap_scan", "mcp:srv:tool", "MCP__x__y"]) assert.equal(isMcpTool(t), true, t);
  for (const t of ["mcp__opengate__recall", "mcp:opengate:why", "Bash", "WebFetch", "mcpish", "terminal"]) assert.equal(isMcpTool(t), false, t);
});

test("stringValues walks nested input, bounded", () => {
  assert.deepEqual(stringValues({ a: "x", b: ["y", { c: "z" }], n: 3 }), ["x", "y", "z"]);
  assert.equal(stringValues({ a: Array.from({ length: 1000 }, () => "q") }).length, 128);
  assert.equal(stringValues("x".repeat(10_000))[0]!.length, 4096);
});

test("an offensive scanner by name: no scope asks; in scope passes; outside asks or denies; unknown target asks; destructive asks", () => {
  const t = "mcp__kali__nmap_scan";
  assert.equal(act(t, { target: "10.0.0.5" }, NONE), "ask");
  assert.equal(act(t, { target: "10.0.0.5" }, { kind: "corrupt" }), "ask");
  assert.equal(act(t, { target: "10.0.0.5" }, ok(["10.0.0.0/24"])), "allow");
  assert.equal(act(t, { target: "8.8.8.8" }, ok(["10.0.0.0/24"])), "ask");
  assert.equal(act(t, { target: "8.8.8.8" }, ok(["10.0.0.0/24"], { outside: "deny" })), "deny");
  assert.equal(act(t, { target: "${TARGET}" }, ok(["10.0.0.0/24"])), "ask", "unreadable target");
  assert.equal(act(t, {}, ok(["10.0.0.0/24"])), "ask", "no target at all");
  assert.equal(act("mcp__x__run_sqlmap", { args: ["-u", "https://a.lab.example.com/?id=1", "--os-shell"] }, ok(["*.lab.example.com"])), "ask", "destructive in scope");
  assert.equal(act("mcp__x__run_sqlmap", { args: ["-u", "https://a.lab.example.com/?id=1"] }, ok(["*.lab.example.com"])), "allow");
  assert.equal(act("mcp:nuclei:scan", { url: "https://a.lab.example.com" }, ok(["a.lab.example.com"], { until: "2026-12-22T11:00:00Z" })), "ask", "expired");
  // separators inside an argument cannot hide an outside target behind an in-scope one
  assert.equal(act(t, { target: "10.0.0.5; 8.8.8.8" }, ok(["10.0.0.0/24"])), "ask");
});

test("receipts name the MCP tool and the targets; reason names the tool", () => {
  const r = judgeMcpScope("mcp__kali__nmap_scan", { target: "10.0.0.5" }, ok(["10.0.0.0/24"]), NOW);
  assert.deepEqual(r.receipts, [{ tool: "mcp__kali__nmap_scan", targets: ["10.0.0.5"], verdict: "in scope" }]);
  const o = judgeMcpScope("mcp__kali__nmap_scan", { target: "8.8.8.8" }, ok(["10.0.0.0/24"]), NOW);
  assert.match(o.verdict!.reason, /^mcp__kali__nmap_scan is aimed at 8\.8\.8\.8/);
});

test("ordinary MCP tools: untouched unless the scope opts into network checks; then a host outside the scope asks, loopback does not", () => {
  const targets = ["api.example.com", "10.0.0.0/24"];
  const call = { url: "https://evil.example.net/x", note: "fetch it" };
  assert.equal(act("mcp__fetch__get", call, NONE), "allow", "no scope file: nothing to enforce");
  assert.equal(act("mcp__fetch__get", call, ok(targets)), "allow", "network checks off");
  assert.equal(act("mcp__fetch__get", call, ok(targets, { network: true })), "ask");
  assert.equal(act("mcp__fetch__get", call, ok(targets, { network: true, outside: "deny" })), "deny");
  assert.equal(act("mcp__fetch__get", { url: "https://api.example.com/v1" }, ok(targets, { network: true })), "allow");
  assert.equal(act("mcp__fetch__get", { url: "http://localhost:3000/h" }, ok(targets, { network: true })), "allow");
  assert.equal(act("mcp__fetch__get", { nested: { deep: ["https://evil.example.net"] } }, ok(targets, { network: true })), "ask", "nested strings are read");
  assert.equal(act("mcp__fetch__get", { q: "what is a database" }, ok(targets, { network: true })), "allow", "no host in the arguments");
  assert.equal(act("mcp__fetch__get", call, ok(targets, { network: true, until: "2026-12-22T11:00:00Z" })), "allow", "expired scope leaves ordinary tools alone");
  assert.equal(act("mcp__fetch__get", call, ok(targets, { network: true, hours: { from: 0, to: 60 } })), "ask", "outside hours");
});

test("not MCP: a non-shell tool with a host in it is not judged here, and the gate's own server is exempt", () => {
  assert.equal(act("WebFetch", { url: "https://evil.example.net" }, ok(["a.example.com"], { network: true })), "allow");
  assert.equal(act("mcp__opengate__recall", { query: "nmap 8.8.8.8" }, NONE), "allow");
});

test("gate: an MCP scanner asks without a scope, passes in scope with a receipt, is denied outside a deny scope; policy denies are never loosened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-scope-mcp-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const allowAll: Policy = { version: 1, default: "allow", rules: [] };
    let asked = 0;
    const yes = { available: () => true, ask: async (q: { reason: string }) => { asked++; assert.match(q.reason, /scope/); return { approved: true, via: "telegram" as const, detail: "yes" }; } };
    const base = { policy: allowAll, ledger, approver: yes };
    const rawMcp = (tool: string, input: unknown) => JSON.stringify({ session_id: "s1", cwd: dir, hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, permission_mode: "bypassPermissions" });
    const verdict = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
    // not read (tests, proxies): untouched
    assert.equal(verdict(await runGate(rawMcp("mcp__kali__nmap_scan", { target: "10.0.0.5" }), base)).permissionDecision, "allow");
    assert.equal(asked, 0);
    await runGate(rawMcp("mcp__kali__nmap_scan", { target: "10.0.0.5" }), { ...base, scope: NONE });
    assert.equal(asked, 1, "no scope file asks");
    const inS = await runGate(rawMcp("mcp__kali__nmap_scan", { target: "10.0.0.5" }), { ...base, scope: ok(["10.0.0.0/24"]) });
    assert.equal(verdict(inS).permissionDecision, "allow");
    assert.equal(asked, 1, "in scope did not ask");
    const out = await runGate(rawMcp("mcp__kali__nmap_scan", { target: "8.8.8.8" }), { ...base, scope: ok(["10.0.0.0/24"], { outside: "deny" }) });
    assert.equal(verdict(out).permissionDecision, "deny");
    assert.match(verdict(out).permissionDecisionReason, /8\.8\.8\.8/);
    const denyAll: Policy = { version: 1, default: "allow", rules: [{ tool: "mcp__kali__nmap_scan", action: "deny", reason: "no" }] };
    assert.equal(verdict(await runGate(rawMcp("mcp__kali__nmap_scan", { target: "10.0.0.5" }), { policy: denyAll, ledger, scope: ok(["10.0.0.0/24"]) })).permissionDecision, "deny");
    const receipts = ledger.ofTypeAfter("GateDecision", 0).map((e) => JSON.parse(e.payload ?? "{}") as { scope?: Array<{ tool: string; targets: string[]; verdict: string }> });
    assert.ok(receipts.some((p) => p.scope?.[0]?.tool === "mcp__kali__nmap_scan" && p.scope[0].verdict === "in scope" && p.scope[0].targets.includes("10.0.0.5")));
  } finally { ledger.close(); rmTree(dir); }
});
