import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { DecideGuard, GuardFailure, GuardTimeout, GuardUnavailable, INLINE_MAX_INPUT_BYTES, clampDeadline, inlineSafe, DECIDE_DEADLINE_MS } from "./decide-guard.ts";
import { DEFAULT_POLICY, decideLayered, withBuiltins, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { builtinMarks, withOwnBuiltins } from "./decide-job.ts";

// A rule whose pattern backtracks exponentially on `aaaa…b`. Built by concatenation so no
// scanner reads this file as carrying a hostile literal.
const CATASTROPHIC: Policy = {
  version: 1,
  default: "allow",
  rules: [{ tool: "Bash", argMatches: { command: "(a" + "+)" + "+$" }, action: "deny", reason: "catastrophic" }],
};
const hostile = { command: "a".repeat(46) + "b" };

const job = (policy: Policy, toolInput: unknown) => ({
  op: "judge" as const, policy, projectPolicy: null, toolName: "Bash", toolInput,
  counters: undefined, agent: "t", cwd: null, nowMs: 0,
});

test("a guarded decision equals the in-process one, in the worker and inline", async () => {
  for (const inline of [false, true]) {
    const guard = new DecideGuard({ deadlineMs: 20_000, inline });
    try {
      for (const command of ["ls -la", "git push origin main --force", "echo hi > /tmp/x"]) {
        const want = decideLayered(DEFAULT_POLICY, null, "Bash", { command }, undefined, "t", undefined, 0);
        const got = await guard.run(job(DEFAULT_POLICY, { command }));
        assert.equal(got.decision.action, want.action, command);
        assert.equal(got.decision.reason, want.reason, command);
      }
      assert.equal(guard.started, inline ? 0 : 1);
    } finally {
      await guard.close();
    }
  }
});

test("an exponentially backtracking rule cannot outlive the deadline", async () => {
  const guard = new DecideGuard({ deadlineMs: 700 });
  try {
    const t0 = performance.now();
    await assert.rejects(guard.run(job(CATASTROPHIC, hostile)), (e: unknown) => e instanceof GuardTimeout);
    const took = performance.now() - t0;
    assert.ok(took < 700 + 20_000, `rejected after ${Math.round(took)} ms`);
  } finally {
    await guard.close();
  }
});

test("after a timeout the next call gets a fresh worker and works", async () => {
  const guard = new DecideGuard({ deadlineMs: 700, inline: false });
  try {
    await assert.rejects(guard.run(job(CATASTROPHIC, hostile)), GuardTimeout);
    // The fresh worker's start is not what the 700 ms bound is about (the hostile job's): give the call room on a loaded host.
    const ok = await guard.run(job(DEFAULT_POLICY, { command: "ls" }), 20_000);
    assert.equal(ok.decision.action, "allow");
    assert.equal(guard.started, 2);
  } finally {
    await guard.close();
  }
});

/** A throwaway worker module: `throw` on load, or exit as soon as it is handed a job. */
function brokenWorker(kind: "throws-on-load" | "exits-on-job"): { url: URL; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "og-guard-"));
  const file = join(dir, `${kind}.mjs`);
  writeFileSync(file, kind === "throws-on-load"
    ? "throw new Error('worker module refused to load');\n"
    : "import { parentPort } from 'node:worker_threads';\nparentPort.on('message', () => process.exit(7));\n");
  return { url: pathToFileURL(file), cleanup: () => rmTree(dir) };
}

test("a worker that throws on load is a GuardUnavailable at once, never a wait for the deadline", async () => {
  const w = brokenWorker("throws-on-load");
  // A deadline far above the bound below: answering under it means the load failure answered, not the clock.
  const guard = new DecideGuard({ deadlineMs: 120_000, workerUrl: w.url, inline: false });
  try {
    const t0 = performance.now();
    await assert.rejects(guard.run(job(DEFAULT_POLICY, { command: "ls" })), (e: unknown) =>
      e instanceof GuardUnavailable && e instanceof GuardFailure && /refused to load/.test(e.message) && /denied to stay closed/.test(e.denial));
    assert.ok(performance.now() - t0 < 20_000);
    // Every later job fails the same way (a fresh worker each time), and closed — never a hang, never an allow.
    await assert.rejects(guard.run(job(DEFAULT_POLICY, { command: "ls" })), GuardUnavailable);
  } finally {
    await guard.close();
    w.cleanup();
  }
});

test("a worker that dies mid-job is a GuardUnavailable naming its exit", async () => {
  const w = brokenWorker("exits-on-job");
  const guard = new DecideGuard({ deadlineMs: 20_000, workerUrl: w.url, inline: false });
  try {
    await assert.rejects(guard.run(job(DEFAULT_POLICY, { command: "ls" })), (e: unknown) => e instanceof GuardUnavailable && /exited \(7\)/.test(e.why));
  } finally {
    await guard.close();
    w.cleanup();
  }
});

test("a job that cannot be handed to the worker is a GuardUnavailable, and the worker stays usable", async () => {
  const guard = new DecideGuard({ deadlineMs: 20_000, inline: false });
  try {
    await assert.rejects(guard.run(job(DEFAULT_POLICY, { command: "ls", notCloneable: () => 1 })), (e: unknown) => e instanceof GuardUnavailable && /could not be handed/.test(e.why));
    const ok = await guard.run(job(DEFAULT_POLICY, { command: "ls" }));
    assert.equal(ok.decision.action, "allow");
  } finally {
    await guard.close();
  }
});

// todo #111: a job queued behind one that timed out never ran on that worker; it used to be denied with it
// ("another decision on it timed out"). It is handed to a fresh worker under a fresh deadline instead.
test("a job queued behind one that timed out is judged on a fresh worker, not denied with it (todo #111)", async () => {
  const guard = new DecideGuard({ deadlineMs: 20_000, inline: false });
  try {
    const hostileRun = guard.run(job(CATASTROPHIC, hostile), 700);
    const queued = guard.run(job(DEFAULT_POLICY, { command: "ls" }), 15_000);
    await assert.rejects(hostileRun, GuardTimeout);
    const judged = await queued;
    assert.equal(judged.decision.action, "allow");
    assert.equal(guard.started, 2);
    const ok = await guard.run(job(DEFAULT_POLICY, { command: "ls" }));
    assert.equal(ok.decision.action, "allow");
  } finally {
    await guard.close();
  }
});

test("a handed-on job gets a fresh deadline: the time it lost queued behind a timeout is not charged to it (todo #111)", async () => {
  const guard = new DecideGuard({ deadlineMs: 20_000, inline: false });
  try {
    // Submitted together: with its first deadline still running, the queued job would have ~50 ms left when the hostile
    // one is abandoned, less than a worker takes to start. The deadlines are long (3 s / 3.05 s) so the fresh one is
    // not tighter than a worker start on a loaded host (750 ms failed there) while the old charge-it-the-wait
    // behaviour still leaves it ~50 ms and fails.
    const hostileRun = guard.run(job(CATASTROPHIC, hostile), 3_000);
    const queued = guard.run(job(DEFAULT_POLICY, { command: "ls" }), 3_050);
    await assert.rejects(hostileRun, GuardTimeout);
    assert.equal((await queued).decision.action, "allow");
  } finally {
    await guard.close();
  }
});

test("jobs queued behind a timeout are handed on in order, and a hostile one among them still times out", async () => {
  const guard = new DecideGuard({ deadlineMs: 20_000, inline: false });
  try {
    const first = guard.run(job(CATASTROPHIC, hostile), 700);
    const second = guard.run(job(CATASTROPHIC, hostile), 700);
    const third = guard.run(job(DEFAULT_POLICY, { command: "ls" }), 5_000);
    await assert.rejects(first, GuardTimeout);
    await assert.rejects(second, GuardTimeout);
    assert.equal((await third).decision.action, "allow");
    assert.equal(guard.started, 3);
  } finally {
    await guard.close();
  }
});

test("only our own patterns on a small input run inline; anyone else's pattern or a large input goes to the worker", () => {
  const withPattern = DEFAULT_POLICY.rules.find((r) => r.argMatches && Object.keys(r.argMatches).length)!;
  const [field, pattern] = Object.entries(withPattern.argMatches!)[0]!;
  const exactCopy = JSON.parse(JSON.stringify(withPattern)) as Policy["rules"][number];
  const olderCopy = { ...exactCopy, argMatches: { ...exactCopy.argMatches, [field]: `${pattern}|older` } };
  const file = (rules: Policy["rules"], extra: Partial<Policy> = {}): Policy => withBuiltins({ version: 1, default: "allow", rules, ...extra });
  const userRegex = { tool: "Bash", argMatches: { command: "^make\\b" }, action: "allow" as const };
  const small = { command: "ls -la" };

  assert.equal(inlineSafe(job(DEFAULT_POLICY, small)), true, "the built-ins as shipped");
  assert.equal(inlineSafe(job(file([exactCopy]), small)), true, "a byte-identical copy in a policy file is today's built-in");
  assert.equal(inlineSafe(job(file([{ tool: "mcp:x.y", action: "deny" }]), small)), true, "a user rule with no pattern");
  assert.equal(inlineSafe(job(file([olderCopy]), small)), false, "a copy frozen from an older version");
  assert.equal(inlineSafe(job(file([userRegex]), small)), false, "a user rule with a pattern");
  assert.equal(inlineSafe(job(file([{ tool: "Write", fileMatches: { file_path: "x" }, action: "ask" }]), small)), false, "a user file-content pattern");
  assert.equal(inlineSafe(job(file([{ tool: "Bash", action: "route", rewrite: { field: "command", pattern: "a", replacement: "b" } }]), small)), false, "a user rewrite pattern");
  assert.equal(inlineSafe(job(file([], { timedAllows: [{ ...userRegex, expires: "2099-01-01T00:00:00Z" }] }), small)), false, "a timed allow");
  assert.equal(inlineSafe({ ...job(DEFAULT_POLICY, small), projectPolicy: { version: 1, default: "allow", rules: [userRegex] } }), false, "a project rule with a pattern");
  assert.equal(inlineSafe(job(DEFAULT_POLICY, { command: "x".repeat(INLINE_MAX_INPUT_BYTES) })), false, "over the size cap");
  assert.equal(inlineSafe(job(DEFAULT_POLICY, { command: "x".repeat(INLINE_MAX_INPUT_BYTES - 20) })), true, "just under it");

  const summary = (rule: Policy["rules"][number] | null) => ({ op: "summary" as const, toolName: "Bash", toolInput: small, rule });
  assert.equal(inlineSafe(summary(null)), true);
  assert.equal(inlineSafe(summary(withPattern)), true);
  assert.equal(inlineSafe(summary(exactCopy)), true);
  assert.equal(inlineSafe(summary(userRegex)), false, "the approval text locates the user's pattern");
  assert.equal(inlineSafe({ op: "judgeState", toolName: "Bash", toolInput: small }), true);
  assert.equal(inlineSafe({ op: "checkpoint", command: "x".repeat(INLINE_MAX_INPUT_BYTES + 1), cwd: null, home: "/h" }), false);
});

test("a guard starts no worker until a job needs one", async () => {
  const guard = new DecideGuard({ deadlineMs: 20_000 });
  try {
    const inline = await guard.run(job(DEFAULT_POLICY, { command: "ls" }));
    assert.equal(inline.decision.action, "allow");
    assert.equal(guard.started, 0);
    const user: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^ls\\b" }, action: "deny", reason: "user deny" }] };
    const worker = await guard.run(job(user, { command: "ls" }));
    assert.equal(worker.decision.action, "deny");
    assert.equal(guard.started, 1);
  } finally {
    await guard.close();
  }
});

test("built-ins cross to the worker by position: restored to the worker's own objects, and a mark that does not fit refuses", () => {
  const userRule = { tool: "Bash", argMatches: { command: "^make\\b" }, action: "ask" as const };
  const policy = withBuiltins({ version: 1, default: "allow", rules: [userRule] });
  const sent = job(policy, { command: "ls" });
  const marks = builtinMarks(sent);
  assert.deepEqual(marks.policy!.rules!.slice(0, 1), [-1], "an operator rule is not a built-in");
  assert.equal(marks.policy!.rules!.filter((k) => k >= 0).length, DEFAULT_POLICY.rules.length);
  const clone = structuredClone(sent);
  assert.ok(clone.policy.rules.every((r) => !DEFAULT_POLICY.rules.includes(r)), "a clone holds no built-in object");
  const back = withOwnBuiltins(clone, marks);
  assert.ok(back.op === "judge");
  assert.deepEqual(back.policy.rules.slice(1), DEFAULT_POLICY.rules);
  assert.ok(back.policy.rules.slice(1).every((r, i) => r === DEFAULT_POLICY.rules[i]), "the worker's own built-in objects");
  assert.notEqual(back.policy.rules[0], userRule, "an operator rule stays the clone");
  // A clone that is not the marked built-in byte for byte: refuse (the guard turns that into a deny).
  clone.policy.rules[1] = { ...clone.policy.rules[1]!, reason: "not the shipped one" };
  assert.throws(() => withOwnBuiltins(clone, marks), /is not built-in rule #0 on the decision worker/);
  assert.throws(() => withOwnBuiltins(clone, { policy: { rules: [0] } }), /do not fit/);
});

test("the deadline can be shortened from the environment but never lengthened", () => {
  assert.equal(clampDeadline(undefined), DECIDE_DEADLINE_MS);
  assert.equal(clampDeadline("1500"), 1500);
  assert.equal(clampDeadline("999999999"), DECIDE_DEADLINE_MS);
  assert.equal(clampDeadline("0"), DECIDE_DEADLINE_MS);
  assert.equal(clampDeadline("nope"), DECIDE_DEADLINE_MS);
  assert.equal(clampDeadline("5"), 100, "floor keeps a typo from denying everything");
});

// PR-5: the process entry may start the worker while the gate's modules load; the guard adopts it.
const WORKER_URL = new URL("./decide-worker.ts", import.meta.url);
function prestart(url: URL = WORKER_URL) {
  const worker = new Worker(url);
  let dead = false;
  worker.on("error", () => { dead = true; });
  worker.on("exit", () => { dead = true; });
  worker.unref();
  return { worker, dead: () => dead };
}
const USER_RULE: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^ls\\b" }, action: "deny", reason: "user deny" }] };

test("a prestarted worker is adopted: the job runs on it, no second worker starts, and a timeout still gets a fresh one", async () => {
  const pre = prestart();
  const guard = new DecideGuard({ deadlineMs: 20_000, prestarted: pre });
  try {
    assert.equal(guard.used, false, "adopting is not using");
    const r = await guard.run(job(USER_RULE, { command: "ls" }));
    assert.equal(r.decision.action, "deny");
    assert.equal(guard.started, 1, "the adopted worker is the only one");
    assert.equal(guard.used, true);
    // The deadline holds on an adopted worker exactly as on the guard's own.
    await assert.rejects(guard.run(job(CATASTROPHIC, hostile), 300), (e: unknown) => e instanceof GuardTimeout);
    assert.equal((await guard.run(job(USER_RULE, { command: "pwd" }))).decision.action, "allow");
    assert.equal(guard.started, 2);
  } finally {
    await guard.close();
  }
});

test("a prestarted worker that already died is not adopted; the guard starts its own and answers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-prestart-"));
  try {
    const broken = join(dir, "broken-worker.mjs");
    writeFileSync(broken, "throw new Error('cannot load');\n");
    const pre = prestart(pathToFileURL(broken));
    // The worker is unref'd (it must never keep the gate alive); this test awaits its exit, so it holds a ref meanwhile
    // (node 22 ends the test with "event loop already resolved" when the awaited promise rests on an unref'd handle only).
    pre.worker.ref();
    await new Promise<void>((resolve) => { pre.worker.once("exit", () => resolve()); });
    assert.equal(pre.dead(), true);
    const guard = new DecideGuard({ deadlineMs: 20_000, prestarted: pre });
    try {
      assert.equal(guard.started, 0);
      assert.equal((await guard.run(job(USER_RULE, { command: "ls" }))).decision.action, "deny");
      assert.equal(guard.started, 1);
    } finally { await guard.close(); }
  } finally { rmTree(dir); }
});

test("a prestarted worker that dies AFTER it was adopted fails the job closed at once (GuardUnavailable), never a hang", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-prestart-late-"));
  try {
    // Loads, then dies when it is handed the first job.
    const dying = join(dir, "dying-worker.mjs");
    writeFileSync(dying, "import { parentPort } from 'node:worker_threads';\nparentPort.on('message', () => { process.exit(3); });\n");
    const pre = prestart(pathToFileURL(dying));
    const guard = new DecideGuard({ deadlineMs: 20_000, prestarted: pre });
    try {
      const t0 = performance.now();
      await assert.rejects(guard.run(job(USER_RULE, { command: "ls" })), (e: unknown) => e instanceof GuardUnavailable);
      assert.ok(performance.now() - t0 < 5_000, "well inside the deadline");
    } finally { await guard.close(); }
  } finally { rmTree(dir); }
});

test("an inline-safe job never touches the prestarted worker, and says the worker was not used", async () => {
  const pre = prestart();
  const guard = new DecideGuard({ deadlineMs: 20_000, prestarted: pre });
  try {
    assert.equal((await guard.run(job(DEFAULT_POLICY, { command: "ls" }))).decision.action, "allow");
    assert.equal(guard.used, false, "the next call is told not to prestart");
  } finally { await guard.close(); }
});
