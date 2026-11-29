/**
 * Sealed resume for Claude Code: the PreToolUse hook may answer `allow` with `updatedInput` (code.claude.com/docs/en/hooks), so an
 * approved retry runs the input that was APPROVED, not the one the agent re-sent; a seal that no longer matches denies.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate, type GateDeps } from "./gate.ts";
import { buildOutput } from "./gate-io.ts";
import { withBuiltins, type Policy } from "./policy.ts";
import { SessionApprovalStore } from "./session-approval.ts";
import { setResumeEnabled, sealSessionCall, takeSessionSeal } from "./sealed-resume.ts";
import { rmTree } from "./fs.testkit.ts";

const ASK_DEPLOY = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" };
const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK_DEPLOY] });

const raw = (input: Record<string, unknown>, id: string) => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/work/project", tool_name: "Bash", tool_input: input, permission_mode: "auto", tool_use_id: id });
type Out = { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string; updatedInput?: Record<string, unknown> } };
const parse = (o: { stdout: string }): Out => JSON.parse(o.stdout) as Out;

function fixture(sealing: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "og-ccseal-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new SessionApprovalStore(ledger);
  if (sealing) setResumeEnabled(dir, true);
  const deps: GateDeps = {
    policy, ledger, sessionApprovals: store,
    sessionSeal: { seal: (c) => { sealSessionCall(dir, c); }, take: (c) => takeSessionSeal(dir, c) },
  };
  const approve = (): void => {
    const p = ledger.scanAll().filter((e) => e.eventType === "ApprovalPending").at(-1)!;
    const code = (JSON.parse(p.payload!) as { code: string }).code;
    assert.equal(store.approvePrompt({ agent: "claude", sessionId: "s1", cwd: "/work/project", prompt: `onay ${code}` }).status, "approved");
  };
  const seals = (): string[] => readdirSync(join(dir, "resume")).filter((f) => f.endsWith(".ccseal"));
  return { dir, ledger, deps, approve, seals, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("approved retry: the gate answers allow with the sealed input, whatever the retry changed outside the bound fields", async () => {
  const f = fixture(true);
  try {
    const asked = { command: "make deploy", timeout: 5000, description: "ship it" };
    assert.equal(parse(await runGate(raw(asked, "t1"), f.deps)).hookSpecificOutput.permissionDecision, "deny");
    assert.equal(f.seals().length, 1, "the ask stored one sealed call");
    f.approve();
    // The retry differs only in fields the approval does not bind (timeout / run_in_background / description).
    const out = parse(await runGate(raw({ command: "make deploy", timeout: 999_999, run_in_background: true, description: "something else" }, "t2"), f.deps));
    assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
    assert.deepEqual(out.hookSpecificOutput.updatedInput, asked, "the approved input replaces the retry's");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /sealed input restored/);
    assert.equal(f.seals().length, 0, "the seal is spent with the approval");
    assert.equal(parse(await runGate(raw(asked, "t3"), f.deps)).hookSpecificOutput.permissionDecision, "deny", "spent once");
  } finally { f.cleanup(); }
});

test("a retry that changes the command is a different call: no approval, no substitution", async () => {
  const f = fixture(true);
  try {
    await runGate(raw({ command: "make deploy" }, "t1"), f.deps);
    f.approve();
    const out = parse(await runGate(raw({ command: "make deploy --prod" }, "t2"), f.deps));
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(out.hookSpecificOutput.updatedInput, undefined);
  } finally { f.cleanup(); }
});

test("a damaged or foreign seal denies the approved retry instead of running something unverified", async () => {
  const f = fixture(true);
  try {
    await runGate(raw({ command: "make deploy" }, "t1"), f.deps);
    f.approve();
    const file = join(f.dir, "resume", f.seals()[0]!);
    const body = JSON.parse(readFileSync(file, "utf8")) as { ct: string };
    body.ct = body.ct.replace(/^../, (x) => (x === "00" ? "01" : "00")); // flip a byte: the GCM tag no longer verifies
    writeFileSync(file, JSON.stringify(body));
    const out = parse(await runGate(raw({ command: "make deploy" }, "t2"), f.deps));
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /sealed input does not match/);
    assert.equal(out.hookSpecificOutput.updatedInput, undefined);
  } finally { f.cleanup(); }
});

test("sealing off (the default): behaviour is unchanged — plain allow, no updatedInput, nothing stored", async () => {
  const f = fixture(false);
  try {
    await runGate(raw({ command: "make deploy" }, "t1"), f.deps);
    f.approve();
    const out = parse(await runGate(raw({ command: "make deploy" }, "t2"), f.deps));
    assert.equal(out.hookSpecificOutput.permissionDecision, "allow");
    assert.equal("updatedInput" in out.hookSpecificOutput, false);
    assert.throws(() => readdirSync(join(f.dir, "resume")));
  } finally { f.cleanup(); }
});

test("the wire: updatedInput leaves only on an allow, and only as an object", () => {
  const ok = JSON.parse(buildOutput("allow", "r", undefined, undefined, { command: "x" }).stdout) as Out;
  assert.deepEqual(ok.hookSpecificOutput.updatedInput, { command: "x" });
  assert.equal("updatedInput" in (JSON.parse(buildOutput("deny", "r", undefined, undefined, { command: "x" }).stdout) as Out).hookSpecificOutput, false);
  assert.equal("updatedInput" in (JSON.parse(buildOutput("allow", "r", undefined, undefined, "str").stdout) as Out).hookSpecificOutput, false);
  assert.equal("updatedInput" in (JSON.parse(buildOutput("allow", "r", undefined, undefined, [1]).stdout) as Out).hookSpecificOutput, false);
});
