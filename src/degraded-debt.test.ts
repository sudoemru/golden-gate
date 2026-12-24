// Degraded-mode audit debt (todo 27.2, decision #591): an allow while the gate ran degraded is recorded, counted by
// status/doctor, listed by `debt review`, and cleared only by a receipted operator acknowledgment. Temp homes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { GATE_QUESTIONS, type Judge, type JudgeResult } from "./judge.ts";
import type { Policy } from "./policy.ts";
import { cmdDebt, collectDebt, debtSpoolPath, openDebtCount, readSpool, spoolDebt } from "./degraded-debt.ts";
import { renderStatus, statusReport } from "./status.ts";

const raw = (command: string) => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command }, permission_mode: "default" });
const judgeOf = (result: JudgeResult): Judge => ({ name: "fake", local: true, available: () => true, ask: async () => result });
const policy = (mode: "shadow" | "enforce"): Policy => ({ version: 1, default: "allow", rules: [], judge: { provider: "ollama", mode, timeoutMs: 1500, escalateAt: 0.9, tools: ["Bash"] } });
const ok = (risk: number): JudgeResult => ({ ok: true, answers: GATE_QUESTIONS.map((q) => ({ id: q.id, type: "bool" as const, p: risk })), ms: 1, inputChars: 5 });
const down: JudgeResult = { ok: false, why: "timeout", ms: 1500 };

function fx() {
  const dir = mkdtempSync(join(tmpdir(), "og-debt-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, cleanup: () => { try { ledger.close(); } catch { /* closed */ } rmTree(dir); } };
}
const OP = { actor: "operator", env: {} as Record<string, string>, tty: true };
async function capture<T>(fn: () => T | Promise<T>): Promise<{ out: string; err: string; value: T }> {
  const o = console.log, e = console.error; let out = "", err = "";
  console.log = (...a: unknown[]) => { out += a.join(" ") + "\n"; }; console.error = (...a: unknown[]) => { err += a.join(" ") + "\n"; };
  try { const value = await fn(); return { out, err, value }; } finally { console.log = o; console.error = e; }
}

test("judge down in enforce mode: the allowed call is recorded as debt; a healthy judge and a shadow judge leave none", async () => {
  const f = fx();
  try {
    assert.equal((await runGate(raw("ls"), { policy: policy("enforce"), judge: judgeOf(down), ledger: f.ledger })).exitCode, 0);
    await runGate(raw("ls -l"), { policy: policy("enforce"), judge: judgeOf(ok(0.01)), ledger: f.ledger });
    await runGate(raw("ls -a"), { policy: policy("shadow"), judge: judgeOf(down), ledger: f.ledger });
    const st = collectDebt(f.ledger, f.dir);
    assert.equal(st.open.length, 1);
    assert.deepEqual(st.open[0]!.reasons, ["judge-unavailable"]);
    assert.equal(st.open[0]!.source, "ledger");
    assert.match(st.open[0]!.summary, /ls/);
  } finally { f.cleanup(); }
});

test("a call that is DENIED or answered by a human approver while degraded is not debt (nothing passed unchecked)", async () => {
  const f = fx();
  try {
    const p: Policy = { ...policy("enforce"), rules: [{ tool: "Bash", argMatches: { command: "^blocked$" }, action: "deny", reason: "no" }] };
    assert.equal((await runGate(raw("blocked"), { policy: p, judge: judgeOf(down), ledger: f.ledger })).exitCode, 2);
    assert.equal(collectDebt(f.ledger, f.dir).open.length, 0);
    const ask: Policy = { ...policy("enforce"), rules: [{ tool: "Bash", argMatches: { command: "^ask-me$" }, action: "ask", reason: "ask" }] };
    const yes = { available: () => true, ask: async () => ({ approved: true, via: "test", detail: "" }) };
    assert.equal((await runGate(raw("ask-me"), { policy: ask, judge: judgeOf(down), ledger: f.ledger, approver: yes })).exitCode, 0);
    assert.equal(collectDebt(f.ledger, f.dir).open.length, 0, "a person said yes: not unchecked");
  } finally { f.cleanup(); }
});

test("counters unreadable (when-rule policy): the allow is debt", async () => {
  const f = fx();
  try {
    const broken = Object.assign(Object.create(f.ledger) as Ledger, { counters: () => { throw new Error("db locked"); }, reserveCall: () => { throw new Error("db locked"); } });
    const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Write", action: "deny", reason: "cap", when: { calls_this_session: ">1000" } } as never] };
    const out = await runGate(raw("ls"), { policy: p, ledger: broken });
    assert.equal(out.exitCode, 0);
    const st = collectDebt(f.ledger, f.dir);
    assert.deepEqual(st.open.map((i) => i.reasons), [["counters-unavailable"]]);
    // a call the unreadable counters could have decided fails closed (ask), so it is not an allow and not debt
    const w = await runGate(JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Write", tool_input: { file_path: "/p/a" }, permission_mode: "default" }), { policy: p, ledger: broken });
    assert.equal(JSON.parse(w.stdout).hookSpecificOutput.permissionDecision, "ask");
    assert.equal(collectDebt(f.ledger, f.dir).open.length, 1);
  } finally { f.cleanup(); }
});

test("no ledger / receipt failure: the allow is spooled (0600) with its reasons and the decision is unchanged", async () => {
  const f = fx();
  try {
    const spooled: unknown[] = [];
    const sink = (r: unknown) => { spooled.push(r); spoolDebt(f.dir, r as never); };
    const a = await runGate(raw("ls"), { policy: policy("shadow"), ledgerMissing: true, debtSpool: sink });
    assert.equal(a.exitCode, 0);
    const failing = { append: () => { throw new Error("disk full"); } } as unknown as Ledger;
    const b = await runGate(raw("ls -l"), { policy: policy("shadow"), ledger: failing, debtSpool: sink });
    assert.equal(b.exitCode, 0);
    const recs = readSpool(f.dir);
    assert.deepEqual(recs.map((r) => r.reasons), [["ledger-unavailable"], ["receipt-failed"]]);
    assert.equal(statSync(debtSpoolPath(f.dir)).mode & 0o777, 0o600);
    // without a spool dep (tests, proxies) nothing is written
    await runGate(raw("ls -a"), { policy: policy("shadow"), ledgerMissing: true });
    assert.equal(readSpool(f.dir).length, 2);
  } finally { f.cleanup(); }
});

test("status and doctor show the count; review lists it; review without --ack changes nothing", async () => {
  const f = fx();
  try {
    await runGate(raw("ls"), { policy: policy("enforce"), judge: judgeOf(down), ledger: f.ledger });
    spoolDebt(f.dir, { at: "2026-12-24T10:00:00.000Z", agent: "claude-code", sessionId: "s9", tool: "Bash", summary: "Bash: make", reasons: ["ledger-unavailable"], cwd: null });
    f.ledger.close();
    const rep = statusReport(f.dir, "t");
    assert.equal(rep.debt, 2);
    assert.match(renderStatus(rep), /debt\s+2 call\(s\) were allowed while the gate ran degraded/);
    const { out, value } = await capture(() => cmdDebt(["review"], { home: f.dir, ...OP }));
    assert.equal(value, 0);
    assert.match(out, /by cause: judge-unavailable 1, ledger-unavailable 1/);
    assert.match(out, /spool .*Bash: make/);
    assert.equal(openDebtCount(f.dir, null), 1, "ledger-less count sees only the spool");
    assert.equal(existsSync(debtSpoolPath(f.dir)), true);
    const json = JSON.parse((await capture(() => cmdDebt(["review", "--json"], { home: f.dir, ...OP }))).out);
    assert.equal(json.open, 2);
  } finally { f.cleanup(); }
});

test("--ack imports the spool as receipts, writes ONE DebtAcknowledged receipt, clears the count; new debt after it counts again", async () => {
  const f = fx();
  try {
    await runGate(raw("ls"), { policy: policy("enforce"), judge: judgeOf(down), ledger: f.ledger });
    spoolDebt(f.dir, { at: "2026-12-24T10:00:00.000Z", agent: "claude-code", sessionId: "s9", tool: "Bash", summary: "Bash: make", reasons: ["receipt-failed"], cwd: null });
    f.ledger.close();
    const r = await capture(() => cmdDebt(["review", "--ack", "--note", "looked, judge was restarting"], { home: f.dir, ...OP }));
    assert.equal(r.value, 0);
    assert.match(r.out, /Acknowledged 2 degraded-mode allow\(s\)/);
    assert.equal(existsSync(debtSpoolPath(f.dir)), false);
    const l = new Ledger(join(f.dir, "ledger.db"));
    try {
      const acks = l.ofTypeAfter("DebtAcknowledged", 0);
      assert.equal(acks.length, 1);
      const p = JSON.parse(acks[0]!.payload as unknown as string) as { count: number; through: number; spooled: number; by: string; note: string };
      assert.deepEqual([p.count, p.spooled, p.by], [2, 1, "operator"]);
      assert.match(p.note, /judge was restarting/);
      assert.equal(l.ofTypeAfter("DegradedAllowSpooled", 0).length, 1);
      assert.equal(collectDebt(l, f.dir).open.length, 0);
      assert.equal(collectDebt(l, f.dir).acknowledgedCount, 2);
      await runGate(raw("ls -l"), { policy: policy("enforce"), judge: judgeOf(down), ledger: l });
      assert.equal(collectDebt(l, f.dir).open.length, 1);
    } finally { l.close(); }
    assert.match((await capture(() => cmdDebt(["review", "--ack"], { home: f.dir, ...OP }))).out, /Nothing to acknowledge|Acknowledged 1/);
  } finally { f.cleanup(); }
});

test("--ack is the operator's: refused for an agent identity and without a terminal; nothing is written", async () => {
  const f = fx();
  try {
    await runGate(raw("ls"), { policy: policy("enforce"), judge: judgeOf(down), ledger: f.ledger });
    f.ledger.close();
    for (const ctx of [{ env: { OPENGATE_AGENT: "claude-code" }, tty: true }, { env: {}, tty: false }]) {
      const r = await capture(() => cmdDebt(["review", "--ack"], { home: f.dir, ...ctx }));
      assert.equal(r.value, 2);
      assert.match(r.err, /operator's call/);
    }
    const l = new Ledger(join(f.dir, "ledger.db"));
    try { assert.equal(l.ofTypeAfter("DebtAcknowledged", 0).length, 0); assert.equal(collectDebt(l, f.dir).open.length, 1); } finally { l.close(); }
    // listing is free for an agent
    assert.equal((await capture(() => cmdDebt(["review"], { home: f.dir, env: { OPENGATE_AGENT: "claude-code" }, tty: false }))).value, 0);
  } finally { f.cleanup(); }
});

test("bad arguments exit 2; a torn or hostile spool line is skipped", async () => {
  const f = fx();
  try {
    f.ledger.close();
    assert.equal((await capture(() => cmdDebt(["review", "--bogus"], { home: f.dir, ...OP }))).value, 2);
    assert.equal((await capture(() => cmdDebt(["status", "--ack"], { home: f.dir, ...OP }))).value, 2);
    writeFileSync(debtSpoolPath(f.dir), 'not json\n{"at":"x","reasons":["made-up"]}\n{"at":"2026-12-24T00:00:00Z","reasons":["judge-unavailable"],"tool":"Bash","summary":"ok"}\n{"at":');
    assert.equal(readSpool(f.dir).length, 1);
  } finally { f.cleanup(); }
});
