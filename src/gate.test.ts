import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rateScope, runGate, summarize, ASK_WORKS_IN } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import type { Approver } from "./approver.ts";
import type { Policy } from "./policy.ts";
import { GATE_QUESTIONS, type Answer, type Judge, type JudgeResult } from "./judge.ts";
import { rmTree } from "./fs.testkit.ts";

const policy: Policy = {
  version: 1, default: "allow",
  rules: [
    { tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" },
    { tool: "Write", argMatches: { file_path: "\\.env" }, action: "deny", reason: "Secret file" },
  ],
};

const raw = (tool: string, input: unknown, mode?: string) =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p",
    tool_name: tool, tool_input: input, ...(mode ? { permission_mode: mode } : {}) });

const approver = (available: boolean, approved: boolean): Approver => ({
  available: () => available,
  ask: async () => ({ approved, via: "telegram", detail: "test" }),
});

const decisionOf = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecision;
const reasonOf = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecisionReason;
const systemMessageOf = (o: { stdout: string }) => JSON.parse(o.stdout).systemMessage as string | undefined;

const judgeAnswers = (risk: number): Answer[] => GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool", p: risk }));
const judgeSpy = (result: JudgeResult, available = true) => {
  let calls = 0;
  const judge: Judge = {
    name: "fake",
    local: true,
    available: () => available,
    ask: async () => { calls++; return result; },
  };
  return { judge, calls: () => calls };
};
const judgedPolicy = (mode: "shadow" | "enforce", extra: Partial<NonNullable<Policy["judge"]>> = {}): Policy => ({
  version: 1, default: "allow", rules: [],
  judge: { provider: "ollama", mode, timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"], ...extra },
});
const receiptOf = (seen: Array<Record<string, unknown>>) => seen[0]!.payload as Record<string, unknown>;

function rateFixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-rate-gate-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a rate bucket admits through max, records observed, then denies until expiry", async () => {
  const f = rateFixture();
  let now = new Date("2026-09-27T12:00:00.000Z");
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 3 }, reason: "Bash loop" }] };
  for (let i = 0; i < 2; i++) f.ledger.reserveToolRates({ now, agent: "claude-code", sessionId: "old", cwd: rateScope("/p"), toolName: "Bash", rules: [{ ruleId: (await import("./policy.ts")).normalizedRuleId(p.rules[0]!), windowS: 60, max: 3, layer: "home" }] });
  const allowed = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: p, ledger: f.ledger, now: () => now, env: { OPENGATE_AGENT: "claude-code" } });
  assert.equal(decisionOf(allowed), "allow");
  let receipts = f.ledger.scanAll().filter((e) => e.eventType === "GateDecision");
  assert.deepEqual((JSON.parse(receipts.at(-1)!.payload!) as any).rate, { rule_id: (await import("./policy.ts")).normalizedRuleId(p.rules[0]!), window_s: 60, max: 3, observed: 2, layer: "home", reserved: true });
  const denied = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: p, ledger: f.ledger, now: () => now, env: { OPENGATE_AGENT: "claude-code" } });
  assert.equal(decisionOf(denied), "deny");
  now = new Date("2026-09-27T12:01:00.001Z");
  assert.equal(decisionOf(await runGate(raw("Bash", { command: "ls" }, "default"), { policy: p, ledger: f.ledger, now: () => now, env: { OPENGATE_AGENT: "claude-code" } })), "allow");
  f.cleanup();
});

test("matching rate state failure denies, while no matching rate rule never touches it", async () => {
  const throwing = { append: () => {}, toolCountSince: () => { throw new Error("locked"); }, reserveToolRates: () => { throw new Error("locked"); } };
  const rate: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 3 } }] };
  assert.equal(decisionOf(await runGate(raw("Bash", {}, "default"), { policy: rate, ledger: throwing })), "deny");
  assert.equal(decisionOf(await runGate(raw("Read", {}, "default"), { policy: rate, ledger: throwing })), "allow");
});

test("ordinary deny does not reserve, ordinary ask conservatively reserves before dialog", async () => {
  const f = rateFixture();
  const rate = { tool: "Bash", action: "deny" as const, rate: { window_s: 60, max: 10 } };
  const deny: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", reason: "no" }, rate] };
  await runGate(raw("Bash", {}, "default"), { policy: deny, ledger: f.ledger });
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ToolRateReserved").length, 0);
  const ask: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", reason: "ask" }, rate] };
  await runGate(raw("Bash", {}, "default"), { policy: ask, ledger: f.ledger });
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ToolRateReserved").length, 1);
  f.cleanup();
});

test("home and project rate guards only tighten; breached ask follows mode safety", async () => {
  const f = rateFixture();
  const home: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 5 } }] };
  const project: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", rate: { window_s: 60, max: 1 }, reason: "project limit" }] };
  const now = new Date("2026-09-27T12:00:00.000Z");
  assert.equal(decisionOf(await runGate(raw("Bash", {}, "default"), { policy: home, projectPolicy: project, ledger: f.ledger, now: () => now })), "allow");
  assert.equal(decisionOf(await runGate(raw("Bash", {}, "default"), { policy: home, projectPolicy: project, ledger: f.ledger, now: () => now })), "ask");
  assert.equal(decisionOf(await runGate(raw("Bash", {}, "auto"), { policy: home, projectPolicy: project, ledger: f.ledger, now: () => now })), "deny");
  f.cleanup();
});

// ── review 27.09: rate guards evaluate every rule, count asked calls, bucket by project ──

const rateCall = (tool: string, cwd: string, mode = "default") =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd, tool_name: tool, tool_input: { command: "curl x" }, permission_mode: mode });

test("a breached deny rate guard wins over an ask guard listed before it", async () => {
  const f = rateFixture();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const p: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", action: "ask", rate: { window_s: 60, max: 5 }, reason: "slow down" },
    { tool: "Bash", action: "deny", rate: { window_s: 60, max: 5 }, reason: "hard cap" },
  ] };
  const out: string[] = [];
  for (let i = 0; i < 7; i++) out.push(decisionOf(await runGate(rateCall("Bash", "/p"), { policy: p, ledger: f.ledger, now: () => now })));
  assert.deepEqual(out, ["allow", "allow", "allow", "allow", "allow", "deny", "deny"]);
  const receipt = JSON.parse(f.ledger.scanAll().filter((e) => e.eventType === "GateDecision").at(-1)!.payload!) as { rate: { max: number; reserved: boolean } };
  assert.equal(receipt.rate.reserved, false);
  f.cleanup();
});

test("calls let through by a rate ask still count toward every other matched guard", async () => {
  const f = rateFixture();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const p: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", action: "ask", rate: { window_s: 60, max: 3 }, reason: "soft" },
    { tool: "Bash", action: "deny", rate: { window_s: 60, max: 10 }, reason: "hard 10/min" },
  ] };
  const out: string[] = [];
  for (let i = 0; i < 11; i++) out.push(decisionOf(await runGate(rateCall("Bash", "/p"), { policy: p, ledger: f.ledger, now: () => now })));
  assert.deepEqual(out, [...Array(3).fill("allow"), ...Array(7).fill("ask"), "deny"]);
  f.cleanup();
});

test("a rate bucket is the project: subdirectories and a trailing slash share it", async () => {
  const f = rateFixture();
  const repo = mkdtempSync(join(tmpdir(), "og-rate-repo-"));
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, "src"));
  const now = new Date("2026-09-27T12:00:00.000Z");
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", rate: { window_s: 60, max: 2 } }] };
  const out: string[] = [];
  for (const cwd of [repo, `${repo}/`, join(repo, "src")]) out.push(decisionOf(await runGate(rateCall("Bash", cwd), { policy: p, ledger: f.ledger, now: () => now })));
  assert.deepEqual(out, ["allow", "allow", "deny"]);
  rmTree(repo);
  f.cleanup();
});

test("a tool:\"*\" rate guard counts all tools in one bucket", async () => {
  const f = rateFixture();
  const now = new Date("2026-09-27T12:00:00.000Z");
  const p: Policy = { version: 1, default: "allow", rules: [{ tool: "*", action: "deny", rate: { window_s: 60, max: 2 }, reason: "all tools 2/min" }] };
  const out: string[] = [];
  for (const tool of ["Bash", "Read", "Edit"]) out.push(decisionOf(await runGate(rateCall(tool, "/p"), { policy: p, ledger: f.ledger, now: () => now })));
  assert.deepEqual(out, ["allow", "allow", "deny"]);
  f.cleanup();
});

test("without a home judge config there are zero judge calls and no receipt field", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(1), ms: 1, inputChars: 1 });
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy, judge: spy.judge, ledger });
  assert.equal(spy.calls(), 0);
  assert.equal(receiptOf(seen).judge, undefined);
});

test("shadow records high risk but never changes allow", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(0.93), ms: 7, inputChars: 10 });
  const { ledger, seen } = recorder();
  const out = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: judgedPolicy("shadow"), judge: spy.judge, ledger });
  assert.equal(decisionOf(out), "allow");
  assert.deepEqual(receiptOf(seen).judge, { name: "fake", mode: "shadow", q: 1, risk: 0.93, flags: ["destructive", "exfil_risk", "irreversible"], escalated: false, ms: 7, input: (receiptOf(seen).judge as Record<string, unknown>).input });
});

test("enforce may tighten allow into the existing ask branch", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(0.93), ms: 4, inputChars: 10 });
  const { ledger, seen } = recorder();
  const out = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: judgedPolicy("enforce"), judge: spy.judge, ledger });
  assert.equal(decisionOf(out), "ask");
  assert.match(reasonOf(out), /judge flagged/);
  assert.equal(receiptOf(seen).policy_action, "ask");
  assert.equal((receiptOf(seen).judge as Record<string, unknown>).escalated, true);
});

test("an escalated ask passes the advisory risk through the existing approver branch", async () => {
  const answers = GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool" as const, p: q.id === "destructive" ? 0.93 : 0.1 }));
  const spy = judgeSpy({ ok: true, answers, ms: 4, inputChars: 10 });
  let risk: string | undefined;
  const capture: Approver = { available: () => true, ask: async (q) => { risk = q.risk; return { approved: false, via: "test", detail: "" }; } };
  await runGate(raw("Bash", { command: "ls" }, "default"), { policy: { ...judgedPolicy("enforce"), approverWhen: "always" }, judge: spy.judge, approver: capture });
  assert.equal(risk, "~0.93 destructive");
});

test("an enforced escalation in auto follows the existing fail-closed mode table", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(0.93), ms: 4, inputChars: 10 });
  const out = await runGate(raw("Bash", { command: "ls" }, "auto"), { policy: judgedPolicy("enforce"), judge: spy.judge });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
});

test("a judge can never loosen ask or deny", async () => {
  const low = judgeSpy({ ok: true, answers: judgeAnswers(0), ms: 1, inputChars: 1 });
  const asks: Policy = { ...judgedPolicy("enforce"), default: "ask" };
  assert.equal(decisionOf(await runGate(raw("Bash", { command: "ls" }, "default"), { policy: asks, judge: low.judge })), "ask");
  const high = judgeSpy({ ok: true, answers: judgeAnswers(1), ms: 1, inputChars: 1 });
  const denies: Policy = { ...judgedPolicy("enforce"), default: "deny" };
  assert.equal(decisionOf(await runGate(raw("Bash", { command: "ls" }, "default"), { policy: denies, judge: high.judge })), "deny");
  assert.equal(high.calls(), 0, "deny is never sent to a judge");
});

test("judge failures preserve the deterministic decision byte-for-byte and are receipted", async () => {
  for (const why of ["timeout", "error", "malformed"] as const) {
    const baseline = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: judgedPolicy("enforce") });
    const spy = judgeSpy({ ok: false, why, ms: 9 });
    const { ledger, seen } = recorder();
    const out = await runGate(raw("Bash", { command: "ls" }, "default"), { policy: judgedPolicy("enforce"), judge: spy.judge, ledger });
    assert.deepEqual(out, baseline);
    assert.equal((receiptOf(seen).judge as Record<string, unknown>).failed, why);
  }
  const unavailable = judgeSpy({ ok: false, why: "unavailable", ms: 0 }, false);
  const { ledger, seen } = recorder();
  assert.equal(decisionOf(await runGate(raw("Bash", { command: "ls" }), { policy: judgedPolicy("enforce"), judge: unavailable.judge, ledger })), "allow");
  assert.equal((receiptOf(seen).judge as Record<string, unknown>).failed, "unavailable");
});

test("critical input is not sent; receipt stores only the skip reason", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(1), ms: 1, inputChars: 1 });
  const secret = "sk-" + "Ab12Cd34Ef56Gh78Ij90";
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: `use ${secret}` }), { policy: judgedPolicy("enforce"), judge: spy.judge, ledger });
  assert.equal(spy.calls(), 0);
  assert.deepEqual(receiptOf(seen).judge, { skipped: "critical-finding" });
  assert.doesNotMatch(JSON.stringify(receiptOf(seen)), new RegExp(secret));
});

test("tools outside the home judge allowlist are not judged", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(1), ms: 1, inputChars: 1 });
  await runGate(raw("Read", { file_path: "/p/a" }), { policy: judgedPolicy("enforce"), judge: spy.judge });
  assert.equal(spy.calls(), 0);
});

test("a project-only judge config is ignored", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(1), ms: 1, inputChars: 1 });
  await runGate(raw("Bash", { command: "ls" }), { policy, projectPolicy: judgedPolicy("enforce"), judge: spy.judge });
  assert.equal(spy.calls(), 0);
});

test("successful judge receipts contain a state hash, never state text or key material", async () => {
  const spy = judgeSpy({ ok: true, answers: judgeAnswers(0.93), ms: 1, inputChars: 1 });
  const key = "key-" + "private-material";
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy: judgedPolicy("shadow", { keyEnv: "JUDGE_TEST_KEY" }), judge: spy.judge, ledger, env: { JUDGE_TEST_KEY: key } });
  const serialized = JSON.stringify(receiptOf(seen).judge);
  assert.match(String((receiptOf(seen).judge as Record<string, unknown>).input), /^[a-f0-9]{64}$/);
  assert.doesNotMatch(serialized, /Tool:|Input:|JUDGE_TEST_KEY|private-material/);
});

test("an allow-by-default call passes through", async () => {
  const out = await runGate(raw("Bash", { command: "ls" }), { policy, approver: approver(true, false) });
  assert.equal(decisionOf(out), "allow");
  assert.equal(out.exitCode, 0);
});

test("a deny rule blocks with exit 2 and never asks", async () => {
  let asked = false;
  const spy: Approver = { available: () => true, ask: async () => { asked = true; return { approved: true, via: "t", detail: "" }; } };
  const out = await runGate(raw("Write", { file_path: "/p/.env" }), { policy, approver: spy });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
  assert.equal(asked, false, "a deny must not be negotiable with an approver");
});

test("an approver's yes turns ask into allow", async () => {
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), { policy, approver: approver(true, true) });
  assert.equal(decisionOf(out), "allow");
});

test("an approver's no turns ask into deny", async () => {
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), { policy, approver: approver(true, false) });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
});

test("with no approver but a human present, the harness is asked", async () => {
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "default"), { policy });
  assert.equal(decisionOf(out), "ask");
  assert.equal(out.exitCode, 0);
});

test("a mode that cannot prompt denies, and says which mode", async () => {
  // There is no separate "nobody is here" case any more. An earlier version
  // probed /dev/tty for that, and going live showed a hook subprocess never
  // has one — so every ask silently became a deny and the operator was never
  // asked anything.
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "bypassPermissions"), { policy });
  assert.equal(decisionOf(out), "deny");
  assert.match(reasonOf(out), /bypassPermissions/);
});

test("the mode alone decides whether a question can reach the operator", async () => {
  // A hook has no terminal. The mode is the only thing that says whether the
  // harness will show a dialog, and it is measured (ASK_WORKS_IN).
  for (const mode of ASK_WORKS_IN) {
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "rm -rf x" }, mode), { policy })), "ask", mode);
  }
});

test("in bypassPermissions it denies instead of asking — MEASURED", async () => {
  // 04.09.2026, on this operator's own gate: permissionDecision "ask" is not
  // prompted in this mode, it passes straight through. And this operator works
  // in that mode against live production. Returning "ask" here would have been
  // a rule that silently opened the gate in the single riskiest mode.
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "bypassPermissions"), { policy });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
  assert.match(reasonOf(out), /does not put the question in front of you/);
});

test("in auto mode it denies instead of asking — MEASURED", async () => {
  // 04.09.2026, on this operator's own gate: in auto mode the decision is made
  // by a classifier that does not know our evidence-based rules. It judged
  // `chmod 777` harmless and approved it. `ask` was returned; the command ran
  // unasked.
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "auto"), { policy });
  assert.equal(decisionOf(out), "deny");
});

test("only the verified modes may ask; everything else fails closed", async () => {
  for (const mode of ASK_WORKS_IN) {
    const out = await runGate(raw("Bash", { command: "rm -rf x" }, mode), { policy });
    assert.equal(decisionOf(out), "ask", mode);
  }
  for (const mode of ["auto", "bypassPermissions", "dontAsk", "someFutureMode"]) {
    const out = await runGate(raw("Bash", { command: "rm -rf x" }, mode), { policy });
    assert.equal(decisionOf(out), "deny", mode);
  }
});

test("a missing permission mode is unknown, and unknown fails closed", async () => {
  // A denylist would have let this through. That is the difference between the
  // two shapes, and why the allowlist was chosen.
  const out = await runGate(raw("Bash", { command: "rm -rf x" }), { policy });
  assert.equal(decisionOf(out), "deny");
});

test("unreadable input is denied — the gate does not pass what it cannot read", async () => {
  const out = await runGate("not json at all", { policy });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
});

test("an approver that hangs is a deny, not an open gate", async () => {
  // The harness fails OPEN on a PreToolUse timeout. If we waited for it, the
  // gate's most dangerous outcome would be decided by a deadline, not by us.
  const hangs: Approver = { available: () => true, ask: () => new Promise(() => {}) };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), { policy, approver: hangs, deadlineMs: 20 });
  assert.equal(decisionOf(out), "deny");
  assert.match(reasonOf(out), /no answer in/);
});

test("an approver that throws is a deny", async () => {
  const boom: Approver = { available: () => true, ask: async () => { throw new Error("network"); } };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), { policy, approver: boom });
  assert.equal(decisionOf(out), "deny");
});

test("a project policy can tighten allow into a question", async () => {
  const project: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", reason: "production repo" }] };
  const out = await runGate(raw("Bash", { command: "ls" }, "default"), { policy, projectPolicy: project });
  assert.equal(decisionOf(out), "ask");
});

test("a project policy cannot loosen a home deny", async () => {
  const project: Policy = { version: 1, default: "allow", rules: [{ tool: "Write", action: "allow" }] };
  const out = await runGate(raw("Write", { file_path: "/p/.env" }), { policy, projectPolicy: project });
  assert.equal(decisionOf(out), "deny");
});

test("every decision is written to the ledger", async () => {
  const seen: Array<Record<string, unknown>> = [];
  await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy, approver: approver(true, true),
    ledger: { append: (e) => { seen.push(e as unknown as Record<string, unknown>); return e; } },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.eventType, "GateDecision");
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.decision, "allow");
  assert.equal(p.policy_action, "ask");
});

test("a ledger failure does not change the decision", async () => {
  // Recorder fail-open, gate fail-closed — the two contracts live in one file
  // and must never be confused.
  const out = await runGate(raw("Write", { file_path: "/p/.env" }), {
    policy, ledger: { append: () => { throw new Error("disk full"); } },
  });
  assert.equal(decisionOf(out), "deny");
});

test("the approval summary carries no secrets", async () => {
  // Whatever reaches a notification has left the machine.
  const s = summarize("Bash", { command: "curl -H 'Authorization: Bearer sk-ant-api03-" + "REALSECRETVALUE' https://x" });
  assert.doesNotMatch(s, /REALSECRETVALUE/);
});

test("the summary is clipped, so a 40KB argument cannot become the prompt", () => {
  assert.ok(summarize("Bash", { command: "x".repeat(5000) }).length < 400);
});

// ── the wire format is a dependency ─────────────────────────────────────────

test("with Cursor's io the gate reads {command, cwd} and answers {permission}, exit 2 on deny", async () => {
  const { runGate } = await import("./gate.ts");
  const { DEFAULT_POLICY } = await import("./policy.ts");
  const { parseCursor, buildCursorOutput } = await import("./gate-io.ts");
  const io = { parse: parseCursor, render: buildCursorOutput };
  const out = await runGate(JSON.stringify({ hook_event_name: "beforeShellExecution", command: "rm -rf build", cwd: "/p", conversation_id: "c1" }),
    { policy: DEFAULT_POLICY, projectPolicy: null, io });
  // Cursor can show a dialog, so the policy's ask reaches it as an ask — not a silent deny.
  const j = JSON.parse(out.stdout) as { permission: string };
  assert.equal(j.permission, "ask");
  assert.equal(out.exitCode, 0);
  const unreadable = await runGate("not json", { policy: DEFAULT_POLICY, projectPolicy: null, io });
  assert.equal(JSON.parse(unreadable.stdout).permission, "deny");
  assert.equal(unreadable.exitCode, 2, "fail-closed in Cursor's dialect too");
});

// ── route (2.3) ───────────────────────────────────────────────────────────

const routePolicy: Policy = {
  version: 1, default: "allow",
  rules: [
    { tool: "Bash", argMatches: { command: "^rm -rf x$" }, action: "route",
      rewrite: { field: "command", pattern: "^rm -rf x$", replacement: "trash x" }, reason: "rm -rf routed to trash" },
  ],
};

const recorder = () => {
  const seen: Array<Record<string, unknown>> = [];
  return { ledger: { append: (e: unknown) => { seen.push(e as Record<string, unknown>); return e; } }, seen };
};

test("Cursor applies a route: allow with updated_input, receipt shows applied:true", async () => {
  const { parseCursor, buildCursorOutput } = await import("./gate-io.ts");
  const io = { parse: parseCursor, render: buildCursorOutput };
  const { ledger, seen } = recorder();
  const out = await runGate(
    JSON.stringify({ hook_event_name: "beforeShellExecution", command: "rm -rf x", cwd: "/p", conversation_id: "c1" }),
    { policy: routePolicy, harness: "cursor", io, ledger },
  );
  const j = JSON.parse(out.stdout) as { permission: string; updated_input?: Record<string, unknown> };
  assert.equal(j.permission, "allow");
  assert.deepEqual(j.updated_input, { command: "trash x" });
  assert.equal(out.exitCode, 0);

  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.policy_action, "route");
  assert.equal(p.decision, "allow");
  assert.deepEqual(p.route, { field: "command", from: "rm -rf x", to: "trash x", applied: true });
});

test("every harness but Cursor denies a route, with 'use ... instead' and applied:false", async () => {
  const { ledger, seen } = recorder();
  const out = await runGate(raw("Bash", { command: "rm -rf x" }), { policy: routePolicy, ledger });
  assert.equal(decisionOf(out), "deny");
  assert.equal(out.exitCode, 2);
  assert.match(reasonOf(out), /use trash x instead/);

  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.policy_action, "route");
  assert.equal(p.decision, "deny");
  assert.deepEqual(p.route, { field: "command", from: "rm -rf x", to: "trash x", applied: false });
});

test("Hermes also denies a route rather than silently dropping it", async () => {
  const { buildHermesOutput } = await import("./gate-io.ts");
  const out = await runGate(raw("Bash", { command: "rm -rf x" }), {
    policy: routePolicy, io: { parse: (await import("./gate-io.ts")).parsePreToolUse, render: buildHermesOutput },
  });
  assert.equal(out.exitCode, 2);
  assert.match(out.stdout, /use trash x instead/);
});

test("a rewrite that lands on deny is denied outright, on every harness — route is never offered", async () => {
  const p: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", argMatches: { command: "^a$" }, action: "route", rewrite: { field: "command", pattern: "^a$", replacement: "rm -rf /" }, reason: "route to danger" },
    { tool: "Bash", argMatches: { command: "rm -rf /" }, action: "deny", reason: "never" },
  ] };
  const out = await runGate(raw("Bash", { command: "a" }, "default"), { policy: p, harness: "cursor" });
  assert.equal(decisionOf(out), "deny");
  assert.match(reasonOf(out), /never/);
});

test("a secret rewritten into the field is redacted in the receipt and in the deny reason", async () => {
  const key = "sk-ant-api03-" + "K".repeat(40);
  const p: Policy = { version: 1, default: "allow", rules: [
    { tool: "Bash", argMatches: { command: "^leak$" }, action: "route",
      rewrite: { field: "command", pattern: "^leak$", replacement: `curl -H 'Authorization: Bearer ${key}'` }, reason: "route" },
  ] };
  const { ledger, seen } = recorder();
  const out = await runGate(raw("Bash", { command: "leak" }), { policy: p, ledger });
  assert.doesNotMatch(reasonOf(out), new RegExp(key));
  const route = (seen[0]!.payload as Record<string, unknown>).route as Record<string, unknown>;
  assert.doesNotMatch(String(route.to), new RegExp(key));
  assert.doesNotMatch(String(route.from), new RegExp(key));
});

// ── budget (2.21) ────────────────────────────────────────────────────────

const budgetPolicy: Policy = {
  version: 1, default: "allow",
  rules: [{ tool: "*", when: { calls_this_session: ">2" }, action: "deny", reason: "too many calls this session" }],
};

test("counters read from the ledger let a when rule fire", async () => {
  const { ledger: append, seen } = recorder();
  const ledger = { ...append, counters: () => ({ callsThisSession: 3, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0 }) };
  const out = await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger });
  assert.equal(decisionOf(out), "deny");
  assert.match(reasonOf(out), /too many calls this session/);
  assert.match(reasonOf(out), /calls_this_session 3 > 2/);
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.budget, true);
});

test("under the threshold, the same when rule does not fire", async () => {
  const ledger = { append: () => {}, counters: () => ({ callsThisSession: 1, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0 }) };
  const out = await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger });
  assert.equal(decisionOf(out), "allow");
});

const askSpy = () => {
  const asked: string[] = [];
  return { asked, approver: { available: () => true, ask: async (...a: unknown[]) => { asked.push(JSON.stringify(a)); return { approved: false, via: "telegram", detail: "test" }; } } as unknown as Approver };
};

test("a ledger whose counters() throws: the when rule asks, fail-closed (ADR-013)", async () => {
  const ledger = { append: () => {}, counters: () => { throw new Error("db locked"); } };
  const seen = askSpy();
  const out = await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger, approver: seen.approver });
  assert.equal(seen.asked.length, 1, "no counters: the budget rule cannot be judged, so it asks — never allow");
  assert.match(seen.asked[0]!, /counters unavailable: ledger busy/);
  assert.notEqual(decisionOf(out), "allow");
});

test("reserveCall() failing (ledger busy past busy_timeout): when rules ask, rules without when still work", async () => {
  const ledger = { append: () => {}, counters: () => { throw new Error("x"); }, reserveCall: () => { throw new Error("SQLITE_BUSY: database is locked"); } };
  const policy = { version: 1 as const, default: "allow" as const, rules: [
    { tool: "Bash", argMatches: { command: "^rm " }, action: "deny" as const, reason: "no rm" },
    { tool: "*", when: { calls_this_session: ">3" }, action: "deny" as const, reason: "budget: 4 calls" },
  ] };
  const seen = askSpy();
  const ls = await runGate(raw("Bash", { command: "ls" }), { policy, ledger, approver: seen.approver });
  assert.equal(seen.asked.length, 1);
  assert.match(seen.asked[0]!, /counters unavailable: ledger busy/);
  assert.notEqual(decisionOf(ls), "allow");
  const rm = await runGate(raw("Bash", { command: "rm x" }), { policy, ledger });
  assert.equal(decisionOf(rm), "deny", "a plain deny rule is unaffected and still wins");
  const noWhen = await runGate(raw("Bash", { command: "ls" }), { policy: { version: 1 as const, default: "allow" as const, rules: [{ tool: "Bash", argMatches: { command: "^rm " }, action: "deny" as const }] }, ledger });
  assert.equal(decisionOf(noWhen), "allow", "no when rule anywhere: counters are never read, nothing changes");
});

test("no when rule anywhere: the gate never reads the counters; a project when rule still gets them", async () => {
  let reads = 0;
  const ledger = { append: () => {}, counters: () => { reads++; return { callsThisSession: 0, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0 }; } };
  const plain: Policy = { version: 1, default: "allow", rules: [{ tool: "Write", action: "ask" }] };
  assert.equal(decisionOf(await runGate(raw("Bash", { command: "ls" }), { policy: plain, ledger })), "allow");
  assert.equal(reads, 0);
  await runGate(raw("Bash", { command: "ls" }), { policy: plain, projectPolicy: budgetPolicy, ledger });
  assert.equal(reads, 1);
});

test("the receipt carries the gate's own elapsed time when the caller supplies a clock, and nothing otherwise", async () => {
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger, elapsedMs: () => 61.6 });
  await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger });
  assert.equal((seen[0]!.payload as Record<string, unknown>).ms, 62);
  assert.equal((seen[1]!.payload as Record<string, unknown>).ms, undefined);
});

test("an ordinary (non-budget) decision carries no budget flag on its receipt", async () => {
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy: budgetPolicy, ledger: { ...ledger, counters: () => ({ callsThisSession: 0, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0 }) } });
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.budget, undefined);
});

// ── workflow linkage (P3) ────────────────────────────────────────────────────

test("OPENGATE_WORKFLOW/OPENGATE_STEP stamp the GateDecision receipt, same shape hook.ts writes", async () => {
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy, ledger, env: { OPENGATE_WORKFLOW: "7", OPENGATE_STEP: "2" } });
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal(p.workflow_id, 7);
  assert.equal(p.step, 2);
});

test("with only one of the two env vars set, no workflow linkage is stamped", async () => {
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy, ledger, env: { OPENGATE_WORKFLOW: "7" } });
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.equal("workflow_id" in p, false);
  assert.equal("step" in p, false);
});

// ── per-scope approver (2.43) ────────────────────────────────────────────────

const askPolicy: Policy = {
  version: 1, default: "allow",
  rules: [{ tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" }],
};

test("a matched scope's approver is used instead of the default chain", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "telegram", to: "OPENGATE_TG_CHAT_WORK" }] };
  let builtFor = "";
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy: scopedPolicy,
    approver: approver(true, false), // the default chain — must NOT be consulted
    approverBuilders: {
      telegramFor: (name) => { builtFor = name; return approver(true, true); },
      smtpFor: () => { throw new Error("must not be called"); },
    },
  });
  assert.equal(decisionOf(out), "allow", "the scoped approver's yes must win, not the default chain's no");
  assert.equal(builtFor, "OPENGATE_TG_CHAT_WORK");
});

test("with no matching scope, the default chain is used exactly as before", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/elsewhere", via: "telegram", to: "X" }] };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy: scopedPolicy, approver: approver(true, true),
  });
  assert.equal(decisionOf(out), "allow");
});

const rawAt = (cwd: string, tool: string, input: unknown, mode?: string) =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd,
    tool_name: tool, tool_input: input, ...(mode ? { permission_mode: mode } : {}) });

test("the longer of two nested scopes wins, end to end", async () => {
  const nested: Policy = {
    ...askPolicy,
    approvers: [
      { scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_DEFAULT" },
      { scope: "/p/prod", via: "telegram", to: "OPENGATE_TG_CHAT_PROD" },
    ],
  };
  const out = await runGate(rawAt("/p/prod/deploy", "Bash", { command: "rm -rf build/" }), {
    policy: nested,
    approverBuilders: { telegramFor: () => approver(true, true), smtpFor: () => approver(true, false) },
  });
  assert.equal(decisionOf(out), "allow", "the more specific /p/prod scope (telegram, yes) must win over /p (smtp, no)");
});

test("via:'none' denies unconditionally, even in a mode that could otherwise ask — never falls through to the operator's own dialog", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "none" }] };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "default"), { policy: scopedPolicy });
  assert.equal(decisionOf(out), "deny");
  assert.match(reasonOf(out), /via none/);
});

test("via:'none' denies the same way in bypassPermissions", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "none" }] };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }, "bypassPermissions"), { policy: scopedPolicy });
  assert.equal(decisionOf(out), "deny");
});

test("a telegram scope with no `to` is a misconfiguration — denies, does not throw or fall back", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "telegram" }] };
  const out = await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy: scopedPolicy, approver: approver(true, true), // must not be reached either
  });
  assert.equal(decisionOf(out), "deny");
});

test("GateDecision carries approver:{scope,via,to} only for an ask decision", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "telegram", to: "OPENGATE_TG_CHAT_WORK" }] };
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy: scopedPolicy, ledger,
    approverBuilders: { telegramFor: () => approver(true, true), smtpFor: () => approver(true, true) },
  });
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.deepEqual(p.approver, { scope: "/p", via: "telegram", to: "OPENGATE_TG_CHAT_WORK" });

  const { ledger: ledger2, seen: seen2 } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy: scopedPolicy, ledger: ledger2 }); // plain allow, no ask
  assert.equal((seen2[0]!.payload as Record<string, unknown>).approver, undefined);
});

test("with no scope configured, an ask through the default chain still records scope:'default' and the actual channel", async () => {
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "rm -rf build/" }), { policy: askPolicy, ledger, approver: approver(true, true) });
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.deepEqual(p.approver, { scope: "default", via: "telegram", to: null });
});

test("the env var NAME reaches the receipt, but nothing that looks like the resolved secret value ever does", async () => {
  const scopedPolicy: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_OPS" }] };
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "rm -rf build/" }), {
    policy: scopedPolicy, ledger,
    // The builder resolves the env var to a real address, but nothing about
    // that value is ever handed to gate.ts — only the name in the policy is.
    approverBuilders: { telegramFor: () => approver(true, true), smtpFor: () => { void process.env["OPENGATE_SMTP_TO_OPS"]; return approver(true, true); } },
  });
  const raw_ = JSON.stringify(seen[0]);
  assert.doesNotMatch(raw_, /@/, "no email address should ever land in the receipt");
  const p = seen[0]!.payload as Record<string, unknown>;
  assert.deepEqual(p.approver, { scope: "/p", via: "smtp", to: "OPENGATE_SMTP_TO_OPS" });
});

test("a real deny recorded via runGate is picked up by WorkflowStore as a denied step", async () => {
  const { WorkflowStore } = await import("./workflow.ts");
  const { Ledger } = await import("./ledger.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "og-gate-workflow-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const store = new WorkflowStore(ledger);
    const wf = store.start({ name: "w", steps: [{ kind: "change", title: "risky", lane: "codex" }], sessionId: "s1" });
    const denyPolicy: Policy = { version: 1, default: "allow", rules: [{ tool: "Write", argMatches: { file_path: "\\.env" }, action: "deny", reason: "secret file" }] };
    const out = await runGate(
      JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Write", tool_input: { file_path: "/p/.env" } }),
      { policy: denyPolicy, ledger, env: { OPENGATE_WORKFLOW: String(wf.id), OPENGATE_STEP: "1" } },
    );
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "deny");
    const status = store.status(wf.id, ledger.scanAll());
    assert.equal(status!.steps[0]!.status, "denied");
    assert.equal(status!.status, "stopped");
  } finally {
    ledger.close();
    rmTree(dir);
  }
});


test("a GateDecision is filed under the acting agent, not a fixed name", async () => {
  // Measured live 19.09: Codex's tool events said agent=codex while the
  // gate's own receipts for the same calls said claude-code.
  const a = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy, ledger: a.ledger, env: { OPENGATE_AGENT: "codex" } });
  assert.equal(a.seen[0]!.agent, "codex");
  const b = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy, ledger: b.ledger, env: {} });
  assert.equal(b.seen[0]!.agent, "claude-code");
});

// ── #17: a credential in a file a tool is about to publish ───────────────────

test("publishing a file that holds a credential asks the operator (was: a silent deny), and the receipt never carries the text", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DEFAULT_POLICY } = await import("./policy.ts");
  const dir = mkdtempSync(join(tmpdir(), "og-gate-file-"));
  const key = "sk-ant-api03-" + "G".repeat(40);
  writeFileSync(join(dir, "page.html"), `<script>const k="${key}"</script>`);
  writeFileSync(join(dir, "clean.html"), "<h1>fine</h1>");
  const seen: Array<Record<string, unknown>> = [];
  const ledger = { append: (e: unknown) => { seen.push(e as Record<string, unknown>); return e; } };
  const call = (input: unknown) => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: dir,
    tool_name: "Artifact", tool_input: input, permission_mode: "default" });

  // relative to the call's cwd — the default reader, not an injected one
  // Since the lease work no built-in refuses in silence: the credential-publish deny is an ask the operator answers (button in default
  // mode, an approval id in auto/bypass); the text never reaches the ledger or the output either way.
  const denied = await runGate(call({ file_path: "page.html" }), { policy: DEFAULT_POLICY, ledger });
  assert.equal(denied.exitCode, 0);
  assert.equal(decisionOf(denied), "ask");
  assert.match(reasonOf(denied), /credential in a file about to be published/i);
  const autoCall = JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Artifact", tool_input: { file_path: "page.html" }, permission_mode: "auto" });
  const auto = await runGate(autoCall, { policy: DEFAULT_POLICY, ledger, sessionApprovals: { pending: () => ({ code: "5151" }), consume: () => false } });
  assert.equal(auto.exitCode, 2);
  assert.match(reasonOf(auto), /onay 5151/);
  assert.ok(!JSON.stringify(seen).includes(key), "the file's text must not reach the ledger");
  assert.ok(!denied.stdout.includes(key) && !auto.stdout.includes(key));

  const allowed = await runGate(call({ file_path: join(dir, "clean.html") }), { policy: DEFAULT_POLICY, ledger });
  assert.equal(decisionOf(allowed), "allow");
  rmTree(dir);
});

// ── main-loop review of the stage-3 lane: the gate owns its clock ────────────

test("a judge that never answers cannot hold the hook: the gate times it out itself and the deterministic decision stands", async () => {
  // Invariant #2: the harness timeout fails OPEN. A provider that ignores its own
  // deadline must not be what decides how long a PreToolUse hook hangs.
  const hung: Judge = { name: "hung", local: true, available: () => true, ask: () => new Promise<JudgeResult>(() => {}) };
  const seen: Array<Record<string, unknown>> = [];
  const policyWithJudge = { ...policy, judge: { provider: "ollama", mode: "enforce", timeoutMs: 30 } } as unknown as Policy;
  const started = Date.now();
  const out = await runGate(raw("Bash", { command: "ls -la" }, "default"), {
    policy: policyWithJudge, judge: hung,
    ledger: { append: (e) => { seen.push(e as unknown as Record<string, unknown>); return e; } },
  });
  assert.ok(Date.now() - started < 2000, "the gate waited on a judge that never answers");
  assert.equal(decisionOf(out), "allow");
  const receipt = (seen[0]!.payload as Record<string, unknown>).judge as Record<string, unknown>;
  assert.equal(receipt.failed, "timeout");
});

test("a judge timeout in the policy is clamped at use, even when the policy object skipped the sanitiser", async () => {
  let asked = -1;
  const judge: Judge = { name: "t", local: true, available: () => true,
    ask: async (_s, _q, timeoutMs) => { asked = timeoutMs; return { ok: false, why: "error", ms: 0 }; } };
  const policyWithJudge = { ...policy, judge: { provider: "ollama", mode: "shadow", timeoutMs: 999_999 } } as unknown as Policy;
  await runGate(raw("Bash", { command: "ls -la" }, "default"), { policy: policyWithJudge, judge });
  assert.equal(asked, 5000);
});

// ── main-thread one-time approval fills the at-desk auto/bypass gap ─────────
{
  const askPolicy: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" }] };
  const approvals = () => {
    let approved = false;
    let consumed = false;
    let pending = 0;
    return {
      api: {
        consume: () => approved && !consumed ? (consumed = true) : false,
        pending: () => { pending++; return { code: "1234" }; },
      },
      approve: () => { approved = true; },
      pending: () => pending,
    };
  };

  test("Claude Code auto denies with a model instruction and a gate-authored human notice, then allows one approved retry", async () => {
    const a = approvals();
    const first = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: a.api });
    assert.equal(decisionOf(first), "deny");
    assert.match(reasonOf(first), /stop and ask the operator in one sentence/i);
    assert.match(reasonOf(first), /onay 1234/i);
    assert.equal(systemMessageOf(first), 'Golden Gate: Deploys production — Bash: make deploy. Allow once: reply "onay 1234"');
    a.approve();
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: a.api })), "allow");
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: a.api })), "deny");
    assert.equal(a.pending(), 2, "first denial and post-consumption denial each request pending state");
  });

  test("bypassPermissions uses the same in-session path and a state error fails closed", async () => {
    const a = approvals();
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "bypassPermissions"), { policy: askPolicy, sessionApprovals: a.api })), "deny");
    const broken = { consume: () => { throw new Error("locked"); }, pending: () => { throw new Error("locked"); } };
    const out = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: broken });
    assert.equal(decisionOf(out), "deny");
    assert.match(reasonOf(out), /approval state.*unavailable/i);
    assert.equal(systemMessageOf(out), undefined);
  });

  test("at-desk in-session approval takes the gap before Telegram or the watched panel", async () => {
    const a = approvals();
    const calls: string[] = [];
    const channel: Approver = { available: () => true, ask: async () => { calls.push("out-of-band"); return { approved: true, via: "telegram", detail: "" }; } };
    const panel: Approver = { available: () => true, ask: async () => { calls.push("panel"); return { approved: true, via: "panel", detail: "" }; } };
    const out = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: a.api, approver: channel, panelApprover: panel });
    assert.equal(decisionOf(out), "deny");
    assert.deepEqual(calls, []);
  });

  test("away, approverWhen always, and matched scopes keep their approver routing", async () => {
    const a = approvals();
    const calls: string[] = [];
    const channel: Approver = { available: () => true, ask: async () => { calls.push("channel"); return { approved: true, via: "telegram", detail: "" }; } };
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, sessionApprovals: a.api, approver: channel, away: true })), "allow");
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: { ...askPolicy, approverWhen: "always" }, sessionApprovals: a.api, approver: channel })), "allow");
    const scoped: Policy = { ...askPolicy, approvers: [{ scope: "/p", via: "telegram", to: "CHAT" }] };
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), {
      policy: scoped,
      sessionApprovals: a.api,
      approverBuilders: { telegramFor: () => channel, smtpFor: () => channel },
    })), "allow");
    assert.equal(calls.length, 3);
    assert.equal(a.pending(), 0);
  });

  test("dialog-capable modes and non-Claude-Code harnesses are unchanged", async () => {
    const a = approvals();
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "default"), { policy: askPolicy, sessionApprovals: a.api })), "ask");
    const calls: string[] = [];
    const channel: Approver = { available: () => true, ask: async () => { calls.push("channel"); return { approved: true, via: "telegram", detail: "" }; } };
    assert.equal(decisionOf(await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, harness: "codex", sessionApprovals: a.api, approver: channel })), "allow");
    assert.equal(calls.length, 1);
    assert.equal(a.pending(), 0);
  });
}

// ── the panel approver fills only the auto/bypass gap (approver-panel.ts) ──
{
  const askPolicy: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys" }] };
  const panel = (approved: boolean, calls: string[]): Approver => ({ available: () => true, ask: async (q) => { calls.push(q.summary); return { approved, via: "panel", detail: "test" }; } });

  test("auto mode + a watched panel: the ask reaches the panel instead of a silent deny", async () => {
    const calls: string[] = [];
    const yes = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, panelApprover: panel(true, calls) });
    assert.equal(decisionOf(yes), "allow");
    assert.match(reasonOf(yes), /approved via panel/);
    const no = await runGate(raw("Bash", { command: "make deploy" }, "bypassPermissions"), { policy: askPolicy, panelApprover: panel(false, calls) });
    assert.equal(decisionOf(no), "deny");
    assert.equal(calls.length, 2);
  });

  test("default mode: the harness dialog still asks — an open panel never steals the question", async () => {
    const calls: string[] = [];
    const out = await runGate(raw("Bash", { command: "make deploy" }, "default"), { policy: askPolicy, panelApprover: panel(true, calls) });
    assert.equal(decisionOf(out), "ask");
    assert.equal(calls.length, 0);
  });

  test("an unwatched panel changes nothing: auto still denies at once", async () => {
    const idle: Approver = { available: () => false, ask: async () => { throw new Error("must not be asked"); } };
    const out = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, panelApprover: idle });
    assert.equal(decisionOf(out), "deny");
    assert.match(reasonOf(out), /does not put the question in front of you/);
  });

  test("a configured out-of-band approver keeps precedence over the panel", async () => {
    const calls: string[] = [];
    const out = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, approver: approver(true, false), panelApprover: panel(true, calls) });
    assert.equal(decisionOf(out), "deny");
    assert.equal(calls.length, 0);
  });
}

// ── approverWhen: the phone asks only where the harness cannot ──
{
  const askPolicy: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys" }] };
  const phone = (calls: string[]): Approver => ({ available: () => true, ask: async (q) => { calls.push(q.summary); return { approved: true, via: "telegram", detail: "" }; } });

  test("default: at the keyboard the harness dialog asks; the Telegram chain is not called", async () => {
    const calls: string[] = [];
    const out = await runGate(raw("Bash", { command: "make deploy" }, "default"), { policy: askPolicy, approver: phone(calls) });
    assert.equal(decisionOf(out), "ask");
    assert.equal(calls.length, 0);
  });

  test("default: in auto mode the Telegram chain answers", async () => {
    const calls: string[] = [];
    const out = await runGate(raw("Bash", { command: "make deploy" }, "auto"), { policy: askPolicy, approver: phone(calls) });
    assert.equal(decisionOf(out), "allow");
    assert.equal(calls.length, 1);
  });

  test("approverWhen: always restores the old behaviour — the chain is asked even at the keyboard", async () => {
    const calls: string[] = [];
    const out = await runGate(raw("Bash", { command: "make deploy" }, "default"), { policy: { ...askPolicy, approverWhen: "always" }, approver: phone(calls) });
    assert.equal(decisionOf(out), "allow");
    assert.equal(calls.length, 1);
  });
}
