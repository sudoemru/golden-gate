/**
 * NA-004: a workflow step has a wall-clock limit. Real child processes (node -e), short timeouts;
 * every grandchild a test starts is killed in `finally`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STEP_TIMEOUT_SEC, spawnStepProcess, stepTimeoutSec } from "./runner.ts";
import { DEFAULT_POLICY, type Policy } from "./policy.ts";

const node = (code: string) => [process.execPath, "-e", code];
const run = (code: string, timeoutMs?: number, graceMs = 200) =>
  spawnStepProcess(node(code), "", process.env, 1, 0, undefined, timeoutMs, graceMs);

test("a step that finishes in time is untouched", async () => {
  const r = await run("process.stdout.write('ok')", 5000);
  assert.deepEqual(r, { exitCode: 0, output: "ok" });
});

test("a hung step is terminated, reported as timed out, never as exit 0", async () => {
  const start = Date.now();
  const r = await run("process.stdout.write('started'); setInterval(() => {}, 1000)", 300);
  assert.equal(r.timedOut, true);
  assert.notEqual(r.exitCode, 0);
  assert.match(r.output, /started/, "output so far is kept for the report");
  assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
});

test("a step that ignores SIGTERM is killed after the grace period", async () => {
  const start = Date.now();
  const r = await run("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)", 300, 300);
  assert.equal(r.timedOut, true);
  assert.notEqual(r.exitCode, 0);
  const took = Date.now() - start;
  assert.ok(took >= 550 && took < 3000, `took ${took} ms`);
});

test("a grandchild holding the pipes cannot keep the run waiting", async () => {
  // The child starts a grandchild that inherits stdout, prints its pid, then hangs itself.
  const code = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
    "process.stdout.write('grandchild ' + g.pid + '\\n');",
    "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
  ].join("\n");
  const start = Date.now();
  let pid: number | undefined;
  try {
    const r = await run(code, 300, 200);
    pid = Number(/grandchild (\d+)/.exec(r.output)?.[1]);
    assert.equal(r.timedOut, true);
    assert.notEqual(r.exitCode, 0);
    assert.ok(Date.now() - start < 3000, `took ${Date.now() - start} ms`);
  } finally {
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

test("stepTimeoutSec: policy value in range, anything else falls back to the default", () => {
  const p = (v: unknown): Policy => ({ ...DEFAULT_POLICY, stepTimeoutSec: v as number });
  assert.equal(stepTimeoutSec(DEFAULT_POLICY), DEFAULT_STEP_TIMEOUT_SEC);
  assert.equal(stepTimeoutSec(p(90)), 90);
  assert.equal(stepTimeoutSec(p(90.7)), 90);
  for (const bad of [0, -5, 0.5, 86_401, Number.NaN, Number.POSITIVE_INFINITY, "600", null]) {
    assert.equal(stepTimeoutSec(p(bad)), DEFAULT_STEP_TIMEOUT_SEC, `value ${String(bad)}`);
  }
});
