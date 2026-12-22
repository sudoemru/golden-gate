import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalChats, telegramApprover } from "./approver-telegram.ts";
import { channelsFromEnv, discordChannel, slackChannel, webhookUrlOk } from "./approval-channels.ts";
import { Ledger } from "./ledger.ts";
import { handleUpdate } from "./telegram-chat.ts";
import { MemoryStore } from "./memory.ts";

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const tmp = () => mkdtempSync(join(tmpdir(), "og-second-"));
const question = { toolName: "Bash", summary: "Bash: rm -rf build/", reason: "Recursive force delete" };

/** A Bot API with two chats: records every call, hands out message ids per chat, serves scripted callback presses. */
function fakeBot(press: (b: { yes: string; no: string }) => Array<{ chat: number; data: string; id?: number }> = () => []) {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let queue: unknown[] | null = null;
  let mid = 100;
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = url.split("/").pop()!;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, body });
    if (method === "sendMessage") return json({ ok: true, result: { message_id: mid++ } });
    if (method === "getUpdates") {
      if (!queue) {
        const sent = calls.find((c) => c.method === "sendMessage")!;
        const row = (sent.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
        queue = press({ yes: row[0]!.callback_data, no: row[1]!.callback_data }).map((p, i) => ({ update_id: 10 + i, callback_query: { id: `cq${i}`, from: { id: 5, first_name: "Partner" }, message: { chat: { id: p.chat }, message_id: p.id ?? 0 }, data: p.data } }));
      }
      const out = queue.splice(0);
      return json({ ok: true, result: out });
    }
    return json({ ok: true, result: true });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, sent: () => calls.filter((c) => c.method === "sendMessage"), edits: () => calls.filter((c) => c.method === "editMessageText") };
}

test("approvalChats: primary first, the second only if different and set", () => {
  assert.deepEqual(approvalChats({ chat: "1" }), [{ id: "1", label: "primary" }]);
  assert.deepEqual(approvalChats({ chat: "1", chat2: "2" }), [{ id: "1", label: "primary" }, { id: "2", label: "second" }]);
  assert.deepEqual(approvalChats({ chat: "1", chat2: "1" }), [{ id: "1", label: "primary" }]);
  assert.deepEqual(approvalChats({ chat: "1", chat2: " " }), [{ id: "1", label: "primary" }]);
});

test("direct mode: both chats get the message; the SECOND chat can answer; the first message is closed; the answer is receipted", async () => {
  const home = tmp();
  const bot = fakeBot((b) => [{ chat: 222, data: b.yes }]);
  const r = await telegramApprover({ token: "T", chat: "111", chat2: "222" }, { fetch: bot.fetch, deadlineMs: 2000, pollMs: 5, home }).ask(question);
  assert.equal(r.approved, true);
  assert.match(r.detail, /second chat/);
  assert.deepEqual(bot.sent().map((c) => c.body.chat_id), ["111", "222"]);
  assert.deepEqual(bot.edits().map((c) => c.body.chat_id).sort(), ["111", "222"], "no stale buttons are left anywhere");
  const l = new Ledger(join(home, "ledger.db"));
  const dec = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalDecision'").all() as Array<{ payload: string }>;
  l.close();
  assert.equal(dec.length, 1);
  assert.deepEqual({ ...JSON.parse(dec[0]!.payload), nonce: "x" }, { nonce: "x", decision: "approve", via: "telegram", chat: "second", from: 5, requested_by: null, approved_by: "telegram:second", self: false });
});

test("direct mode: a chat that is not one of ours cannot answer; silence is a deny and both messages expire", async () => {
  const home = tmp();
  const bot = fakeBot((b) => [{ chat: 999, data: b.yes }]);
  const r = await telegramApprover({ token: "T", chat: "111", chat2: "222" }, { fetch: bot.fetch, deadlineMs: 150, pollMs: 5, home }).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "timeout");
  assert.equal(bot.edits().length, 2);
});

test("direct mode: another surface (the live panel) answering first wins, and the Telegram messages are closed", async () => {
  const home = tmp();
  const dbPath = join(home, "ledger.db");
  const bot = fakeBot();
  const ask = telegramApprover({ token: "T", chat: "111", chat2: "222" }, { fetch: bot.fetch, deadlineMs: 3000, pollMs: 10, home }).ask(question);
  // the "panel" answers through the ledger once the request is there
  const l = new Ledger(dbPath);
  let nonce = "";
  for (let i = 0; i < 100 && !nonce; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const row = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalRequested'").get() as { payload: string } | undefined;
    if (row) nonce = JSON.parse(row.payload).nonce;
  }
  assert.ok(nonce, "the request is visible in the ledger so a panel can answer it");
  l.append({ agent: "opengate", sessionId: "live-approval", eventType: "ApprovalDecision", payload: { nonce, decision: "deny", via: "live" } });
  l.close();
  const r = await ask;
  assert.equal(r.approved, false);
  assert.equal(r.via, "panel");
  assert.match(r.detail, /denied in the panel/);
  assert.equal(bot.edits().length, 2);
});

test("a failing second chat never blocks the first; it is receipted", async () => {
  const home = tmp();
  const sentTo: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    const method = url.split("/").pop()!;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    if (method === "sendMessage") {
      if (body.chat_id === "222") return json({ ok: false, description: "bot was blocked by the user" }, 403);
      sentTo.push(String(body.chat_id));
      return json({ ok: true, result: { message_id: 7 } });
    }
    if (method === "getUpdates") {
      const kb = (JSON.parse(String(init!.body)) as Record<string, unknown>);
      void kb;
      return json({ ok: true, result: [] });
    }
    return json({ ok: true, result: true });
  }) as typeof globalThis.fetch;
  const r = await telegramApprover({ token: "T", chat: "111", chat2: "222" }, { fetch: f, deadlineMs: 120, pollMs: 5, home }).ask(question);
  assert.deepEqual(sentTo, ["111"]);
  assert.equal(r.via, "timeout");
  const l = new Ledger(join(home, "ledger.db"));
  const failed = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalChannelFailed'").all() as Array<{ payload: string }>;
  l.close();
  assert.equal(failed.length, 1);
  assert.equal(JSON.parse(failed[0]!.payload).channel, "telegram:second");
});

test("chat loop: a signed press from the second chat decides; from a stranger it does not; the receipt names the chat", async () => {
  const home = tmp();
  const dbPath = join(home, "ledger.db");
  const ledger = new Ledger(dbPath);
  const bot = fakeBot();
  // an ask in ledger-handoff mode (the loop is "live") — we only need its signed keyboard and request row
  const asking = telegramApprover({ token: "T", chat: "111", chat2: "222" }, { fetch: bot.fetch, deadlineMs: 3000, pollMs: 10, home, dbPath, inboxLive: () => true }).ask(question);
  for (let i = 0; i < 100 && bot.sent().length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  const kb = bot.sent()[1]!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> };
  const yes = kb.inline_keyboard[0]![0]!.callback_data;
  const api = (async () => ({})) as never;
  const deps = { ledger, store: new MemoryStore(ledger), api, chat: "111", chat2: "222", home };
  await handleUpdate({ update_id: 1, callback_query: { id: "c", data: yes, from: { id: 9 }, message: { chat: { id: 333 }, message_id: 1 } } }, deps);
  assert.equal((ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type='ApprovalDecision'").get() as { c: number }).c, 0, "a stranger's chat decides nothing");
  await handleUpdate({ update_id: 2, callback_query: { id: "c", data: yes, from: { id: 9 }, message: { chat: { id: 222 }, message_id: 1 } } }, deps);
  const r = await asking;
  assert.equal(r.approved, true);
  const dec = JSON.parse((ledger.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalDecision'").get() as { payload: string }).payload);
  assert.equal(dec.chat, "second");
  ledger.close();
});

// ── webhook channels ───────────────────────────────────────────────────────────────────────────────────────
test("webhook URLs: only the vendors' own https hosts", () => {
  assert.equal(webhookUrlOk("slack", "https://hooks.slack.com/services/T0/B0/xyz"), true);
  assert.equal(webhookUrlOk("slack", "http://hooks.slack.com/services/T0/B0/xyz"), false);
  assert.equal(webhookUrlOk("slack", "https://hooks.slack.com.evil.io/services/T0/B0/xyz"), false);
  assert.equal(webhookUrlOk("slack", "https://169.254.169.254/services/x"), false);
  assert.equal(webhookUrlOk("slack", "https://user:pw@hooks.slack.com/services/x"), false);
  assert.equal(webhookUrlOk("discord", "https://discord.com/api/webhooks/123456/abcdef"), true);
  assert.equal(webhookUrlOk("discord", "https://discord.com/api/other"), false);
  assert.throws(() => slackChannel("https://example.com/x"));
});

test("slack: posts the question with the one-time link as a button; Discord posts, then edits to the outcome", async () => {
  const posts: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    posts.push({ url, method: init?.method ?? "GET", body: JSON.parse(String(init?.body ?? "{}")) });
    return json({ id: "1234567890123" });
  }) as typeof globalThis.fetch;
  const req = { nonce: "a".repeat(24), expiresAt: Date.now() + 1000, cmdHash: "h", text: "Bash: rm -rf build/\nwhy\n\nApprove this call?", linkUrl: "https://gate.example/a/abc" };
  const sl = slackChannel("https://hooks.slack.com/services/T0/B0/xyz", f);
  assert.deepEqual(await sl.send(req), { channel: "slack" });
  assert.match(JSON.stringify(posts[0]!.body), /Open to answer/);
  assert.match(JSON.stringify(posts[0]!.body), /gate\.example\/a\/abc/);
  const dc = discordChannel("https://discord.com/api/webhooks/1234567/tok", f);
  const h = await dc.send(req);
  assert.deepEqual(h, { channel: "discord", ref: "1234567890123" });
  assert.match(posts[1]!.url, /\?wait=true$/);
  assert.deepEqual((posts[1]!.body.allowed_mentions as { parse: string[] }).parse, [], "no @everyone from a command line");
  await dc.close(h!, { status: "approve", via: "web" });
  assert.equal(posts[2]!.method, "PATCH");
  assert.match(String(posts[2]!.body.content), /Approved/);
  // without a public URL the message points at the terminal instead
  await sl.send({ ...req, linkUrl: "" });
  assert.match(JSON.stringify(posts[3]!.body), /opengate approve aaaaaaaa/);
});

test("channelsFromEnv: reads the two env names, reports a bad URL instead of throwing", () => {
  const ok = channelsFromEnv({ OPENGATE_SLACK_WEBHOOK: "https://hooks.slack.com/services/T0/B0/xyz" }, { backend: undefined } as never);
  assert.deepEqual(ok.channels.map((c) => c.id), ["slack"]);
  const bad = channelsFromEnv({ OPENGATE_DISCORD_WEBHOOK: "https://evil.example/hook" }, { backend: undefined } as never);
  assert.equal(bad.channels.length, 0);
  assert.match(bad.problems[0]!, /OPENGATE_DISCORD_WEBHOOK/);
});

test("ledger mode: extra channels get the link; a channel failure is receipted; the answer still comes from the ledger", async () => {
  const home = tmp();
  const dbPath = join(home, "ledger.db");
  const bot = fakeBot();
  const sentReq: string[] = [];
  const good = { id: "slack", send: async (r: { linkUrl?: string }) => { sentReq.push(r.linkUrl ?? ""); return { channel: "slack" }; }, close: async () => {} };
  const bad = { id: "discord", send: async () => { throw new Error("webhook 500"); }, close: async () => {} };
  const asking = telegramApprover({ token: "T", chat: "111" }, { fetch: bot.fetch, deadlineMs: 3000, pollMs: 10, home, dbPath, publicUrl: "https://gate.example", channels: [good, bad] }).ask(question);
  const l = new Ledger(dbPath);
  let nonce = "";
  for (let i = 0; i < 100 && !nonce; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const row = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalRequested'").get() as { payload: string } | undefined;
    if (row && sentReq.length) nonce = JSON.parse(row.payload).nonce;
  }
  l.append({ agent: "opengate", sessionId: "web-approval", eventType: "ApprovalDecision", payload: { nonce, decision: "approve", via: "web" } });
  const r = await asking;
  assert.equal(r.approved, true);
  assert.equal(r.via, "web");
  assert.match(sentReq[0]!, /^https:\/\/gate\.example\/a\/[0-9a-f]{32}$/);
  const failed = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalChannelFailed'").all() as Array<{ payload: string }>;
  const sent = l.database.prepare("SELECT payload FROM events WHERE event_type='ApprovalChannelSent'").all() as Array<{ payload: string }>;
  l.close();
  assert.equal(JSON.parse(failed[0]!.payload).channel, "discord");
  assert.equal(JSON.parse(sent[0]!.payload).channel, "slack");
});
