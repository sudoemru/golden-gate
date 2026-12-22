/**
 * Operating mode (`opengate mode`, mode.ts): normal / incident.
 *
 * Every test runs on a temp ledger; the CLI test runs with OPENGATE_HOME pointed at a temp dir and never sends a
 * Telegram message (the command does not build a notifier inside a test run). No real provider is contacted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { DEFAULT_POLICY, withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { MemoryStore } from "./memory.ts";
import { createBlanket, createTrustAll, grantFromRequest, standingFor } from "./standing.ts";
import { changeMode, currentMode, incidentOn, modeLine } from "./mode.ts";
import { cmdMode } from "./mode-cmd.ts";
import { answer, route } from "./telegram-chat.ts";
import { doctor } from "./doctor.ts";
import { rmTree } from "./fs.testkit.ts";
import { ask } from "./models/ask.ts";
import { homeModelsPath } from "./models/config.ts";
import { anthropicMessage, asRemote, fakeProvider } from "./models/fake-openai.testkit.ts";
import { setModelKey } from "./models/keys.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const DAY = 86_400_000;
const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const POLICY: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE] } as Policy);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-mode-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}
type Fx = ReturnType<typeof fixture>;
const hermes = (command = "make deploy", session = "s1") => JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, tool_name: "Bash", tool_input: { command }, cwd: "/work/p" });
const gate = (f: Fx, payload: string) => runGate(payload, {
  policy: POLICY, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", standing: standingFor(f.ledger, POLICY),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
});
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);
const payloads = (l: Ledger, t: string) => types(l, t).map((e) => JSON.parse(e.payload!) as Record<string, any>);
const OPERATOR = { actor: "operator", via: "cli" };
const AGENT_ENV = { CLAUDECODE: "1" };

test("the mode is the newest ModeChanged receipt: on by anyone, off only by the operator's terminal, refusals receipted", () => {
  const f = fixture();
  try {
    assert.deepEqual(currentMode(f.ledger), { mode: "normal", since: null, by: null, via: null, reason: null, event: null });
    assert.equal(modeLine(currentMode(f.ledger)), null);

    const on = changeMode(f.ledger, { to: "incident", actor: "agent:claude-code", via: "cli", reason: "runaway deploy loop" });
    assert.ok(on.ok && on.changed && on.from === "normal");
    assert.equal(incidentOn(f.ledger), true);
    const v = currentMode(f.ledger);
    assert.deepEqual([v.mode, v.by, v.via, v.reason], ["incident", "agent:claude-code", "cli", "runaway deploy loop"]);
    assert.match(modeLine(v)!, /^INCIDENT mode since .* \(by agent:claude-code via cli — runaway deploy loop\): blanket and trust-all approvals are suspended, remote model calls are refused$/);

    const again = changeMode(f.ledger, { to: "incident", actor: "operator", via: "cli" });
    assert.ok(again.ok && !again.changed, "already on: nothing is written");
    assert.equal(types(f.ledger, "ModeChanged").length, 1);

    for (const who of [{ actor: "agent:claude-code", via: "cli" }, { actor: "unknown", via: "cli" }, { actor: "telegram", via: "telegram" }, { actor: "operator", via: "telegram" }]) {
      const off = changeMode(f.ledger, { to: "normal", ...who });
      assert.ok(!off.ok && off.code === "human-only" && off.receipt !== null, JSON.stringify(who));
      assert.match(off.ok ? "" : off.message, /your own terminal/);
    }
    assert.equal(incidentOn(f.ledger), true, "a refused change changes nothing");
    assert.deepEqual(payloads(f.ledger, "ModeChangeRefused").map((p) => [p.to, p.from, p.by, p.why]), [
      ["normal", "incident", "agent:claude-code", "human-only"], ["normal", "incident", "unknown", "human-only"], ["normal", "incident", "telegram", "human-only"], ["normal", "incident", "operator", "human-only"],
    ]);

    const bad = changeMode(f.ledger, { to: "lockdown", ...OPERATOR });
    assert.ok(!bad.ok && bad.code === "bad-mode");

    const off = changeMode(f.ledger, { to: "normal", ...OPERATOR });
    assert.ok(off.ok && off.changed && off.from === "incident");
    assert.equal(incidentOn(f.ledger), false);
    assert.deepEqual(payloads(f.ledger, "ModeChanged").map((p) => [p.from, p.to, p.by, p.via]), [["normal", "incident", "agent:claude-code", "cli"], ["incident", "normal", "operator", "cli"]]);
    assert.equal(f.ledger.verify().ok, true);

    // A receipt whose target cannot be read is an incident, not "normal".
    f.ledger.append({ agent: "opengate", sessionId: "x", eventType: "ModeChanged", payload: { to: 7 } });
    assert.equal(incidentOn(f.ledger), true);
  } finally { f.cleanup(); }
});

test("the gate: a blanket and a trust-all pass nothing while incident mode is on, come back in normal mode, and an exact standing grant keeps passing", async () => {
  const f = fixture();
  try {
    const first = await gate(f, hermes());
    assert.equal(first.exitCode, 2, "asks first");
    // The operator answers that request with a standing grant for exactly this call.
    const nonce = payloads(f.ledger, "ApprovalRequested").at(-1)!.nonce as string;
    assert.ok(grantFromRequest(f.ledger, nonce, DAY, { via: "cli", policy: POLICY }).ok);
    assert.ok(createBlanket(f.ledger, { agent: "hermes", forMs: DAY, via: "cli", policy: POLICY }).ok);

    assert.equal((await gate(f, hermes("./deploy.sh staging", "s2"))).exitCode, 0, "the blanket passes another deploy");
    assert.equal(payloads(f.ledger, "StandingGrantUsed").at(-1)!.kind, "blanket");

    assert.ok(changeMode(f.ledger, { to: "incident", actor: "agent:hermes", via: "cli" }).ok);
    const usedBefore = types(f.ledger, "StandingGrantUsed").length;
    assert.equal((await gate(f, hermes("./deploy.sh staging", "s3"))).exitCode, 2, "incident: the blanket passes nothing — the ask is asked");
    assert.equal(types(f.ledger, "StandingGrantUsed").length, usedBefore);
    assert.equal((await gate(f, hermes("make deploy", "s1"))).exitCode, 0, "the grant for this exact call still passes");
    assert.notEqual(payloads(f.ledger, "StandingGrantUsed").at(-1)!.kind, "blanket");

    // Nothing wide can be opened while it is on, and each refusal is receipted.
    const blanket = createBlanket(f.ledger, { agent: "codex", forMs: DAY, via: "cli", policy: POLICY });
    const trust = createTrustAll(f.ledger, { forMs: DAY, critical: false, via: "cli", policy: POLICY });
    assert.ok(!blanket.ok && /incident mode is on/.test(blanket.message));
    assert.ok(!trust.ok && /incident mode is on/.test(trust.message));
    assert.deepEqual(payloads(f.ledger, "StandingGrantRefused").map((p) => [p.kind, p.why]), [["blanket", "incident"], ["all", "incident"]]);

    assert.ok(changeMode(f.ledger, { to: "normal", ...OPERATOR }).ok);
    assert.equal((await gate(f, hermes("./deploy.sh staging", "s4"))).exitCode, 0, "suspended, not revoked: the blanket works again");
    assert.ok(createTrustAll(f.ledger, { forMs: DAY, critical: false, via: "cli", policy: POLICY }).ok);
    assert.ok(changeMode(f.ledger, { to: "incident", actor: "telegram", via: "telegram" }).ok);
    assert.equal((await gate(f, hermes("bash scripts/deploy all", "s5"), )).exitCode, 2, "trust-all is suspended too");
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); }
});

test("a remote model call is refused before any socket while incident mode is on, with a receipt and no request; it works again in normal mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mode-ask-"));
  const home = join(dir, "home"), cwd = join(dir, "proj");
  mkdirSync(home); mkdirSync(cwd);
  const HOST = "api.anthropic.com";
  const fake = await fakeProvider(["fake-claude"]);
  fake.respond(() => ({ json: anthropicMessage("four") }));
  writeFileSync(homeModelsPath(home), JSON.stringify({
    version: 1,
    providers: { claude: { kind: "anthropic", baseUrl: `https://${HOST}`, scope: ["*"], prices: { asOf: new Date().toISOString().slice(0, 10), perMTok: { "fake-claude": { in: 3, out: 15 } } } } },
    aliases: { smart: ["claude/fake-claude"] },
    limits: { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 },
  }), { mode: 0o600 });
  // Assembled at runtime: no credential-shaped literal in this file.
  setModelKey(home, "claude", ["s", "k", "-", "t", "e", "s", "t", "-"].join("") + Buffer.from(`mode-${process.pid}-0123456789abcdef`).toString("base64url"), { noKeychain: true });
  const ledger = new Ledger(join(home, "ledger.db"));
  try {
    const net = asRemote(fake, HOST);
    const call = () => ask({ alias: "smart", prompt: "2+2?", cwd, agent: "claude-code", sessionId: "s1", via: "cli" }, { ledger, opengateHome: home, env: {}, execArgv: [], keys: { noKeychain: true }, fetch: net.fetch, lookup: net.lookup });
    assert.ok(changeMode(ledger, { to: "incident", actor: "agent:claude-code", via: "cli" }).ok);
    const refused = await call();
    assert.deepEqual([refused.status, refused.status !== "done" ? refused.code : ""], ["refused", "incident"]);
    assert.match(refused.status !== "done" ? refused.message : "", /incident mode is on .* Nothing was sent/);
    assert.equal(fake.requests.length, 0, "the provider never heard from us");
    const receipt = payloads(ledger, "ModelCallRefused").at(-1)!;
    assert.deepEqual([receipt.code, receipt.provider], ["incident", "claude"]);
    assert.equal(types(ledger, "ModelCallStarted").length, 0, "nothing was reserved");

    assert.ok(changeMode(ledger, { to: "normal", ...OPERATOR }).ok);
    const done = await call();
    assert.equal(done.status, "done", JSON.stringify(done));
  } finally { ledger.close(); await fake.close(); rmTree(dir); }
});

test("opengate mode: an agent can switch incident on and cannot switch it off; one notice per change, receipted; no change, no notice", async () => {
  const f = fixture();
  try {
    const out: string[] = [], err: string[] = [], notices: string[] = [];
    const deps = (env: Record<string, string>, tty: boolean) => ({ ledger: f.ledger, env, tty, out: (s: string) => out.push(s), err: (s: string) => err.push(s), notify: async (text: string) => { notices.push(text); return { sent: 2, detail: "sent" }; } });

    assert.equal(await cmdMode([], deps(AGENT_ENV, false)), 0);
    assert.match(out.at(-1)!, /^Mode: normal\./);
    assert.equal(await cmdMode(["incident", "--reason", "something is deleting branches"], deps(AGENT_ENV, false)), 0);
    assert.match(out.at(-1)!, /^INCIDENT mode is ON/);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /INCIDENT mode is ON \(by agent:claude-code via cli — something is deleting branches\)/);
    assert.deepEqual(payloads(f.ledger, "ModeNoticeSent").map((p) => [p.mode, p.chats]), [["incident", 2]]);

    assert.equal(await cmdMode(["incident"], deps(AGENT_ENV, false)), 0, "already on");
    assert.equal(notices.length, 1, "no change, no notice");

    assert.equal(await cmdMode(["normal"], deps(AGENT_ENV, true)), 2, "an agent identity, even with a terminal");
    assert.equal(await cmdMode(["normal"], deps({}, false)), 2, "no agent variable but no terminal either");
    assert.match(err.at(-1)!, /ended by a person/);
    assert.equal(incidentOn(f.ledger), true);
    assert.equal(notices.length, 1, "a refusal sends nothing");
    assert.equal(types(f.ledger, "ModeChangeRefused").length, 2);

    assert.equal(await cmdMode(["status", "--json"], deps({}, false)), 0);
    assert.equal((JSON.parse(out.at(-1)!) as { mode: string }).mode, "incident");

    assert.equal(await cmdMode(["normal"], deps({}, true)), 0, "the operator's own terminal");
    assert.equal(incidentOn(f.ledger), false);
    assert.equal(notices.length, 2);
    assert.match(notices[1]!, /back to NORMAL mode \(was incident; by operator\)/);
    assert.equal(await cmdMode(["lockdown"], deps({}, true)), 2);
    assert.match(err.at(-1)!, /Usage: opengate mode/);

    // A notifier that throws does not undo the change.
    const broken = { ...deps({}, true), notify: async () => { throw new Error("no network"); } };
    assert.equal(await cmdMode(["incident"], broken), 0);
    assert.equal(incidentOn(f.ledger), true);
    assert.deepEqual(payloads(f.ledger, "ModeNoticeSent").at(-1), { mode: "incident", change: currentMode(f.ledger).event, chats: 0, detail: "no network" });
  } finally { f.cleanup(); }
});

test("the phone: 'olay kipi' switches incident on, 'olay bitti' is refused with a receipt, a question starting with 'olay' stays a question", () => {
  const f = fixture();
  try {
    const deps = { ledger: f.ledger, store: new MemoryStore(f.ledger), home: f.dir };
    assert.deepEqual(route("olay kipi ajan dal siliyor"), { kind: "incident", arg: "kipi ajan dal siliyor" });
    assert.equal(route("/incident on").kind, "incident");
    assert.equal(route("olay").kind, "incident");
    assert.equal(route("olay neydi dün gece?").kind, "recall");

    assert.match(answer("olay", deps).reply, /^Mode: normal\./);
    assert.equal(types(f.ledger, "ModeChanged").length, 0, "the bare word only reads");
    assert.match(answer("olay kipi ajan dal siliyor", deps).reply, /INCIDENT mode is ON \(by telegram via telegram — ajan dal siliyor\)/);
    assert.equal(incidentOn(f.ledger), true);
    assert.match(answer("olay durum", deps).reply, /^INCIDENT mode since/);
    assert.match(answer("olay bitti", deps).reply, /ended by a person: run `opengate mode normal` in your own terminal/);
    assert.equal(incidentOn(f.ledger), true);
    assert.deepEqual(payloads(f.ledger, "ModeChangeRefused").map((p) => [p.by, p.via, p.why]), [["telegram", "telegram", "human-only"]]);
  } finally { f.cleanup(); }
});

test("doctor reports incident mode as a failing line with the way out", () => {
  const home = mkdtempSync(join(tmpdir(), "og-mode-doctor-"));
  try {
    const input = { expectedTails: [], ledgerPath: join(home, "ledger.db"), mcpConfigPath: join(home, "nope.json"), policy: DEFAULT_POLICY };
    assert.equal(doctor(input).some((x) => x.name === "operating mode"), false, "normal mode: no line");
    const checks = doctor({ ...input, incident: "INCIDENT mode since 2026-12-18 09:00Z (by operator via cli): blanket and trust-all approvals are suspended, remote model calls are refused" });
    const c = checks.find((x) => x.name === "operating mode");
    assert.ok(c && !c.ok);
    assert.match(c!.fix ?? "", /opengate mode normal/);
  } finally { rmTree(home); }
});

test("the CLI on a temp home: incident on without a terminal, normal refused (exit 2), status and statusline say it, no Telegram receipt in a test run", () => {
  const home = mkdtempSync(join(tmpdir(), "og-mode-cli-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
    for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_KEY", "CLAUDECODE", "OPENGATE_AGENT"]) delete env[k];
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8" });
    assert.match(run("mode").stdout, /^Mode: normal\./);
    const on = run("mode", "incident", "--reason", "test");
    assert.equal(on.status, 0, on.stderr);
    assert.match(on.stdout, /INCIDENT mode is ON/);
    const off = run("mode", "normal");
    assert.equal(off.status, 2);
    assert.match(off.stderr, /ended by a person/);
    assert.match(run("mode", "status").stdout, /^INCIDENT mode since/);
    assert.match(run("statusline", "--no-cache").stdout, /^gate incident\b/);
    const l = new Ledger(join(home, "ledger.db"));
    try {
      assert.deepEqual([types(l, "ModeChanged").length, types(l, "ModeChangeRefused").length, types(l, "ModeNoticeSent").length], [1, 1, 0]);
    } finally { l.close(); }
  } finally { rmTree(home); }
});

test("the mode lookup reads a partial index, not the ledger: the gate asks it before every wide grant", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mode-index-"));
  const l = new Ledger(join(dir, "ledger.db"));
  try {
    const plan = (l.database.prepare("EXPLAIN QUERY PLAN SELECT * FROM events WHERE event_type = 'ModeChanged' ORDER BY id DESC LIMIT 1").all() as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
    assert.match(plan, /USING INDEX idx_events_mode_changed/, plan);
    assert.equal(l.lastModeChange(), null);
    for (let i = 0; i < 50; i++) l.append({ agent: "codex", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: {} });
    assert.equal(currentMode(l).mode, "normal");
    changeMode(l, { to: "incident", actor: "agent:codex", via: "cli", sessionId: "s" });
    const newest = l.lastModeChange();
    assert.ok(newest && newest.eventType === "ModeChanged" && newest.id === l.lastId());
    assert.equal(currentMode(l).mode, "incident");
  } finally { l.close(); rmTree(dir); }
});
