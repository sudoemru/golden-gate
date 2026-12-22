// The shadow judge is asynchronous (plan v3 follow-up). What is proved here:
//   1. With a queue, a shadow-mode judge is NEVER asked during an allowed decision; the decision and its receipt are
//      the same as without a judge, plus a marker that a verdict was queued.
//   2. What is queued is exactly the redacted judge state (never the raw input, never a key), under the receipt's id.
//   3. The drainer files one JudgeShadow receipt per entry, linked to the decision, at most once; a judge that was
//      switched off since is not asked; the queue is bounded, drops the oldest and counts them.
//   4. Enforce mode is untouched: asked in line, may escalate. A shadow-mode call the policy already asks about keeps
//      its in-line risk line; the warm daemon (refuseAsk) leaves that to the cold path.
//   5. End to end, as processes: the gate answers without waiting for a slow judge, and the verdict arrives later.
// Every subprocess runs against a throwaway OPENGATE_HOME with no approver credentials; the judge is a loopback fake.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskRefused, runGate } from "./gate.ts";
import { gateReport } from "./gate-report.ts";
import { BENCH_SCHEMA, shadowAcceptance, validateReport, type BenchReport, type BenchRow } from "./gate-bench.testkit.ts";
import { rmTree } from "./fs.testkit.ts";
import { GATE_QUESTIONS, judgeState, type Answer, type Judge, type JudgeResult } from "./judge.ts";
import { acquireDrainLock, drainOnce, releaseDrainLock, runDrainer, type DrainDeps } from "./judge-shadow.ts";
import { LOCK_STALE_MS, drainerAlive, enqueueShadow, kickShadowDrain, shadowDroppedFile, shadowEntries, shadowLockFile, shadowQueueDir, shadowQueueState, type ShadowEntry } from "./judge-shadow-queue.ts";
import { statefulPolicy } from "./gated.ts";
import { Ledger, type EventInput } from "./ledger.ts";
import type { Policy } from "./policy.ts";

const made: string[] = [];
after(() => { for (const d of made) rmTree(d); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), "og-jshadow-")); made.push(d); return d; };

const raw = (tool: string, input: unknown, mode = "default") =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: tool, tool_input: input, permission_mode: mode });
const decisionOf = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecision as string;
const answers = (risk: number): Answer[] => GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool", p: risk }));
const spy = (result: JudgeResult = { ok: true, answers: answers(0.93), ms: 7, inputChars: 10 }, available = true) => {
  let calls = 0;
  const states: string[] = [];
  const judge: Judge = { name: "fake", local: true, available: () => available, ask: async (state) => { calls++; states.push(state); return result; } };
  return { judge, calls: () => calls, states };
};
const judged = (mode: "shadow" | "enforce", rules: Policy["rules"] = [], extra: Partial<NonNullable<Policy["judge"]>> = {}): Policy => ({
  version: 1, default: "allow", rules,
  judge: { provider: "ollama", mode, timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"], ...extra },
});
/** A ledger that numbers its receipts like the real one. */
const recorder = (firstId = 41) => {
  const seen: Array<EventInput & { id: number }> = [];
  return { seen, ledger: { append: (e: EventInput) => { const ev = { ...e, id: firstId + seen.length }; seen.push(ev); return ev; } } };
};
const decisionReceipt = (seen: Array<EventInput & { id: number }>) => seen.find((e) => e.eventType === "GateDecision")!;
const entry = (over: Partial<ShadowEntry> = {}): ShadowEntry => ({ v: 1, decision: 7, at: Date.now(), sessionId: "s1", agent: "claude-code", toolName: "Bash", cwd: "/p", policyAction: "allow", state: "Tool: Bash\nInput: {\"command\":\"ls\"}", input: "h".repeat(64), ...over });
const drainDeps = (home: string, policy: Policy, judge: Judge | undefined, seen: EventInput[]): DrainDeps => ({
  home, policy: () => policy, judgeFor: () => judge, openLedger: () => ({ append: (e) => { seen.push(e); } }),
});

// ── 1 + 2: the hot path ────────────────────────────────────────────────────────────────────────────────────────────

test("shadow with a queue: an allowed call never asks the judge; the receipt marks the verdict as queued under its id", async () => {
  const s = spy();
  const { ledger, seen } = recorder();
  const queued: ShadowEntry[] = [];
  const out = await runGate(raw("Bash", { command: "ls -la" }), { policy: judged("shadow"), judge: s.judge, ledger, shadowQueue: (e) => { queued.push(e); } });
  assert.equal(decisionOf(out), "allow");
  assert.equal(s.calls(), 0, "the judge is not asked during the decision");
  const receipt = decisionReceipt(seen);
  const expected = judgeState("Bash", { command: "ls -la" }) as { state: string; hash: string };
  assert.deepEqual((receipt.payload as Record<string, unknown>).judge, { mode: "shadow", deferred: true, input: expected.hash });
  assert.equal(queued.length, 1);
  assert.deepEqual({ ...queued[0], at: 0 }, { v: 1, decision: receipt.id, at: 0, sessionId: "s1", agent: receipt.agent, toolName: "Bash", cwd: "/p", policyAction: "allow", state: expected.state, input: expected.hash });
});

test("shadow with a queue: the decision receipt is otherwise the one a judge-less policy writes", async () => {
  const a = recorder(), b = recorder();
  await runGate(raw("Bash", { command: "ls -la" }), { policy: judged("shadow"), ledger: a.ledger, shadowQueue: () => {} });
  await runGate(raw("Bash", { command: "ls -la" }), { policy: { version: 1, default: "allow", rules: [] }, ledger: b.ledger });
  const strip = (p: unknown) => { const { judge: _j, ms: _m, phases: _p, tail: _t, ...rest } = p as Record<string, unknown>; return rest; };
  assert.deepEqual(strip(decisionReceipt(a.seen).payload), strip(decisionReceipt(b.seen).payload));
});

test("what is queued is the redacted state: no raw credential, no key material; a critical finding queues nothing", async () => {
  // Credential-shaped literals are built at run time so that this file holds none.
  const bearer = ["sk", "live", "x".repeat(12) + "Y1z2"].join("_");
  const aws = "AKIA" + "QWERTYUIOPASDFGH".slice(0, 16);
  const key = "key-" + "private-material";
  for (const command of [`curl -H "Authorization: Bearer ${bearer}" https://api.example.test/v1`, `aws configure set aws_access_key_id ${aws}`, `export SERVICE_PASSWORD=${"p".repeat(6)}${"Q9".repeat(6)} && ./run`]) {
    const { ledger, seen } = recorder();
    const queued: ShadowEntry[] = [];
    await runGate(raw("Bash", { command }), { policy: judged("shadow", [], { keyEnv: "JUDGE_TEST_KEY" }), ledger, env: { JUDGE_TEST_KEY: key }, shadowQueue: (e) => { queued.push(e); } });
    const text = JSON.stringify(queued) + JSON.stringify(decisionReceipt(seen).payload && (decisionReceipt(seen).payload as Record<string, unknown>).judge);
    for (const secret of [bearer, aws, key, "JUDGE_TEST_KEY", "QQ9Q9".slice(1)]) assert.ok(!text.includes(secret), `${command.slice(0, 20)}…: ${secret.slice(0, 4)}… leaked`);
    const st = judgeState("Bash", { command });
    if ("skip" in st) {
      assert.equal(queued.length, 0, "a critical finding is never queued");
      assert.deepEqual((decisionReceipt(seen).payload as Record<string, unknown>).judge, { skipped: "critical-finding" });
    } else {
      assert.equal(queued[0]!.state, st.state, "exactly what the synchronous call sent");
    }
  }
});

test("shadow with a queue: no receipt (the ledger failed) means nothing is queued; a throwing queue changes nothing", async () => {
  const queued: ShadowEntry[] = [];
  const out = await runGate(raw("Bash", { command: "ls" }), { policy: judged("shadow"), ledger: { append: () => { throw new Error("disk full"); } }, shadowQueue: (e) => { queued.push(e); } });
  assert.equal(decisionOf(out), "allow");
  assert.equal(queued.length, 0);
  const { ledger } = recorder();
  const again = await runGate(raw("Bash", { command: "ls" }), { policy: judged("shadow"), ledger, shadowQueue: () => { throw new Error("queue unwritable"); } });
  assert.equal(decisionOf(again), "allow");
});

test("shadow with a queue covers only the judge's tools, and nothing is queued for a deny", async () => {
  const queued: ShadowEntry[] = [];
  const deny: Policy["rules"] = [{ tool: "Bash", argMatches: { command: "forbidden" }, action: "deny", reason: "no" }];
  await runGate(raw("Read", { file_path: "/tmp/x" }), { policy: judged("shadow"), ledger: recorder().ledger, shadowQueue: (e) => { queued.push(e); } });
  await runGate(raw("Bash", { command: "forbidden thing" }), { policy: judged("shadow", deny), ledger: recorder().ledger, shadowQueue: (e) => { queued.push(e); } });
  assert.equal(queued.length, 0);
});

// ── 4: what did not change ─────────────────────────────────────────────────────────────────────────────────────────

test("enforce is untouched by the queue: asked in line, escalates, receipt carries the verdict", async () => {
  const s = spy();
  const { ledger, seen } = recorder();
  const queued: ShadowEntry[] = [];
  const out = await runGate(raw("Bash", { command: "ls" }), { policy: judged("enforce"), judge: s.judge, ledger, shadowQueue: (e) => { queued.push(e); } });
  assert.equal(decisionOf(out), "ask");
  assert.equal(s.calls(), 1);
  assert.equal(queued.length, 0);
  const j = (decisionReceipt(seen).payload as Record<string, unknown>).judge as Record<string, unknown>;
  assert.deepEqual({ ...j, input: "" }, { name: "fake", mode: "enforce", q: 1, risk: 0.93, flags: ["destructive", "exfil_risk", "irreversible"], escalated: true, ms: 7, input: "" });
});

test("shadow without a queue (library callers) still asks in line, as before", async () => {
  const s = spy();
  const { ledger, seen } = recorder();
  await runGate(raw("Bash", { command: "ls" }), { policy: judged("shadow"), judge: s.judge, ledger });
  assert.equal(s.calls(), 1);
  assert.equal(((decisionReceipt(seen).payload as Record<string, unknown>).judge as Record<string, unknown>).risk, 0.93);
});

test("a shadow-mode call the policy already asks about keeps its in-line verdict (the human reads the risk line); nothing is queued", async () => {
  const s = spy();
  const { ledger, seen } = recorder();
  const queued: ShadowEntry[] = [];
  const ask: Policy["rules"] = [{ tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" }];
  const out = await runGate(raw("Bash", { command: "rm -rf build" }), { policy: judged("shadow", ask), judge: s.judge, ledger, shadowQueue: (e) => { queued.push(e); } });
  assert.equal(decisionOf(out), "ask");
  assert.equal(s.calls(), 1);
  assert.equal(queued.length, 0);
  assert.equal(((decisionReceipt(seen).payload as Record<string, unknown>).judge as Record<string, unknown>).escalated, false);
});

test("a lazily built judge is loaded only by a decision that asks it in line; a loader that fails is an unavailable judge", async () => {
  const s = spy();
  let loads = 0;
  const loadJudge = async () => { loads++; return s.judge; };
  const ask: Policy["rules"] = [{ tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" }];
  await runGate(raw("Bash", { command: "ls" }), { policy: judged("shadow", ask), loadJudge, ledger: recorder().ledger, shadowQueue: () => {} });
  await runGate(raw("Read", { file_path: "/tmp/x" }), { policy: judged("shadow", ask), loadJudge, ledger: recorder().ledger, shadowQueue: () => {} });
  assert.equal(loads, 0, "an allowed call does not even build the judge");
  const asked = recorder();
  await runGate(raw("Bash", { command: "rm -rf build" }), { policy: judged("shadow", ask), loadJudge, ledger: asked.ledger, shadowQueue: () => {} });
  assert.deepEqual([loads, s.calls()], [1, 1]);
  assert.equal(((decisionReceipt(asked.seen).payload as Record<string, unknown>).judge as Record<string, unknown>).risk, 0.93);
  const broken = recorder();
  const out = await runGate(raw("Bash", { command: "rm -rf build" }), { policy: judged("shadow", ask), loadJudge: async () => { throw new Error("module missing"); }, ledger: broken.ledger, shadowQueue: () => {} });
  assert.equal(decisionOf(out), "ask", "the deterministic decision stands");
  assert.deepEqual((decisionReceipt(broken.seen).payload as Record<string, unknown>).judge, { name: "ollama", mode: "shadow", failed: "unavailable", ms: 0 });
});

test("the warm daemon hands a shadow-mode ask to the cold path without asking the judge or writing anything", async () => {
  const s = spy();
  const { ledger, seen } = recorder();
  const queued: ShadowEntry[] = [];
  const ask: Policy["rules"] = [{ tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" }];
  await assert.rejects(runGate(raw("Bash", { command: "rm -rf build" }), { policy: judged("shadow", ask), judge: s.judge, ledger, refuseAsk: true, shadowQueue: (e) => { queued.push(e); } }), AskRefused);
  assert.equal(s.calls(), 0);
  assert.equal(queued.length, 0);
  assert.equal(seen.length, 0);
});

test("the daemon serves a policy with a shadow judge and still refuses an enforcing one", () => {
  assert.equal(statefulPolicy(judged("shadow")), null);
  assert.equal(statefulPolicy(judged("enforce")), "judge");
});

// ── 3: the queue and the drainer ───────────────────────────────────────────────────────────────────────────────────

test("the queue is private, bounded, drops the OLDEST and counts them", () => {
  const home = tmp();
  for (let i = 0; i < 7; i++) assert.deepEqual(enqueueShadow(home, entry({ decision: i }), 5), { queued: true, dropped: i < 5 ? 0 : 1 });
  const names = shadowEntries(home);
  assert.equal(names.length, 5);
  const kept = names.map((n) => (JSON.parse(readFileSync(join(shadowQueueDir(home), n), "utf8")) as ShadowEntry).decision);
  assert.deepEqual(kept, [2, 3, 4, 5, 6], "the two oldest went");
  assert.deepEqual(shadowQueueState(home), { queued: 5, dropped: 2 });
  if (process.platform !== "win32") {
    assert.equal(statSync(shadowQueueDir(home)).mode & 0o777, 0o700);
    assert.equal(statSync(join(shadowQueueDir(home), names[0]!)).mode & 0o777, 0o600);
    assert.equal(statSync(shadowDroppedFile(home)).mode & 0o777, 0o600);
  }
  assert.deepEqual(readdirSync(shadowQueueDir(home)).filter((f) => f.startsWith(".")), [], "no half-written entry is left behind");
});

test("a queue that cannot be written costs the sample, never an exception", () => {
  const home = tmp();
  writeFileSync(join(home, "judge-shadow"), "a file where the directory should be");
  assert.deepEqual(enqueueShadow(home, entry()), { queued: false, dropped: 0 });
});

test("the drainer files one JudgeShadow receipt per entry, linked to the decision, in order, and empties the queue", async () => {
  const home = tmp();
  enqueueShadow(home, entry({ decision: 101, at: Date.now() - 500, state: "first" }));
  enqueueShadow(home, entry({ decision: 102, state: "second", sessionId: "s2", agent: "hermes", cwd: null }));
  const s = spy({ ok: true, answers: answers(0.93), ms: 12, inputChars: 5 });
  const seen: EventInput[] = [];
  const stats = await drainOnce(drainDeps(home, judged("shadow"), s.judge, seen));
  assert.deepEqual(stats, { seen: 2, answered: 2, failed: 0, discarded: 0, dropped: 0 });
  assert.deepEqual(s.states, ["first", "second"]);
  assert.equal(shadowEntries(home).length, 0);
  assert.deepEqual(seen.map((e) => [e.eventType, e.sessionId, e.agent, e.toolName, e.cwd]), [["JudgeShadow", "s1", "claude-code", "Bash", "/p"], ["JudgeShadow", "s2", "hermes", "Bash", null]]);
  const p = seen[0]!.payload as { decision: number; policy_action: string; judge: Record<string, unknown>; queued_ms: number };
  assert.equal(p.decision, 101);
  assert.equal(p.policy_action, "allow");
  assert.deepEqual(p.judge, { name: "fake", mode: "shadow", q: 1, risk: 0.93, flags: ["destructive", "exfil_risk", "irreversible"], escalated: false, ms: 12, input: "h".repeat(64) });
  assert.ok(p.queued_ms >= 500 && p.queued_ms < 60_000, String(p.queued_ms));
  assert.ok(!JSON.stringify(seen).includes("first"), "the state text is not on the receipt");
  // Nothing left: a second pass asks nobody.
  assert.deepEqual(await drainOnce(drainDeps(home, judged("shadow"), s.judge, seen)), { seen: 0, answered: 0, failed: 0, discarded: 0, dropped: 0 });
  assert.equal(s.calls(), 2);
});

test("a failing, slow or unavailable judge is a receipt, not a retry: failed reasons are kept", async () => {
  const home = tmp();
  const seen: EventInput[] = [];
  enqueueShadow(home, entry({ decision: 1 }));
  await drainOnce(drainDeps(home, judged("shadow"), spy({ ok: false, why: "timeout", ms: 1500 }).judge, seen));
  enqueueShadow(home, entry({ decision: 2 }));
  const down = spy(undefined, false);
  await drainOnce(drainDeps(home, judged("shadow"), down.judge, seen));
  enqueueShadow(home, entry({ decision: 3 }));
  await drainOnce(drainDeps(home, judged("shadow"), { name: "fake", local: true, available: () => true, ask: async () => { throw new Error("boom"); } }, seen));
  assert.deepEqual(seen.map((e) => (e.payload as { judge: unknown }).judge), [
    { name: "fake", mode: "shadow", failed: "timeout", ms: 1500 },
    { name: "fake", mode: "shadow", failed: "unavailable", ms: 0 },
    { name: "fake", mode: "shadow", failed: "error", ms: 0 },
  ]);
  assert.equal(down.calls(), 0);
  assert.equal(shadowEntries(home).length, 0);
});

test("a judge switched off, moved to enforce, or narrowed to other tools since is NOT asked: the entries are discarded and counted", async () => {
  for (const [policy, why] of [[{ version: 1, default: "allow", rules: [] } as Policy, "judge-off"], [judged("enforce"), "judge-off"], [judged("shadow", [], { tools: ["Write"] }), "not-sent"]] as Array<[Policy, string]>) {
    const home = tmp();
    enqueueShadow(home, entry({ decision: 1 }));
    enqueueShadow(home, entry({ decision: 2 }));
    const s = spy();
    const seen: EventInput[] = [];
    const stats = await drainOnce(drainDeps(home, policy, s.judge, seen));
    assert.equal(s.calls(), 0, "consent withdrawn: nothing leaves");
    assert.equal(stats.discarded, 2);
    assert.deepEqual(seen.map((e) => [e.eventType, e.payload]), [["JudgeShadowDropped", { dropped: 2, why }]]);
    assert.equal(shadowEntries(home).length, 0);
  }
});

test("a queue entry is trusted no further than the synchronous call went: credential-shaped or oversized text is never sent", async () => {
  const home = tmp();
  const aws = "AKIA" + "QWERTYUIOPASDFGH".slice(0, 16);
  enqueueShadow(home, entry({ decision: 1, state: `Tool: Bash\nInput: {"command":"aws configure set aws_access_key_id ${aws}"}` }));
  enqueueShadow(home, entry({ decision: 2, state: "x".repeat(2001) }));
  enqueueShadow(home, entry({ decision: 3 }));
  const s = spy();
  const seen: EventInput[] = [];
  const stats = await drainOnce(drainDeps(home, judged("shadow"), s.judge, seen));
  assert.deepEqual([stats.answered, stats.discarded, s.calls()], [1, 2, 1]);
  assert.ok(!JSON.stringify(s.states).includes(aws));
  assert.ok(!JSON.stringify(seen).includes(aws));
  assert.deepEqual(seen.at(-1)!.payload, { dropped: 2, why: "not-sent" });
});

test("entries the full queue dropped are reported once; malformed entries are discarded without a call", async () => {
  const home = tmp();
  for (let i = 0; i < 4; i++) enqueueShadow(home, entry({ decision: i }), 2);
  writeFileSync(join(shadowQueueDir(home), "000000000-bad-0000.json"), "{not json");
  const s = spy();
  const seen: EventInput[] = [];
  const stats = await drainOnce(drainDeps(home, judged("shadow"), s.judge, seen));
  assert.deepEqual(stats, { seen: 3, answered: 2, failed: 0, discarded: 1, dropped: 2 });
  assert.deepEqual(seen[0], { agent: "opengate", sessionId: "judge-shadow", eventType: "JudgeShadowDropped", payload: { dropped: 2, why: "queue-full", max: 256 } });
  assert.equal(existsSync(shadowDroppedFile(home)), false, "the counter was claimed");
  assert.equal((await drainOnce(drainDeps(home, judged("shadow"), s.judge, seen))).dropped, 0, "and is not reported twice");
  const report = gateReport(seen.map((e, i) => ({ id: i + 1, ts: new Date().toISOString(), eventType: e.eventType, payload: JSON.stringify(e.payload), toolName: e.toolName ?? null }) as never), { days: 1 });
  assert.deepEqual(report.byJudge, { asked: 2, escalated: 0, failed: 0, skipped: 0, p95Ms: 7, deferred: 0, dropped: 3 });
});

test("an entry is claimed before the judge is asked: a ledger that fails loses the verdict, never asks twice", async () => {
  const home = tmp();
  enqueueShadow(home, entry());
  const s = spy();
  const errors: unknown[] = [];
  const stats = await drainOnce({ home, policy: () => judged("shadow"), judgeFor: () => s.judge, openLedger: () => ({ append: () => { throw new Error("locked"); } }), onError: (e) => { errors.push(e); } });
  assert.equal(stats.answered, 1);
  assert.equal(errors.length, 1);
  assert.equal(shadowEntries(home).length, 0);
  await drainOnce(drainDeps(home, judged("shadow"), s.judge, []));
  assert.equal(s.calls(), 1);
});

test("one drainer at a time: a live lock is respected, a kick's lock and a stale lock are taken over", async () => {
  const home = tmp();
  mkdirSync(join(home, "judge-shadow"), { recursive: true });
  const lock = shadowLockFile(home);
  // Another live drainer (a pid that is not ours, fresh).
  writeFileSync(lock, JSON.stringify({ pid: process.pid + 1 }));
  assert.equal(drainerAlive(home), true);
  assert.equal(acquireDrainLock(home), false);
  enqueueShadow(home, entry());
  const s = spy();
  assert.equal((await runDrainer(drainDeps(home, judged("shadow"), s.judge, []), { lingerMs: 0 })).locked, false);
  assert.equal(s.calls(), 0, "the entry is the other drainer's");
  assert.equal(await kickShadowDrain(home), false, "no second drainer is started while one is alive");
  // The same lock, not touched for longer than the stale window: its owner is gone.
  const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
  utimesSync(lock, old, old);
  assert.equal(drainerAlive(home), false);
  const r = await runDrainer(drainDeps(home, judged("shadow"), s.judge, []), { lingerMs: 0 });
  assert.deepEqual([r.locked, r.answered], [true, 1]);
  assert.equal(existsSync(lock), false, "released on the way out");
  // The lock a kick leaves for the drainer it started.
  writeFileSync(lock, JSON.stringify({ pid: 0, kick: 12345 }));
  assert.equal(acquireDrainLock(home), true);
  releaseDrainLock(home);
  assert.equal(existsSync(lock), false);
});

test("a lingering drainer picks up an entry queued after its first pass, then leaves", async () => {
  const home = tmp();
  enqueueShadow(home, entry({ decision: 1 }));
  const s = spy();
  const seen: EventInput[] = [];
  const running = runDrainer(drainDeps(home, judged("shadow"), s.judge, seen), { lingerMs: 400, pollMs: 20 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(drainerAlive(home), true);
  enqueueShadow(home, entry({ decision: 2 }));
  const r = await running;
  assert.equal(r.answered, 2);
  assert.deepEqual(seen.map((e) => (e.payload as { decision: number }).decision), [1, 2]);
  assert.equal(existsSync(shadowLockFile(home)), false);
});

test("the kick is off when asked to be, and never throws on a home it cannot write", async () => {
  const home = tmp();
  enqueueShadow(home, entry());
  assert.equal(await kickShadowDrain(home, { OPENGATE_JUDGE_SHADOW_NO_SPAWN: "1" }), false);
  assert.equal(existsSync(shadowLockFile(home)), false);
  assert.equal(await kickShadowDrain(join(home, "missing", "home")), false);
});

// ── the bench acceptance ───────────────────────────────────────────────────────────────────────────────────────────

test("the bench acceptance: judge on == judge off within noise is OK; a judge on the hot path, in-line asks or a dead drainer FAIL", () => {
  const d = (p50: number, p95: number) => ({ p50, p95 });
  const stamp = { version: "0", node: "v22.0.0", platform: "linux", arch: "x64", cpus: 4, load1: 1, n: 8, corpus: "c", entry: "dist/gate-cmd.js", at: "2026-12-16T00:00:00.000Z" };
  const rep = (off: [number, number], on: [number, number], shadow: BenchRow["shadow"], start = "cold"): BenchReport => ({
    schema: BENCH_SCHEMA, stamp, graph: { modules: 76, bytes: 1 },
    rows: [
      { id: "floor", n: 15, wall: d(60, 70), bad: 0 },
      { id: `no-judge/${start}`, n: 64, wall: d(300, 400), judged: { n: 24, wall: d(...off) }, bad: 0 },
      { id: `shadow-judge/${start}`, n: 64, wall: d(300, 400), judged: { n: 24, wall: d(...on) }, ...(shadow ? { shadow } : {}), bad: 0 },
    ],
  });
  const fine = { decisions: 40, inline: 0, deferred: 40, verdicts: 40, dropped: 0, unanswered: 0 };
  assert.equal(shadowAcceptance(rep([300, 420], [310, 450], fine)).verdict, "OK");
  assert.equal(shadowAcceptance(rep([300, 420], [280, 400], fine)).verdict, "OK", "faster is never a failure");
  // A 250 ms judge asked in line moves every Bash call.
  const sync = shadowAcceptance(rep([300, 420], [550, 670], { ...fine, inline: 40, deferred: 0, verdicts: 0 }));
  assert.equal(sync.verdict, "FAILED");
  assert.match(sync.findings.join("\n"), /the median moved/);
  assert.match(sync.findings.join("\n"), /asked the shadow judge in line/);
  assert.match(shadowAcceptance(rep([300, 420], [320, 700], fine)).findings.join("\n"), /the p95 moved/);
  assert.match(shadowAcceptance(rep([300, 420], [300, 420], { ...fine, verdicts: 0 })).findings.join("\n"), /the drainer did not run/);
  assert.match(shadowAcceptance(rep([150, 200], [150, 200], { ...fine, served_warm: 0 }, "warm")).findings.join("\n"), /served no call/);
  assert.equal(shadowAcceptance(rep([150, 200], [155, 210], { ...fine, served_warm: 40 }, "warm")).verdict, "OK");
  // A report without the pair (an old baseline, --no-shadow) has no verdict rather than a pass.
  assert.equal(shadowAcceptance({ schema: BENCH_SCHEMA, stamp, graph: { modules: 76, bytes: 1 }, rows: [{ id: "floor", n: 1, wall: d(1, 1), bad: 0 }] }).verdict, "ABSENT");
  assert.deepEqual(validateReport(rep([300, 420], [310, 450], fine)), []);
});

// ── 5: as processes ────────────────────────────────────────────────────────────────────────────────────────────────

type Run = { status: number | null; stdout: string; stderr: string; ms: number };
function cleanEnv(): NodeJS.ProcessEnv {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^OPENGATE_/.test(k) || k === "OPENROUTER_API_KEY" || k === "ANTHROPIC_API_KEY") delete e[k];
  return e;
}
function run(home: string, args: string[], stdin: string, extra: Record<string, string>): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(process.execPath, ["src/cli.ts", ...args], { env: { ...cleanEnv(), HOME: join(home, ".."), OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", ...extra }, cwd: process.cwd() });
    let stdout = ""; let stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (status) => resolve({ status, stdout, stderr, ms: performance.now() - t0 }));
    p.stdin.on("error", () => { /* a process that exits first is fine */ });
    p.stdin.end(stdin);
  });
}
/** A Jev-shaped loopback endpoint that answers after `delayMs`; records what it was sent. */
async function fakeJev(delayMs: number): Promise<{ url: string; bodies: Array<{ state: string }>; auth: string[]; close: () => Promise<void> }> {
  const bodies: Array<{ state: string }> = [];
  const auth: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body) as { state: string; questions: Record<string, unknown> };
      bodies.push(parsed);
      auth.push(String(req.headers.authorization ?? ""));
      const out = JSON.stringify({ answers: Object.fromEntries(Object.keys(parsed.questions).map((q) => [q, { type: "noul", noul: q === "destructive" ? 0.93 : 0.1 }])) });
      setTimeout(() => { res.writeHead(200, { "content-type": "application/json" }); res.end(out); }, delayMs);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/decisions`, bodies, auth, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
const eventsOf = (home: string): Array<{ id: number; eventType: string; payload: Record<string, unknown> }> => {
  const l = new Ledger(join(home, "ledger.db"));
  try { return l.scanAll().map((e) => ({ id: e.id, eventType: e.eventType, payload: (typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload ?? {}) as Record<string, unknown> })); } finally { l.close(); }
};
async function until<T>(read: () => T | undefined, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = read();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}
const pre = (command: string, id: string) => JSON.stringify({ session_id: "proc", hook_event_name: "PreToolUse", cwd: "/tmp", tool_name: "Bash", tool_input: { command }, tool_use_id: id, permission_mode: "default" });

test("as a process: the gate does not wait for a slow shadow judge; the verdict arrives later, linked to the decision", { timeout: 120_000 }, async () => {
  const home = join(tmp(), ".opengate");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], judge: { provider: "jev", model: "test", mode: "shadow", keyEnv: "OG_TEST_JUDGE_KEY" } }));
  const DELAY = 1200;
  const jev = await fakeJev(DELAY);
  const key = "test-" + "only-" + "k".repeat(6);
  const env = { OG_TEST_JUDGE_KEY: key, OPENGATE_JUDGE_URL: jev.url, OPENGATE_JUDGE_DRAIN_LINGER_MS: "0" };
  try {
    const r = await run(home, ["gate"], pre("ls -la", "t1"), env);
    assert.equal(decisionOf(r), "allow", r.stdout + r.stderr);
    const decided = eventsOf(home).find((e) => e.eventType === "GateDecision")!;
    assert.equal((decided.payload.judge as Record<string, unknown>).deferred, true);
    const phases = decided.payload.phases as Record<string, number>;
    assert.ok((phases.judge ?? 0) < DELAY / 4, `the judge phase (${phases.judge} ms) is not the model call (${DELAY} ms)`);
    assert.equal(eventsOf(home).some((e) => e.eventType === "JudgeShadow"), false, "the gate returned before the judge could have answered");
    const verdict = await until(() => eventsOf(home).find((e) => e.eventType === "JudgeShadow"));
    assert.equal(verdict.payload.decision, decided.id);
    assert.ok(verdict.id > decided.id);
    const j = verdict.payload.judge as Record<string, unknown>;
    assert.deepEqual([j.name, j.mode, j.risk, j.flags, j.escalated, j.input], ["jev:test", "shadow", 0.93, ["destructive"], false, (decided.payload.judge as Record<string, unknown>).input]);
    assert.ok((j.ms as number) >= DELAY - 50, "the model call's own time is on the JudgeShadow receipt");
    assert.equal(jev.bodies.length, 1);
    assert.equal(jev.bodies[0]!.state, (judgeState("Bash", { command: "ls -la" }) as { state: string }).state);
    assert.ok(jev.auth[0]!.endsWith(key), "the drainer authenticates as the synchronous call did");
    // Nothing of the key is on disk in the queue or the ledger.
    await until(() => (existsSync(shadowLockFile(home)) ? undefined : true));
    assert.equal(shadowEntries(home).length, 0);
    assert.ok(!JSON.stringify(eventsOf(home)).includes(key));
    // `maintain` is the safety net: with spawning off, the entry waits; maintain drains it.
    const r2 = await run(home, ["gate"], pre("ls", "t2"), { ...env, OPENGATE_JUDGE_SHADOW_NO_SPAWN: "1" });
    assert.equal(decisionOf(r2), "allow");
    assert.equal(shadowEntries(home).length, 1);
    const m = await run(home, ["maintain", "--no-mirror"], "", env);
    assert.match(m.stderr, /judge shadow queue: 1 answered/, m.stdout + m.stderr);
    assert.equal(eventsOf(home).filter((e) => e.eventType === "JudgeShadow").length, 2);
  } finally { await jev.close(); }
});

test("as a process: the warm daemon serves a shadow-judge policy, and the verdict still arrives", { timeout: 120_000, skip: process.platform === "win32" }, async () => {
  const home = join(mkdtempSync(join(tmpdir(), "og-js-")), ".opengate");
  made.push(join(home, ".."));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], judge: { provider: "jev", model: "test", mode: "shadow", keyEnv: "OG_TEST_JUDGE_KEY" } }));
  const jev = await fakeJev(300);
  const env = { OG_TEST_JUDGE_KEY: "test-" + "only", OPENGATE_JUDGE_URL: jev.url, OPENGATE_JUDGE_DRAIN_LINGER_MS: "0", OPENGATE_GATED_TIMEOUT_MS: "10000" };
  const started = await run(home, ["gated", "start"], "", env);
  assert.equal(started.status, 0, started.stdout + started.stderr);
  try {
    const r = await run(home, ["gate"], pre("ls -la", "w1"), env);
    assert.equal(decisionOf(r), "allow", r.stdout + r.stderr);
    const status = await run(home, ["gated", "status"], "", env);
    assert.doesNotMatch(status.stdout, /policy uses judge/, status.stdout);
    const decided = eventsOf(home).find((e) => e.eventType === "GateDecision")!;
    assert.equal(decided.payload.warm, true, `served by the daemon: ${status.stdout}`);
    const verdict = await until(() => eventsOf(home).find((e) => e.eventType === "JudgeShadow"));
    assert.equal(verdict.payload.decision, decided.id);
  } finally {
    await run(home, ["gated", "stop"], "", env);
    await jev.close();
  }
});
