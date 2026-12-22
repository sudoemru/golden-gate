import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { TaskStore, RECEIPT_WINDOW, todoCountLine } from "./tasks.ts";
import { writeTimeline } from "./provenance.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-task-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const read = (path: string, session = "s1") =>
    ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse",
      toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: path } } });
  const write = (path: string, session = "s1") =>
    ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse",
      toolName: "Write", cwd: "/p", payload: { tool_input: { file_path: path } } });
  return { ledger, store: new TaskStore(ledger), read, write,
           cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a task carries the events that produced it", () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) f.read(`/p/f${i}.ts`);
  const t = f.store.add({ content: "deploy script mishandles native modules", sessionId: "s1" });
  assert.equal(t.sourceEventIds.length, RECEIPT_WINDOW);
  assert.equal(t.sourceEventIds.at(-1), 10);
  f.cleanup();
});

test("an empty task is refused", () => {
  const f = fixture();
  assert.throws(() => f.store.add({ content: "  ", sessionId: "s1" }), /something in it/);
  f.cleanup();
});

test("an open task whose files have not changed is not stale", () => {
  const f = fixture();
  f.read("/p/deploy.sh");
  f.store.add({ content: "fix the deploy", sessionId: "s1" });
  f.read("/p/other.ts");
  assert.equal(f.store.open(f.ledger.scanAll())[0]!.stale, false);
  f.cleanup();
});

test("a task goes stale once the file it came from is rewritten", () => {
  // The point of not being a markdown file. A line at the bottom of a markdown backlog
  // has no way to know the code moved on underneath it.
  const f = fixture();
  f.read("/p/deploy.sh");
  f.store.add({ content: "fix the deploy", sessionId: "s1" });
  f.write("/p/deploy.sh");
  assert.equal(f.store.open(f.ledger.scanAll())[0]!.stale, true);
  f.cleanup();
});

test("a write BEFORE the task does not make it stale", () => {
  // Otherwise every task written in a session that edited anything would be
  // born stale, and the flag would mean nothing.
  const f = fixture();
  f.write("/p/deploy.sh");
  f.read("/p/deploy.sh");
  f.store.add({ content: "fix the deploy", sessionId: "s1" });
  assert.equal(f.store.open(f.ledger.scanAll())[0]!.stale, false);
  f.cleanup();
});

test("a write to a different file leaves the task alone", () => {
  const f = fixture();
  f.read("/p/deploy.sh");
  f.store.add({ content: "fix the deploy", sessionId: "s1" });
  f.write("/p/unrelated.ts");
  assert.equal(f.store.open(f.ledger.scanAll())[0]!.stale, false);
  f.cleanup();
});

test("closing removes it from open, and closing twice reports honestly", () => {
  const f = fixture();
  f.read("/p/a.ts");
  const t = f.store.add({ content: "x", sessionId: "s1" });
  assert.equal(f.store.close(t.id), true);
  assert.equal(f.store.open(f.ledger.scanAll()).length, 0);
  assert.equal(f.store.close(t.id), false, "closing an already-closed task must not claim success");
  assert.equal(f.store.close(999), false);
  f.cleanup();
});

test("open tasks can be narrowed to one project", () => {
  const f = fixture();
  f.read("/p/a.ts");
  f.store.add({ content: "in A", scope: "/projA", sessionId: "s1" });
  f.store.add({ content: "in B", scope: "/projB", sessionId: "s1" });
  assert.deepEqual(f.store.open(f.ledger.scanAll(), "/projA").map((t) => t.content), ["in A"]);
  f.cleanup();
});

test("a task in a session with no events is still recorded", () => {
  // A task with no receipt is weaker, not invalid — losing the task would be
  // the worse outcome, and unfinished work is the thing we are trying to keep.
  const f = fixture();
  const t = f.store.add({ content: "buy the domain", sessionId: "fresh" });
  assert.deepEqual(t.sourceEventIds, []);
  assert.equal(f.store.open(f.ledger.scanAll())[0]!.stale, false);
  f.cleanup();
});

test("hasTask answers per session", () => {
  const f = fixture();
  f.read("/p/a.ts", "s1");
  f.read("/p/b.ts", "s2");
  f.store.add({ content: "x", sessionId: "s1" });
  assert.equal(f.store.hasTask("s1"), true);
  assert.equal(f.store.hasTask("s2"), false);
  f.cleanup();
});

test("open() without events reads only the writes that can matter and answers exactly as the full read did", () => {
  const f = fixture();
  f.write("/p/old.ts");                      // before every task: can never stale one
  f.read("/p/a.ts");
  f.store.add({ content: "task a", sessionId: "s1", scope: "/p" });
  f.write("/p/a.ts");                        // after a's source: a goes stale
  f.read("/p/b.ts");
  f.store.add({ content: "task b", sessionId: "s1", scope: "/p" });
  f.write("/p/other.ts");
  f.store.add({ content: "task with no file behind it", sessionId: "s9", scope: "/p" });
  const full = [...f.ledger.writeEvents(), ...f.ledger.getMany(f.store.open([]).flatMap((t) => t.sourceEventIds))];
  const reference = f.store.open(full).map((t) => [t.id, t.stale]);
  assert.deepEqual(f.store.open(undefined).map((t) => [t.id, t.stale]), reference);
  assert.deepEqual(reference.map(([, stale]) => stale), [true, false, false]);
  f.cleanup();
});

test("writeTargetsSince is writeTimeline(writeEvents()) with a floor on the timestamp — odd payloads included", () => {
  const f = fixture();
  const raw = (tool: string, payload: unknown) => f.ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: tool, cwd: "/p", payload: payload as never });
  f.write("/p/a.ts"); f.read("/p/b.ts"); f.write("/p/c.ts");
  raw("Edit", { tool_input: { file_path: "" } });                                   // empty path: no target
  raw("Edit", { tool_input: { file_path: 5, notebook_path: "/p/nb.ipynb" } });      // non-string file_path falls through
  raw("NotebookEdit", { tool_input: { notebook_path: "/p/n2.ipynb" } });
  raw("MultiEdit", { tool_input: ["not", "an", "object"] });
  raw("Write", { tool_input: { file_path: "/p/with space/é.ts" } });
  raw("Write", "a bare string payload");
  raw("Write", { __opengate_truncated: true });
  f.ledger.database.prepare("INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)")
    .run(new Date().toISOString(), "claude-code", "s1", "PostToolUse", "Write", "{not json", "x", "x1");
  f.ledger.database.prepare("INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)")
    .run(new Date().toISOString(), "claude-code", "s1", "PostToolUse", "Write", null, "x", "x2");
  const all = f.ledger.writeEvents();
  for (const floor of ["", all[2]!.ts, all.at(-1)!.ts, "9999"]) {
    const expected = writeTimeline(all.filter((e) => e.ts >= floor));
    assert.deepEqual(f.ledger.writeTargetsSince(floor), expected, `floor ${JSON.stringify(floor)}`);
  }
  assert.ok(writeTimeline(all).length >= 5);
  f.cleanup();
});

test("#340: the count line names which number a list is — this directory, or every project", () => {
  const f = fixture();
  try {
    f.store.add({ content: "a", sessionId: "s1", scope: "/p" });
    f.store.add({ content: "b", sessionId: "s1", scope: "/p" });
    const done = f.store.add({ content: "c", sessionId: "s1", scope: "/p" });
    f.store.add({ content: "d", sessionId: "s1", scope: "/q" });
    f.store.add({ content: "e", sessionId: "s1", scope: "/q" });
    assert.ok(f.store.close(done.id));
    assert.equal(f.store.countOpen("/p"), 2);
    assert.equal(f.store.countOpen(), 4);
    assert.equal(todoCountLine(f.store, "/p", 2), "2 open for /p · 2 more in other projects — opengate todo --all.");
    assert.equal(todoCountLine(f.store, undefined, 4), "4 open in all projects.");
    assert.equal(todoCountLine(f.store, undefined, 3), "4 open in all projects (3 shown).");
    assert.equal(todoCountLine(f.store, "/nowhere"), "0 open for /nowhere · 4 more in other projects — opengate todo --all.");
    f.store.close(f.store.open(undefined, "/q")[0]!.id); f.store.close(f.store.open(undefined, "/q")[0]!.id);
    assert.equal(todoCountLine(f.store, "/p", 2), "2 open for /p.", "nothing elsewhere: no 'more' clause");
  } finally { f.cleanup(); }
});
