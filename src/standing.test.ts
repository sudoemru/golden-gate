/**
 * Standing approvals (standing.ts): "Bir kez · 1 gün · 7 gün · Reddet". A grant for the EXACT same call — agent, tool,
 * byte-identical bound input, cwd; any session — with an expiry, a cap, an off switch, receipts, list and revoke.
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
import { BUILTIN_RULE_LIST, withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { answerById, pendingApprovals } from "./approver-panel.ts";
import { MemoryStore } from "./memory.ts";
import { handleUpdate, type Api } from "./telegram-chat.ts";
import { approvalKeyboard } from "./approver-telegram.ts";
import { notifyApproval } from "./approval-notify.ts";
import { approvalSecret, commandHash, signCallback, verifyCallback } from "./approval-sign.ts";
import { sanitizeApprovals, approvalsProblem, parseStandingSpan, standingMaxMs, standingEnabled, STANDING_MAX_DEFAULT_MS } from "./approval-ttl.ts";
import {
  activeGrants, doctorLine, grantFromRequest, grantLine, grantViews, revokeGrants, standingClass, standingRecord, standingFingerprint, standingFor, standingLinesTr, standingOfferFor, useGrant,
} from "./standing.ts";
import { rmTree } from "./fs.testkit.ts";

const DAY = 86_400_000;
const call = (over: Record<string, unknown> = {}) => ({ agent: "claude-code", sessionId: "s1", cwd: "/work/p", toolName: "Bash", toolInput: { command: "make deploy" }, ...over });
const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const policyWith = (approvals?: Record<string, unknown>): Policy => withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE], ...(approvals ? { approvals } : {}) } as Policy);

function fixture(approvals?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "og-standing-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const policy = policyWith(approvals);
  return { dir, ledger, policy, cleanup: () => { ledger.close(); rmTree(dir); } };
}

/** A Hermes-style ask through the real gate; returns the gate's result (exit 2 = asked, 0 = let through). */
const hermes = (o: { command?: string; session?: string; cwd?: string; agent?: string } = {}) => JSON.stringify({
  hook_event_name: "PreToolUse", session_id: o.session ?? "s1", tool_name: "Bash", tool_input: { command: o.command ?? "make deploy" }, cwd: o.cwd ?? "/work/p",
});
const gateWith = (f: ReturnType<typeof fixture>, policy: Policy = f.policy) => (payload: string, agent = "claude-code") => runGate(payload, {
  policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, policy),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: agent },
});
const idOf = (stdout: string): string => stdout.match(/opengate approve ([0-9a-f]{8})/)![1]!;
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);

/** Ask once through the gate, answer it as the operator would (`approve --for`), return the grant id. */
async function grantFor(f: ReturnType<typeof fixture>, span: string, over: { command?: string; cwd?: string; agent?: string } = {}) {
  const r = await gateWith(f)(hermes(over), over.agent);
  assert.equal(r.exitCode, 2, "the first call is asked");
  const forMs = parseStandingSpan(span)!;
  const a = answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), { forMs, policy: f.policy });
  assert.ok(a.ok, a.message);
  return { message: a.message, grant: grantViews(f.ledger, f.policy).at(-1)! };
}

// ── matching ────────────────────────────────────────────────────────────────

test("the fingerprint binds agent, tool, exact bound input and cwd — not the session, not non-semantic parameters", () => {
  const a = standingFingerprint(call());
  assert.equal(a, standingFingerprint(call({ sessionId: "another-session" })), "a new session of the same agent matches");
  assert.equal(a, standingFingerprint(call({ toolInput: { command: "make deploy", timeout: 600, run_in_background: true } })), "how it runs is not what it is");
  assert.notEqual(a, standingFingerprint(call({ toolInput: { command: "make deploy " } })), "one byte more is a new call");
  assert.notEqual(a, standingFingerprint(call({ toolInput: { command: "make  deploy" } })));
  assert.notEqual(a, standingFingerprint(call({ toolInput: { command: "make deploy", env: { A: "1" } } })), "an extra bound field is a new call");
  assert.notEqual(a, standingFingerprint(call({ agent: "codex" })));
  assert.notEqual(a, standingFingerprint(call({ cwd: "/work/other" })));
  assert.notEqual(a, standingFingerprint(call({ cwd: null })));
  assert.notEqual(a, standingFingerprint(call({ toolName: "Task" })));
  assert.equal(standingFingerprint(call({ toolInput: { b: 1, a: [1, { y: 2, x: 3 }] } })), standingFingerprint(call({ toolInput: { a: [1, { x: 3, y: 2 }], b: 1 } })), "canonical key order");
});

test("end to end through the gate: ask once, approve for 1d, the identical call passes from other sessions — and only that call", async () => {
  const f = fixture();
  try {
    const { grant, message } = await grantFor(f, "1d");
    assert.match(message, /standing grant [0-9a-f]{8}: this exact call/);
    assert.match(message, /critical class: custom/, "an operator's own rule is unclassified: the warning shows");
    const g = gateWith(f);
    for (let i = 1; i <= 3; i++) {
      const r = await g(hermes({ session: `other-${i}` }));
      assert.equal(r.exitCode, 0, `use ${i} passes without asking`);
    }
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 3);
    const used = types(f.ledger, "StandingGrantUsed").map((e) => JSON.parse(e.payload!) as { grant: string; use: number });
    assert.deepEqual(used.map((u) => u.use), [1, 2, 3]);
    assert.ok(used.every((u) => u.grant === grant.id));
    // the GateDecision receipt names the grant and the use
    const decisions = types(f.ledger, "GateDecision").map((e) => JSON.parse(e.payload!) as { decision: string; approver?: { via: string }; standing_grant?: { id: string; use: number; critical: boolean } });
    const viaGrant = decisions.filter((d) => d.approver?.via === "standing-grant");
    assert.equal(viaGrant.length, 3);
    assert.deepEqual(viaGrant.map((d) => d.standing_grant!.use), [1, 2, 3]);
    assert.ok(viaGrant.every((d) => d.decision === "allow" && d.standing_grant!.id === grant.id && d.standing_grant!.critical === true));
    assert.equal(grantViews(f.ledger, f.policy)[0]!.uses, 3);
    // any change asks again
    assert.equal((await g(hermes({ command: "make deploy --prod" }))).exitCode, 2, "one more flag");
    assert.equal((await g(hermes({ command: "make deploy " }))).exitCode, 2, "one trailing byte");
    assert.equal((await g(hermes({ cwd: "/work/other" }))).exitCode, 2, "another directory");
    assert.equal((await g(hermes(), "codex")).exitCode, 2, "another agent");
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); }
});

test("a plain one-time approval (no --for) makes no grant", async () => {
  const f = fixture();
  try {
    const r = await gateWith(f)(hermes());
    const a = answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), {});
    assert.ok(a.ok);
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    assert.equal((await gateWith(f)(hermes())).exitCode, 0, "the once-approval passes the retry");
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "and is spent");
  } finally { f.cleanup(); }
});

test("a deny rule is never released by a grant, and an unrelated allowed call is untouched", async () => {
  const f = fixture();
  try {
    await grantFor(f, "7d");
    const deny: Policy = withBuiltins({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "deny", reason: "No deploys" }] } as Policy);
    const r = await gateWith(f, deny)(hermes());
    assert.equal(r.exitCode, 2);
    assert.match(r.stdout, /No deploys/);
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
  } finally { f.cleanup(); }
});

// ── expiry, revoke, cap, off ────────────────────────────────────────────────

test("a grant expires on its own", async () => {
  const f = fixture();
  try {
    const { grant } = await grantFor(f, "1d");
    const now = Date.now();
    assert.ok(useGrant(f.ledger, call(), f.policy, now + DAY - 60_000), "still live a minute before");
    assert.equal(useGrant(f.ledger, call(), f.policy, now + DAY + 60_000), null, "gone a minute after");
    assert.equal(grantViews(f.ledger, f.policy, now + DAY + 60_000).find((g) => g.id === grant.id)!.state, "expired");
    assert.equal(activeGrants(f.ledger, f.policy, now + DAY + 60_000).length, 0);
  } finally { f.cleanup(); }
});

test("revoke ends one grant by id prefix, or all of them, with a receipt", async () => {
  const f = fixture();
  try {
    const one = (await grantFor(f, "7d")).grant;
    const two = (await grantFor(f, "7d", { command: "make deploy staging" })).grant;
    assert.equal(activeGrants(f.ledger, f.policy).length, 2);
    assert.equal(revokeGrants(f.ledger, f.policy, "zz", "cli").ok, false);
    assert.equal(revokeGrants(f.ledger, f.policy, "ffff", "cli").ok, false, "unknown id");
    const r = revokeGrants(f.ledger, f.policy, one.id.slice(0, 6), "cli");
    assert.ok(r.ok && r.revoked[0] === one.id, r.message);
    assert.equal(useGrant(f.ledger, call(), f.policy), null, "the revoked call asks again");
    assert.ok(useGrant(f.ledger, call({ toolInput: { command: "make deploy staging" } }), f.policy), "the other one lives");
    const all = revokeGrants(f.ledger, f.policy, "all", "cli");
    assert.deepEqual(all.revoked, [two.id]);
    assert.equal(activeGrants(f.ledger, f.policy).length, 0);
    assert.equal(types(f.ledger, "StandingGrantRevoked").length, 2);
    assert.equal(revokeGrants(f.ledger, f.policy, "all", "cli").message, "no active standing grants");
  } finally { f.cleanup(); }
});

test("a newer grant for the same call replaces the older one: one live grant per call", async () => {
  const f = fixture();
  try {
    const a = (await grantFor(f, "1d")).grant;
    // the operator answers a second request for the same call (e.g. after the first was long ago): the gate recorded the same fingerprint
    const nonce = "ee".repeat(12);
    f.ledger.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: make deploy", reason: "r", standing: standingRecord(standingOfferFor(call(), ASK_RULE, f.policy)!) } });
    const b = grantFromRequest(f.ledger, nonce, 7 * DAY, { via: "cli", policy: f.policy });
    assert.ok(b.ok);
    assert.notEqual(a.id, (b as { grant: { id: string } }).grant.id);
    assert.deepEqual(activeGrants(f.ledger, f.policy).map((g) => g.id), [(b as { grant: { id: string } }).grant.id]);
    assert.equal(types(f.ledger, "StandingGrantRevoked").length, 1);
  } finally { f.cleanup(); }
});

test("the cap: default 7d; a longer duration is refused (approved once instead, with a receipt); a lowered cap shortens existing grants", async () => {
  const f = fixture();
  try {
    assert.equal(standingMaxMs(f.policy), STANDING_MAX_DEFAULT_MS);
    const r = await gateWith(f)(hermes());
    const a = answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), { forMs: 8 * DAY, policy: f.policy });
    assert.ok(a.ok);
    assert.match(a.message, /no standing grant: 8d is over the policy cap of 7d.*approved once instead/);
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    assert.equal(types(f.ledger, "StandingGrantRefused").length, 1);
    assert.equal((await gateWith(f)(hermes())).exitCode, 0, "the one-time approval still stands");
  } finally { f.cleanup(); }
  const g = fixture({ standingMax: "1d" });
  try {
    assert.equal(standingMaxMs(g.policy), DAY);
    const r = await gateWith(g)(hermes());
    const over = answerById(g.ledger, idOf(r.stdout), "approve", Date.now(), { forMs: 2 * DAY, policy: g.policy });
    assert.match(over.message, /over the policy cap of 1d/);
    const offer = standingOfferFor(call(), ASK_RULE, g.policy)!;
    assert.deepEqual(offer.spans, ["1d"], "the 7 gün button is not offered under a 1d cap");
  } finally { g.cleanup(); }
  // lowering the cap later shortens a grant made under a longer one
  const h = fixture();
  try {
    const { grant } = await grantFor(h, "7d");
    const lowered = policyWith({ standingMax: "1d" });
    assert.ok(useGrant(h.ledger, call(), lowered, Date.now()), "within the new cap");
    assert.equal(useGrant(h.ledger, call(), lowered, grant.createdAt + 2 * DAY), null, "past the new cap, although the grant said 7d");
    assert.ok(useGrant(h.ledger, call(), h.policy, grant.createdAt + 2 * DAY), "under the old cap it would still be live");
  } finally { h.cleanup(); }
});

test("approvals.standing: false — no offer, no new grant, existing grants stop matching and say so", async () => {
  const f = fixture();
  try {
    const { grant } = await grantFor(f, "7d");
    const off = policyWith({ standing: false });
    assert.equal(standingEnabled(off), false);
    assert.equal(standingOfferFor(call(), ASK_RULE, off), undefined);
    assert.equal(useGrant(f.ledger, call(), off), null, "a live grant is suspended while the switch is off");
    assert.equal(grantViews(f.ledger, off)[0]!.state, "off");
    assert.match(doctorLine(f.ledger, off).detail, /OFF.*1 grant suspended/);
    assert.ok(useGrant(f.ledger, call(), f.policy), "switch back on: it matches again");
    // creating while off is refused
    const r = await gateWith(f, off)(hermes({ command: "make deploy other" }));
    const a = answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), { forMs: DAY, policy: off });
    assert.match(a.message, /switched off.*approved once instead/);
    assert.equal(grantViews(f.ledger, f.policy).filter((g) => g.id !== grant.id).length, 0);
    // the gate with the switch off asks, with no standing line in the question
    assert.equal((await gateWith(f, off)(hermes())).exitCode, 2);
  } finally { f.cleanup(); }
});

test("policy knobs: only the literal false switches off; standingMax is bounded 1m–30d and a typo never raises the cap", () => {
  assert.deepEqual(sanitizeApprovals({ standing: false }), { standing: false });
  assert.equal(sanitizeApprovals({ standing: "false" }), undefined);
  assert.equal(sanitizeApprovals({ standing: 0 }), undefined);
  assert.equal(sanitizeApprovals({ standing: true }), undefined, "true is the default: nothing to keep");
  assert.deepEqual(sanitizeApprovals({ standingMax: "3d" }), { standingMax: "3d" });
  assert.deepEqual(sanitizeApprovals({ standingMax: "36h" }), { standingMax: "36h" });
  assert.equal(sanitizeApprovals({ standingMax: "31d" }), undefined);
  assert.equal(sanitizeApprovals({ standingMax: "forever" }), undefined);
  assert.equal(parseStandingSpan("0d"), null);
  assert.equal(parseStandingSpan("7 days"), null);
  assert.equal(parseStandingSpan("-1d"), null);
  assert.equal(parseStandingSpan("1d"), DAY);
  assert.equal(parseStandingSpan("90m"), 90 * 60_000);
  assert.equal(standingMaxMs({ approvals: { standingMax: "forever" } }), STANDING_MAX_DEFAULT_MS);
  assert.match(approvalsProblem({ standingMax: "forever" }) ?? "", /standingMax.*7-day cap applies/);
  assert.match(approvalsProblem({ standing: "no" }) ?? "", /approvals\.standing.*stay on/);
  assert.equal(approvalsProblem({ standing: false, standingMax: "2d" }), null);
});

// ── classes, receipts, secrets ──────────────────────────────────────────────

test("classes: governance, database, deploy and delete asks are critical; routine pushes are not; an unknown rule fails toward the warning", () => {
  const by = (reason: string): Rule => BUILTIN_RULE_LIST.find((r) => r.reason === reason)!;
  assert.deepEqual(standingClass(by("Changes the gate's own governance")), { klass: "governance", critical: true });
  assert.deepEqual(standingClass(by("Drops or truncates a table")), { klass: "database", critical: true });
  assert.deepEqual(standingClass(by("Pushes a schema to a database")), { klass: "database", critical: true });
  assert.deepEqual(standingClass(by("Applies infrastructure changes")), { klass: "deploy", critical: true });
  assert.deepEqual(standingClass(by("Publishes a release to a remote repository")), { klass: "deploy", critical: true });
  assert.deepEqual(standingClass(by("Recursive force delete")), { klass: "destructive", critical: true });
  assert.deepEqual(standingClass(by("Pushes commits to a remote")), { klass: "elevated", critical: false });
  assert.deepEqual(standingClass(ASK_RULE), { klass: "custom", critical: true });
  assert.deepEqual(standingClass(null), { klass: "custom", critical: true });
});

test("critical classes can be granted too, and the class is on the receipt and in the phone message", async () => {
  const f = fixture();
  try {
    const policy = withBuiltins({ version: 1, default: "allow", rules: [] } as Policy);
    const rule = BUILTIN_RULE_LIST.find((r) => r.reason === "Drops or truncates a table")!;
    const offer = standingOfferFor(call({ toolInput: { command: "psql -c 'DROP TABLE t'" } }), rule, policy)!;
    assert.deepEqual(offer.spans, ["1d", "7d"]);
    assert.equal(offer.critical, true);
    const text = standingLinesTr(offer);
    assert.match(text, /1 gün \/ 7 gün: bu birebir çağrı/);
    assert.match(text, /⚠ kritik \(veritabanı yazımı\): 7 gün boyunca bu birebir komut sormadan çalışır/);
    assert.equal(standingLinesTr({ ...offer, critical: false }).includes("⚠"), false, "no warning for a routine class");
    assert.equal(standingLinesTr({ ...(offer as object), spans: [], blanket: undefined } as typeof offer), "");
    // end to end: the created receipt and the use receipt carry the class
    const r = await gateWith(f)(hermes());
    answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), { forMs: 7 * DAY, policy: f.policy });
    await gateWith(f)(hermes({ session: "later" }));
    const created = JSON.parse(types(f.ledger, "StandingGrantCreated")[0]!.payload!) as { class: string; critical: boolean };
    const used = JSON.parse(types(f.ledger, "StandingGrantUsed")[0]!.payload!) as { class: string; critical: boolean };
    assert.deepEqual([created.class, created.critical, used.class, used.critical], ["custom", true, "custom", true]);
    assert.match(grantLine(grantViews(f.ledger, f.policy)[0]!), /⚠ custom/);
  } finally { f.cleanup(); }
});

test("no secret is stored in clear: the grant keeps a hash and the redacted summary, never the input", async () => {
  const f = fixture();
  try {
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const command = `make deploy TOKEN=${secret}`;
    const r = await gateWith(f)(hermes({ command }));
    answerById(f.ledger, idOf(r.stdout), "approve", Date.now(), { forMs: DAY, policy: f.policy });
    const g = grantViews(f.ledger, f.policy)[0]!;
    assert.equal(g.fp, standingFingerprint(call({ toolInput: { command } })));
    const all = JSON.stringify(f.ledger.scanAll().filter((e) => e.eventType.startsWith("StandingGrant")).map((e) => e.payload));
    assert.equal(all.includes(secret), false, "the grant events hold no raw secret");
    assert.equal(g.summary.includes(secret), false);
    assert.equal(grantLine(g).includes(secret), false);
    assert.ok(useGrant(f.ledger, call({ toolInput: { command } }), f.policy), "and it still matches the exact call");
  } finally { f.cleanup(); }
});

test("grants.list shows id, agent, tool input (redacted), cwd, expiry and uses; doctor shows the active count", async () => {
  const f = fixture();
  try {
    assert.match(doctorLine(f.ledger, f.policy).detail, /^0 active grants; cap 7d/);
    const { grant } = await grantFor(f, "7d");
    await gateWith(f)(hermes({ session: "x" }));
    const line = grantLine(grantViews(f.ledger, f.policy)[0]!);
    assert.match(line, new RegExp(`^${grant.id}  claude-code  .*make deploy.*  cwd /work/p  ⚠ custom  expires .* UTC \\(in 6d`));
    assert.match(line, /uses 1$/);
    assert.match(doctorLine(f.ledger, f.policy).detail, /^1 active grant \(1 in a critical class\); cap 7d/);
  } finally { f.cleanup(); }
});

test("a grant is never created from a request that carries no gate-recorded fingerprint", () => {
  const f = fixture();
  try {
    const nonce = "ab".repeat(12);
    f.ledger.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: x", reason: "r" } });
    const r = grantFromRequest(f.ledger, nonce, DAY, { via: "cli", policy: f.policy });
    assert.equal(r.ok, false);
    assert.equal(grantFromRequest(f.ledger, "cd".repeat(12), DAY, { via: "cli", policy: f.policy }).ok, false, "unknown request");
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
  } finally { f.cleanup(); }
});

// ── Telegram: the four buttons ──────────────────────────────────────────────

const CHAT = "4242";
function tgFixture(approvals?: Record<string, unknown>) {
  const f = fixture(approvals);
  if (approvals) writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals }));
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { sent.push({ method, body }); return [] as T; };
  const deps = { ledger: f.ledger, store: new MemoryStore(f.ledger), api, chat: CHAT, home: f.dir };
  return { ...f, sent, deps };
}
type Button = { text: string; callback_data: string };

/** Ask through the gate (Hermes path) with a fake Telegram: returns the nonce and the keyboard the phone got. */
async function askWithPhone(f: ReturnType<typeof tgFixture>, over: { command?: string } = {}) {
  const bodies: Array<Record<string, any>> = [];
  const fake = (async (url: string, init?: RequestInit) => { const m = String(url).split("/").pop()!; if (m === "sendMessage") bodies.push(JSON.parse(String(init!.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } })); }) as typeof fetch;
  const r = await runGate(hermes(over), {
    policy: f.policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, f.policy),
    deferredNotify: { wantLink: false, send: (n) => notifyApproval(n, { env: { token: "1:T", chat: CHAT }, ledger: f.ledger, home: f.dir, fetch: fake, inboxLive: true }) },
    io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "claude-code" },
  });
  const nonce = pendingApprovals(f.ledger)[0]!.nonce;
  return { r, nonce, body: bodies[0]!, buttons: (bodies[0]?.reply_markup?.inline_keyboard?.[0] ?? []) as Button[] };
}
const press = (data: string, id = 1) => ({ update_id: id, callback_query: { id: `cq${id}`, data, from: { id: 9 }, message: { chat: { id: Number(CHAT) }, message_id: 7 } } });

test("the phone message is Bir kez · 1 gün · 7 gün · Reddet with a critical warning line; every button fits 64 bytes", async () => {
  const f = tgFixture();
  try {
    const { buttons, body } = await askWithPhone(f);
    assert.deepEqual(buttons.map((b) => b.text), ["Bir kez", "1 gün", "7 gün", "Reddet"]);
    assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64));
    assert.equal(new Set(buttons.map((b) => b.callback_data)).size, 4);
    assert.match(String(body.text), /1 gün \/ 7 gün: bu birebir çağrı/);
    assert.match(String(body.text), /⚠ kritik \(sınıfı belirsiz \/ özel kural\): 7 gün boyunca bu birebir komut sormadan çalışır/);
    assert.match(String(body.text), /opengate approve [0-9a-f]{8} \[--for 1d\|7d\]/);
  } finally { f.cleanup(); }
});

test("with standing approvals off, or a 1d cap, the keyboard shrinks accordingly (and stays Approve/Deny when nothing is on offer)", async () => {
  const off = tgFixture({ standing: false });
  try {
    const { buttons, body } = await askWithPhone(off);
    assert.deepEqual(buttons.map((b) => b.text), ["Approve", "Deny"]);
    assert.doesNotMatch(String(body.text), /gün/);
  } finally { off.cleanup(); }
  const capped = tgFixture({ standingMax: "1d" });
  try {
    const { buttons } = await askWithPhone(capped);
    assert.deepEqual(buttons.map((b) => b.text), ["Bir kez", "1 gün", "Reddet"]);
  } finally { capped.cleanup(); }
});

test("signed callbacks: the span is covered by the signature (1 gün cannot become 7 gün or a plain approve)", () => {
  const secret = Buffer.alloc(32, 7);
  const rec = { nonce: "a".repeat(24), cmdHash: commandHash("Bash", "make deploy"), expiresAt: Date.now() + 60_000 };
  const lookup = (n: string) => (n === rec.nonce ? { ...rec, toolName: "Bash", summary: "make deploy" } : null);
  const d1 = signCallback(secret, rec, "approve", "1d");
  const d7 = signCallback(secret, rec, "approve", "7d");
  const once = signCallback(secret, rec, "approve");
  const no = signCallback(secret, rec, "deny");
  assert.deepEqual(verifyCallback(d1, secret, lookup), { ok: true, nonce: rec.nonce, decision: "approve", span: "1d" });
  assert.deepEqual(verifyCallback(d7, secret, lookup), { ok: true, nonce: rec.nonce, decision: "approve", span: "7d" });
  assert.deepEqual(verifyCallback(once, secret, lookup), { ok: true, nonce: rec.nonce, decision: "approve" });
  assert.deepEqual(verifyCallback(no, secret, lookup), { ok: true, nonce: rec.nonce, decision: "deny" });
  for (const [from, code] of [[d1, ":w:"], [d1, ":y:"], [d1, ":n:"], [d7, ":d:"], [d7, ":y:"], [once, ":w:"], [once, ":d:"], [no, ":w:"], [no, ":y:"]] as const) {
    const swapped = from.replace(/:[ydwn]:/, code);
    assert.equal((verifyCallback(swapped, secret, lookup) as { reason?: string }).reason, "bad-signature", `${from.slice(28, 31)}→${code}`);
  }
  const kb = approvalKeyboard(secret, rec, { callbacks: true, spans: ["1d", "7d"] });
  assert.deepEqual(kb.inline_keyboard[0]!.map((b) => b.text), ["Bir kez", "1 gün", "7 gün", "Reddet"]);
  assert.deepEqual(approvalKeyboard(secret, rec, { callbacks: true }).inline_keyboard[0]!.map((b) => b.text), ["Approve", "Deny"]);
});

test("pressing each of the four buttons: Bir kez = once, 1 gün / 7 gün = grant, Reddet = deny", async () => {
  const cases: Array<{ pick: number; decision: string; span?: string; grant: boolean; text: RegExp }> = [
    { pick: 0, decision: "approve", grant: false, text: /^Approved$/ },
    { pick: 1, decision: "approve", span: "1d", grant: true, text: /^Approved · 1 gün$/ },
    { pick: 2, decision: "approve", span: "7d", grant: true, text: /^Approved · 7 gün$/ },
    { pick: 3, decision: "deny", grant: false, text: /^Denied$/ },
  ];
  for (const c of cases) {
    const f = tgFixture();
    try {
      const { buttons, nonce } = await askWithPhone(f);
      await handleUpdate(press(buttons[c.pick]!.callback_data), f.deps);
      const dec = types(f.ledger, "ApprovalDecision").map((e) => JSON.parse(e.payload!) as { nonce: string; decision: string; via: string; for?: string });
      assert.equal(dec.length, 1);
      assert.equal(dec[0]!.nonce, nonce);
      assert.equal(dec[0]!.decision, c.decision);
      assert.equal(dec[0]!.via, "telegram");
      assert.equal(dec[0]!.for, c.span);
      const grants = grantViews(f.ledger, f.policy);
      assert.equal(grants.length, c.grant ? 1 : 0, c.text.source);
      if (c.grant) {
        assert.equal(grants[0]!.spanMs, parseStandingSpan(c.span)!);
        assert.equal(grants[0]!.via, "telegram");
        // the identical call from a brand-new session now passes without asking
        assert.equal((await gateWith(f)(hermes({ session: "tomorrow" }))).exitCode, 0);
      }
      const answered = f.sent.find((s) => s.method === "answerCallbackQuery")!;
      assert.match(String(answered.body.text), c.text);
      // the button replay decides nothing and makes no second grant
      await handleUpdate(press(buttons[c.pick]!.callback_data, 2), f.deps);
      assert.equal(types(f.ledger, "ApprovalDecision").length, 1);
      assert.equal(grantViews(f.ledger, f.policy).length, c.grant ? 1 : 0);
    } finally { f.cleanup(); }
  }
});

test("pressing 7 gün while the policy is off or capped lower: approved once, no grant, a refusal receipt, and the answer says so", async () => {
  const f = tgFixture();
  try {
    const { buttons } = await askWithPhone(f);
    writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { standing: false } }));
    await handleUpdate(press(buttons[2]!.callback_data), f.deps);
    assert.equal(types(f.ledger, "ApprovalDecision").length, 1, "the approval itself stands");
    assert.equal(grantViews(f.ledger, f.policy).length, 0);
    assert.equal(types(f.ledger, "StandingGrantRefused").length, 1);
    assert.match(String(f.sent.find((s) => s.method === "answerCallbackQuery")!.body.text), /bir kez \(kalıcı onay verilmedi\)/);
  } finally { f.cleanup(); }
  const g = tgFixture();
  try {
    const { buttons } = await askWithPhone(g);
    writeFileSync(join(g.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { standingMax: "1d" } }));
    await handleUpdate(press(buttons[2]!.callback_data), g.deps);
    assert.equal(grantViews(g.ledger, g.policy).length, 0, "7d is over the new 1d cap");
    assert.equal(types(g.ledger, "StandingGrantRefused").length, 1);
  } finally { g.cleanup(); }
});

test("a grant made on the phone is closed on the message with its length", async () => {
  const f = tgFixture();
  try {
    const { buttons } = await askWithPhone(f);
    await handleUpdate(press(buttons[1]!.callback_data), f.deps);
    const edit = f.sent.find((s) => s.method === "editMessageText");
    assert.ok(edit, "reconcileMessages edited the message");
    assert.match(String(edit!.body.text), /✅ Approved \(telegram · 1 gün\)/);
  } finally { f.cleanup(); }
});

// ── CLI ─────────────────────────────────────────────────────────────────────

const cli = join(import.meta.dirname, "cli.ts");
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX|OPENGATE_|GEMINI|CURSOR)/.test(k) || k === "CLAUDECODE") delete env[k];
  return env;
}
function sandbox() {
  const h = mkdtempSync(join(tmpdir(), "og-standing-cli-"));
  const run = (extra: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  const runTty = (extra: Record<string, string>, ...args: string[]) => spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  return { h, run, runTty };
}
const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal" };

test("CLI: approve --for 7d makes a grant; grants lists it; revoke ends it (operator terminal)", NO_PTY, async () => {
  const s = sandbox();
  try {
    const l = new Ledger(join(s.h, "ledger.db"));
    const policy = policyWith();
    const r = await gateWith({ dir: s.h, ledger: l, policy, cleanup: () => {} })(hermes());
    const id = idOf(r.stdout);
    l.close();
    const bad = s.runTty({}, "approve", id, "--for", "forever");
    assert.equal(bad.status, 2);
    assert.match(bad.stderr + bad.stdout, /not a duration like 1d, 7d, 12h or 90m/);
    const over = s.runTty({}, "approve", id, "--for", "9d");
    assert.equal(over.status, 0, over.stderr);
    assert.match(over.stdout, /no standing grant: 9d is over the policy cap of 7d/);
    // the refused grant left the one-time approval: the retry passes once, then the next identical call asks again with a fresh id
    const l2 = new Ledger(join(s.h, "ledger.db"));
    assert.equal((await gateWith({ dir: s.h, ledger: l2, policy, cleanup: () => {} })(hermes())).exitCode, 0);
    const r2 = await gateWith({ dir: s.h, ledger: l2, policy, cleanup: () => {} })(hermes());
    const id2 = idOf(r2.stdout);
    l2.close();
    const ok = s.runTty({}, "approve", "--for", "7d", id2);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /standing grant [0-9a-f]{8}: this exact call .* until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(7d\) — ⚠ critical class: custom/);
    const gid = /standing grant ([0-9a-f]{8})/.exec(ok.stdout)?.[1] ?? assert.fail(`no grant in: ${ok.stdout} | ${ok.stderr}`);
    const list = s.run({}, "grants");
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, new RegExp(`^${gid}  claude-code  .*make deploy.*cwd /work/p.*expires .*uses 0`, "m"));
    const json = JSON.parse(s.run({}, "grants", "--json").stdout) as Array<{ id: string; summary: string; fp?: string }>;
    assert.equal(json[0]!.id, gid);
    assert.equal(json[0]!.fp, undefined, "the fingerprint is not printed");
    // an agent identity cannot revoke or approve
    assert.equal(s.run({ CLAUDE_CODE_SESSION_ID: "x" }, "revoke", gid).status, 2);
    assert.equal(s.run({}, "revoke").status, 2, "usage without an id");
    const rev = s.runTty({}, "revoke", gid);
    assert.equal(rev.status, 0, rev.stderr);
    assert.match(rev.stdout, new RegExp(`revoked 1 standing grant: ${gid}`));
    assert.match(s.run({}, "grants").stdout, /No active standing grants/);
    assert.match(s.run({}, "grants", "--all").stdout, new RegExp(`${gid}.*revoked`));
    assert.equal(s.runTty({}, "revoke", "--all").status, 0);
    assert.match(s.runTty({}, "deny", "aabbccddeeff", "--for", "1d").stderr + s.runTty({}, "deny", "aabbccddeeff", "--for", "1d").stdout, /--for applies to approve only/);
  } finally { rmTree(s.h); }
});

test("CLI: doctor shows the standing approvals line", () => {
  const s = sandbox();
  try {
    const out = s.run({}, "doctor").stdout;
    assert.match(out, /standing approvals[^\n]*0 active grants; cap 7d/);
  } finally { rmTree(s.h); }
});
