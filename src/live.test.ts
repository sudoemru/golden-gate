import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { commandHash } from "./approval-sign.ts";
import { PAIR_MAX_FAILS, decide, liveItem, newPairCode, pendingView, recentNonAllow, sendPairCode, serveLive } from "./live.ts";
import { totpSetup } from "./totp.ts";

const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "og-live-"));
  const dbPath = join(home, "ledger.db");
  return { home, dbPath, ledger: new Ledger(dbPath) };
};
const count = (ledger: Ledger, type: string): number => (ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type = ?").get(type) as { c: number }).c;
const ask = (ledger: Ledger, o: { via?: string; team?: boolean; ttl?: number; summary?: string } = {}) => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const summary = o.summary ?? "Bash: rm -rf build/";
  ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: o.via ?? "telegram", nonce, expiresAt: Date.now() + (o.ttl ?? 60_000), toolName: "Bash", summary, reason: "Recursive force delete", cmdHash: commandHash("Bash", summary), ...(o.team ? { team: true } : {}) } });
  return nonce;
};
const gate = (ledger: Ledger, decision: string, summary = "Bash: ls", extra: Record<string, unknown> = {}) =>
  ledger.append({ agent: "claude-code", sessionId: "sess-1234567890", eventType: "GateDecision", toolName: "Bash", payload: { decision, reason: `because ${decision}`, summary, rule: null, ...extra } }).id;
type P = { nonce: string; approve?: string; deny?: string; team: boolean; summary: string };
/** The panel's second factor for Approve when no TOTP is set: the code that went to the operator's phone. */
const PAIR = "424242";
const fac = () => ({ pairCode: PAIR, pairFails: { n: 0 } });
const pend = (ledger: Ledger, home: string) => pendingView(ledger, home, Date.now()) as P[];

test("a pending ask from any channel shows with signed buttons; secrets in the summary are redacted", () => {
  const { home, ledger } = fresh();
  const key = "sk-" + "Ab12Cd34Ef56Gh78Ij90Kl";
  const n = ask(ledger, { summary: `Bash: export OPENAI_API_KEY=${key}` });
  const p = pend(ledger, home);
  assert.equal(p.length, 1);
  assert.equal(p[0]!.nonce, n);
  assert.match(p[0]!.approve!, /^og2:[0-9a-f]{24}:y:[0-9a-f]{20}$/);
  assert.match(p[0]!.deny!, /^og2:[0-9a-f]{24}:n:[0-9a-f]{20}$/);
  assert.doesNotMatch(p[0]!.summary, /sk-Ab12Cd34/);
});

test("decide: a valid signed approve is recorded once, as via:live; the same button again is refused", () => {
  const { home, ledger } = fresh();
  const n = ask(ledger);
  const p = pend(ledger, home)[0]!;
  const f = fac();
  const r = decide(ledger, home, { data: p.approve, code: PAIR }, Date.now(), f);
  assert.equal(r.status, 200);
  const dec = ledger.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalDecision'").all() as Array<{ payload: string }>;
  assert.equal(dec.length, 1);
  assert.deepEqual(JSON.parse(dec[0]!.payload), { nonce: n, decision: "approve", via: "live" });
  assert.equal(decide(ledger, home, { data: p.approve, code: PAIR }, Date.now(), f).status, 409);
  assert.equal(count(ledger, "ApprovalDecision"), 1);
});

test("decide: forged, edited, cross-request and expired answers decide nothing and are receipted", () => {
  const { home, ledger } = fresh();
  const a = ask(ledger), b = ask(ledger);
  const pa = pend(ledger, home).find((x) => x.nonce === a)!;
  const pb = pend(ledger, home).find((x) => x.nonce === b)!;
  assert.equal(decide(ledger, home, { data: pa.approve!.slice(0, -4) + "0000" }).status, 403, "forged MAC");
  assert.equal(decide(ledger, home, { data: pa.deny!.replace(":n:", ":y:") }).status, 403, "the decision is inside the MAC");
  assert.equal(decide(ledger, home, { data: pa.approve!.replace(a, b) }).status, 403, "B's request with A's MAC");
  assert.equal(decide(ledger, home, { data: "nonsense" }).status, 400);
  assert.equal(decide(ledger, home, { data: 42 }).status, 400);
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  assert.equal(count(ledger, "ApprovalCallbackRefused"), 5);
  assert.equal(decide(ledger, home, { data: pb.approve, code: PAIR }, Date.now(), fac()).status, 200);
  const c = ask(ledger, { ttl: 40 });
  const pc = pend(ledger, home).find((x) => x.nonce === c)!;
  assert.equal(decide(ledger, home, { data: pc.approve }, Date.now() + 1000).status, 409, "expired");
});

test("decide: with TOTP set, approve needs a fresh code and wrong ones lock the request; deny never needs one", () => {
  const { home, ledger } = fresh();
  totpSetup(home);
  const n = ask(ledger);
  const p = pend(ledger, home).find((x) => x.nonce === n)!;
  assert.equal(decide(ledger, home, { data: p.approve, code: "000000" }).status, 401);
  assert.equal(decide(ledger, home, { data: p.approve }).status, 401);
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  for (let i = 0; i < 3; i++) decide(ledger, home, { data: p.approve, code: "111111" });
  assert.equal(decide(ledger, home, { data: p.approve, code: "222222" }).status, 429, "locked after MAX_WEB_FAILURES wrong answers");
  const m = ask(ledger);
  const pm = pend(ledger, home).find((x) => x.nonce === m)!;
  assert.equal(decide(ledger, home, { data: pm.deny }).status, 200, "refusing weakens nothing");
});

test("decide: team asks have no buttons here", () => {
  const { home, ledger } = fresh();
  const n = ask(ledger, { team: true });
  const p = pend(ledger, home).find((x) => x.nonce === n)!;
  assert.equal(p.team, true);
  assert.equal(p.approve, undefined);
});

test("recentNonAllow lists denials and asks with the reason and skips allows", () => {
  const { ledger } = fresh();
  gate(ledger, "allow");
  gate(ledger, "deny", "Bash: cat ~/.ssh/id_rsa");
  gate(ledger, "ask", "Bash: git push --force");
  const r = recentNonAllow(ledger);
  assert.deepEqual(r.map((x) => x.decision), ["ask", "deny"]);
  assert.equal(r[1]!.reason, "because deny");
});

test("liveItem never leaks a sealed payload and clips long text", () => {
  const it = liveItem({ id: 1, ts: "t", agent: "a", session_id: "abcdefghijkl", event_type: "GateDecision", tool_name: "Bash", payload: "enc:xyz" });
  assert.equal(it.summary, "(sealed)");
  const long = liveItem({ id: 2, ts: "t", agent: "a", session_id: "s", event_type: "GateDecision", tool_name: "Bash", payload: JSON.stringify({ decision: "allow", summary: "x".repeat(5000) }) });
  assert.ok(String(long.summary).length <= 241);
});

/** Read an SSE body until a pattern shows up. */
function sseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  return async (re: RegExp, ms = 3000): Promise<RegExpExecArray> => {
    const end = Date.now() + ms;
    for (;;) {
      const m = re.exec(buf);
      if (m) return m;
      const left = end - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${re}; got ${JSON.stringify(buf)}`);
      const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), left))]);
      if (chunk && !chunk.done) buf += dec.decode(chunk.value);
    }
  };
}

// ── integration: a real server on a random port with a temp ledger ─────────────────────────────────────────
test("integration: token, host and origin checks; snapshot; signed decide over HTTP; SSE delivers a new gate decision", async () => {
  const { home, dbPath, ledger } = fresh();
  const h = await serveLive({ port: 0, dbPath, home, pollMs: 40, pairCode: PAIR });
  try {
    const base = `http://127.0.0.1:${h.port}`;
    assert.match(h.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{48}$/);
    assert.equal((await fetch(`${base}/`)).status, 403, "no token, no page");
    assert.equal((await fetch(`${base}/api/snapshot?t=nope`)).status, 403);
    const page = await fetch(h.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
    const html = await page.text();
    assert.doesNotMatch(html, /https?:\/\/(?!127)/, "no external asset");
    assert.doesNotMatch(html, /innerHTML/, "values are never put in as markup");
    const rebind = await new Promise<number>((res) => {
      const r = request({ host: "127.0.0.1", port: h.port, path: `/api/snapshot?t=${h.token}`, headers: { host: "evil.example" } }, (m) => { m.resume(); res(m.statusCode ?? 0); });
      r.end();
    });
    assert.equal(rebind, 421, "DNS rebinding: a non-loopback Host is refused even with the token");

    ask(ledger);
    const snap = await (await fetch(`${base}/api/snapshot?t=${h.token}`)).json() as { pending: Array<{ nonce: string; approve: string }>; checkpoints: unknown[] };
    assert.ok(Array.isArray(((await (await fetch(`${base}/api/coverage?t=${h.token}`)).json()) as { coverage: unknown[] }).coverage));
    assert.equal(snap.pending.length, 1);
    assert.ok(Array.isArray(snap.checkpoints));

    const body = JSON.stringify({ data: snap.pending[0]!.approve, code: PAIR });
    const post = (headers: Record<string, string>) => fetch(`${base}/api/decide`, { method: "POST", headers, body });
    assert.equal((await post({ "content-type": "application/json" })).status, 403, "token header required");
    assert.equal((await post({ "content-type": "application/json", "x-opengate-token": h.token, origin: "http://evil.example" })).status, 403, "cross-origin");
    assert.equal((await post({ "content-type": "text/plain", "x-opengate-token": h.token })).status, 415);

    const ac = new AbortController();
    const sse = await fetch(`${base}/api/stream?t=${h.token}`, { signal: ac.signal });
    assert.equal(sse.headers.get("content-type"), "text/event-stream");
    const until = sseReader(sse.body!);
    await until(/: live after #/);
    const id = gate(ledger, "deny", "Bash: cat ~/.ssh/id_rsa");
    const m = await until(/data: (\{[^\n]*"type":"GateDecision"[^\n]*\})/);
    const item = JSON.parse(m[1]!) as { id: number; decision: string; reason: string };
    assert.deepEqual([item.id, item.decision, item.reason], [id, "deny", "because deny"]);

    const ok = await post({ "content-type": "application/json", "x-opengate-token": h.token, origin: base });
    assert.equal(ok.status, 200);
    await until(/"type":"ApprovalDecision"[^\n]*"via":"live"/);
    assert.equal(count(ledger, "ApprovalDecision"), 1);
    assert.equal((await post({ "content-type": "application/json", "x-opengate-token": h.token })).status, 409, "replay refused");
    ac.abort();
  } finally {
    await h.close();
    ledger.close();
  }
});

test("integration: a reconnect with Last-Event-ID replays what it missed", async () => {
  const { home, dbPath, ledger } = fresh();
  const h = await serveLive({ port: 0, dbPath, home, pollMs: 40, pairCode: PAIR });
  try {
    const first = gate(ledger, "allow", "Bash: one");
    const ac = new AbortController();
    const sse = await fetch(`http://127.0.0.1:${h.port}/api/stream?t=${h.token}`, { headers: { "last-event-id": String(first - 1) }, signal: ac.signal });
    const m = await sseReader(sse.body!)(/Bash: one/);
    ac.abort();
    assert.ok(m);
  } finally {
    await h.close();
    ledger.close();
  }
});

test("integration: a fresh connection (no Last-Event-ID) starts live and does not replay history", async () => {
  const { home, dbPath, ledger } = fresh();
  const h = await serveLive({ port: 0, dbPath, home, pollMs: 40, pairCode: PAIR });
  try {
    gate(ledger, "allow", "Bash: old one");
    const ac = new AbortController();
    const sse = await fetch(`http://127.0.0.1:${h.port}/api/stream?t=${h.token}`, { signal: ac.signal });
    const until = sseReader(sse.body!);
    await until(/: live after #/);
    gate(ledger, "allow", "Bash: new one");
    const m = await until(/(Bash: (?:old|new) one)/);
    ac.abort();
    assert.equal(m[1], "Bash: new one");
  } finally {
    await h.close();
    ledger.close();
  }
});

// ── the token alone must not approve (an agent runs as the same Unix user and can find a token) ──────────────
test("decide: with no TOTP and no pairing code, Approve is refused (403) and Deny still works", () => {
  const { home, ledger } = fresh();
  const n = ask(ledger);
  const p = pend(ledger, home).find((x) => x.nonce === n)!;
  assert.equal(decide(ledger, home, { data: p.approve, code: PAIR }).status, 403, "default: no second factor, no approve");
  assert.equal(decide(ledger, home, { data: p.approve, code: PAIR }, Date.now(), { pairCode: null }).status, 403);
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  assert.equal(decide(ledger, home, { data: p.deny }).status, 200, "deny weakens nothing");
});

test("decide: pairing code — wrong or missing is 401, five wrong lock Approve even for the right code", () => {
  const { home, ledger } = fresh();
  const n = ask(ledger);
  const p = pend(ledger, home).find((x) => x.nonce === n)!;
  const f = fac();
  assert.equal(decide(ledger, home, { data: p.approve }, Date.now(), f).status, 401, "missing code");
  assert.equal(decide(ledger, home, { data: p.approve, code: "000000" }, Date.now(), f).status, 401);
  for (let i = f.pairFails.n; i < PAIR_MAX_FAILS; i++) decide(ledger, home, { data: p.approve, code: "111111" }, Date.now(), f);
  assert.equal(decide(ledger, home, { data: p.approve, code: PAIR }, Date.now(), f).status, 429, "locked");
  assert.equal(count(ledger, "ApprovalDecision"), 0);
});

test("integration: a token holder without the pairing code cannot approve over HTTP; the snapshot says which factor applies", async () => {
  const { home, dbPath, ledger } = fresh();
  const h = await serveLive({ port: 0, dbPath, home, pollMs: 40 });
  const h2 = await serveLive({ port: 0, dbPath, home, pollMs: 40, pairCode: PAIR });
  try {
    ask(ledger);
    for (const [srv, factor] of [[h, "none"], [h2, "pair"]] as const) {
      const base = `http://127.0.0.1:${srv.port}`;
      const snap = await (await fetch(`${base}/api/snapshot?t=${srv.token}`)).json() as { factor: string; pending: Array<{ approve: string }> };
      assert.equal(snap.factor, factor);
      const post = (code?: string) => fetch(`${base}/api/decide`, { method: "POST", headers: { "content-type": "application/json", "x-opengate-token": srv.token }, body: JSON.stringify({ data: snap.pending[0]!.approve, code }) });
      assert.equal((await post()).status, factor === "none" ? 403 : 401, "the token alone approves nothing");
      assert.equal((await post("999999")).status, factor === "none" ? 403 : 401);
    }
    assert.equal(count(ledger, "ApprovalDecision"), 0);
  } finally {
    await h.close(); await h2.close(); ledger.close();
  }
});

test("sendPairCode: goes to every configured chat, nowhere without a token; the code is 6 digits and not in the URL", async () => {
  const sent: Array<{ chat_id: unknown; text: unknown }> = [];
  const api = (async (_m: string, b: Record<string, unknown>) => { sent.push({ chat_id: b.chat_id, text: b.text }); return {}; }) as never;
  assert.equal(await sendPairCode({ token: "t", chat: "1", chat2: "2" }, "123456", api), 2);
  assert.match(String(sent[0]!.text), /123456/);
  assert.equal(await sendPairCode({ chat: "1" }, "123456", api), 0, "no bot token, no code sent");
  assert.equal(await sendPairCode({ token: "t" }, "123456", api), 0, "no chat");
  assert.match(newPairCode(), /^\d{6}$/);
  const { home, dbPath, ledger } = fresh();
  const h = await serveLive({ port: 0, dbPath, home, pairCode: "424242" });
  try { assert.doesNotMatch(h.url, /424242/); } finally { await h.close(); ledger.close(); }
});
