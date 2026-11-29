import { test } from "node:test";
import assert from "node:assert/strict";
import type { Memory } from "./memory.ts";
import { DUPLICATE_MIN, findDuplicates, renderDuplicates, similarity } from "./fact-duplicates.ts";

const fact = (id: number, content: string, extra: Partial<Memory> = {}): Memory => ({
  id, kind: "fact", content, scope: "/repo", confidence: 0.5, sourceEventIds: [1],
  createdAt: "2026-09-20T00:00:00.000Z", supersededBy: null, ...extra,
});

const FILLER = [
  fact(900, "The ledger is a hash-chained SQLite journal of agent events."),
  fact(901, "Policy is written in a Cedar subset and compiled to JSON ahead of time."),
  fact(902, "The panel is local, read-only and bound to the loopback interface."),
  fact(903, "Distillation turns ledger events into cited facts using the operator's own model."),
];

test("the same sentence said twice is one cluster; the newest stands", () => {
  const facts = [
    fact(1, "Code and commit messages are in English; operator communication is in Turkish."),
    fact(7, "Code, comments, and commit messages are in English; operators communicate with the system in Turkish."),
    ...FILLER,
  ];
  const r = findDuplicates(facts, {});
  assert.deepEqual(r.same.map((c) => [c.keep, c.retire]), [[7, [1]]]);
  assert.equal(r.differs.length, 0);
});

test("near-identical facts that differ in a number are NOT duplicates — they are listed for a human, with what differs", () => {
  const facts = [
    fact(1, "The test suite is run with npm test and currently contains 1083 passing tests."),
    fact(7, "The test suite is run with npm test and currently contains 1128 passing tests."),
    ...FILLER,
  ];
  const r = findDuplicates(facts, {});
  assert.equal(r.same.length, 0);
  assert.deepEqual(r.differs.map((d) => [d.newer, d.older, d.onlyNewer, d.onlyOlder]), [[7, 1, ["1128"], ["1083"]]]);
});

test("a count spelled as a word differs too: seven adapters is not eight adapters", () => {
  const facts = [
    fact(1, "The project implements seven harness adapters in src/adapters.ts."),
    fact(7, "The project implements eight harness adapters in src/adapters.ts."),
    ...FILLER,
  ];
  const r = findDuplicates(facts, {});
  assert.equal(r.same.length, 0);
  assert.equal(r.differs.length, 1);
});

test("facts about different things are left alone, however common their words", () => {
  const r = findDuplicates(FILLER, {});
  assert.equal(r.same.length + r.differs.length, 0);
  assert.ok(similarity(FILLER[0]!, FILLER[1]!, FILLER) < DUPLICATE_MIN);
});

test("three copies are one cluster, not three pairs; kinds do not mix; superseded and out-of-scope facts are out", () => {
  const S = "Tests are run with npm test using the node:test runner on src/*.test.ts files.";
  const facts = [
    fact(1, S), fact(2, S + " "), fact(3, S.replace("Tests are", "Tests get")),
    fact(4, S, { kind: "preference" }),
    fact(5, S, { supersededBy: 3 }),
    fact(6, S, { scope: "/elsewhere" }),
    fact(8, S, { scope: "/repo/.claude/worktrees/agent-1" }),
    ...FILLER,
  ];
  const r = findDuplicates(facts, { scope: "/repo" });
  assert.deepEqual(r.same.map((c) => [c.keep, c.retire]), [[8, [1, 2, 3]]]);
});

test("the report prints runnable supersede lines for duplicates and none for facts that differ", () => {
  const facts = [
    fact(1, "Code and commit messages are in English; operator communication is in Turkish."),
    fact(7, "Code, comments, and commit messages are in English; operators communicate with the system in Turkish."),
    fact(11, "The test suite is run with npm test and currently contains 1083 passing tests."),
    fact(17, "The test suite is run with npm test and currently contains 1128 passing tests."),
    ...FILLER,
  ];
  const text = renderDuplicates(findDuplicates(facts, {}), new Map(facts.map((m) => [m.id, m])));
  assert.match(text, /opengate fact supersede 1 7/);
  assert.doesNotMatch(text, /opengate fact supersede 11 17/);
  assert.match(text, /#17 vs #11.*1128.*1083/s);
});

test("'zero dependencies' and 'no dependencies' are the same claim, not a difference", () => {
  const facts = [fact(1, "The project has no runtime dependencies at all."), fact(7, "The project has zero runtime dependencies at all."), ...FILLER];
  const r = findDuplicates(facts, {});
  assert.deepEqual(r.same.map((c) => [c.keep, c.retire]), [[7, [1]]]);
  assert.equal(r.differs.length, 0);
});
