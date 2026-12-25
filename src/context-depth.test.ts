import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileContext, factWeight, nearDuplicate } from "./context.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { ReportStore } from "./reports.ts";
import { rmTree } from "./fs.testkit.ts";

const SCOPE = "/p";
const DAY = 86_400_000;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-ctxdepth-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new MemoryStore(ledger);
  const tasks = new TaskStore(ledger);
  const goals = new GoalStore(ledger);
  const notes = new NoteStore(ledger);
  const reports = new ReportStore(ledger);
  let n = 0;
  const source = (sessionId = "s") =>
    ledger.append({
      agent: "test", sessionId, eventType: "PostToolUse", toolName: "Read", cwd: SCOPE,
      payload: { tool_input: { file_path: `/p/f${n++}.ts` } },
    });
  const fact = (content: string, confidence: number, receipts = 1, ageDays = 0) => {
    const ids = Array.from({ length: receipts }, () => source().id);
    const memory = store.add({ kind: "fact", content, scope: SCOPE, confidence, sourceEventIds: ids });
    if (ageDays) {
      ledger.database.prepare("UPDATE memories SET created_at = ? WHERE id = ?")
        .run(new Date(Date.now() - ageDays * DAY).toISOString(), memory.id);
    }
    return memory;
  };
  const compile = (opts: Partial<{ budget: number; golden: Set<number>; since: string; now: number }> = {}) =>
    compileContext({ store, tasks, goals, reports, events: ledger.scanAll(), db: ledger.database }, { scope: SCOPE, ...opts });
  return { dir, ledger, store, tasks, goals, notes, reports, source, fact, compile, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const factIds = (text: string): number[] => [...text.matchAll(/^- \[m#(\d+)\]/gm)].map((m) => Number(m[1]));

test("factWeight: age lowers a fact slowly and boundedly, extra receipts raise it, both deterministic", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const at = (days: number) => new Date(now - days * DAY).toISOString();
  const fresh = factWeight(0.8, at(0), 1, now);
  const old = factWeight(0.8, at(90), 1, now);
  const ancient = factWeight(0.8, at(3650), 1, now);
  assert.equal(fresh, 0.8);
  assert.ok(old < fresh && ancient < old);
  assert.ok(ancient >= 0.8 * 0.7 - 1e-9, "decay is bounded: never more than 30% of the confidence");
  assert.ok(factWeight(0.8, at(0), 3, now) > fresh);
  assert.equal(factWeight(0.8, at(0), 50, now), factWeight(0.8, at(0), 5, now), "receipts saturate at five");
  assert.equal(factWeight(0.8, "not a date", 1, now), 0.8, "an unreadable date means no decay, not NaN");
});

test("an old fact ranks below an equally confident fresh one; a much more confident old fact still wins", () => {
  const f = fixture();
  const old = f.fact("old claim about the build", 0.6, 1, 400);
  const fresh = f.fact("fresh claim about deploys", 0.6);
  const strongOld = f.fact("strong old claim about tests", 0.99, 1, 400);
  assert.deepEqual(factIds(f.compile().text), [strongOld.id, fresh.id, old.id]);
  f.cleanup();
});

test("a fact backed by more receipts outranks an otherwise equal single-receipt fact", () => {
  const f = fixture();
  const single = f.fact("alpha only seen once", 0.7, 1);
  const firm = f.fact("beta seen in three places", 0.7, 3);
  assert.deepEqual(factIds(f.compile().text), [firm.id, single.id]);
  f.cleanup();
});

test("near-duplicate facts collapse onto the best-ranked copy and are counted, not billed as over budget", () => {
  const f = fixture();
  const a = f.fact("The deploy script lives in scripts/deploy.sh and needs the staging flag", 0.7);
  f.fact("the deploy script lives in scripts/deploy.sh, and needs the STAGING flag.", 0.9);
  const other = f.fact("Tests run with node --test and no vitest", 0.6);
  const out = f.compile();
  const ids = factIds(out.text);
  assert.equal(ids.length, 2);
  assert.ok(!ids.includes(a.id), "the lower-ranked copy is the one dropped");
  assert.ok(ids.includes(other.id));
  assert.equal(out.report.duplicates, 1);
  assert.equal(out.report.overBudget, 0);
  assert.match(out.text, /1 duplicate\)/);
  f.cleanup();
});

test("facts that differ in a number are not duplicates", () => {
  const f = fixture();
  f.fact("the staging server listens on port 8080 behind the proxy", 0.8);
  f.fact("the staging server listens on port 8081 behind the proxy", 0.8);
  const out = f.compile();
  assert.equal(factIds(out.text).length, 2);
  assert.equal(out.report.duplicates, undefined);
  assert.ok(!nearDuplicate(new Set(["port", "8080"]), new Set(["port", "8081"])));
  f.cleanup();
});

test("a golden duplicate is the copy that stays, even when its twin has higher confidence", () => {
  const f = fixture();
  f.fact("always run the migration dry run before applying it to production", 0.95);
  const golden = f.fact("Always run the migration dry run before applying it to production.", 0.2);
  const out = f.compile({ golden: new Set([golden.id]) });
  assert.deepEqual(factIds(out.text), [golden.id]);
  f.cleanup();
});

test("a since-note that restates a standing fact is dropped; a different note stays", () => {
  const f = fixture();
  const before = new Date(Date.now() - DAY).toISOString();
  f.fact("the nightly backup job is configured in cron under the deploy user", 0.8);
  f.source("n");
  f.notes.add({ kind: "friction", content: "The nightly backup job is configured in cron under the deploy user.", sessionId: "n" });
  f.notes.add({ kind: "friction", content: "pnpm install hangs behind the proxy until the registry is set", sessionId: "n" });
  const out = f.compile({ since: before });
  assert.equal(out.report.since.notes, 1);
  assert.equal(out.report.duplicates, 1);
  assert.match(out.text, /pnpm install hangs/);
  assert.doesNotMatch(out.text, /\[n#\d+\] friction — The nightly/);
  f.cleanup();
});

test("budget adherence: no budget from 0 to the cap is ever exceeded with duplicates, decay, notes and every class competing", () => {
  const f = fixture();
  f.goals.add({ content: "ship the thing", scope: SCOPE, sessionId: "s" });
  for (let i = 0; i < 12; i++) f.fact(`topic-${i} ${"detail ".repeat(5 + (i % 4) * 9)}`, 0.5 + i / 40, 1 + (i % 3), i * 30);
  for (let i = 0; i < 4; i++) f.fact(`topic-3 ${"detail ".repeat(5 + 27)}`, 0.4, 1, i); // twins of topic-3 (number tokens equal)
  for (let i = 0; i < 4; i++) { f.source(`t${i}`); f.tasks.add({ content: `task ${i} ${"x ".repeat(i * 10)}`, scope: SCOPE, sessionId: `t${i}` }); }
  f.source("n");
  for (let i = 0; i < 4; i++) f.notes.add({ kind: "friction", content: `note ${i} ${"word ".repeat(i * 15)}`, sessionId: "n" });
  const since = new Date(Date.now() - 400 * DAY).toISOString();
  for (const budget of [0, 1, 20, 45, 80, 120, 200, 350, 500, 800, 1500, 4000, 8000, 99999]) {
    for (const withSince of [false, true]) {
      const out = f.compile({ budget, ...(withSince ? { since } : {}), now: Date.now() + 200 * DAY });
      const cap = Math.min(8000, budget);
      // Below the fixed header+footer no item may be listed; the frame itself is always printed.
      const items = out.text.split("\n").filter((l) => l.startsWith("- ["));
      assert.ok(out.report.tokens <= cap || items.length === 0, `budget=${budget} since=${withSince} tokens=${out.report.tokens}`);
      assert.ok(!out.text.split("\n").some((l) => /^- \[m#\d+\]$/.test(l)), "no half lines");
    }
  }
  // Same inputs, same clock → byte-identical output.
  const now = Date.now();
  assert.equal(f.compile({ budget: 500, now }).text, f.compile({ budget: 500, now }).text);
  f.cleanup();
});
