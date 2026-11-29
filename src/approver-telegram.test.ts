import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalText, telegramApprover } from "./approver-telegram.ts";

const HOME = mkdtempSync(join(tmpdir(), "og-tgappr-"));

const SECRET = "sk-ant-api03-" + "T".repeat(40);
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

/**
 * A Bot API that answers from a script. The nonce is minted by the approver,
 * so the script is a function of it: the updates are built on the first poll.
 */
type Btns = { yes: string; no: string; nonce: string };
function fakeTelegram(script: (b: Btns) => unknown[][] = () => []) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let queue: unknown[][] | null = null;
  const nonce = (): Btns => {
    const sent = calls.find((c) => c.url.includes("/sendMessage"));
    const kb = sent?.body["reply_markup"] as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined;
    const row = kb?.inline_keyboard?.[0] ?? [];
    return { yes: row[0]?.callback_data ?? "", no: row[1]?.callback_data ?? "", nonce: row[0]?.callback_data.split(":")[1] ?? "" };
  };
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    if (url.includes("/sendMessage")) return json({ ok: true, result: { message_id: 7 } });
    if (url.includes("/getUpdates")) {
      queue ??= script(nonce());
      return json({ ok: true, result: queue.shift() ?? [] });
    }
    if (url.includes("/answerCallbackQuery")) return json({ ok: true });
    return json({ ok: false, description: "unknown method" }, 404);
  };
  return { fetch, calls, nonce };
}

const click = (b: Btns | string, answer: "yes" | "no", opts: { updateId?: number; chat?: number; from?: string } = {}) => ({
  update_id: opts.updateId ?? 100,
  callback_query: {
    id: "cq1",
    from: { id: 42, first_name: opts.from ?? "Alice" },
    message: { chat: { id: opts.chat ?? 123 } },
    data: typeof b === "string" ? b : b[answer],
  },
});

const ENV = { token: "T0K", chat: "123" };
const deps = (fetch: typeof globalThis.fetch) => ({ fetch, deadlineMs: 400, pollMs: 5, home: HOME });
const question = { toolName: "Bash", summary: "Bash: rm -rf build/", reason: "Recursive force delete" };

test("telegram text is byte-identical without risk and adds one redacted advisory line with risk", () => {
  const before = "Bash: Bash: rm -rf build/\nRecursive force delete\n\nApprove this call?";
  assert.equal(approvalText(question), before);
  assert.equal(approvalText({ ...question, risk: "~0.93 destructive" }), "Bash: Bash: rm -rf build/\nRecursive force delete\nJudge: ~0.93 destructive (advisory)\n\nApprove this call?");
  const secret = "sk-" + "Ab12Cd34Ef56Gh78Ij90";
  assert.doesNotMatch(approvalText({ ...question, risk: secret }), new RegExp(secret));
});

test("without a token and a chat there is nobody to ask", () => {
  const tg = fakeTelegram();
  assert.equal(telegramApprover({}, deps(tg.fetch)).available(), false);
  assert.equal(telegramApprover({ token: "T" }, deps(tg.fetch)).available(), false);
  assert.equal(telegramApprover(ENV, deps(tg.fetch)).available(), true);
});

test("an ask sends one message to the configured chat, with the reason and two buttons that share a nonce", async () => {
  const tg = fakeTelegram();
  await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  const sent = tg.calls.filter((c) => c.url.includes("/sendMessage"));
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.url, /\/botT0K\/sendMessage$/);
  assert.equal(String(sent[0]!.body["chat_id"]), "123");
  assert.match(String(sent[0]!.body["text"]), /Recursive force delete/);
  assert.match(String(sent[0]!.body["text"]), /rm -rf build/);
  const kb = (sent[0]!.body["reply_markup"] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard[0]!;
  assert.equal(kb.length, 2);
  const [a, b] = kb.map((x) => x.callback_data.split(":"));
  assert.equal(a![0], "og2");
  assert.equal(a![1], b![1], "both buttons carry the same nonce");
  assert.deepEqual([a![2], b![2]].sort(), ["n", "y"]);
  assert.ok(kb.every((x) => Buffer.byteLength(x.callback_data) <= 64), "Telegram's 64-byte callback_data limit");
});

test("a yes from the right chat approves, and says who", async () => {
  const tg = fakeTelegram((n) => [[], [click(n, "yes")]]);
  const r = await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  assert.equal(r.approved, true);
  assert.equal(r.via, "telegram");
  assert.match(r.detail, /Alice/);
});

test("a no from the right chat denies", async () => {
  const tg = fakeTelegram((n) => [[click(n, "no")]]);
  const r = await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "telegram");
});

test("a click carrying somebody else's nonce is ignored, and silence is a deny", async () => {
  // Fail-closed: no answer inside the deadline is a deny, not an allow.
  const tg = fakeTelegram(() => [[click("not-ours", "yes")]]);
  const r = await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "timeout");
});

test("a yes from a different chat cannot approve", async () => {
  // The chat id is the authorisation. A bot in a group someone else joined
  // must not let that someone approve a deletion on the operator's machine.
  const tg = fakeTelegram((n) => [[click(n, "yes", { chat: 999 })]]);
  const r = await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "timeout");
});

test("a network error is a deny, and says so", async () => {
  const boom = async (): Promise<Response> => { throw new Error("ECONNRESET"); };
  const r = await telegramApprover(ENV, deps(boom)).ask(question);
  assert.equal(r.approved, false);
  assert.equal(r.via, "error");
  assert.match(r.detail, /ECONNRESET/);
});

test("a secret in the summary never leaves the machine", async () => {
  const tg = fakeTelegram();
  await telegramApprover(ENV, deps(tg.fetch)).ask({ ...question, summary: `Bash: curl -H 'Authorization: Bearer ${SECRET}'` });
  for (const c of tg.calls) assert.doesNotMatch(JSON.stringify(c.body), /sk-ant-api03-T/, c.url);
});

test("consumed updates are not read twice — the offset advances", async () => {
  const tg = fakeTelegram((n) => [[click("stale", "yes", { updateId: 50 })], [click(n, "yes", { updateId: 51 })]]);
  await telegramApprover(ENV, deps(tg.fetch)).ask(question);
  const polls = tg.calls.filter((c) => c.url.includes("/getUpdates")).map((c) => Number(c.body["offset"] ?? 0));
  assert.ok(polls.length >= 2);
  assert.ok(polls[1]! >= 51, `second poll must start after update 50, got offset ${polls[1]}`);
});

test("getUpdates 409 (another poller owns the bot token) fails fast with advice, not after the deadline", async () => {
  const f = async (url: string): Promise<Response> => url.includes("/getUpdates")
    ? json({ ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" }, 409)
    : json({ ok: true, result: { message_id: 1 } });
  const t0 = Date.now();
  const r = await telegramApprover(ENV, { fetch: f as typeof globalThis.fetch, deadlineMs: 30_000, pollMs: 5, home: HOME }).ask(question);
  assert.ok(Date.now() - t0 < 2_000, "did not wait out the deadline");
  assert.equal(r.approved, false);
  assert.equal(r.via, "error");
  assert.match(r.detail, /409/);
  assert.match(r.detail, /dedicated bot/, "suggests a dedicated bot token");
});
