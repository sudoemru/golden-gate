/**
 * Telegram approval button, end to end, against a FAKE Bot API on 127.0.0.1 (no real network, no real token):
 *
 *   Hermes asks → the gate answers at once and sends the phone a message with Approve / Deny
 *   → the operator's press arrives as a signed callback → the chat loop records the decision
 *   → the IDENTICAL retry passes once.
 *
 * And what must NOT work: a replayed press, a press from another chat, a press signed for another ask, a
 * forged signature, a press after the ask is gone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { withBuiltins, type Policy } from "./policy.ts";
import { DeferredApprovals, deferredWindowsFor } from "./deferred-approval.ts";
import { notifyApproval } from "./approval-notify.ts";
import { botApi, runChat, type Update } from "./telegram-chat.ts";
import { rmTree } from "./fs.testkit.ts";

type Hit = { method: string; body: Record<string, any> };
const CHAT = "4242";
const TOKEN = "123:FAKE";

/** A Bot API that records every call and serves queued updates to getUpdates. */
async function fakeTelegram() {
  const hits: Hit[] = [];
  let queue: Update[] = [];
  let nextMessage = 500;
  let nextUpdate = 1;
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const method = (req.url ?? "").split("/").pop() ?? "";
      const body = raw ? JSON.parse(raw) : {};
      hits.push({ method, body });
      const ok = (result: unknown): void => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, result })); };
      if (!(req.url ?? "").includes(`/bot${TOKEN}/`)) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" })); return; }
      if (method === "getUpdates") {
        const offset = Number(body.offset ?? 0);
        queue = queue.filter((u) => u.update_id >= offset);
        return ok(queue);
      }
      if (method === "sendMessage") return ok({ message_id: nextMessage++ });
      return ok(true);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    hits, apiBase,
    sent: () => hits.filter((h) => h.method === "sendMessage"),
    /** Queue a button press, as Telegram would deliver it. */
    press: (data: string, o: { chat?: string; from?: number; messageId?: number } = {}): void => {
      queue.push({ update_id: nextUpdate++, callback_query: { id: `cq${nextUpdate}`, data, from: { id: o.from ?? 7, first_name: "Emre" }, message: { chat: { id: Number(o.chat ?? CHAT) }, message_id: o.messageId ?? 500 } } } as Update);
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

const ASK = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" };
const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK] });
const raw = (command: string) => JSON.stringify({ session_id: "h1", cwd: "/work/p", tool_name: "Bash", tool_input: { command } });
const idOf = (stdout: string): string => stdout.match(/opengate approve ([0-9a-f]{8})/)![1]!;
const MIN = 60_000;
const pl = (e: { payload: string | null }): any => JSON.parse(e.payload ?? "{}");

async function rig(ttl = "10m") {
  const dir = mkdtempSync(join(tmpdir(), "og-tgbtn-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const tg = await fakeTelegram();
  let skew = 0;
  const windows = deferredWindowsFor({ approvals: { ttl } }, {});
  const store = new DeferredApprovals(ledger, { ...windows, now: () => Date.now() + skew });
  const env = { token: TOKEN, chat: CHAT, apiBase: tg.apiBase };
  const gate = (command: string) => runGate(raw(command), {
    policy, ledger, deferredApprovals: store, harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000,
    deferredNotify: { wantLink: false, send: (n) => notifyApproval(n, { env, ledger, home: dir, inboxLive: true }) },
  });
  /** One pass of the chat loop (`opengate telegram chat`) over what the fake has queued. */
  const loop = () => runChat({ ledger, store: new MemoryStore(ledger), api: botApi(TOKEN, tg.apiBase, fetch, dir), chat: CHAT, home: dir, once: true });
  /** The Approve / Deny callback_data of the n-th message the phone received. */
  const buttons = (n: number) => {
    const row = tg.sent()[n]!.body.reply_markup.inline_keyboard[0] as Array<{ text: string; callback_data: string }>;
    return { approve: row.find((b) => b.text === "Approve")!.callback_data, deny: row.find((b) => b.text === "Deny")!.callback_data, row };
  };
  const decisions = () => ledger.scanAll().filter((e) => e.eventType === "ApprovalDecision").map(pl);
  const refusals = () => ledger.scanAll().filter((e) => e.eventType === "ApprovalCallbackRefused").map((e) => pl(e).reason as string);
  return { dir, ledger, tg, gate, loop, buttons, decisions, refusals, advance: (ms: number) => { skew += ms; }, done: async () => { await tg.close(); ledger.close(); rmTree(dir); } };
}

test("ask → message with Approve/Deny → signed press → the identical retry passes, once", async () => {
  const r = await rig();
  try {
    const first = await r.gate("make deploy");
    assert.equal(first.exitCode, 2, "the gate never waits: it blocks at once");
    const id = idOf(first.stdout);
    assert.match(first.stdout, /also sent to the operator's phone/);
    assert.match(first.stdout, /within 10 minutes/);

    assert.equal(r.tg.sent().length, 1);
    const msg = r.tg.sent()[0]!.body;
    assert.equal(msg.chat_id, CHAT);
    assert.match(msg.text, new RegExp(`opengate approve ${id}`), "the terminal command stays in the text as the fallback");
    const b = r.buttons(0);
    assert.deepEqual(b.row.map((x) => x.text), ["Approve", "Deny"]);
    assert.ok(Buffer.byteLength(b.approve) <= 64, "fits Telegram's callback_data limit");

    // the agent retries before anyone pressed anything: same id, no second message
    assert.equal(idOf((await r.gate("make deploy")).stdout), id);
    assert.equal(r.tg.sent().length, 1, "a retry does not spam the phone");

    r.tg.press(b.approve);
    assert.equal(await r.loop(), 1);
    assert.deepEqual(r.decisions().map((d) => [d.decision, d.via]), [["approve", "telegram"]]);
    assert.ok(r.tg.hits.some((h) => h.method === "answerCallbackQuery" && /Approved/.test(h.body.text)));
    const edit = r.tg.hits.find((h) => h.method === "editMessageText")!;
    assert.match(edit.body.text, /Approved/);
    assert.deepEqual(edit.body.reply_markup.inline_keyboard, [], "buttons are gone once answered");

    const pass = await r.gate("make deploy");
    assert.equal(pass.exitCode, 0);
    assert.equal(pass.stdout, "");
    const spent = await r.gate("make deploy");
    assert.equal(spent.exitCode, 2, "single use");
    assert.notEqual(idOf(spent.stdout), id, "a spent approval is not reused: a fresh ask");
  } finally { await r.done(); }
});

test("a press nobody may make decides nothing: another chat, a forged signature, a press signed for another ask, a replay", async () => {
  const r = await rig();
  try {
    const a = idOf((await r.gate("make deploy")).stdout);
    const b = idOf((await r.gate("make deploy --prod")).stdout);
    assert.notEqual(a, b);
    const btnA = r.buttons(0), btnB = r.buttons(1);

    r.tg.press(btnA.approve, { chat: "999" });                                  // foreign chat
    r.tg.press(btnA.approve.slice(0, -3) + "000");                              // forged MAC
    r.tg.press(btnA.approve.replace(a, b));                                     // A's signature carried to B's nonce
    r.tg.press("og2:" + "0".repeat(20));                                        // garbage
    await r.loop();
    assert.deepEqual(r.decisions(), [], "nothing was decided");
    const why = r.refusals();
    assert.ok(why.includes("wrong-chat"), String(why));
    assert.ok(why.length >= 4, `every refused press leaves a receipt: ${why}`);
    assert.equal((await r.gate("make deploy")).exitCode, 2);
    assert.equal((await r.gate("make deploy --prod")).exitCode, 2);

    // the real A press approves A and only A
    r.tg.press(btnA.approve);
    await r.loop();
    assert.equal(r.decisions().length, 1);
    assert.equal((await r.gate("make deploy --prod")).exitCode, 2, "B is untouched by A's approval");
    assert.equal((await r.gate("make deploy")).exitCode, 0, "A passes");

    // replay of A's press, and B's Deny arriving afterwards
    r.tg.press(btnA.approve);
    r.tg.press(btnA.deny);
    r.tg.press(btnB.deny);
    await r.loop();
    assert.deepEqual(r.decisions().map((d) => d.decision), ["approve", "deny"], "A decided once; B denied once; the replay and the late Deny of A changed nothing");
    assert.ok(r.refusals().includes("unknown"), "a press for an answered ask is refused as no-longer-waiting");
    assert.equal((await r.gate("make deploy --prod")).exitCode, 2, "denied stays blocked");
  } finally { await r.done(); }
});

test("the ttl governs the button too: 9 minutes after the press the retry still passes, 11 is too late", async () => {
  const r = await rig("10m");
  try {
    await r.gate("make deploy");
    r.tg.press(r.buttons(0).approve);
    await r.loop();
    r.advance(9 * MIN);
    assert.equal((await r.gate("make deploy")).exitCode, 0);
  } finally { await r.done(); }
  const late = await rig("10m");
  try {
    await late.gate("make deploy");
    late.tg.press(late.buttons(0).approve);
    await late.loop();
    late.advance(11 * MIN);
    assert.equal((await late.gate("make deploy")).exitCode, 2);
  } finally { await late.done(); }
});

test("a press after the ask ran out is refused and its keyboard is stripped", async () => {
  const r = await rig("2m");
  try {
    await r.gate("make deploy");
    const b = r.buttons(0);
    // the fake clock is the ledger's real one: expire the ask by filing the request in the past is not possible,
    // so use the chat loop's own clock (deps.now) via a direct call
    const { handleUpdate } = await import("./telegram-chat.ts");
    const upd = { update_id: 1, callback_query: { id: "late", data: b.approve, from: { id: 7 }, message: { chat: { id: Number(CHAT) }, message_id: 500 } } } as Update;
    await handleUpdate(upd, { ledger: r.ledger, store: new MemoryStore(r.ledger), api: botApi(TOKEN, r.tg.apiBase, fetch, r.dir), chat: CHAT, home: r.dir, now: () => Date.now() + 11 * MIN });
    assert.deepEqual(r.decisions(), []);
    assert.ok(r.refusals().some((x) => x === "expired" || x === "unknown"), String(r.refusals()));
    assert.ok(r.tg.hits.some((h) => h.method === "editMessageReplyMarkup"));
  } finally { await r.done(); }
});
