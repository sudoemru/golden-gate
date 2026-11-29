import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { answerSigned, bridgeConfig, bridgeLive, markBridgeLive, type BridgeConfig } from "./bridge-core.ts";
import { handleSlackInteraction, slackBotChannel, verifySlackSignature } from "./bridge-slack.ts";
import { discordBotChannel, handleDiscordInteraction, verifyDiscordSignature } from "./bridge-discord.ts";
import { reconcileBridges, serveBridge } from "./bridge-serve.ts";
import { channelsFromEnv } from "./approval-channels.ts";
import { notifyApproval } from "./approval-notify.ts";

// Obviously synthetic fixture values.
const FAKEBOT = "TEST-VALUE-0001";
const SIGNING = "TEST-VALUE-0002";
const NOVAULT = { hasBinary: () => false, platform: "linux" as const };

const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "og-bridge-"));
  return { home, dbPath: join(home, "ledger.db"), ledger: new Ledger(join(home, "ledger.db")) };
};
const ask = (ledger: Ledger, o: { ttl?: number; team?: boolean } = {}) => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const summary = "Bash: rm -rf build/";
  const expiresAt = Date.now() + (o.ttl ?? 60_000);
  ledger.append({ agent: "opengate", sessionId: "s", eventType: "ApprovalRequested", payload: { via: "telegram", nonce, expiresAt, toolName: "Bash", summary, reason: "Recursive force delete", cmdHash: commandHash("Bash", summary), ...(o.team ? { team: true } : {}) } });
  return { nonce, rec: { nonce, expiresAt, cmdHash: commandHash("Bash", summary) } };
};
const buttons = (home: string, a: ReturnType<typeof ask>) => ({ approve: signCallback(approvalSecret(home), a.rec, "approve"), deny: signCallback(approvalSecret(home), a.rec, "deny") });
const count = (ledger: Ledger, type: string, like = "%"): number => (ledger.database.prepare("SELECT COUNT(*) c FROM events WHERE event_type = ? AND payload LIKE ?").get(type, like) as { c: number }).c;
const slackCfg: BridgeConfig = { platform: "slack", token: FAKEBOT, channel: "C0123", users: ["U0OWNER"] };

// ── core ─────────────────────────────────────────────────────────────────────

test("bridgeConfig: off unless token AND channel are set; the owner list is read", () => {
  assert.equal(bridgeConfig("slack", {}, NOVAULT), null);
  assert.equal(bridgeConfig("slack", { OPENGATE_SLACK_BOT_TOKEN: FAKEBOT }, NOVAULT), null, "a token without a channel stays off");
  const c = bridgeConfig("slack", { OPENGATE_SLACK_BOT_TOKEN: FAKEBOT, OPENGATE_SLACK_CHANNEL: "C1", OPENGATE_SLACK_USERS: "U1, U2" }, NOVAULT)!;
  assert.deepEqual(c.users, ["U1", "U2"]);
  assert.equal(channelsFromEnv({}, NOVAULT).channels.length, 0, "off by default");
  const on = channelsFromEnv({ OPENGATE_SLACK_BOT_TOKEN: FAKEBOT, OPENGATE_SLACK_CHANNEL: "C1", OPENGATE_DISCORD_BOT_TOKEN: FAKEBOT, OPENGATE_DISCORD_CHANNEL: "123456789" }, NOVAULT);
  assert.deepEqual(on.channels.map((x) => x.id), ["slack-bot", "discord-bot"]);
});

test("answerSigned: owner-only, right channel, valid MAC → one decision; replay is refused", () => {
  const { home, ledger } = fresh();
  const a = ask(ledger);
  const b = buttons(home, a);
  assert.equal(answerSigned(ledger, home, { platform: "slack", user: "U0OWNER", channel: "C9999", data: b.approve }, slackCfg).ok, false, "wrong channel");
  assert.equal(answerSigned(ledger, home, { platform: "slack", user: "U0INTRUDER", channel: "C0123", data: b.approve }, slackCfg).ok, false, "not the owner");
  assert.equal(answerSigned(ledger, home, { platform: "slack", user: "U0OWNER", channel: "C0123", data: b.approve }, { channel: "C0123", users: [] }).ok, false, "no owner configured: nobody");
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  const ok = answerSigned(ledger, home, { platform: "slack", user: "U0OWNER", channel: "C0123", data: b.approve }, slackCfg);
  assert.ok(ok.ok);
  assert.equal(count(ledger, "ApprovalDecision", '%"via":"slack"%'), 1);
  const again = answerSigned(ledger, home, { platform: "slack", user: "U0OWNER", channel: "C0123", data: b.approve }, slackCfg);
  assert.equal(again.ok, false);
  assert.equal(count(ledger, "ApprovalDecision"), 1, "spent once");
  assert.ok(count(ledger, "ApprovalCallbackRefused") >= 4, "every refusal is receipted");
});

test("answerSigned: forged / cross-request / expired / team buttons decide nothing", () => {
  const { home, ledger } = fresh();
  const a = ask(ledger), b = ask(ledger), old = ask(ledger, { ttl: -1000 }), team = ask(ledger, { team: true });
  const ba = buttons(home, a), bb = buttons(home, b);
  const press = (data: string) => answerSigned(ledger, home, { platform: "discord", user: "U0OWNER", channel: "C0123", data }, slackCfg);
  assert.equal(press(ba.approve.slice(0, -4) + "0000").ok, false, "forged MAC");
  assert.equal(press(ba.deny.replace(":n:", ":y:")).ok, false, "deny turned into approve");
  assert.equal(press(ba.approve.replace(a.nonce, b.nonce)).ok, false, "A's MAC on B");
  assert.equal(press(buttons(home, old).approve).ok, false, "expired");
  assert.equal(press(buttons(home, team).approve).ok, false, "team ask");
  assert.equal(press("garbage").ok, false);
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  assert.ok(press(bb.deny).ok);
  assert.equal(count(ledger, "ApprovalDecision", '%"decision":"deny"%'), 1);
});

// ── slack ────────────────────────────────────────────────────────────────────

const slackBody = (user: string, channel: string, value: string, ts = "1700000000.000100") =>
  new URLSearchParams({ payload: JSON.stringify({ type: "block_actions", user: { id: user }, channel: { id: channel }, message: { ts }, actions: [{ action_id: "og_approve", value }] }) }).toString();
const slackHeaders = (body: string, nowMs: number, key = SIGNING) => {
  const ts = String(Math.floor(nowMs / 1000));
  return { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${createHmac("sha256", key).update(`v0:${ts}:${body}`).digest("hex")}` };
};
const recorder = () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = async (url: string, init?: RequestInit): Promise<Response> => { calls.push({ url, init: init ?? {} }); return new Response(JSON.stringify({ ok: true, ts: "1700000000.000100", channel: "C0123", id: "123456789012" }), { status: 200 }); };
  return { calls, f };
};

test("slack signature: valid passes; wrong key, edited body, stale timestamp and missing headers fail", () => {
  const body = "payload=%7B%7D", now = Date.now();
  const h = slackHeaders(body, now);
  assert.equal(verifySlackSignature(SIGNING, h["x-slack-request-timestamp"], h["x-slack-signature"], body, now), true);
  assert.equal(verifySlackSignature("other", h["x-slack-request-timestamp"], h["x-slack-signature"], body, now), false);
  assert.equal(verifySlackSignature(SIGNING, h["x-slack-request-timestamp"], h["x-slack-signature"], body + "x", now), false);
  assert.equal(verifySlackSignature(SIGNING, h["x-slack-request-timestamp"], h["x-slack-signature"], body, now + 6 * 60_000), false, "replay outside 5 minutes");
  assert.equal(verifySlackSignature(SIGNING, undefined, undefined, body, now), false);
});

test("slack send: Block Kit buttons carry the signed values; the bot token is only in the header", async () => {
  const { home, ledger } = fresh();
  const a = ask(ledger);
  const rec = recorder();
  const ch = slackBotChannel(slackCfg, rec.f);
  const h = await ch.send({ nonce: a.nonce, expiresAt: a.rec.expiresAt, cmdHash: a.rec.cmdHash, text: "Bash: rm -rf build/\nwhy\n\nApprove this call?", signed: buttons(home, a) });
  assert.deepEqual(h, { channel: "slack-bot", ref: "C0123:1700000000.000100" });
  const call = rec.calls[0]!;
  assert.equal(call.url, "https://slack.com/api/chat.postMessage");
  assert.equal((call.init.headers as Record<string, string>).authorization, `Bearer ${FAKEBOT}`);
  const sent = JSON.parse(String(call.init.body)) as { channel: string; blocks: Array<{ elements?: Array<{ value?: string }> }> };
  assert.equal(String(call.init.body).includes(FAKEBOT), false, "the token is not in the body");
  assert.equal(sent.channel, "C0123");
  const vals = sent.blocks.find((b) => b.elements)!.elements!.map((e) => e.value);
  assert.deepEqual(vals, [buttons(home, a).approve, buttons(home, a).deny]);
  // without signed buttons (no bridge server alive) the message says how to answer instead
  const plain = await ch.send({ nonce: a.nonce, expiresAt: a.rec.expiresAt, cmdHash: a.rec.cmdHash, text: "x" });
  assert.ok(plain);
  assert.match(String(rec.calls[1]!.init.body), /opengate approve /);
  assert.doesNotMatch(String(rec.calls[1]!.init.body), /og2:/);
  await ch.close(h!, { status: "approve", via: "cli" });
  assert.equal(rec.calls[2]!.url, "https://slack.com/api/chat.update");
});

test("slack send: an error that echoes the token is scrubbed", async () => {
  const ch = slackBotChannel(slackCfg, async () => { throw new Error(`connect failed for ${FAKEBOT}`); });
  await assert.rejects(() => ch.send({ nonce: "a".repeat(24), expiresAt: 1, cmdHash: "x", text: "t" }), (e: Error) => !e.message.includes(FAKEBOT));
});

test("slack interaction: a verified owner press approves once and closes the message; replay, stranger, bad signature, stale time do not", async () => {
  const { home, ledger } = fresh();
  const a = ask(ledger);
  const b = buttons(home, a);
  const rec = recorder();
  const now = Date.now();
  const deps = { ledger, home, cfg: slackCfg, signingSecret: SIGNING, fetch: rec.f, now: () => now };
  const send = (user: string, ch: string, value: string, key = SIGNING, at = now) => { const body = slackBody(user, ch, value); return handleSlackInteraction(body, slackHeaders(body, at, key), deps); };

  assert.equal((await send("U0OWNER", "C0123", b.approve, "wrong-key")).status, 401);
  assert.equal((await send("U0OWNER", "C0123", b.approve, SIGNING, now - 10 * 60_000)).status, 401, "stale timestamp");
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  assert.equal((await send("U0INTRUDER", "C0123", b.approve)).status, 200);
  assert.equal(count(ledger, "ApprovalDecision"), 0, "a non-owner decides nothing");
  assert.equal(rec.calls.length, 0, "and the message is left alone");
  assert.equal((await send("U0OWNER", "C0123", b.approve)).status, 200);
  assert.equal(count(ledger, "ApprovalDecision", '%"decision":"approve"%'), 1);
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0]!.url, "https://slack.com/api/chat.update");
  await send("U0OWNER", "C0123", b.deny);
  assert.equal(count(ledger, "ApprovalDecision"), 1, "the deny button of an answered ask is dead");
  for (const r of ledger.database.prepare("SELECT payload FROM events").all() as Array<{ payload: string }>) assert.equal(String(r.payload).includes(FAKEBOT), false, "no token in the ledger");
});

// ── discord ──────────────────────────────────────────────────────────────────

const kp = generateKeyPairSync("ed25519");
const PUB = kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const dHeaders = (body: string, nowMs: number, key = kp.privateKey) => {
  const ts = String(Math.floor(nowMs / 1000));
  return { "x-signature-timestamp": ts, "x-signature-ed25519": sign(null, Buffer.from(ts + body), key).toString("hex") };
};
const dcfg: BridgeConfig = { platform: "discord", token: FAKEBOT, channel: "123456789012345", users: ["777"] };
const press = (user: string, channel: string, custom: string) => JSON.stringify({ type: 3, channel_id: channel, member: { user: { id: user } }, data: { custom_id: custom } });

test("discord signature: Ed25519 over timestamp+body; wrong key, edit and stale time fail", () => {
  const body = '{"type":1}', now = Date.now();
  const h = dHeaders(body, now);
  assert.equal(verifyDiscordSignature(PUB, h["x-signature-timestamp"], h["x-signature-ed25519"], body, now), true);
  assert.equal(verifyDiscordSignature(PUB, h["x-signature-timestamp"], h["x-signature-ed25519"], body + " ", now), false);
  const other = generateKeyPairSync("ed25519");
  assert.equal(verifyDiscordSignature(PUB, h["x-signature-timestamp"], dHeaders(body, now, other.privateKey)["x-signature-ed25519"], body, now), false);
  assert.equal(verifyDiscordSignature(PUB, h["x-signature-timestamp"], h["x-signature-ed25519"], body, now + 10 * 60_000), false);
  assert.equal(verifyDiscordSignature("not-hex", "1", "2", body, now), false);
});

test("discord send: components carry the signed custom_ids (≤100 chars); Bot auth header; close removes buttons", async () => {
  const { home, ledger } = fresh();
  const a = ask(ledger);
  const rec = recorder();
  const ch = discordBotChannel(dcfg, rec.f);
  const h = await ch.send({ nonce: a.nonce, expiresAt: a.rec.expiresAt, cmdHash: a.rec.cmdHash, text: "Bash: rm -rf build/\n\nApprove this call?", signed: buttons(home, a) });
  assert.deepEqual(h, { channel: "discord-bot", ref: "123456789012" });
  const c = rec.calls[0]!;
  assert.equal(c.url, "https://discord.com/api/v10/channels/123456789012345/messages");
  assert.equal((c.init.headers as Record<string, string>).authorization, `Bot ${FAKEBOT}`);
  assert.equal(String(c.init.body).includes(FAKEBOT), false);
  const body = JSON.parse(String(c.init.body)) as { components: Array<{ components: Array<{ custom_id: string }> }>; allowed_mentions: { parse: string[] } };
  const ids = body.components[0]!.components.map((x) => x.custom_id);
  assert.deepEqual(ids, [buttons(home, a).approve, buttons(home, a).deny]);
  assert.ok(ids.every((i) => i.length <= 100));
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  await ch.close(h!, { status: "expired" });
  assert.equal(rec.calls[1]!.init.method, "PATCH");
  assert.deepEqual(JSON.parse(String(rec.calls[1]!.init.body)).components, []);
});

test("discord interaction: PING answers; owner press approves once (type 7); stranger gets an ephemeral refusal; replay and bad signature do nothing", () => {
  const { home, ledger } = fresh();
  const a = ask(ledger);
  const b = buttons(home, a);
  const now = Date.now();
  const deps = { ledger, home, cfg: dcfg, publicKey: PUB, now: () => now };
  const run = (body: string, key = kp.privateKey) => handleDiscordInteraction(body, dHeaders(body, now, key), deps);
  assert.equal(JSON.parse(run('{"type":1}').body).type, 1);
  assert.equal(run(press("777", dcfg.channel, b.approve), generateKeyPairSync("ed25519").privateKey).status, 401);
  const stranger = run(press("666", dcfg.channel, b.approve));
  assert.deepEqual([JSON.parse(stranger.body).type, JSON.parse(stranger.body).data.flags], [4, 64]);
  assert.equal(count(ledger, "ApprovalDecision"), 0);
  const ok = run(press("777", dcfg.channel, b.approve));
  assert.equal(JSON.parse(ok.body).type, 7);
  assert.deepEqual(JSON.parse(ok.body).data.components, []);
  assert.equal(count(ledger, "ApprovalDecision", '%"via":"discord"%'), 1);
  run(press("777", dcfg.channel, b.deny));
  assert.equal(count(ledger, "ApprovalDecision"), 1, "spent once");
});

// ── server + reconcile + notify ──────────────────────────────────────────────

test("bridge serve: two POST routes, platform signature first, 404/405 elsewhere, heartbeat set, refuses to start unconfigured", async () => {
  const { home, dbPath, ledger } = fresh();
  const rec = recorder();
  const env = { OPENGATE_SLACK_BOT_TOKEN: FAKEBOT, OPENGATE_SLACK_CHANNEL: "C0123", OPENGATE_SLACK_USERS: "U0OWNER", OPENGATE_SLACK_SIGNING_SECRET: SIGNING };
  await assert.rejects(() => serveBridge({ home, dbPath, port: 0, env: {}, vault: NOVAULT }), /no bridge is fully configured/);
  assert.equal(bridgeLive(home), false);
  const h = await serveBridge({ home, dbPath, port: 0, env, vault: NOVAULT, fetch: rec.f, reconcileMs: 0 });
  try {
    assert.deepEqual(h.platforms, ["slack"]);
    assert.equal(bridgeLive(home), true);
    const url = (p: string) => `http://127.0.0.1:${h.port}${p}`;
    assert.equal((await fetch(url("/"))).status, 404);
    assert.equal((await fetch(url("/slack/interact"))).status, 405);
    assert.equal((await fetch(url("/discord/interact"), { method: "POST", body: "{}" })).status, 404, "discord is not configured");
    const a = ask(ledger);
    const body = slackBody("U0OWNER", "C0123", buttons(home, a).approve);
    const bad = await fetch(url("/slack/interact"), { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", ...slackHeaders(body, Date.now(), "nope") } });
    assert.equal(bad.status, 401);
    assert.equal(count(ledger, "ApprovalDecision"), 0);
    const good = await fetch(url("/slack/interact"), { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", ...slackHeaders(body, Date.now()) } });
    assert.equal(good.status, 200);
    assert.equal(count(ledger, "ApprovalDecision", '%"via":"slack"%'), 1);
  } finally { await h.close(); }
});

test("reconcile: a message whose ask was answered elsewhere or expired is closed once", async () => {
  const { ledger } = fresh();
  const rec = recorder();
  const a = ask(ledger), b = ask(ledger);
  const ch = slackBotChannel(slackCfg, rec.f);
  for (const x of [a, b]) ledger.append({ agent: "opengate", sessionId: "s", eventType: "ApprovalNotified", payload: { nonce: x.nonce, channel: "slack-bot", ref: "C0123:1700000000.000100", text: "t" } });
  ledger.append({ agent: "opengate", sessionId: "cli", eventType: "ApprovalDecision", payload: { nonce: a.nonce, decision: "deny", via: "cli" } });
  const chans = new Map([["slack-bot", ch]]);
  assert.equal(await reconcileBridges(ledger, chans), 1, "only the answered one; the live one is left open");
  assert.equal(await reconcileBridges(ledger, chans), 0, "closed once");
  assert.equal(await reconcileBridges(ledger, chans, Date.now() + 120_000), 1, "the other after it expires");
  assert.equal(rec.calls.filter((c) => c.url.endsWith("chat.update")).length, 2);
});

test("notifyApproval fans out to bridge channels (signed buttons only while the bridge is live), even without Telegram", async () => {
  const { home, ledger } = fresh();
  const rec = recorder();
  const ch = slackBotChannel(slackCfg, rec.f);
  const a = ask(ledger);
  const n = { nonce: a.nonce, toolName: "Bash", summary: "rm -rf build/", reason: "r", cmdHash: a.rec.cmdHash, expiresAt: a.rec.expiresAt, harness: "hermes" };
  const r1 = await notifyApproval(n, { env: {}, ledger, home, inboxLive: false, extra: [ch] });
  assert.equal(r1.sent, true);
  assert.doesNotMatch(String(rec.calls[0]!.init.body), /og2:/, "bridge down: no buttons to nowhere");
  markBridgeLive(home);
  const a2 = ask(ledger);
  await notifyApproval({ ...n, nonce: a2.nonce, cmdHash: a2.rec.cmdHash, expiresAt: a2.rec.expiresAt }, { env: {}, ledger, home, inboxLive: false, extra: [ch] });
  assert.match(String(rec.calls[1]!.init.body), /og2:/);
  assert.equal(count(ledger, "ApprovalNotified", '%"channel":"slack-bot"%'), 2);
  assert.equal((await notifyApproval(n, { env: {}, ledger, home, inboxLive: false })).sent, false, "nothing configured → nothing sent");
});
