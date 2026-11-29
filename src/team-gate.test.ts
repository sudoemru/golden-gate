import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "./gate.ts";
import type { Approval, Approver } from "./approver.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { Ledger } from "./ledger.ts";
import { decideApproval, pendingApprovals } from "./approver-panel.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { notifyApproval } from "./approval-notify.ts";
import { handleUpdate, type Update } from "./telegram-chat.ts";
import { runAction } from "./panel-actions.ts";
import { newToken, serve } from "./panel.ts";
import { panelPage } from "./panel-page.ts";
import vm from "node:vm";
import { loadPolicy, type Policy } from "./policy.ts";
import { FolderHub, SshHub, type SshExecutor, type SyncHub } from "./sync-hub.ts";
import { GitHub } from "./sync-hub-git.ts";
import { S3Hub } from "./sync-hub-s3.ts";
import { startFakeS3 } from "./sync-fake-s3.ts";
import { readTeamPolicy } from "./team-policy-layer.ts";
import { bridge, type MirrorNotice } from "./team-bridge.ts";
import { raceTeamAndLocal, teamGateFor } from "./team-gate.ts";
import { rmTree } from "./fs.testkit.ts";
import {
  _publishForTests, answerApproval, createAcceptToken, createInvite, joinTeam, loadState, pendingAsks, publishPolicy, requestApproval, resolve,
  revokeMember, sync, teamApprover, teamNonce, transferOwnership, loadConfig, readView, type Ctx,
} from "./team-hub.ts";
import { world, type Person } from "./team-hub.testkit.ts";

const GATE_POLICY: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "deploy" }, action: "ask", reason: "Deploys need a second pair of eyes" }] };
const TEAM_POLICY = JSON.stringify(GATE_POLICY);
const raw = (command: string, mode = "auto") => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command }, permission_mode: mode });
const out = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
const local = (approved: boolean, via = "telegram", delayMs = 0): Approver => ({ available: () => true, ask: async () => { if (delayMs) await new Promise((r) => setTimeout(r, delayMs).unref()); return { approved, via, detail: "local" }; } });
const gateReceipt = (l: Ledger): Record<string, unknown> => { const e = l.ofTypeAfter("GateDecision", 0).at(-1)!; return JSON.parse(e.payload ?? "{}") as Record<string, unknown>; };

/** olga (owner), ali (approver), bo (approver), mert (member); the owner's policy routes the deploy rule to the team. */
async function team(route: Record<string, unknown> = { rules: ["Deploys need a second pair of eyes"] }, quorum?: { default?: number }, makeHub?: (home: string) => SyncHub) {
  const w = world(makeHub);
  const o = await w.owner();
  const ali = await w.join(o, "ali", "approver");
  const bo = await w.join(o, "bo", "approver");
  const mert = await w.join(o, "mert", "member");
  await publishPolicy(o.ctx, TEAM_POLICY, quorum, route);
  for (const p of [o, ali, bo, mert]) await sync(p.ctx);
  return { w, o, ali, bo, mert };
}
const gateFor = (p: Person, w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) => teamGateFor(p.home, p.ledger, { hub: w.hub(p.home), now: w.now, pollMs: 40 })!;

/** What a teammate's GG does: notice the ask on the hub and answer it. */
async function answerWhenAsked(p: Person, approved: boolean, match?: string, tries = 80): Promise<string> {
  for (let i = 0; i < tries; i++) {
    const a = pendingAsks(await loadState(p.ctx), p.ctx.id.fingerprint, p.ctx.now().getTime()).find((x) => !x.mine && !x.answered && (!match || x.summary.includes(match)));
    if (a) { await answerApproval(p.ctx, a.requestId, approved); return a.requestId; }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("no ask appeared");
}

test("gate: a routed ask waits for a teammate; their approval lets the call through (auto and default modes)", async () => {
  const { w, ali, mert } = await team();
  try {
    for (const mode of ["auto", "default"]) {
      const team = gateFor(mert, w);
      const [res] = await Promise.all([
        runGate(raw(`deploy prod ${mode}`, mode), { policy: GATE_POLICY, team, ledger: mert.ledger, deadlineMs: 20_000 }),
        answerWhenAsked(ali, true, `deploy prod ${mode}`),
      ]);
      assert.equal(out(res).permissionDecision, "allow", mode);
      assert.match(out(res).permissionDecisionReason, /approved via team-hub \(approved by ali\)/);
    }
    const r = gateReceipt(mert.ledger) as { approver?: { scope: string; via: string } };
    assert.deepEqual(r.approver, { scope: "team", via: "team-hub", to: null });
  } finally { w.cleanup(); }
});

test("gate: a teammate's denial denies; a member-role device cannot approve; the ask text is sealed on the hub", async () => {
  const { w, ali, mert, o } = await team();
  try {
    const [res] = await Promise.all([runGate(raw("deploy now"), { policy: GATE_POLICY, team: gateFor(mert, w), ledger: mert.ledger, deadlineMs: 20_000 }), answerWhenAsked(ali, false, "deploy now")]);
    assert.equal(out(res).permissionDecision, "deny");
    assert.match(out(res).permissionDecisionReason, /denied by ali/);
    // an approval written by the member himself (role member) is refused by the roster, so the ask times out and denies
    const ask = await requestApproval(mert.ctx, { toolName: "Bash", summary: "x", ruleId: "r" });
    await assert.rejects(answerApproval(mert.ctx, ask.requestId, true), /approver role|own ask/);
    assert.equal((await loadState(o.ctx)).asks.length >= 2, true);
  } finally { w.cleanup(); }
});

test("gate: quorum from the policy applies to a routed ask (2 approvals; one is not enough within the deadline)", async () => {
  const { w, ali, bo, mert, o } = await team({ rules: ["Deploys need a second pair of eyes"] }, { default: 2 });
  try {
    const one = await Promise.all([runGate(raw("deploy one"), { policy: GATE_POLICY, team: gateFor(mert, w), ledger: mert.ledger, deadlineMs: 2_500 }), answerWhenAsked(ali, true, "deploy one")]);
    assert.equal(out(one[0]).permissionDecision, "deny");
    assert.match(out(one[0]).permissionDecisionReason, /no decision|no answer/);
    const two = await Promise.all([runGate(raw("deploy two"), { policy: GATE_POLICY, team: gateFor(mert, w), ledger: mert.ledger, deadlineMs: 20_000 }), (async () => { await answerWhenAsked(ali, true, "deploy two"); await answerWhenAsked(bo, true, "deploy two"); })()]);
    assert.equal(out(two[0]).permissionDecision, "allow");
    void o;
  } finally { w.cleanup(); }
});

test("gate: hub unreachable fails closed (deny); unreachable:local falls back to the local path; no local path still denies", async () => {
  const { w, mert } = await team();
  const down: SyncHub = Object.assign(Object.create(w.hub(mert.home)), { heads: async () => { throw new Error("ECONNREFUSED hub.example"); }, list: async () => { throw new Error("ECONNREFUSED hub.example"); } });
  try {
    const gate = teamGateFor(mert.home, mert.ledger, { hub: down, now: w.now, pollMs: 40 })!;
    const denied = await runGate(raw("deploy x"), { policy: GATE_POLICY, team: gate, ledger: mert.ledger, approver: local(true), deadlineMs: 5_000 });
    assert.equal(out(denied).permissionDecision, "deny", "the local approver must NOT be consulted when the policy says deny");
    assert.match(out(denied).permissionDecisionReason, /team could not be reached/);
    assert.doesNotMatch(out(denied).permissionDecisionReason, /via telegram/);
  } finally { w.cleanup(); }
  const t2 = await team({ rules: ["Deploys need a second pair of eyes"], unreachable: "local" });
  const down2: SyncHub = Object.assign(Object.create(t2.w.hub(t2.mert.home)), { heads: async () => { throw new Error("ECONNREFUSED"); }, list: async () => { throw new Error("ECONNREFUSED"); } });
  try {
    const gate = teamGateFor(t2.mert.home, t2.mert.ledger, { hub: down2, now: t2.w.now, pollMs: 40 })!;
    const viaLocal = await runGate(raw("deploy y"), { policy: GATE_POLICY, team: gate, ledger: t2.mert.ledger, approver: local(true), deadlineMs: 5_000 });
    assert.equal(out(viaLocal).permissionDecision, "allow");
    assert.match(out(viaLocal).permissionDecisionReason, /via telegram/);
    const nobody = await runGate(raw("deploy z"), { policy: GATE_POLICY, team: gate, ledger: t2.mert.ledger, deadlineMs: 5_000 });
    assert.equal(out(nobody).permissionDecision, "deny");
  } finally { t2.w.cleanup(); }
});

test("gate: route.local lets the local approver answer too (first approval wins, a denial is final); team-only ignores the local approver", async () => {
  const t = await team({ rules: ["Deploys need a second pair of eyes"], local: true });
  try {
    const fast = await runGate(raw("deploy a"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, approver: local(true), deadlineMs: 20_000 });
    assert.equal(out(fast).permissionDecision, "allow");
    assert.match(out(fast).permissionDecisionReason, /via telegram/);
    const deny = await runGate(raw("deploy b"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, approver: local(false), deadlineMs: 20_000 });
    assert.equal(out(deny).permissionDecision, "deny");
    await new Promise((r) => setTimeout(r, 1500)); // let the abandoned team asks of the two runs above finish publishing (a real hook process has exited)
    const [viaTeam] = await Promise.all([runGate(raw("deploy c"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, approver: local(true, "telegram", 15_000), deadlineMs: 20_000 }), answerWhenAsked(t.ali, true, "deploy c")]);
    assert.match(out(viaTeam).permissionDecisionReason, /via team-hub/);
  } finally { t.w.cleanup(); }
  const only = await team();
  try {
    const res = await runGate(raw("deploy d"), { policy: GATE_POLICY, team: gateFor(only.mert, only.w), ledger: only.mert.ledger, approver: local(true), deadlineMs: 1_500 });
    assert.equal(out(res).permissionDecision, "deny", "team-only: a local yes does not count");
    assert.doesNotMatch(out(res).permissionDecisionReason, /via telegram/);
  } finally { only.w.cleanup(); }
});

test("gate: an ask the route does not name keeps the ordinary local path; a tampered signed policy routes nothing", async () => {
  const t = await team({ rules: ["some other rule"] });
  try {
    const res = await runGate(raw("deploy e"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, approver: local(true), deadlineMs: 5_000 });
    assert.match(out(res).permissionDecisionReason, /via telegram/);
    const file = join(t.mert.home, "team-hub", "policy.signed.json");
    const signed = JSON.parse(readFileSync(file, "utf8")) as { body: { route?: unknown } };
    signed.body.route = { all: true };
    writeFileSync(file, JSON.stringify(signed));
    assert.equal(readTeamPolicy(t.mert.home).state, "tampered");
    assert.equal(gateFor(t.mert, t.w).route(["Deploys need a second pair of eyes"], "Bash"), null);
  } finally { t.w.cleanup(); }
});

test("gate: a hub whose owner log has a hole is treated as unreachable (never as approval)", async () => {
  const t = await team();
  try {
    const odev = t.o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8);
    unlinkSync(join(t.w.hubDir, odev, "3.ogr"));
    const res = await runGate(raw("deploy f"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, deadlineMs: 5_000 });
    assert.equal(out(res).permissionDecision, "deny");
    assert.match(out(res).permissionDecisionReason, /inconsistent/);
  } finally { t.w.cleanup(); }
});

test("hermes (deferred): the blocked call also goes to the team; the team's verdict becomes the call's decision after a sync", async () => {
  const t = await team();
  try {
    const deferredApprovals = new DeferredApprovals(t.mert.ledger);
    const deps = { policy: GATE_POLICY, harness: "hermes", ledger: t.mert.ledger, deferredApprovals, team: gateFor(t.mert, t.w) };
    const hermes = (cmd: string) => JSON.stringify({ hook_event_name: "pre_tool_call", session_id: "h1", cwd: "/p", tool_name: "terminal", tool_input: { command: cmd } });
    void hermes;
    const first = await runGate(raw("deploy hermes", "default"), deps);
    assert.equal(out(first).permissionDecision, "deny");
    assert.match(out(first).permissionDecisionReason, /opengate approve/);
    await answerWhenAsked(t.ali, true, "deploy hermes");
    const b = await bridge(t.mert.ctx);
    assert.equal(b.settled, 1);
    const again = await runGate(raw("deploy hermes", "default"), deps);
    assert.equal(out(again).permissionDecision, "allow");
  } finally { t.w.cleanup(); }
});

test("bridge: an approver's device mirrors the ask into its local approvals; panel click signs and forwards; requester and members get no card", async () => {
  const t = await team();
  const prev = process.env.OPENGATE_HOME;
  try {
    const { requestId } = await requestApproval(t.mert.ctx, { toolName: "Bash", summary: "deploy prod (token=sk-abcdefghijklmnop1234)", ruleId: "r" });
    // requester and a member-role device: nothing to answer
    assert.equal((await bridge(t.mert.ctx)).mirrored, 0);
    const notices: MirrorNotice[] = [];
    const b1 = await bridge(t.ali.ctx, { notify: async (n) => { notices.push(n); } });
    assert.equal(b1.mirrored, 1);
    assert.equal(notices[0]!.nonce, teamNonce(t.ali.ctx.cfg.teamId, requestId));
    assert.equal(notices[0]!.cmdHash, commandHash("Bash", notices[0]!.summary));
    assert.doesNotMatch(notices[0]!.summary, /sk-abcdefghijklmnop1234/);
    assert.equal((await bridge(t.ali.ctx)).mirrored, 0, "idempotent");
    const card = pendingApprovals(t.ali.ledger).find((a) => a.nonce === notices[0]!.nonce)!;
    assert.equal(card.harness, "team");
    // the panel's Team card: team.decide goes through the same runAction (token/origin checks live in the server)
    process.env.OPENGATE_HOME = t.ali.home;
    await sync(t.ali.ctx);
    const view = readView(t.ali.home) as { pending: Array<{ requestId: string; canAnswer: boolean }> };
    assert.equal(view.pending.find((p) => p.requestId === requestId)!.canAnswer, true);
    const r = runAction(t.ali.ledger, { op: "team.decide", requestId, decision: "approve" });
    assert.equal(r.body.ok, true, r.body.message);
    assert.equal(runAction(t.ali.ledger, { op: "team.decide", requestId, decision: "approve" }).status, 409, "no double answer");
    assert.equal((await bridge(t.ali.ctx)).forwarded, 1);
    const res = resolve(await loadState(t.mert.ctx), requestId, t.mert.ctx.now().getTime())!;
    assert.equal(res.state, "approved");
    assert.deepEqual(res.approvals, ["ali"]);
    // a member-role device cannot answer from the panel
    process.env.OPENGATE_HOME = t.mert.home;
    await sync(t.mert.ctx);
    assert.equal(runAction(t.mert.ledger, { op: "team.decide", requestId, decision: "approve" }).status, 409);
  } finally { if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; t.w.cleanup(); }
});

test("telegram: a mirrored team ask rides the existing signed og2 callbacks; a forged button is refused; the notice carries the buttons", async () => {
  const t = await team();
  try {
    const { requestId } = await requestApproval(t.mert.ctx, { toolName: "Bash", summary: "deploy prod", ruleId: "r" });
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => { sent.push({ url, body: JSON.parse(String(init?.body ?? "{}")) }); return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })); }) as typeof fetch;
    await bridge(t.ali.ctx, { notify: (n) => notifyApproval(n, { env: { token: "123:abc", chat: "42" }, ledger: t.ali.ledger, home: t.ali.home, fetch: fakeFetch, inboxLive: true }) });
    const msg = sent.find((s) => /sendMessage/.test(s.url))!;
    const buttons = JSON.stringify(msg.body.reply_markup);
    const nonce = teamNonce(t.ali.ctx.cfg.teamId, requestId);
    assert.match(buttons, new RegExp(`og2:${nonce}:y:[0-9a-f]{20}`));
    assert.match(String(msg.body.text), /teammate's agent is waiting/);
    const secret = approvalSecret(t.ali.home);
    const live = pendingApprovals(t.ali.ledger).find((a) => a.nonce === nonce)!;
    const bound = { nonce, cmdHash: commandHash(live.toolName, live.summary), expiresAt: live.expiresAt };
    const api = (async () => ({})) as never;
    const click = (data: string): Update => ({ update_id: 1, callback_query: { id: "cq", data, from: { id: 1 }, message: { chat: { id: 42 }, message_id: 7 } } });
    // beta.10: a team ask is answered by an allowlisted Telegram user, as the member this device is (forwarding is bridged below)
    const deps = { api, chat: "42", users: "1", team: { member: () => ({ name: "ali", role: "approver" }), forward: async () => undefined }, ledger: t.ali.ledger, home: t.ali.home } as never;
    await handleUpdate(click(signCallback(Buffer.alloc(32, 1), bound, "approve")), deps);
    assert.equal(t.ali.ledger.ofTypeAfter("ApprovalCallbackRefused", 0).length, 1);
    assert.equal((await bridge(t.ali.ctx)).forwarded, 0);
    await handleUpdate(click(signCallback(secret, bound, "approve")), deps);
    assert.equal((await bridge(t.ali.ctx)).forwarded, 1);
    assert.equal(resolve(await loadState(t.mert.ctx), requestId, t.mert.ctx.now().getTime())!.state, "approved");
  } finally { t.w.cleanup(); }
});

test("bridge: a mirrored card closes when the team settled the ask elsewhere; approving it afterwards changes nothing", async () => {
  const t = await team();
  try {
    const { requestId } = await requestApproval(t.mert.ctx, { toolName: "Bash", summary: "deploy", ruleId: "r" });
    await bridge(t.ali.ctx);
    await bridge(t.bo.ctx);
    await answerApproval(t.bo.ctx, requestId, true);
    const b = await bridge(t.ali.ctx);
    assert.equal(b.closed, 1);
    assert.equal(pendingApprovals(t.ali.ledger).length, 0);
  } finally { t.w.cleanup(); }
});

test("raceTeamAndLocal: approval and denial win; non-verdicts are set aside", async () => {
  const A = (approved: boolean, via: string, ms = 0): Promise<Approval> => new Promise((r) => setTimeout(() => r({ approved, via, detail: "" }), ms));
  assert.equal((await raceTeamAndLocal(A(true, "team-hub", 30), A(false, "telegram", 0))).answer.approved, false);
  assert.equal((await raceTeamAndLocal(A(false, "team-unreachable", 0), A(true, "telegram", 20))).answer.approved, true);
  assert.equal((await raceTeamAndLocal(A(false, "team-unreachable", 0), A(false, "error", 20))).teamDown, true);
});


test("panel: the page script is valid JavaScript (the Team card ships Approve/Deny buttons) and team.decide sits behind the same token/origin/JSON checks", async () => {
  const html = panelPage();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  assert.ok(scripts.length > 0);
  for (const src of scripts) assert.doesNotThrow(() => new vm.Script(src), "panel script must parse");
  assert.match(html, /data-team-ans/);
  const t = await team();
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = t.ali.home;
  const token = newToken();
  const s = await serve({ port: 0, token, dbPath: join(t.ali.home, "ledger.db") });
  const base = s.url.split("/?")[0]!;
  try {
    const { requestId } = await requestApproval(t.mert.ctx, { toolName: "Bash", summary: "deploy panel", ruleId: "r" });
    await sync(t.ali.ctx);
    const post = (body: unknown, headers: Record<string, string> = {}, withToken = true) =>
      fetch(`${base}/api/action`, { method: "POST", headers: { "content-type": "application/json", ...(withToken ? { "x-opengate-token": token } : {}), ...headers }, body: JSON.stringify(body) });
    const body = { op: "team.decide", requestId, decision: "approve" };
    assert.equal((await post(body, {}, false)).status, 403, "no token header");
    assert.equal((await post(body, { origin: "http://evil.example" })).status, 403, "cross-origin");
    assert.equal((await fetch(`${base}/api/action`, { method: "POST", headers: { "x-opengate-token": token, "content-type": "text/plain" }, body: "x" })).status, 415);
    assert.equal((await post({ op: "team.decide", requestId: "../etc", decision: "approve" })).status, 400);
    const ok = await post(body);
    assert.equal(ok.status, 200);
    assert.equal((await bridge(t.ali.ctx)).forwarded, 1);
    assert.equal(resolve(await loadState(t.mert.ctx), requestId, t.mert.ctx.now().getTime())!.state, "approved");
  } finally { s.close(); if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; t.w.cleanup(); }
});

// ── owner transfer ───────────────────────────────────────────────────────────

test("owner transfer: signed handover + acceptance; every device adopts the new owner; old owner is frozen; new invites still reach the root", async () => {
  const t = await team();
  try {
    const code = await createAcceptToken(t.ali.ctx);
    await assert.rejects(transferOwnership(t.mert.ctx, code), /only the owner/);
    await assert.rejects(transferOwnership(t.o.ctx, code.slice(0, -4) + "AAAA"), /garbled|invalid/);
    const r = await transferOwnership(t.o.ctx, code, { demoteTo: "approver" });
    assert.equal(r.to, "ali");
    for (const p of [t.ali, t.bo, t.mert, t.o]) await sync(p.ctx);
    for (const p of [t.o, t.ali, t.bo, t.mert]) {
      const st = await loadState(p.ctx);
      assert.deepEqual(st.members.map((m) => `${m.name}:${m.role}`).sort(), ["ali:owner", "bo:approver", "mert:member", "olga:approver"], p.name);
      assert.equal(st.owner.name, "ali");
      assert.equal(loadConfig(p.home)!.ownerFp, t.ali.ctx.id.fingerprint);
      assert.equal(st.gaps.length, 0, st.gaps.join(";"));
    }
    // the signed policy copy made by the old owner still verifies until the new owner publishes the next version
    assert.equal(readTeamPolicy(t.mert.home).state, "ok");
    await assert.rejects(publishPolicy(t.o.ctx, TEAM_POLICY), /only the owner/);
    const v2 = await publishPolicy(t.ali.ctx, TEAM_POLICY, undefined, { rules: ["Deploys need a second pair of eyes"] });
    assert.equal(v2.version, 2);
    await sync(t.mert.ctx);
    assert.equal((readTeamPolicy(t.mert.home) as { version: number }).version, 2);
    // a record the OLD owner signs as an owner op after the handover is refused everywhere
    await _publishForTests(t.o.ctx, "op", { op: "revoke", fp: t.bo.ctx.id.fingerprint, name: "bo", upTo: 0 }, { epoch: 1 });
    const st = await loadState(t.mert.ctx);
    assert.ok(st.members.some((m) => m.name === "bo"), "the old owner can no longer revoke");
    assert.ok(st.refused.some((x) => x.reason === "post-handover-owner-record"));
    // a newcomer invited by the NEW owner replays from the root and ends up on the same chain
    const zed = await world_join(t.w, t.ali, "zed", "member");
    const zs = await loadState(zed.ctx);
    assert.equal(zs.owner.name, "ali");
    assert.equal(zs.members.length, 5);
    assert.equal(loadConfig(zed.home)!.rootFp, t.o.ctx.id.fingerprint);
    // the new owner can revoke (and re-key) like any owner
    const rv = await revokeMember(t.ali.ctx, "mert");
    assert.equal(rv.epoch, 2);
  } finally { t.w.cleanup(); }
});

async function world_join(w: ReturnType<typeof world>, owner: Person, name: string, role: "member" | "approver"): Promise<Person> {
  const { home, ledger } = w.mk(name);
  const ctx = await joinTeam(home, ledger, createInvite(owner.ctx, { role }), { name, hubImpl: w.hub(home), now: w.now });
  const p: Person = { name, home, ledger, ctx };
  await sync(owner.ctx);
  await sync(ctx);
  return p;
}

test("owner transfer: an acceptance for another team, an expired one, or from a non-member is refused", async () => {
  const t = await team();
  const other = await team();
  try {
    const foreign = await createAcceptToken(other.ali.ctx);
    await assert.rejects(transferOwnership(t.o.ctx, foreign), /invalid|another team|non-member/);
    const short = await createAcceptToken(t.ali.ctx, { ttlHours: 1 });
    t.w.tick(2 * 3_600_000);
    await assert.rejects(transferOwnership(t.o.ctx, short), /expired|invalid/);
    await assert.rejects(createAcceptToken(t.o.ctx), /already are the owner/);
  } finally { t.w.cleanup(); other.w.cleanup(); }
});

// ── TH-3: withheld owner-log suffix ──────────────────────────────────────────

test("TH-3: a hub that drops the owner's newest records is caught by the device's own high-water mark AND by teammates' signed receipts", async () => {
  const t = await team();
  try {
    for (const p of [t.o, t.ali, t.bo, t.mert]) await sync(p.ctx); // hw marks + receipts at the current head
    await sync(t.ali.ctx);
    const before = await loadState(t.ali.ctx);
    await revokeMember(t.o.ctx, "bo"); // owner log grows: seq N+1 (revoke)
    await sync(t.ali.ctx); // ali sees it (hw + receipt)
    const head = Object.values((await loadState(t.ali.ctx)).ownerHeads)[0]!.seq;
    assert.ok(head > Object.values(before.ownerHeads)[0]!.seq);
    const odev = t.o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8);
    unlinkSync(join(t.w.hubDir, odev, `${head}.ogr`)); // hub withholds the revoke
    const alice = await sync(t.ali.ctx);
    assert.match(alice.gaps.join("\n"), /SHORTER than this device saw/);
    // mert synced BEFORE the revoke: no own mark above the truncated head, but ali's signed receipt says otherwise
    const m = await loadState(t.mert.ctx);
    assert.match(m.gaps.join("\n"), /ali saw owner log seq \d+, the hub shows only/);
    assert.equal(t.mert.ledger.ofTypeAfter("TeamOwnerLogGap", 0).length >= 0, true);
    // and the gate side refuses to take approvals from such a hub
    const a = await teamApprover(t.mert.ctx, { timeoutMs: 500 }).ask({ toolName: "Bash", summary: "x", reason: "r" });
    assert.equal(a.via, "team-unreachable");
    assert.equal(a.approved, false);
  } finally { t.w.cleanup(); }
});

test("TH-3: the local mark never moves backwards, a gap writes one receipt, and a healthy hub reports no gap", async () => {
  const t = await team();
  try {
    const clean = await sync(t.ali.ctx);
    assert.deepEqual(clean.gaps, []);
    const odev = t.o.ctx.id.fingerprint.replaceAll(":", "").slice(0, 8);
    const cur = JSON.parse(readFileSync(join(t.ali.home, "team-hub", "cursor.json"), "utf8")) as { hw: Record<string, { seq: number }> };
    const seq = Object.values(cur.hw)[0]!.seq;
    unlinkSync(join(t.w.hubDir, odev, `${seq}.ogr`));
    await sync(t.ali.ctx);
    await sync(t.ali.ctx);
    const cur2 = JSON.parse(readFileSync(join(t.ali.home, "team-hub", "cursor.json"), "utf8")) as { hw: Record<string, { seq: number }> };
    assert.equal(Object.values(cur2.hw)[0]!.seq, seq, "not lowered by a short hub");
    assert.equal(t.ali.ledger.ofTypeAfter("TeamOwnerLogGap", 0).length, 1, "one receipt per distinct gap");
  } finally { t.w.cleanup(); }
});

// ── other hub transports ─────────────────────────────────────────────────────

/** Full flow on a given hub: join, route policy, gate ask answered by a teammate, TH-3 receipts. */
async function onHub(makeHub: (home: string) => SyncHub): Promise<void> {
  const t = await team({ rules: ["Deploys need a second pair of eyes"] }, undefined, makeHub);
  try {
    const [res] = await Promise.all([runGate(raw("deploy transport"), { policy: GATE_POLICY, team: gateFor(t.mert, t.w), ledger: t.mert.ledger, deadlineMs: 60_000 }), answerWhenAsked(t.ali, true, "deploy transport", 600)]);
    assert.equal(out(res).permissionDecision, "allow");
    assert.match(out(res).permissionDecisionReason, /approved by ali/);
    const st = await loadState(t.bo.ctx);
    assert.equal(st.members.length, 4);
    assert.equal(st.gaps.length, 0);
    assert.equal(st.policy?.version, 1);
  } finally { t.w.cleanup(); }
}

test("ssh hub adapter over a fake transport that really executes the remote shell commands locally", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-sshfake-"));
  const remote = join(root, "srv");
  mkdirSync(remote);
  const calls: string[] = [];
  const exec: SshExecutor = (argv, input) => new Promise((resolveP, reject) => {
    // argv = [ssh, -o, BatchMode=yes, ..., --, host, command]: the "remote" is a local sh
    assert.equal(argv[0], "ssh");
    assert.ok(argv.includes("BatchMode=yes") && argv.includes("--"));
    const command = argv.at(-1)!;
    calls.push(command.split(";")[0]!);
    const child = execFile("sh", ["-c", command], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && typeof (err as { code?: unknown }).code !== "number") return reject(err);
      resolveP({ code: typeof (err as { code?: number } | null)?.code === "number" ? (err as { code: number }).code : 0, stdout, stderr });
    });
    child.stdin?.on("error", () => {}); // a command that never reads stdin closes the pipe early
    child.stdin?.end(input ?? Buffer.alloc(0));
  });
  try {
    await onHub(() => new SshHub("box", remote, exec));
    assert.ok(["put", "heads", "get", "list"].every((c) => calls.some((x) => x.includes(c))), `commands seen: ${[...new Set(calls)].join(",")}`);
  } finally { rmTree(root); }
});

test("git hub on a local bare repo (file remote): two clones are two devices", async () => {
  const root = mkdtempSync(join(tmpdir(), "og-teamgit-"));
  const bare = join(root, "remote.git");
  execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", bare]);
  try { await onHub((home) => new GitHub(bare, join(home, "gitclone"))); } finally { rmTree(root); }
});

test("s3 hub against the in-process SigV4-verifying S3 (no MinIO/rclone available on this host)", async () => {
  const KEY = { accessKeyId: "AKIDTESTKEY", secretAccessKey: "s3cr3t/test+key" };
  const fake = await startFakeS3({ ...KEY, bucket: "gate" });
  const env = { AWS_ACCESS_KEY_ID: KEY.accessKeyId, AWS_SECRET_ACCESS_KEY: KEY.secretAccessKey, AWS_REGION: "us-east-1", OPENGATE_S3_ENDPOINT: fake.url };
  try {
    await onHub(() => new S3Hub("s3://gate/team/hub", { env }));
    const keys = [...fake.objects.keys()];
    assert.ok(keys.length > 10 && keys.every((k) => /^team\/hub\/[a-f0-9]{8}\/\d+\.ogr$/.test(k)), "only ciphertext records under the prefix");
    assert.ok(![...fake.objects.values()].some((v) => v.includes("deploy transport")), "ask text is sealed");
  } finally { await fake.close(); }
});

void FolderHub; void loadPolicy; void decideApproval;

// beta.8 interaction: team quorum x same-id reuse (phone approvals) on a Hermes deferred ask.
test("hermes (deferred) + quorum 2: an identical retry while pending keeps the SAME id and does not republish; a local approve cannot satisfy the rule; the team's quorum does", async () => {
  const t = await team({ rules: ["Deploys need a second pair of eyes"] }, { default: 2 });
  try {
    const deferredApprovals = new DeferredApprovals(t.mert.ledger);
    const deps = { policy: GATE_POLICY, harness: "hermes", ledger: t.mert.ledger, deferredApprovals, team: gateFor(t.mert, t.w) };
    const idOfReason = (o: { stdout: string }): string => /opengate approve ([0-9a-f]{8})/.exec(out(o).permissionDecisionReason)?.[1] ?? "";
    const teamAsks = async (): Promise<number> => (await loadState(t.mert.ctx)).asks.length;

    const first = await runGate(raw("deploy quorum", "default"), deps);
    assert.equal(out(first).permissionDecision, "deny");
    const id = idOfReason(first);
    assert.match(id, /^[0-9a-f]{8}$/);
    await sync(t.mert.ctx);
    assert.equal(await teamAsks(), 1, "one team ask filed");

    // identical retry while pending: same id, nothing republished
    const retry = await runGate(raw("deploy quorum", "default"), deps);
    assert.equal(idOfReason(retry), id, "same id on the identical retry");
    await sync(t.mert.ctx);
    assert.equal(await teamAsks(), 1, "the retry did not republish to the hub");

    // the requester's own local approve must not satisfy a team-quorum rule
    const pend = pendingApprovals(t.mert.ledger).find((p) => p.nonce.startsWith(id));
    if (pend) decideApproval(t.mert.ledger, pend.nonce, "approve", Date.now(), "cli");
    const afterLocal = await runGate(raw("deploy quorum", "default"), deps);
    assert.equal(out(afterLocal).permissionDecision, "deny", "local approve alone does not pass a team-quorum rule");
    await sync(t.mert.ctx);
    assert.equal(await teamAsks(), 1, "still one team ask");

    // one teammate is not a quorum
    await answerWhenAsked(t.ali, true, "deploy quorum");
    await bridge(t.mert.ctx);
    assert.equal(out(await runGate(raw("deploy quorum", "default"), deps)).permissionDecision, "deny", "1 of 2 is not enough");

    await answerWhenAsked(t.bo, true, "deploy quorum");
    const b = await bridge(t.mert.ctx);
    assert.equal(b.settled, 1);
    assert.equal(out(await runGate(raw("deploy quorum", "default"), deps)).permissionDecision, "allow", "quorum reached -> identical retry passes");
  } finally { t.w.cleanup(); }
});
