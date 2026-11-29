import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { handleApprovalRequest } from "./approval-web.ts";
import { csrfFor } from "./secret-request-web.ts";
import { Ledger } from "./ledger.ts";
import { decide, DEFAULT_POLICY } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { totp, totpSetup } from "./totp.ts";
import type { VaultDeps } from "./vault.ts";
import { vaultGet, vaultList } from "./vault.ts";
import {
  MAX_FAILURES, MAX_REQUESTS_PER_HOUR, RequestError, claim, createRequest, findByLink, readMeta, statusFor, waitFor, cancelRequest,
} from "./secret-request.ts";
import { START_HINT, closeMessages, requestSecret, telegramSender, type RequestCtx } from "./secret-request-send.ts";
import { Redactor, fillToStdin, loginInfo, secretExec, variantsOf } from "./secret-exec.ts";
import { EXTRA_TOOLS, callExtra, secretRequestText } from "./mcp-tools.ts";
import { handleAsync } from "./mcp.ts";
import { MemoryStore } from "./memory.ts";

// A value no redactor pattern knows: if it shows up anywhere, only this feature put it there.
const VALUE = ["Zq7", "hunter2!Wm4#plain"].join("-");
const LABEL = "Instagram example-account";
const BOT = ["123", "FAKE"].join(":");
const WORDS = ["correct", "horse", "battery", "staple"].join(" ");

/** An in-memory keychain behind vault.ts's real linux/secret-tool code path. Nothing touches a real keychain. */
function fakeVault(home: string): VaultDeps & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const exec = (cmd: string, args: string[], input?: string): string => {
    const name = args[args.length - 1]!;
    if (args[0] === "store") { store.set(name, (input ?? "").replace(/\n$/, "")); return ""; }
    if (args[0] === "lookup") { if (!store.has(name)) throw new Error("not found"); return `${store.get(name)}\n`; }
    if (args[0] === "clear") { if (!store.delete(name)) throw new Error("not found"); return ""; }
    throw new Error(`unexpected ${cmd} ${args[0]}`);
  };
  return { platform: "linux", hasBinary: (b) => b === "secret-tool", exec, indexPath: join(home, "vault-index.json"), vaultDir: join(home, "vault"), env: {}, store };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-secret-vault-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const vault = fakeVault(home);
  let t = 1_800_000_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const deps = { home, now: clock.now };
  const web = (method: string, link: string, body?: string, headers: Record<string, string> = { host: "gate.example.net", origin: "https://gate.example.net" }) =>
    handleApprovalRequest({ method, path: `/s/${link}`, ...(body !== undefined ? { body } : {}), headers }, { ...deps, vault });
  const post = (link: string, fields: Record<string, string>, headers?: Record<string, string>) =>
    web("POST", link, new URLSearchParams({ c: csrfFor(link, home), ...fields }).toString(), headers);
  const everything = (): string => {
    // Every byte this feature leaves on disk under home, plus the whole ledger: the sentinel must be nowhere.
    const out: string[] = [];
    const walk = (d: string): void => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else out.push(readFileSync(p).toString("latin1")); } };
    walk(home);
    return out.join("\n");
  };
  return { dir, home, vault, clock, deps, web, post, everything, cleanup: () => rmTree(dir) };
}
type F = ReturnType<typeof fixture>;

const ctxFor = (f: F, sent: Array<{ text: string; url: string }>, over: Partial<RequestCtx> = {}): RequestCtx => ({
  ...f.deps, baseUrl: "https://gate.example.net", webLive: true,
  send: async (text, url) => { sent.push({ text, url }); return [{ chat: "1", id: 77 }]; }, ...over,
});

const encodings = (v: string): string[] => [v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("base64url"), Buffer.from(v).toString("hex"), encodeURIComponent(v)];
const assertNoValue = (text: string, where: string): void => { for (const e of encodings(VALUE)) assert.ok(!text.includes(e), `${where} contains the value (${e.slice(0, 6)}…)`); };

// ── request creation ─────────────────────────────────────────────────────────

test("createRequest: validates name, ttl, label, origin and rate-limits per hour", () => {
  const f = fixture();
  try {
    assert.throws(() => createRequest({ name: "bad name" }, f.deps), RequestError);
    assert.throws(() => createRequest({ name: "OPENGATE_TG_TOKEN" }, f.deps), /gate's own credentials/);
    assert.throws(() => createRequest({ name: "a", ttlMs: 1000 }, f.deps), /ttl/);
    assert.throws(() => createRequest({ name: "a", label: "see https://evil.example" }, f.deps), /link/);
    assert.throws(() => createRequest({ name: "a", origin: "https://u:p@example.com" }, f.deps), /credentials/);
    assert.throws(() => createRequest({ name: "a", username: "u" }, f.deps), /--kind login/);
    for (let i = 0; i < MAX_REQUESTS_PER_HOUR; i++) createRequest({ name: `n${i}` }, f.deps);
    assert.throws(() => createRequest({ name: "extra" }, f.deps), /too many secret requests/);
    f.clock.advance(3600_001);
    createRequest({ name: "extra" }, f.deps);
  } finally { f.cleanup(); }
});

test("a newer request for the same name replaces the older link", async () => {
  const f = fixture();
  try {
    const a = createRequest({ name: "tok" }, f.deps);
    const b = createRequest({ name: "tok" }, f.deps);
    assert.equal((await f.web("GET", a.link)).status, 410);
    assert.equal((await f.web("GET", b.link)).status, 200);
  } finally { f.cleanup(); }
});

// ── the page ─────────────────────────────────────────────────────────────────

test("page: GET is a masked form that changes nothing; POST stores in the keychain; the link is single-use (410)", async () => {
  const f = fixture();
  try {
    const { link, req } = createRequest({ name: "ig.example", label: LABEL, kind: "login", username: "example-account", origin: "https://www.example.com/login" }, f.deps);
    const get = await f.web("GET", link);
    assert.equal(get.status, 200);
    assert.match(get.body, /type="password" name="v"/);
    assert.match(get.body, /name="username"[^>]*value="example-account"/);
    assert.match(get.headers["cache-control"]!, /no-store/);
    assert.equal(statusFor("ig.example", f.deps).state, "pending");
    assert.equal(f.vault.store.size, 0);

    const ok = await f.post(link, { v: VALUE, v2: VALUE, username: "example-account" });
    assert.equal(ok.status, 200);
    assert.match(ok.body, /Stored/);
    assertNoValue(ok.body, "success page");
    assert.equal(vaultGet("ig.example", f.vault), VALUE);
    assert.deepEqual(vaultList(f.vault), ["ig.example"]);
    assert.equal(statusFor("ig.example", f.deps).state, "stored");
    const meta = readMeta(f.deps)["ig.example"]!;
    assert.equal(meta.username, "example-account");
    assert.equal(meta.origin, "https://www.example.com");
    assert.deepEqual(Object.keys(meta).sort(), ["kind", "label", "origin", "storedAt", "username"]);

    // reuse: same link again, with a correct csrf and a different value
    const again = await f.post(link, { v: "other-value-1", v2: "other-value-1", username: "x" });
    assert.equal(again.status, 410);
    assert.equal((await f.web("GET", link)).status, 410);
    assert.equal(vaultGet("ig.example", f.vault), VALUE, "the second submit must not overwrite");
    assert.equal(req.name, "ig.example");
    assertNoValue(f.everything(), "files + ledger");
  } finally { f.cleanup(); }
});

test("page: a login needs a username; a token form has no username field; unknown and malformed links are the same 410", async () => {
  const f = fixture();
  try {
    const l = createRequest({ name: "lg", kind: "login" }, f.deps);
    const miss = await f.post(l.link, { v: VALUE, v2: VALUE, username: " " });
    assert.equal(miss.status, 200);
    assert.match(miss.body, /Username is required/);
    assert.equal(f.vault.store.size, 0);
    const t = createRequest({ name: "tk", kind: "token" }, f.deps);
    assert.ok(!(await f.web("GET", t.link)).body.includes('name="username"'));
    assert.equal((await f.web("GET", "0".repeat(32))).status, 410);
    assert.equal((await f.web("GET", "nothex")).status, 410);
  } finally { f.cleanup(); }
});

test("page: expired link → 410, status expired, one SecretRequestExpired receipt", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "exp", ttlMs: 60_000 }, f.deps);
    f.clock.advance(60_001);
    assert.equal((await f.web("GET", link)).status, 410);
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE })).status, 410);
    assert.equal(statusFor("exp", f.deps).state, "expired");
    assert.equal(f.vault.store.size, 0);
    const l = new Ledger(join(f.home, "ledger.db"));
    try {
      const rows = l.database.prepare("SELECT event_type FROM events WHERE event_type LIKE 'SecretRequest%'").all() as Array<{ event_type: string }>;
      assert.equal(rows.filter((r) => r.event_type === "SecretRequestExpired").length, 1);
    } finally { l.close(); }
  } finally { f.cleanup(); }
});

test("page: CSRF — a wrong or missing field is refused, counted, and locks the link after MAX_FAILURES", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "csrf" }, f.deps);
    const bad = await f.web("POST", link, new URLSearchParams({ c: "0".repeat(32), v: VALUE, v2: VALUE }).toString());
    assert.match(bad.body, /stale/);
    const other = createRequest({ name: "csrf2" }, f.deps);
    const swapped = await f.web("POST", link, new URLSearchParams({ c: csrfFor(other.link, f.home), v: VALUE, v2: VALUE }).toString());
    assert.match(swapped.body, /stale/, "a csrf minted for another link must not work");
    assert.equal(f.vault.store.size, 0);
    for (let i = 0; i < MAX_FAILURES - 2; i++) await f.web("POST", link, new URLSearchParams({ v: VALUE, v2: VALUE }).toString());
    const locked = await f.post(link, { v: VALUE, v2: VALUE });
    assert.equal(locked.status, 429);
    assert.equal(statusFor("csrf", f.deps).state, "cancelled");
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE })).status, 410);
    assert.equal(f.vault.store.size, 0);
  } finally { f.cleanup(); }
});

test("page: a foreign Origin or a cross-site fetch is a 410 and stores nothing", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "org" }, f.deps);
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE }, { host: "gate.example.net", origin: "https://evil.example" })).status, 410);
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE }, { host: "gate.example.net", "sec-fetch-site": "cross-site" })).status, 410);
    assert.equal(f.vault.store.size, 0);
    assert.equal(statusFor("org", f.deps).state, "pending", "a forged post must not burn the link");
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE }, { host: "gate.example.net", "sec-fetch-site": "same-origin" })).status, 200);
  } finally { f.cleanup(); }
});

test("page: TOTP — when a second factor is configured the code is required, burned on use", async () => {
  const f = fixture();
  try {
    const seed = Buffer.from("12345678901234567890");
    totpSetup(f.home, seed);
    const { link } = createRequest({ name: "otp" }, f.deps);
    assert.match((await f.web("GET", link)).body, /name="code"/);
    const none = await f.post(link, { v: VALUE, v2: VALUE });
    assert.match(none.body, /Wrong or already-used code/);
    const wrong = await f.post(link, { v: VALUE, v2: VALUE, code: "000000" });
    assert.match(wrong.body, /Wrong or already-used code/);
    assert.equal(f.vault.store.size, 0);
    const code = totp(seed, f.clock.now());
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE, code })).status, 200);
    assert.equal(vaultGet("otp", f.vault), VALUE);
    // the burned code does not open a second request
    const second = createRequest({ name: "otp2" }, f.deps);
    assert.match((await f.post(second.link, { v: VALUE, v2: VALUE, code })).body, /Wrong or already-used code/);
  } finally { f.cleanup(); }
});

test("page: mismatched confirm, newline, NUL and over-long values are refused without echoing them and without burning the link", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "val" }, f.deps);
    for (const [v, v2, why] of [[VALUE, VALUE + "x", /differ/], ["a\nb", "a\nb", /line break/], ["a\u0000b", "a\u0000b", /line break/], ["x".repeat(1025), "x".repeat(1025), /Too long/], ["", "", /Nothing typed/]] as const) {
      const r = await f.post(link, { v, v2 });
      assert.match(r.body, why);
      assertNoValue(r.body, "refusal page");
      assert.ok(!r.body.includes("xxxxxxxxxxxx"), "the value is never echoed back into the form");
    }
    assert.equal(f.vault.store.size, 0);
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE })).status, 200);
  } finally { f.cleanup(); }
});

test("page: two racing submits store exactly one; claim() is exclusive", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "race" }, f.deps);
    const [a, b] = await Promise.all([f.post(link, { v: "first-value-AAA", v2: "first-value-AAA" }), f.post(link, { v: "second-value-BBB", v2: "second-value-BBB" })]);
    assert.deepEqual([a.status, b.status].sort(), [200, 410]);
    assert.ok(["first-value-AAA", "second-value-BBB"].includes(vaultGet("race", f.vault)!));
    const hash = findByLink(link, f.deps)!.hash;
    assert.equal(claim(hash, f.deps), false);
  } finally { f.cleanup(); }
});

test("page: a keychain failure gives the claim back, says nothing about the value, and the link still works", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "kc" }, f.deps);
    const real = f.vault.exec!;
    f.vault.exec = () => { throw new Error(`exploded near ${VALUE}`); };
    const bad = await f.post(link, { v: VALUE, v2: VALUE });
    assert.match(bad.body, /keychain refused/);
    assertNoValue(bad.body, "failure page");
    f.vault.exec = real;
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE })).status, 200);
    assertNoValue(f.everything(), "files + ledger");
  } finally { f.cleanup(); }
});

// ── delivery ─────────────────────────────────────────────────────────────────

test("requestSecret: the message holds the label and the link only; the link is not returned, logged or stored in the clear", async () => {
  const f = fixture();
  try {
    const sent: Array<{ text: string; url: string }> = [];
    const r = await requestSecret({ name: "ig.example", label: LABEL, kind: "login", username: "u1" }, ctxFor(f, sent));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.url, /^https:\/\/gate\.example\.net\/s\/[0-9a-f]{32}$/);
    assert.equal(sent[0]!.text, `🔐 ${LABEL}\nOne-time page to type it in — expires in 10 min:\n${sent[0]!.url}`);
    const link = sent[0]!.url.split("/s/")[1]!;
    assert.ok(!JSON.stringify(r).includes(link), "the return value must not carry the link");
    assert.ok(!f.everything().includes(link), "the clear link is nowhere on disk or in the ledger (only its hash)");
    // …and the page it points to works
    assert.equal((await f.post(link, { v: VALUE, v2: VALUE, username: "u1" })).status, 200);
    assert.equal(statusFor("ig.example", f.deps).state, "stored");
  } finally { f.cleanup(); }
});

test("requestSecret: page not running / no channel / channel down → refused with how to fix it, and nothing pending", async () => {
  const f = fixture();
  try {
    await assert.rejects(requestSecret({ name: "a" }, ctxFor(f, [], { webLive: false })), (e: Error) => e.message === START_HINT);
    await assert.rejects(requestSecret({ name: "a" }, ctxFor(f, [], { baseUrl: undefined })), /not running/);
    await assert.rejects(requestSecret({ name: "a" }, ctxFor(f, [], { send: null })), /no approval channel/);
    assert.equal(statusFor("a", f.deps).state, "none", "refusals before sending create nothing");
    await assert.rejects(requestSecret({ name: "a" }, ctxFor(f, [], { send: async () => { throw new Error("boom"); } })), /could not reach the approval channel/);
    assert.equal(statusFor("a", f.deps).state, "cancelled");
  } finally { f.cleanup(); }
});

test("telegramSender: the Bot API payload has the label and the link, no value; closeMessages edits to a value-free text", async () => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fake = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }), { headers: { "content-type": "application/json" } });
  };
  const env = { token: BOT, chat: "42", apiBase: "http://127.0.0.1:9" };
  const send = telegramSender(env, fake)!;
  const msgs = await send(`🔐 ${LABEL}\nlink https://gate.example.net/s/${"a".repeat(32)}`, `https://gate.example.net/s/${"a".repeat(32)}`);
  assert.deepEqual(msgs, [{ chat: "42", id: 5 }]);
  assert.match(calls[0]!.url, /sendMessage$/);
  assertNoValue(JSON.stringify(calls[0]!.body), "telegram payload");
  assert.equal(calls[0]!.body["disable_web_page_preview"], true);
  await closeMessages(env, { messages: msgs } as never, `✅ ${LABEL} — stored. This link is spent.`, fake);
  assert.match(calls[1]!.url, /editMessageText$/);
  assertNoValue(JSON.stringify(calls[1]!.body), "telegram edit");
  assert.equal(telegramSender({ token: "", chat: "" }), null);
});

test("wait/status: words only; wait ends on stored/expired/cancelled, and times out as pending", async () => {
  const f = fixture();
  try {
    assert.equal(statusFor("nope", f.deps).state, "none");
    const { link } = createRequest({ name: "w1" }, f.deps);
    let slept = 0;
    const p = await waitFor("w1", 5000, { ...f.deps, pollMs: 1000, sleep: async (ms) => { slept += ms; f.clock.advance(ms); } });
    assert.equal(p.state, "pending");
    assert.ok(slept >= 4000);
    await f.post(link, { v: VALUE, v2: VALUE });
    assert.equal((await waitFor("w1", 5000, f.deps)).state, "stored");
    createRequest({ name: "w2" }, f.deps);
    assert.equal(cancelRequest("w2", f.deps), true);
    assert.equal((await waitFor("w2", 5000, f.deps)).state, "cancelled");
    createRequest({ name: "w3", ttlMs: 30_000 }, f.deps);
    const e = await waitFor("w3", 120_000, { ...f.deps, pollMs: 10_000, sleep: async (ms) => { f.clock.advance(ms); } });
    assert.equal(e.state, "expired");
    for (const s of [p, e]) assertNoValue(JSON.stringify(s), "status");
  } finally { f.cleanup(); }
});

test("ledger: request and outcome carry name/label/kind only — never the value, its length or hash", async () => {
  const f = fixture();
  try {
    const sent: Array<{ text: string; url: string }> = [];
    await requestSecret({ name: "led", label: LABEL, kind: "password" }, ctxFor(f, sent));
    await f.post(sent[0]!.url.split("/s/")[1]!, { v: VALUE, v2: VALUE });
    const l = new Ledger(join(f.home, "ledger.db"));
    try {
      const rows = l.database.prepare("SELECT event_type, payload FROM events WHERE event_type LIKE 'SecretRequest%'").all() as Array<{ event_type: string; payload: string }>;
      assert.deepEqual(rows.map((r) => r.event_type), ["SecretRequested", "SecretRequestStored"]);
      for (const r of rows) {
        const p = JSON.parse(r.payload) as Record<string, unknown>;
        assert.deepEqual(Object.keys(p).filter((k) => !["id", "name", "label", "kind", "requester", "ttlMs"].includes(k)), [], r.event_type);
        assert.equal(p.name, "led");
      }
    } finally { l.close(); }
    assertNoValue(f.everything(), "files + ledger");
  } finally { f.cleanup(); }
});

// ── use without seeing ───────────────────────────────────────────────────────

test("Redactor: masks the value and its encodings, also embedded and split across chunks", () => {
  const entries = [{ name: "k", value: VALUE }];
  for (const form of [VALUE, ...encodings(VALUE), JSON.stringify(`"${VALUE}"`).slice(1, -1)]) {
    assert.ok(!Redactor.once(entries, `pre ${form} post`).includes(form), form);
    assert.match(Redactor.once(entries, `pre ${form} post`), /\[vault:k\]/);
  }
  // base64 at the other two alignments: the value is not at a 3-byte boundary inside a longer string
  for (const pad of ["a", "ab", "abc"]) {
    const b64 = Buffer.from(`${pad}${VALUE}:end`).toString("base64");
    const masked = Redactor.once(entries, b64);
    assert.match(masked, /\[vault:k\]/, `alignment ${pad.length}`);
    assert.ok(!masked.includes(Buffer.from(VALUE).toString("base64").slice(4, 20)), `alignment ${pad.length}`);
  }
  const r = new Redactor(entries);
  const text = `x${VALUE}y`;
  let out = "";
  for (let i = 0; i < text.length; i += 3) out += r.push(text.slice(i, i + 3));
  out += r.flush();
  assert.equal(out, "x[vault:k]y");
  assert.equal(Redactor.once(entries, "nothing to hide"), "nothing to hide");
  assert.ok(variantsOf(VALUE).length >= 6);
});

const ECHO = ["node", "-e", "process.stdout.write(process.env.PW+'\\n'+Buffer.from(process.env.PW).toString('base64')+'\\n'+encodeURIComponent(process.env.PW)+'\\n'); console.error('err:'+process.env.PW); process.exit(7)"];

test("secret exec: injects the value, masks stdout/stderr and encodings, passes the exit code, records names only", async () => {
  const f = fixture();
  try {
    f.vault.store.set("svc.pw", VALUE);
    let out = "", err = "";
    const code = await secretExec(["PW=vault:svc.pw"], ECHO, { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, vault: f.vault, receipts: f.deps });
    assert.equal(code, 7);
    assert.equal(out, "[vault:svc.pw]\n[vault:svc.pw]\n[vault:svc.pw]\n");
    assert.equal(err, "err:[vault:svc.pw]\n");
    // the command itself did receive the real value
    let seen = "";
    await secretExec(["PW=vault:svc.pw"], ["node", "-e", "process.stdout.write(String(process.env.PW === process.argv[1]))", VALUE], { stdout: (s) => { seen += s; }, stderr: () => {}, vault: f.vault, receipts: f.deps });
    assert.equal(seen, "true");
    assertNoValue(f.everything(), "files + ledger");
    const l = new Ledger(join(f.home, "ledger.db"));
    try {
      const rows = l.database.prepare("SELECT payload FROM events WHERE event_type = 'SecretUsed'").all() as Array<{ payload: string }>;
      assert.equal(rows.length, 2);
      assert.deepEqual(JSON.parse(rows[0]!.payload), { how: "exec", names: ["svc.pw"], program: "node", exit: 7 });
    } finally { l.close(); }
  } finally { f.cleanup(); }
});

test("secret exec: refuses a missing secret (runs nothing), loader/PATH variables, bad shapes and an empty command", async () => {
  const f = fixture();
  try {
    f.vault.store.set("ok", "value-123456");
    const marker = join(f.dir, "ran");
    const touch = ["node", "-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, '1')`];
    const io = { stdout: () => {}, stderr: () => {}, vault: f.vault, receipts: f.deps };
    await assert.rejects(secretExec(["X=vault:missing"], touch, io), /no secret named "missing".*nothing was run/);
    assert.equal(existsSync(marker), false);
    for (const bad of ["PATH=vault:ok", "LD_PRELOAD=vault:ok", "NODE_OPTIONS=vault:ok", "OPENGATE_HOME=vault:ok", "X=env:HOME", "X", "1X=vault:ok", "X=vault:bad name"]) {
      await assert.rejects(secretExec([bad], touch, io), /--env/, bad);
    }
    await assert.rejects(secretExec([], touch, io), /at least one --env/);
    await assert.rejects(secretExec(["X=vault:ok"], [], io), /command after/);
    assert.equal(existsSync(marker), false);
  } finally { f.cleanup(); }
});

test("secret fill: --login prints username/origin and never the password; --to-stdin-of pipes it, masks the output", async () => {
  const f = fixture();
  try {
    const { link } = createRequest({ name: "site.login", kind: "login", label: LABEL, origin: "https://www.example.com" }, f.deps);
    await f.post(link, { v: VALUE, v2: VALUE, username: "example-account" });
    const info = loginInfo("site.login", { ...f.deps, vault: f.vault });
    assert.deepEqual(info, { name: "site.login", username: "example-account", origin: "https://www.example.com", label: LABEL });
    assertNoValue(JSON.stringify(info), "fill json");
    assert.throws(() => loginInfo("absent", { ...f.deps, vault: f.vault }), /no secret named/);

    const sink = join(f.dir, "sink.txt");
    let out = "";
    const code = await fillToStdin("site.login", ["node", "-e", `const s=require('fs').readFileSync(0,'utf8'); require('fs').writeFileSync(${JSON.stringify(sink)}, s); process.stdout.write('got:'+s)`], { stdout: (s) => { out += s; }, stderr: () => {}, vault: f.vault, receipts: f.deps });
    assert.equal(code, 0);
    assert.equal(readFileSync(sink, "utf8"), `${VALUE}\n`, "the command received the real password");
    assert.equal(out, "got:[vault:site.login]\n");
    await assert.rejects(fillToStdin("absent", ["cat"], { stdout: () => {}, stderr: () => {}, vault: f.vault }), /nothing was run/);
  } finally { f.cleanup(); }
});

// ── the gate ─────────────────────────────────────────────────────────────────

test("gate: an agent's `secret exec`, `fill --to-stdin-of` and `get --reveal` are held; request/wait/status/cancel/list/fill --login are free", () => {
  const d = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
  for (const bin of ["opengate", "node dist/cli.js", "npx open-gate", "/usr/local/bin/opengate"]) {
    for (const held of [
      `${bin} secret exec --env PW=vault:site -- curl -u me:\$PW https://example.com`,
      `cd /p && ${bin} secret exec --env PW=vault:site -- ./run.sh`,
      `${bin} secret fill --login site --to-stdin-of -- ./login.sh`,
      `${bin} secret fill --to-stdin-of -- ./login.sh --login site`,
      `${bin} secret get site --reveal`,
    ]) assert.equal(d(held), "ask", held);
    for (const free of [
      `${bin} secret request site --label "Site"`, `${bin} secret wait site --timeout 10m`, `${bin} secret status site`,
      `${bin} secret cancel site`, `${bin} secret list`, `${bin} secret fill --login site`, `${bin} secret get site`,
    ]) assert.equal(d(free), "allow", free);
  }
});

// ── MCP ──────────────────────────────────────────────────────────────────────

test("MCP: secret_request / secret_status are listed, return states and names only, never the link or a value", async () => {
  const f = fixture();
  try {
    const names = EXTRA_TOOLS.map((t) => t.name as string);
    assert.ok(names.includes("secret_request") && names.includes("secret_status"));
    assert.ok(!names.some((n) => /secret_(get|reveal|set|exec|fill)|reveal/.test(n)));

    const sent: Array<{ text: string; url: string }> = [];
    const env = { OPENGATE_HOME: f.home } as NodeJS.ProcessEnv;
    const reply = await secretRequestText({ name: "mcp.pw", label: LABEL, kind: "password" }, { env }, ctxFor(f, sent));
    assert.match(reply, /one-time link went to the operator's phone/);
    const link = sent[0]!.url.split("/s/")[1]!;
    assert.ok(!reply.includes(link) && !reply.includes("/s/"), "the reply never carries the link");

    const ledger = new Ledger(join(f.home, "ledger.db"));
    try {
      const store = new MemoryStore(ledger);
      const status = (): string => callExtra("secret_status", { name: "mcp.pw" }, { store, ledger, env });
      assert.match(status(), /request pending/);
      await f.post(link, { v: VALUE, v2: VALUE });
      assert.match(status(), /request stored/);
      assertNoValue(status() + reply, "mcp outputs");
      assert.throws(() => callExtra("secret_status", { name: "bad name" }, { store, ledger, env }), /name must be/);
      assert.throws(() => callExtra("secret_request", { name: "x" }, { store, ledger, env }), /stdio/);

      // through the real JSON-RPC path: no page running here → an error that explains, with no link and no value
      const res = await handleAsync({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "secret_request", arguments: { name: "mcp.two" } } }, store, ledger, env);
      assert.equal(res?.error?.code, -32602);
      assert.match(res!.error!.message, /secret page is not running/);
      const bad = await handleAsync({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "secret_request", arguments: { name: "mcp.two", ttl: "soon" } } }, store, ledger, env);
      assert.match(bad!.error!.message, /ttl/);
      const off = await handleAsync({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "secret_get", arguments: { name: "mcp.pw" } } }, store, ledger, env);
      assert.match(off!.error!.message, /unknown tool/);
    } finally { ledger.close(); }
  } finally { f.cleanup(); }
});

// ── the real CLI process (encrypted-file backend; no real keychain, no network) ──

test("CLI: request without a running page exits 3 with the start hint; wait/status words; exec masks; agent identity cannot reveal", { skip: existsSync("/usr/bin/secret-tool") && "a real secret-tool would be picked over the file vault" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "og-secret-cli2-"));
  try {
    const home = join(dir, "home");
    const base = { PATH: dirname(process.execPath), HOME: dir, OPENGATE_HOME: home, OPENGATE_VAULT_PASSPHRASE: WORDS } as NodeJS.ProcessEnv;
    const cli = join(import.meta.dirname, "cli.ts");
    const run = (args: string[], input?: string, env: NodeJS.ProcessEnv = base) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: "utf8", input });

    const req = run(["secret", "request", "cli.pw", "--label", LABEL]);
    assert.equal(req.status, 3, req.stderr);
    assert.match(req.stderr, /secret page is not running/);
    assertNoValue(req.stdout + req.stderr, "request output");

    const wait = run(["secret", "wait", "cli.pw", "--timeout", "1s"]);
    assert.equal(wait.stdout.trim(), "none");
    assert.equal(wait.status, 1);
    assert.match(run(["secret", "status", "cli.pw"]).stdout, /cli\.pw: request none; no value stored/);

    const set = run(["secret", "set", "cli.pw", "--from-stdin"], `${VALUE}\n`);
    assert.equal(set.status, 0, set.stderr);
    const exec = run(["secret", "exec", "--env", "PW=vault:cli.pw", "--", process.execPath, "-e", "console.log(process.env.PW, Buffer.from(process.env.PW).toString('base64')); process.exit(3)"]);
    assert.equal(exec.status, 3, exec.stderr);
    assert.equal(exec.stdout, "[vault:cli.pw] [vault:cli.pw]\n");
    assertNoValue(exec.stdout + exec.stderr, "exec output");

    const fill = run(["secret", "fill", "--login", "cli.pw"]);
    assert.equal(fill.status, 0, fill.stderr);
    assert.deepEqual(JSON.parse(fill.stdout), { name: "cli.pw" });
    const piped = run(["secret", "fill", "--login", "cli.pw", "--to-stdin-of", "--", process.execPath, "-e", "process.stdin.pipe(process.stdout)"]);
    assert.equal(piped.stdout, "[vault:cli.pw]\n");

    const agent = { ...base, OPENGATE_AGENT: "claude-code" } as NodeJS.ProcessEnv;
    const rev = run(["secret", "get", "cli.pw", "--reveal"], undefined, agent);
    assert.equal(rev.status, 2);
    assert.match(rev.stderr, /operator's call/);
    assertNoValue(rev.stdout + rev.stderr, "refused reveal");
    const noTty = run(["secret", "get", "cli.pw", "--reveal"]);
    assert.equal(noTty.status, 2, "no terminal = unknown actor = refused too");
    assertNoValue(noTty.stdout + noTty.stderr, "refused reveal (no tty)");

    const ledgerText = readdirSync(home).filter((n) => n.startsWith("ledger.db")).map((n) => readFileSync(join(home, n)).toString("latin1")).join("");
    assertNoValue(ledgerText, "ledger files");
  } finally { rmTree(dir); }
});
