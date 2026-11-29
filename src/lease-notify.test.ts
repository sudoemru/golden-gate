// Lease notice must find the same Telegram settings the approval listener has. No network, no real HOME, no real keychain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifyLease, resolveTelegramSettings } from "./lease-notify.ts";

for (const k of Object.keys(process.env)) if (k.startsWith("OPENGATE_TG_")) delete process.env[k];

const noVault = { platform: "linux" as const, hasBinary: () => false };
const fakeHome = (envText: string, unit?: string): string => {
  const h = mkdtempSync(join(tmpdir(), "lease-notify-"));
  mkdirSync(join(h, ".hermes"), { recursive: true });
  writeFileSync(join(h, ".hermes", ".env"), envText);
  if (unit) { mkdirSync(join(h, ".config", "systemd", "user"), { recursive: true }); writeFileSync(join(h, ".config", "systemd", "user", "opengate-telegram.service"), unit); }
  return h;
};
const okFetch = (calls: { url: string; body: string }[]) => async (url: string, init?: RequestInit) => {
  calls.push({ url, body: String(init?.body) });
  return new Response(JSON.stringify({ ok: true, result: {} }));
};

test("env file the unit loads is used when the terminal has no OPENGATE_TG_*", async () => {
  const userHome = fakeHome('OTHER=1\nOPENGATE_TG_TOKEN="faketok"\nOPENGATE_TG_CHAT=42\n');
  const calls: { url: string; body: string }[] = [];
  const r = await notifyLease("hello", { processEnv: {}, vault: noVault, userHome, fetch: okFetch(calls) });
  assert.equal(r.sent, 1);
  assert.match(calls[0]!.url, /\/botfaketok\/sendMessage$/);
  assert.equal(JSON.parse(calls[0]!.body).chat_id, "42");
  assert.ok(!JSON.stringify(r).includes("faketok"));
});

test("process env wins over the file; EnvironmentFile= from the unit is followed", () => {
  const other = mkdtempSync(join(tmpdir(), "lease-notify-ef-"));
  writeFileSync(join(other, "tg.env"), "OPENGATE_TG_TOKEN=fromunit\nOPENGATE_TG_CHAT=7\n");
  const userHome = fakeHome("OPENGATE_TG_TOKEN=fromhermes\n", `[Service]\nEnvironmentFile=${join(other, "tg.env")}\n`);
  const a = resolveTelegramSettings({ processEnv: { OPENGATE_TG_TOKEN: "fromenv", OPENGATE_TG_CHAT: "1" }, vault: noVault, userHome });
  assert.deepEqual([a.token, a.chat], ["fromenv", "1"]);
  const b = resolveTelegramSettings({ processEnv: {}, vault: noVault, userHome });
  assert.deepEqual([b.token, b.chat], ["fromhermes", "7"]); // Hermes .env is read after the unit's file; chat only in the unit's
});

test("smart-quote / placeholder lines are not used; nothing configured → not configured, nothing sent", async () => {
  const userHome = fakeHome("OPENGATE_TG_TOKEN=\u201Cfaketok\u201D\nOPENGATE_TG_CHAT=***\n");
  const calls: { url: string; body: string }[] = [];
  const r = await notifyLease("hello", { processEnv: {}, vault: noVault, userHome, fetch: okFetch(calls) });
  assert.deepEqual(r, { sent: 0, detail: "telegram not configured" });
  assert.equal(calls.length, 0);
});
