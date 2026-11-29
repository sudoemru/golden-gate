import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import { RECEIPT_WINDOW } from "./tasks.ts";
import { TaskStore } from "./tasks.ts";
import { MemoryStore } from "./memory.ts";
import { GoalStore } from "./goals.ts";
import { ReportStore } from "./reports.ts";
import {
  WorkflowStore, parsePlan, planWorkflow, renderWorkflow, renderWorkflowWhy,
  type PlanStep,
} from "./workflow.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-workflow-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  return {
    dir, path, ledger,
    workflows: new WorkflowStore(ledger),
    tasks: new TaskStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

// ── schema ───────────────────────────────────────────────────────────────────

test("a fresh database has the v17 workflow schema and stays verifiable", () => {
  const f = fixture();
  const version = (f.ledger.database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (f.ledger.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
  assert.equal(version, SCHEMA_VERSION);
  assert.ok(SCHEMA_VERSION >= 16, "the workflow tables arrived in v16; later versions keep them");
  for (const t of ["workflows", "workflow_steps", "workflow_templates", "workflow_sources", "template_sources"]) {
    assert.ok(tables.includes(t), `missing table ${t}`);
  }
  assert.equal(f.ledger.verify().ok, true);

  f.ledger.close();
  const raw = new DatabaseSync(f.path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  raw.close();
  rmTree(f.dir);
});

// ── start ────────────────────────────────────────────────────────────────────

test("start rejects a workflow with no steps", () => {
  const f = fixture();
  assert.throws(() => f.workflows.start({ name: "empty", steps: [], sessionId: "s" }), /at least one step/);
  f.cleanup();
});

test("start rejects an unknown kind or lane", () => {
  const f = fixture();
  assert.throws(() => f.workflows.start({ name: "x", steps: [{ kind: "bogus" as never, title: "t" }], sessionId: "s" }));
  assert.throws(() => f.workflows.start({ name: "x", steps: [{ kind: "research", title: "t", lane: "bogus" as never }], sessionId: "s" }));
  f.cleanup();
});

test("start creates a running workflow with pending steps and carries the session tail as its receipt", () => {
  const f = fixture();
  for (let i = 0; i < RECEIPT_WINDOW + 2; i++) {
    f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  }
  const wf = f.workflows.start({
    name: "ship it",
    steps: [{ kind: "research", title: "look" }, { kind: "change", title: "edit", lane: "codex" }],
    sessionId: "s",
  });
  assert.equal(wf.status, "running");
  assert.equal(wf.steps.length, 2);
  assert.deepEqual(wf.steps.map((s) => s.status), ["pending", "pending"]);
  assert.equal(wf.sourceEventIds.length, RECEIPT_WINDOW);
  assert.equal(f.workflows.get(wf.id)?.name, "ship it");
  f.cleanup();
});

test("a plan-sourced workflow starts pending, never running — recorded, not run", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "plan", steps: [{ kind: "research", title: "x" }], sessionId: "s", source: "plan" });
  assert.equal(wf.status, "pending");
  assert.equal(f.workflows.get(wf.id)?.status, "pending");
  f.cleanup();
});

// ── stepAdvance + event linkage ─────────────────────────────────────────────

test("step done attaches the latest ledger event carrying this workflow_id/step", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "a" }, { kind: "prepare", title: "b" }], sessionId: "s" });
  const e1 = f.ledger.append({ agent: "test", sessionId: "s", eventType: "PreToolUse", toolName: "Bash", payload: { workflow_id: wf.id, step: 1 } });
  const e2 = f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { workflow_id: wf.id, step: 1 } });
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { workflow_id: wf.id, step: 2 } });

  const events = f.ledger.scanAll();
  assert.equal(f.workflows.stepAdvance(wf.id, 1, "done", events), true);
  const after = f.workflows.get(wf.id)!;
  assert.equal(after.steps[0]!.status, "done");
  assert.equal(after.steps[0]!.eventId, e2.id);
  assert.notEqual(after.steps[0]!.eventId, e1.id);
  assert.equal(after.status, "running");
  f.cleanup();
});

test("the last step done closes the whole workflow", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "a" }], sessionId: "s" });
  assert.equal(f.workflows.stepAdvance(wf.id, 1, "done", []), true);
  assert.equal(f.workflows.get(wf.id)!.status, "done");
  f.cleanup();
});

test("stepAdvance returns false for an unknown workflow or step index", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "a" }], sessionId: "s" });
  assert.equal(f.workflows.stepAdvance(999, 1, "done", []), false);
  assert.equal(f.workflows.stepAdvance(wf.id, 99, "done", []), false);
  f.cleanup();
});

// ── deny → denied/stopped, resume, why ──────────────────────────────────────

test("a deny event stops the workflow, resume brings it back and picks up at the same step, and why lists every step's receipt", () => {
  const f = fixture();
  const wf = f.workflows.start({
    name: "3-step",
    steps: [{ kind: "research", title: "one" }, { kind: "change", title: "two" }, { kind: "prepare", title: "three" }],
    sessionId: "s",
  });

  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { workflow_id: wf.id, step: 1 } });
  assert.equal(f.workflows.stepAdvance(wf.id, 1, "done", f.ledger.scanAll()), true);

  // Step 2: the gate said no. This is the GateDecision shape gate.ts writes,
  // linked the same way any other event is (see "Bilinçli sınırlar" in the plan doc).
  f.ledger.append({
    agent: "opengate", sessionId: "s", eventType: "GateDecision", toolName: "Bash",
    payload: { workflow_id: wf.id, step: 2, decision: "deny", policy_action: "deny" },
  });

  const status = f.workflows.status(wf.id, f.ledger.scanAll())!;
  assert.equal(status.steps[1]!.status, "denied");
  assert.equal(status.status, "stopped");

  const resumed = f.workflows.resume(wf.id, f.ledger.scanAll())!;
  assert.equal(resumed.status, "running");
  const firstPending = resumed.steps.find((s) => s.status !== "done" && s.status !== "skipped");
  assert.equal(firstPending?.idx, 2);

  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Edit", payload: { workflow_id: wf.id, step: 3 } });
  assert.equal(f.workflows.stepAdvance(wf.id, 3, "done", f.ledger.scanAll()), true);

  const final = f.workflows.get(wf.id)!;
  const rendered = renderWorkflowWhy(final, f.ledger.scanAll());
  assert.match(rendered, /~3 receipt\(s\)/);
  assert.match(rendered, /denied/);
  f.cleanup();
});

test("only a pending step can become denied — a step already marked done keeps its status", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "a" }], sessionId: "s" });
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", payload: { workflow_id: wf.id, step: 1 } });
  f.workflows.stepAdvance(wf.id, 1, "done", f.ledger.scanAll());
  f.ledger.append({ agent: "opengate", sessionId: "s", eventType: "GateDecision", payload: { workflow_id: wf.id, step: 1, decision: "deny" } });
  const status = f.workflows.status(wf.id, f.ledger.scanAll())!;
  assert.equal(status.steps[0]!.status, "done");
  // This workflow's only step was already done, so the workflow itself is
  // done too — the deny event must not knock a finished workflow backwards.
  assert.equal(status.status, "done");
  f.cleanup();
});

// ── templates ────────────────────────────────────────────────────────────────

test("template save copies a workflow's steps, receipts the session tail, and records a ledger event", () => {
  const f = fixture();
  const wf = f.workflows.start({
    name: "src",
    steps: [{ kind: "research", title: "read {file}" }, { kind: "change", title: "fix {file}", lane: "codex" }],
    sessionId: "s",
  });
  const before = f.ledger.scanAll().length;
  const tmpl = f.workflows.templateSave(f.ledger, "fix-file", wf.id, "s");
  assert.equal(tmpl.name, "fix-file");
  assert.equal(tmpl.steps.length, 2);
  assert.equal(tmpl.steps[0]!.title, "read {file}");

  const events = f.ledger.scanAll();
  assert.equal(events.length, before + 1);
  const saved = events.at(-1)!;
  assert.equal(saved.eventType, "WorkflowTemplateSaved");

  const got = f.workflows.templateGet("fix-file");
  assert.equal(got?.steps.length, 2);
  f.cleanup();
});

test("template apply substitutes {placeholder} params and starts a new source:'template' workflow", () => {
  const f = fixture();
  const src = f.workflows.start({ name: "src", steps: [{ kind: "research", title: "read {file}" }], sessionId: "s" });
  f.workflows.templateSave(f.ledger, "read-file", src.id, "s");

  const applied = f.workflows.templateApply("read-file", { file: "src/cli.ts" }, "s2");
  assert.equal(applied.source, "template");
  assert.equal(applied.templateName, "read-file");
  assert.equal(applied.steps[0]!.title, "read src/cli.ts");
  f.cleanup();
});

test("template apply on an unknown name throws", () => {
  const f = fixture();
  assert.throws(() => f.workflows.templateApply("nope", {}, "s"), /no template named/);
  f.cleanup();
});

// ── planWorkflow (pure, injectable model) ───────────────────────────────────

function contextDeps(f: ReturnType<typeof fixture>) {
  return {
    store: new MemoryStore(f.ledger),
    tasks: f.tasks,
    goals: new GoalStore(f.ledger),
    reports: new ReportStore(f.ledger),
    events: f.ledger.scanAll(),
    db: f.ledger.database,
  };
}

test("parsePlan rejects unknown kind/lane but keeps the rest, and flags 'change' steps", () => {
  const raw = JSON.stringify([
    { kind: "research", title: "look around", lane: "codex", depends: [], todo_id: 1 },
    { kind: "bogus", title: "??", lane: "codex", depends: [], todo_id: 1 },
    { kind: "change", title: "edit it", lane: "manual", depends: [1], todo_id: 2 },
    { kind: "research", title: "x", lane: "bogus-lane", depends: [], todo_id: 1 },
    { kind: "research", title: "x", lane: "codex", depends: [], todo_id: 999 },
  ]);
  const result = parsePlan(raw, new Set([1, 2]));
  assert.equal(result.steps.length, 2);
  assert.equal(result.rejected.length, 3);
  const change = result.steps.find((s) => s.kind === "change")!;
  assert.equal(change.flagged, true);
  const research = result.steps.find((s) => s.kind === "research")!;
  assert.equal(research.flagged, false);
});

test("parsePlan throws on unreadable JSON rather than silently returning nothing", () => {
  assert.throws(() => parsePlan("not json at all", new Set([1])), /not a JSON array/);
});

test("planWorkflow saves a valid plan as a pending, unrun workflow", async () => {
  const f = fixture();
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  const todo = f.tasks.add({ content: "fix the thing", scope: "/p", sessionId: "s" });

  const model = async (_system: string, _user: string): Promise<string> => JSON.stringify([
    { kind: "research", title: "look at it", lane: "codex", depends: [], todo_id: todo.id },
    { kind: "change", title: "fix it", lane: "manual", depends: [1], todo_id: todo.id },
  ]);

  const result = await planWorkflow(f.workflows, contextDeps(f), [{ id: todo.id, content: todo.content, scope: todo.scope }], model, "s");
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("unreachable");
  assert.equal(result.workflow.source, "plan");
  assert.equal(result.workflow.status, "pending");
  assert.equal(result.workflow.steps.length, 2);
  assert.equal(result.rejected.length, 0);

  const stored = f.workflows.all();
  assert.equal(stored.length, 1);
  f.cleanup();
});

test("planWorkflow writes nothing when the model's reply is not JSON", async () => {
  const f = fixture();
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/p" });
  const todo = f.tasks.add({ content: "x", scope: "/p", sessionId: "s" });
  const model = async (): Promise<string> => "sure, here's your plan in prose, not JSON";

  const result = await planWorkflow(f.workflows, contextDeps(f), [{ id: todo.id, content: todo.content, scope: todo.scope }], model, "s");
  assert.equal(result.ok, false);
  assert.equal(f.workflows.all().length, 0);
  f.cleanup();
});

test("planWorkflow writes nothing when every step is rejected", async () => {
  const f = fixture();
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/p" });
  const todo = f.tasks.add({ content: "x", scope: "/p", sessionId: "s" });
  const model = async (): Promise<string> => JSON.stringify([{ kind: "bogus", title: "x", lane: "codex", depends: [], todo_id: todo.id }]);

  const result = await planWorkflow(f.workflows, contextDeps(f), [{ id: todo.id, content: todo.content, scope: todo.scope }], model, "s");
  assert.equal(result.ok, false);
  assert.equal(f.workflows.all().length, 0);
  f.cleanup();
});

test("planWorkflow calls the injected model exactly once — its only call surface, never the network", async () => {
  const f = fixture();
  f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", cwd: "/p" });
  const todo = f.tasks.add({ content: "x", scope: "/p", sessionId: "s" });
  let calls = 0;
  const model = async (): Promise<string> => { calls++; return JSON.stringify([{ kind: "research", title: "x", lane: "codex", depends: [], todo_id: todo.id }]); };
  await planWorkflow(f.workflows, contextDeps(f), [{ id: todo.id, content: todo.content, scope: todo.scope }], model, "s");
  assert.equal(calls, 1);
  f.cleanup();
});

// ── stop / setStepReport (P3, runner.ts) ────────────────────────────────────

test("stop moves a running workflow to stopped, and resume brings it back", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "look" }], sessionId: "s" });
  assert.equal(f.workflows.stop(wf.id)!.status, "stopped");
  assert.equal(f.workflows.get(wf.id)!.status, "stopped");
  assert.equal(f.workflows.resume(wf.id, [])!.status, "running");
  f.cleanup();
});

test("stop on a done workflow is a no-op, and stop on an unknown id returns null", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "look" }], sessionId: "s" });
  f.workflows.stepAdvance(wf.id, 1, "done", []);
  assert.equal(f.workflows.get(wf.id)!.status, "done");
  assert.equal(f.workflows.stop(wf.id)!.status, "done");
  assert.equal(f.workflows.stop(999999), null);
  f.cleanup();
});

test("setStepReport records a path without touching status", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "look" }], sessionId: "s" });
  f.workflows.setStepReport(wf.id, 1, "/tmp/report.md");
  const got = f.workflows.get(wf.id)!;
  assert.equal(got.steps[0]!.reportPath, "/tmp/report.md");
  assert.equal(got.steps[0]!.status, "pending");
  f.cleanup();
});

// ── rendering ────────────────────────────────────────────────────────────────

// ── CLI ──────────────────────────────────────────────────────────────────────

test("workflow start prints the id and an export hint (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-workflow-cli-"));
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cli.ts"), "workflow", "start", "ship it", "--step", "research:look around"],
    { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir } },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /w#1 ship it — running/);
  assert.match(result.stdout, /export OPENGATE_WORKFLOW=1/);
  rmTree(dir);
});

test("workflow status on an unknown id exits 1 (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-workflow-cli-"));
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cli.ts"), "workflow", "status", "999"],
    { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir } },
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /Workflow #999 does not exist/);
  rmTree(dir);
});

test("todo --plan with no open todos reports that and exits 0 (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-workflow-cli-"));
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "cli.ts"), "todo", "--plan"],
    { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir } },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Nothing to plan/);
  rmTree(dir);
});

test("renderWorkflow reports name, status and step lines", () => {
  const f = fixture();
  const wf = f.workflows.start({ name: "w", steps: [{ kind: "research", title: "check the config" }], sessionId: "s" });
  const rendered = renderWorkflow(wf);
  assert.match(rendered, /w#\d+ w — running/);
  assert.match(rendered, /check the config/);
  f.cleanup();
});

test("parsePlan accepts the object wrapper a JSON-mode local model has to use", () => {
  const ids = new Set([7]);
  const step = { kind: "research", title: "read the plan", lane: "manual", depends: [], todo_id: 7 };
  assert.equal(parsePlan(JSON.stringify({ steps: [step] }), ids).steps.length, 1);
  assert.equal(parsePlan(JSON.stringify(step), ids).steps.length, 1, "a single step object is a plan of one");
  assert.throws(() => parsePlan(JSON.stringify({ a: [step], b: [step] }), ids), /not a JSON array/, "two arrays is ambiguous");
  assert.throws(() => parsePlan(JSON.stringify({ note: "nothing here" }), ids), /not a JSON array/);
});

test("parsePlan reads the answer after a reasoning model's leaked scratchpad", () => {
  const step = { kind: "research", title: "read the plan", lane: "manual", depends: [], todo_id: 7 };
  const raw = `sample: [{"kind":"change","title":"draft","lane":"codex","depends":[],"todo_id":7}] </think> ${JSON.stringify([step])}`;
  const plan = parsePlan(raw, new Set([7]));
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0]!.title, "read the plan");
});
