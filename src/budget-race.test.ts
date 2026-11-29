/**
 * S-399: a `when` budget (e.g. deny once a session has made more than N calls) was a check-then-act
 * race. The gate counted completed calls only, never its own allows, so every call of a parallel batch
 * saw the same count. Measured 15.10: with room for 2 more calls, 6 concurrent gates allowed all 6, and
 * 3 more after them, one by one, were allowed too. Now the gate counts and reserves in one ledger
 * transaction when a counter rule exists, and gives the reservation back when the call is not allowed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { rmTree } from "./fs.testkit.ts";

const CLI = join(import.meta.dirname, "cli.ts");

function gate(home: string): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, "gate"], { env: { ...process.env, HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" } });
    let out = "";
    let err = "";
    c.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    c.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    // A reservation that failed under load is fail-closed (ADR-013): reported as "degraded", whatever the headless verdict.
    c.on("close", (code) => resolve(/counters unavailable/.test(out + err) ? "degraded" : process.env.BR_DEBUG && code !== 2 && code !== 0 ? `ERR${code}:${err}` : code === 2 ? "deny" : (/"permissionDecision":"(\w+)"/.exec(out)?.[1] ?? "allow")));
    c.stdin.end(JSON.stringify({ session_id: "budget", hook_event_name: "PreToolUse", cwd: "/p", permission_mode: "default", tool_name: "Bash", tool_input: { command: "echo hi" } }));
  });
}

/**
 * One scenario in a fresh home: 2 calls, a parallel batch of 6, one more. Returns the batch verdicts and the last one.
 * A reservation that fails on a saturated host answers ask (fail-closed, ADR-013), never an extra allow.
 */
async function scenario(): Promise<{ batch: string[]; last: string }> {
  const home = mkdtempSync(join(tmpdir(), "og-budget-race-"));
  try {
    // Deny once more than 3 calls have been made: calls 1–4 run, the 5th is refused.
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "*", when: { calls_this_session: ">3" }, action: "deny", reason: "budget: 4 calls" }] }));
    assert.equal(await gate(home), "allow");
    assert.equal(await gate(home), "allow");
    const batch = await Promise.all(Array.from({ length: 6 }, () => gate(home)));
    return { batch, last: await gate(home) };
  } finally { rmTree(home); }
}

test("a session budget holds under a parallel batch of calls", { timeout: 300_000 }, async () => {
  // Strict, no re-run. The S-399 bug let ALL 6 through. A gate whose counter reservation fails (ledger busy past its
  // busy_timeout) is fail-CLOSED (ADR-013): it answers ask, never allow — so load can only turn an allow into an
  // ask, and an EXTRA allow is always a real failure. The injected-failure case is gate.test.ts.
  const { batch, last } = await scenario();
  const allows = batch.filter((v) => v === "allow").length;
  const degraded = batch.some((v) => v === "degraded") || last === "degraded";
  const msg = `${batch.join(" ")} then ${last}`;
  assert.ok(allows <= 2, `budget exceeded: ${msg}`);
  assert.notEqual(last, "allow", `the call after the batch was allowed: ${msg}`);
  if (!degraded) assert.equal(allows, 2, `want exactly 2 allows: ${msg}`);
});
