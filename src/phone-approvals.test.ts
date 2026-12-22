/**
 * Phone-first approvals (ADR-021/022): signed Telegram buttons, 409 detection,
 * message tidying, one-time web links, TOTP, windows, headless vault.
 * Telegram is a LOCAL fake HTTP server (apiBase); nothing touches the network or the real home.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { approvalSecret, commandHash, linkHash, newLinkToken, signCallback, verifyCallback } from "./approval-sign.ts";
import { findLive, liveApprovals } from "./approval-state.ts";
import { DeferredApprovals, deferredWaitMs, deferredWindows } from "./deferred-approval.ts";
import { handleApprovalRequest } from "./approval-web.ts";
import { notifyApproval, reconcileMessages } from "./approval-notify.ts";
import { approvalChannels, classifyGetUpdates, probeTelegram, readTelegramHealth, recordTelegramHealth } from "./approval-health.ts";
import { base32, hotp, matchTotp, totp, totpCheck, totpSetup } from "./totp.ts";
import { handleUpdate, type Api, type Update } from "./telegram-chat.ts";
import { makeApi } from "./approver-telegram.ts";
import { fileVaultPassphrase, vaultGet, vaultList, vaultRemove, vaultSet, NoVaultBackendError } from "./vault.ts";

type Hit = { method: string; body: Record<string, any> };

/** A tiny Bot API: records calls, hands out message ids, answers getUpdates from `mode`. */
async function fakeBot(mode: { getUpdates: "ok" | "conflict" | "webhook" | "unauthorized" } = { getUpdates: "ok" }) {
  const hits: Hit[] = [];
  let nextId = 100;
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      const body = raw ? JSON.parse(raw) : {};
      hits.push({ method, body });
      const send = (status: number, o: unknown): void => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (method === "getUpdates") {
        if (mode.getUpdates === "conflict") return send(409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" });
        if (mode.getUpdates === "webhook") return send(409, { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" });
        if (mode.getUpdates === "unauthorized") return send(401, { ok: false, error_code: 401, description: "Unauthorized" });
        return send(200, { ok: true, result: [] });
      }
      if (method === "sendMessage") return send(200, { ok: true, result: { message_id: nextId++ } });
      return send(200, { ok: true, result: true });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { hits, apiBase: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

function fx() {
  const dir = mkdtempSync(join(tmpdir(), "og-phone-"));
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  return { dir, dbPath, ledger, done: () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const CALL = { toolName: "terminal", args: { command: "git push --force origin main" } };
const Q = { summary: "terminal: git push --force origin main", reason: "force push" };
const ENV = (apiBase: string, extra: Record<string, string> = {}) => ({ token: "123:TEST", chat: "4242", apiBase, ...extra });

// ── signed callbacks ─────────────────────────────────────────────────────────

test("a signed callback fits Telegram's 64 bytes and verifies against the ledger record only", () => {
  const secret = Buffer.alloc(32, 7);
  const rec = { nonce: "a".repeat(24), cmdHash: commandHash("terminal", "rm x"), expiresAt: Date.now() + 60_000 };
  const lookup = (n: string) => (n === rec.nonce ? { ...rec, toolName: "terminal", summary: "rm x" } : null);
  const yes = signCallback(secret, rec, "approve");
  assert.ok(Buffer.byteLength(yes) <= 64);
  assert.deepEqual(verifyCallback(yes, secret, lookup), { ok: true, nonce: rec.nonce, decision: "approve" });
  // y→n flip, other nonce, other secret, garbage, expiry, tampered command
  assert.equal((verifyCallback(yes.replace(":y:", ":n:"), secret, lookup) as any).reason, "bad-signature");
  assert.equal((verifyCallback(yes, Buffer.alloc(32, 8), lookup) as any).reason, "bad-signature");
  assert.equal((verifyCallback(yes.replace("a".repeat(24), "b".repeat(24)), secret, lookup) as any).reason, "unknown");
  assert.equal((verifyCallback("og:abc:yes", secret, lookup) as any).reason, "malformed");
  assert.equal((verifyCallback(yes, secret, lookup, rec.expiresAt + 1) as any).reason, "expired");
  const edited = (n: string) => ({ ...rec, toolName: "terminal", summary: "rm -rf /" , nonce: n });
  assert.equal((verifyCallback(yes, secret, edited) as any).reason, "tampered");
});

test("a button for request A cannot answer request B (command hash is in the MAC)", () => {
  const secret = Buffer.alloc(32, 1);
  const base = { nonce: "c".repeat(24), expiresAt: Date.now() + 60_000 };
  const a = { ...base, cmdHash: commandHash("terminal", "ls") };
  const forB = { ...base, cmdHash: commandHash("terminal", "rm -rf /") };
  const data = signCallback(secret, a, "approve");
  const r = verifyCallback(data, secret, () => ({ ...forB, toolName: "terminal", summary: "rm -rf /" }));
  assert.equal(r.ok, false);
});

// ── 409 detection, health, doctor ────────────────────────────────────────────

test("classifyGetUpdates tells a conflict from a webhook from a bad token", () => {
  assert.equal(classifyGetUpdates(409, "Conflict: terminated by other getUpdates request"), "conflict");
  assert.equal(classifyGetUpdates(409, "Conflict: can't use getUpdates method while webhook is active"), "webhook");
  assert.equal(classifyGetUpdates(401, "Unauthorized"), "unauthorized");
  assert.equal(classifyGetUpdates(502, "bad gateway"), "error");
});

test("a 409 is recorded, surfaces in channel status and FAILS doctor with the fix; the probe consumes nothing", async () => {
  const f = fx();
  const bot = await fakeBot({ getUpdates: "conflict" });
  try {
    const env = ENV(bot.apiBase);
    const r = await probeTelegram(env, fetch, f.dir);
    assert.equal(r.state, "conflict");
    const probe = bot.hits.find((h) => h.method === "getUpdates")!;
    assert.equal(probe.body.offset, undefined, "no offset: nothing confirmed, nothing consumed");
    assert.equal(probe.body.timeout, 0);
    assert.equal(readTelegramHealth(f.dir)?.state, "conflict");
    const ch = approvalChannels({ env: {}, home: f.dir, telegram: env });
    const tg = ch.find((c) => c.id === "telegram")!;
    assert.equal(tg.healthy, false);
    assert.match(tg.fix ?? "", /dedicated bot/);
    // recovery: an ok answer clears it
    bot.hits.length = 0;
    recordTelegramHealth("ok", "getUpdates answered", f.dir);
    assert.equal(approvalChannels({ env: {}, home: f.dir, telegram: env }).find((c) => c.id === "telegram")!.healthy, true);
  } finally { await bot.close(); f.done(); }
});

test("makeApi records a conflict from the real call path too", async () => {
  const f = fx();
  const bot = await fakeBot({ getUpdates: "conflict" });
  try {
    const api = makeApi(ENV(bot.apiBase), fetch, f.dir);
    await assert.rejects(() => api("getUpdates", { timeout: 0 }), /409/);
    assert.equal(readTelegramHealth(f.dir)?.state, "conflict");
  } finally { await bot.close(); f.done(); }
});

// ── notify, edit on decision / expiry ────────────────────────────────────────

test("notify sends signed buttons + a URL button, fallback command in the text; decision edits the message and removes the buttons", async () => {
  const f = fx();
  const bot = await fakeBot();
  try {
    const da = new DeferredApprovals(f.ledger);
    const req = da.request(CALL as any, Q, { link: true });
    const sent = await notifyApproval({ nonce: req.nonce, toolName: "terminal", summary: req.summary!, reason: req.reason!, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! }, {
      env: ENV(bot.apiBase), ledger: f.ledger, home: f.dir, inboxLive: true, linkUrl: `https://gate.example/a/${req.linkToken}`,
    });
    assert.equal(sent.sent, true);
    const msg = bot.hits.find((h) => h.method === "sendMessage")!;
    assert.match(msg.body.text, new RegExp(`opengate approve ${req.nonce.slice(0, 8)}`));
    const rows = msg.body.reply_markup.inline_keyboard as any[][];
    assert.equal(rows[0]![0].callback_data.startsWith("og2:"), true);
    assert.match(rows[1]![0].url, /^https:\/\/gate\.example\/a\/[0-9a-f]{32}$/);

    // nothing decided yet: nothing to tidy
    const api = makeApi(ENV(bot.apiBase), fetch, f.dir);
    assert.equal(await reconcileMessages(f.ledger, api), 0);
    // decided from the terminal → message edited once, buttons gone
    f.ledger.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalDecision", payload: { nonce: req.nonce, decision: "approve", via: "terminal" } });
    assert.equal(await reconcileMessages(f.ledger, api), 1);
    const edit = bot.hits.find((h) => h.method === "editMessageText")!;
    assert.match(edit.body.text, /Approved/);
    assert.deepEqual(edit.body.reply_markup.inline_keyboard, []);
    assert.equal(await reconcileMessages(f.ledger, api), 0, "closed once, not again");
  } finally { await bot.close(); f.done(); }
});

test("an unanswered request is edited to 'expired' when its window passes", async () => {
  const f = fx();
  const bot = await fakeBot();
  try {
    let now = Date.now();
    const da = new DeferredApprovals(f.ledger, { now: () => now, pendingMs: 30_000 });
    const req = da.request(CALL as any, Q);
    await notifyApproval({ nonce: req.nonce, toolName: "terminal", summary: req.summary!, reason: req.reason!, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! }, { env: ENV(bot.apiBase), ledger: f.ledger, home: f.dir, inboxLive: true });
    const api = makeApi(ENV(bot.apiBase), fetch, f.dir);
    assert.equal(await reconcileMessages(f.ledger, api, now), 0);
    now += 31_000;
    assert.equal(await reconcileMessages(f.ledger, api, now), 1);
    assert.match(bot.hits.find((h) => h.method === "editMessageText")!.body.text, /Expired/);
  } finally { await bot.close(); f.done(); }
});

// ── the chat loop: allowlist, forged / replayed callbacks ────────────────────

function press(data: string, o: { chat?: number; from?: number } = {}): Update {
  return { update_id: 1, callback_query: { id: "cq", data, from: { id: o.from ?? 7, first_name: "E" }, message: { chat: { id: o.chat ?? 4242 }, message_id: 55 } } } as Update;
}
function chatFx(f: ReturnType<typeof fx>, users?: string) {
  const calls: Hit[] = [];
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { calls.push({ method, body }); return [] as T; };
  return { calls, deps: { ledger: f.ledger, store: new MemoryStore(f.ledger), api, chat: "4242", home: f.dir, ...(users ? { users } : {}) } };
}
const pl = (e: { payload: string | null }): any => JSON.parse(e.payload ?? "{}");
const decisions = (l: Ledger) => l.scanAll().filter((e) => e.eventType === "ApprovalDecision");
const refusals = (l: Ledger) => l.scanAll().filter((e) => e.eventType === "ApprovalCallbackRefused").map((e) => pl(e).reason);

test("a valid signed press decides once; a replay, a forgery, a wrong chat and a non-allowlisted user decide nothing", async () => {
  const f = fx();
  try {
    const da = new DeferredApprovals(f.ledger);
    const req = da.request(CALL as any, Q);
    const secret = approvalSecret(f.dir);
    const b = { nonce: req.nonce, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! };
    const yes = signCallback(secret, b, "approve");
    const { deps, calls } = chatFx(f, "7,8");

    await handleUpdate(press(yes, { from: 99 }), deps);            // user not on the allowlist
    await handleUpdate(press(yes, { chat: 1 }), deps);             // wrong chat
    await handleUpdate(press(yes.slice(0, -2) + "00"), deps);       // forged MAC
    assert.equal(decisions(f.ledger).length, 0);
    assert.deepEqual(refusals(f.ledger).sort(), ["bad-signature", "wrong-chat", "wrong-user"]);

    await handleUpdate(press(yes), deps);                           // the real one
    assert.equal(decisions(f.ledger).length, 1);
    assert.equal(pl(decisions(f.ledger)[0]!).decision, "approve");
    assert.ok(calls.some((c) => c.method === "answerCallbackQuery" && /Approved/.test(String(c.body.text))));

    await handleUpdate(press(yes), deps);                           // replay
    assert.equal(decisions(f.ledger).length, 1, "replay decides nothing");
    assert.ok(refusals(f.ledger).includes("unknown"));
    // the approved request is now spendable exactly once
    assert.equal(da.consume(CALL as any), true);
    assert.equal(da.consume(CALL as any), false);
  } finally { f.done(); }
});

test("an expired request's button is refused and its keyboard stripped", async () => {
  const f = fx();
  try {
    let now = Date.now();
    const da = new DeferredApprovals(f.ledger, { now: () => now, pendingMs: 30_000 });
    const req = da.request(CALL as any, Q);
    const yes = signCallback(approvalSecret(f.dir), { nonce: req.nonce, cmdHash: req.cmdHash!, expiresAt: req.expiresAt! }, "approve");
    const { deps, calls } = chatFx(f);
    await handleUpdate(press(yes), { ...deps, now: () => now + 40_000 } as any);
    assert.equal(decisions(f.ledger).length, 0);
    assert.ok(calls.some((c) => c.method === "editMessageReplyMarkup"));
  } finally { f.done(); }
});

// ── deferred window ──────────────────────────────────────────────────────────

test("deferred windows are configurable, clamped, and fall back to the defaults on nonsense", () => {
  assert.deepEqual(deferredWindows({}), { pendingMs: 1_800_000, useMs: 120_000 });
  assert.deepEqual(deferredWindows({ OPENGATE_DEFERRED_PENDING_S: "1800", OPENGATE_DEFERRED_USE_S: "300" }), { pendingMs: 1_800_000, useMs: 300_000 });
  assert.deepEqual(deferredWindows({ OPENGATE_DEFERRED_PENDING_S: "5", OPENGATE_DEFERRED_USE_S: "999999" }), { pendingMs: 1_800_000, useMs: 120_000 });
  assert.deepEqual(deferredWindows({ OPENGATE_DEFERRED_PENDING_S: "abc" }), { pendingMs: 1_800_000, useMs: 120_000 });
  assert.equal(deferredWaitMs({}), 0);
  assert.equal(deferredWaitMs({ OPENGATE_DEFERRED_WAIT_S: "20" }), 20_000);
  assert.equal(deferredWaitMs({ OPENGATE_DEFERRED_WAIT_S: "9999" }), 60_000);
});

test("the pending and use windows are honoured by the store", () => {
  const f = fx();
  try {
    let now = Date.now();
    const da = new DeferredApprovals(f.ledger, { now: () => now, pendingMs: 60_000, useMs: 45_000 });
    const req = da.request(CALL as any, Q);
    assert.equal(req.expiresAt, now + 60_000);
    f.ledger.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalDecision", payload: { nonce: req.nonce, decision: "approve", via: "web" } });
    now += 46_000;
    assert.equal(da.consume(CALL as any), false, "use window (45 s) passed");
  } finally { f.done(); }
});

test("the link token never reaches the ledger — only its hash", () => {
  const f = fx();
  try {
    const da = new DeferredApprovals(f.ledger);
    const req = da.request(CALL as any, Q, { link: true });
    assert.match(req.linkToken!, /^[0-9a-f]{32}$/);
    const dump = JSON.stringify(f.ledger.scanAll());
    assert.ok(!dump.includes(req.linkToken!));
    assert.ok(dump.includes(linkHash(req.linkToken!)));
    assert.equal(findLive(f.ledger, req.nonce)?.cmdHash, req.cmdHash);
  } finally { f.done(); }
});

// ── the one-time web page ────────────────────────────────────────────────────

function webFx() {
  const f = fx();
  let now = Date.now();
  const da = new DeferredApprovals(f.ledger, { now: () => now });
  const req = da.request(CALL as any, Q, { link: true });
  const deps = { home: f.dir, dbPath: f.dbPath, now: () => now };
  const get = () => handleApprovalRequest({ method: "GET", path: `/a/${req.linkToken}` }, deps);
  const post = (fields: Record<string, string>, token = req.linkToken!) => handleApprovalRequest({ method: "POST", path: `/a/${token}`, body: new URLSearchParams(fields).toString() }, deps);
  return { f, da, req, deps, get, post, tick: (ms: number) => { now += ms; }, h: req.cmdHash!.slice(0, 16) };
}

test("GET shows the request and changes nothing; POST approve decides once; the link is then dead", async () => {
  const w = webFx();
  try {
    const g = await w.get();
    assert.equal(g.status, 200);
    assert.match(g.body, /git push --force/);
    assert.match(g.headers["cache-control"]!, /no-store/);
    assert.equal(decisions(w.f.ledger).length, 0, "prefetching a link decides nothing");
    assert.equal((await w.post({ d: "approve", h: w.h })).status, 200);
    assert.equal(decisions(w.f.ledger).length, 1);
    assert.equal((await w.post({ d: "approve", h: w.h })).status, 404, "single use");
    assert.equal((await w.get()).status, 404);
    assert.equal(decisions(w.f.ledger).length, 1);
    assert.equal(w.da.consume(CALL as any), true);
  } finally { w.f.done(); }
});

test("expiry kills the link; unknown and malformed tokens look identical to an expired one", async () => {
  const w = webFx();
  try {
    const wrong = await w.post({ d: "approve", h: w.h }, "0".repeat(32));
    w.tick(31 * 60_000);
    const expired = await w.get();
    assert.equal(expired.status, 404);
    assert.equal(expired.body, wrong.body, "no oracle");
    assert.equal((await handleApprovalRequest({ method: "GET", path: "/a/zz" }, w.deps)).status, 404);
    assert.equal((await handleApprovalRequest({ method: "GET", path: "/panel" }, w.deps)).status, 404, "nothing but /a/<token> is served");
    assert.equal((await handleApprovalRequest({ method: "GET", path: "/" }, w.deps)).status, 404);
  } finally { w.f.done(); }
});

test("a page for another command (hash mismatch) cannot decide; repeated wrong answers lock the request", async () => {
  const w = webFx();
  try {
    for (let i = 0; i < 5; i++) assert.equal((await w.post({ d: "approve", h: "0".repeat(16) })).status, 200);
    assert.equal(decisions(w.f.ledger).length, 0);
    assert.equal((await w.post({ d: "approve", h: w.h })).status, 429);
    assert.equal(decisions(w.f.ledger).length, 0);
  } finally { w.f.done(); }
});

test("with TOTP on, approve needs a fresh code (single use); deny never does", async () => {
  const w = webFx();
  try {
    const secret = Buffer.from("12345678901234567890");
    totpSetup(w.f.dir, secret);
    const now = w.deps.now();
    assert.match((await w.get()).body, /6-digit code/);
    await w.post({ d: "approve", h: w.h });
    assert.equal(decisions(w.f.ledger).length, 0, "no code");
    await w.post({ d: "approve", h: w.h, code: "000000" });
    assert.equal(decisions(w.f.ledger).length, 0, "wrong code");
    const code = totp(secret, now);
    assert.equal((await w.post({ d: "approve", h: w.h, code })).status, 200);
    assert.equal(decisions(w.f.ledger).length, 1);
    // the same code cannot be used on the next request
    const da2 = new DeferredApprovals(w.f.ledger, { now: w.deps.now });
    const r2 = da2.request({ toolName: "terminal", toolInput: { command: "other" }, args: { command: "other" } } as any, { summary: "terminal: other", reason: "r" }, { link: true });
    const res = await handleApprovalRequest({ method: "POST", path: `/a/${r2.linkToken}`, body: new URLSearchParams({ d: "approve", h: r2.cmdHash!.slice(0, 16), code }).toString() }, w.deps);
    assert.match(res.body, /already-used|Wrong or already-used/);
    // deny needs no code
    const res2 = await handleApprovalRequest({ method: "POST", path: `/a/${r2.linkToken}`, body: new URLSearchParams({ d: "deny", h: r2.cmdHash!.slice(0, 16) }).toString() }, w.deps);
    assert.equal(res2.status, 200);
    assert.equal(pl(decisions(w.f.ledger).at(-1)!).decision, "deny");
  } finally { w.f.done(); }
});

test("the summary on the page is escaped and redacted", async () => {
  const f = fx();
  try {
    const da = new DeferredApprovals(f.ledger);
    const r = da.request({ toolName: "terminal", args: { command: "x" } } as any, { summary: "terminal: <script>alert(1)</script> sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123", reason: "r" }, { link: true });
    const res = await handleApprovalRequest({ method: "GET", path: `/a/${r.linkToken}` }, { home: f.dir, dbPath: f.dbPath });
    assert.doesNotMatch(res.body, /<script>alert/);
    assert.doesNotMatch(res.body, /sk-ant-api03-abcdefghijklmnop/);
  } finally { f.done(); }
});

// ── TOTP ─────────────────────────────────────────────────────────────────────

test("TOTP matches RFC 6238 vectors (SHA-1, 8 digits) and base32 round-trips", () => {
  const key = Buffer.from("12345678901234567890");
  assert.equal(hotp(key, Math.floor(59 / 30), 8), "94287082");
  assert.equal(hotp(key, Math.floor(1111111109 / 30), 8), "07081804");
  assert.equal(matchTotp(key, totp(key, 1_700_000_000_000), 1_700_000_000_000), Math.floor(1_700_000_000 / 30));
  assert.equal(matchTotp(key, "123456", 0), null);
  assert.deepEqual(base32(Buffer.from("foobar")), "MZXW6YTBOI");
});

test("totpCheck burns a code: the same counter is refused the second time", () => {
  const f = fx();
  try {
    const key = Buffer.from("12345678901234567890");
    totpSetup(f.dir, key);
    const t = 1_700_000_000_000;
    assert.equal(totpCheck(totp(key, t), f.dir, t), true);
    assert.equal(totpCheck(totp(key, t), f.dir, t), false);
  } finally { f.done(); }
});

// ── headless vault fallback (ADR-022) ────────────────────────────────────────

test("no keychain and no passphrase: refused, with the three ways out spelled out", () => {
  const f = fx();
  try {
    const deps = { platform: "linux" as const, hasBinary: () => false, env: {}, indexPath: join(f.dir, "idx.json"), vaultDir: join(f.dir, "v") };
    assert.throws(() => vaultSet("OPENGATE_TG_TOKEN", "x", deps), (e: Error) => e instanceof NoVaultBackendError && /no keychain available/.test(e.message) && /libsecret-tools/.test(e.message) && /OPENGATE_TG_TOKEN/.test(e.message) && /OPENGATE_VAULT_PASSPHRASE/.test(e.message));
    assert.equal(vaultGet("OPENGATE_TG_TOKEN", deps), undefined);
  } finally { f.done(); }
});

test("opt-in encrypted-file vault: round-trips, ciphertext only on disk, wrong passphrase reads nothing, short passphrase is not enough", () => {
  const f = fx();
  try {
    const base = { platform: "linux" as const, hasBinary: () => false, indexPath: join(f.dir, "idx.json"), vaultDir: join(f.dir, "v") };
    const deps = { ...base, env: { OPENGATE_VAULT_PASSPHRASE: "correct horse battery" } };
    assert.equal(vaultSet("OPENGATE_TG_TOKEN", "123456:SECRET-VALUE", deps), "encrypted-file");
    assert.equal(vaultGet("OPENGATE_TG_TOKEN", deps), "123456:SECRET-VALUE");
    const files = readdirSync(join(f.dir, "v"));
    assert.deepEqual(files, ["OPENGATE_TG_TOKEN.enc"]);
    assert.doesNotMatch(readFileSync(join(f.dir, "v", files[0]!), "utf8"), /SECRET-VALUE/);
    assert.doesNotMatch(readFileSync(join(f.dir, "idx.json"), "utf8"), /SECRET-VALUE/);
    assert.deepEqual(vaultList(deps), ["OPENGATE_TG_TOKEN"]);
    assert.equal(vaultGet("OPENGATE_TG_TOKEN", { ...base, env: { OPENGATE_VAULT_PASSPHRASE: "another passphrase!" } }), undefined);
    assert.equal(fileVaultPassphrase({ env: { OPENGATE_VAULT_PASSPHRASE: "short" } }), undefined);
    assert.equal(vaultRemove("OPENGATE_TG_TOKEN", deps), "encrypted-file");
    assert.equal(vaultGet("OPENGATE_TG_TOKEN", deps), undefined);
  } finally { f.done(); }
});

test("a real keychain wins over the file vault even when the passphrase is set", () => {
  const f = fx();
  try {
    const deps = { platform: "linux" as const, hasBinary: (b: string) => b === "secret-tool", env: { OPENGATE_VAULT_PASSPHRASE: "correct horse battery" }, indexPath: join(f.dir, "i.json") };
    const calls: string[] = [];
    vaultSet("N", "v", { ...deps, exec: (cmd) => { calls.push(cmd); return ""; } });
    assert.deepEqual(calls, ["secret-tool"]);
  } finally { f.done(); }
});

// keep helpers referenced (newLinkToken is the minting primitive used by the store)
test("newLinkToken is 128 bits and hashes deterministically", () => {
  const a = newLinkToken(), b = newLinkToken();
  assert.match(a.token, /^[0-9a-f]{32}$/);
  assert.notEqual(a.token, b.token);
  assert.equal(linkHash(a.token), a.hash);
  assert.equal(liveApprovals(new Ledger(":memory:")).length, 0);
});
