// gate-latency: remote approver code is loaded on demand (GateDeps.prepareApprovers), never at the cost of a check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runGate } from "./gate.ts";
import type { Approver } from "./approver.ts";
import type { Policy } from "./policy.ts";

const policy: Policy = {
  version: 1, default: "allow",
  rules: [{ tool: "Bash", argMatches: { command: "rm\\s+-rf" }, action: "ask", reason: "Recursive delete" }],
};
const raw = (command: string) => JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command } });
const yes: Approver = { available: () => true, ask: async () => ({ approved: true, via: "telegram", detail: "test" }) };
const decisionOf = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecision as string;

test("prepareApprovers is not called for an allowed call, and once for an ask", async () => {
  let prepared = 0;
  const prepareApprovers = async () => { prepared++; };
  assert.equal(decisionOf(await runGate(raw("ls"), { policy, approver: yes, prepareApprovers })), "allow");
  assert.equal(prepared, 0, "an allowed call must not load approver code");
  assert.equal(decisionOf(await runGate(raw("rm -rf build/"), { policy, approver: yes, prepareApprovers })), "allow");
  assert.equal(prepared, 1);
});

test("an approver module that fails to load never turns an ask into an allow", async () => {
  const prepareApprovers = async () => { throw new Error("cannot load approver-telegram"); };
  let out: { stdout: string } | undefined;
  try {
    out = await runGate(raw("rm -rf build/"), { policy, approver: yes, prepareApprovers });
  } catch {
    return; // a throw out of runGate is a deny in gate-cmd.ts (see entry-parity.test.ts)
  }
  assert.notEqual(decisionOf(out), "allow", "a failed load must not approve");
});
