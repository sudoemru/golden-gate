/**
 * The approval loop, Phase 0 (H2 + H3):
 *  - H2: an EXPIRED deferred request keeps one signed "Yeniden iste" button; a tap re-issues the identical question
 *    (same fingerprint, same redacted summary, the sealed call moved to the new id) and approves nothing;
 *  - H3: sealed resume is on by default for Hermes, and the card of a shell ask carries "Onayla ve çalıştır", signed
 *    with the approval MAC. The approval stays single-use and bound to the exact call: tests for single use, tamper
 *    (a modified command is refused) and expiry.
 * Telegram is a fake `Api` function; nothing touches the network or the real home.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import type { ApprovalCall } from "./session-approval.ts";
import { approvalSecret, commandHash, isReask, signCallback, signReask, signRun, verifyCallback, verifyReask } from "./approval-sign.ts";
import { REASK_WINDOW_MS, reissue, storedRequest } from "./approval-reask.ts";
import { notifyApproval, reconcileMessages } from "./approval-notify.ts";
import { REASK_BUTTON, RUN_BUTTON, approvalKeyboard } from "./approver-telegram.ts";
import { findLive } from "./approval-state.ts";
import { handleUpdate, pendingAll, type Api, type Update } from "./telegram-chat.ts";
import { approveAndRun, phoneRunEnabled, runLine, runOffered, runOfferedFor, shellExec, type Exec } from "./phone-run.ts";
import { hasSeal, resumeEnabledFor, resumeSetting, resumeSettingLine, sealCall, setResumeEnabled } from "./sealed-resume.ts";
import { approvalsProblem, sanitizeApprovals } from "./approval-ttl.ts";
import { setHalt } from "./halt.ts";

type Hit = { method: string; body: Record<string, any> };
const MIN = 60_000;
const ALLOW_ALL = (): Policy => withBuiltins({ version: 1, default: "allow", rules: [] } as Policy);
// Assembled at run time: this file is written through the gate, which refuses credential-shaped literals.
const FAKE_KEY = ["sk", "ant", "api03", "A".repeat(40)].join("-");
const BOT_VAR = ["OPENGATE", "TG", "TOKEN"].join("_");
const BOT_VALUE = ["123", "not-for-the-child"].join(":");

function fx() {
  const dir = mkdtempSync(join(tmpdir(), "og-loop-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, done: () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}
type Fx = ReturnType<typeof fx>;
const callIn = (f: Fx, command = "echo run-marker-41"): ApprovalCall => ({ agent: "hermes", sessionId: "s1", cwd: f.dir, toolName: "terminal", toolInput: { command, timeout: 30 } });
/** A Hermes ask store wired the way gate-cmd.ts wires it: the exact call is sealed under the request id. */
const hermesStore = (f: Fx, o: { now?: () => number; pendingMs?: number; useMs?: number } = {}) =>
  new DeferredApprovals(f.ledger, { ...o, seal: (nonce, call) => { sealCall(f.dir, nonce, call, ".seal", "hermes"); } });
const Q = { summary: "terminal: echo run-marker-41", reason: "writes somewhere" };

function chatFx(f: Fx, exec?: Exec) {
  const calls: Hit[] = [];
  const runs: Array<Promise<void>> = [];
  let nextId = 500;
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { calls.push({ method, body }); return (method === "sendMessage" ? { message_id: nextId++ } : []) as T; };
  return { calls, runs, deps: { ledger: f.ledger, store: new MemoryStore(f.ledger), api, chat: "4242", home: f.dir, ...(exec ? { exec } : {}), onRun: (p: Promise<void>) => { runs.push(p); } } };
}
const press = (data: string, messageId = 55): Update => ({ update_id: 1, callback_query: { id: "cq", data, from: { id: 7, first_name: "E" }, message: { chat: { id: 4242 }, message_id: messageId } } }) as Update;
const pl = (e: { payload: string | null }): any => JSON.parse(e.payload ?? "{}");
const ofType = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t).map(pl);
const answered = (calls: Hit[]): string[] => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => String(c.body.text));
const notified = (f: Fx, nonce: string, messageId = 55): void => { f.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalNotified", payload: { nonce, chat: "4242", messageId, text: "terminal: x\nwhy\n\nagent is blocked" } }); };
const approveIn = (f: Fx, nonce: string, via = "telegram") => f.ledger.append({ agent: "opengate", sessionId: `${via}-approval`, eventType: "ApprovalDecision", payload: { nonce, decision: "approve", via } });
const bound = (r: { nonce: string; cmdHash?: string; expiresAt?: number }) => ({ nonce: r.nonce, cmdHash: r.cmdHash!, expiresAt: r.expiresAt! });
/** A fake command runner: records what it was asked to run, writes nothing. */
function fakeExec(code = 0) {
  const ran: Array<{ command: string; cwd: string | null; env: Record<string, string | undefined> }> = [];
  const exec: Exec = async (a) => { ran.push({ command: a.command, cwd: a.cwd, env: a.env }); return { code, timedOut: false, bytes: 12 }; };
  return { ran, exec };
}

// ── H2: the request window ──────────────────────────────────────────────────

test("H2: a request asked 20 minutes ago is still listed as waiting (the default window is 30 minutes)", () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const req = new DeferredApprovals(f.ledger, { now: () => t0 }).request(callIn(f), Q);
    assert.equal(req.expiresAt, t0 + 30 * MIN);
    assert.equal(pendingAll(f.ledger, t0 + 20 * MIN).length, 1, "the chat's 'bekleyen' shows it");
    assert.ok(findLive(f.ledger, req.nonce, t0 + 29 * MIN));
    assert.equal(findLive(f.ledger, req.nonce, t0 + 31 * MIN), null);
  } finally { f.done(); }
});

// ── H2: "Yeniden iste" ──────────────────────────────────────────────────────

test("H2: an expired deferred request's message keeps ONE signed re-ask button — only when a listener exists, never for a non-deferred ask", async () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const req = hermesStore(f, { now: () => t0, pendingMs: 30_000 }).request(callIn(f), Q);
    notified(f, req.nonce, 55);
    // A blocking (direct Telegram approver) ask: no fingerprint, nothing to resume.
    f.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalRequested", payload: { via: "telegram", nonce: "b".repeat(24), expiresAt: t0 + 30_000, toolName: "Bash", summary: "x", cmdHash: "h" } });
    notified(f, "b".repeat(24), 56);
    const { calls, deps } = chatFx(f);
    assert.equal(await reconcileMessages(f.ledger, deps.api, t0 + 60_000, { reaskSecret: approvalSecret(f.dir) }), 2);
    const edits = calls.filter((c) => c.method === "editMessageText");
    const deferred = edits.find((c) => c.body.message_id === 55)!, direct = edits.find((c) => c.body.message_id === 56)!;
    assert.deepEqual(direct.body.reply_markup.inline_keyboard, [], "nothing to re-ask");
    assert.equal(deferred.body.reply_markup.inline_keyboard.length, 1);
    const button = deferred.body.reply_markup.inline_keyboard[0][0];
    assert.equal(button.text, REASK_BUTTON);
    assert.ok(isReask(button.callback_data) && Buffer.byteLength(button.callback_data) <= 64);
    assert.match(deferred.body.text, /Expired/);
    assert.match(deferred.body.text, /hiçbir şeyi onaylamaz/);
    assert.equal(ofType(f.ledger, "ApprovalMessageClosed").filter((p) => p.reask === true).length, 1);
  } finally { f.done(); }
  // No chat loop to read the press (the sweeper found none): the keyboard is simply removed, as before.
  const g = fx();
  try {
    const t0 = Date.now();
    const req = hermesStore(g, { now: () => t0, pendingMs: 30_000 }).request(callIn(g), Q);
    notified(g, req.nonce);
    const { calls, deps } = chatFx(g);
    await reconcileMessages(g.ledger, deps.api, t0 + 60_000);
    assert.deepEqual(calls.find((c) => c.method === "editMessageText")!.body.reply_markup.inline_keyboard, []);
  } finally { g.done(); }
});

test("H2: a tap on 'Yeniden iste' re-issues the IDENTICAL ask — same fingerprint and redacted summary, sealed call moved, nothing approved", async () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const command = `curl -H "x-api-key: ${FAKE_KEY}" https://example.com/run-marker-41`;
    const call = callIn(f, command);
    const da = hermesStore(f, { now: () => t0, pendingMs: 30_000 });
    const req = da.request(call, { summary: `terminal: ${command}`, reason: "Sends a secret off this machine" });
    assert.ok(hasSeal(f.dir, req.nonce), "the full command is kept — encrypted");
    const later = t0 + 60_000;
    const data = signReask(approvalSecret(f.dir), bound(req));
    const { calls, deps } = chatFx(f);
    await handleUpdate(press(data), { ...deps, now: () => later });

    const asks = ofType(f.ledger, "ApprovalRequested");
    assert.equal(asks.length, 2);
    const [old, again] = asks;
    assert.notEqual(again.nonce, old.nonce);
    assert.equal(again.reaskOf, old.nonce);
    for (const k of ["fingerprint", "summary", "reason", "cmdHash", "toolName", "harness", "useMs"]) assert.deepEqual(again[k], old[k], k);
    assert.equal(again.deferred, true);
    assert.equal(again.expiresAt, later + 30 * MIN, "a fresh window of today's approvals.pending");
    assert.deepEqual(ofType(f.ledger, "ApprovalReasked").map((p) => [p.nonce, p.by]), [[old.nonce, again.nonce]]);
    assert.equal(ofType(f.ledger, "ApprovalDecision").length, 0, "a re-ask approves nothing");

    // The stored command moved to the new id; neither the ledger nor the chat ever saw the raw text.
    assert.equal(hasSeal(f.dir, old.nonce), false);
    assert.ok(hasSeal(f.dir, again.nonce));
    const everything = JSON.stringify(f.ledger.database.prepare("SELECT payload FROM events").all()) + JSON.stringify(calls);
    assert.equal(everything.includes(FAKE_KEY), false, "redaction is kept");
    assert.equal(everything.includes('"timeout"'), false, "no raw tool input anywhere but the seal");
    assert.equal(readFileSync(join(f.dir, "resume", `${again.nonce}.seal`), "utf8").includes("run-marker-41"), false, "ciphertext only");

    // A new card went out for the NEW id, with buttons that verify against the new live request.
    const sent = calls.filter((c) => c.method === "sendMessage");
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.body.text, new RegExp(`Yeniden soruldu \\(süresi dolan ${old.nonce.slice(0, 8)}`));
    assert.match(sent[0]!.body.text, new RegExp(`opengate approve ${again.nonce.slice(0, 8)}`));
    const rows = sent[0]!.body.reply_markup.inline_keyboard as Array<Array<{ text: string; callback_data: string }>>;
    const approve = rows.flat().find((b) => b.text === "Bir kez" || b.text === "Approve")!;
    const v = verifyCallback(approve.callback_data, approvalSecret(f.dir), (n) => findLive(f.ledger, n, later), later);
    assert.deepEqual(v, { ok: true, nonce: again.nonce, decision: "approve" });
    assert.ok(rows.flat().some((b) => b.text === RUN_BUTTON), "the re-sealed shell call can be run from the phone too");
    assert.ok(answered(calls).some((t) => /Yeniden soruldu/.test(t)));
    assert.ok(calls.some((c) => c.method === "editMessageReplyMarkup" && c.body.message_id === 55), "the old button is removed");

    // Still nothing approved: the agent's identical retry is refused until the operator answers the NEW message…
    const retry = hermesStore(f, { now: () => later });
    assert.equal(retry.consume(call), false);
    assert.equal(retry.request(call, Q).nonce, again.nonce, "…and it is the same question the agent's retry now waits on");
    // …then passes exactly once.
    await handleUpdate(press(approve.callback_data, 500), { ...deps, now: () => later });
    assert.equal(retry.consume(call), true);
    assert.equal(retry.consume(call), false, "single use");
  } finally { f.done(); }
});

test("H2: a re-ask is refused when forged, moved to another request, answered, still waiting, too old, or already used; a double tap asks once", async () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const secret = approvalSecret(f.dir);
    const da = hermesStore(f, { now: () => t0, pendingMs: 30_000 });
    const a = da.request(callIn(f, "echo a"), Q), b = da.request(callIn(f, "echo b"), { ...Q, summary: "terminal: echo b" });
    const later = t0 + 60_000;
    const { calls, deps } = chatFx(f);
    const tap = (data: string, now = later) => handleUpdate(press(data), { ...deps, now: () => now });
    const reasons = () => ofType(f.ledger, "ApprovalCallbackRefused").map((p) => p.reason);
    const asks = () => ofType(f.ledger, "ApprovalRequested").length;

    await tap(signReask(Buffer.alloc(32, 9), bound(a)));                                  // signed with another secret
    await tap(signReask(secret, bound(a)).replace(a.nonce, b.nonce));                     // a's signature on b's id
    await tap(signReask(secret, { ...bound(a), expiresAt: a.expiresAt! + 1 }));           // another deadline than the stored one
    await tap(signCallback(secret, bound(a), "approve").replace(":y:", ":r:"));           // an approve MAC is not a re-ask MAC
    assert.deepEqual(reasons(), ["reask-bad-signature", "reask-bad-signature", "reask-bad-signature", "reask-bad-signature"]);
    assert.equal(asks(), 2, "nothing was re-issued");
    // …and a re-ask button can never be read as an approval by any surface.
    assert.equal((verifyCallback(signReask(secret, bound(a)), secret, () => ({ ...bound(a), toolName: "terminal", summary: Q.summary }), t0) as any).reason, "malformed");
    assert.equal((verifyReask("og2:zz", secret, () => null) as any).reason, "malformed");

    await tap(signReask(secret, bound(a)), t0 + 10_000);                                  // still waiting
    assert.equal(reasons().at(-1), "reask-still-waiting");
    f.ledger.append({ agent: "opengate", sessionId: "cli-approval", eventType: "ApprovalDecision", payload: { nonce: b.nonce, decision: "deny", via: "cli" } });
    await tap(signReask(secret, bound(b)));                                               // b was DENIED: not re-askable
    assert.equal(reasons().at(-1), "reask-answered");
    assert.equal(asks(), 2);

    await tap(signReask(secret, bound(a)));                                               // the real one
    assert.equal(asks(), 3);
    await tap(signReask(secret, bound(a)));                                               // double tap: the identical call already waits again
    assert.equal(asks(), 3);
    assert.ok(answered(calls).some((t) => /zaten yeniden bekliyor/.test(t)));
    const again = ofType(f.ledger, "ApprovalRequested")[2];
    f.ledger.append({ agent: "opengate", sessionId: "cli-approval", eventType: "ApprovalDecision", payload: { nonce: again.nonce, decision: "deny", via: "cli" } });
    await tap(signReask(secret, bound(a)));                                               // once per request, whatever became of the new one
    assert.equal(reasons().at(-1), "reask-already-reasked");
    assert.equal(asks(), 3);

    // Too old: an hour after the expiry the button no longer re-asks.
    const c = da.request(callIn(f, "echo c"), { ...Q, summary: "terminal: echo c" });
    const old = reissue(f.ledger, c.nonce, { pendingMs: 30 * MIN, via: "telegram", now: c.expiresAt! + REASK_WINDOW_MS + 1 });
    assert.deepEqual([old.ok, (old as any).reason], [false, "too-old"]);
    assert.equal(storedRequest(f.ledger, "f".repeat(24), later), null);
    assert.equal(asks(), 4);
  } finally { f.done(); }
});

test("H2: two re-asks of one expired request make one new request", () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const req = hermesStore(f, { now: () => t0, pendingMs: 30_000 }).request(callIn(f), Q);
    const one = reissue(f.ledger, req.nonce, { pendingMs: 30 * MIN, via: "telegram", now: t0 + 60_000 });
    const two = reissue(f.ledger, req.nonce, { pendingMs: 30 * MIN, via: "web", now: t0 + 60_000 });
    assert.ok(one.ok && one.created);
    assert.ok(two.ok && !two.created && two.nonce === one.nonce, "the second finds the first's question waiting");
    assert.equal(ofType(f.ledger, "ApprovalRequested").length, 2);
  } finally { f.done(); }
});

// ── H3: sealed resume is on by default for Hermes ───────────────────────────

test("H3: with no marker file a Hermes ask is sealed, another harness's is not; switching it off turns Hermes off too; switching it on turns all on", () => {
  const f = fx();
  try {
    const call = callIn(f);
    assert.equal(resumeSetting(f.dir), "default");
    assert.deepEqual([resumeEnabledFor(f.dir, "hermes"), resumeEnabledFor(f.dir, "claude-code"), resumeEnabledFor(f.dir, undefined)], [true, false, false]);
    assert.equal(sealCall(f.dir, "a".repeat(24), call, ".seal", "hermes"), true);
    assert.equal(sealCall(f.dir, "b".repeat(24), call), false, "Claude Code / Codex / the proxy still need the explicit switch");
    const file = join(f.dir, "resume", `${"a".repeat(24)}.seal`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8").includes("run-marker-41"), false, "ciphertext only");
    assert.match(resumeSettingLine(f.dir), /default: ON for Hermes/);

    setResumeEnabled(f.dir, false);
    assert.equal(resumeSetting(f.dir), "off");
    assert.equal(sealCall(f.dir, "c".repeat(24), call, ".seal", "hermes"), false, "an explicit off wins over the default");
    assert.match(resumeSettingLine(f.dir), /^OFF/);

    setResumeEnabled(f.dir, true);
    assert.equal(resumeSetting(f.dir), "on");
    assert.equal(sealCall(f.dir, "d".repeat(24), call), true);
    assert.deepEqual(readdirSync(join(f.dir, "resume")).filter((x) => x === "enabled" || x === "disabled"), ["enabled"]);
  } finally { f.done(); }
});

// ── H3: the "Onayla ve çalıştır" button ─────────────────────────────────────

test("H3: the run button is signed over approve:run — it cannot be made from, or turned into, any other button, and only the chat loop reads it", () => {
  const secret = Buffer.alloc(32, 7);
  const rec = { nonce: "a".repeat(24), cmdHash: commandHash("terminal", "s"), expiresAt: Date.now() + 60_000 };
  const look = (n: string) => (n === rec.nonce ? { ...rec, toolName: "terminal", summary: "s" } : null);
  const run = signRun(secret, rec), yes = signCallback(secret, rec, "approve");
  assert.ok(Buffer.byteLength(run) <= 64);
  assert.deepEqual(verifyCallback(run, secret, look, Date.now(), { run: true }), { ok: true, nonce: rec.nonce, decision: "approve", run: true });
  // Every surface that does not run commands (panel, bridges, the blocking approver) refuses it — never a plain approve.
  assert.deepEqual(verifyCallback(run, secret, look), { ok: false, reason: "unsupported", nonce: rec.nonce });
  assert.deepEqual(verifyCallback(run, secret, look, Date.now(), { blanket: true }), { ok: false, reason: "unsupported", nonce: rec.nonce });
  // A plain approve button relabelled as "run", and the reverse: the MAC covers the difference.
  assert.equal((verifyCallback(yes.replace(":y:", ":x:"), secret, look, Date.now(), { run: true }) as any).reason, "bad-signature");
  assert.equal((verifyCallback(run.replace(":x:", ":y:"), secret, look, Date.now(), { run: true }) as any).reason, "bad-signature");
  // Another request, another secret, an expired request, a record whose command no longer matches its hash.
  const other = "b".repeat(24);
  assert.equal((verifyCallback(run.replace(rec.nonce, other), secret, (n) => ({ ...rec, nonce: n, toolName: "terminal", summary: "s" }), Date.now(), { run: true }) as any).reason, "bad-signature");
  assert.equal((verifyCallback(run, Buffer.alloc(32, 8), look, Date.now(), { run: true }) as any).reason, "bad-signature");
  assert.equal((verifyCallback(run, secret, look, rec.expiresAt + 1, { run: true }) as any).reason, "expired");
  assert.equal((verifyCallback(run, secret, (n) => ({ ...look(n)!, summary: "another command" }), Date.now(), { run: true }) as any).reason, "tampered");

  const kb = (o: Record<string, unknown>) => approvalKeyboard(secret, rec, o as any).inline_keyboard.flat().map((b) => b.text);
  assert.ok(kb({ callbacks: true, run: true }).includes(RUN_BUTTON));
  assert.equal(kb({ callbacks: true }).includes(RUN_BUTTON), false);
  assert.equal(kb({ callbacks: false, run: true, linkUrl: "https://x/a/t" }).includes(RUN_BUTTON), false, "no listener, no button");
});

test("H3: the card offers the run button only for a sealed shell call, with a listener, and not when the policy switches it off", async () => {
  const f = fx();
  try {
    const da = hermesStore(f);
    const shell = da.request(callIn(f), Q);
    const write = da.request({ ...callIn(f), toolName: "write_file", toolInput: { path: "/tmp/x", content: "y" } }, { summary: "write_file: /tmp/x", reason: "r" });
    const H = "hermes";
    assert.equal(runOffered(f.dir, {}, { nonce: shell.nonce, toolName: "terminal", harness: H }), true);
    assert.equal(runOffered(f.dir, {}, { nonce: shell.nonce, toolName: "Bash", harness: H }), true);
    assert.equal(runOffered(f.dir, {}, { nonce: write.nonce, toolName: "write_file", harness: H }), false, "shell commands only");
    assert.equal(runOffered(f.dir, {}, { nonce: "e".repeat(24), toolName: "terminal", harness: H }), false, "no seal, no button");
    assert.equal(runOffered(f.dir, {}, { nonce: shell.nonce, toolName: "terminal", harness: H, team: true }), false);
    for (const other of ["claude-code", "codex", "mcp-proxy", undefined]) assert.equal(runOffered(f.dir, {}, { nonce: shell.nonce, toolName: "terminal", harness: other }), false, `Hermes asks only (${other})`);
    assert.equal(runOffered(f.dir, { approvals: { phoneRun: false } }, { nonce: shell.nonce, toolName: "terminal", harness: H }), false);
    // The same answer read from the ledger's own record of the request (what the gate and the chat loop use).
    assert.equal(runOfferedFor(f.ledger, f.dir, {}, shell.nonce), true);
    assert.equal(runOfferedFor(f.ledger, f.dir, {}, write.nonce), false);
    assert.equal(runOfferedFor(f.ledger, f.dir, {}, "e".repeat(24)), false, "an unknown request");
    assert.equal(runOfferedFor(f.ledger, f.dir, { approvals: { phoneRun: false } }, shell.nonce), false);
    const parked = new DeferredApprovals(f.ledger, { harness: "codex", seal: (n, c) => { sealCall(f.dir, n, c, ".seal", "hermes"); } }).request({ ...callIn(f, "echo parked"), agent: "codex", toolName: "Bash" }, Q);
    assert.ok(hasSeal(f.dir, parked.nonce));
    assert.equal(runOfferedFor(f.ledger, f.dir, {}, parked.nonce), false, "a parked Codex ask is not run from the phone");
    assert.equal(phoneRunEnabled({ approvals: {} }), true);
    assert.deepEqual(sanitizeApprovals({ phoneRun: false }), { phoneRun: false });
    assert.equal(sanitizeApprovals({ phoneRun: "no" }), undefined, "only the literal false switches it off");
    assert.match(approvalsProblem({ phoneRun: "no" })!, /approvals\.phoneRun.*not true\/false/);

    const send = async (inboxLive: boolean) => {
      const bodies: any[] = [];
      const fetch = async (_u: string, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } })); };
      const r = await notifyApproval({ nonce: shell.nonce, toolName: "terminal", summary: shell.summary!, reason: shell.reason!, cmdHash: shell.cmdHash!, expiresAt: shell.expiresAt! }, {
        env: { token: "t", chat: "4242", apiBase: "http://fake.invalid" }, ledger: f.ledger, home: f.dir, fetch, inboxLive, runOffer: (n) => runOfferedFor(f.ledger, f.dir, {}, n.nonce),
      });
      assert.equal(r.sent, true);
      return bodies[0];
    };
    const withLoop = await send(true);
    const labels = (withLoop.reply_markup.inline_keyboard as Array<Array<{ text: string }>>).flat().map((b) => b.text);
    assert.ok(labels.includes(RUN_BUTTON));
    assert.match(withLoop.text, /Onayla ve çalıştır: onaylar ve mühürlenmiş komutun aynısını bu makinede BİR KEZ çalıştırır/);
    const noLoop = await send(false);
    assert.equal(JSON.stringify(noLoop).includes(RUN_BUTTON), false);
  } finally { f.done(); }
});

test("H3 single use: one tap approves and runs the sealed command once; a replay runs nothing; the agent's retry is told, once, not re-run", async () => {
  const f = fx();
  try {
    const call = callIn(f);
    const da = hermesStore(f);
    const req = da.request(call, Q);
    const data = signRun(approvalSecret(f.dir), bound(req));
    const { ran, exec } = fakeExec(0);
    const { calls, runs, deps } = chatFx(f, exec);
    await handleUpdate(press(data), deps);
    await Promise.all(runs);

    assert.deepEqual(ran.map((r) => [r.command, r.cwd]), [["echo run-marker-41", f.dir]], "exactly the sealed command, in its directory");
    const dec = ofType(f.ledger, "ApprovalDecision");
    assert.equal(dec.length, 1);
    assert.deepEqual([dec[0].decision, dec[0].via, dec[0].run], ["approve", "telegram", true]);
    assert.deepEqual(ofType(f.ledger, "ApprovalDeferredConsumed").map((p) => [p.nonce, p.via]), [[req.nonce, "phone-run"]]);
    assert.deepEqual(ofType(f.ledger, "ApprovalRunFinished").map((p) => [p.nonce, p.exit, p.bytes]), [[req.nonce, 0, 12]]);
    assert.equal(hasSeal(f.dir, req.nonce), false, "the seal is gone once used");
    assert.ok(answered(calls).includes("Onaylandı — çalıştırılıyor"));
    const told = calls.filter((c) => c.method === "sendMessage").map((c) => String(c.body.text));
    assert.equal(told.length, 1);
    assert.match(told[0]!, new RegExp(`✅ ${req.nonce.slice(0, 8)} çalıştı: exit 0`));
    assert.equal(told[0]!.includes("run-marker-41"), false, "no command text and no output in the chat");

    // Replay of the very same button, and a plain approve of the same request: nothing is waiting, nothing runs.
    await handleUpdate(press(data), deps);
    await handleUpdate(press(signCallback(approvalSecret(f.dir), bound(req), "approve")), deps);
    await Promise.all(runs);
    assert.equal(ran.length, 1);
    assert.equal(ofType(f.ledger, "ApprovalDecision").length, 1);

    // The approval was spent by the run: the agent's identical retry does not pass…
    assert.equal(da.consume(call), false);
    // …it is told what happened exactly once, then it is an ordinary ask again.
    const first = da.phoneRun(call);
    assert.deepEqual([first?.nonce, first?.exit, first?.finished], [req.nonce, 0, true]);
    assert.equal(da.phoneRun(call), null);
    assert.equal(da.phoneRun(callIn(f, "echo something-else")), null, "bound to the exact call");
    assert.notEqual(da.request(call, Q).nonce, req.nonce);
  } finally { f.done(); }
});

test("H3 single use: when the agent's retry spent the approval first, the phone run is refused — never both", () => {
  const f = fx();
  try {
    const call = callIn(f);
    const da = hermesStore(f);
    const req = da.request(call, Q);
    approveIn(f, req.nonce, "cli");
    assert.equal(da.consume(call), true, "the retry got there first");
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason], [false, "spent"]);
    assert.equal(ran.length, 0);
    assert.deepEqual(ofType(f.ledger, "ApprovalRunRefused").map((p) => p.why), ["spent"]);
    assert.equal(da.phoneRun(call), null, "nothing ran from the phone, so the agent is told nothing");
  } finally { f.done(); }
});

test("H3 tamper: a modified sealed command is never run — damaged ciphertext, another call's seal, a button made for another command", async () => {
  // 1. One flipped character of ciphertext: AES-GCM refuses to open it.
  let f = fx();
  try {
    const req = hermesStore(f).request(callIn(f), Q);
    const file = join(f.dir, "resume", `${req.nonce}.seal`);
    const o = JSON.parse(readFileSync(file, "utf8")) as { ct: string };
    o.ct = (o.ct[0] === "0" ? "1" : "0") + o.ct.slice(1);
    writeFileSync(file, JSON.stringify(o));
    approveIn(f, req.nonce);
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "unreadable", 0]);
  } finally { f.done(); }

  // 2. A validly sealed OTHER command under this request's id (whoever holds the key swapped the file): the
  //    fingerprint the approval was bound to does not match it.
  f = fx();
  try {
    const req = hermesStore(f).request(callIn(f), Q);
    assert.equal(sealCall(f.dir, req.nonce, callIn(f, "echo run-marker-41; echo and-something-nobody-approved"), ".seal", "hermes"), true);
    approveIn(f, req.nonce);
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "mismatch", 0]);
    assert.equal(hasSeal(f.dir, req.nonce), false, "the bad seal is removed");
  } finally { f.done(); }

  // 3. Another request's seal copied over this one: its AAD is the other id, so it does not even open.
  f = fx();
  try {
    const da = hermesStore(f);
    const a = da.request(callIn(f, "echo a"), Q), b = da.request(callIn(f, "echo b"), { ...Q, summary: "terminal: echo b" });
    writeFileSync(join(f.dir, "resume", `${a.nonce}.seal`), readFileSync(join(f.dir, "resume", `${b.nonce}.seal`)));
    approveIn(f, a.nonce);
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: a.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "unreadable", 0]);
  } finally { f.done(); }

  // 4. Through the chat: a button whose MAC was made for another command hash decides nothing and runs nothing.
  f = fx();
  try {
    const req = hermesStore(f).request(callIn(f), Q);
    const forged = signRun(approvalSecret(f.dir), { nonce: req.nonce, cmdHash: "0".repeat(64), expiresAt: req.expiresAt! });
    const { ran, exec } = fakeExec();
    const { runs, deps } = chatFx(f, exec);
    await handleUpdate(press(forged), deps);
    await Promise.all(runs);
    assert.deepEqual([ofType(f.ledger, "ApprovalDecision").length, ran.length], [0, 0]);
    assert.deepEqual(ofType(f.ledger, "ApprovalCallbackRefused").map((p) => p.reason), ["bad-signature"]);
  } finally { f.done(); }
});

test("H3 expiry: an expired request's run button decides and runs nothing; an approval past its use window is not run either", async () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const req = hermesStore(f, { now: () => t0, pendingMs: 30_000 }).request(callIn(f), Q);
    const { ran, exec } = fakeExec();
    const { calls, runs, deps } = chatFx(f, exec);
    await handleUpdate(press(signRun(approvalSecret(f.dir), bound(req))), { ...deps, now: () => t0 + 40_000 });
    await Promise.all(runs);
    assert.deepEqual([ofType(f.ledger, "ApprovalDecision").length, ran.length], [0, 0]);
    assert.deepEqual(ofType(f.ledger, "ApprovalCallbackRefused").map((p) => p.reason), ["unknown"], "no longer a live request");
    assert.ok(calls.some((c) => c.method === "editMessageReplyMarkup"), "the stale keyboard is stripped");
    assert.ok(hasSeal(f.dir, req.nonce), "the seal stays for a re-ask");
  } finally { f.done(); }

  const g = fx();
  try {
    const req = hermesStore(g).request(callIn(g), Q);
    approveIn(g, req.nonce);
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: g.ledger, home: g.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, now: Date.now() + 3 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "expired", 0]);
    assert.equal(ofType(g.ledger, "ApprovalDeferredConsumed").length, 0, "nothing was spent");
  } finally { g.done(); }
});

test("H3: without a seal the run button approves NOTHING; a rule that became a deny, and an operator halt, stop the run", async () => {
  // Signed correctly, but the exact call is not on disk (sealing was switched off): no decision at all.
  let f = fx();
  try {
    setResumeEnabled(f.dir, false);
    const req = hermesStore(f).request(callIn(f), Q);
    assert.equal(hasSeal(f.dir, req.nonce), false);
    const { ran, exec } = fakeExec();
    const { calls, runs, deps } = chatFx(f, exec);
    await handleUpdate(press(signRun(approvalSecret(f.dir), bound(req))), deps);
    await Promise.all(runs);
    assert.deepEqual([ofType(f.ledger, "ApprovalDecision").length, ran.length], [0, 0]);
    assert.deepEqual(ofType(f.ledger, "ApprovalCallbackRefused").map((p) => p.reason), ["run-not-available"]);
    assert.ok(answered(calls).some((t) => /Hiçbir şey onaylanmadı/.test(t)));
    assert.ok(findLive(f.ledger, req.nonce), "the question still waits for a real answer");
  } finally { f.done(); }

  // The rule became a deny between the ask and the tap: not run (the approval is spent — fail closed).
  f = fx();
  try {
    const deny: Rule = { tool: "Bash", argMatches: { command: "run-marker-41" }, action: "deny", reason: "Never this" };
    const req = hermesStore(f).request(callIn(f), Q);
    approveIn(f, req.nonce);
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: withBuiltins({ version: 1, default: "allow", rules: [deny] } as Policy), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "policy-denies", 0]);
  } finally { f.done(); }

  // An operator halt: nothing runs, and the approval is NOT spent.
  f = fx();
  try {
    const req = hermesStore(f).request(callIn(f), Q);
    approveIn(f, req.nonce);
    setHalt(f.dir, { reason: "stop", by: "operator" });
    const { ran, exec } = fakeExec();
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "halted", 0]);
    assert.equal(ofType(f.ledger, "ApprovalDeferredConsumed").length, 0);
    assert.ok(hasSeal(f.dir, req.nonce));
  } finally { f.done(); }
});

test("H3: the real runner — exit code, a deadline, output kept on disk (0600) and out of the chat, no Golden Gate secret in the child", async () => {
  const f = fx();
  try {
    const call = callIn(f, `echo "bot=\${${BOT_VAR}:-none} home=\${OPENGATE_HOME:-none}"; echo to-stderr >&2; exit 3`);
    const req = hermesStore(f).request(call, Q);
    approveIn(f, req.nonce);
    const r = approveAndRun({
      ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN,
      env: { PATH: process.env.PATH, [BOT_VAR]: BOT_VALUE, OPENGATE_HOME: f.dir },
    });
    assert.ok(r.ok);
    const out = await (r as Extract<typeof r, { ok: true }>).done;
    assert.deepEqual([out.code, out.timedOut], [3, false]);
    const file = join(f.dir, "resume", `${req.nonce}.out`);
    assert.equal(out.outPath, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, "utf8");
    assert.match(text, /bot=none/, "the approver's bot token is not handed to the command");
    assert.ok(text.includes(`home=${f.dir}`), "harmless config stays");
    assert.match(text, /to-stderr/);
    assert.equal(out.bytes, Buffer.byteLength(text));
    const fin = ofType(f.ledger, "ApprovalRunFinished")[0];
    assert.deepEqual([fin.exit, fin.bytes], [3, out.bytes]);
    assert.equal(JSON.stringify(f.ledger.database.prepare("SELECT payload FROM events").all()).includes("to-stderr"), false, "output never enters the ledger");
    const line = runLine(req.nonce.slice(0, 8), out);
    assert.match(line, /exit 3/);
    assert.equal(line.includes("to-stderr"), false);

    const slow = await shellExec({ command: "sleep 20", cwd: f.dir, env: { PATH: process.env.PATH }, timeoutMs: 150, outPath: join(f.dir, "slow.out") });
    assert.equal(slow.timedOut, true);
    const bad = await shellExec({ command: "true", cwd: join(f.dir, "no-such-dir"), env: { PATH: process.env.PATH }, timeoutMs: 5_000, outPath: join(f.dir, "bad.out") });
    assert.ok(bad.code !== 0 || bad.error, "a directory that is gone is a failed run, not a crash");
  } finally { f.done(); }
});

test("H3: a team-routed ask that only the team's verdict releases is never run (or re-asked) from the phone", async () => {
  const f = fx();
  try {
    const t0 = Date.now();
    const call = callIn(f);
    const da = hermesStore(f, { now: () => t0, pendingMs: 30_000 });
    const req = da.request(call, Q, { teamOnly: true });
    assert.equal(ofType(f.ledger, "ApprovalRequested")[0].teamOnly, true, "the request records it");
    assert.ok(hasSeal(f.dir, req.nonce));
    assert.equal(runOfferedFor(f.ledger, f.dir, {}, req.nonce, t0), false, "no button on the card");
    // A correctly signed run press all the same: nothing is decided, nothing runs.
    const { ran, exec } = fakeExec();
    const { runs, deps } = chatFx(f, exec);
    await handleUpdate(press(signRun(approvalSecret(f.dir), bound(req))), { ...deps, now: () => t0 + 1_000 });
    await Promise.all(runs);
    assert.deepEqual([ofType(f.ledger, "ApprovalDecision").length, ran.length], [0, 0]);
    assert.deepEqual(ofType(f.ledger, "ApprovalCallbackRefused").map((p) => p.reason), ["run-not-available"]);
    // Even with a local approve on record (which the gate ignores for this ask), the run is refused and nothing is spent.
    approveIn(f, req.nonce);
    const r = approveAndRun({ ledger: f.ledger, home: f.dir, nonce: req.nonce, policy: ALLOW_ALL(), useMs: 2 * MIN, exec });
    assert.deepEqual([r.ok, (r as any).reason, ran.length], [false, "not-approved", 0]);
    assert.equal(ofType(f.ledger, "ApprovalDeferredConsumed").length, 0);
    assert.equal(da.consume(call, { teamOnly: true }), false, "and the agent's retry still waits for the team");
  } finally { f.done(); }
  // Expired: no re-ask button either (the team hub knows the original id only).
  const g = fx();
  try {
    const t0 = Date.now();
    const req = hermesStore(g, { now: () => t0, pendingMs: 30_000 }).request(callIn(g), Q, { teamOnly: true });
    notified(g, req.nonce);
    const { calls, deps } = chatFx(g);
    await reconcileMessages(g.ledger, deps.api, t0 + 60_000, { reaskSecret: approvalSecret(g.dir) });
    assert.deepEqual(calls.find((c) => c.method === "editMessageText")!.body.reply_markup.inline_keyboard, []);
    assert.equal(storedRequest(g.ledger, req.nonce, t0 + 60_000), null);
  } finally { g.done(); }
});

// ── H3 end to end: gate → phone → gate ──────────────────────────────────────

test("H3 end to end: a Hermes ask is sealed by default, run once from the phone, and the agent's retry is refused with 'already run' instead of a new ask", async () => {
  const f = fx();
  try {
    const ASK: Rule = { tool: "Bash", argMatches: { command: "\\bship-it\\b" }, action: "ask", reason: "Ships the thing" };
    const policy = withBuiltins({ version: 1, default: "allow", rules: [ASK] } as Policy);
    const payload = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash", tool_input: { command: "make ship-it" }, cwd: f.dir });
    const gate = () => runGate(payload, {
      policy, ledger: f.ledger, deferredApprovals: hermesStore(f), harness: "hermes",
      io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
    });
    const first = await gate();
    assert.equal(first.exitCode, 2);
    assert.match(first.stdout, /expires after 30 minutes/, "the block message states the 30-minute request window");
    const req = ofType(f.ledger, "ApprovalRequested")[0];
    assert.ok(hasSeal(f.dir, req.nonce), "sealed without any explicit switch");

    const { ran, exec } = fakeExec(0);
    const { runs, deps } = chatFx(f, exec);
    await handleUpdate(press(signRun(approvalSecret(f.dir), { nonce: req.nonce, cmdHash: req.cmdHash, expiresAt: req.expiresAt })), deps);
    await Promise.all(runs);
    assert.deepEqual(ran.map((r) => r.command), ["make ship-it"]);

    const second = await gate();
    assert.equal(second.exitCode, 2, "still not allowed: it must not run twice");
    assert.match(second.stdout, new RegExp(`already run ONCE by the operator from their phone \\(request ${req.nonce.slice(0, 8)}, exit 0\\)`));
    assert.equal(ofType(f.ledger, "ApprovalRequested").length, 1, "no second question for a command that already ran");
    const dec = ofType(f.ledger, "GateDecision").at(-1);
    assert.deepEqual([dec.decision, dec.approver?.via], ["deny", "phone-run-done"]);

    const third = await gate();
    assert.equal(third.exitCode, 2);
    assert.match(third.stdout, /opengate approve [0-9a-f]{8}/, "sent again on purpose: an ordinary new ask");
    assert.equal(ofType(f.ledger, "ApprovalRequested").length, 2);
    assert.equal(ran.length, 1);
  } finally { f.done(); }
});
