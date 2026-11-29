/**
 * beta.10: team approvals from the phone and the gate's routing of EVERY kind of ask.
 *  - an `ask` with no rule behind it (policy default, coded ask) is routed to the team like a rule's ask
 *  - a Telegram button on a mirrored team ask: only an explicitly allowlisted Telegram user, as the team member this
 *    device is, with a role that may approve; the press is signed (og2), single-use, and reaches the hub at once
 * All names/ids below are test data; no network (a fake Bot API object).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runGate } from "./gate.ts";
import type { Policy } from "./policy.ts";
import { approvalSecret, commandHash, signCallback } from "./approval-sign.ts";
import { notifyApproval } from "./approval-notify.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { handleUpdate, type Update } from "./telegram-chat.ts";
import { bridge } from "./team-bridge.ts";
import { teamGateFor } from "./team-gate.ts";
import { answerApproval, loadState, pendingAsks, publishPolicy, requestApproval, resolve, sync, teamNonce, type Ctx } from "./team-hub.ts";
import { world } from "./team-hub.testkit.ts";

const ASK_ALL: Policy = { version: 1, default: "ask", rules: [] };
const raw = (command: string, mode = "auto") => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command }, permission_mode: mode });
const out = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };

async function team(route: Record<string, unknown>) {
  const w = world();
  const o = await w.owner();
  const ali = await w.join(o, "ali", "approver");
  const mert = await w.join(o, "mert", "member");
  await publishPolicy(o.ctx, JSON.stringify(ASK_ALL), undefined, route);
  for (const p of [o, ali, mert]) await sync(p.ctx);
  return { w, o, ali, mert };
}

test("gate: an ask with NO rule behind it (policy default) is routed to the team by route.all, and a teammate's approval lets it through", async () => {
  const { w, ali, mert } = await team({ all: true });
  try {
    const gate = teamGateFor(mert.home, mert.ledger, { hub: w.hub(mert.home), now: w.now, pollMs: 40 })!;
    const answer = (async () => {
      for (let i = 0; i < 100; i++) {
        const a = pendingAsks(await loadState(ali.ctx), ali.ctx.id.fingerprint, ali.ctx.now().getTime()).find((x) => !x.mine && !x.answered);
        if (a) { await answerApproval(ali.ctx, a.requestId, true); return; }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("the ask never reached the team");
    })();
    const [res] = await Promise.all([runGate(raw("some unknown tool call"), { policy: ASK_ALL, team: gate, ledger: mert.ledger, deadlineMs: 20_000 }), answer]);
    assert.equal(out(res).permissionDecision, "allow");
    assert.match(out(res).permissionDecisionReason, /via team-hub \(approved by ali\)/);
  } finally { w.cleanup(); }
});

test("gate: an oversize call (fast ask, beta.10) is routed to the team too - the team sees the size, never the body", async () => {
  const { w, ali, mert } = await team({ all: true });
  try {
    const gate = teamGateFor(mert.home, mert.ledger, { hub: w.hub(mert.home), now: w.now, pollMs: 40 })!;
    const big = "echo " + "a".repeat(2_000_000);
    const seen = (async () => {
      for (let i = 0; i < 100; i++) {
        const a = pendingAsks(await loadState(ali.ctx), ali.ctx.id.fingerprint, ali.ctx.now().getTime()).find((x) => !x.mine && !x.answered);
        if (a) { await answerApproval(ali.ctx, a.requestId, false); return a.summary; }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error("no ask");
    })();
    const [res, summary] = await Promise.all([runGate(raw(big), { policy: { version: 1, default: "allow", rules: [] }, team: gate, ledger: mert.ledger, deadlineMs: 20_000 }), seen]);
    assert.equal(out(res).permissionDecision, "deny");
    assert.match(summary, /not analysed/);
    assert.ok(summary.length < 300);
  } finally { w.cleanup(); }
});

type Seam = NonNullable<Parameters<typeof handleUpdate>[1]["team"]>;
async function mirrored() {
  const t = await team({ all: true });
  const { requestId } = await requestApproval(t.mert.ctx, { toolName: "Bash", summary: "deploy prod", ruleId: "r" });
  await bridge(t.ali.ctx, { notify: (n) => notifyApproval(n, { env: { token: "123:abc", chat: "42" }, ledger: t.ali.ledger, home: t.ali.home, fetch: (async () => new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }))) as typeof fetch, inboxLive: true }) });
  const nonce = teamNonce(t.ali.ctx.cfg.teamId, requestId);
  const live = pendingApprovals(t.ali.ledger).find((a) => a.nonce === nonce)!;
  const bound = { nonce, cmdHash: commandHash(live.toolName, live.summary), expiresAt: live.expiresAt };
  const click = (from: number, decision: "approve" | "deny" = "approve", key = approvalSecret(t.ali.home)): Update => ({ update_id: 1, callback_query: { id: "cq", data: signCallback(key, bound, decision), from: { id: from }, message: { chat: { id: 42 }, message_id: 7 } } });
  const seam = (c: Ctx = t.ali.ctx, name = "ali", role = "approver"): Seam => ({ member: () => ({ name, role }), forward: () => bridge(c) });
  const calls: string[] = [];
  const api = (async (m: string) => { calls.push(m); return {}; }) as never;
  const deps = (users: string | undefined, team: Seam | undefined) => ({ api, chat: "42", ledger: t.ali.ledger, home: t.ali.home, ...(users !== undefined ? { users } : {}), ...(team ? { team } : {}) }) as Parameters<typeof handleUpdate>[1];
  const state = async () => resolve(await loadState(t.mert.ctx), requestId, t.mert.ctx.now().getTime())!.state;
  const decisions = () => t.ali.ledger.ofTypeAfter("ApprovalDecision", 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>).filter((p) => p.nonce === nonce);
  const refusals = () => t.ali.ledger.ofTypeAfter("ApprovalCallbackRefused", 0).map((e) => JSON.parse(e.payload ?? "{}") as { reason: string });
  return { ...t, nonce, click, seam, deps, state, decisions, refusals, requestId };
}

test("telegram: a team approval needs an explicit Telegram user allowlist (a bare chat is not an approver)", async () => {
  const m = await mirrored();
  try {
    await handleUpdate(m.click(7), m.deps(undefined, m.seam()));
    assert.deepEqual(m.refusals().map((r) => r.reason), ["team-needs-user-allowlist"]);
    assert.equal(m.decisions().length, 0);
    assert.equal(await m.state(), "pending");
    // an unrelated user in a listed chat
    await handleUpdate(m.click(8), m.deps("7", m.seam()));
    assert.equal(m.refusals().at(-1)!.reason, "wrong-user");
    assert.equal(m.decisions().length, 0);
  } finally { m.w.cleanup(); }
});

test("telegram: the allowlisted user approves AS the member this device is; the receipt names both; the hub has it at once", async () => {
  const m = await mirrored();
  try {
    await handleUpdate(m.click(7), m.deps("7", m.seam()));
    const d = m.decisions();
    assert.equal(d.length, 1);
    assert.equal(d[0]!.via, "telegram");
    assert.equal(d[0]!.from, 7);
    assert.equal(d[0]!.member, "ali");
    assert.equal(await m.state(), "approved", "forwarded to the hub by the button press itself, no separate watch loop needed");
    assert.deepEqual(resolve(await loadState(m.mert.ctx), m.requestId, m.mert.ctx.now().getTime())!.approvals, ["ali"]);
  } finally { m.w.cleanup(); }
});

test("telegram: replay-safe - the same signed button twice, or a deny after the approve, changes nothing", async () => {
  const m = await mirrored();
  try {
    await handleUpdate(m.click(7), m.deps("7", m.seam()));
    await handleUpdate(m.click(7), m.deps("7", m.seam()));
    await handleUpdate(m.click(7, "deny"), m.deps("7", m.seam()));
    assert.equal(m.decisions().length, 1);
    assert.equal(await m.state(), "approved");
    assert.ok(m.refusals().length >= 2);
    // a button signed with another key is refused before anything else
    const m2 = await mirrored();
    try {
      await handleUpdate(m2.click(7, "approve", Buffer.alloc(32, 9)), m2.deps("7", m2.seam()));
      assert.equal(m2.decisions().length, 0);
      assert.equal(await m2.state(), "pending");
    } finally { m2.w.cleanup(); }
  } finally { m.w.cleanup(); }
});

test("telegram: a device that is not an approver / not in a team cannot answer a team ask from the phone", async () => {
  const m = await mirrored();
  try {
    await handleUpdate(m.click(7), m.deps("7", m.seam(m.mert.ctx, "mert", "member")));
    assert.equal(m.refusals().at(-1)!.reason, "not-a-team-approver");
    await handleUpdate(m.click(7), m.deps("7", undefined));
    assert.equal(m.refusals().at(-1)!.reason, "team-not-configured");
    assert.equal(m.decisions().length, 0);
    assert.equal(await m.state(), "pending");
  } finally { m.w.cleanup(); }
});

test("telegram: an ordinary (non-team) ask keeps working without a user allowlist", async () => {
  const w = world();
  const o = await w.owner();
  try {
    const nonce = "a".repeat(24);
    const expiresAt = Date.now() + 120_000;
    o.ledger.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalRequested", toolName: "Bash", cwd: null, payload: { via: "telegram", nonce, expiresAt, toolName: "Bash", summary: "ls", reason: "r", cmdHash: commandHash("Bash", "ls") } });
    const bound = { nonce, cmdHash: commandHash("Bash", "ls"), expiresAt };
    const api = (async () => ({})) as never;
    await handleUpdate({ update_id: 1, callback_query: { id: "c", data: signCallback(approvalSecret(o.home), bound, "approve"), from: { id: 5 }, message: { chat: { id: 42 }, message_id: 1 } } }, { api, chat: "42", ledger: o.ledger, home: o.home } as never);
    assert.equal(o.ledger.ofTypeAfter("ApprovalDecision", 0).length, 1);
  } finally { w.cleanup(); }
});
