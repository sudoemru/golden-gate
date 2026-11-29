import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { handleUpdate, type Api } from "./telegram-chat.ts";
import { approvalSecret, signCallback } from "./approval-sign.ts";
import { base32, hotp, totpSetup } from "./totp.ts";
import { sanitizeSecretIntake } from "./secret-intake.ts";
import { rmTree } from "./fs.testkit.ts";

// Run with: env -u OPENGATE_TG_TOKEN -u OPENGATE_TG_CHAT -u OPENGATE_TG_CHAT2 node --test src/secret-intake.test.ts
const CHAT = "4242";
const VALUE = "TEST-VALUE-0001";
type Sent = { method: string; body: Record<string, unknown> };

function fixture(over: { enabled?: boolean; now?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "og-secret-"));
  const envHome = join(dir, "h");
  mkdirSync(join(envHome, ".hermes"), { recursive: true });
  const envFile = join(envHome, ".hermes", ".env");
  const ledger = new Ledger(join(dir, "ledger.db"));
  const sent: Sent[] = [];
  let mid = 100;
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { sent.push({ method, body }); return (method === "sendMessage" ? { message_id: ++mid } : []) as T; };
  const deps = { ledger, store: new MemoryStore(ledger), api, chat: CHAT, home: dir, envHome, secretIntake: () => ({ enabled: over.enabled ?? true }), ...(over.now ? { now: over.now } : {}) };
  let upd = 0;
  const say = (text: string, chat: number | string = 4242, message_id = ++upd + 1000) => handleUpdate({ update_id: ++upd, message: { chat: { id: chat }, text, message_id } }, deps);
  const lastButtons = (): Array<{ callback_data: string }> => {
    const m = [...sent].reverse().find((s) => s.method === "sendMessage" && s.body.reply_markup);
    return (m!.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
  };
  const press = (i: 0 | 1) => handleUpdate({ update_id: ++upd, callback_query: { id: `cq${upd}`, data: lastButtons()[i]!.callback_data, message: { chat: { id: 4242 }, message_id: 55 } } }, deps);
  const deleted = () => sent.filter((s) => s.method === "deleteMessage").map((s) => s.body.message_id);
  const ledgerText = () => JSON.stringify(ledger.scanAll());
  return { dir, envFile, ledger, sent, deps, say, press, lastButtons, deleted, ledgerText, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const mode = (p: string) => statSync(p).mode & 0o777;

test("happy path: approve, value deleted from chat, written 600, reply shows name + last 4 only, ledger has no value", async () => {
  const f = fixture();
  writeFileSync(f.envFile, "A=1\nB=two\n", { mode: 0o644 });
  await f.say("/secret CLIPPER_BOT_TOKEN");
  assert.equal(f.lastButtons().length, 2);
  await f.press(0);
  assert.match(String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text), /Send the value of CLIPPER_BOT_TOKEN/);
  const longValue = "TEST-VALUE-0001-abcdef";
  await f.say(longValue, 4242, 777);
  assert.ok(f.deleted().includes(777), "the value message is deleted from the chat");
  assert.equal(readFileSync(f.envFile, "utf8"), `A=1\nB=two\nCLIPPER_BOT_TOKEN=${longValue}\n`);
  assert.equal(mode(f.envFile), 0o600);
  const baks = readdirSync(join(f.deps.envHome, ".hermes")).filter((n) => n.includes(".bak-"));
  assert.equal(baks.length, 1);
  assert.equal(mode(join(f.deps.envHome, ".hermes", baks[0]!)), 0o600);
  const reply = String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text);
  assert.match(reply, /CLIPPER_BOT_TOKEN stored/);
  assert.match(reply, /…cdef/);
  assert.ok(!reply.includes(longValue));
  assert.ok(f.deleted().length >= 3, "its own prompts are deleted too");
  const led = f.ledgerText();
  assert.ok(!led.includes("TEST-VALUE"), "the ledger never holds the value");
  const ev = f.ledger.scanAll().find((e) => e.eventType === "SecretIntake" && JSON.parse(e.payload!).action === "stored")!;
  const p = JSON.parse(ev.payload!);
  assert.equal(p.name, "CLIPPER_BOT_TOKEN");
  assert.equal(p.length, longValue.length);
  assert.match(p.sha256_8, /^[0-9a-f]{8}$/);
  assert.equal(mode(join(f.dir, "secret-intake.json")), 0o600);
  assert.ok(!readFileSync(join(f.dir, "secret-intake.json"), "utf8").includes("TEST-VALUE"));
  f.cleanup();
});

test("off by default: /secret does nothing and the policy value only turns on for enabled:true", async () => {
  const f = fixture({ enabled: false });
  await f.say("/secret CLIPPER_X1");
  assert.match(String(f.sent.at(-1)!.body.text), /off/);
  assert.equal(f.sent.filter((s) => s.body.reply_markup).length, 0);
  assert.equal(sanitizeSecretIntake({ enabled: "true" }), undefined);
  assert.equal(sanitizeSecretIntake({ enabled: 1 }), undefined);
  assert.deepEqual(sanitizeSecretIntake({ enabled: true, namePattern: "(" }), { enabled: true });
  f.cleanup();
});

test("a message from another chat gets no reply and starts nothing", async () => {
  const f = fixture();
  await f.say("/secret CLIPPER_X1", 999);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ledger.scanAll().some((e) => e.eventType === "SecretIntake"), false);
  f.cleanup();
});

test("bad names are refused: not on the allowlist, gate names, pattern cannot admit them", async () => {
  const f = fixture();
  for (const n of ["FOO_BAR", "OPENGATE_TG_TOKEN", "clipper_x", "CLIPPER_", "PATH", "LD_PRELOAD", "CLIPPER_A B"]) {
    await f.say(`/secret ${n}`);
    assert.match(String(f.sent.at(-1)!.body.text), /not allowed/, n);
  }
  assert.equal(f.sent.filter((s) => s.body.reply_markup).length, 0);
  const g = fixture();
  g.deps.secretIntake = () => ({ enabled: true, namePattern: "^.*$" });
  await g.say("/secret OPENGATE_TG_TOKEN");
  await g.say("/secret KAPI_ONAY");
  assert.equal(g.sent.filter((s) => s.body.reply_markup).length, 0, "no pattern admits OPENGATE_* / KAPI_*");
  f.cleanup(); g.cleanup();
});

test("expired: a value after the window is deleted and not stored", async () => {
  let t = 1_800_000_000_000;
  const f = fixture({ now: () => t });
  await f.say("/secret KK_TOKEN_A");
  await f.press(0);
  t += 6 * 60_000;
  await f.say(VALUE, 4242, 888);
  assert.ok(f.deleted().includes(888));
  assert.equal(readdirSync(join(f.deps.envHome, ".hermes")).length, 0);
  assert.match(String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text), /Expired/);
  f.cleanup();
});

test("no approval: a value sent before Approve is deleted and never stored; a wrong TOTP code does not approve", async () => {
  const f = fixture();
  totpSetup(f.dir, Buffer.from("12345678901234567890"));
  await f.say("/secret GB_KEY_ONE");
  await f.say(VALUE, 4242, 901);
  assert.ok(f.deleted().includes(901));
  await f.say("000000", 4242, 902);
  assert.ok(f.deleted().includes(902));
  await f.say(VALUE, 4242, 903);
  assert.equal(readdirSync(join(f.deps.envHome, ".hermes")).length, 0, "nothing written without approval");
  assert.equal(f.ledger.scanAll().some((e) => e.eventType === "ApprovalDecision"), false);
  assert.ok(!f.ledgerText().includes("TEST-VALUE"));
  assert.equal(f.ledger.scanAll().some((e) => e.eventType === "Recall"), false, "never routed to recall");
  f.cleanup();
});

test("a valid TOTP code approves instead of the button", async () => {
  const f = fixture();
  const secret = Buffer.from("12345678901234567890");
  totpSetup(f.dir, secret);
  await f.say("/secret GB_KEY_TWO");
  const code = hotp(secret, Math.floor(Date.now() / 30_000));
  await f.say(code, 4242, 950);
  assert.ok(f.deleted().includes(950), "the code is deleted from the chat");
  assert.match(String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text), /Send the value of GB_KEY_TWO/);
  await f.say("a value with spaces", 4242, 951);
  assert.match(readFileSync(f.envFile, "utf8"), /^GB_KEY_TWO='a value with spaces'\n$/);
  void base32;
  f.cleanup();
});

test("deny stores nothing; newline and over-long values are refused, deleted and not stored", async () => {
  const f = fixture();
  await f.say("/secret CLIPPER_D1");
  await f.press(1);
  assert.match(String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text), /Denied/);
  await f.say(VALUE, 4242, 960);
  assert.equal(readdirSync(join(f.deps.envHome, ".hermes")).length, 0);
  for (const [val, v] of [["line1\nline2", 961], ["x".repeat(4097), 962]] as const) {
    await f.say("/secret CLIPPER_D2");
    await f.press(0);
    await f.say(val, 4242, v);
    assert.ok(f.deleted().includes(v));
    assert.equal(readdirSync(join(f.deps.envHome, ".hermes")).length, 0);
  }
  f.cleanup();
});

test("rate limit: the sixth attempt within the hour is refused", async () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) await f.say(`/secret CLIPPER_R${i}`);
  await f.say("/secret CLIPPER_R9");
  assert.match(String(f.sent.at(-1)!.body.text), /Too many/);
  f.cleanup();
});

test("replacing an existing name needs a second confirmation; other lines and the backup stay", async () => {
  const f = fixture();
  writeFileSync(f.envFile, "# keep\nKK_OLD=old-value-here\nOTHER=1\n", { mode: 0o600 });
  await f.say("/secret KK_OLD");
  await f.press(0);
  assert.match(String(f.sent.filter((s) => s.method === "sendMessage").at(-1)!.body.text), /Replace it\?/);
  await f.say("TEST-VALUE-0002-wxyz", 4242, 970);
  assert.match(readFileSync(f.envFile, "utf8"), /old-value-here/, "not replaced before the second confirmation");
  assert.ok(f.deleted().includes(970));
  await f.say("/secret KK_OLD");
  await f.press(0);
  await f.press(0);
  await f.say("TEST-VALUE-0002-wxyz", 4242, 971);
  assert.equal(readFileSync(f.envFile, "utf8"), "# keep\nKK_OLD=TEST-VALUE-0002-wxyz\nOTHER=1\n");
  assert.equal(mode(f.envFile), 0o600);
  const baks = readdirSync(join(f.deps.envHome, ".hermes")).filter((n) => n.includes(".bak-"));
  assert.ok(baks.length >= 1);
  assert.match(readFileSync(join(f.deps.envHome, ".hermes", baks[0]!), "utf8"), /old-value-here/);
  assert.ok(f.ledger.scanAll().some((e) => e.eventType === "SecretIntake" && JSON.parse(e.payload!).action === "replaced"));
  assert.ok(!f.ledgerText().includes("TEST-VALUE-0002"));
  f.cleanup();
});

test("a forged button for another request does not advance an intake", async () => {
  const f = fixture();
  await f.say("/secret CLIPPER_F1");
  const forged = signCallback(approvalSecret(f.dir), { nonce: "ab".repeat(12), cmdHash: "0".repeat(64), expiresAt: Date.now() + 60_000 }, "approve");
  await handleUpdate({ update_id: 99, callback_query: { id: "x", data: forged, message: { chat: { id: 4242 } } } }, f.deps);
  await f.say(VALUE, 4242, 980);
  assert.equal(readdirSync(join(f.deps.envHome, ".hermes")).length, 0);
  f.cleanup();
});
