import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { GoalStore, GOAL_STALE_DAYS, renderGoalDetails } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import { RECEIPT_WINDOW, TaskStore } from "./tasks.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-goal-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  return {
    dir,
    path,
    ledger,
    goals: new GoalStore(ledger),
    tasks: new TaskStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("a fresh database has the current goal schema and keeps the ledger verifiable", () => {
  const f = fixture();
  const version = (f.ledger.database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (f.ledger.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  const taskColumns = (f.ledger.database.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((r) => r.name);
  assert.equal(version, SCHEMA_VERSION);
  assert.ok(tables.includes("goals"));
  assert.ok(tables.includes("goal_sources"));
  assert.ok(tables.includes("goal_close_sources"));
  assert.ok(taskColumns.includes("goal_id"));
  assert.equal(f.ledger.verify().ok, true);

  f.ledger.close();
  const raw = new DatabaseSync(f.path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  raw.close();
  rmTree(f.dir);
});

test("closing a goal stores the closing session tail and renders both receipt groups", () => {
  const f = fixture();
  const opening = f.ledger.append({
    agent: "test", sessionId: "open", eventType: "PostToolUse", toolName: "Read", cwd: "/p",
    payload: { tool_input: { file_path: "/p/open.ts" } },
  });
  const goal = f.goals.add({ content: "ship sk-proj-" + "abcdef1234567890abcdef", scope: "/p", sessionId: "open" });
  const openTask = f.tasks.add({ content: "open task", scope: "/p", sessionId: "open", goalId: goal.id });
  const doneTask = f.tasks.add({ content: "done task", scope: "/p", sessionId: "open", goalId: goal.id });
  f.tasks.close(doneTask.id);
  const closing = [];
  for (let i = 0; i < RECEIPT_WINDOW + 2; i++) {
    closing.push(f.ledger.append({
      agent: "test", sessionId: "close", eventType: "PostToolUse", toolName: "Bash", cwd: "/p",
      payload: { tool_input: { command: `step-${i}` } },
    }));
  }
  assert.equal(f.goals.close(goal.id, "close"), true);
  const stored = f.goals.get(goal.id)!;
  assert.deepEqual(stored.closeSourceEventIds, closing.slice(-RECEIPT_WINDOW).map((event) => event.id));

  const rendered = renderGoalDetails(stored, f.goals.tasksOf(goal.id), f.ledger.scanAll());
  assert.match(rendered, new RegExp(`^g#${goal.id} closed · ${RECEIPT_WINDOW} receipts$`, "m"));
  assert.match(rendered, new RegExp(String.raw`open work.*\[t#${openTask.id}\] open task`, "s"));
  assert.match(rendered, new RegExp(String.raw`done work.*\[t#${doneTask.id}\] done task`, "s"));
  assert.match(rendered, new RegExp(`opening receipts.*#${opening.id}`, "s"));
  assert.match(rendered, /closing receipts/s);
  assert.doesNotMatch(rendered, /abcdef1234567890/);
  f.cleanup();
});

test("goal show on an unknown id exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-goal-cli-"));
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "goal", "show", "999"], {
    encoding: "utf8",
    env: { ...process.env, OPENGATE_HOME: dir, HOME: dir },
  });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /Goal #999 does not exist/);
  rmTree(dir);
});

test("goals carry the session tail and active falls back when the newest goal closes", () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) {
    f.ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  }
  f.ledger.append({ agent: "test", sessionId: "other", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  const first = f.goals.add({ content: "first", scope: "/p", sessionId: "s1" });
  const newest = f.goals.add({ content: "newest", scope: "/p", sessionId: "s1" });
  f.goals.add({ content: "elsewhere", scope: "/other", sessionId: "s1" });

  assert.equal(first.sourceEventIds.length, RECEIPT_WINDOW);
  assert.deepEqual(first.sourceEventIds, [5, 6, 7, 8, 9, 10]);
  assert.equal(f.goals.active("/p")?.id, newest.id);
  assert.equal(f.goals.close(newest.id), true);
  assert.equal(f.goals.active("/p")?.id, first.id);
  assert.equal(f.goals.close(first.id), true);
  assert.equal(f.goals.active("/p"), null);
  assert.equal(f.goals.close(first.id), false);
  f.cleanup();
});

test("a goal links tasks across scopes and tasks can be born linked", () => {
  const f = fixture();
  const goal = f.goals.add({ content: "ship", scope: "/goal", sessionId: "s" });
  const linkedLater = f.tasks.add({ content: "outside", scope: "/other", sessionId: "s" });
  const linkedAtBirth = f.tasks.add({ content: "inside", scope: "/goal", sessionId: "s", goalId: goal.id });
  assert.equal(linkedLater.goalId, null);
  assert.equal(linkedAtBirth.goalId, goal.id);
  assert.equal(f.goals.link(goal.id, linkedLater.id), true);
  assert.deepEqual(f.goals.tasksOf(goal.id).map((task) => [task.id, task.scope, task.goalId]), [
    [linkedLater.id, "/other", goal.id],
    [linkedAtBirth.id, "/goal", goal.id],
  ]);
  f.cleanup();
});

test("goal list derives inactivity, task counts, and last activity from ledger events", () => {
  const f = fixture();
  const now = new Date("2026-09-11T12:00:00.000Z");
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/fresh" }, { ts: "2026-08-01T00:00:00.000Z" });
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/fresh" }, { ts: "2026-09-01T00:00:00.000Z" });
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/stale" }, { ts: "2026-08-20T00:00:00.000Z" });
  const fresh = f.goals.add({ content: "fresh", scope: "/fresh", sessionId: "s" });
  const stale = f.goals.add({ content: "stale", scope: "/stale", sessionId: "s" });
  const open = f.tasks.add({ content: "open", sessionId: "s", goalId: fresh.id });
  const done = f.tasks.add({ content: "done", sessionId: "s", goalId: fresh.id });
  f.tasks.close(done.id);

  assert.equal(GOAL_STALE_DAYS, 14);
  const listed = f.goals.list(f.ledger.scanAll(), undefined, now);
  const freshListed = listed.find((goal) => goal.id === fresh.id)!;
  const staleListed = listed.find((goal) => goal.id === stale.id)!;
  assert.equal(freshListed.stale, false);
  assert.equal(freshListed.open, 1);
  assert.equal(freshListed.done, 1);
  assert.equal(freshListed.lastActivity, "2026-09-01T00:00:00.000Z");
  assert.equal(staleListed.stale, true);
  assert.equal(staleListed.open, 0);
  assert.equal(staleListed.done, 0);
  assert.equal(staleListed.lastActivity, "2026-08-20T00:00:00.000Z");
  assert.equal(f.goals.list(f.ledger.scanAll(), "/fresh", now).length, 1);
  assert.equal(f.tasks.open(f.ledger.scanAll()).find((task) => task.id === open.id)?.goalId, fresh.id);
  f.cleanup();
});
