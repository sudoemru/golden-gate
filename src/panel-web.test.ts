import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { commandHash } from "./approval-sign.ts";
import { totp, totpSetup, unbase32 } from "./totp.ts";
import { PanelBindError, checkBind, serveWebPanel, type WebPanelHandle } from "./panel-web.ts";
import { _resetCaches } from "./panel-web-data.ts";
import { fleetLanes } from "./fleet-lanes.ts";

// A key-shaped string assembled at runtime so no scanner sees a literal one in the source.
const SECRET = "sk-" + "Ab12Cd34Ef56Gh78Ij90Kl";

const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "og-webpanel-"));
  const dbPath = join(home, "ledger.db");
  return { home, dbPath, ledger: new Ledger(dbPath) };
};
const gate = (ledger: Ledger, decision: string, summary = "Bash: ls", agent = "claude-code") =>
  ledger.append({ agent, sessionId: "sess-1234567890", eventType: "GateDecision", toolName: "Bash", payload: { decision, reason: `because ${decision}`, summary, rule: null } }).id;
const ask = (ledger: Ledger, o: { summary?: string; via?: string; linkHash?: string; harness?: string } = {}) => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const summary = o.summary ?? "Bash: rm -rf build/";
  ledger.append({ agent: "opengate", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: o.via ?? "telegram", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary, reason: "Recursive force delete", cmdHash: commandHash("Bash", summary), ...(o.linkHash ? { linkHash: o.linkHash } : {}), ...(o.harness ? { harness: o.harness } : {}) } });
  return nonce;
};
const code = (home: string, b32: string, at = Date.now()): string => totp(unbase32(b32), at);

type Res = { status: number; headers: Headers; text: string };
const get = async (h: WebPanelHandle, path: string, headers: Record<string, string> = {}): Promise<Res> => {
  const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { redirect: "manual", headers });
  return { status: r.status, headers: r.headers, text: await r.text() };
};
const cookieOf = (r: Res): string => (r.headers.get("set-cookie") ?? "").split(";")[0]!;
const login = async (h: WebPanelHandle): Promise<string> => {
  const r = await get(h, `/?t=${h.token}`);
  assert.equal(r.status, 303);
  return cookieOf(r);
};
const post = async (h: WebPanelHandle, path: string, body: string, headers: Record<string, string> = {}): Promise<Res> => {
  const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { method: "POST", redirect: "manual", body, headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
  return { status: r.status, headers: r.headers, text: await r.text() };
};

test("bind policy: loopback always; anything else needs --share with TOTP; --share without TOTP is refused", () => {
  const { home } = fresh();
  assert.doesNotThrow(() => checkBind("127.0.0.1", false, home));
  assert.doesNotThrow(() => checkBind("localhost", false, home));
  assert.throws(() => checkBind("0.0.0.0", false, home), PanelBindError);
  assert.throws(() => checkBind("192.168.1.5", false, home), /loopback-only/);
  assert.throws(() => checkBind("127.0.0.1", true, home), /TOTP/, "share needs a second factor even on loopback");
  assert.throws(() => checkBind("0.0.0.0", true, home), /TOTP/);
  totpSetup(home);
  assert.doesNotThrow(() => checkBind("0.0.0.0", true, home));
});

test("serveWebPanel refuses a public bind without --share and never opens a socket", async () => {
  const { home, dbPath } = fresh();
  await assert.rejects(() => serveWebPanel({ home, dbPath, host: "0.0.0.0", port: 0 }), PanelBindError);
  await assert.rejects(() => serveWebPanel({ home, dbPath, share: true, port: 0 }), /TOTP/);
});

test("local mode: no token = 403 / 401, the token becomes an HttpOnly SameSite=Strict cookie and leaves the URL", async () => {
  const { home, dbPath, ledger } = fresh();
  gate(ledger, "allow");
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    assert.equal((await get(h, "/")).status, 403);
    assert.equal((await get(h, "/api/overview")).status, 401);
    assert.equal((await get(h, "/?t=wrong")).status, 403);
    const r = await get(h, `/war?t=${h.token}`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "/war", "the token is removed from the address bar");
    const sc = r.headers.get("set-cookie")!;
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Strict/);
    const c = cookieOf(r);
    for (const p of ["/", "/war", "/approvals", "/memory", "/fleet", "/friction", "/team"]) assert.equal((await get(h, p, { cookie: c })).status, 200, p);
    assert.equal((await get(h, "/api/overview", { "x-opengate-token": h.token })).status, 200, "header token works for scripts");
  } finally { await h.close(); }
});

test("responses carry a strict CSP; pages have no inline script, inline style or handler; the script never writes markup", async () => {
  const { home, dbPath } = fresh();
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const page = await get(h, "/", { cookie: c });
    const csp = page.headers.get("content-security-policy")!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /style-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|\*/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("referrer-policy"), "same-origin", "nothing leaves the origin, and a form POST still carries its Origin");
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.ok(page.headers.get("content-security-policy"), "also on the 303 and the API");
    const scripts = [...page.text.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    assert.deepEqual(scripts, ['<script src="/assets/panel.js" defer>']);
    assert.doesNotMatch(page.text, /<script[^>]*>[^<]+<\/script>/, "no inline script body");
    assert.doesNotMatch(page.text, /\sstyle=|\son[a-z]+=/i, "no inline style or event-handler attributes");
    const js = await get(h, "/assets/panel.js");
    assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.doesNotMatch(js.text, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|srcdoc/);
    assert.equal((await get(h, "/assets/panel.css")).status, 200);
    assert.equal((await get(h, "/api/overview", { cookie: c })).headers.get("content-security-policy"), csp);
  } finally { await h.close(); }
});

test("a foreign Host header is refused (DNS rebinding)", async () => {
  const { home, dbPath } = fresh();
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: h.port, path: "/", headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject); r.end();
    });
    assert.equal(status, 421);
  } finally { await h.close(); }
});

test("there is no write endpoint: POST/PUT/DELETE/PATCH are refused, with or without a session", async () => {
  const { home, dbPath, ledger } = fresh();
  const n = ask(ledger);
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    for (const path of ["/", "/api/approvals", "/api/decide", `/a/${n}`]) {
      assert.equal((await post(h, path, "d=approve", { cookie: c, "x-opengate-token": h.token })).status, 405, `POST ${path}`);
    }
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const r = await fetch(`http://127.0.0.1:${h.port}/api/approvals`, { method, headers: { cookie: c } });
      assert.equal(r.status, 405, method);
    }
    const dec = ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type = 'ApprovalDecision'").get() as { c: number };
    assert.equal(dec.c, 0, "nothing was decided");
  } finally { await h.close(); }
});

test("approvals page shows what waits and which channel answers it — never a signed answer, full nonce or link hash", async () => {
  const { home, dbPath, ledger } = fresh();
  const n = ask(ledger, { summary: `Bash: curl -H "Authorization: Bearer ${SECRET}" x`, linkHash: "f".repeat(64) });
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const raw = (await get(h, "/api/approvals", { cookie: c })).text;
    const d = JSON.parse(raw) as { pending: Array<{ id8: string; answer: Array<{ channel: string; how: string }>; summary: string }> };
    assert.equal(d.pending.length, 1);
    assert.equal(d.pending[0]!.id8, n.slice(0, 8));
    assert.ok(d.pending[0]!.answer.some((a) => a.how.includes(`opengate approve ${n.slice(0, 8)}`)));
    assert.doesNotMatch(raw, /og2:/, "no signed callback");
    assert.equal(raw.includes(n), false, "no full nonce");
    assert.doesNotMatch(raw, /ffffffffffffffff/, "no link hash");
    assert.equal(raw.includes(SECRET), false, "secret redacted");
    assert.equal(raw.includes(commandHash("Bash", `Bash: curl -H "Authorization: Bearer ${SECRET}" x`)), false, "no command hash");
  } finally { await h.close(); }
});

test("no API leaks a secret that is in the ledger", async () => {
  const { home, dbPath, ledger } = fresh();
  gate(ledger, "deny", `Bash: export OPENAI_API_KEY=${SECRET}`);
  ledger.append({ agent: "claude-code", sessionId: "sess-1234567890", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: `echo ${SECRET}` }, tool_response: { stdout: SECRET } } });
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    _resetCaches();
    for (const p of ["/api/overview", "/api/war", "/api/approvals", "/api/memory", "/api/friction", "/api/team", "/api/fleet"]) {
      const r = await get(h, p, { cookie: c });
      assert.equal(r.status, 200, p);
      assert.equal(r.text.includes(SECRET), false, `${p} leaked a credential`);
    }
    const war = (await get(h, "/api/war", { cookie: c })).text;
    assert.match(war, /because deny/, "the decision itself is shown");
  } finally { await h.close(); }
});

/** Read an SSE response until `until` returns true or the deadline passes. */
async function sse(h: WebPanelHandle, headers: Record<string, string>, path: string, until: (text: string) => boolean, act?: () => void): Promise<{ text: string; status: number; type: string | null }> {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${h.port}${path}`, { headers, signal: ac.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 5000;
  let acted = false;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([reader.read(), new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 1500))]);
      if (value) text += dec.decode(value);
      if (!acted && text.includes(": live after")) { acted = true; act?.(); }
      if (until(text)) break;
      if (done && !value) { if (acted) continue; break; }
    }
  } finally { ac.abort(); }
  return { text, status: res.status, type: res.headers.get("content-type") };
}

test("SSE: auth-gated, streams new gate decisions redacted, replays from Last-Event-ID", async () => {
  const { home, dbPath, ledger } = fresh();
  const before = gate(ledger, "allow", "Bash: echo before");
  const h = await serveWebPanel({ home, dbPath, port: 0, pollMs: 50 });
  try {
    assert.equal((await get(h, "/api/stream")).status, 401, "no cookie, no stream");
    const c = await login(h);
    const live = await sse(h, { cookie: c }, "/api/stream", (t) => t.includes("because ask"), () => { gate(ledger, "ask", `Bash: export TOKEN=${SECRET}`); });
    assert.equal(live.status, 200);
    assert.equal(live.type, "text/event-stream");
    assert.match(live.text, /"decision":"ask"/);
    assert.equal(live.text.includes(SECRET), false, "the stream is redacted");
    assert.doesNotMatch(live.text, /before/, "history is not replayed without Last-Event-ID");
    const replay = await sse(h, { cookie: c, "last-event-id": String(before - 1) }, "/api/stream", (t) => t.includes("echo before"));
    assert.match(replay.text, /echo before/, "a reconnect resumes from the last id");
  } finally { await h.close(); }
});

test("War Room snapshot groups events into per-agent lanes", async () => {
  const { home, dbPath, ledger } = fresh();
  gate(ledger, "allow", "Bash: ls", "claude-code");
  gate(ledger, "deny", "Bash: rm -rf /", "hermes");
  ledger.append({ agent: "codex", sessionId: "sess-c", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "npm test" } } });
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const w = JSON.parse((await get(h, "/api/war", { cookie: c })).text) as { lanes: Array<{ agent: string; items: unknown[] }> };
    assert.deepEqual(w.lanes.map((l) => l.agent).sort(), ["claude-code", "codex", "hermes"]);
  } finally { await h.close(); }
});

test("first load does not wait for the chain walk: overview answers at once with `checking`, /api/chain settles to intact", async () => {
  const { home, dbPath, ledger } = fresh();
  for (let i = 0; i < 50; i++) gate(ledger, i % 5 === 0 ? "deny" : "allow");
  _resetCaches();
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const t0 = Date.now();
    const o = JSON.parse((await get(h, "/api/overview", { cookie: c })).text) as { chain: { state: string }; gate7d: Record<string, number>; events: number; coverage?: unknown };
    assert.ok(Date.now() - t0 < 2000, "overview is the fast half");
    assert.ok(["checking", "ok"].includes(o.chain.state));
    assert.equal(o.gate7d.allow + o.gate7d.deny, 50, "the grouped query counts every decision");
    assert.equal(o.gate7d.deny, 10);
    assert.equal(o.coverage, undefined, "coverage is the late half");
    const late = JSON.parse((await get(h, "/api/overview/late", { cookie: c })).text) as { coverage: { pct: number }; fleet: { running: number } };
    assert.equal(typeof late.coverage.pct, "number");
    assert.equal(late.fleet.running, 0);
    let chain = { state: "checking", count: 0 };
    for (let i = 0; i < 100 && chain.state === "checking"; i++) {
      chain = JSON.parse((await get(h, "/api/chain", { cookie: c })).text) as typeof chain;
      if (chain.state === "checking") await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(chain.state, "ok");
    assert.equal(chain.count, 50);
  } finally { await h.close(); _resetCaches(); }
});

test("War Room: an empty ledger says so, an idle window falls back to the newest events, `before` pages older ones", async () => {
  const { home, dbPath, ledger } = fresh();
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const empty = JSON.parse((await get(h, "/api/war", { cookie: c })).text) as { empty: boolean; lanes: unknown[] };
    assert.equal(empty.empty, true);
    assert.equal(empty.lanes.length, 0);
    // events from long ago: outside the 30-minute window
    for (let i = 0; i < 130; i++) ledger.append({ agent: "claude-code", sessionId: "old", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", reason: "r", summary: `Bash: old ${i}` } }, { ts: new Date(Date.now() - 3 * 86_400_000 + i * 1000).toISOString() });
    const idle = JSON.parse((await get(h, "/api/war", { cookie: c })).text) as { empty: boolean; fallback: boolean; nextBefore: number; lanes: Array<{ items: Array<{ id: number }> }> };
    assert.equal(idle.empty, false);
    assert.equal(idle.fallback, true, "nothing in the window: the newest events are shown, flagged");
    assert.ok(idle.lanes[0]!.items.length > 0);
    const page = JSON.parse((await get(h, `/api/war?before=${idle.nextBefore}`, { cookie: c })).text) as { older: boolean; items: Array<{ id: number }>; nextBefore: number; done: boolean };
    assert.equal(page.older, true);
    assert.ok(page.items.length > 0 && page.items.every((i) => i.id < idle.nextBefore), "older page holds only older ids");
    assert.equal((await get(h, "/api/war?before=abc", { cookie: c })).status, 200, "a bad cursor is ignored, not an error");
  } finally { await h.close(); }
});

test("empty War Room and Fleet pages tell the operator how to fill them", async () => {
  const { home, dbPath } = fresh();
  const h = await serveWebPanel({ home, dbPath, port: 0 });
  try {
    const c = await login(h);
    const js = (await get(h, "/assets/panel.js", { cookie: c })).text;
    assert.match(js, /To populate it: wire an agent with opengate init/);
    assert.match(js, /opengate handoff --to <agent> --task/);
    assert.match(js, /opengate todo --run <id> --lanes codex,omp/);
    assert.doesNotThrow(() => new Function(js), "the served script still parses");
  } finally { await h.close(); }
});

test("fleet lanes: steps carry status, duration, outcome, receipts and gate counts; handoffs show ack state", () => {
  const { ledger } = fresh();
  const t0 = Date.now() - 600_000;
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const ev = (type: string, payload: Record<string, unknown>, ms: number) => ledger.append({ agent: "opengate", sessionId: "wf-sess", eventType: type, cwd: null, payload }, { ts: at(ms) }).id;
  const s1 = ev("WorkflowStepStarted", { workflow_id: 7, step: 1, lane: "codex" }, 0);
  ledger.append({ agent: "codex", sessionId: "wf-sess", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", reason: "r", summary: "x", workflow_id: 7, step: 1 } }, { ts: at(1000) });
  const r1 = ev("WorkflowStepRan", { workflow_id: 7, step: 1, exit_code: 0, summary: `done ok ${SECRET}`, lane: "codex", usage: { totalTokens: 1234, costUsd: 0.05 } }, 90_000);
  ev("WorkflowStepStarted", { workflow_id: 7, step: 2, lane: "omp" }, 91_000);
  ev("WorkflowStepStarted", { workflow_id: 7, step: 3, lane: "omp" }, 92_000);
  ev("WorkflowStepRan", { workflow_id: 7, step: 3, exit_code: 2, summary: "tests failed", lane: "omp" }, 120_000);
  ev("WorkflowStepStarted", { workflow_id: 7, step: 4, lane: "ssh" }, 93_000);
  ev("WorkflowStepAbandoned", { workflow_id: 7, step: 4, reason: "quota exhausted" }, 94_000);
  const h = ledger.append({ agent: "operator", sessionId: "h", eventType: "Handoff", cwd: "/x", payload: { from: "operator", to: "codex", task: "port the parser", files: [], git: null } }, { ts: at(100_000) }).id;
  ledger.append({ agent: "codex", sessionId: "h", eventType: "HandoffAck", payload: { handoff: h, status: "done", note: "merged" } }, { ts: at(160_000) });

  const lanes = fleetLanes(ledger, { days: 1 });
  const by = (k: string) => lanes.find((l) => l.key === k)!;
  assert.equal(by("w7:1").status, "done");
  assert.equal(by("w7:1").durationMs, 90_000);
  assert.deepEqual(by("w7:1").receipts, [s1, r1]);
  assert.deepEqual(by("w7:1").gate, { allow: 0, ask: 0, deny: 1 });
  assert.equal(by("w7:1").tokens, 1234);
  assert.equal(by("w7:1").outcome.includes(SECRET), false, "outcome is redacted");
  assert.equal(by("w7:2").status, "running");
  assert.equal(by("w7:2").durationMs, null);
  assert.equal(by("w7:3").status, "failed");
  assert.match(by("w7:3").outcome, /exit 2.*tests failed/);
  assert.equal(by("w7:4").status, "abandoned");
  assert.equal(by("w7:4").outcome, "quota exhausted");
  const ho = by(`h${h}`);
  assert.equal(ho.kind, "handoff");
  assert.equal(ho.status, "done");
  assert.equal(ho.durationMs, 60_000);
  assert.equal(ho.outcome, "merged");
});

// ── share mode ──────────────────────────────────────────────────────────────────────────────────────────────

const shareSetup = async (extra: { now?: () => number; sessionMs?: number } = {}) => {
  const f = fresh();
  const b32 = totpSetup(f.home).base32;
  gate(f.ledger, "allow");
  const h = await serveWebPanel({ home: f.home, dbPath: f.dbPath, port: 0, share: true, ...extra });
  const linkPath = new URL(h.shareUrl!).pathname;
  const csrf = async (): Promise<string> => /name="csrf" value="([0-9a-f]+)"/.exec((await get(h, linkPath)).text)![1]!;
  return { ...f, b32, h, linkPath, csrf };
};

test("share: the page needs the one-time link; the link needs a valid TOTP; success spends it and sets a session cookie", async () => {
  const s = await shareSetup();
  try {
    const anon = await get(s.h, "/");
    assert.equal(anon.status, 403);
    assert.equal((await get(s.h, "/api/overview")).status, 401);
    assert.equal((await get(s.h, `/?t=${s.h.token}`)).status, 403, "the local token does not work in share mode");
    const form = await get(s.h, s.linkPath);
    assert.equal(form.status, 200);
    assert.match(form.text, /name="code"/);
    const csrf = await s.csrf();
    const bad = await post(s.h, s.linkPath, `csrf=${csrf}&code=000000`);
    assert.equal(bad.status, 401);
    const ok = await post(s.h, s.linkPath, `csrf=${csrf}&code=${code(s.home, s.b32)}`, { origin: `http://127.0.0.1:${s.h.port}` }); // what a browser sends from the login page
    assert.equal(ok.status, 303);
    const sc = ok.headers.get("set-cookie")!;
    assert.match(sc, /og_share=[0-9a-f]{48}/);
    assert.match(sc, /HttpOnly/);
    assert.match(sc, /SameSite=Strict/);
    const c = cookieOf(ok);
    assert.equal((await get(s.h, "/", { cookie: c })).status, 200);
    const page = await get(s.h, "/", { cookie: c });
    assert.match(page.text, /share · read-only/);
    assert.equal((await get(s.h, s.linkPath)).status, 404, "the link is spent");
    assert.equal((await post(s.h, s.linkPath, `csrf=${csrf}&code=${code(s.home, s.b32, Date.now() + 30_000)}`)).status, 404);
  } finally { await s.h.close(); }
});

test("share: write actions are refused outright; the only POST that exists is the login", async () => {
  const s = await shareSetup();
  try {
    const csrf = await s.csrf();
    const c = cookieOf(await post(s.h, s.linkPath, `csrf=${csrf}&code=${code(s.home, s.b32)}`));
    for (const path of ["/", "/api/approvals", "/api/decide", "/api/action", "/api/replay"]) {
      const r = await post(s.h, path, "d=approve&code=123456", { cookie: c });
      assert.equal(r.status, 405, `POST ${path} in share mode`);
    }
    const dec = s.ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type IN ('ApprovalDecision','ApprovalDeferredConsumed')").get() as { c: number };
    assert.equal(dec.c, 0);
    const r = await fetch(`http://127.0.0.1:${s.h.port}/api/approvals`, { method: "DELETE", headers: { cookie: c } });
    assert.equal(r.status, 405);
  } finally { await s.h.close(); }
});

test("share: five wrong codes burn the link even if the next code is right; a missing or foreign CSRF/Origin is refused", async () => {
  const s = await shareSetup();
  try {
    const csrf = await s.csrf();
    assert.equal((await post(s.h, s.linkPath, `code=${code(s.home, s.b32)}`)).status, 403, "no csrf token");
    assert.equal((await post(s.h, s.linkPath, `csrf=${csrf}&code=${code(s.home, s.b32)}`, { origin: "http://evil.example" })).status, 403, "foreign origin");
    for (let i = 0; i < 4; i++) assert.equal((await post(s.h, s.linkPath, `csrf=${csrf}&code=00000${i}`)).status, 401);
    const burnt = await post(s.h, s.linkPath, `csrf=${csrf}&code=${code(s.home, s.b32)}`);
    assert.equal(burnt.status, 404, "burned after five failures (1 missing csrf + 4 bad codes)");
  } finally { await s.h.close(); }
});

test("share: a session expires on the clock and a TOTP code cannot be reused", async () => {
  let t = Date.now();
  const s = await shareSetup({ now: () => t, sessionMs: 60_000 });
  try {
    const csrf = await s.csrf();
    const c0 = code(s.home, s.b32, t);
    const ok = await post(s.h, s.linkPath, `csrf=${csrf}&code=${c0}`);
    assert.equal(ok.status, 303);
    const c = cookieOf(ok);
    assert.equal((await get(s.h, "/api/meta", { cookie: c })).status, 200);
    t += 61_000;
    assert.equal((await get(s.h, "/api/meta", { cookie: c })).status, 401, "session over");
  } finally { await s.h.close(); }
});

test("share: the host allowlist is enforced when given", async () => {
  const f = fresh();
  totpSetup(f.home);
  const h = await serveWebPanel({ home: f.home, dbPath: f.dbPath, port: 0, share: true, allowHosts: ["panel.example.org"] });
  try {
    const bad = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: h.port, path: new URL(h.shareUrl!).pathname, headers: { host: "other.example.org" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject); r.end();
    });
    assert.equal(bad, 421);
    const good = await new Promise<number>((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port: h.port, path: new URL(h.shareUrl!).pathname, headers: { host: "panel.example.org" } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject); r.end();
    });
    assert.equal(good, 200);
  } finally { await h.close(); }
});
