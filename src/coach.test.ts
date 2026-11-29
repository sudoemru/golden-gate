import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coach, COACH_LIMIT, renderCoach, THRESHOLDS } from "./coach.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { RuleStore } from "./rules.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-coach-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const memories = new MemoryStore(ledger);
  const ruleStore = new RuleStore(ledger);
  const noteStore = new NoteStore(ledger);
  const call = (input: {
    session?: string; tool?: string; command?: string; file?: string;
    response?: unknown; bytes?: number; cwd?: string; ts?: string;
  } = {}) => ledger.append({
    agent: "claude-code",
    sessionId: input.session ?? "s1",
    eventType: "PostToolUse",
    toolName: input.tool ?? (input.file ? "Read" : "Bash"),
    cwd: input.cwd ?? "/p",
    payload: {
      tool_input: input.file ? { file_path: input.file } : { command: input.command ?? "npm test" },
      tool_response: input.response ?? { stdout: "ok" },
      ...(input.bytes ? { body: "x".repeat(input.bytes) } : {}),
    },
  }, input.ts ? { ts: input.ts } : undefined);
  const load = (skill: string, session = "s1") => ledger.append({
    agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Skill", cwd: "/p",
    payload: { tool_input: { skill } },
  });
  const run = (opts: { days?: number; scope?: string; now?: Date } = {}) =>
    coach({ events: ledger.scanAll(), ruleStore, noteStore }, opts);
  return {
    ledger, memories, ruleStore, noteStore, call, load, run,
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("friction above both thresholds carries failures and the resolving call as receipts", () => {
  const f = fixture();
  const failures = [
    f.call({ session: "a", command: "mysql broken", response: "Error: no" }),
    f.call({ session: "b", command: "mysql broken", response: "Error: no" }),
    f.call({ session: "c", command: "mysql broken", response: "Error: no" }),
    f.call({ session: "c", command: "mysql broken", response: "Error: no" }),
  ];
  const resolved = f.call({ session: "c", command: "mysql --defaults-file=safe.cnf", response: { stdout: "ok" } });
  const report = f.run();
  assert.equal(report.suggestions.length, 1);
  const suggestion = report.suggestions[0]!;
  assert.equal(suggestion.kind, "friction");
  assert.match(suggestion.text, /4× in 3 sessions/);
  assert.match(suggestion.text, /resolved once by:/);
  assert.deepEqual(suggestion.eventIds, [...failures.map((event) => event.id), resolved.id]);
  assert.match(renderCoach(report), new RegExp(`#${failures[0]!.id}.*→ #${resolved.id}`));
  f.cleanup();
});

test("friction below the session and failure thresholds produces no suggestion", () => {
  const f = fixture();
  f.call({ command: "mysql broken", response: "Error: no" });
  f.call({ command: "mysql broken", response: "Error: no" });
  assert.deepEqual(f.run().suggestions, []);
  f.cleanup();
});

test("skill signals require a sufficient sample or two reloads and remain questions", () => {
  const high = fixture();
  for (let i = 0; i < 20; i++) high.call({ file: `/baseline-${i}.ts` });
  high.load("misleading");
  for (let i = 0; i < THRESHOLDS.skillMinAnalysable; i++) high.call({ file: "/same.ts" });
  high.load("sticky");
  high.load("sticky");
  high.load("sticky");
  const suggestions = high.run().suggestions.filter((suggestion) => suggestion.kind === "skill");
  assert.ok(suggestions.some((suggestion) => /`misleading`.*misled\?/.test(suggestion.text)));
  assert.ok(suggestions.some((suggestion) => /`sticky`: loaded 3× in one session/.test(suggestion.text)));
  high.cleanup();

  const thin = fixture();
  for (let i = 0; i < 20; i++) thin.call({ file: `/baseline-${i}.ts` });
  thin.load("thin");
  for (let i = 0; i < THRESHOLDS.skillMinAnalysable - 1; i++) thin.call({ file: "/same.ts" });
  assert.ok(!thin.run().suggestions.some((suggestion) => suggestion.kind === "skill"));
  thin.cleanup();
});

test("rule candidates are suggested with an action and coach never promotes them", () => {
  const f = fixture();
  const sources = ["a", "b", "c"].map((session) => f.call({ session }).id);
  const memory = f.memories.add({
    kind: "fact", content: "use node --test", scope: "/p", confidence: 0.8, sourceEventIds: sources,
  });
  assert.deepEqual(f.ruleStore.all(), []);
  const suggestion = f.run().suggestions.find((item) => item.kind === "rule")!;
  assert.equal(suggestion.memoryId, memory.id);
  assert.equal(suggestion.action, `opengate rule promote ${memory.id}`);
  assert.deepEqual(f.ruleStore.all(), []);
  f.cleanup();
});

test("two receipted friction notes in one area suggest a review; separate areas do not", () => {
  const same = fixture();
  same.call({ session: "a" });
  same.noteStore.add({ kind: "friction", content: "first", area: "deploy", sessionId: "a" });
  same.call({ session: "b" });
  same.noteStore.add({ kind: "friction", content: "second", area: "deploy", sessionId: "b" });
  const suggestion = same.run().suggestions.find((item) => item.kind === "note")!;
  assert.match(suggestion.text, /2 friction notes in area `deploy`/);
  same.cleanup();

  const separate = fixture();
  separate.call({ session: "a" });
  separate.noteStore.add({ kind: "friction", content: "first", area: "deploy", sessionId: "a" });
  separate.call({ session: "b" });
  separate.noteStore.add({ kind: "friction", content: "second", area: "build", sessionId: "b" });
  assert.ok(!separate.run().suggestions.some((item) => item.kind === "note"));
  separate.cleanup();
});

test("three rediscoveries spanning the continuity session threshold suggest recall first", () => {
  const f = fixture();
  for (const session of ["a", "b", "c", "d"]) f.call({ session, file: "/p/src/gate.ts", bytes: 400 });
  const suggestion = f.run().suggestions.find((item) => item.kind === "continuity")!;
  assert.equal(suggestion.sessions, 4);
  assert.equal(suggestion.n, 3);
  assert.match(suggestion.text, /`\/p\/src\/gate\.ts` re-read in 4 sessions/);
  assert.match(suggestion.text, /~\d+ tokens/);
  f.cleanup();
});

test("a high measured redundancy rate produces a receipted waste suggestion", () => {
  const f = fixture();
  f.call({ session: "a", file: "/p/a.ts" });
  f.call({ session: "b", file: "/p/a.ts" });
  f.call({ session: "c", file: "/p/a.ts" });
  f.call({ session: "d", file: "/p/b.ts" });
  const suggestion = f.run().suggestions.find((item) => item.kind === "waste")!;
  assert.match(suggestion.text, /repeat rate ~50%/);
  assert.equal(suggestion.n, 2);
  assert.ok(suggestion.eventIds.length > 0);
  f.cleanup();
});

test("suggestions without event or memory receipts are filtered out", () => {
  const f = fixture();
  f.noteStore.add({ kind: "friction", content: "first", area: "deploy", sessionId: "empty-a" });
  f.noteStore.add({ kind: "friction", content: "second", area: "deploy", sessionId: "empty-b" });
  const report = f.run();
  assert.ok(!report.suggestions.some((suggestion) => suggestion.eventIds.length === 0 && suggestion.memoryId == null));
  assert.ok(!report.suggestions.some((suggestion) => suggestion.kind === "note"));
  f.cleanup();
});

test("suggestions sort by sessions, n, kind order, then text and stop at COACH_LIMIT", () => {
  const f = fixture();
  for (let i = 0; i < COACH_LIMIT + 2; i++) {
    const sessions = Array.from({ length: i + 3 }, (_, n) => `m-${i}-${n}`);
    const sourceEventIds = sessions.map((session) => f.call({ session }).id);
    f.memories.add({
      kind: "fact", content: `candidate ${String(i).padStart(2, "0")}`, scope: "/p", confidence: 0.8, sourceEventIds,
    });
  }
  const suggestions = f.run().suggestions;
  assert.equal(suggestions.length, COACH_LIMIT);
  assert.deepEqual(suggestions.map((item) => item.sessions), [...suggestions.map((item) => item.sessions)].sort((a, b) => b - a));
  assert.equal(suggestions[0]!.sessions, COACH_LIMIT + 4);
  f.cleanup();

  const tie = fixture();
  for (const session of ["a", "b", "c", "c"]) tie.call({ session, command: "mysql broken", response: "Error: no" });
  for (const session of ["g", "h", "i"]) tie.call({ session, command: "git broken", response: "Error: no" });
  const ids = ["d", "e", "f"].map((session) => tie.call({ session }).id);
  tie.memories.add({ kind: "fact", content: "same rank", scope: "/p", confidence: 0.8, sourceEventIds: ids });
  const ranked = tie.run().suggestions.filter((item) => item.sessions === 3);
  assert.deepEqual(ranked.slice(0, 3).map((item) => [item.n, item.kind]), [[4, "friction"], [3, "friction"], [3, "rule"]]);
  tie.cleanup();
});

test("provider keys are absent from friction suggestions", () => {
  const f = fixture();
  const secret = "sk-proj-" + "abcdef1234567890abcdef";
  f.call({ session: "a", command: "mysql broken", response: "Error: no" });
  f.call({ session: "a", command: `mysql --password ${secret}`, response: { stdout: "ok" } });
  f.call({ session: "b", command: "mysql broken", response: "Error: no" });
  f.call({ session: "c", command: "mysql broken", response: "Error: no" });
  const suggestion = f.run().suggestions.find((item) => item.kind === "friction")!;
  assert.doesNotMatch(suggestion.text, /abcdef1234567890/);
  assert.match(suggestion.text, /\[redacted\]/);
  f.cleanup();
});

test("renderCoach reports calls and suggestion count and treats an empty report as a finding", () => {
  const populated = renderCoach({
    days: 30,
    calls: 1204,
    suggestions: [{ kind: "rule", text: "fact m#8 seen in 3 sessions — promote?", sessions: 3, n: 3, eventIds: [], memoryId: 8 }],
    trend: null,
  });
  assert.match(populated, /^# opengate coach — last 30 days · 1\.204 calls · 1 suggestions/m);
  assert.match(populated, /Every line above has receipts; nothing here is inferred without one\.$/);
  const empty = renderCoach({ days: 30, calls: 0, suggestions: [], trend: null });
  assert.equal(empty.split("\n").length, 2);
  assert.match(empty, /nothing above threshold — that is a finding, not an error$/);
});

test("coach renders a signed trend after the title when the previous equal window has 100 calls", () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) {
    f.call({
      session: `previous-${i}`,
      command: `previous-${i}`,
      response: i < 10 ? "Error: previous failure" : { stdout: "ok" },
      ts: "2026-08-01T12:00:00.000Z",
    });
    f.call({
      session: `current-${i}`,
      command: `current-${i}`,
      response: i < 6 ? "Error: current failure" : { stdout: "ok" },
      ts: "2026-09-01T12:00:00.000Z",
    });
  }
  const report = f.run({ days: 30, now: new Date("2026-09-16T00:00:00.000Z") });
  assert.equal(report.trend?.previousCalls, 100);
  assert.equal(report.trend?.failuresPct, -40);
  assert.match(renderCoach(report).split("\n")[1]!, /^vs previous 30d: failures −40%/);
  f.cleanup();
});

test("coach omits the trend when the previous window is not populated", () => {
  const f = fixture();
  for (let i = 0; i < 99; i++) {
    f.call({ session: `previous-${i}`, command: `previous-${i}`, ts: "2026-08-01T12:00:00.000Z" });
  }
  const report = f.run({ days: 30, now: new Date("2026-09-16T00:00:00.000Z") });
  assert.equal(report.trend, null);
  assert.doesNotMatch(renderCoach(report), /^vs previous/m);
  f.cleanup();
});

test("friction keyed on a generic shell program is measured but not coached", () => {
  // Measured on the real ledger: `Bash:echo` failed 41× in 18 sessions because
  // compound scripts start with echo — a grouping artefact, not advice.
  const f = fixture();
  for (const session of ["a", "b", "c"]) {
    // The heading is looked past since 20.09 (friction.ts SCAFFOLDING); `cat` is what runs, and it is still generic.
    f.call({ session, command: 'echo "=== X ===" && cat /missing', response: "Error: no" });
    f.call({ session, command: "ssh host 'exit 1'", response: "Error: no" });
  }
  const keys = f.run().suggestions.filter((s) => s.kind === "friction").map((s) => s.text.split("`")[1]);
  assert.deepEqual(keys, ["Bash:ssh"]);
  f.cleanup();
});

test("coach: friction notes in a group the operator silenced stop suggesting a review; an agent's proposal does not silence them", () => {
  const f = fixture();
  try {
    f.call({ session: "a" });
    f.noteStore.add({ kind: "friction", content: "deploy script hangs on the lock", area: "deploy", sessionId: "a" });
    f.call({ session: "b" });
    f.noteStore.add({ kind: "friction", content: "deploy script hangs on the lock", area: "deploy", sessionId: "b" });
    const note = () => f.run().suggestions.find((item) => item.kind === "note");
    assert.match(note()!.text, /2 friction notes in area `deploy`/);
    // an agent's wontfix is a proposal: the suggestion stays
    f.noteStore.setStatus("1", "wontfix", { by: "agent:claude-code" });
    assert.ok(note(), "an agent cannot silence the coach");
    // the operator's wontfix silences it, the notes themselves are still recorded
    f.noteStore.setStatus("1", "wontfix", { by: "operator" });
    assert.equal(note(), undefined);
    assert.equal(f.noteStore.all(10).length, 2);
    f.noteStore.setStatus("1", "open", { by: "operator" });
    assert.ok(note(), "reopened: back in the coach");
  } finally { f.cleanup(); }
});
