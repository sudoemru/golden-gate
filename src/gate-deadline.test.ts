import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { DecideGuard, GuardTimeout, GuardUnavailable, type GuardFailure, type GuardJob } from "./decide-guard.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY } from "./policy.ts";

/**
 * The guarantee behind rule 1/2: whatever pattern a policy carries, the gate answers inside its own bound.
 * A real `opengate gate` process, a policy rule that backtracks exponentially, a hostile input: the process must
 * exit 2 with a deny and a receipt, long before the harness's 600 s fail-OPEN timeout.
 */
const CLI = join(import.meta.dirname, "cli.ts");

function runGateProcess(home: string, payload: unknown, env: Record<string, string> = {}, cli = CLI) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [cli, "gate"], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 60_000,
    env: hermeticEnv(home, env),
  });
  return { r, ms: performance.now() - t0 };
}

const call = (command: string) => ({ session_id: "deadline", hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command } });

test("a catastrophic policy rule is denied inside the deadline, with a receipt", () => {
  const home = mkdtempSync(join(tmpdir(), "og-deadline-"));
  try {
    // `(a+)+$` against `aaaa…b`: exponential in V8's backtracking engine. A user rule, i.e. a pattern the gate cannot vet.
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "(a" + "+)" + "+$" }, action: "allow", reason: "x" }],
    }));
    const { r, ms } = runGateProcess(home, call("a".repeat(48) + "b"), { OPENGATE_DECIDE_DEADLINE_MS: "1500" });
    assert.equal(r.status, 2, `exit ${r.status}; stderr ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /timed out.*denied to stay closed/);
    // The contract is "far under the harness's 600 s", not "under 8 s on a loaded runner": the deadline plus generous slack.
    assert.ok(ms < 1_500 + 20_000, `took ${Math.round(ms)} ms`);
    const db = new DatabaseSync(join(home, "ledger.db"));
    const row = db.prepare("SELECT payload FROM events WHERE event_type = 'GateDecision' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    db.close();
    const p = JSON.parse(row.payload);
    assert.equal(p.decision, "deny");
    assert.match(p.reason, /timed out/);
    assert.equal(p.timeout.ms, 1500);
  } finally {
    rmTree(home);
  }
});

test("an ordinary call through the same process still gets its ordinary answer", () => {
  const home = mkdtempSync(join(tmpdir(), "og-deadline-"));
  try {
    const ok = runGateProcess(home, call("ls -la"));
    assert.equal(ok.r.status, 0, ok.r.stderr);
    const bad = runGateProcess(home, call("git push origin main --force"));
    assert.equal(bad.r.status, 2);
    assert.doesNotMatch(bad.r.stdout, /timed out/);
  } finally {
    rmTree(home);
  }
});

test("a home policy with a rule of its own (judged in the worker) keeps a built-in deny a deny (audit CRITICAL-1)", () => {
  const home = mkdtempSync(join(tmpdir(), "og-deadline-"));
  try {
    // One harmless custom rule: not ours, so the process judges every call in the decision worker.
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow", rules: [{ tool: "Bash", action: "ask", reason: "custom", argMatches: { command: "^make deploy$" } }],
    }));
    // A generic built-in ask (world-writable) before a hard built-in deny (raw device write). Fragments: data, not a command.
    const command = "chm" + "od 7" + "77 x; " + "d" + "d if=/dev/zero of=/dev/" + "disk0";
    const { r } = runGateProcess(home, call(command));
    assert.equal(r.status, 2, `exit ${r.status}; stderr ${r.stderr}`);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /Raw write to a device/);
    const db = new DatabaseSync(join(home, "ledger.db"));
    const row = db.prepare("SELECT payload FROM events WHERE event_type = 'GateDecision' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    db.close();
    assert.equal(JSON.parse(row.payload).decision, "deny");
  } finally {
    rmTree(home);
  }
});

test("a decision worker that cannot start denies with exit 2 and a receipt naming why", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-deadline-"));
  const workerFile = join(dir, "refuses.mjs");
  writeFileSync(workerFile, "throw new Error('decision module refused to load');\n");
  const ledger = new Ledger(join(dir, "ledger.db"));
  const guard = new DecideGuard({ workerUrl: pathToFileURL(workerFile), inline: false });
  try {
    const out = await runGate(JSON.stringify(call("ls -la")), { guard, policy: DEFAULT_POLICY, ledger });
    assert.equal(out.exitCode, 2);
    const hook = JSON.parse(out.stdout).hookSpecificOutput;
    assert.equal(hook.permissionDecision, "deny");
    assert.match(hook.permissionDecisionReason, /could not be made \(.*refused to load.*\) — denied to stay closed/);
    const receipt = ledger.scanAll().filter((e) => e.eventType === "GateDecision");
    assert.equal(receipt.length, 1);
    const p = JSON.parse(receipt[0]!.payload!);
    assert.equal(p.decision, "deny");
    assert.equal(p.guard.failed, "unavailable");
    assert.match(p.reason, /refused to load/);
    assert.equal(p.summary, "Bash: ls -la");
  } finally {
    await guard.close();
    ledger.close();
    rmTree(dir);
  }
});

/**
 * The guarded steps after the decision: the approval text, the judge's state, the restore point. Each can fail
 * the way a guard fails; a guard that judges in-process except for the named op shows what the gate does then.
 */
function guardFailing(op: GuardJob["op"], failure: GuardFailure): { guard: DecideGuard; close: () => Promise<void> } {
  const real = new DecideGuard({ deadlineMs: 20_000 });
  const fake = { deadlineMs: 20_000, run: (job: GuardJob, ms?: number) => (job.op === op ? Promise.reject(failure) : real.run(job, ms)) };
  return { guard: fake as unknown as DecideGuard, close: () => real.close() };
}

function gateFixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-deadline-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const receipt = () => {
    const rows = ledger.scanAll().filter((e) => e.eventType === "GateDecision");
    assert.equal(rows.length, 1);
    return JSON.parse(rows[0]!.payload!) as Record<string, any>;
  };
  return { dir, ledger, receipt, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const bypass = (command: string) => JSON.stringify({ ...call(command), permission_mode: "bypassPermissions" });

for (const failure of [new GuardTimeout(900, "summary"), new GuardUnavailable("decision worker exited (1)", "summary")]) {
  test(`approval text that cannot be prepared (${failure.name}) denies before any approver is asked, with a receipt`, async () => {
    const f = gateFixture();
    const { guard, close } = guardFailing("summary", failure);
    let asked = 0;
    const approver = { available: () => true, ask: async () => { asked++; return { approved: true, via: "test", detail: "" }; } };
    try {
      // A built-in `ask` in a mode with no harness dialog: the out-of-band approver would be asked with the approval text.
      const out = await runGate(bypass("git push origin main --force"), { guard, policy: DEFAULT_POLICY, ledger: f.ledger, approver });
      assert.equal(out.exitCode, 2);
      assert.equal(asked, 0, "nobody is asked to approve a call whose text could not be shown");
      const p = f.receipt();
      assert.equal(p.decision, "deny");
      assert.match(p.reason, failure instanceof GuardTimeout ? /timed out after 900 ms/ : /could not be made \(decision worker exited \(1\)\)/);
      assert.ok(failure instanceof GuardTimeout ? p.timeout.ms === 900 : p.guard.failed === "unavailable");
    } finally {
      await close();
      f.cleanup();
    }
  });
}

test("a judge state that cannot be prepared skips the judge and leaves the decision as it was", async () => {
  for (const failure of [new GuardTimeout(900, "judgeState"), new GuardUnavailable("decision worker exited (1)", "judgeState")]) {
    const f = gateFixture();
    const { guard, close } = guardFailing("judgeState", failure);
    let asked = 0;
    const judge = { name: "fake", local: true, available: () => true, ask: async () => { asked++; return { ok: false as const, why: "error" as const, ms: 0 }; } };
    try {
      const policy = { ...DEFAULT_POLICY, judge: { provider: "ollama" as const, mode: "enforce" as const } };
      const out = await runGate(JSON.stringify(call("ls -la")), { guard, policy, ledger: f.ledger, judge });
      assert.equal(out.exitCode, 0);
      assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "allow");
      assert.equal(asked, 0);
      const p = f.receipt();
      assert.equal(p.decision, "allow");
      assert.deepEqual(p.judge, { skipped: failure instanceof GuardTimeout ? "timeout" : "unavailable" });
    } finally {
      await close();
      f.cleanup();
    }
  }
});

test("a restore point that cannot be taken in time is skipped and named; the decision stands", async () => {
  for (const failure of [new GuardTimeout(6000, "checkpoint"), new GuardUnavailable("decision worker exited (1)", "checkpoint")]) {
    const f = gateFixture();
    const { guard, close } = guardFailing("checkpoint", failure);
    try {
      const out = await runGate(JSON.stringify(call("ls -la")), { guard, policy: DEFAULT_POLICY, ledger: f.ledger, checkpointHome: f.dir });
      assert.equal(out.exitCode, 0);
      const p = f.receipt();
      assert.equal(p.decision, "allow");
      if (failure instanceof GuardTimeout) assert.deepEqual(p.checkpoint, { skipped: "timed out", kind: "unknown", ms: 6000 });
      else assert.equal(p.checkpoint, undefined);
    } finally {
      await close();
      f.cleanup();
    }
  }
});

/**
 * The compiled package, not the sources: `dist/cli.js` must find `dist/decide-worker.js` (the guard picks the
 * worker's extension from its own URL). Runs after `npm run build`; a missing or pre-guard dist is skipped, not
 * failed, since the suite itself never builds.
 */
const DIST_CLI = join(import.meta.dirname, "..", "dist", "cli.js");
// A dist without the guard module predates it; a dist WITH the guard but without its worker is the failure this catches.
const DIST_GUARD = join(import.meta.dirname, "..", "dist", "decide-guard.js");
const distSkip = !existsSync(DIST_CLI) ? "no dist build (npm run build)" : !existsSync(DIST_GUARD) ? "dist predates the decide guard (npm run build)" : false;

test("the compiled dist denies a catastrophic rule inside the deadline, with its worker found", { skip: distSkip }, () => {
  const home = mkdtempSync(join(tmpdir(), "og-deadline-dist-"));
  try {
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "(a" + "+)" + "+$" }, action: "allow", reason: "x" }],
    }));
    const { r, ms } = runGateProcess(home, call("a".repeat(48) + "b"), { OPENGATE_DECIDE_DEADLINE_MS: "1500" }, DIST_CLI);
    assert.equal(r.status, 2, `exit ${r.status}; stderr ${r.stderr}`);
    // A worker that could not be found would also deny — with "could not be made", not a timeout.
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /timed out after 1500 ms/);
    // The contract is "far under the harness's 600 s", not "under 8 s on a loaded runner": the deadline plus generous slack.
    assert.ok(ms < 1_500 + 20_000, `took ${Math.round(ms)} ms`);
    // And the built-in path, judged inline, still allows an ordinary call.
    const ok = runGateProcess(home, call("ls -la"), {}, DIST_CLI);
    assert.equal(ok.r.status, 0, ok.r.stderr);
    // The compiled worker puts its own built-ins back too (audit CRITICAL-1): a built-in deny stays a deny.
    const dd = runGateProcess(home, call("chm" + "od 7" + "77 x; " + "d" + "d if=/dev/zero of=/dev/" + "disk0"), {}, DIST_CLI);
    assert.equal(dd.r.status, 2, dd.r.stderr);
    assert.match(JSON.parse(dd.r.stdout).hookSpecificOutput.permissionDecisionReason, /Raw write to a device/);
  } finally {
    rmTree(home);
  }
});
