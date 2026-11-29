import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { setupTelegram } from "./telegram-setup.ts";

const TOKEN = "123456789:" + "A".repeat(35);
function fakeTelegram(opts: { tokenOk?: boolean; queued?: number; messageAfterPolls?: number } = {}) {
  let polls = 0; const sent: string[] = [];
  const f = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as { offset?: number };
    const reply = (result: unknown, ok = true) => new Response(JSON.stringify(ok ? { ok, result } : { ok, description: "Unauthorized" }));
    if (method === "getMe") return opts.tokenOk === false ? reply(null, false) : reply({ username: "gg_test_bot" });
    if (method === "sendMessage") { sent.push(String(init?.body)); return reply({}); }
    if (method === "getUpdates") {
      if (body.offset === undefined) return reply(Array.from({ length: opts.queued ?? 0 }, (_, i) => ({ update_id: 10 + i, message: { chat: { id: 999, first_name: "Old" } } })));
      polls++;
      if (polls >= (opts.messageAfterPolls ?? 1)) return reply([{ update_id: 50, message: { chat: { id: 4242, first_name: "Alice" } } }]);
      return reply([]);
    }
    return reply(null, false);
  };
  return { f, sent };
}

test("setup checks the token, ignores queued messages, stores both values and confirms in the chat", async () => {
  const stored = new Map<string, string>(); const t = fakeTelegram({ queued: 2, messageAfterPolls: 2 });
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), "og-tg-")), "ledger.db"));
  const r = await setupTelegram(TOKEN, { fetch: t.f, store: (k, v) => stored.set(k, v), pollMs: 5, waitMs: 2000, say: () => {} }, l);
  assert.deepEqual(r, { ok: true, bot: "gg_test_bot", chatName: "Alice" });
  assert.equal(stored.get("OPENGATE_TG_TOKEN"), TOKEN);
  assert.equal(stored.get("OPENGATE_TG_CHAT"), "4242", "the old queued chat (999) must not be picked");
  assert.equal(t.sent.length, 1);
  const receipt = l.scanAll().find((e) => e.eventType === "TelegramConfigured")!;
  assert.doesNotMatch(receipt.payload ?? "", /4242|AAAAAAAAAA/, "neither the chat id nor the token reaches the ledger");
  l.close();
});

test("a malformed or refused token, or silence, stores nothing", async () => {
  const stored = new Map<string, string>();
  assert.equal((await setupTelegram("not-a-token", { store: (k, v) => stored.set(k, v), say: () => {} })).ok, false);
  assert.equal((await setupTelegram(TOKEN, { fetch: fakeTelegram({ tokenOk: false }).f, store: (k, v) => stored.set(k, v), say: () => {} })).ok, false);
  const silent = await setupTelegram(TOKEN, { fetch: fakeTelegram({ messageAfterPolls: 1e9 }).f, store: (k, v) => stored.set(k, v), pollMs: 5, waitMs: 60, say: () => {} });
  assert.equal(silent.ok, false);
  assert.equal(stored.size, 0);
});
