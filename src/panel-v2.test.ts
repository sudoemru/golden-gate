import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { newToken, route, serve, page } from "./panel.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-panel2-"));
  const prevHome = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = dir; // never the real ~/.opengate
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: { decision: "allow", policy_action: "allow", summary: "Bash: git status" } });
  ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
    payload: { tool_input: { command: "git status" } } });
  return { dir, dbPath, ledger, cleanup: () => { ledger.close(); if (prevHome === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prevHome; rmTree(dir); } };
}
const q = (s = "") => new URLSearchParams(s);

test("deferred Hermes approval shows harness + deferred, 10-min window, redacted", () => {
  const f = fixture();
  const secret = "sk-ant-api03-" + "A".repeat(40);
  new DeferredApprovals(f.ledger).request({ toolName: "terminal", input: { command: "deploy" } } as never, { summary: `deploy --key ${secret}`, reason: "ships" });
  const ap = route("/api/approvals", q(), f.ledger).body as { pending: Array<{ harness?: string; deferred?: boolean; expiresAt: number; summary: string }>; now: number };
  assert.equal(ap.pending.length, 1);
  assert.equal(ap.pending[0]!.harness, "hermes");
  assert.equal(ap.pending[0]!.deferred, true);
  assert.ok(ap.pending[0]!.expiresAt - ap.now > 9 * 60_000);
  assert.ok(!JSON.stringify(ap).includes(secret), "the secret never reaches the page");
  f.cleanup();
});

test("status page mirrors the MCP status rows", () => {
  const f = fixture();
  const b = route("/api/status", q(), f.ledger).body as { rows: Array<{ label: string; value: string }> };
  assert.deepEqual(b.rows.map((r) => r.label), ["chain", "facts", "open work", "approvals", "backup", "sync", "policy", "halt"]);
  assert.match(b.rows[0]!.value, /^OK \(\d+ events\)/);
  f.cleanup();
});

test("brain: superseded history carries the replacement; search filters", () => {
  const f = fixture();
  const store = new MemoryStore(f.ledger);
  const old = store.add({ kind: "fact", content: "deploy runs on port 80", scope: "/p", confidence: 0.7, sourceEventIds: [1] });
  const fresh = store.add({ kind: "fact", content: "deploy runs on port 8080", scope: "/p", confidence: 0.9, sourceEventIds: [1] });
  store.supersede(old.id, fresh.id, 2);
  const b = route("/api/brain-superseded", q(), f.ledger).body as { total: number; facts: Array<{ id: number; supersededBy: { id: number; content: string } | null }> };
  assert.equal(b.total, 1);
  assert.equal(b.facts[0]!.id, old.id);
  assert.equal(b.facts[0]!.supersededBy?.id, fresh.id);
  assert.equal((route("/api/brain-superseded", q("q=nomatch"), f.ledger).body as { total: number }).total, 0);
  const why = route("/api/why", q(`id=${old.id}`), f.ledger);
  assert.equal(why.status, 200);
  f.cleanup();
});

test("page has the new channels and no remote assets", () => {
  const html = page();
  for (const v of ["approvals", "replay", "status"]) assert.ok(html.includes(`["${v}",`), v);
  assert.ok(!/(src|href)=["']?https?:/i.test(html));
});

test("POST /api/replay: auth, CSRF, content-type, size, validation, and a real diff", async () => {
  const f = fixture();
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: f.dbPath });
  const base = s.url.split("/?")[0]!;
  const post = (body: unknown, headers: Record<string, string> = {}, tok: string | null = token) =>
    fetch(`${base}/api/replay`, { method: "POST", headers: { "content-type": "application/json", ...(tok ? { "x-opengate-token": tok } : {}), ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ policy: "{}" }, {}, null)).status, 403, "no token header");
    assert.equal((await fetch(`${base}/api/replay?t=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403, "query token is not enough for a write");
    assert.equal((await post({ policy: "{}" }, { origin: "http://evil.example" })).status, 403, "cross-origin");
    assert.equal((await fetch(`${base}/api/replay`, { method: "POST", headers: { "x-opengate-token": token, "content-type": "text/plain" }, body: "x" })).status, 415);
    assert.equal((await post({ policy: "" })).status, 400);
    assert.equal((await post({ policy: "not json" })).status, 422);
    assert.equal((await post({ policy: "x".repeat(300_000) })).status, 413);
    // A candidate that denies every Bash call flips the one recorded allow.
    const r = await post({ policy: JSON.stringify({ default: "allow", rules: [{ tool: "Bash", action: "deny", reason: "no shell" }] }), days: 7 });
    assert.equal(r.status, 200);
    const body = await r.json() as { ok: boolean; report: { calls: number; changed: number; transitions: Array<{ from: string; to: string }> } };
    assert.equal(body.ok, true);
    assert.equal(body.report.calls, 1);
    assert.equal(body.report.changed, 1);
    assert.equal(body.report.transitions[0]!.to, "deny");
    // The home policy file was never written; the ledger keeps a receipt.
    const l = new Ledger(f.dbPath);
    try { assert.equal(l.scanAll().filter((e) => e.eventType === "PolicySimulated").length, 1); } finally { l.close(); }
    // GET views need the token and carry the CSP.
    assert.equal((await fetch(`${base}/api/status`)).status, 403);
    const ok = await fetch(`${base}/api/status?t=${token}`);
    assert.equal(ok.status, 200);
    const csp = ok.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
  } finally { s.close(); f.cleanup(); }
});

test("approval.decide via the panel answers a deferred request exactly once", async () => {
  const f = fixture();
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: f.dbPath });
  const base = s.url.split("/?")[0]!;
  try {
    const { nonce } = new DeferredApprovals(f.ledger).request({ toolName: "terminal", input: { command: "x" } } as never, { summary: "x", reason: "r" });
    const act = () => fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", "x-opengate-token": token }, body: JSON.stringify({ op: "approval.decide", nonce, decision: "approve" }) });
    assert.equal((await act()).status, 200);
    assert.equal((await act()).status, 409, "already answered");
    const ap = route("/api/approvals", q(), f.ledger).body as { pending: unknown[]; recent: Array<{ decision: string; harness?: string }> };
    assert.equal(ap.pending.length, 0);
    assert.equal(ap.recent[0]!.decision, "approve");
    assert.equal(ap.recent[0]!.harness, "hermes");
  } finally { s.close(); f.cleanup(); }
});
