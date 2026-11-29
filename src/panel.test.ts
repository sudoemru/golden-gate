import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { DocStore } from "./docs.ts";
import { newToken, page, route, serve, tokenMatches } from "./panel.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-panel-"));
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  const docFile = (name: string, body: string) => {
    const p = join(dir, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  const read = ledger.append({ agent: "claude-code", sessionId: "sess-aaaa", eventType: "PostToolUse",
    toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: "/p/auth.ts" } } });
  ledger.append({ agent: "claude-code", sessionId: "sess-aaaa", eventType: "GateDecision", toolName: "Bash",
    cwd: "/p", payload: { decision: "deny", policy_action: "ask", permission_mode: "auto",
      reason: "Recursive force delete", summary: "Bash: rm -rf build/" } });
  const store = new MemoryStore(ledger);
  const fact = store.add({ kind: "fact", content: "auth lives in auth.ts", scope: "/p",
    confidence: 0.8, sourceEventIds: [read.id] });
  return { dir, dbPath, ledger, store, fact, read, docFile,
    cleanup: () => { ledger.close(); rmTree(dir) } };
}

const q = (s = "") => new URLSearchParams(s);

// ── the token ─────────────────────────────────────────────────────────────────

test("a token is required, and a wrong one of the same length is refused", () => {
  // Localhost is not a boundary: any process on this machine can reach an open
  // port, while the ledger file is 0600. Without the token the panel is a hole
  // in that.
  const t = newToken();
  assert.equal(tokenMatches(t, t), true);
  assert.equal(tokenMatches(undefined, t), false);
  assert.equal(tokenMatches("", t), false);
  assert.equal(tokenMatches("a".repeat(t.length), t), false);
  assert.equal(tokenMatches(t.slice(0, -1), t), false);
});

test("tokens are long and not repeated", () => {
  const a = newToken(), b = newToken();
  assert.ok(a.length >= 32, a.length);
  assert.notEqual(a, b);
});

// ── the drill-down, which is the point of the panel ──────────────────────────

test("a fact carries the count of its receipts", () => {
  const f = fixture();
  const body = route("/api/facts", q(), f.ledger).body as { facts: Array<{ id: number; sources: number }> };
  assert.equal(body.facts.length, 1);
  assert.equal(body.facts[0]!.sources, 1);
  f.cleanup();
});

test("the receipts view returns the actual events behind a fact", () => {
  // This is the one thing a terminal cannot do — follow a claim to its evidence
  // in one click — so it is the view that has to work.
  const f = fixture();
  const r = route("/api/why", q(`id=${f.fact.id}`), f.ledger);
  const body = r.body as { fact: { id: number }; events: Array<{ id: number; summary: string }> };
  assert.equal(r.status, 200);
  assert.equal(body.fact.id, f.fact.id);
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0]!.id, f.read.id);
  assert.match(body.events[0]!.summary, /auth\.ts/);
  f.cleanup();
});

test("asking for a fact that does not exist is a 404, not a crash", () => {
  const f = fixture();
  assert.equal(route("/api/why", q("id=9999"), f.ledger).status, 404);
  assert.equal(route("/api/why", q("id=abc"), f.ledger).status, 400);
  f.cleanup();
});

test("an unknown view is a 404", () => {
  const f = fixture();
  assert.equal(route("/api/whatever", q(), f.ledger).status, 404);
  f.cleanup();
});

// ── documents (K1.3) ─────────────────────────────────────────────────────────

test("/api/docs lists a registered document with its latest revision", () => {
  const f = fixture();
  const store = new DocStore(f.ledger);
  const p = f.docFile("guide.md", "# Guide\n\nfirst paragraph\n\nsecond paragraph");
  const r = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r.ok);
  const body = route("/api/docs", q(), f.ledger).body as { docs: Array<{ id: number; title: string | null; revisions: number; latestRev: number | null }> };
  assert.equal(body.docs.length, 1);
  assert.equal(body.docs[0]!.title, "Guide");
  assert.equal(body.docs[0]!.revisions, 1);
  assert.equal(body.docs[0]!.latestRev, 1);
  f.cleanup();
});

test("/api/doc returns numbered paragraphs of the latest revision by default, or a named one", () => {
  const f = fixture();
  const store = new DocStore(f.ledger);
  const p = f.docFile("guide.md", "para zero\n\npara one");
  const r1 = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r1.ok);
  if (!r1.ok) return;
  f.docFile("guide.md", "para zero v2\n\npara one");
  const r2 = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r2.ok);
  if (!r2.ok) return;

  const latest = route("/api/doc", q(`id=${r1.doc.id}`), f.ledger).body as { revision: { rev: number }; paragraphs: string[]; revisions: Array<{ rev: number }> };
  assert.equal(latest.revision.rev, 2);
  assert.deepEqual(latest.paragraphs, ["para zero v2", "para one"]);
  assert.equal(latest.revisions.length, 2);

  const first = route("/api/doc", q(`id=${r1.doc.id}&rev=1`), f.ledger).body as { revision: { rev: number }; paragraphs: string[] };
  assert.equal(first.revision.rev, 1);
  assert.deepEqual(first.paragraphs, ["para zero", "para one"]);

  assert.equal(route("/api/doc", q("id=999999"), f.ledger).status, 404);
  assert.equal(route("/api/doc", q("id=abc"), f.ledger).status, 400);
  f.cleanup();
});

test("/api/doc-diff shows what changed between two revisions", () => {
  const f = fixture();
  const store = new DocStore(f.ledger);
  const p = f.docFile("guide.md", "line one\nline two\n");
  const r1 = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r1.ok);
  if (!r1.ok) return;
  f.docFile("guide.md", "line one\nline TWO\n");
  const r2 = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r2.ok);

  const body = route("/api/doc-diff", q(`id=${r1.doc.id}&a=1&b=2`), f.ledger).body as { ops: Array<{ kind: string; line: string }> };
  assert.ok(body.ops.some((o) => o.kind === "del" && o.line === "line two"));
  assert.ok(body.ops.some((o) => o.kind === "add" && o.line === "line TWO"));

  assert.equal(route("/api/doc-diff", q(`id=${r1.doc.id}&a=1&b=99`), f.ledger).status, 404);
  f.cleanup();
});

test("/api/why includes the cited paragraph when a fact was `cite`d to a document", () => {
  const f = fixture();
  const store = new DocStore(f.ledger);
  const p = f.docFile("guide.md", "irrelevant paragraph\n\nauth lives in auth.ts, confirmed");
  const r = store.add({ path: p, agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(r.ok);
  if (!r.ok) return;
  const c = store.cite(f.fact.id, r.doc.id, 1, null, { agent: "claude-code", sessionId: "sess-aaaa", cwd: "/p" });
  assert.ok(c.ok);

  const body = route("/api/why", q(`id=${f.fact.id}`), f.ledger).body as { citations: Array<{ docId: number; paragraph: number; text: string }> };
  assert.equal(body.citations.length, 1);
  assert.equal(body.citations[0]!.docId, r.doc.id);
  assert.equal(body.citations[0]!.paragraph, 1);
  assert.match(body.citations[0]!.text, /auth lives in auth\.ts/);

  // A fact never cited to a document carries an empty, not missing, list.
  const other = f.store.add({ kind: "fact", content: "something else entirely", scope: "/p", confidence: 0.5, sourceEventIds: [f.read.id] });
  const otherBody = route("/api/why", q(`id=${other.id}`), f.ledger).body as { citations: unknown[] };
  assert.deepEqual(otherBody.citations, []);
  f.cleanup();
});

// ── redaction is not optional here either ────────────────────────────────────

test("a secret in a fact does not reach the page", () => {
  // The panel is not an exception to the rule that everything leaving the
  // ledger passes redact().
  const f = fixture();
  f.store.add({ kind: "fact", content: "the key is sk-ant-api03-" + "Z".repeat(40),
    scope: "/p", confidence: 0.5, sourceEventIds: [f.read.id] });
  const body = route("/api/facts", q(), f.ledger).body as { facts: Array<{ content: string }> };
  assert.ok(!body.facts.some((x) => /sk-ant-api03-Z/.test(x.content)), JSON.stringify(body.facts));
  f.cleanup();
});

test("a secret in an event summary does not reach the receipts view", () => {
  const f = fixture();
  const e = f.ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Bash",
    cwd: "/p", payload: { tool_input: { command: "curl -H 'Authorization: Bearer sk-ant-api03-" + "Q".repeat(40) + "'" } } });
  const m = f.store.add({ kind: "fact", content: "uses curl", scope: "/p", confidence: 0.5, sourceEventIds: [e.id] });
  const body = route("/api/why", q(`id=${m.id}`), f.ledger).body as { events: Array<{ summary: string }> };
  assert.ok(!body.events.some((x) => /sk-ant-api03-Q/.test(x.summary)), JSON.stringify(body.events));
  f.cleanup();
});

// ── the other views ──────────────────────────────────────────────────────────

test("the timeline groups events by session, newest first", () => {
  const f = fixture();
  const body = route("/api/timeline", q(), f.ledger).body as { sessions: Array<{ session: string; events: number; gate: number }> };
  assert.equal(body.sessions.length, 1);
  assert.equal(body.sessions[0]!.events, 2);
  assert.equal(body.sessions[0]!.gate, 1);
  f.cleanup();
});

test("gate decisions carry what the policy said as well as what happened", () => {
  // "deny" alone is not a story. The interesting row is one where the policy
  // said ask and the mode turned it into a deny.
  const f = fixture();
  const body = route("/api/gate", q(), f.ledger).body as { decisions: Array<{ decision: string; policy: string; mode: string }> };
  assert.equal(body.decisions[0]!.decision, "deny");
  assert.equal(body.decisions[0]!.policy, "ask");
  assert.equal(body.decisions[0]!.mode, "auto");
  f.cleanup();
});

test("health reports the chain honestly when it is broken", () => {
  const f = fixture();
  f.ledger.database.exec("UPDATE events SET payload = '{\"x\":1}' WHERE id = 1");
  const body = route("/api/health", q(), f.ledger).body as { chain: { ok: boolean; brokenAtId: number } };
  assert.equal(body.chain.ok, false);
  assert.equal(body.chain.brokenAtId, 1);
  f.cleanup();
});

// ── T-18: a public tunnel is a red line, not a log entry ────────────────────

test("health flags a public serve start in the last 24h", () => {
  const f = fixture();
  f.ledger.append({
    agent: "opengate", sessionId: "s", eventType: "ServeStarted", cwd: null,
    payload: { bind: "127.0.0.1", public: true, token_set: true, url: "https://example.trycloudflare.com" },
  });
  const body = route("/api/health", q(), f.ledger).body as { publicTunnel: { open: boolean; ts: string | null } };
  assert.equal(body.publicTunnel.open, true);
  assert.ok(body.publicTunnel.ts);
  f.cleanup();
});

test("health does not flag a private serve start", () => {
  const f = fixture();
  f.ledger.append({
    agent: "opengate", sessionId: "s", eventType: "ServeStarted", cwd: null,
    payload: { bind: "127.0.0.1", public: false, token_set: true },
  });
  const body = route("/api/health", q(), f.ledger).body as { publicTunnel: { open: boolean } };
  assert.equal(body.publicTunnel.open, false);
  f.cleanup();
});

test("the page renders a red line when a public tunnel is open", () => {
  const html = page();
  assert.match(html, /publicTunnel/);
  assert.match(html, /PUBLIC TUNNEL/);
});

// ── the page itself ──────────────────────────────────────────────────────────

test("the page loads nothing from anywhere", () => {
  // Zero dependencies is not only a package.json claim: a CDN font or script
  // would be a runtime dependency on somebody else's uptime and a channel out.
  const html = page();
  assert.doesNotMatch(html, /https?:\/\//, "the page references an external URL");
  assert.doesNotMatch(html, /<link[^>]+href/i);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
});

test("the page works in both themes", () => {
  const html = page();
  assert.match(html, /prefers-color-scheme:\s*dark/);
});

// ── the server ───────────────────────────────────────────────────────────────

test("the server binds loopback, refuses a bad token, and serves the page with one", async () => {
  const f = fixture();
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: f.dbPath });
  const base = s.url.split("/?")[0]!;
  try {
    const bad = await fetch(`${base}/?t=nope`);
    assert.equal(bad.status, 403);

    const good = await fetch(`${base}/?t=${token}`);
    assert.equal(good.status, 200);
    assert.match(good.headers.get("content-security-policy") ?? "", /default-src 'none'/);

    const api = await fetch(`${base}/api/facts?t=${token}`);
    const body = await api.json() as { facts: unknown[] };
    assert.equal(body.facts.length, 1);

    // No token at all on an API route is refused too, not just on the page.
    assert.equal((await fetch(`${base}/api/facts`)).status, 403);
  } finally {
    s.close();
    f.cleanup();
  }
});

test("the url it prints carries the token, so the operator can just open it", async () => {
  const f = fixture();
  const s = await serve({ port: 0, dbPath: f.dbPath });
  try {
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{48}$/);
  } finally {
    s.close();
    f.cleanup();
  }
});


// ── history, gate report, live stream ────────────────────────────────────────

test("the panel can walk a fact's chain and a file's changes", () => {
  const f = fixture();
  const fresh = f.store.add({ kind: "fact", content: "auth moved to auth/index.ts", scope: "/p", confidence: 0.8, sourceEventIds: [f.read.id] });
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: f.fact.id, by: fresh.id } });
  f.store.supersede(f.fact.id, fresh.id, receipt.id);
  const chain = route("/api/history", q(`fact=${f.fact.id}`), f.ledger).body as { chain: Array<{ id: number }> };
  assert.deepEqual(chain.chain.map((l) => l.id), [f.fact.id, fresh.id]);

  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Edit", cwd: "/p",
    payload: { tool_input: { file_path: "/p/auth.ts", old_string: "a", new_string: "b" } } });
  const file = route("/api/history", q("file=/p/auth.ts"), f.ledger).body as { changes: Array<{ kind: string }> };
  assert.equal(file.changes.length, 1);
  assert.equal(file.changes[0]!.kind, "edit");
  f.cleanup();
});

test("the panel serves the gate report", () => {
  const f = fixture();
  const body = route("/api/gate-report", q("days=7"), f.ledger).body as { total: number; silentDenies: number };
  assert.equal(body.total, 1);
  assert.equal(body.silentDenies, 1, "the fixture's auto/ask→deny is a silent deny");
  f.cleanup();
});

test("the page has History and Gate report views", () => {
  const html = page();
  assert.match(html, /"history"/);
  assert.match(html, /"gatereport"/);
});

test("the panel serves the connector catalog with a ledger-inferred status, touching no real config", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "sess-aaaa", eventType: "PostToolUse", toolName: "mcp__context7__resolve-library-id", cwd: "/p", payload: { tool_input: {} } });
  const body = route("/api/connectors", q(), f.ledger).body as { connectors: Array<{ name: string; status: string; calls: number }> };
  assert.ok(body.connectors.length >= 7, "the full catalog is always present, called or not");
  const context7 = body.connectors.find((c) => c.name === "context7")!;
  assert.equal(context7.status, "direct"); // seen only via the harness-native mcp__ record, no proxy-internal one
  assert.equal(context7.calls, 1);
  const shadcn = body.connectors.find((c) => c.name === "shadcn")!;
  assert.equal(shadcn.status, "not seen");
  f.cleanup();
});

test("the live stream pushes a new event to a connected page", async () => {
  // Others have a live activity feed. Ours is the ledger's tail over SSE: no
  // extra storage, and the CSP's connect-src 'self' already permits it.
  const f = fixture();
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: f.dbPath });
  const base = s.url.split("/?")[0]!;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 4000);
  try {
    const res = await fetch(`${base}/api/stream?t=${token}`, { signal: ac.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    // Something new happens after the page connected.
    const { Ledger } = await import("./ledger.ts");
    const other = new Ledger(f.dbPath);
    const added = other.append({ agent: "claude-code", sessionId: "s2", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "ls" } } });
    other.close();
    let buf = "";
    while (!/data: /.test(buf)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value);
    }
    assert.match(buf, new RegExp(`"id":${added.id}\\b`), buf);
    ac.abort();
  } finally {
    clearTimeout(timer);
    s.close();
    f.cleanup();
  }
});

// ── the readout (24.09 redesign) ─────────────────────────────────────────────

test("overview counts the week from the ledger: gate outcomes, facts, chain, todos", () => {
  const f = fixture();
  const { status, body } = route("/api/overview", q(), f.ledger) as { status: number; body: { chain: { ok: boolean }; gate: { deny: number; topRules: Array<{ rule: string }> }; facts: { total: number }; todos: { open: number } } };
  assert.equal(status, 200);
  assert.equal(body.chain.ok, true);
  assert.equal(body.gate.deny, 1);
  assert.match(body.gate.topRules[0]!.rule, /Recursive force delete/);
  assert.equal(body.facts.total, 1);
  assert.equal(body.todos.open, 0);
  f.cleanup();
});

test("the trace buckets agent activity per lane and marks what the gate did not allow", () => {
  const f = fixture();
  const { body } = route("/api/trace", q("range=24h"), f.ledger) as { body: { buckets: number; lanes: Array<{ agent: string; total: number }>; marks: Array<{ kind: string }>; learned: number[] } };
  assert.equal(body.buckets, 96);
  assert.deepEqual(body.lanes.map((l) => [l.agent, l.total]), [["claude-code", 1]]);
  assert.deepEqual(body.marks.map((m) => m.kind), ["deny"]);
  assert.equal(body.learned.reduce((s, n) => s + n, 0), 1, "the fact learned today is on the brain lane");
  f.cleanup();
});

test("the event log hides allow-decisions in quiet mode and says why the gate stopped a call", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "sess-aaaa", eventType: "GateDecision", toolName: "Read", cwd: "/p", payload: { decision: "allow", summary: "Read: /p/a.ts" } });
  const all = (route("/api/events", q(), f.ledger).body as { events: Array<{ type: string; decision: string | null; summary: string }> }).events;
  const quiet = (route("/api/events", q("quiet=1"), f.ledger).body as { events: Array<{ type: string; decision: string | null; summary: string }> }).events;
  assert.equal(all.filter((e) => e.type === "GateDecision").length, 2);
  assert.deepEqual(quiet.filter((e) => e.type === "GateDecision").map((e) => e.decision), ["deny"]);
  assert.match(quiet.find((e) => e.decision === "deny")!.summary, /rm -rf build\/ — Recursive force delete/);
  f.cleanup();
});

test("brain search filters by words and kind, newest first, and the receipts view carries the fact's standing", () => {
  const f = fixture();
  f.store.add({ kind: "structure", content: "the panel lives in panel.ts", scope: "/p", confidence: 0.7, sourceEventIds: [f.read.id] });
  const b = route("/api/brain", q("q=auth"), f.ledger).body as { total: number; facts: Array<{ content: string; knownAt: string; validFrom: { event: number; ts: string }; invalidatedBy: null }> };
  assert.equal(b.total, 1);
  assert.match(b.facts[0]!.content, /auth/);
  assert.equal(b.facts[0]!.knownAt, f.fact.createdAt);
  assert.equal(b.facts[0]!.validFrom.event, f.fact.validFromEvent);
  assert.equal(b.facts[0]!.invalidatedBy, null);
  const k = route("/api/brain", q("kind=structure"), f.ledger).body as { facts: Array<{ kind: string }> };
  assert.deepEqual(k.facts.map((x) => x.kind), ["structure"]);
  const why = route("/api/why", q(`id=${f.fact.id}`), f.ledger).body as { fact: { confidence: number; golden: boolean; createdAt: string; knownAt: string; validFrom: { event: number; ts: string }; invalidatedBy: null } };
  assert.equal(why.fact.confidence, 0.8);
  assert.equal(why.fact.knownAt, why.fact.createdAt);
  assert.equal(why.fact.validFrom.event, f.fact.validFromEvent);
  assert.equal(why.fact.invalidatedBy, null);
  assert.equal(why.fact.golden, false);
  f.cleanup();
});

test("actions: header token required, JSON only, cross-origin refused — and every action leaves a PanelAction receipt", async () => {
  const f = fixture();
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: f.dbPath });
  const base = s.url.split("/?")[0]!;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", "x-opengate-token": token, ...headers }, body: JSON.stringify(body) });
  try {
    // The query-string token is not enough for a write: a link can carry it, a header cannot be forged cross-site.
    assert.equal((await fetch(`${base}/api/action?t=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
    assert.equal((await post({ op: "decide", what: "x", because: "y" }, { origin: "http://evil.example" })).status, 403);
    assert.equal((await fetch(`${base}/api/action`, { method: "POST", headers: { "x-opengate-token": token, "content-type": "text/plain" }, body: "op=decide" })).status, 415);
    assert.equal((await post({ op: "drop.everything" })).status, 400);

    const decided = await post({ op: "decide", what: "the panel binds loopback only", because: "a ledger on the network is another product" });
    assert.equal(decided.status, 200);
    const promoted = await (await post({ op: "rule.promote", id: f.fact.id })).json() as { ok: boolean };
    assert.equal(promoted.ok, true);
    const corrected = await (await post({ op: "fact.correct", id: f.fact.id, statement: "auth lives in src/auth.ts", because: "moved" })).json() as { ok: boolean; id: number };
    assert.equal(corrected.ok, true);
    const again = await post({ op: "fact.correct", id: f.fact.id, statement: "twice", because: "no" });
    assert.equal(again.status, 409, "a retired fact cannot be corrected again");

    const l = new Ledger(f.dbPath);
    try {
      const receipts = l.scanAll().filter((e) => e.eventType === "PanelAction").map((e) => (JSON.parse(e.payload!) as { op: string }).op);
      assert.deepEqual(receipts, ["decide", "rule.promote", "fact.correct"], "only actions that happened are receipted");
      assert.equal(l.verify().ok, true, "the chain stays intact through panel writes");
      const fresh = new MemoryStore(l).get(corrected.id)!;
      assert.ok(fresh.sourceEventIds.includes(f.read.id), "the correction still cites the original receipt");
    } finally { l.close(); }
  } finally {
    s.close();
    f.cleanup();
  }
});

test("live, runs and approvals answer from the ledger; approval.decide only answers a pending request", () => {
  const f = fixture();
  const lv = route("/api/live", q(), f.ledger).body as { sessions: Array<{ agent: string; events: number }>; workflows: unknown[]; approvals: unknown[] };
  assert.equal(lv.sessions[0]!.agent, "claude-code");
  assert.deepEqual(lv.approvals, []);
  const rn = route("/api/runs", q(), f.ledger).body as { workflows: unknown[]; reports: unknown[] };
  assert.deepEqual([rn.workflows.length, rn.reports.length], [0, 0]);
  f.ledger.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce: "abcdef012345", expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "make deploy", reason: "Deploys" } });
  const ap = route("/api/approvals", q(), f.ledger).body as { pending: Array<{ nonce: string }> };
  assert.deepEqual(ap.pending.map((p) => p.nonce), ["abcdef012345"]);
  f.cleanup();
});
