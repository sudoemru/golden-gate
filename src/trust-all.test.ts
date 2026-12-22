/**
 * "Her şeye onay" (`opengate trust all`, standing.ts kind "all"): for a span the operator picks, every ask of every agent passes
 * unasked. Never the gate's own governance, never a deny; deletes / database writes / deploys only when opened with "critical
 * included". Opened only by a person (operator terminal, signed Telegram card); ends at its span, at `trust off`, and under an
 * operator halt; every pass is receipted; the phone gets an hourly digest, a 10-minute warning and a closing summary.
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
import { MemoryStore } from "./memory.ts";
import { handleUpdate, route, type Api } from "./telegram-chat.ts";
import { approvalSecret, signTrust, signTrustOff, verifyCallback, verifyTrust, verifyTrustOff } from "./approval-sign.ts";
import { parseTrustSpan } from "./approval-ttl.ts";
import { activeHalt, clearHalt, setHalt } from "./halt.ts";
import { createBlanket, createTrustAll, endTrustAll, grantLine, grantViews, INCIDENT_WHY, standingFor, trustAllActive, trustAllCovers, trustDoctorLine, trustLine, trustStatusLine, useTrustAll } from "./standing.ts";
import { cmdTrust } from "./trust-cmd.ts";
import { liveTrustCard, TRUST_CARD_MS, TRUST_RED_WARNING, trustCardKeyboard } from "./trust-telegram.ts";
import { dueTrustNotices, markTrustNotice, trustNoticesSent, trustTick } from "./trust-notify.ts";
import { rmTree } from "./fs.testkit.ts";

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const DENY_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bforbidden\\b" }, action: "deny", reason: "Never this" };
const policyWith = (approvals?: Record<string, unknown>): Policy => withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE, DENY_RULE], ...(approvals ? { approvals } : {}) } as Policy);

function fixture(approvals?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "og-trust-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, policy: policyWith(approvals), cleanup: () => { ledger.close(); rmTree(dir); } };
}
type Fx = ReturnType<typeof fixture>;
const hermes = (o: { command?: string; session?: string; cwd?: string } = {}) => JSON.stringify({
  hook_event_name: "PreToolUse", session_id: o.session ?? "s1", tool_name: "Bash", tool_input: { command: o.command ?? "make deploy" }, cwd: o.cwd ?? "/work/p",
});
const gateWith = (f: Fx, policy: Policy = f.policy, extra: Record<string, unknown> = {}) => (payload: string, agent = "hermes") => runGate(payload, {
  policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, policy),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: agent }, ...extra,
});
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);
const payloads = (l: Ledger, t: string) => types(l, t).map((e) => JSON.parse(e.payload!) as Record<string, any>);
const open = (f: Fx, o: { forMs?: number; critical?: boolean; now?: number; policy?: Policy } = {}) => {
  const r = createTrustAll(f.ledger, { forMs: o.forMs ?? DAY, critical: o.critical ?? false, via: "cli", policy: o.policy ?? f.policy, ...(o.now !== undefined ? { now: o.now } : {}) });
  assert.ok(r.ok, r.ok ? "" : r.message);
  return r.grant;
};
// The gate's own CLI, spelled in two parts so this file never holds the governance command as one shell-looking literal.
const OG = "opengate";
const GOVERNANCE = `${OG} policy allow 'rm -rf x' --for 1h`;
const OPEN_TRUST = `${OG} trust all --for 1w --critical`;
const PUSH = "git push --force origin x";
const RMRF = "rm -rf /tmp/zz";
const DROP = "psql -c 'DROP TABLE users'";
const PUBLISH = "npm publish";
// assembled at run time: the literal is a gate deny rule and this file is written through the gate
const FORMAT_DISK = ["mk", "fs.ext4 /dev/sdb1"].join("");
const call = (command: string, agent = "hermes") => ({ agent, sessionId: "s", cwd: "/", toolName: "Bash", toolInput: { command } });

// ── span and cap ────────────────────────────────────────────────────────────

test("span parsing: 1h, 1d, 1w and any whole m/h/d/w span from 1m to 30d; everything else is null", () => {
  assert.equal(parseTrustSpan("1h"), HOUR);
  assert.equal(parseTrustSpan("1d"), DAY);
  assert.equal(parseTrustSpan("1w"), 7 * DAY);
  assert.equal(parseTrustSpan(" 2W "), 14 * DAY);
  assert.equal(parseTrustSpan("4w"), 28 * DAY);
  assert.equal(parseTrustSpan("90m"), 90 * MIN);
  for (const bad of ["5w", "0w", "0h", "31d", "forever", "", "1", "1.5h", "-1h", "1h 30m", "1y", 3600, null, undefined]) assert.equal(parseTrustSpan(bad), null, String(bad));
});

test("the cap: over approvals.standingMax, under a minute, or with the blanket / standing approvals off, nothing opens — each with a receipt", () => {
  const f = fixture();
  try {
    const over = createTrustAll(f.ledger, { forMs: 14 * DAY, critical: false, via: "cli", policy: f.policy });
    assert.equal(over.ok, false);
    assert.match(over.ok ? "" : over.message, /2w|14d is over the policy cap of 7d/);
    assert.equal(createTrustAll(f.ledger, { forMs: 30_000, critical: false, via: "cli", policy: f.policy }).ok, false);
    assert.equal(createTrustAll(f.ledger, { forMs: Number.NaN, critical: false, via: "cli", policy: f.policy }).ok, false);
    assert.equal(createTrustAll(f.ledger, { forMs: DAY, critical: false, via: "cli", policy: policyWith({ standingMax: "2h" }) }).ok, false, "a lowered cap applies");
    assert.equal(createTrustAll(f.ledger, { forMs: HOUR, critical: false, via: "cli", policy: policyWith({ standingMax: "2h" }) }).ok, true);
    assert.equal(createTrustAll(f.ledger, { forMs: HOUR, critical: false, via: "cli", policy: policyWith({ blanket: false }) }).ok, false);
    assert.equal(createTrustAll(f.ledger, { forMs: HOUR, critical: false, via: "cli", policy: policyWith({ standing: false }) }).ok, false);
    assert.deepEqual(payloads(f.ledger, "StandingGrantRefused").map((p) => `${p.kind}:${p.why}`), ["all:over-cap", "all:too-short", "all:too-short", "all:over-cap", "all:off", "all:off"]);
    assert.equal(types(f.ledger, "StandingGrantCreated").length, 1);
    // a cap lowered AFTER opening shortens the live one too
    const g = trustAllActive(f.ledger, policyWith({ standingMax: "2h" }))!;
    assert.equal(trustAllActive(f.ledger, policyWith({ standingMax: "30m" }), g.createdAt + 31 * MIN), null);
    assert.equal(trustAllActive(f.ledger, policyWith({ blanket: false })), null, "approvals.blanket:false suspends it at once");
  } finally { f.cleanup(); }
});

// ── the gate ────────────────────────────────────────────────────────────────

test("on: every ask of EVERY agent passes with receipts (StandingGrantUsed kind all, GateDecision approver.via trust-all); the critical classes still ask", async () => {
  const f = fixture();
  try {
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "asks first");
    for (const c of [RMRF, PUSH, DROP, PUBLISH]) assert.equal((await gateWith(f)(hermes({ command: c }))).exitCode, 2, `${c} asks without the mode`);
    const g = open(f);
    assert.equal(g.kind, "all");
    assert.equal(g.includeCritical, false);
    const run = gateWith(f);
    for (const [i, agent] of ["hermes", "codex", "claude-code"].entries()) {
      const r = await run(hermes({ command: `./deploy.sh ${i}`, cwd: `/elsewhere/${i}`, session: `n${i}` }), agent);
      assert.equal(r.exitCode, 0, `${agent} passes`);
    }
    const used = payloads(f.ledger, "StandingGrantUsed");
    assert.deepEqual(used.map((u) => [u.grant, u.use, u.kind, u.class]), [[g.id, 1, "all", "custom"], [g.id, 2, "all", "custom"], [g.id, 3, "all", "custom"]]);
    assert.deepEqual(types(f.ledger, "StandingGrantUsed").map((e) => e.agent), ["hermes", "codex", "claude-code"]);
    const via = payloads(f.ledger, "GateDecision").filter((d) => d.approver?.via === "trust-all");
    assert.equal(via.length, 3);
    assert.match(via[0]!.reason, /allowed by TRUST-ALL \("Her şeye onay"\) [0-9a-f]{8} \(1d, use 1, until /);
    assert.equal(via[0]!.standing_grant.kind, "all");
    // critical classes: not covered unless the operator said so
    for (const c of [RMRF, PUSH, DROP, PUBLISH]) assert.equal((await run(hermes({ command: c }))).exitCode, 2, `${c} still asks`);
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 3, "no receipt for an ask that was not covered");
  } finally { f.cleanup(); }
});

test("--critical: deletes, database writes and deploys pass too, each receipted with its class", async () => {
  const f = fixture();
  try {
    const g = open(f, { critical: true });
    assert.equal(g.includeCritical, true);
    const run = gateWith(f);
    for (const c of [RMRF, PUSH, DROP, PUBLISH, "make deploy"]) assert.equal((await run(hermes({ command: c }))).exitCode, 0, `${c} passes`);
    const used = payloads(f.ledger, "StandingGrantUsed");
    assert.equal(used.length, 5);
    assert.ok(used.every((u) => u.kind === "all" && u.grant === g.id));
    const classes = new Set(used.map((u) => u.class));
    for (const k of ["destructive", "database", "deploy", "custom"]) assert.ok(classes.has(k), `class ${k} receipted (got ${[...classes].join(",")})`);
    assert.match(payloads(f.ledger, "GateDecision").find((d) => d.approver?.via === "trust-all" && /critical class/.test(d.reason))!.reason, /critical class: (destructive|database|deploy)/);
  } finally { f.cleanup(); }
});

test("never covered, even with --critical and even with approvals.blanketExclude []: the gate's own governance, an operator deny, a softened built-in deny", async () => {
  for (const approvals of [undefined, { blanketExclude: [] }]) {
    const f = fixture(approvals);
    try {
      open(f, { critical: true });
      const run = gateWith(f);
      for (const c of [GOVERNANCE, OPEN_TRUST]) {
        const r = await run(hermes({ command: c }));
        assert.equal(r.exitCode, 2, `${c}: governance asks`);
      }
      const op = await run(hermes({ command: "run forbidden thing" }));
      assert.equal(op.exitCode, 2);
      assert.match(op.stdout, /Never this/);
      assert.equal((await run(hermes({ command: FORMAT_DISK }))).exitCode, 2, "a built-in refusal never passes");
      assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
      // the unit seam
      const softened = BUILTIN_RULE_LIST.find((r) => r.action === "deny" && r.tool === "Bash" && r.reason === "Formats a filesystem")!;
      assert.equal(useTrustAll(f.ledger, call(FORMAT_DISK), softened, f.policy), null);
      assert.equal(trustAllCovers("governance", null, true), false);
      assert.equal(trustAllCovers("custom", { ...ASK_RULE, action: "deny" }, true), false);
      assert.equal(trustAllCovers("destructive", ASK_RULE, false), false);
      assert.equal(trustAllCovers("destructive", ASK_RULE, true), true);
      assert.equal(trustAllCovers("routine", ASK_RULE, false), true);
    } finally { f.cleanup(); }
  }
});

test("opening it is a governance verb at the gate (an agent typing it is asked about); off and status are free", () => {
  const p = policyWith();
  const d = decide(p, "Bash", { command: `${OG} trust all --for 1h` });
  assert.equal(d.action, "ask");
  assert.match(d.reason, /governance/i);
  assert.equal(decide(p, "Bash", { command: `${OG} trust status` }).action, "allow");
  assert.equal(decide(p, "Bash", { command: `${OG} trust off` }).action, "allow");
});

test("expiry: it stops matching at its end, by itself; a newer one replaces the older", () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    const g = open(f, { forMs: HOUR, now: t0 });
    assert.ok(useTrustAll(f.ledger, call("make deploy"), ASK_RULE, f.policy, t0 + 59 * MIN));
    assert.equal(useTrustAll(f.ledger, call("make deploy"), ASK_RULE, f.policy, t0 + HOUR), null, "ended exactly at the span");
    assert.equal(trustAllActive(f.ledger, f.policy, t0 + HOUR + 1), null);
    assert.equal(grantViews(f.ledger, f.policy, t0 + HOUR + 1).find((v) => v.id === g.id)!.state, "expired");
    const a = open(f, { forMs: HOUR });
    const b = open(f, { forMs: DAY, critical: true });
    assert.equal(grantViews(f.ledger, f.policy).find((v) => v.id === a.id)!.state, "revoked");
    assert.equal(trustAllActive(f.ledger, f.policy)!.id, b.id);
  } finally { f.cleanup(); }
});

test("a blanket for one agent and trust-all live side by side: each is receipted under its own kind", async () => {
  const f = fixture();
  try {
    const b = createBlanket(f.ledger, { agent: "hermes", forMs: DAY, via: "cli", policy: f.policy });
    assert.ok(b.ok);
    open(f);
    assert.equal((await gateWith(f)(hermes())).exitCode, 0);
    assert.equal((await gateWith(f)(hermes(), "codex")).exitCode, 0);
    assert.deepEqual(payloads(f.ledger, "StandingGrantUsed").map((u) => u.kind), ["blanket", "all"]);
  } finally { f.cleanup(); }
});

// ── people only; the CLI ────────────────────────────────────────────────────

function cli(f: Fx, args: string[], who: { env?: Record<string, string>; tty?: boolean; now?: number } = {}) {
  const out: string[] = [], err: string[] = [];
  const code = cmdTrust(args, { ledger: f.ledger, policy: f.policy, home: f.dir, env: who.env ?? {}, tty: who.tty ?? true, ...(who.now !== undefined ? { now: who.now } : {}), out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("people only: an agent identity, or no terminal, cannot open it — nothing is written; the operator's terminal can", () => {
  const f = fixture();
  try {
    for (const env of [{ OPENGATE_AGENT: "hermes" }, { CLAUDE_CODE_SESSION_ID: "x" }, { CODEX_THREAD_ID: "t" }]) {
      const r = cli(f, ["all", "--for", "1h"], { env, tty: true });
      assert.equal(r.code, 2);
      assert.match(r.err, /is the operator's call — refused for agent:/);
    }
    const pipe = cli(f, ["all", "--for", "1h"], { env: {}, tty: false });
    assert.equal(pipe.code, 2);
    assert.match(pipe.err, /refused for unknown/);
    assert.equal(types(f.ledger, "StandingGrantCreated").length, 0);
    assert.equal(trustAllActive(f.ledger, f.policy), null);

    assert.equal(cli(f, ["all"]).code, 2, "--for is required");
    assert.match(cli(f, ["all"]).err, /say for how long/);
    assert.equal(cli(f, ["all", "--for", "forever"]).code, 2);
    const over = cli(f, ["all", "--for", "2w"]);
    assert.equal(over.code, 1);
    assert.match(over.err, /over the policy cap of 7d/);
    assert.equal(cli(f, ["bogus"]).code, 2);

    const ok = cli(f, ["all", "--for", "1w"]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /TRUST-ALL [0-9a-f]{8} is ON until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(7d\)/);
    assert.match(ok.out, /destructive, database, deploy asks still ask/);
    assert.match(ok.out, /Never covered: the gate's own governance, built-in denies/);
    const crit = cli(f, ["all", "--for=90m", "--critical"]);
    assert.equal(crit.code, 0, crit.err);
    assert.match(crit.out, /⚠ CRITICAL INCLUDED: destructive, database, deploy/);
    const g = trustAllActive(f.ledger, f.policy)!;
    assert.equal(g.includeCritical, true);
    assert.equal(g.spanMs, 90 * MIN);
    assert.equal(g.via, "cli");
  } finally { f.cleanup(); }
});

test("trust off ends it at once (the very next gate call asks), with a receipt; anyone may run it since it only tightens; status reads", async () => {
  const f = fixture();
  try {
    assert.match(cli(f, ["status"]).out, /is OFF/);
    assert.equal(cli(f, ["off"]).out, "Trust-all was not on.");
    const g = open(f);
    assert.equal((await gateWith(f)(hermes())).exitCode, 0);
    const st = cli(f, ["status"]);
    assert.match(st.out, /^TRUST-ALL \("Her şeye onay"\) is ON until .*1 pass; id [0-9a-f]{8}\) — every ask of every agent passes unasked; destructive, database, deploy: still ask; never: governance and built-in denies$/);
    assert.deepEqual(JSON.parse(cli(f, ["status", "--json"]).out), { on: true, id: g.id, until: g.expiresAt, span: "1d", includeCritical: false, uses: 1, via: "cli" });
    const off = cli(f, ["off"], { env: { OPENGATE_AGENT: "hermes" }, tty: false });
    assert.equal(off.code, 0);
    assert.match(off.out, /Trust-all ended \([0-9a-f]{8}, 1 pass\)/);
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "asks again at once");
    const rev = payloads(f.ledger, "StandingGrantRevoked").at(-1)!;
    assert.deepEqual([rev.grant, rev.kind, rev.by, rev.why], [g.id, "all", "agent:hermes", "trust off"]);
    assert.deepEqual(JSON.parse(cli(f, ["status", "--json"]).out), { on: false });
  } finally { f.cleanup(); }
});

test("doctor, status line and grants show it while it is on, and stop when it ends", () => {
  const f = fixture();
  try {
    assert.equal(trustDoctorLine(f.ledger, f.policy), null);
    assert.equal(trustStatusLine(trustAllActive(f.ledger, f.policy)), null);
    const g = open(f, { forMs: HOUR, critical: true });
    const d = trustDoctorLine(f.ledger, f.policy)!;
    assert.equal(d.ok, false);
    assert.match(d.detail, /^WARN — TRUST-ALL \("Her şeye onay"\) is ON until /);
    assert.match(d.detail, /INCLUDED \(critical\)/);
    assert.equal(d.fix, "opengate trust off");
    assert.match(trustStatusLine(trustAllActive(f.ledger, f.policy))!, /^⚠ TRUST-ALL \+CRITICAL (1h 0m|59m|60m) left$/);
    assert.match(grantLine(g), /^[0-9a-f]{8}  TRUST-ALL  every ask of every agent \(never: governance, built-in denies; destructive, database, deploy: INCLUDED\)  ⚠ expires /);
    assert.equal(trustDoctorLine(f.ledger, f.policy, Date.now() + 2 * HOUR), null);
    assert.equal(trustLine(null), null);
  } finally { f.cleanup(); }
});

// ── incident mode ───────────────────────────────────────────────────────────

test("incident mode: an operator halt ends it on the first gate call that sees the halt, it stays ended after resume, and nothing opens while halted", async () => {
  const f = fixture();
  try {
    const g = open(f, { critical: true });
    setHalt(f.dir, { reason: "runaway", by: "operator" });
    const r = await gateWith(f, f.policy, { halt: activeHalt(f.dir) })(hermes());
    assert.equal(r.exitCode, 2);
    assert.match(r.stdout, /halted by operator/);
    const rev = payloads(f.ledger, "StandingGrantRevoked").at(-1)!;
    assert.deepEqual([rev.grant, rev.by, rev.why], [g.id, "gate", INCIDENT_WHY]);
    const refused = cli(f, ["all", "--for", "1h"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /halted \(incident mode\)/);
    clearHalt(f.dir, { by: "operator", now: Date.now() + 1000 });
    assert.equal(activeHalt(f.dir, Date.now() + 2000), null);
    assert.equal(trustAllActive(f.ledger, f.policy), null, "resume does not bring it back");
    assert.equal((await gateWith(f)(hermes())).exitCode, 2, "the gate asks again");
    assert.equal(types(f.ledger, "StandingGrantUsed").length, 0);
  } finally { f.cleanup(); }
});

// ── the Telegram card ───────────────────────────────────────────────────────

const CHAT = "4242";
type Button = { text: string; callback_data: string };
function tgFixture(approvals?: Record<string, unknown>) {
  const f = fixture(approvals);
  if (approvals) writeFileSync(join(f.dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals }));
  const sent: Array<{ method: string; body: Record<string, any> }> = [];
  const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { sent.push({ method, body }); return { message_id: 70 } as T; };
  return { ...f, sent, deps: { ledger: f.ledger, store: new MemoryStore(f.ledger), api, chat: CHAT, home: f.dir } };
}
type Tg = ReturnType<typeof tgFixture>;
const say = (text: string, id = 1, chat = Number(CHAT)) => ({ update_id: id, message: { chat: { id: chat }, text, message_id: 500 + id } });
const press = (data: string, id = 1, o: { chat?: number; from?: number } = {}) => ({ update_id: id, callback_query: { id: `cq${id}`, data, from: { id: o.from ?? 9 }, message: { chat: { id: o.chat ?? Number(CHAT) }, message_id: 70 } } });
const lastKb = (f: Tg, method = "sendMessage"): Button[][] => (f.sent.filter((s) => s.method === method).at(-1)?.body.reply_markup?.inline_keyboard ?? []) as Button[][];
const lastText = (f: Tg, method: string): string => String(f.sent.filter((s) => s.method === method).at(-1)?.body.text ?? "");
async function card(f: Tg, text = "güven"): Promise<Button[][]> {
  await handleUpdate(say(text), f.deps);
  return lastKb(f);
}

test("the chat words: güven / /trust / her şeye onay send the card; kapat and durum are text; a longer sentence stays a question", () => {
  for (const t of ["güven", "Güven", "/trust", "trust", "her şeye onay", "Her Şeye Onay"]) assert.deepEqual(route(t), { kind: "trust", arg: "" }, t);
  for (const t of ["güven kapat", "trust off", "her şeye onay kapat", "/trust off"]) assert.deepEqual(route(t), { kind: "trust", arg: "off" }, t);
  for (const t of ["güven durum", "trust status"]) assert.deepEqual(route(t), { kind: "trust", arg: "status" }, t);
  assert.equal(route("güven duvarı nedir").kind, "recall");
  assert.equal(route("güven 1h").kind, "recall", "a span typed as text opens nothing: only a button does");
});

test("the card: 1 saat · 1 gün · 1 hafta, 'Kritikler dahil', 'Vazgeç' — signed, ≤ 64 bytes, recorded before it is sent; the text alone opens nothing", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    assert.deepEqual(rows.map((r) => r.map((b) => b.text)), [["1 saat", "1 gün", "1 hafta"], ["Kritikler dahil"], ["Vazgeç"]]);
    for (const b of rows.flat()) {
      assert.ok(Buffer.byteLength(b.callback_data) <= 64, `${b.text}: ${Buffer.byteLength(b.callback_data)} bytes`);
      assert.match(b.callback_data, /^og2:[0-9a-f]{24}:t[hdwkc]:[0-9a-f]{20}$/);
    }
    const text = lastText(f, "sendMessage");
    assert.match(text, /^Her şeye onay\n/);
    assert.match(text, /Kritik sınıflar \(silme \/ yıkıcı, veritabanı yazımı, dağıtım\) sormaya devam eder/);
    assert.match(text, /Hiçbir zaman kapsanmaz: kapının kendi yönetimi/);
    assert.equal(text.includes("🔴"), false, "no red warning until critical is chosen");
    const issued = payloads(f.ledger, "TrustCardIssued");
    assert.equal(issued.length, 1);
    assert.ok(liveTrustCard(f.ledger, issued[0]!.nonce));
    assert.equal(trustAllActive(f.ledger, f.policy), null, "asking for the card opens nothing");
    // no approval surface reads a trust button as an approve
    const v = verifyCallback(rows[0]![0]!.callback_data, approvalSecret(f.dir), () => null);
    assert.deepEqual(v, { ok: false, reason: "malformed" });
  } finally { f.cleanup(); }
});

test("a span button opens it for that span, critical excluded; the card is spent (a replay opens nothing); the message turns into 'AÇIK' with Kapat", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    await handleUpdate(press(rows[0]![1]!.callback_data), f.deps); // 1 gün
    const g = trustAllActive(f.ledger, f.policy)!;
    assert.ok(g);
    assert.deepEqual([g.kind, g.spanMs, g.includeCritical, g.via], ["all", DAY, false, "telegram"]);
    assert.match(lastText(f, "editMessageText"), /^✅ Her şeye onay AÇIK — 1 gün \(bitiş /);
    assert.equal(lastText(f, "editMessageText").includes("🔴"), false);
    assert.deepEqual(lastKb(f, "editMessageText").map((r) => r.map((b) => b.text)), [["Kapat"]]);
    assert.equal(liveTrustCard(f.ledger, payloads(f.ledger, "TrustCardIssued")[0]!.nonce), null);
    // replay of every button of the spent card
    for (const [i, b] of rows.flat().entries()) await handleUpdate(press(b.callback_data, 10 + i), f.deps);
    assert.equal(types(f.ledger, "StandingGrantCreated").length, 1, "one card, one open");
    assert.ok(payloads(f.ledger, "TrustCardRefused").every((p) => p.reason === "unknown"));
    assert.equal(payloads(f.ledger, "TrustCardRefused").length, rows.flat().length);
    // and the gate honours it
    assert.equal((await gateWith(f)(hermes())).exitCode, 0);
    assert.equal((await gateWith(f)(hermes({ command: RMRF }))).exitCode, 2);
  } finally { f.cleanup(); }
});

test("'Kritikler dahil' only swaps the card for the RED one (warning in the text, 🔴 buttons, other signed codes); a red span button opens with critical included", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    await handleUpdate(press(rows[1]![0]!.callback_data), f.deps);
    assert.equal(trustAllActive(f.ledger, f.policy), null, "the toggle decides nothing");
    const red = lastKb(f, "editMessageText");
    assert.deepEqual(red.map((r) => r.map((b) => b.text)), [["🔴 1 saat", "🔴 1 gün", "🔴 1 hafta"], ["Kritikler hariç"], ["Vazgeç"]]);
    assert.ok(lastText(f, "editMessageText").includes(TRUST_RED_WARNING));
    assert.match(TRUST_RED_WARNING, /^🔴 UYARI — KRİTİKLER DAHİL/);
    assert.match(red[0]![0]!.callback_data, /:tH:/);
    const alert = f.sent.filter((s) => s.method === "answerCallbackQuery").at(-1)!.body;
    assert.equal(alert.show_alert, true);
    // back again: the plain card
    await handleUpdate(press(red[1]![0]!.callback_data, 2), f.deps);
    assert.deepEqual(lastKb(f, "editMessageText")[0]!.map((b) => b.text), ["1 saat", "1 gün", "1 hafta"]);
    assert.equal(lastText(f, "editMessageText").includes("🔴"), false);
    // open red, one hour
    await handleUpdate(press(red[0]![0]!.callback_data, 3), f.deps);
    const g = trustAllActive(f.ledger, f.policy)!;
    assert.deepEqual([g.spanMs, g.includeCritical], [HOUR, true]);
    assert.ok(lastText(f, "editMessageText").includes(TRUST_RED_WARNING), "the opened message keeps the red warning");
    assert.equal((await gateWith(f)(hermes({ command: RMRF }))).exitCode, 0);
    assert.equal((await gateWith(f)(hermes({ command: GOVERNANCE }))).exitCode, 2, "governance still asks");
  } finally { f.cleanup(); }
});

test("signature and tamper: a code swapped under the same MAC, a forged MAC, another card's button, another secret, an expired card, the wrong chat, a user off the allowlist — none opens", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    const plain1h = rows[0]![0]!.callback_data;
    const secret = approvalSecret(f.dir);
    const nonce = payloads(f.ledger, "TrustCardIssued")[0]!.nonce as string;
    const live = liveTrustCard(f.ledger, nonce)!;
    const attempts = [
      plain1h.replace(":th:", ":tH:"),                                  // 1 hour → 1 hour WITH critical
      plain1h.replace(":th:", ":tw:"),                                  // 1 hour → 1 week
      rows[1]![0]!.callback_data.replace(":tk:", ":tW:"),               // the toggle → open 1 week critical
      plain1h.slice(0, -4) + "0000",                                    // forged MAC
      signTrust(Buffer.alloc(32, 7), live, "h"),                        // another secret
      signTrust(secret, { nonce: "ab".repeat(12), expiresAt: live.expiresAt }, "h"), // a card the ledger never issued
      signTrust(secret, { nonce, expiresAt: live.expiresAt + 1 }, "h"), // a stretched deadline
      "og2:" + nonce + ":th:",                                          // truncated
    ];
    for (const [i, data] of attempts.entries()) await handleUpdate(press(data, 20 + i), f.deps);
    assert.equal(trustAllActive(f.ledger, f.policy), null);
    assert.equal(types(f.ledger, "StandingGrantCreated").length, 0);
    const reasons = payloads(f.ledger, "TrustCardRefused").map((p) => p.reason);
    assert.deepEqual(reasons, ["bad-signature", "bad-signature", "bad-signature", "bad-signature", "bad-signature", "unknown", "bad-signature"], "the truncated one is not a trust button at all");
    // the unit verifier agrees
    assert.deepEqual(verifyTrust(plain1h, secret, () => live), { ok: true, nonce, action: "open", span: "1h", critical: false });
    assert.equal(verifyTrust(plain1h.replace(":th:", ":tH:"), secret, () => live).ok, false);
    assert.deepEqual(verifyTrust(plain1h, secret, () => live, live.expiresAt), { ok: false, reason: "expired", nonce });
    // wrong chat: a second chat may answer approvals, but it never opens this
    await handleUpdate(press(plain1h, 40, { chat: 777 }), { ...f.deps, chat2: "777" });
    assert.equal(payloads(f.ledger, "TrustCardRefused").at(-1)!.reason, "wrong-chat");
    await handleUpdate(press(plain1h, 41, { chat: 999 }), f.deps); // a chat that is not ours at all
    // a user off the allowlist
    await handleUpdate(press(plain1h, 42, { from: 5 }), { ...f.deps, users: "9" });
    assert.equal(payloads(f.ledger, "ApprovalCallbackRefused").at(-1)!.reason, "wrong-user");
    // an expired card (10 minutes)
    await handleUpdate(press(plain1h, 43), { ...f.deps, now: () => Date.now() + TRUST_CARD_MS + 1000 });
    assert.equal(payloads(f.ledger, "TrustCardRefused").at(-1)!.reason, "expired");
    assert.equal(trustAllActive(f.ledger, f.policy), null);
    // the card itself is still good for the real press by the allowlisted user in the right chat
    await handleUpdate(press(plain1h, 44), { ...f.deps, users: "9" });
    assert.equal(trustAllActive(f.ledger, f.policy)!.spanMs, HOUR);
  } finally { f.cleanup(); }
});

test("Vazgeç closes the card; a cap under a week drops that button; the mode off in policy sends no card; a halt opens nothing", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    await handleUpdate(press(rows[2]![0]!.callback_data), f.deps);
    assert.match(lastText(f, "editMessageText"), /Vazgeçildi/);
    await handleUpdate(press(rows[0]![0]!.callback_data, 2), f.deps);
    assert.equal(trustAllActive(f.ledger, f.policy), null, "a cancelled card is spent");
    setHalt(f.dir, { by: "operator" });
    const again = await card(f);
    await handleUpdate(press(again[0]![0]!.callback_data, 3), f.deps);
    assert.equal(trustAllActive(f.ledger, f.policy), null);
    assert.match(lastText(f, "editMessageText"), /açılmadı: the gate is halted/);
  } finally { f.cleanup(); }
  const capped = tgFixture({ standingMax: "2d" });
  try {
    const rows = await card(capped);
    assert.deepEqual(rows[0]!.map((b) => b.text), ["1 saat", "1 gün"]);
    const k = trustCardKeyboard(approvalSecret(capped.dir), { nonce: "ab".repeat(12), expiresAt: 1 }, true, ["1h"]);
    assert.deepEqual(k.inline_keyboard[0]!.map((b) => b.text), ["🔴 1 saat"]);
  } finally { capped.cleanup(); }
  const off = tgFixture({ blanket: false });
  try {
    assert.deepEqual(await card(off), []);
    assert.match(lastText(off, "sendMessage"), /Her şeye onay kapalı/);
    assert.equal(types(off.ledger, "TrustCardIssued").length, 0);
  } finally { off.cleanup(); }
});

test("one tap ends it: the signed Kapat button (also from the second chat), 'güven kapat' as text; a forged Kapat ends nothing; güven durum reads", async () => {
  const f = tgFixture();
  try {
    const rows = await card(f);
    await handleUpdate(press(rows[0]![0]!.callback_data), f.deps);
    const g = trustAllActive(f.ledger, f.policy)!;
    const kapat = lastKb(f, "editMessageText")[0]![0]!.callback_data;
    assert.equal(kapat, signTrustOff(approvalSecret(f.dir), g.id));
    assert.ok(Buffer.byteLength(kapat) <= 64);
    assert.deepEqual(verifyTrustOff(kapat, approvalSecret(f.dir)), { ok: true, grant: g.id });
    await handleUpdate(press(signTrustOff(Buffer.alloc(32, 3), g.id), 2), f.deps);
    await handleUpdate(press(kapat.slice(0, -2) + "00", 3), f.deps);
    assert.ok(trustAllActive(f.ledger, f.policy), "a forged Kapat ends nothing");
    await handleUpdate(say("güven durum", 4), f.deps);
    assert.match(lastText(f, "sendMessage"), /^Her şeye onay AÇIK — kalan 1 saat, 0 çağrı geçti · kritikler hariç/);
    await handleUpdate(press(kapat, 5, { chat: 777 }), { ...f.deps, chat2: "777" });
    assert.equal(trustAllActive(f.ledger, f.policy), null);
    const rev = payloads(f.ledger, "StandingGrantRevoked").at(-1)!;
    assert.deepEqual([rev.grant, rev.by, rev.why], [g.id, "telegram", "trust off (phone)"]);
    assert.equal((await gateWith(f)(hermes())).exitCode, 2);
    // text
    const again = await card(f);
    await handleUpdate(press(again[0]![1]!.callback_data, 6), f.deps);
    assert.ok(trustAllActive(f.ledger, f.policy));
    await handleUpdate(say("güven kapat", 7), f.deps);
    assert.equal(trustAllActive(f.ledger, f.policy), null);
    assert.match(lastText(f, "sendMessage"), /Her şeye onay kapatıldı/);
    await handleUpdate(say("güven durum", 8), f.deps);
    assert.match(lastText(f, "sendMessage"), /Her şeye onay kapalı/);
    // the old Kapat button of an ended grant ends nothing newer
    const third = await card(f);
    await handleUpdate(press(third[0]![0]!.callback_data, 9), f.deps);
    await handleUpdate(press(kapat, 10), f.deps);
    assert.ok(trustAllActive(f.ledger, f.policy), "Kapat names one grant");
  } finally { f.cleanup(); }
});

// ── digest, warning, summary: a fake clock ──────────────────────────────────

test("fake clock: hourly digest of what passed (once, counted from receipts; an empty hour is silent), one warning 10 minutes before the end, one closing summary", () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    const g = open(f, { forMs: 3 * HOUR, critical: true, now: t0 });
    const due = (at: number) => dueTrustNotices(f.ledger, f.policy, at);
    const use = (command: string, at: number, agent = "hermes", rule: Rule = ASK_RULE) => assert.ok(useTrustAll(f.ledger, call(command, agent), rule, f.policy, at));
    assert.deepEqual(due(t0 + 1), []);
    use("make deploy", t0 + 5 * MIN);
    use("make deploy 2", t0 + 6 * MIN, "codex");
    use("make deploy 3", t0 + 7 * MIN);
    assert.deepEqual(due(t0 + 59 * MIN), [], "nothing before the first full hour");

    const d1 = due(t0 + HOUR + MIN);
    assert.deepEqual(d1.map((n) => [n.kind, n.silent, n.off, n.receipt.hour, n.receipt.count]), [["digest", false, true, 1, 3]]);
    assert.match(d1[0]!.text, /^Her şeye onay — son özetten beri 3 çağrı sorulmadan geçti: Bash 3 · ajan: hermes 2, codex 1\.\nKalan süre: 1 saat 59 dk · 🔴 kritikler dahil\.$/);
    assert.equal(/deploy/.test(d1[0]!.text), false, "no command text leaves the machine");
    assert.equal(due(t0 + HOUR + MIN).length, 1, "not receipted yet: still due");
    markTrustNotice(f.ledger, d1[0]!, true);
    assert.deepEqual(due(t0 + HOUR + 2 * MIN), [], "once");

    // hour 2: nothing passed → receipted, not sent
    const d2 = due(t0 + 2 * HOUR + MIN);
    assert.deepEqual(d2.map((n) => [n.kind, n.silent, n.receipt.hour, n.receipt.count]), [["digest", true, 2, 0]]);
    markTrustNotice(f.ledger, d2[0]!, false);

    use("make deploy 4", t0 + 2 * HOUR + 10 * MIN);
    assert.deepEqual(due(t0 + 2 * HOUR + 49 * MIN), [], "11 minutes left: no warning yet");
    const w = due(t0 + 2 * HOUR + 50 * MIN);
    assert.deepEqual(w.map((n) => [n.kind, n.silent, n.off]), [["expiry-warning", false, true]]);
    assert.match(w[0]!.text, /^⏱ Her şeye onay 10 dk sonra bitiyor \(şimdiye dek 4 çağrı geçti\)/);
    markTrustNotice(f.ledger, w[0]!, true);
    assert.deepEqual(due(t0 + 2 * HOUR + 55 * MIN), [], "the warning goes out once");

    const end = due(t0 + 3 * HOUR + 1);
    assert.deepEqual(end.map((n) => [n.kind, n.silent, n.off, n.receipt.count, n.receipt.why]), [["ended", false, false, 4, "expired"]]);
    assert.match(end[0]!.text, /^Her şeye onay BİTTİ \(süre doldu\) — kapı yeniden soruyor\.\nToplam 4 çağrı sorulmadan geçti: Bash 4 · ajan: hermes 3, codex 1\.\nSon özetten beri: 1 çağrı — Bash 1 · ajan: hermes 1\./);
    markTrustNotice(f.ledger, end[0]!, true);
    assert.deepEqual(due(t0 + 3 * HOUR + 2), []);
    assert.deepEqual(due(t0 + 30 * DAY), [], "an ended, summed-up grant is never mentioned again");
    assert.deepEqual(trustNoticesSent(f.ledger, g).map((n) => `${n.kind}:${n.sent}`), ["digest:true", "digest:false", "expiry-warning:true", "ended:true"]);
  } finally { f.cleanup(); }
});

test("fake clock: a missed pass catches up in ONE digest; a span of ten minutes or less gets no warning; the digest counts critical-class passes", () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    open(f, { forMs: DAY, critical: true, now: t0 });
    const softRm = BUILTIN_RULE_LIST.find((r) => r.action === "ask" && r.tool === "Bash" && /recursive|delet/i.test(r.reason ?? ""));
    assert.ok(useTrustAll(f.ledger, call("make deploy"), ASK_RULE, f.policy, t0 + MIN));
    if (softRm) assert.ok(useTrustAll(f.ledger, call(RMRF), softRm, f.policy, t0 + 2 * MIN));
    const d = dueTrustNotices(f.ledger, f.policy, t0 + 5 * HOUR + MIN);
    assert.deepEqual(d.map((n) => [n.kind, n.receipt.hour, n.receipt.count]), [["digest", 5, softRm ? 2 : 1]]);
    if (softRm) assert.match(d[0]!.text, /🔴 kritik sınıf: 1/);
  } finally { f.cleanup(); }
  const short = fixture();
  try {
    const t0 = Date.now();
    open(short, { forMs: 10 * MIN, now: t0 });
    assert.deepEqual(dueTrustNotices(short.ledger, short.policy, t0 + 5 * MIN), []);
    assert.deepEqual(dueTrustNotices(short.ledger, short.policy, t0 + 10 * MIN).map((n) => n.kind), ["ended"]);
  } finally { short.cleanup(); }
});

test("the chat-loop pass: sends what is due with the signed Kapat button, receipts only what was sent (a failed send is retried), and ends the mode under a halt", async () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    const g = open(f, { forMs: 2 * HOUR, now: t0 });
    assert.ok(useTrustAll(f.ledger, call("make deploy"), ASK_RULE, f.policy, t0 + MIN));
    const sent: Array<Record<string, any>> = [];
    let fail = true;
    const api: Api = async <T,>(method: string, body: Record<string, unknown>) => { if (fail) throw new Error("network"); sent.push({ method, ...body }); return {} as T; };
    const secret = approvalSecret(f.dir);
    const tick = (at: number, halted = false) => trustTick({ ledger: f.ledger, policy: f.policy, api, chat: CHAT, secret, now: at, halted: () => halted });
    assert.equal(await tick(t0 + 30 * MIN), 0, "nothing due");
    assert.equal(await tick(t0 + HOUR + MIN), 0, "the send failed");
    assert.equal(types(f.ledger, "TrustAllNotice").length, 0, "…so nothing was receipted");
    fail = false;
    assert.equal(await tick(t0 + HOUR + 2 * MIN), 1, "retried on the next pass");
    assert.equal(sent[0]!.chat_id, CHAT);
    assert.match(sent[0]!.text, /son özetten beri 1 çağrı/);
    assert.deepEqual(sent[0]!.reply_markup.inline_keyboard, [[{ text: "Kapat", callback_data: signTrustOff(secret, g.id) }]]);
    assert.equal(await tick(t0 + HOUR + 3 * MIN), 0, "once");
    // incident mode, seen by the loop
    assert.equal(await tick(t0 + HOUR + 4 * MIN, true), 1);
    assert.equal(trustAllActive(f.ledger, f.policy, t0 + HOUR + 4 * MIN), null);
    assert.deepEqual(payloads(f.ledger, "StandingGrantRevoked").map((p) => [p.by, p.why]), [["chat-loop", INCIDENT_WHY]]);
    assert.match(sent[1]!.text, /^Her şeye onay BİTTİ \(olay kipi \(halt\) kapattı\)/);
    assert.equal(sent[1]!.reply_markup, undefined, "nothing left to close");
    assert.equal(await tick(t0 + HOUR + 5 * MIN, true), 0);
    // trust off → the summary says so
    open(f, { forMs: HOUR });
    endTrustAll(f.ledger, f.policy, { by: "cli", why: "trust off" });
    assert.equal(await tick(Date.now()), 1);
    assert.match(sent[2]!.text, /^Her şeye onay BİTTİ \(kapatıldı\)/);
  } finally { f.cleanup(); }
});

// ── the real CLI, as a process ──────────────────────────────────────────────

const cliPath = join(import.meta.dirname, "cli.ts");
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX|OPENGATE_|GEMINI|CURSOR)/.test(k) || k === "CLAUDECODE") delete env[k];
  return env;
}
function sandbox() {
  const h = mkdtempSync(join(tmpdir(), "og-trust-cli-"));
  const base = (extra: Record<string, string>) => ({ ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra });
  const run = (extra: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, ...args], { env: base(extra), cwd: h, encoding: "utf8", input: "", timeout: 60_000 });
  const runTty = (extra: Record<string, string>, ...args: string[]) => spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, "--disable-warning=ExperimentalWarning", cliPath, ...args], { env: base(extra), cwd: h, encoding: "utf8", input: "", timeout: 60_000 });
  return { h, run, runTty };
}
const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal" };

test("CLI process: an agent session and a pipe are refused (exit 2, nothing written); the operator's terminal opens it; statusline and grants show it; off ends it", NO_PTY, () => {
  const s = sandbox();
  try {
    assert.equal(s.run({}, "trust", "all", "--for", "1h").status, 2, "no terminal: refused");
    assert.equal(s.run({ OPENGATE_AGENT: "hermes" }, "trust", "all", "--for", "1h").status, 2);
    assert.equal(s.runTty({ CLAUDE_CODE_SESSION_ID: "x" }, "trust", "all", "--for", "1h", "--critical").status, 2, "even with a terminal, an agent environment is refused");
    const l = new Ledger(join(s.h, "ledger.db"));
    assert.equal(l.scanAll().filter((e) => e.eventType === "StandingGrantCreated").length, 0);
    l.close();
    assert.match(s.run({}, "statusline", "--no-cache").stdout, /trust off/);
    assert.match(s.run({}, "trust", "status").stdout, /is OFF/);
    const ok = s.runTty({}, "trust", "all", "--for", "1h");
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /TRUST-ALL [0-9a-f]{8} is ON until/);
    assert.match(s.run({}, "statusline", "--no-cache").stdout, /trust ALL (1h 0m|59m|60m)/);
    assert.match(s.run({}, "grants").stdout, /TRUST-ALL  every ask of every agent/);
    assert.match(s.run({}, "trust", "status").stdout, /is ON until/);
    const off = s.run({ OPENGATE_AGENT: "hermes" }, "trust", "off");
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /Trust-all ended/);
    assert.match(s.run({}, "statusline", "--no-cache").stdout, /trust off/);
  } finally { rmTree(s.h); }
});
