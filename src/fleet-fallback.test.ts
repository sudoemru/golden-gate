import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";
import { classifyFailure, runPlan, validatePlan, type Plan } from "./fleet-conductor.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "og-fleetfb-"));
  const home = join(root, "home"), bin = join(root, "bin");
  mkdirSync(home, { recursive: true }); mkdirSync(bin, { recursive: true });
  const ledger = new Ledger(join(root, "ledger.db"));
  const script = (name: string, body: string): string => { const p = join(bin, name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
  const policy = loadPolicy({ home });
  const run = (plan: Plan, extra: Partial<Parameters<typeof runPlan>[1]> = {}) => runPlan(plan, { ledger, home, env, policy, cwd: root, sleep: async () => {}, ...extra });
  const types = (t: string) => ledger.scanAll().filter((e) => e.eventType === t).map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  return { root, script, run, types, cleanup: () => { ledger.close(); rmTree(root); } };
}

test("classifyFailure: measured codex text and the usual limit/auth/transient phrases", () => {
  assert.equal(classifyFailure("ERROR: The 'x' model is not supported when using Codex with a ChatGPT account."), "bad-model");
  assert.equal(classifyFailure("There's an issue with the selected model (x). It may not exist or you may not have access to it."), "bad-model");
  assert.equal(classifyFailure("You've hit your usage limit. Try again at 9:14 PM."), "usage-limit");
  assert.equal(classifyFailure("Credit balance is too low"), "usage-limit");
  assert.equal(classifyFailure("429 rate limit exceeded; usage limit reached"), "usage-limit", "a limit that mentions rate limit is still permanent");
  assert.equal(classifyFailure("Not logged in · Please run /login"), "auth");
  assert.equal(classifyFailure("API Error: 529 overloaded_error"), "transient");
  assert.equal(classifyFailure("connect ECONNRESET 1.2.3.4:443"), "transient");
  assert.equal(classifyFailure("tests failed: 3 assertions"), "unknown");
  assert.equal(classifyFailure(""), "unknown");
});

test("a permanent failure is tried once, not retries+1 times", async () => {
  const f = fixture();
  const tool = f.script("badmodel", `echo "ERROR: The 'zz' model is not supported" >&2; exit 1`);
  const st = await f.run({ lanes: { l: { command: [tool] } }, retries: 3, steps: [{ id: "a", lane: "l", prompt: "x" }] });
  assert.equal(st.steps[0]!.status, "failed");
  assert.equal(st.steps[0]!.attempts, 1, "no blind retries");
  assert.match(st.steps[0]!.reason!, /\[bad-model\]/);
  assert.equal(f.types("FleetStepAttempt")[0]!.failure, "bad-model");
  f.cleanup();
});

test("an unclassified failure is still retried as before", async () => {
  const f = fixture();
  const tool = f.script("flaky", `echo "boom" >&2; exit 1`);
  const st = await f.run({ lanes: { l: { command: [tool] } }, retries: 2, steps: [{ id: "a", lane: "l", prompt: "x" }] });
  assert.equal(st.steps[0]!.attempts, 3);
  f.cleanup();
});

test("usage limit on the first lane -> the step runs on its fallback lane, one receipt for the hop", async () => {
  const f = fixture();
  const a = f.script("laneA", `echo "You've hit your usage limit." >&2; exit 1`);
  const b = f.script("laneB", `echo "done by B: $1"; exit 0`);
  const st = await f.run({ lanes: { A: { command: [a] }, B: { command: [b] } }, retries: 2, steps: [{ id: "s", lane: "A", fallback: "B", prompt: "p" }] });
  const s = st.steps[0]!;
  assert.equal(s.status, "done");
  assert.equal(s.lane, "B"); assert.equal(s.requestedLane, "A");
  assert.equal(s.attempts, 2, "1 failed on A + 1 on B");
  assert.deepEqual(s.attemptLog!.map((x) => `${x.outcome}${x.failure ? `:${x.failure}` : ""}`), ["failed:usage-limit", "done"]);
  const fb = f.types("FleetStepFallback");
  assert.equal(fb.length, 1);
  assert.deepEqual([fb[0]!.from, fb[0]!.to, fb[0]!.kind], ["A", "B", "usage-limit"]);
  assert.equal(f.types("FleetStepStarted").length, 1, "one step, one start");
  assert.equal(f.types("FleetStepFinished")[0]!.lane, "B");
  f.cleanup();
});

test("plan-level fallbacks map; unavailable lane falls back instead of being abandoned; no fallback keeps the old abandon", async () => {
  const f = fixture();
  const b = f.script("laneB", `echo ok`);
  const probe = (l: string) => (l === "A" ? { available: false, detail: "logged out" } : { available: true, detail: "ok" });
  const plan: Plan = { lanes: { A: { command: ["/nonexistent/a"] }, B: { command: [b] } }, fallbacks: { A: "B" }, steps: [{ id: "s", lane: "A", prompt: "p" }] };
  const st = await f.run(plan, { probe });
  assert.equal(st.steps[0]!.status, "done", st.steps[0]!.reason);
  assert.equal(st.steps[0]!.lane, "B");
  assert.match(st.steps[0]!.fallbackReason!, /unavailable: logged out/);
  assert.equal(f.types("FleetStepFallback")[0]!.kind, "unavailable");
  const none = await f.run({ lanes: plan.lanes!, steps: [{ id: "s", lane: "A", prompt: "p" }] }, { probe });
  assert.equal(none.steps[0]!.status, "abandoned");
  assert.match(none.steps[0]!.reason!, /lane unavailable/);
  f.cleanup();
});

test("the fallback does not chain, and a failing fallback ends the step failed", async () => {
  const f = fixture();
  const a = f.script("laneA", `echo "Not logged in" >&2; exit 1`);
  const b = f.script("laneB", `echo "Not logged in" >&2; exit 1`);
  const st = await f.run({ lanes: { A: { command: [a] }, B: { command: [b] } }, fallbacks: { A: "B", B: "A" }, steps: [{ id: "s", lane: "A", prompt: "p" }] });
  assert.equal(st.steps[0]!.status, "failed");
  assert.equal(st.steps[0]!.attempts, 2);
  assert.equal(f.types("FleetStepFallback").length, 1);
  f.cleanup();
});

test("validatePlan: fallbacks must name known lanes and not themselves", () => {
  const bad = (p: unknown) => { const r = validatePlan(p); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.match(bad({ fallbacks: { codex: "nope" }, steps: [{ id: "a", lane: "codex", prompt: "x" }] }), /fallbacks/);
  assert.match(bad({ fallbacks: { codex: "codex" }, steps: [{ id: "a", lane: "codex", prompt: "x" }] }), /itself/);
  assert.match(bad({ steps: [{ id: "a", lane: "codex", fallback: "zz", prompt: "x" }] }), /fallback/);
  assert.ok(validatePlan({ fallbacks: { claude: "codex" }, steps: [{ id: "a", lane: "claude", fallback: "omp", prompt: "x" }] }).ok);
});
