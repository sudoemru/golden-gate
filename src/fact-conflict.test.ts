import { test } from "node:test";
import assert from "node:assert/strict";
import type { Memory } from "./memory.ts";
import { fakeJudge, type Judge, type Question } from "./judge.ts";
import { CONFLICT_NEIGHBOURS, conflictPairs, findConflicts, runFactConflicts } from "./fact-conflict.ts";

const fact = (id: number, content: string, extra: Partial<Memory> = {}): Memory => ({
  id, kind: "fact", content, scope: "/tmp/project", confidence: 0.8, sourceEventIds: [1],
  createdAt: "2026-09-19T00:00:00.000Z", supersededBy: null, ...extra,
});

type Seen = { state: string; questions: Question[] }[];
const judgeBy = (p: (anchor: string, statement: string) => number, seen?: Seen): Judge => ({
  ...fakeJudge({}),
  ask: async (state, questions) => {
    seen?.push({ state, questions });
    return { ok: true, ms: 2, inputChars: state.length, answers: questions.map((q) => ({ id: q.id, type: "bool" as const, p: p(state, q.text) })) };
  },
});

const THREE = "Three harnesses are verified live: Claude Code, Codex and Cursor.";
const TWO = "Only two harnesses are verified live: Claude Code and Codex.";
const OTHER = "The ledger is a hash-chained SQLite table of events.";

test("pairs are facts that talk about the same thing; unrelated facts are never asked about", () => {
  const pairs = conflictPairs([fact(1, THREE), fact(2, OTHER), fact(3, TWO)], {});
  assert.deepEqual(pairs.map((p) => [p.anchor.id, p.neighbours.map((n) => n.id)]), [[3, [1]]]);
});

test("each pair is asked once, newer fact as the anchor", async () => {
  const seen: Seen = [];
  await findConflicts([fact(1, THREE), fact(3, TWO)], judgeBy(() => 0, seen), { timeoutMs: 50 });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.state, /Only two harnesses/);
  assert.match(seen[0]!.questions[0]!.text, /Three harnesses/);
});

test("a pair the judge says cannot both be true is flagged, newer and older named", async () => {
  const { report } = await findConflicts([fact(1, THREE), fact(2, OTHER), fact(3, TWO)], judgeBy(() => 0.92), { timeoutMs: 50 });
  assert.deepEqual(report.flagged, [{ newer: 3, older: 1, p: 0.92 }]);
  assert.equal(report.pairs, 1);
});

test("a project's worktrees are the same project; another project is not", () => {
  const facts = [
    fact(1, THREE, { scope: "/tmp/project/.claude/worktrees/agent-1" }),
    fact(3, TWO),
    fact(4, THREE, { scope: "/tmp/projectile" }),
  ];
  const pairs = conflictPairs(facts, { scope: "/tmp/project" });
  assert.deepEqual(pairs.map((p) => [p.anchor.id, p.neighbours.map((n) => n.id)]), [[3, [1]]]);
});

test("superseded facts are out; neighbours per anchor are bounded", () => {
  const many = Array.from({ length: CONFLICT_NEIGHBOURS + 4 }, (_, i) => fact(i + 1, `${THREE} variant${i}`));
  const pairs = conflictPairs([...many, fact(90, THREE, { supersededBy: 91 }), fact(99, TWO)], {});
  const anchor = pairs.find((p) => p.anchor.id === 99)!;
  assert.equal(anchor.neighbours.length, CONFLICT_NEIGHBOURS);
  assert.ok(!pairs.some((p) => p.anchor.id === 90 || p.neighbours.some((n) => n.id === 90)));
});

test("a critical finding keeps the whole call home; a failing judge flags nothing", async () => {
  const seen: Seen = [];
  const secret = "sk-" + "A1".repeat(12);
  const a = await findConflicts([fact(1, `${THREE} key ${secret}`), fact(3, TWO)], judgeBy(() => 1, seen), { timeoutMs: 50 });
  assert.equal(seen.length, 0);
  assert.equal(a.report.critical, 1);
  const b = await findConflicts([fact(1, THREE), fact(3, TWO)], fakeJudge({ fail: "error" }), { timeoutMs: 50 });
  assert.equal(b.report.failed, 1);
  assert.equal(b.report.flagged.length, 0);
});

test("without --send nothing is asked", async () => {
  const seen: Seen = [];
  const out = await runFactConflicts([fact(1, THREE), fact(3, TWO)], judgeBy(() => 1, seen), { send: false, timeoutMs: 50 });
  assert.equal(out.kind, "dry-run");
  assert.equal(seen.length, 0);
  assert.match(out.text, /1 pair/);
});

test("the report names both ids of a flagged pair", async () => {
  const out = await runFactConflicts([fact(1, THREE), fact(3, TWO)], judgeBy(() => 0.9), { send: true, timeoutMs: 50 });
  assert.equal(out.kind, "report");
  assert.match(out.text, /#3.*#1/);
});

test("p = 0.5 is a judge with no opinion, never a flag", async () => {
  // Measured 20.09.2026: llama3.1:8b answered exactly 0.5 for 348 of 377 real pairs.
  const { report } = await findConflicts([fact(1, THREE), fact(3, TWO)], judgeBy(() => 0.5), { timeoutMs: 50 });
  assert.equal(report.flagged.length, 0);
  assert.equal(report.noOpinion, 1);
});
