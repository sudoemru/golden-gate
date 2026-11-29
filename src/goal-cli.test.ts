import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { rmTree } from "./fs.testkit.ts";

test("goal and todo CLI commands create, link, list, and close", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-goal-cli-"));
  const home = join(dir, "home");
  const scope = join(dir, "project");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home, CLAUDE_CODE_SESSION_ID: "cli-session" },
    encoding: "utf8",
  });

  const added = run("goal", "ship it", "--scope", scope);
  assert.equal(added.status, 0, added.stderr);
  assert.equal(added.stdout.trim(), `Goal #1 — active for ${scope}`);

  const todo = run("todo", "finish docs", "--scope", "/other", "--goal", "1");
  assert.equal(todo.status, 0, todo.stderr);
  const todos = run("todo", "--all");
  assert.equal(todos.status, 0, todos.stderr);
  assert.match(todos.stdout, /finish docs → g#1/);

  const goals = run("goal");
  assert.equal(goals.status, 0, goals.stderr);
  assert.match(goals.stdout, /g#1 .*active.*\(stale\).*1 open · 0 done.*ship it/);

  const closed = run("goal", "done", "1");
  assert.equal(closed.status, 0, closed.stderr);
  assert.match(closed.stdout, /Closed goal #1/);
  assert.match(run("goal").stdout, /g#1 .*done/);
  const help = run("help").stdout;
  assert.match(help, /opengate goal \["<what we are working toward>"\]/);
  assert.match(help, /opengate todo \["<what is left>"\].*--goal/);
  rmTree(dir);
});

test("goal link attaches an existing task", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-goal-link-cli-"));
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: join(dir, "home") },
    encoding: "utf8",
  });
  assert.equal(run("goal", "deliver").status, 0);
  assert.equal(run("todo", "existing").status, 0);
  const linked = run("goal", "link", "1", "1");
  assert.equal(linked.status, 0, linked.stderr);
  assert.match(linked.stdout, /Linked t#1 → g#1/);
  assert.match(run("todo", "--all").stdout, /existing → g#1/);
  rmTree(dir);
});
