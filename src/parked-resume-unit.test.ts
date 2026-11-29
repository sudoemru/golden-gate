/** Refusal matrix of the parked-ask resume for Claude Code / Codex, in process (clock-driven cases the E2E cannot wait for). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";
import { listReady, parkedAsks, redeem, setResumeEnabled, type ParkedAsks } from "./sealed-resume.ts";
import type { ApprovalCall } from "./session-approval.ts";

const call = (cmd: string, cwd = "/p", sid = "s"): ApprovalCall => ({ agent: "claude-code", sessionId: sid, cwd, toolName: "Bash", toolInput: { command: cmd } });

function fx(harness: "claude-code" | "codex" = "claude-code") {
  const home = mkdtempSync(join(tmpdir(), "og-parkunit-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  setResumeEnabled(home, true);
  const parked = parkedAsks(ledger, home, harness, { pendingMs: 600_000, useMs: 120_000 }) as ParkedAsks;
  const answer = (nonce: string, decision: "approve" | "deny", via = "cli"): void => { ledger.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalDecision", payload: { nonce, decision, via } }); };
  const handleOf = (nonce: string): string => listReady(ledger, home).find((r) => nonce.startsWith(r.id8))?.handle ?? "";
  return { home, ledger, parked, answer, handleOf, seals: () => readdirSync(join(home, "resume")).filter((f) => f.endsWith(".seal")), cleanup: () => { ledger.close(); rmTree(home); } };
}

test("off by default: parkedAsks is null and nothing is written", () => {
  const home = mkdtempSync(join(tmpdir(), "og-parkunit-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  try { assert.equal(parkedAsks(ledger, home, "codex", { pendingMs: 1, useMs: 1 }), null); } finally { ledger.close(); rmTree(home); }
});

test("not approved / denied / expired window / spent: each is refused with its own reason, and nothing runs", () => {
  const f = fx();
  try {
    const r = f.parked.request(call("deploy a"), { summary: "Bash: deploy a", reason: "x" });
    const early = f.handleOf(r.nonce);
    assert.equal(early, "", "no handle before approval");
    assert.equal(redeem(f.ledger, f.home, `rs1:${r.nonce}:${"0".repeat(20)}`).ok, false);
    f.answer(r.nonce, "approve");
    const h = f.handleOf(r.nonce);
    assert.match(h, /^rs1:/);
    // Window: 3 minutes later the 2-minute use window has lapsed.
    const late = redeem(f.ledger, f.home, h, { now: Date.now() + 3 * 60_000 });
    assert.equal(!late.ok && late.reason, "expired");
    // Denied request.
    const d = f.parked.request(call("deploy b"), { summary: "Bash: deploy b", reason: "x" });
    f.answer(d.nonce, "deny");
    assert.equal(f.handleOf(d.nonce), "");
    // Spent by the retry: the resume is refused as spent.
    const s = f.parked.request(call("deploy c"), { summary: "Bash: deploy c", reason: "x" });
    f.answer(s.nonce, "approve");
    const hs = f.handleOf(s.nonce);
    assert.equal(f.parked.consumeNonce(call("deploy c", "/p", "other-session")), s.nonce);
    const spent = redeem(f.ledger, f.home, hs);
    assert.equal(!spent.ok && spent.reason, "spent");
    // A different cwd is a different call.
    assert.equal(f.parked.consumeNonce(call("deploy a", "/elsewhere")), null);
  } finally { f.cleanup(); }
});

test("the first answer is the answer: a late approve after a deny does not release the call", () => {
  const f = fx("codex");
  try {
    const r = f.parked.request(call("deploy d"), { summary: "Bash: deploy d", reason: "x" });
    f.answer(r.nonce, "deny");
    f.answer(r.nonce, "approve", "web");
    assert.equal(f.parked.consumeNonce(call("deploy d")), null);
    assert.equal(f.handleOf(r.nonce), "");
  } finally { f.cleanup(); }
});

test("two consumers, one approval: the earliest receipt wins (retry vs resume), in both orders", () => {
  const f = fx();
  try {
    const a = f.parked.request(call("deploy e"), { summary: "Bash: deploy e", reason: "x" });
    f.answer(a.nonce, "approve");
    const ha = f.handleOf(a.nonce);
    assert.equal(redeem(f.ledger, f.home, ha).ok, true);
    assert.equal(f.parked.consumeNonce(call("deploy e")), null, "resume first, retry refused");
    const b = f.parked.request(call("deploy f"), { summary: "Bash: deploy f", reason: "x" });
    f.answer(b.nonce, "approve");
    const hb = f.handleOf(b.nonce);
    assert.equal(f.parked.consumeNonce(call("deploy f")), b.nonce);
    const second = redeem(f.ledger, f.home, hb);
    assert.equal(!second.ok && second.reason, "spent", "retry first, resume refused");
  } finally { f.cleanup(); }
});

test("closeOpen: a call approved and run by the session code can no longer be released from the phone", () => {
  const f = fx();
  try {
    const open = f.parked.request(call("deploy g"), { summary: "Bash: deploy g", reason: "x" });
    assert.deepEqual(f.parked.closeOpen(call("deploy g")), [open.nonce]);
    assert.equal(f.seals().length, 0, "its seal is gone");
    f.answer(open.nonce, "approve"); // the late tap: first answer already stands (deny)
    assert.equal(f.parked.consumeNonce(call("deploy g")), null);
    // An approved-but-unspent one is marked spent.
    const ok = f.parked.request(call("deploy h"), { summary: "Bash: deploy h", reason: "x" });
    f.answer(ok.nonce, "approve");
    assert.deepEqual(f.parked.closeOpen(call("deploy h")), [ok.nonce]);
    assert.equal(f.parked.consumeNonce(call("deploy h")), null);
  } finally { f.cleanup(); }
});

test("takeSeal: the approved input comes back once; a foreign or missing seal never invents one", () => {
  const f = fx();
  try {
    const c = { ...call("deploy i"), toolInput: { command: "deploy i", timeout: 5 } };
    const r = f.parked.request(c, { summary: "Bash: deploy i", reason: "x" });
    f.answer(r.nonce, "approve");
    const n = f.parked.consumeNonce(call("deploy i"))!;
    assert.deepEqual(f.parked.takeSeal(n, call("deploy i")), { kind: "input", input: { command: "deploy i", timeout: 5 } });
    assert.deepEqual(f.parked.takeSeal(n, call("deploy i")), { kind: "none" }, "removed on use");
    assert.deepEqual(f.parked.takeSeal("../../etc/passwd", call("x")), { kind: "none" });
  } finally { f.cleanup(); }
});

test("gate: the session code approves and runs the call; the parked twin is closed, so a later phone approve cannot run it again", async () => {
  const { runGate } = await import("./gate.ts");
  const { withBuiltins } = await import("./policy.ts");
  const { SessionApprovalStore } = await import("./session-approval.ts");
  const f = fx();
  try {
    const store = new SessionApprovalStore(f.ledger);
    const policy = withBuiltins({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask", reason: "Deploys production" }] });
    const raw = JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command: "make deploy" }, permission_mode: "auto", tool_use_id: "t" });
    const deps = { policy, ledger: f.ledger, sessionApprovals: store, parked: f.parked };
    const asked = JSON.parse((await runGate(raw, deps)).stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    assert.equal(asked.hookSpecificOutput.permissionDecision, "deny");
    assert.match(asked.hookSpecificOutput.permissionDecisionReason, /parked as request [0-9a-f]{8}/);
    const code = (JSON.parse(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalPending").at(-1)!.payload!) as { code: string }).code;
    assert.equal(store.approvePrompt({ agent: "claude", sessionId: "s1", cwd: "/p", prompt: `onay ${code}` }).status, "approved");
    const ran = JSON.parse((await runGate(raw, deps)).stdout) as { hookSpecificOutput: { permissionDecision: string } };
    assert.equal(ran.hookSpecificOutput.permissionDecision, "allow");
    const req = f.ledger.scanAll().filter((e) => e.eventType === "ApprovalRequested").map((e) => JSON.parse(e.payload!) as { nonce: string }).at(-1)!;
    f.answer(req.nonce, "approve"); // the late tap
    const third = JSON.parse((await runGate(raw, deps)).stdout) as { hookSpecificOutput: { permissionDecision: string } };
    assert.equal(third.hookSpecificOutput.permissionDecision, "deny", "the call does not run a second time");
  } finally { f.cleanup(); }
});
