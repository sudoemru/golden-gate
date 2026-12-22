/**
 * Loop guard (loop-guard.ts), shadow: it records a `LoopSuspected` receipt and changes nothing else. The gate tests run
 * the real `runGate` on a temp ledger and check that every answer is what it would have been without the guard.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { DEFAULT_POLICY, policyFileProblems, withBuiltins, type Policy, type Rule } from "./policy.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import { doctor } from "./doctor.ts";
import { LOOKBACK_IDS, loopConfig, loopDoctorLine, loopGuardFor, loopKey, loopSummary, observeLoop } from "./loop-guard.ts";
import { rmTree } from "./fs.testkit.ts";

const ASK_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" };
const DENY_RULE: Rule = { tool: "Bash", argMatches: { command: "\\bforbidden\\b" }, action: "deny", reason: "Never this" };
const policyWith = (loopGuard?: Record<string, unknown>): Policy => withBuiltins({ version: 1, default: "allow", rules: [ASK_RULE, DENY_RULE], ...(loopGuard ? { loopGuard } : {}) } as Policy);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-loop-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}
type Fx = ReturnType<typeof fixture>;
const call = (command: string, session = "s1") => JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, tool_name: "Bash", tool_input: { command }, cwd: "/work/p" });
const gate = (f: Fx, policy: Policy, payload: string, guard: boolean = true) => runGate(payload, {
  policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", ...(guard ? { loopGuard: loopGuardFor(f.ledger, policy) } : {}),
  io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" },
});
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);
const payloads = (l: Ledger, t: string) => types(l, t).map((e) => JSON.parse(e.payload!) as Record<string, any>);

test("a call denied three times leaves ONE LoopSuspected receipt; every answer is the same deny as without the guard", async () => {
  const f = fixture(), bare = fixture();
  try {
    const policy = policyWith();
    const outs: string[] = [], plain: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await gate(f, policy, call("run forbidden thing"));
      const p = await gate(bare, policy, call("run forbidden thing"), false);
      assert.deepEqual([r.exitCode, r.stdout], [p.exitCode, p.stdout], `call ${i + 1}: the guard changed nothing the agent sees`);
      outs.push(r.stdout); plain.push(p.stdout);
      assert.equal(types(f.ledger, "LoopSuspected").length, i >= 2 ? 1 : 0, `after call ${i + 1}`);
    }
    const decisions = types(f.ledger, "GateDecision");
    const s = payloads(f.ledger, "LoopSuspected")[0]!;
    assert.deepEqual(s, { kind: "denied-repeat", key: loopKey("Bash", { command: "run forbidden thing" }), count: 3, threshold: 3, windowS: 600, first: decisions[0]!.id, last: decisions[2]!.id, shadow: true });
    const e = types(f.ledger, "LoopSuspected")[0]!;
    assert.deepEqual([e.agent, e.sessionId, e.toolName], ["hermes", "s1", "Bash"]);
    assert.equal(JSON.stringify(s).includes("forbidden"), false, "the receipt holds a digest, not the call");
    assert.ok(payloads(f.ledger, "GateDecision").every((p) => p.loop_key === s.key && p.decision === "deny"));
    assert.equal(payloads(bare.ledger, "GateDecision").some((p) => "loop_key" in p), false, "without the guard the receipt is as before");

    // Another call, and the same call in another session, are their own counts.
    await gate(f, policy, call("run forbidden other"));
    await gate(f, policy, call("run forbidden thing", "s2"));
    assert.equal(types(f.ledger, "LoopSuspected").length, 1);
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); bare.cleanup(); }
});

test("an ask that keeps being asked is a refusal loop too; an allowed call repeated twelve times is a call loop; neither is blocked", async () => {
  const f = fixture();
  try {
    const policy = policyWith();
    for (let i = 0; i < 3; i++) assert.equal((await gate(f, policy, call("make deploy"))).exitCode, 2);
    assert.deepEqual(payloads(f.ledger, "LoopSuspected").map((p) => [p.kind, p.count]), [["denied-repeat", 3]]);

    for (let i = 0; i < 14; i++) {
      assert.equal((await gate(f, policy, call("git status"))).exitCode, 0, `call ${i + 1} is still allowed`);
      assert.equal(payloads(f.ledger, "LoopSuspected").filter((p) => p.kind === "call-repeat").length, i >= 11 ? 1 : 0, `after call ${i + 1}`);
    }
    const loop = payloads(f.ledger, "LoopSuspected").find((p) => p.kind === "call-repeat")!;
    assert.deepEqual([loop.count, loop.threshold, loop.shadow], [12, 12, true]);
  } finally { f.cleanup(); }
});

test("the policy: off records nothing and leaves no key; thresholds and window are the home policy's; a bad value keeps the default", async () => {
  assert.deepEqual(loopConfig(undefined), { on: true, windowMs: 600_000, denied: 3, calls: 12 });
  assert.deepEqual(loopConfig({ loopGuard: { mode: "off" } }).on, false);
  assert.deepEqual(loopConfig({ loopGuard: { mode: "block", window: "2m", denied: 2, calls: 5 } }), { on: true, windowMs: 120_000, denied: 2, calls: 5 }, "there is no blocking mode: anything but off is shadow");
  assert.deepEqual(loopConfig({ loopGuard: { window: "1s", denied: 1, calls: "many" } }), { on: true, windowMs: 600_000, denied: 3, calls: 12 });
  assert.equal(loopGuardFor(null as unknown as Ledger, { loopGuard: { mode: "off" } }), null);
  assert.deepEqual(policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], loopGuard: { mode: "off" } })), [], "a known policy key");

  const f = fixture();
  try {
    const off = policyWith({ mode: "off" });
    for (let i = 0; i < 4; i++) await gate(f, off, call("run forbidden thing"));
    assert.equal(types(f.ledger, "LoopSuspected").length, 0);
    assert.equal(payloads(f.ledger, "GateDecision").some((p) => "loop_key" in p), false);

    const tight = policyWith({ denied: 2 });
    await gate(f, tight, call("run forbidden two"));
    await gate(f, tight, call("run forbidden two"));
    assert.deepEqual(payloads(f.ledger, "LoopSuspected").map((p) => [p.kind, p.count, p.threshold]), [["denied-repeat", 2, 2]]);
  } finally { f.cleanup(); }
});

test("the window and the tail: old decisions do not count, a new window records again, decisions beyond the lookback are not read", () => {
  const f = fixture();
  try {
    const cfg = loopConfig(undefined);
    const T = Date.parse("2026-12-18T09:00:00Z"), MIN = 60_000;
    const key = loopKey("Bash", { command: "x" });
    const decide = (at: number, o: { decision?: string; session?: string; key?: string } = {}) =>
      f.ledger.append({ agent: "codex", sessionId: o.session ?? "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: o.decision ?? "deny", policy_action: "deny", loop_key: o.key ?? key } }, { ts: new Date(at).toISOString() }).id;
    const see = (eventId: number, now: number) => observeLoop(f.ledger, cfg, { sessionId: "s1", agent: "codex", toolName: "Bash", key, eventId, now });

    decide(T); decide(T + MIN);
    assert.equal(see(decide(T + 11 * MIN), T + 11 * MIN), null, "the first decision is outside the 10 minute window: two, not three");
    assert.deepEqual(see(decide(T + 12 * MIN), T + 12 * MIN), null, "T+1, T+11, T+12: the first two are 11 min apart — still two inside the window");
    assert.deepEqual(see(decide(T + 13 * MIN), T + 13 * MIN), { kind: "denied-repeat", count: 3 });
    assert.equal(see(decide(T + 14 * MIN), T + 14 * MIN), null, "already recorded in this window");
    // Thirty minutes later the same loop starts again: a new window, a new receipt.
    decide(T + 44 * MIN); decide(T + 45 * MIN);
    assert.deepEqual(see(decide(T + 46 * MIN), T + 46 * MIN), { kind: "denied-repeat", count: 3 });
    assert.equal(types(f.ledger, "LoopSuspected").length, 2);

    // An allowed decision last: no refusal loop is recorded at that moment (and three calls are no call loop).
    const other = loopKey("Bash", { command: "y" });
    decide(T + 50 * MIN, { key: other }); decide(T + 50 * MIN, { key: other });
    const allowed = decide(T + 50 * MIN, { key: other, decision: "allow" });
    assert.equal(observeLoop(f.ledger, cfg, { sessionId: "s1", agent: "codex", toolName: "Bash", key: other, eventId: allowed, now: T + 50 * MIN }), null);

    // Decisions further back than the lookback tail are not read: under-report, never a slow gate.
    const far = loopKey("Bash", { command: "z" });
    decide(T + 60 * MIN, { key: far }); decide(T + 60 * MIN, { key: far });
    for (let i = 0; i < LOOKBACK_IDS; i++) f.ledger.append({ agent: "codex", sessionId: "noise", eventType: "PostToolUse", toolName: "Read", payload: {} }, { ts: new Date(T + 60 * MIN).toISOString() });
    const third = decide(T + 61 * MIN, { key: far });
    assert.equal(observeLoop(f.ledger, cfg, { sessionId: "s1", agent: "codex", toolName: "Bash", key: far, eventId: third, now: T + 61 * MIN }), null);
  } finally { f.cleanup(); }
});

test("fail-open: a ledger that cannot be read back changes no decision and throws nothing", async () => {
  const f = fixture();
  try {
    const policy = policyWith();
    const broken = { key: loopKey, observe: () => { throw new Error("disk gone"); } };
    const r = await runGate(call("run forbidden thing"), { policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", loopGuard: broken, io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000, env: { OPENGATE_AGENT: "hermes" } });
    assert.equal(r.exitCode, 2);
    const unreadable = { ofTypeAfter: () => { throw new Error("locked"); }, append: () => { throw new Error("locked"); } } as unknown as Ledger;
    assert.equal(observeLoop(unreadable, loopConfig(undefined), { sessionId: "s", agent: "a", toolName: "Bash", key: "k", eventId: 5 }), null);
  } finally { f.cleanup(); }
});

test("the key is a digest of tool and input: stable, different for a different call, never the text", () => {
  const a = loopKey("Bash", { command: "rm -rf build" });
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, loopKey("Bash", { command: "rm -rf build" }));
  assert.notEqual(a, loopKey("Bash", { command: "rm -rf build " }));
  assert.notEqual(a, loopKey("Shell", { command: "rm -rf build" }));
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  assert.match(loopKey("Bash", cyclic), /^[0-9a-f]{16}$/, "an input that cannot be serialized still has a key");
});

test("doctor: one line, never a failing check — the rule, the 7-day count and the largest loop's receipt", async () => {
  const f = fixture();
  try {
    const policy = policyWith();
    const cfg = loopConfig(policy);
    assert.equal(loopDoctorLine(cfg, loopSummary(f.ledger)), "shadow — records, never blocks: the same call denied/asked 3× or decided 12× within 10 min; 0 suspected in the last 7 d");
    for (let i = 0; i < 3; i++) await gate(f, policy, call("run forbidden thing"));
    for (let i = 0; i < 12; i++) await gate(f, policy, call("git status", "s2"));
    const s = loopSummary(f.ledger);
    assert.deepEqual([s.total, s.denied, s.calls, s.sessions, s.top?.count, s.top?.tool], [2, 1, 1, 2, 12, "Bash"]);
    const line = loopDoctorLine(cfg, s);
    assert.match(line, /2 suspected in the last 7 d \(1 refusal loop\(s\), 1 call loop\(s\), 2 session\(s\)\) — largest: Bash ×12, opengate why event \d+$/);
    assert.match(loopDoctorLine(loopConfig({ loopGuard: { mode: "off" } }), null), /^off /);

    const home = mkdtempSync(join(tmpdir(), "og-loop-doctor-"));
    try {
      const check = doctor({ expectedTails: [], ledgerPath: join(home, "ledger.db"), mcpConfigPath: join(home, "nope.json"), policy: DEFAULT_POLICY, loopGuard: line }).find((c) => c.name === "loop guard");
      assert.ok(check && check.ok === true && check.detail === line);
    } finally { rmTree(home); }
  } finally { f.cleanup(); }
});

test("cost: one observation over the tail of a 5000-event ledger, worst case, stays inside a 25 ms budget", () => {
  const f = fixture();
  try {
    const cfg = loopConfig(undefined);
    const key = loopKey("Bash", { command: "ls" });
    let last = 0;
    for (let i = 0; i < 5000; i++) last = f.ledger.append({ agent: "codex", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", policy_action: "allow", loop_key: `k${i}`, summary: "Bash: ls -la some/dir", reason: "no rule matched" } }).id;
    const runs = 200;
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < runs; i++) observeLoop(f.ledger, cfg, { sessionId: "s1", agent: "codex", toolName: "Bash", key, eventId: last });
    const avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / runs;
    // Measured on the agent host (4 cores, load average 5–9 at the time): 3.6–5.0 ms when every one of the 400 tail events is a decision of this session — the worst case.
    assert.ok(avgMs < 25, `observeLoop averaged ${avgMs.toFixed(2)} ms`);
    console.log(`loop guard: ${avgMs.toFixed(2)} ms per observation (worst case: ${LOOKBACK_IDS} decisions of one session in the tail)`);
  } finally { f.cleanup(); }
});
