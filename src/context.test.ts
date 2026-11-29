import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileContext, recordContextRun } from "./context.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { ReportStore } from "./reports.ts";
import { indexPending } from "./search.ts";
import { estTokens, recall } from "./recall.ts";
import { TOOLS, handle } from "./mcp.ts";
import { WIRED_TAILS } from "./cli-main.ts";
import { rmTree } from "./fs.testkit.ts";

const SCOPE = "/p";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-context-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new MemoryStore(ledger);
  const tasks = new TaskStore(ledger);
  const goals = new GoalStore(ledger);
  const notes = new NoteStore(ledger);
  const reports = new ReportStore(ledger);
  const event = (toolName: "Read" | "Write", path: string, sessionId = "s") =>
    ledger.append({
      agent: "test", sessionId, eventType: "PostToolUse", toolName, cwd: SCOPE,
      payload: { tool_input: { file_path: path } },
    });
  const fact = (content: string, confidence: number, path: string) => {
    const source = event("Read", path);
    return store.add({ kind: "fact", content, scope: SCOPE, confidence, sourceEventIds: [source.id] });
  };
  const compile = (opts: Partial<{ scope: string; budget: number; query: string; golden: Set<number>; since: string }> = {}) =>
    compileContext(
      { store, tasks, goals, reports, events: ledger.scanAll(), db: ledger.database },
      { scope: SCOPE, ...opts },
    );
  return {
    dir, ledger, store, tasks, goals, notes, reports, event, fact, compile,
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("context puts a stale active goal first and marks its linked work", () => {
  const f = fixture();
  f.ledger.append(
    { agent: "test", sessionId: "goal", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE },
    { ts: "2020-01-01T00:00:00.000Z" },
  );
  const goal = f.goals.add({ content: "ship the goal", scope: SCOPE, sessionId: "goal" });
  const task = f.tasks.add({ content: "linked work", scope: SCOPE, sessionId: "goal", goalId: goal.id });
  const out = f.compile();
  assert.deepEqual(out.text.split("\n").slice(0, 3), [
    `# opengate context — ${SCOPE}`,
    "## goal",
    `- [g#${goal.id}] ship the goal (stale)`,
  ]);
  assert.match(out.text, new RegExp(`- \\[t#${task.id}\\] linked work → g#${goal.id}$`, "m"));
  assert.equal(out.report.goal, 1);
  f.cleanup();
});

test("context has no goal section when the scope has no active goal", () => {
  const f = fixture();
  f.goals.add({ content: "closed", scope: SCOPE, sessionId: "s" });
  f.goals.close(1);
  const out = f.compile();
  assert.doesNotMatch(out.text, /^## goal$/m);
  assert.equal(out.report.goal, 0);
  f.cleanup();
});

test("a goal line competes for the same context budget as every other item", () => {
  const f = fixture();
  f.goals.add({ content: "oversized ".repeat(300), scope: SCOPE, sessionId: "s" });
  const out = f.compile({ budget: 40 });
  assert.ok(out.report.tokens <= 40, out.text);
  assert.doesNotMatch(out.text, /^## goal$/m);
  assert.equal(out.report.goal, 0);
  assert.equal(out.report.overBudget, 1);
  f.cleanup();
});

test("context excludes stale facts, marks stale work, includes reports, and counts each", () => {
  const f = fixture();
  const stale = f.fact("stale fact", 0.9, "/p/stale.ts");
  const freshA = f.fact("fresh fact A", 0.8, "/p/a.ts");
  const freshB = f.fact("fresh fact B", 0.7, "/p/b.ts");

  f.event("Read", "/p/task-stale.ts", "task-stale");
  const staleTask = f.tasks.add({ content: "finish stale task", scope: SCOPE, sessionId: "task-stale" });
  f.event("Read", "/p/task-fresh.ts", "task-fresh");
  const freshTask = f.tasks.add({ content: "finish fresh task", scope: SCOPE, sessionId: "task-fresh" });
  f.event("Read", "/p/report-source.ts", "report");
  const reportPath = join(f.dir, "report.md");
  writeFileSync(reportPath, "# Audit report\n");
  const report = f.reports.add({ path: reportPath, scope: SCOPE, sessionId: "report" });

  f.event("Write", "/p/stale.ts");
  f.event("Write", "/p/task-stale.ts");
  f.event("Write", "/p/report-source.ts");
  const out = f.compile();

  assert.doesNotMatch(out.text, new RegExp(`\\[m#${stale.id}\\]`));
  assert.match(out.text, new RegExp(`- \\[m#${freshA.id}\\] fresh fact A`));
  assert.match(out.text, new RegExp(`- \\[m#${freshB.id}\\] fresh fact B`));
  assert.match(out.text, new RegExp(`- \\[t#${staleTask.id}\\] finish stale task \\(stale\\)`));
  assert.match(out.text, new RegExp(`- \\[t#${freshTask.id}\\] finish fresh task$`, "m"));
  assert.match(out.text, new RegExp(`- \\[r#${report.id}\\] Audit report — .* \\(stale\\)$`, "m"));
  assert.deepEqual(out.report, {
    tokens: estTokens(out.text), goal: 0, facts: 2, staleOut: 1, overBudget: 0, open: 2, reports: 1,
    since: { facts: 0, opened: 0, closed: 0, notes: 0 },
    dropped: { goal: 0, since: 0, facts: 0, tasks: 0, reports: 0 },
  });
  assert.match(out.text, /~\d+ tokens · 2 facts \(1 stale out, 0 over budget\) · 2 open · 1 reports$/);
  f.cleanup();
});

test("golden facts sort before higher-confidence facts", () => {
  const f = fixture();
  const strong = f.fact("strong fact", 0.99, "/p/strong.ts");
  const golden = f.fact("golden fact", 0.1, "/p/golden.ts");
  const out = f.compile({ golden: new Set([golden.id]) });
  const ids = [...out.text.matchAll(/^- \[m#(\d+)\]/gm)].map((m) => Number(m[1]));
  assert.deepEqual(ids, [golden.id, strong.id]);
  f.cleanup();
});

test("a small budget keeps only complete lines and reports every omitted item", () => {
  const f = fixture();
  for (let i = 0; i < 8; i++) f.fact(`fact-${i}`, 1 - i / 10, `/p/${i}.ts`);
  const out = f.compile({ budget: 40 });
  assert.ok(out.report.tokens <= 40, out.text);
  assert.ok(out.report.overBudget > 0, out.text);
  for (const line of out.text.split("\n").filter((line) => line.startsWith("- "))) {
    assert.match(line, /^- \[m#\d+\] fact-\d$/);
  }
  assert.match(out.text, new RegExp(`${out.report.overBudget} over budget`));
  f.cleanup();
});

test("a long first fact no longer starves tasks and reports out of a tight budget", () => {
  const f = fixture();
  f.goals.add({ content: "ship it", scope: SCOPE, sessionId: "s" });
  // One giant fact, sorted first by confidence. Under the old strict-priority greedy
  // (goal -> facts -> tasks -> reports, one shared running total) this single fact was
  // small enough to be selected but large enough that nothing was left for tasks or
  // reports: at this exact budget the old algorithm produced goal=1 facts=1 open=0
  // reports=0. The fair-share floor below fixes that without touching the goal rule.
  f.fact("x".repeat(200), 0.99, "/p/long.ts");
  for (let i = 0; i < 3; i++) {
    f.event("Read", `/p/task-${i}.ts`, `task-${i}`);
    f.tasks.add({ content: `do thing ${i}`, scope: SCOPE, sessionId: `task-${i}` });
  }
  const reportPath = join(f.dir, "report.md");
  writeFileSync(reportPath, "# Audit\n");
  f.reports.add({ path: reportPath, scope: SCOPE, sessionId: "s" });

  const out = f.compile({ budget: 90 });
  assert.ok(out.report.tokens <= 90, out.text);
  assert.equal(out.report.goal, 1, "the small active goal is always present");
  assert.equal(out.report.open, 3, "tasks must no longer be starved by the long fact");
  assert.equal(out.report.reports, 1, "reports must no longer be starved by the long fact");
  f.cleanup();
});

test("the context budget is never exceeded across many competing classes", () => {
  const f = fixture();
  f.goals.add({ content: "ship it", scope: SCOPE, sessionId: "s" });
  for (let i = 0; i < 6; i++) f.fact(`fact-${i} ${"detail ".repeat(i * 20)}`, 0.9 - i / 100, `/p/f${i}.ts`);
  for (let i = 0; i < 6; i++) {
    f.event("Read", `/p/task-${i}.ts`, `t-${i}`);
    f.tasks.add({ content: `task ${i}`, scope: SCOPE, sessionId: `t-${i}` });
  }
  for (let i = 0; i < 6; i++) {
    f.event("Read", `/p/report-${i}.ts`, `r-${i}`);
    const p = join(f.dir, `report-${i}.md`);
    writeFileSync(p, `# Report ${i}\n`);
    f.reports.add({ path: p, scope: SCOPE, sessionId: `r-${i}` });
  }
  for (const budget of [30, 60, 90, 150, 300, 600, 1500]) {
    const out = f.compile({ budget });
    assert.ok(out.report.tokens <= budget, `budget=${budget} text=\n${out.text}`);
  }
  f.cleanup();
});

test("an empty scope prints only its title and final report", () => {
  const f = fixture();
  const out = f.compile({ scope: "/empty" });
  assert.equal(out.text.split("\n").length, 2);
  assert.equal(out.text.split("\n")[0], "# opengate context — /empty");
  assert.match(out.text, /~\d+ tokens · 0 facts \(0 stale out, 0 over budget\) · 0 open · 0 reports$/);
  assert.deepEqual(out.report, {
    tokens: estTokens(out.text), goal: 0, facts: 0, staleOut: 0, overBudget: 0, open: 0, reports: 0,
    since: { facts: 0, opened: 0, closed: 0, notes: 0 },
    dropped: { goal: 0, since: 0, facts: 0, tasks: 0, reports: 0 },
  });
  f.cleanup();
});

test("a query puts search order before the ordinary confidence order", () => {
  const f = fixture();
  const strong = f.fact("ordinary build process", 0.99, "/p/strong.ts");
  const match = f.fact("quartz deployment detail", 0.1, "/p/match.ts");
  indexPending(f.ledger.database);
  const out = f.compile({ query: "quartz" });
  const ids = [...out.text.matchAll(/^- \[m#(\d+)\]/gm)].map((m) => Number(m[1]));
  assert.deepEqual(ids, [match.id, strong.id]);
  f.cleanup();
});

test("every rendered string is redacted", () => {
  const f = fixture();
  const secret = "sk-proj-" + "abcdef1234567890abcdef";
  f.fact(`provider key ${secret}`, 0.9, "/p/key.ts");
  const out = f.compile();
  assert.doesNotMatch(out.text, /abcdef1234567890/);
  assert.match(out.text, /\[redacted\]/);
  f.cleanup();
});

test("targeted provenance reads match a full scan on a 5,000-event ledger", () => {
  const f = fixture();
  const source = f.event("Read", "/p/shared.ts", "source");
  f.store.add({ kind: "fact", content: "shared behavior", scope: SCOPE, confidence: 0.9, sourceEventIds: [source.id] });
  const task = f.tasks.add({ content: "check shared behavior", scope: SCOPE, sessionId: "source" });
  f.goals.add({ content: "preserve stale behavior", scope: SCOPE, sessionId: "source" });
  const reportPath = join(f.dir, "shared.md");
  writeFileSync(reportPath, "# Shared behavior\n");
  const report = f.reports.add({ path: reportPath, scope: SCOPE, sessionId: "source" });
  for (let i = 0; i < 4_998; i++) {
    f.ledger.append({ agent: "noise", sessionId: "noise", eventType: "PostToolUse", toolName: "Bash", cwd: "/other", payload: { i } });
  }
  f.event("Write", "/p/shared.ts", "writer");

  const all = f.ledger.scanAll();
  const ids = [source.id, ...task.sourceEventIds, ...report.sourceEventIds];
  const targeted = [...f.ledger.writeEvents(), ...f.ledger.getMany(ids)];
  assert.deepEqual(
    recall(f.store, targeted, "shared", { includeStale: true }),
    recall(f.store, all, "shared", { includeStale: true }),
  );
  assert.deepEqual(f.tasks.open(undefined, SCOPE), f.tasks.open(all, SCOPE));
  assert.deepEqual(f.reports.list(undefined, { scope: SCOPE }), f.reports.list(all, { scope: SCOPE }));
  assert.deepEqual(
    compileContext({ store: f.store, tasks: f.tasks, goals: f.goals, reports: f.reports, ledger: f.ledger, db: f.ledger.database }, { scope: SCOPE }),
    compileContext({ store: f.store, tasks: f.tasks, goals: f.goals, reports: f.reports, events: all, db: f.ledger.database }, { scope: SCOPE }),
  );
  f.cleanup();
});

test("every context item starts with a receipt id usable by why", () => {
  const f = fixture();
  const memory = f.fact("receipted fact", 0.9, "/p/a.ts");
  f.event("Read", "/p/task.ts", "task");
  const task = f.tasks.add({ content: "receipted task", scope: SCOPE, sessionId: "task" });
  const path = join(f.dir, "receipt.md");
  writeFileSync(path, "# Receipted report\n");
  const report = f.reports.add({ path, scope: SCOPE });
  const out = f.compile();
  assert.match(out.text, new RegExp(`^- \\[m#${memory.id}\\]`, "m"));
  assert.match(out.text, new RegExp(`^- \\[t#${task.id}\\]`, "m"));
  assert.match(out.text, new RegExp(`^- \\[r#${report.id}\\]`, "m"));
  f.cleanup();
});

test("recordContextRun appends only counts in an opengate context event", () => {
  const f = fixture();
  f.fact("one fact", 0.9, "/p/a.ts");
  const out = f.compile({ budget: 321 });
  recordContextRun(f.ledger, "session-42", out.report, SCOPE);
  const event = f.ledger.recent(1)[0]!;
  assert.equal(event.eventType, "context");
  assert.equal(event.agent, "opengate");
  assert.equal(event.sessionId, "session-42");
  assert.deepEqual(JSON.parse(event.payload!), {
    scope: SCOPE, budget: 321, tokens: out.report.tokens, goal: 0, facts: 1,
    staleOut: 0, overBudget: 0, open: 0, reports: 0,
    since: { facts: 0, opened: 0, closed: 0, notes: 0 },
    dropped: { goal: 0, since: 0, facts: 0, tasks: 0, reports: 0 },
  });
  f.cleanup();
});

test("context since a date renders receipted facts, task transitions, and notes after the mark", () => {
  const f = fixture();
  const source = f.ledger.append(
    { agent: "test", sessionId: "after", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE },
    { ts: "2026-09-12T00:00:00.000Z" },
  );
  const memory = f.store.add({
    kind: "fact", content: "new fact", scope: SCOPE, confidence: 0.9, sourceEventIds: [source.id],
  });
  const opened = f.tasks.add({ content: "new task", scope: SCOPE, sessionId: "after" });
  const closed = f.tasks.add({ content: "finished task", scope: SCOPE, sessionId: "after" });
  f.tasks.close(closed.id);
  const note = f.notes.add({ kind: "friction", content: "new note", area: "tests", sessionId: "after" });
  f.ledger.database.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-09-12T01:00:00.000Z", memory.id);
  f.ledger.database.prepare("UPDATE tasks SET created_at = ? WHERE id IN (?, ?)").run("2026-09-12T02:00:00.000Z", opened.id, closed.id);
  f.ledger.database.prepare("UPDATE tasks SET closed_at = ? WHERE id = ?").run("2026-09-12T03:00:00.000Z", closed.id);
  f.ledger.database.prepare("UPDATE notes SET created_at = ? WHERE id = ?").run("2026-09-12T04:00:00.000Z", note.id);

  const out = f.compile({ since: "2026-09-11" });
  assert.match(out.text, /^## since 2026-09-11$/m);
  assert.match(out.text, new RegExp(String.raw`^- \[m#${memory.id}\] new fact$`, "m"));
  assert.match(out.text, new RegExp(String.raw`^- \[t#${opened.id}\] opened — new task$`, "m"));
  assert.match(out.text, new RegExp(String.raw`^- \[t#${closed.id}\] closed — finished task$`, "m"));
  assert.match(out.text, new RegExp(String.raw`^- \[n#${note.id}\] friction — new note$`, "m"));
  assert.deepEqual(out.report.since, { facts: 1, opened: 2, closed: 1, notes: 1 });
  recordContextRun(f.ledger, "context-run", out.report, SCOPE);
  assert.deepEqual(JSON.parse(f.ledger.recent(1)[0]!.payload!).since, out.report.since);
  f.cleanup();
});

test("context resolves a session mark to that session's last event", () => {
  const f = fixture();
  f.ledger.append(
    { agent: "test", sessionId: "mark-session", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE },
    { ts: "2026-09-10T10:00:00.000Z" },
  );
  const source = f.ledger.append(
    { agent: "test", sessionId: "after", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE },
    { ts: "2026-09-10T11:00:00.000Z" },
  );
  const memory = f.store.add({ kind: "fact", content: "after session", scope: SCOPE, confidence: 1, sourceEventIds: [source.id] });
  f.ledger.database.prepare("UPDATE memories SET created_at = ? WHERE id = ?").run("2026-09-10T11:00:00.000Z", memory.id);
  const out = f.compile({ since: "mark-session" });
  assert.match(out.text, /^## since mark-session$/m);
  assert.match(out.text, new RegExp(String.raw`\[m#${memory.id}\] after session`));
  assert.equal(out.report.since.facts, 1);
  f.cleanup();
});

test("context without since has no since section and reports zero transition counts", () => {
  const f = fixture();
  const out = f.compile();
  assert.doesNotMatch(out.text, /^## since /m);
  assert.deepEqual(out.report.since, { facts: 0, opened: 0, closed: 0, notes: 0 });
  f.cleanup();
});

test("a failed context receipt is fail-open and cannot take away the compiled result", () => {
  const f = fixture();
  f.fact("survives recording failure", 0.9, "/p/a.ts");
  const out = f.compile();
  f.ledger.close();
  assert.doesNotThrow(() => recordContextRun(f.ledger, "s", out.report, SCOPE));
  assert.match(out.text, /survives recording failure/);
  rmTree(f.dir);
});

test("context remains pull-only and is not a wired hook tail", () => {
  assert.ok(!WIRED_TAILS.includes("context" as never));
});

test("MCP lists recall and context, and context calls return compiled text", () => {
  const f = fixture();
  f.fact("MCP context fact", 0.9, "/p/a.ts");
  const goal = f.goals.add({ content: "MCP active goal", scope: SCOPE, sessionId: "s" });
  const req = (method: string, params?: unknown) => ({ jsonrpc: "2.0" as const, id: 1, method, params });
  const listed = handle(req("tools/list"), f.store, f.ledger)!;
  const names = (listed.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);
  assert.ok(names.includes("recall"));
  assert.ok(names.includes("context"));
  const called = handle(req("tools/call", { name: "context", arguments: { scope: SCOPE, budget: 1500 } }), f.store, f.ledger)!;
  const text = (called.result as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(text, /^# opengate context — \/p/m);
  assert.match(text, new RegExp(`^- \\[g#${goal.id}\\] MCP active goal$`, "m"));
  assert.match(text, /MCP context fact/);
  f.cleanup();
});

test("context since-lines skip notes in a group the operator silenced, but not an agent's proposal", () => {
  const f = fixture();
  try {
    f.ledger.append({ agent: "test", sessionId: "after", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE }, { ts: "2026-09-12T00:00:00.000Z" });
    const quiet = f.notes.add({ kind: "friction", content: "the lock file blocks the deploy", sessionId: "after" });
    const loud = f.notes.add({ kind: "friction", content: "an unrelated roughness", sessionId: "after" });
    f.ledger.database.prepare("UPDATE notes SET created_at = ? WHERE id IN (?, ?)").run("2026-09-12T04:00:00.000Z", quiet.id, loud.id);
    const compile = () => compileContext(
      { store: f.store, tasks: f.tasks, goals: f.goals, reports: f.reports, events: f.ledger.scanAll(), ledger: f.ledger, db: f.ledger.database },
      { scope: SCOPE, since: "2026-09-11" },
    );
    assert.match(compile().text, /the lock file blocks the deploy/);
    f.notes.setStatus(String(quiet.id), "wontfix", { by: "agent:claude-code", at: "2026-09-13T00:00:00.000Z" });
    assert.match(compile().text, /the lock file blocks the deploy/, "a proposal hides nothing");
    f.notes.setStatus(String(quiet.id), "wontfix", { by: "operator", at: "2026-09-13T01:00:00.000Z" });
    const out = compile();
    assert.doesNotMatch(out.text, /the lock file blocks the deploy/);
    assert.match(out.text, /an unrelated roughness/);
    assert.equal(out.report.since.notes, 1);
  } finally { f.cleanup(); }
});
