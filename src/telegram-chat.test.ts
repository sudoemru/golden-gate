import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { answer, handleUpdate, pendingAll, route, runChat, type Api } from "./telegram-chat.ts";
import { approvalSecret, signCallback } from "./approval-sign.ts";
import { telegramApprover } from "./approver-telegram.ts";
import { awayState } from "./away.ts";
import { rmTree } from "./fs.testkit.ts";

const CHAT = "4242";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-tgchat-"));
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { sent.push({ method, body }); return [] as T; };
  const deps = { ledger, store: new MemoryStore(ledger), api, chat: CHAT, home: dir };
  return { dir, dbPath, ledger, sent, deps, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("plain Turkish, plain English and slash commands all route; anything else is a question", () => {
  assert.equal(route("bugün ne oldu").kind, "today");
  assert.equal(route("Ne oldu?").kind, "today");
  assert.deepEqual(route("/today 72"), { kind: "today", arg: "72" });
  assert.deepEqual(route("neden git push"), { kind: "why", arg: "git push" });
  assert.deepEqual(route("/why #123"), { kind: "why", arg: "#123" });
  assert.equal(route("bekleyen").kind, "pending");
  assert.equal(route("işler").kind, "todo");
  assert.deepEqual(route("uzaktayım 2h"), { kind: "away", arg: "2h" });
  assert.equal(route("döndüm").kind, "back");
  assert.equal(route("/away off").kind, "back");
  assert.deepEqual(route("hangi node sürümü gerekiyor?"), { kind: "recall", arg: "hangi node sürümü gerekiyor?" });
});

test("'neden' answers with the gate's own reason for a refusal, and finds it by a word", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", policy_action: "ask", reason: "Force push — refused: mode 'auto'", summary: "Bash: git push --force origin main" } });
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", policy_action: "allow", reason: "no rule matched", summary: "Bash: ls" } });
  const r = answer("neden push", f.deps);
  assert.match(r.reply, /DENY — Bash: git push --force origin main\n  Force push — refused/);
  assert.doesNotMatch(r.reply, /Bash: ls/, "plain allows are not refusals");
  assert.match(answer("neden kubernetes", f.deps).reply, /No refusal or ask in the last 7 days mentioning "kubernetes"/);
  f.cleanup();
});

test("away mode switches from the phone, with receipts", () => {
  const f = fixture();
  assert.match(answer("uzaktayım 45m", f.deps).reply, /Away mode ON until/);
  assert.equal(awayState(f.dir).on, true);
  assert.match(answer("döndüm", f.deps).reply, /Welcome back/);
  assert.equal(awayState(f.dir).on, false);
  assert.deepEqual(f.ledger.scanAll().map((e) => e.eventType), ["AwayOn", "AwayOff"]);
  f.cleanup();
});

test("a message from the operator's chat is answered and receipted; any other chat gets nothing back", async () => {
  const f = fixture();
  await handleUpdate({ update_id: 1, message: { chat: { id: 4242 }, text: "yardım" } }, f.deps);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.body.chat_id, CHAT);
  assert.match(String(f.sent[0]!.body.text), /every answer comes from the ledger/);
  await handleUpdate({ update_id: 2, message: { chat: { id: 999 }, text: "bugün ne oldu" } }, f.deps);
  assert.equal(f.sent.length, 1, "no reply to a stranger — a reply would confirm the bot is live");
  const types = f.ledger.scanAll().map((e) => e.eventType);
  assert.deepEqual(types, ["ChatAnswered", "ChatRefused"]);
  f.cleanup();
});

test("a question with no fact falls back to what the ledger mentions, and leaves a Recall receipt via telegram", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "UserPromptSubmit", payload: { prompt: "deploy the examplecart voucher page" } });
  const r = answer("voucher", f.deps);
  assert.equal(r.kind, "recall");
  const receipt = f.ledger.scanAll().find((e) => e.eventType === "Recall")!;
  assert.equal(JSON.parse(receipt.payload!).via, "telegram");
  f.cleanup();
});

test("with the chat loop listening, the gate's approver sends, never polls, and gets the click back through the ledger", async () => {
  const f = fixture();
  const calls: string[] = [];
  let buttons: Array<{ callback_data: string }> = [];
  const fakeFetch = async (url: string, init?: RequestInit) => {
    const method = url.split("/").pop()!;
    calls.push(method);
    if (method === "sendMessage") buttons = JSON.parse(String(init!.body)).reply_markup.inline_keyboard[0];
    return new Response(JSON.stringify({ ok: true, result: method === "getUpdates" ? [] : {} }));
  };
  const approver = telegramApprover({ token: "t", chat: CHAT }, { fetch: fakeFetch as typeof fetch, inboxLive: () => true, dbPath: f.dbPath, deadlineMs: 5_000, pollMs: 50, home: f.dir });
  const pending = approver.ask({ toolName: "Bash", summary: "make deploy", reason: "Deploys" });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pendingAll(f.ledger).length, 1);
  await handleUpdate({ update_id: 7, callback_query: { id: "cq1", data: buttons[0]!.callback_data, message: { chat: { id: 4242 }, message_id: 55 } } }, f.deps);
  const got = await pending;
  assert.equal(got.approved, true);
  assert.equal(got.via, "telegram");
  assert.match(got.detail, /in the chat/);
  assert.ok(!calls.includes("getUpdates"), "the approver never competes with the loop for updates");
  assert.deepEqual(f.sent.map((s) => s.method), ["answerCallbackQuery", "editMessageReplyMarkup"]);
  f.cleanup();
});

test("a click for a request that is no longer waiting decides nothing", async () => {
  const f = fixture();
  await handleUpdate({ update_id: 8, callback_query: { id: "cq2", data: signCallback(approvalSecret(f.dir), { nonce: "ab".repeat(12), cmdHash: "0".repeat(64), expiresAt: Date.now() + 60_000 }, "approve"), message: { chat: { id: 4242 } } } }, f.deps);
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalDecision").length, 0);
  assert.match(String(f.sent[0]!.body.text), /No longer waiting/);
  // the old unsigned format is refused outright, with a receipt
  await handleUpdate({ update_id: 9, callback_query: { id: "cq3", data: "og:abcdef0123456789:yes", message: { chat: { id: 4242 } } } }, f.deps);
  assert.match(String(f.sent.at(-1)!.body.text), /not valid/);
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalDecision").length, 0);
  f.cleanup();
});

test("one pass of the loop handles what arrived and confirms it, so it is not answered twice", async () => {
  const f = fixture();
  const seen: Array<Record<string, unknown>> = [];
  let first = true;
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => {
    if (method === "getUpdates") {
      seen.push(body);
      if (first) { first = false; return [{ update_id: 10, message: { chat: { id: 4242 }, text: "işler" } }] as T; }
      return [] as T;
    }
    return {} as T;
  };
  const n = await runChat({ ...f.deps, api, once: true });
  assert.equal(n, 1);
  assert.equal(seen.at(-1)!.offset, 11);
  f.cleanup();
});
