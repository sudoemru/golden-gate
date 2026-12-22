import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { commandHash } from "./approval-sign.ts";
import { PanelBindError, checkApprove, serveWebPanel, type WebPanelHandle } from "./panel-web.ts";
import { makeApproveGate, newApproveToken, type PeerCheck } from "./panel-approve.ts";
import { panelApprover } from "./approver-panel.ts";
import { sanitizeApprovals, approvalsProblem, approvalPanel } from "./approval-ttl.ts";
import { totpSetup } from "./totp.ts";

const TOKEN = "panel-test-token";
const APPROVE = "ABCDE-FGHJK";

const fresh = (policy: unknown = { version: 1, default: "allow", rules: [], approvals: { panel: true } }) => {
  const home = mkdtempSync(join(tmpdir(), "og-w32-"));
  const dbPath = join(home, "ledger.db");
  if (policy) writeFileSync(join(home, "policy.json"), JSON.stringify(policy));
  return { home, dbPath, ledger: new Ledger(dbPath) };
};
const ask = (ledger: Ledger, summary = "Bash: rm -rf build/", ttl = 60_000) => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: "telegram", nonce, expiresAt: Date.now() + ttl, toolName: "Bash", summary, reason: "Recursive force delete", cmdHash: commandHash("Bash", summary) } });
  return nonce;
};
const count = (ledger: Ledger, type: string): number => (ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type = ?").get(type) as { c: number }).c;
const clean: PeerCheck = () => "clean";

type Res = { status: number; body: any; headers: Record<string, string | string[] | undefined> };
function http(h: WebPanelHandle, method: string, path: string, o: { headers?: Record<string, string>; body?: unknown; auth?: boolean } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const headers: Record<string, string> = { host: `127.0.0.1:${h.port}`, ...(o.auth === false ? {} : { "x-opengate-token": h.token }), ...(data !== undefined ? { "content-length": String(Buffer.byteLength(data)) } : {}), ...o.headers };
    const req = request({ host: "127.0.0.1", port: h.port, path, method, headers }, (res) => {
      let raw = ""; res.on("data", (c) => (raw += c)); res.on("end", () => {
        let body: any = raw; try { body = JSON.parse(raw); } catch { /* text */ }
        resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
      });
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}
const goodHeaders = (h: WebPanelHandle, csrf: string, cookie = ""): Record<string, string> => ({ origin: `http://127.0.0.1:${h.port}`, "content-type": "application/json", "x-opengate-csrf": csrf, ...(cookie ? { cookie } : {}) });
async function open(over: Partial<Parameters<typeof serveWebPanel>[0]> = {}, policy?: unknown) {
  const f = fresh(policy);
  const h = await serveWebPanel({ port: 0, home: f.home, dbPath: f.dbPath, token: TOKEN, approve: true, approveToken: APPROVE, peerCheck: clean, pollMs: 50, ...over });
  const meta = (await http(h, "GET", "/api/meta")).body;
  const unlock = async (token = APPROVE) => http(h, "POST", "/api/approve/unlock", { headers: goodHeaders(h, meta.csrf), body: { token } });
  const cookieOf = (r: Res): string => String((r.headers["set-cookie"] as string[] | string | undefined) ?? "").split(";")[0]!;
  return { ...f, h, meta, unlock, cookieOf };
}

test("policy flag: only the literal true turns it on; typos and truthy strings stay off", () => {
  assert.equal(approvalPanel({ approvals: sanitizeApprovals({ panel: true }) }), true);
  for (const bad of ["true", 1, "yes", null, {}]) assert.equal(approvalPanel({ approvals: sanitizeApprovals({ panel: bad }) }), false);
  assert.match(approvalsProblem({ panel: "yes" }) ?? "", /approvals\.panel/);
  assert.equal(approvalsProblem({ panel: true }), null);
});

test("OFF by default: no flag in the policy refuses --approve; without --approve the endpoints are 404 and meta says read-only", async () => {
  const f = fresh(null);
  await assert.rejects(serveWebPanel({ port: 0, home: f.home, dbPath: f.dbPath, approve: true }), PanelBindError);
  assert.throws(() => checkApprove("127.0.0.1", false, f.home), /panel approvals are off/);
  const f2 = fresh();
  assert.throws(() => checkApprove("127.0.0.1", true, f2.home), /--share/);
  assert.throws(() => checkApprove("0.0.0.0", false, f2.home), /loopback/);
  const h = await serveWebPanel({ port: 0, home: f2.home, dbPath: f2.dbPath, token: TOKEN, pollMs: 50 });
  try {
    const m = await http(h, "GET", "/api/meta");
    assert.deepEqual(m.body, { mode: "local", readOnly: true, approve: false });
    assert.equal(h.approveToken, undefined);
    for (const p of ["/api/approve/unlock", "/api/approve/decide"]) assert.equal((await http(h, "POST", p, { headers: { origin: `http://127.0.0.1:${h.port}`, "content-type": "application/json" }, body: {} })).status, 404);
  } finally { await h.close(); }
});

test("token: ~50 bits, no look-alikes, one use, five wrong ones lock the path", () => {
  assert.match(newApproveToken(), /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/);
  assert.notEqual(newApproveToken(), newApproveToken());
  const g = makeApproveGate({ token: APPROVE });
  assert.equal(g.unlock("nope", 1).ok, false);
  const ok = g.unlock("abcde fghjk", 1000); // case and separators do not matter
  assert.equal(ok.ok, true);
  assert.equal(g.unlock(APPROVE, 1000).ok, false, "spent");
  const g2 = makeApproveGate({ token: APPROVE });
  for (let i = 0; i < 5; i++) assert.equal(g2.unlock("wrong", 1).ok, false);
  const locked = g2.unlock(APPROVE, 1);
  assert.equal(locked.ok, false);
  if (!locked.ok) assert.equal(locked.status, 429);
  assert.equal(g2.locked, true);
});

test("round trip: unlock with the terminal token, approve by id → one ApprovalDecision {via:panel-web}, same row shape as every channel", async () => {
  const t = await open();
  try {
    const n = ask(t.ledger);
    const u = await t.unlock();
    assert.equal(u.status, 200);
    assert.match(String(u.headers["set-cookie"]), /og_approve=[0-9a-f]{48}; HttpOnly; SameSite=Strict/);
    const cookie = `og_approve=${t.cookieOf(u).split("=")[1]}`;
    const r = await http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: { id: n.slice(0, 8), decision: "approve" } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = t.ledger.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalDecision'").all() as Array<{ payload: string }>;
    assert.equal(rows.length, 1);
    assert.deepEqual(JSON.parse(rows[0]!.payload), { nonce: n, decision: "approve", via: "panel-web" });
    // answered once: the second answer is refused, and the Approvals page no longer lists it as waiting
    const again = await http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: { id: n.slice(0, 8), decision: "deny" } });
    assert.equal(again.status, 409);
    assert.equal(count(t.ledger, "ApprovalDecision"), 1);
    assert.equal(((await http(t.h, "GET", "/api/approvals")).body.pending as unknown[]).length, 0);
    const meta2 = (await http(t.h, "GET", "/api/meta", { headers: { cookie } })).body;
    assert.equal(meta2.unlocked, true);
  } finally { await t.h.close(); }
});

test("end to end with the gate's own panel approver: ask → panel approve → the waiting approver returns approved; deny → denied; silence → deny", async () => {
  const t = await open();
  try {
    writeFileSync(join(t.home, "panel-presence.json"), JSON.stringify({ pid: process.pid, seenAt: Date.now() }));
    const approver = panelApprover({ dbPath: t.dbPath, home: t.home, deadlineMs: 5000, pollMs: 50 });
    const u = await t.unlock();
    const cookie = `og_approve=${t.cookieOf(u).split("=")[1]}`;
    const answerNext = async (decision: string): Promise<void> => {
      for (let i = 0; i < 80; i++) {
        const pend = (await http(t.h, "GET", "/api/approvals")).body.pending as Array<{ id8: string }>;
        if (pend.length) { const r = await http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: { id: pend[0]!.id8, decision } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return; }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("the ask never appeared in the panel");
    };
    const q = { toolName: "Bash", summary: "Bash: terraform destroy", reason: "infra teardown" } as never;
    const [a] = await Promise.all([approver.ask(q), answerNext("approve")]);
    assert.equal(a.approved, true);
    const [b] = await Promise.all([approver.ask(q), answerNext("deny")]);
    assert.equal(b.approved, false);
    assert.equal(count(t.ledger, "ApprovalDecision"), 2);
    // the hash chain is still intact after the panel wrote receipts
    assert.equal(t.ledger.verify().ok, true);
  } finally { await t.h.close(); }
});

test("CSRF, Origin, content type, session: every missing piece is refused and decides nothing", async () => {
  const t = await open();
  try {
    const n = ask(t.ledger);
    const u = await t.unlock();
    const cookie = `og_approve=${t.cookieOf(u).split("=")[1]}`;
    const body = { id: n.slice(0, 8), decision: "approve" };
    const send = (headers: Record<string, string>, auth = true) => http(t.h, "POST", "/api/approve/decide", { headers, body, auth });
    const g = goodHeaders(t.h, t.meta.csrf, cookie);
    assert.equal((await send({ ...g, "x-opengate-csrf": "" })).status, 403, "no csrf");
    assert.equal((await send({ ...g, "x-opengate-csrf": "0".repeat(32) })).status, 403, "wrong csrf");
    const { origin: _o, ...noOrigin } = g;
    assert.equal((await send(noOrigin)).status, 403, "no origin");
    assert.equal((await send({ ...g, origin: "http://evil.example" })).status, 403, "foreign origin");
    assert.equal((await send({ ...g, origin: `http://localhost:${t.h.port}` })).status, 403, "other host name is not same-origin with the Host header");
    assert.equal((await send({ ...g, "content-type": "text/plain" })).status, 415);
    assert.equal((await send(g, false)).status, 401, "not signed in to the panel at all");
    const { cookie: _c, ...noSession } = g;
    assert.equal((await send(noSession)).status, 401, "panel signed in but approve not unlocked");
    assert.equal((await send({ ...g, cookie: "og_approve=" + "0".repeat(48) })).status, 401, "unknown session");
    assert.equal(count(t.ledger, "ApprovalDecision"), 0);
    assert.ok(count(t.ledger, "ApprovalCallbackRefused") >= 5, "the refusals are receipted");
    // and with everything right it works
    assert.equal((await send(g)).status, 200);
  } finally { await t.h.close(); }
});

test("unlock: wrong token, second use of the right token, and the lockout", async () => {
  const t = await open();
  try {
    assert.equal((await t.unlock("WRONG-WRONG")).status, 401);
    assert.equal((await t.unlock()).status, 200);
    assert.equal((await t.unlock()).status, 409, "the token is spent");
    const t2 = await open();
    try {
      for (let i = 0; i < 5; i++) await t2.unlock("WRONG-WRONG");
      assert.equal((await t2.unlock()).status, 429, "locked even for the right token");
    } finally { await t2.h.close(); }
  } finally { await t.h.close(); }
});

test("an agent can neither approve nor learn the token: the token is in no API reply; agent-carrying peers are refused and receipted", async () => {
  let verdict: "agent" | "clean" | "unknown" = "agent";
  const t = await open({ peerCheck: () => verdict });
  try {
    const n = ask(t.ledger);
    const blob = JSON.stringify([(await http(t.h, "GET", "/api/meta")).body, (await http(t.h, "GET", "/api/approvals")).body, (await http(t.h, "GET", "/api/overview")).body]);
    assert.ok(!blob.includes(APPROVE) && !blob.includes(APPROVE.replace("-", "")));
    const u = await t.unlock();
    assert.equal(u.status, 403, "agent peer cannot even unlock");
    assert.equal(count(t.ledger, "PanelApproveUnlocked"), 0);
    verdict = "unknown";
    assert.equal((await t.unlock()).status, 403, "unresolvable peer: fail closed");
    verdict = "clean";
    const ok = await t.unlock();
    assert.equal(ok.status, 200);
    const cookie = `og_approve=${t.cookieOf(ok).split("=")[1]}`;
    verdict = "agent";
    const r = await http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: { id: n.slice(0, 8), decision: "approve" } });
    assert.equal(r.status, 403, "a stolen session cookie used from an agent process still fails");
    assert.equal(count(t.ledger, "ApprovalDecision"), 0);
    const reasons = (t.ledger.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalCallbackRefused'").all() as Array<{ payload: string }>).map((x) => JSON.parse(x.payload).reason);
    assert.ok(reasons.includes("agent-peer") && reasons.includes("peer-unknown"), reasons.join(","));
  } finally { await t.h.close(); }
});

test("--allow-unresolved-peer lets an unresolvable peer (an ssh tunnel to a root sshd) through, but never an agent one", async () => {
  let verdict: "agent" | "unknown" = "unknown";
  const t = await open({ peerCheck: () => verdict, allowUnresolvedPeer: true });
  try {
    assert.equal((await t.unlock()).status, 200);
    verdict = "agent";
    assert.equal((await t.unlock()).status, 403);
  } finally { await t.h.close(); }
});

test("a forged, edited or unknown id decides nothing; a team ask cannot be answered here; ambiguous ids are refused", async () => {
  const t = await open();
  try {
    const n = ask(t.ledger);
    const team = [...Array(24)].map(() => "a")[0]!.repeat(24);
    t.ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: "telegram", nonce: team, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: team thing", reason: "r", cmdHash: commandHash("Bash", "Bash: team thing"), team: true } });
    const u = await t.unlock();
    const cookie = `og_approve=${t.cookieOf(u).split("=")[1]}`;
    const post = (b: unknown) => http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: b });
    assert.equal((await post({ id: "deadbeef", decision: "approve" })).status, 409);
    assert.equal((await post({ id: "zz", decision: "approve" })).status, 400);
    assert.equal((await post({ id: n.slice(0, 8), decision: "maybe" })).status, 400);
    assert.equal((await post({ id: team.slice(0, 8), decision: "approve" })).status, 403);
    assert.equal((await post("not json")).status, 400);
    assert.equal(count(t.ledger, "ApprovalDecision"), 0);
    // a request whose stored hash no longer matches its text (edited ledger row) is refused as tampered
    const bad = [...Array(24)].map(() => "b").join("");
    t.ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: "telegram", nonce: bad, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: ls", reason: "r", cmdHash: commandHash("Bash", "Bash: something else entirely") } });
    const r = await post({ id: bad.slice(0, 8), decision: "approve" });
    assert.ok(r.status === 403 || r.status === 409, String(r.status));
    assert.equal(count(t.ledger, "ApprovalDecision"), 0);
  } finally { await t.h.close(); }
});

test("with a TOTP configured, APPROVE needs a fresh code on top of the session; DENY does not", async () => {
  const f = fresh();
  totpSetup(f.home);
  const h = await serveWebPanel({ port: 0, home: f.home, dbPath: f.dbPath, token: TOKEN, approve: true, approveToken: APPROVE, peerCheck: clean, pollMs: 50 });
  try {
    const meta = (await http(h, "GET", "/api/meta")).body;
    assert.equal(meta.totp, true);
    const u = await http(h, "POST", "/api/approve/unlock", { headers: goodHeaders(h, meta.csrf), body: { token: APPROVE } });
    const cookie = `og_approve=${String(u.headers["set-cookie"]).split(";")[0]!.split("=")[1]}`;
    const n1 = ask(f.ledger), n2 = ask(f.ledger);
    const post = (id: string, decision: string, code?: string) => http(h, "POST", "/api/approve/decide", { headers: goodHeaders(h, meta.csrf, cookie), body: { id: id.slice(0, 8), decision, ...(code ? { code } : {}) } });
    assert.equal((await post(n1, "approve")).status, 401, "no code");
    assert.equal((await post(n1, "approve", "000000")).status, 401, "wrong code");
    assert.equal(count(f.ledger, "ApprovalDecision"), 0);
    assert.equal((await post(n2, "deny")).status, 200, "deny never needs a code");
  } finally { await h.close(); }
});

test("the Linux peer check sees the agent variable of the connecting process and its ancestors (real sockets, real /proc)", { skip: process.platform !== "linux" }, async () => {
  const f = fresh();
  const h = await serveWebPanel({ port: 0, home: f.home, dbPath: f.dbPath, token: TOKEN, approve: true, approveToken: APPROVE, pollMs: 50 }); // the real peerCheck
  try {
    const meta = (await http(h, "GET", "/api/meta")).body;
    const script = join(f.home, "client.mjs");
    writeFileSync(script, `import {request} from "node:http"; import {writeFileSync} from "node:fs";
const [port, csrf, out, wait] = process.argv.slice(2);
setTimeout(() => { const d = JSON.stringify({token: "WRONG-WRONG"});
const r = request({host:"127.0.0.1", port:+port, path:"/api/approve/unlock", method:"POST", headers:{host:"127.0.0.1:"+port, origin:"http://127.0.0.1:"+port, "content-type":"application/json", "x-opengate-csrf":csrf, "x-opengate-token":"${TOKEN}", "content-length":Buffer.byteLength(d)}}, (res)=>{let b="";res.on("data",c=>b+=c);res.on("end",()=>writeFileSync(out, res.statusCode+" "+b));});
r.end(d);}, +wait);`);
    const run = (env: Record<string, string>, orphan: boolean, name: string): Promise<string> => new Promise((resolve) => {
      const out = join(f.home, name);
      const args = [script, String(h.port), meta.csrf, out, orphan ? "700" : "0"];
      // orphan: the shell exits at once so the client is re-parented away from this (agent-carrying) test process before it connects
      const child = orphan
        ? spawn("sh", ["-c", `(${process.execPath} ${args.map((a) => `'${a}'`).join(" ")} &)`], { env, stdio: "ignore" })
        : spawn(process.execPath, args, { env, stdio: "ignore" });
      child.on("exit", () => { const t0 = Date.now(); const poll = (): void => { try { resolve(readFileSync(out, "utf8")); } catch { Date.now() - t0 > 6000 ? resolve("timeout") : setTimeout(poll, 50); } }; poll(); });
    });
    const base = { PATH: process.env.PATH ?? "" };
    const asAgent = await run({ ...base, CLAUDECODE: "1" }, false, "agent.out");
    assert.match(asAgent, /^403 /, "own env carries an agent variable: " + asAgent);
    assert.match(asAgent, /agent identity/);
    const viaAncestor = await run({ ...base }, false, "anc.out"); // clean env, but its parent (this test) is an agent session when the suite runs under one
    if (process.env.CLAUDECODE || process.env.OPENGATE_AGENT) assert.match(viaAncestor, /^403 .*agent identity/, "ancestor with an agent variable: " + viaAncestor);
    const detached = await run({ ...base }, true, "orphan.out");
    console.log("# orphan peer verdict:", detached.replace(/\n/g, " ").slice(0, 120));
    assert.ok(/^(401|403) /.test(detached), detached);
    if (/^401 /.test(detached)) assert.match(detached, /Wrong approve token/, "a clean peer reaches the token check: " + detached);
  } finally { await h.close(); }
});

test("REAL gate process (codex wire; Claude Code's own auto-mode asks use the in-session `onay` flow first): an auto-mode ask is routed to the unlocked panel; approve lets exactly that call through (exit 0), a second, different call asks again and a deny is exit 2", async () => {
  const t = await open();
  try {
    const u = await t.unlock();
    const cookie = `og_approve=${t.cookieOf(u).split("=")[1]}`;
    const watch = () => http(t.h, "GET", "/api/approvals?watch=1", { headers: { cookie } });
    await watch(); // the page's poll while approving is unlocked = "someone is watching"
    const env = { PATH: process.env.PATH ?? "", HOME: t.home, OPENGATE_HOME: t.home, OPENGATE_NO_UPDATE_CHECK: "1" };
    const cli = new URL("./cli.ts", import.meta.url).pathname;
    const gate = (command: string): Promise<{ code: number | null; out: string }> => new Promise((resolve) => {
      const c = spawn(process.execPath, [cli, "gate", "--harness", "codex"], { env, stdio: ["pipe", "pipe", "ignore"] });
      let out = ""; c.stdout.on("data", (d) => (out += d));
      c.on("close", (code) => resolve({ code, out }));
      c.stdin.end(JSON.stringify({ session_id: "w32-e2e", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command }, permission_mode: "auto" }));
    });
    const answer = async (decision: string): Promise<string> => {
      // Poll against a generous wall-clock deadline, not a fixed count of short sleeps: under a loaded machine the spawned gate
      // (a whole node + TypeScript start-up) can take far longer than 16 s to reach the point where it files its ask.
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await watch();
        const pend = (await http(t.h, "GET", "/api/approvals")).body.pending as Array<{ id8: string; summary: string }>;
        if (pend.length) {
          const r = await http(t.h, "POST", "/api/approve/decide", { headers: goodHeaders(t.h, t.meta.csrf, cookie), body: { id: pend[0]!.id8, decision } });
          assert.equal(r.status, 200, JSON.stringify(r.body));
          return pend[0]!.summary;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("the gate's ask never reached the panel");
    };
    const [g1, s1] = await Promise.all([gate("terraform destroy -auto-approve"), answer("approve")]);
    assert.equal(g1.code, 0, g1.out);
    assert.match(s1, /terraform destroy/);
    const [g2, s2] = await Promise.all([gate("kubectl delete ns staging"), answer("deny")]);
    assert.equal(g2.code, 2, g2.out);
    assert.match(s2, /kubectl delete/);
    const decs = (t.ledger.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalDecision' ORDER BY id").all() as Array<{ payload: string }>).map((x) => JSON.parse(x.payload));
    assert.deepEqual(decs.map((d) => [d.decision, d.via]), [["approve", "panel-web"], ["deny", "panel-web"]]);
    assert.equal(t.ledger.verify().ok, true);
  } finally { await t.h.close(); }
});
