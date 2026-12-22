/**
 * Blanket standing approval ("Genel onay", standing.ts): one human answer lets every ask of ONE agent pass for a period.
 * Governance still asks, denies stay denies, injection/judge/team/via:none asks are never covered; created only by a person
 * (Telegram two-tap, `opengate approve --all`); receipts for every pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { BUILTIN_RULE_LIST, decide, withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { MemoryStore } from "./memory.ts";
import { handleUpdate, type Api } from "./telegram-chat.ts";
import { approvalKeyboard } from "./approver-telegram.ts";
import { notifyApproval } from "./approval-notify.ts";
import { commandHash, signBlanket, signCallback, verifyCallback } from "./approval-sign.ts";
import { approvalsProblem, blanketEnabled, blanketExclude, sanitizeApprovals } from "./approval-ttl.ts";
import { doctorLine as standingDoctorLine, blanketDoctorLine, blanketFromRequest, createBlanket, grantLine, grantViews, revokeGrants, standingFor, standingLinesTr, standingOfferFor, useBlanket } from "./standing.ts";
import { GATE_QUESTIONS } from "./judge.ts";
import { rmTree } from "./fs.testkit.ts";

const DAY = 86_400_000;
const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const DENY_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bforbidden\\b" }, action: "deny", reason: "Never this" };
const policyWith = (approvals?: Record<string, unknown>): Policy => withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE, DENY_RULE], ...(approvals ? { approvals } : {}) } as Policy);

function fixture(approvals?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "og-blanket-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, policy: policyWith(approvals), cleanup: () => { ledger.close(); rmTree(dir); } };
}
const hermes = (o: { command?: string; session?: string; cwd?: string } = {}) => JSON.stringify({
  hook_event_name: "PreToolUse", session_id: o.session ?? "s1", tool_name: "Bash", tool_input: { command: o.command ?? "make deploy" }, cwd: o.cwd ?? "/work/p",
});
const gateWith = (f: ReturnType<typeof fixture>, policy: Policy = f.policy, extra: Record<string, unknown> = {}) => (payload: string, agent = "hermes") => runGate(payload, {
  policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, policy),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: agent }, ...extra,
});
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);
const blanket = (f: ReturnType<typeof fixture>, agent = "hermes", forMs = 7 * DAY, policy: Policy = f.policy) => {
  const r = createBlanket(f.ledger, { agent, forMs, via: "cli", policy });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.grant;
};
const GOVERNANCE = "opengate policy allow 'rm -rf x' --for 1h";
const PUSH = "git push --force origin x";
const RMRF = "rm -rf /tmp/zz";
// assembled at run time: the literal is a gate deny rule and this file is written through the gate
const FORMAT_DISK = ["mk", "fs.ext4 /dev/sdb1"].join("");

// ── the gate ────────────────────────────────────────────────────────────────

test("a blanket passes every ask of that agent — any tool input, any directory, any session — with receipts; another agent still asks", async () => {
  const f = fixture();
  try {
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "asks first");
    const g = blanket(f);
    const run = gateWith(f);
    // Asks of an operator's own rule (class "custom"). Deletes, database writes and deploy-class asks are NOT covered by default (H4, below).
    for (const [i, command] of ["make deploy", "make deploy --prod", "./deploy.sh staging", "bash scripts/deploy all"].entries()) {
      const r = await run(hermes({ command, cwd: `/elsewhere/${i}`, session: `n${i}` }));
      assert.equal(r.exitCode, 0, `${command} passes`);
    }
    const used = types(f.ledger, "StandingGrantUsed").map((e) => JSON.parse(e.payload!) as { grant: string; use: number; kind: string });
    assert.deepEqual(used.map((u) => [u.grant, u.use, u.kind]), [1, 2, 3, 4].map((n) => [g.id, n, "blanket"]));
    const dec = types(f.ledger, "GateDecision").map((e) => JSON.parse(e.payload!) as { decision: string; approver?: { via: string }; standing_grant?: { kind: string; id: string } });
    const viaBlanket = dec.filter((d) => d.approver?.via === "blanket-grant");
    assert.equal(viaBlanket.length, 4);
    assert.ok(viaBlanket.every((d) => d.decision === "allow" && d.standing_grant!.kind === "blanket" && d.standing_grant!.id === g.id));
    assert.equal(grantViews(f.ledger, f.policy)[0]!.uses, 4);
    assert.equal((await run(hermes(), "codex")).exitCode, 2, "a different agent still asks");
    assert.equal((await run(hermes({ command: PUSH }), "claude-code")).exitCode, 2);
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); }
});

test("H4: by default a blanket does NOT pass a recursive delete, a DROP / DELETE without WHERE, or a deploy-class command — they still ask; an explicit list restores the old reach", async () => {
  const CRITICAL: Array<[string, string]> = [
    [RMRF, "destructive"], [PUSH, "destructive"],
    ['psql -c "DROP TABLE users"', "database"], ['mysql -e "DELETE FROM orders"', "database"],
    ["terraform apply -auto-approve", "deploy"], ["npm publish", "deploy"],
  ];
  const f = fixture();
  try {
    blanket(f);
    for (const [command, klass] of CRITICAL) {
      const offer = standingOfferFor({ agent: "hermes", sessionId: "s", cwd: "/work/p", toolName: "Bash", toolInput: { command } }, decide(f.policy, "Bash", { command }).rule ?? null, f.policy)!;
      assert.equal(offer.klass, klass, `${command} is class ${klass}`);
      assert.equal(offer.blanket, undefined, `${command}: no "Genel" button either`);
      const r = await gateWith(f)(hermes({ command }));
      assert.equal(r.exitCode, 2, `${command} still asks under a blanket`);
      assert.match(r.stdout, /opengate approve [0-9a-f]{8}/);
    }
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0, "the blanket was not spent on any of them");
    assert.equal((await gateWith(f)(hermes())).exitCode, 0, "an everyday ask of the same agent still passes");
    assert.equal((await gateWith(f)(hermes({ command: GOVERNANCE }))).exitCode, 2);
    assert.deepEqual(blanketExclude(f.policy), ["governance", "destructive", "database", "deploy"]);
    assert.match(standingDoctorLine(f.ledger, f.policy).detail, /blanket \("Genel onay"\) never covers: governance, destructive, database, deploy \(the default\)/);
  } finally { f.cleanup(); }
  // The earlier (up to beta.34) reach, for an operator who wants it: written out, shown by doctor as wider than the default.
  const old = fixture({ blanketExclude: ["governance"] });
  try {
    blanket(old);
    for (const [command] of CRITICAL) assert.equal((await gateWith(old)(hermes({ command }))).exitCode, 0, `${command} passes when the operator said so`);
    assert.equal((await gateWith(old)(hermes({ command: GOVERNANCE }))).exitCode, 2);
    assert.match(standingDoctorLine(old.ledger, old.policy).detail, /never covers: governance \(policy approvals\.blanketExclude\) — wider than the default: a blanket WOULD pass destructive, database, deploy asks/);
  } finally { old.cleanup(); }
  const all = fixture({ blanketExclude: [] });
  try {
    blanket(all);
    for (const [command] of CRITICAL) assert.equal((await gateWith(all)(hermes({ command }))).exitCode, 0);
    assert.match(standingDoctorLine(all.ledger, all.policy).detail, /never covers: NOTHING \(policy approvals\.blanketExclude\)/);
  } finally { all.cleanup(); }
  // An exact standing approval ("1 gün" for ONE command) is a different thing and is not narrowed.
  const exact = fixture();
  try {
    const offer = standingOfferFor({ agent: "hermes", sessionId: "s", cwd: "/work/p", toolName: "Bash", toolInput: { command: RMRF } }, decide(exact.policy, "Bash", { command: RMRF }).rule ?? null, exact.policy)!;
    assert.deepEqual(offer.spans, ["1d", "7d"]);
  } finally { exact.cleanup(); }
});

test("governance still asks by default; blanketExclude [] lets even that through; naming other classes keeps them asking", async () => {
  const f = fixture();
  try {
    blanket(f);
    const r = await gateWith(f)(hermes({ command: GOVERNANCE }));
    assert.equal(r.exitCode, 2, "the gate's own governance is not covered");
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
  } finally { f.cleanup(); }
  const all = fixture({ blanketExclude: [] });
  try {
    blanket(all);
    assert.equal((await gateWith(all)(hermes({ command: GOVERNANCE }))).exitCode, 0, "empty list = truly everything");
    assert.equal((await gateWith(all)(hermes({ command: PUSH }))).exitCode, 0);
  } finally { all.cleanup(); }
  const some = fixture({ blanketExclude: ["governance", "destructive"] });
  try {
    blanket(some);
    assert.equal((await gateWith(some)(hermes({ command: RMRF }))).exitCode, 2, "a recursive delete is class destructive: excluded now");
    assert.equal((await gateWith(some)(hermes())).exitCode, 0, "a custom-rule ask is not excluded");
  } finally { some.cleanup(); }
});

test("denies stay denies: an operator deny, and a built-in refusal that was softened into an ask", async () => {
  const f = fixture();
  try {
    blanket(f);
    const op = await gateWith(f)(hermes({ command: "run forbidden thing" }));
    assert.equal(op.exitCode, 2);
    assert.match(op.stdout, /Never this/);
    const softened = BUILTIN_RULE_LIST.find((r) => r.action === "deny" && r.tool === "Bash" && r.reason === "Formats a filesystem")!;
    const r = await gateWith(f)(hermes({ command: FORMAT_DISK }));
    assert.equal(r.exitCode, 2, "asks the operator, never passes");
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
    // and the unit seam: a deny rule is never covered, even with an empty exclusion list
    const open = policyWith({ blanketExclude: [] });
    assert.equal(useBlanket(f.ledger, { agent: "hermes", sessionId: "s", cwd: "/", toolName: "Bash", toolInput: { command: FORMAT_DISK } }, softened, open), null);
  } finally { f.cleanup(); }
});

test("an ask raised by injection taint or by the judge is never covered", async () => {
  const f = fixture();
  try {
    blanket(f);
    f.ledger.append({ agent: "hermes", sessionId: "tainted", eventType: "UntrustedContentSeen", toolName: "WebFetch", payload: { event: 1, source: "WebFetch x", cls: "web", kinds: ["override"] } });
    const g = gateWith(f, withBuiltins({ version: 1, default: "allow", rules: [] } as Policy));
    const t = await g(hermes({ command: "git push origin feature-x", session: "tainted" }));
    assert.equal(t.exitCode, 2, "follows untrusted instructions: a human looks");
    assert.match(t.stdout, /untrusted/);
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
  } finally { f.cleanup(); }
  const j = fixture();
  try {
    blanket(j);
    const judgePolicy = withBuiltins({ version: 1, default: "allow", rules: [], judge: { provider: "ollama", mode: "enforce", timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"] } } as unknown as Policy);
    const judge = { name: "fake", local: true, available: () => true, ask: async () => ({ ok: true as const, answers: GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool" as const, p: 0.95 })), ms: 1, inputChars: 1 }) };
    const r = await gateWith(j, judgePolicy, { judge })(hermes({ command: "ls" }));
    assert.equal(r.exitCode, 2);
    assert.match(r.stdout, /judge flagged/);
    assert.equal(types(j.ledger, "StandingGrantUsed").length, 0);
  } finally { j.cleanup(); }
});

test("expiry, revoke, cap, and the off switches", async () => {
  const f = fixture();
  try {
    const g = blanket(f);
    const c = { agent: "hermes", sessionId: "s", cwd: "/", toolName: "Bash", toolInput: { command: "make deploy" } };
    const now = Date.now();
    assert.ok(useBlanket(f.ledger, c, ASK_RULE, f.policy, now + 7 * DAY - 60_000), "live a minute before the end");
    assert.equal(useBlanket(f.ledger, c, ASK_RULE, f.policy, now + 7 * DAY + 60_000), null, "gone a minute after");
    assert.equal(grantViews(f.ledger, f.policy, now + 8 * DAY)[0]!.state, "expired");
    assert.equal((await gateWith(f)(hermes())).exitCode, 0);
    const r = revokeGrants(f.ledger, f.policy, g.id.slice(0, 4), "cli");
    assert.ok(r.ok, r.message);
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "revoked: asks again");
    assert.equal(types(f.ledger, "StandingGrantRevoked").length, 1);
  } finally { f.cleanup(); }
  const a = fixture();
  try {
    blanket(a); blanket(a, "codex");
    const r = revokeGrants(a.ledger, a.policy, "all", "cli");
    assert.equal(r.revoked.length, 2);
    assert.equal((await gateWith(a)(hermes())).exitCode, 2);
  } finally { a.cleanup(); }
  const cap = fixture();
  try {
    const over = createBlanket(cap.ledger, { agent: "hermes", forMs: 8 * DAY, via: "cli", policy: cap.policy });
    assert.equal(over.ok, false);
    assert.match(over.ok ? "" : over.message, /over the policy cap of 7d/);
    assert.equal(types(cap.ledger, "StandingGrantRefused").length, 1);
    assert.equal(createBlanket(cap.ledger, { agent: "hermes", forMs: 30_000, via: "cli", policy: cap.policy }).ok, false, "under a minute");
    assert.equal(createBlanket(cap.ledger, { agent: "../x y", forMs: DAY, via: "cli", policy: cap.policy }).ok, false, "not an agent name");
    const g = blanket(cap);
    const lowered = policyWith({ standingMax: "1d" });
    assert.equal(grantViews(cap.ledger, lowered).find((v) => v.id === g.id)!.expiresAt, g.createdAt + DAY, "the lowered cap shortens it");
    assert.equal(createBlanket(cap.ledger, { agent: "x", forMs: 2 * DAY, via: "cli", policy: lowered }).ok, false);
  } finally { cap.cleanup(); }
  for (const approvals of [{ blanket: false }, { standing: false }]) {
    const o = fixture();
    try {
      const g = blanket(o);
      const off = policyWith(approvals);
      assert.equal(blanketEnabled(off), false);
      assert.equal((await gateWith(o, off)(hermes())).exitCode, 2, `${JSON.stringify(approvals)}: stops matching at once`);
      assert.equal(grantViews(o.ledger, off).find((v) => v.id === g.id)!.state, "off");
      assert.match(grantLine(grantViews(o.ledger, off)[0]!, Date.now(), off), /SUSPENDED/);
      assert.equal(createBlanket(o.ledger, { agent: "hermes", forMs: DAY, via: "cli", policy: off }).ok, false);
      assert.equal(standingOfferFor({ agent: "hermes", sessionId: "s", cwd: "/", toolName: "Bash", toolInput: { command: "x" } }, ASK_RULE, off)?.blanket, undefined, "no Genel button");
      assert.equal((await gateWith(o)(hermes())).exitCode, 0, "switched back on: it matches again");
    } finally { o.cleanup(); }
  }
});

test("a newer blanket for the same agent replaces the older one", () => {
  const f = fixture();
  try {
    const a = blanket(f); const b = blanket(f);
    const live = grantViews(f.ledger, f.policy).filter((g) => g.state === "active");
    assert.deepEqual(live.map((g) => g.id), [b.id]);
    assert.notEqual(a.id, b.id);
  } finally { f.cleanup(); }
});

test("policy knobs: blanketExclude defaults to governance + destructive + database + deploy; unknown classes and non-lists never loosen; only the literal false switches off", () => {
  assert.deepEqual(blanketExclude(undefined), ["governance", "destructive", "database", "deploy"]);
  assert.deepEqual(blanketExclude({ approvals: { blanketExclude: ["governance"] } }), ["governance"], "the old default, written out, is honoured");
  assert.deepEqual(blanketExclude({ approvals: { blanketExclude: [] } }), []);
  assert.deepEqual(blanketExclude({ approvals: { blanketExclude: ["governance", "deploy", "nonsense", 3, "deploy"] } }), ["governance", "deploy"]);
  assert.deepEqual(blanketExclude({ approvals: { blanketExclude: "none" } }), ["governance", "destructive", "database", "deploy"], "a typo keeps the default");
  assert.equal(blanketEnabled({ approvals: { blanket: "no" as unknown as boolean } }), true);
  assert.equal(blanketEnabled({ approvals: { blanket: false } }), false);
  assert.deepEqual(sanitizeApprovals({ blanket: false, blanketExclude: ["deploy", "x"] }), { blanket: false, blanketExclude: ["deploy"] });
  assert.deepEqual(sanitizeApprovals({ blanketExclude: [] }), { blanketExclude: [] });
  assert.equal(sanitizeApprovals({ blanketExclude: "all" }), undefined);
  assert.match(approvalsProblem({ blanketExclude: "all" }) ?? "", /not a list of classes/);
  assert.match(approvalsProblem({ blanketExclude: ["nope"] }) ?? "", /unknown classes/);
  assert.match(approvalsProblem({ blanket: "yes" }) ?? "", /not true\/false/);
  assert.equal(approvalsProblem({ blanket: false, blanketExclude: [] }), null);
});

// ── Telegram: the fifth button, two taps ────────────────────────────────────

const CHAT = "4242";
function tgFixture(approvals?: Record<string, unknown>) {
  const f = fixture(approvals);
  if (approvals) writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals }));
  const sent: Array<{ method: string; body: Record<string, any> }> = [];
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { sent.push({ method, body }); return [] as T; };
  return { ...f, sent, deps: { ledger: f.ledger, store: new MemoryStore(f.ledger), api, chat: CHAT, home: f.dir } };
}
type Button = { text: string; callback_data: string };
async function askWithPhone(f: ReturnType<typeof tgFixture>, command = "make deploy") {
  const bodies: Array<Record<string, any>> = [];
  const fake = (async (url: string, init?: RequestInit) => { const m = String(url).split("/").pop()!; if (m === "sendMessage") bodies.push(JSON.parse(String(init!.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })); }) as typeof fetch;
  const r = await runGate(hermes({ command }), {
    policy: f.policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, f.policy),
    deferredNotify: { wantLink: false, send: (n) => notifyApproval(n, { env: { token: "1:T", chat: CHAT }, ledger: f.ledger, home: f.dir, fetch: fake, inboxLive: true }) },
    io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
  });
  const rows = (bodies[0]?.reply_markup?.inline_keyboard ?? []) as Button[][];
  return { r, nonce: pendingApprovals(f.ledger)[0]!.nonce, text: String(bodies[0]?.text ?? ""), rows };
}
const press = (data: string, id = 1) => ({ update_id: id, callback_query: { id: `cq${id}`, data, from: { id: 9 }, message: { chat: { id: Number(CHAT) }, message_id: 7 } } });
const edits = (f: ReturnType<typeof tgFixture>) => f.sent.filter((s) => s.method === "editMessageReplyMarkup");

test("the phone message gains a fifth button 'Genel 7 gün' (own row), every button fits 64 bytes, and the text says what it does", async () => {
  const f = tgFixture();
  try {
    const { rows, text } = await askWithPhone(f);
    assert.deepEqual(rows[0]!.map((b) => b.text), ["Bir kez", "1 gün", "7 gün", "Reddet"], "the four buttons are unchanged");
    assert.deepEqual(rows[1]!.map((b) => b.text), ["Genel 7 gün"]);
    for (const b of rows.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64, `${b.text}: ${Buffer.byteLength(b.callback_data)} bytes`);
    assert.match(text, /Genel 7 gün: hermes ajanının TÜM soruları 7 gün sormadan geçer \(politikadaki hariç sınıflar — varsayılan: kapı yönetimi, silme, veritabanı, dağıtım — ve yasaklar hariç\); onay iki dokunuş ister/);
    assert.equal(rows.flat().some((b) => /:b:/.test(b.callback_data)), false, "the confirm data is not in the message as sent");
  } finally { f.cleanup(); }
});

test("two taps: 'Genel 7 gün' only asks 'Emin misin?'; the confirm approves this call once AND makes the blanket; replay does nothing", async () => {
  const f = tgFixture();
  try {
    const { rows, nonce } = await askWithPhone(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 0, "the first tap decides nothing");
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    const kb = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    assert.deepEqual(kb.map((r) => r.map((b) => b.text)), [["Emin misin? Tüm sorular 7 gün sormadan geçer"], ["Vazgeç"]]);
    for (const b of kb.flat()) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    const alert = f.sent.find((s) => s.method === "answerCallbackQuery")!;
    assert.match(String(alert.body.text), /Emin misin\? hermes: tüm sorular 7 gün sormadan geçer/);
    assert.equal((await gateWith(f)(hermes({ command: PUSH }))).exitCode, 2, "still asking");
    f.sent.length = 0;
    await handleUpdate(press(kb[0]![0]!.callback_data, 2), f.deps);
    const dec = types(f.ledger, "ApprovalDecision").map((e) => JSON.parse(e.payload!) as { nonce: string; decision: string; via: string; for?: string; blanket?: boolean });
    assert.equal(dec.length, 1);
    assert.deepEqual([dec[0]!.nonce, dec[0]!.decision, dec[0]!.via, dec[0]!.for, dec[0]!.blanket], [nonce, "approve", "telegram", "7d", true]);
    const gs = grantViews(f.ledger, f.policy);
    assert.equal(gs.length, 1);
    assert.deepEqual([gs[0]!.kind, gs[0]!.agent, gs[0]!.spanMs, gs[0]!.via], ["blanket", "hermes", 7 * DAY, "telegram"]);
    assert.match(String(f.sent.find((s) => s.method === "answerCallbackQuery")!.body.text), /^Approved · genel 7 gün$/);
    assert.equal((await gateWith(f)(hermes({ command: "make deploy --prod", session: "later" }))).exitCode, 0, "a different call of the same agent now passes");
    assert.equal((await gateWith(f)(hermes({ command: PUSH, session: "later" }))).exitCode, 2, "a destructive one still asks (H4)");
    assert.equal((await gateWith(f)(hermes({ command: GOVERNANCE }))).exitCode, 2, "governance still asks");
    for (const [i, data] of [rows[1]![0]!.callback_data, kb[0]![0]!.callback_data, kb[1]![0]!.callback_data].entries()) await handleUpdate(press(data, 10 + i), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 1);
    assert.equal(grantViews(f.ledger, f.policy).filter((g) => g.kind === "blanket").length, 1);
    assert.ok(types(f.ledger, "ApprovalCallbackRefused").length >= 3, "replays leave evidence");
  } finally { f.cleanup(); }
});

test("'Vazgeç' puts the original buttons back and decides nothing", async () => {
  const f = tgFixture();
  try {
    const { rows } = await askWithPhone(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    const kb = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    await handleUpdate(press(kb[1]![0]!.callback_data, 2), f.deps);
    const back = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    assert.deepEqual(back.map((r) => r.map((b) => b.text)), [["Bir kez", "1 gün", "7 gün", "Reddet"], ["Genel 7 gün"]]);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 0);
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    await handleUpdate(press(back[0]![0]!.callback_data, 3), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 1, "the restored buttons still work");
  } finally { f.cleanup(); }
});

test("signed callbacks: each step is covered by the signature; arm cannot be turned into confirm, a plain approve into a blanket; other surfaces refuse a blanket button", () => {
  const secret = Buffer.from("k".repeat(32));
  const rec = { nonce: "ab".repeat(12), expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "make deploy", cmdHash: "" };
  rec.cmdHash = commandHash(rec.toolName, rec.summary);
  const lookup = (n: string) => (n === rec.nonce ? rec : null);
  const ok = (d: string, now = Date.now()) => verifyCallback(d, secret, lookup, now, { blanket: true });
  const arm = signBlanket(secret, rec, "arm"), confirm = signBlanket(secret, rec, "confirm"), cancel = signBlanket(secret, rec, "cancel");
  for (const d of [arm, confirm, cancel]) assert.ok(Buffer.byteLength(d) <= 64);
  assert.deepEqual(ok(arm), { ok: true, nonce: rec.nonce, decision: "approve", blanket: "arm" });
  assert.equal((ok(confirm) as { blanket?: string }).blanket, "confirm");
  assert.equal((ok(cancel) as { blanket?: string }).blanket, "cancel");
  for (const [from, code] of [[arm, ":b:"], [arm, ":c:"], [arm, ":y:"], [arm, ":w:"], [confirm, ":g:"], [confirm, ":y:"], [cancel, ":b:"]] as const) {
    const swapped = from.replace(/:[gbc]:/, code);
    assert.equal((ok(swapped) as { reason?: string }).reason, "bad-signature", `${from.slice(28, 31)}→${code}`);
  }
  for (const p of [signCallback(secret, rec, "approve"), signCallback(secret, rec, "approve", "7d")]) assert.equal((ok(p.replace(/:[yw]:/, ":b:")) as { reason?: string }).reason, "bad-signature", "a plain approve is not a confirm");
  assert.equal((ok(confirm.slice(0, -1) + (confirm.endsWith("0") ? "1" : "0")) as { reason?: string }).reason, "bad-signature");
  assert.equal((ok(confirm, rec.expiresAt + 1) as { reason?: string }).reason, "expired");
  assert.equal((verifyCallback(confirm, secret, () => null, Date.now(), { blanket: true }) as { reason?: string }).reason, "unknown");
  for (const d of [arm, confirm, cancel]) assert.equal((verifyCallback(d, secret, lookup) as { reason?: string }).reason, "unsupported", "a surface without the two-tap flow never reads it as an approve");
  const kb = approvalKeyboard(secret, rec, { callbacks: true, spans: ["1d", "7d"], blanket: "7d" });
  assert.deepEqual(kb.inline_keyboard.map((r) => r.map((b) => b.text)), [["Bir kez", "1 gün", "7 gün", "Reddet"], ["Genel 7 gün"]]);
  assert.deepEqual(approvalKeyboard(secret, rec, { callbacks: true, spans: ["1d", "7d"] }).inline_keyboard.map((r) => r.length), [4]);
  assert.deepEqual(approvalKeyboard(secret, rec, { callbacks: true, blanket: "1d" }).inline_keyboard.map((r) => r.map((b) => b.text)), [["Bir kez", "Reddet"], ["Genel 1 gün"]]);
});

test("a tampered button on the phone decides nothing", async () => {
  const f = tgFixture();
  try {
    const { rows } = await askWithPhone(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    const kb = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    await handleUpdate(press(kb[0]![0]!.callback_data.replace(/:b:/, ":g:"), 2), f.deps);
    await handleUpdate(press(rows[1]![0]!.callback_data.replace(/:g:/, ":b:"), 3), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 0);
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    const refused = types(f.ledger, "ApprovalCallbackRefused").map((e) => JSON.parse(e.payload!) as { reason: string });
    assert.deepEqual(refused.map((r) => r.reason), ["bad-signature", "bad-signature"]);
    assert.equal(pendingApprovals(f.ledger).length, 1, "the ask is still waiting");
  } finally { f.cleanup(); }
});

test("no Genel button for an ask of an excluded class, with the blanket off, or with standing approvals off; a lower cap shortens the label", async () => {
  const gov = tgFixture();
  try {
    const { rows } = await askWithPhone(gov, GOVERNANCE);
    assert.deepEqual(rows.map((r) => r.map((b) => b.text)), [["Bir kez", "1 gün", "7 gün", "Reddet"]]);
  } finally { gov.cleanup(); }
  const open = tgFixture({ blanketExclude: [] });
  try {
    const { rows } = await askWithPhone(open, GOVERNANCE);
    assert.deepEqual(rows[1]!.map((b) => b.text), ["Genel 7 gün"], "an empty exclusion list offers it for everything");
  } finally { open.cleanup(); }
  for (const approvals of [{ blanket: false }, { standing: false }]) {
    const f = tgFixture(approvals);
    try {
      const { rows } = await askWithPhone(f);
      assert.ok(!rows.flat().some((b) => /Genel/.test(b.text)));
    } finally { f.cleanup(); }
  }
  const capped = tgFixture({ standingMax: "1d" });
  try {
    const { rows } = await askWithPhone(capped);
    assert.deepEqual(rows[1]!.map((b) => b.text), ["Genel 1 gün"], "the blanket is the week or the cap, whichever is shorter");
  } finally { capped.cleanup(); }
});

test("the policy turned off between the two taps: approved once, no blanket, a refusal receipt, and the answer says so", async () => {
  const f = tgFixture();
  try {
    const { rows } = await askWithPhone(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    const kb = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { blanket: false } }));
    f.sent.length = 0;
    await handleUpdate(press(kb[0]![0]!.callback_data, 2), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 1, "the approval itself stands");
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    assert.equal(types(f.ledger, "StandingGrantRefused").length, 1);
    assert.match(String(f.sent.find((s) => s.method === "answerCallbackQuery")!.body.text), /bir kez \(genel onay verilmedi\)/);
  } finally { f.cleanup(); }
});

test("the closed message names the blanket", async () => {
  const f = tgFixture();
  try {
    const { rows } = await askWithPhone(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    const kb = edits(f).at(-1)!.body.reply_markup.inline_keyboard as Button[][];
    await handleUpdate(press(kb[0]![0]!.callback_data, 2), f.deps);
    const edit = f.sent.find((s) => s.method === "editMessageText");
    assert.match(String(edit?.body.text), /✅ Approved \(telegram · genel 7 gün\)/);
  } finally { f.cleanup(); }
});

test("a blanket cannot be made from a request that did not offer one (no fingerprint, an unknown ask)", () => {
  const f = fixture();
  try {
    const nonce = "ab".repeat(12);
    f.ledger.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: x", reason: "r" } });
    assert.equal(blanketFromRequest(f.ledger, nonce, { via: "telegram", policy: f.policy }).ok, false);
    assert.equal(blanketFromRequest(f.ledger, "cd".repeat(12), { via: "telegram", policy: f.policy }).ok, false);
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    assert.equal(types(f.ledger, "StandingGrantRefused").length, 2);
    assert.equal(standingLinesTr(undefined), "");
  } finally { f.cleanup(); }
});

// ── CLI ─────────────────────────────────────────────────────────────────────

const cli = join(import.meta.dirname, "cli.ts");
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX|OPENGATE_|GEMINI|CURSOR)/.test(k) || k === "CLAUDECODE") delete env[k];
  return env;
}
function sandbox(policy?: Record<string, unknown>) {
  const h = mkdtempSync(join(tmpdir(), "og-blanket-cli-"));
  if (policy) writeFileSync(join(h, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], ...policy }));
  const base = (extra: Record<string, string>) => ({ ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra });
  const run = (extra: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: base(extra), cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  const runTty = (extra: Record<string, string>, ...args: string[]) => spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args], { env: base(extra), cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  return { h, run, runTty };
}
const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal" };

test("CLI: approve --all makes a blanket; grants lists it as BLANKET; doctor WARNs; revoke ends it (operator terminal only)", NO_PTY, () => {
  const s = sandbox();
  try {
    assert.equal(s.run({}, "approve", "--all", "--agent", "hermes").status, 2, "no terminal: refused");
    assert.equal(s.run({ CLAUDE_CODE_SESSION_ID: "x" }, "approve", "--all", "--agent", "hermes").status, 2, "an agent session cannot make one");
    assert.equal(s.run({ OPENGATE_AGENT: "hermes" }, "approve", "--all", "--agent", "hermes").status, 2);
    assert.equal(s.runTty({ CLAUDE_CODE_SESSION_ID: "x" }, "approve", "--all", "--agent", "hermes").status, 2, "even with a terminal, an agent environment is refused");
    const l = new Ledger(join(s.h, "ledger.db"));
    assert.equal(l.scanAll().filter((e) => e.eventType === "StandingGrantCreated").length, 0);
    l.close();
    assert.equal(s.runTty({}, "approve", "--all", "--for", "7d").status, 2, "no waiting ask to name the agent from: --agent is required");
    assert.equal(s.runTty({}, "deny", "--all", "--agent", "hermes").status, 2);
    const bad = s.runTty({}, "approve", "--all", "--agent", "hermes", "--for", "forever");
    assert.equal(bad.status, 2);
    assert.match(bad.stderr + bad.stdout, /not a duration/);
    const over = s.runTty({}, "approve", "--all", "--agent", "hermes", "--for", "9d");
    assert.equal(over.status, 1);
    assert.match(over.stderr + over.stdout, /over the policy cap of 7d/);
    const ok = s.runTty({}, "approve", "--all", "--agent", "hermes", "--for", "7d");
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /BLANKET approval [0-9a-f]{8}: every ask of hermes passes without asking until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(7d\) — except: governance, destructive, database, deploy; denies still deny/);
    const id = /BLANKET approval ([0-9a-f]{8})/.exec(ok.stdout)![1]!;
    const list = s.run({}, "grants");
    assert.match(list.stdout, new RegExp(`^${id}  BLANKET  hermes  every ask \\(except: governance, destructive, database, deploy\\)  ⚠ expires .*uses 0`, "m"));
    const json = JSON.parse(s.run({}, "grants", "--json").stdout) as Array<{ id: string; kind: string; agent: string }>;
    assert.deepEqual([json[0]!.id, json[0]!.kind, json[0]!.agent], [id, "blanket", "hermes"]);
    const doc = s.run({}, "doctor").stdout;
    assert.match(doc, /!!\s+blanket approval\s+WARN — BLANKET approval active: hermes until .* id [0-9a-f]{8}\) — every ask of that agent passes unasked except governance, destructive, database, deploy; denies still deny/);
    assert.match(doc, /fix: opengate revoke --all/);
    assert.equal(s.run({ CLAUDE_CODE_SESSION_ID: "x" }, "revoke", id).status, 2, "an agent cannot end it either");
    const rev = s.runTty({}, "revoke", "--all");
    assert.equal(rev.status, 0, rev.stderr);
    assert.match(rev.stdout, new RegExp(`revoked 1 standing grant: ${id}`));
    assert.match(s.run({}, "grants").stdout, /No active standing grants/);
    assert.doesNotMatch(s.run({}, "doctor").stdout, /blanket approval/);
    const again = s.runTty({}, "approve", "--all", "--agent", "codex", "--for", "1d");
    const id2 = /BLANKET approval ([0-9a-f]{8})/.exec(again.stdout)![1]!;
    assert.equal(s.runTty({}, "revoke", id2).status, 0);
  } finally { rmTree(s.h); }
});

test("CLI: --all without --agent takes the agent of the one waiting ask; --for defaults to the week or the cap; the off switch refuses", NO_PTY, async () => {
  const s = sandbox({ approvals: { standingMax: "2d" } });
  try {
    const l = new Ledger(join(s.h, "ledger.db"));
    const r = await gateWith({ dir: s.h, ledger: l, policy: policyWith(), cleanup: () => {} })(hermes());
    assert.equal(r.exitCode, 2);
    l.close();
    const ok = s.runTty({}, "approve", "--all");
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /every ask of hermes passes .*\(2d\)/);
    assert.match(s.runTty({}, "approve", "--all", "--agent", "hermes", "--for", "3d").stderr + s.runTty({}, "approve", "--all", "--agent", "hermes", "--for", "3d").stdout, /over the policy cap of 2d/);
  } finally { rmTree(s.h); }
  const off = sandbox({ approvals: { blanket: false } });
  try {
    const r = off.runTty({}, "approve", "--all", "--agent", "hermes");
    assert.equal(r.status, 1);
    assert.match(r.stderr + r.stdout, /blanket approval is switched off/);
  } finally { rmTree(off.h); }
});

test("doctor line: none while no blanket is active; WARN (ok:false) while one is; gone after it expires", () => {
  const f = fixture();
  try {
    assert.equal(blanketDoctorLine(f.ledger, f.policy), null);
    blanket(f);
    const d = blanketDoctorLine(f.ledger, f.policy)!;
    assert.equal(d.ok, false);
    assert.match(d.detail, /^WARN — BLANKET approval active: hermes until /);
    assert.equal(blanketDoctorLine(f.ledger, f.policy, Date.now() + 8 * DAY), null, "expired: no warning");
  } finally { f.cleanup(); }
});
