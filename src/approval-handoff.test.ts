/**
 * Approval hand-off (policy `approvals.handoff`, off by default): an approval the operator gave to another session of the SAME agent
 * can be spent once on the IDENTICAL call. Store-level rules first, then the gate (flag off = never, flag on = only that).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { APPROVAL_TTL_MS, APPROVAL_USE_MS, SessionApprovalStore, handoffFingerprint } from "./session-approval.ts";
import { runGate } from "./gate.ts";
import { sanitizeApprovals, approvalsProblem } from "./approval-ttl.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const call = (sessionId: string, over: Record<string, unknown> = {}) => ({
  agent: "claude-code",
  sessionId,
  cwd: "/work/project",
  toolName: "Bash",
  toolInput: { command: "make deploy" },
  ...over,
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-handoff-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  let now = Date.parse("2026-11-15T12:00:00.000Z");
  let n = 0;
  const store = new SessionApprovalStore(ledger, { now: () => now, randomInt: () => 1000 + n++ });
  const approve = (sessionId: string, code: string) => store.approvePrompt({ agent: "claude-code", sessionId, cwd: "/work/project", prompt: `onay ${code}` });
  return { ledger, store, approve, advance: (ms: number) => { now += ms; }, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("the hand-off fingerprint binds tool, exact input and cwd — not the session", () => {
  const a = handoffFingerprint(call("s1"));
  assert.equal(a, handoffFingerprint(call("s2")));
  assert.notEqual(a, handoffFingerprint(call("s1", { cwd: "/work/other" })));
  assert.notEqual(a, handoffFingerprint(call("s1", { toolInput: { command: "make deploy --prod" } })));
  assert.notEqual(a, handoffFingerprint(call("s1", { toolName: "Task" })));
});

test("an approval given to session A is spent once by session B, receipted, and A's own retry then finds it spent", () => {
  const f = fixture();
  const { code } = f.store.pending(call("A"));
  assert.equal(f.approve("A", code).status, "approved");
  assert.deepEqual(f.store.consumeHandoff(call("B")), { from: "A" });
  assert.equal(f.store.consumeHandoff(call("B")), null, "spent once");
  assert.equal(f.store.consume(call("A")), false, "the origin session cannot spend it a second time");
  const consumed = f.ledger.scanAll().filter((e) => e.eventType === "ApprovalConsumed");
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]!.sessionId, "A", "filed under the origin so its state sees the spend");
  assert.deepEqual((JSON.parse(consumed[0]!.payload!) as { handoff: unknown }).handoff, { to_session: "B", agent: "claude-code" });
  assert.equal(f.ledger.verify().ok, true);
  f.cleanup();
});

test("origin first: if A already used its approval, B gets nothing", () => {
  const f = fixture();
  const { code } = f.store.pending(call("A"));
  f.approve("A", code);
  assert.equal(f.store.consume(call("A")), true);
  assert.equal(f.store.consumeHandoff(call("B")), null);
  f.cleanup();
});

test("no hand-off for a different command, a different cwd, a different tool or a different agent", () => {
  const f = fixture();
  const { code } = f.store.pending(call("A"));
  f.approve("A", code);
  assert.equal(f.store.consumeHandoff(call("B", { toolInput: { command: "make deploy --prod" } })), null);
  assert.equal(f.store.consumeHandoff(call("B", { cwd: "/work/other" })), null);
  assert.equal(f.store.consumeHandoff(call("B", { toolName: "Task" })), null);
  assert.equal(f.store.consumeHandoff(call("B", { agent: "codex" })), null, "another agent family");
  assert.deepEqual(f.store.consumeHandoff(call("B")), { from: "A" }, "and the approval was still intact for the identical call");
  f.cleanup();
});

test("a code nobody typed (pending only), an expired use window, a voided or an own-session approval never hand off", () => {
  const f = fixture();
  f.store.pending(call("A"));
  assert.equal(f.store.consumeHandoff(call("B")), null, "pending is not approved");
  f.cleanup();

  const g = fixture();
  const { code } = g.store.pending(call("A"));
  g.approve("A", code);
  g.advance(APPROVAL_USE_MS + 1_000);
  assert.equal(g.store.consumeHandoff(call("B")), null, "past the use window");
  g.cleanup();

  const h = fixture();
  const p = h.store.pending(call("A"));
  h.approve("A", p.code);
  assert.equal(h.store.consumeHandoff(call("A")), null, "same session is the ordinary path, not a hand-off");
  assert.ok(APPROVAL_TTL_MS > APPROVAL_USE_MS);
  h.cleanup();
});

test("a sub-agent's prompt cannot create the approval a hand-off would spend", () => {
  const f = fixture();
  const { code } = f.store.pending(call("A"));
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "A", cwd: "/work/project", prompt: `onay ${code}`, agentId: "sub-1" }).status, "ignored");
  assert.equal(f.store.consumeHandoff(call("B")), null);
  f.cleanup();
});

test("two approved copies in two sessions: each hand-off spends exactly one", () => {
  const f = fixture();
  for (const s of ["A", "B"]) { const { code } = f.store.pending(call(s)); f.approve(s, code); }
  assert.ok(f.store.consumeHandoff(call("C")));
  assert.ok(f.store.consumeHandoff(call("C")));
  assert.equal(f.store.consumeHandoff(call("C")), null);
  f.cleanup();
});

// ── the gate: the flag decides ─────────────────────────────────────────────
const askPolicy = (handoff?: boolean): Policy => ({
  version: 1, default: "allow",
  rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" }],
  ...(handoff === undefined ? {} : { approvals: { handoff } }),
});
const rawCall = (sessionId: string) => JSON.stringify({ session_id: sessionId, hook_event_name: "PreToolUse", cwd: "/work/project", tool_name: "Bash", tool_input: { command: "make deploy" }, permission_mode: "auto" });
const decisionOf = (r: { stdout: string }) => (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason?: string } }).hookSpecificOutput;

for (const [label, handoff, expected] of [["off by default", undefined, "deny"], ["explicitly false", false, "deny"], ["on", true, "allow"]] as const) {
  test(`gate: approvals.handoff ${label} → a second session's identical retry is ${expected}`, async () => {
    const f = fixture();
    // session A is asked and approved through the gate's own store; session B retries with the same text
    const deps = (policy: Policy) => ({ policy, ledger: f.ledger, sessionApprovals: f.store, env: { OPENGATE_AGENT: "claude-code" } });
    const first = decisionOf(await runGate(rawCall("A"), deps(askPolicy(handoff))));
    assert.equal(first.permissionDecision, "deny");
    const code = /onay (\d{4})/.exec(first.permissionDecisionReason ?? "")![1]!;
    assert.equal(f.approve("A", code).status, "approved");
    const second = decisionOf(await runGate(rawCall("B"), deps(askPolicy(handoff))));
    assert.equal(second.permissionDecision, expected);
    if (expected === "allow") assert.match(second.permissionDecisionReason ?? "", /hand-off/);
    f.cleanup();
  });
}

test("approvals.handoff is a literal boolean true; anything else is ignored and named", () => {
  assert.deepEqual(sanitizeApprovals({ handoff: true }), { handoff: true });
  assert.equal(sanitizeApprovals({ handoff: "true" }), undefined);
  assert.equal(sanitizeApprovals({ handoff: 1 }), undefined);
  assert.deepEqual(sanitizeApprovals({ ttl: "5m", handoff: true }), { ttl: "5m", handoff: true });
  assert.match(approvalsProblem({ handoff: "yes" }) ?? "", /approvals\.handoff.*hand-off stays off/);
  assert.equal(approvalsProblem({ handoff: true }), null);
});
