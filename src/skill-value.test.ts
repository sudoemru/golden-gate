import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { analyze } from "./waste.ts";
import { MIN_ANALYSABLE, renderSkillValue, repeatRateOf, skillValue, windowsFor } from "./skill-value.ts";
import { rmTree } from "./fs.testkit.ts";

function build(spec: Array<{ session?: string; skill?: string; read?: string; write?: string; compact?: boolean }>) {
  const dir = mkdtempSync(join(tmpdir(), "og-sv-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (const s of spec) {
    const session = s.session ?? "s1";
    if (s.skill) {
      ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Skill",
        cwd: "/p", payload: { tool_input: { skill: s.skill } } });
    } else if (s.compact) {
      ledger.append({ agent: "claude-code", sessionId: session, eventType: "PreCompact", toolName: null, cwd: "/p" });
    } else if (s.write) {
      ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Write",
        cwd: "/p", payload: { tool_input: { file_path: s.write } } });
    } else {
      ledger.append({ agent: "claude-code", sessionId: session, eventType: "PostToolUse", toolName: "Read",
        cwd: "/p", payload: { tool_input: { file_path: s.read } } });
    }
  }
  const events = ledger.scanAll();
  ledger.close();
  rmTree(dir);
  return events;
}

test("a window is the work that followed the load, in that session only", () => {
  const events = build([
    { skill: "alpha" }, { read: "/a" }, { read: "/b" },
    { session: "s2", read: "/z" },
  ]);
  const w = windowsFor(events).get("alpha")!;
  assert.equal(w.length, 1);
  assert.equal(w[0]!.events.length, 2);
  // s2's work is not this load's doing.
  assert.ok(!w[0]!.events.some((e) => e.sessionId === "s2"));
});

test("a window ends at the next skill, so two skills do not share credit", () => {
  const events = build([
    { skill: "alpha" }, { read: "/a" },
    { skill: "beta" }, { read: "/b" }, { read: "/c" },
  ]);
  const w = windowsFor(events);
  assert.equal(w.get("alpha")![0]!.events.length, 1);
  assert.equal(w.get("beta")![0]!.events.length, 2);
});

test("re-reading the same file after a load counts as a repeat", () => {
  const r = repeatRateOf(build([{ read: "/a" }, { read: "/b" }, { read: "/a" }]));
  assert.equal(r.analysable, 3);
  assert.equal(r.rate, 1 / 3);
});

test("a write clears the repeat, because the file changed", () => {
  const r = repeatRateOf(build([{ read: "/a" }, { write: "/a" }, { read: "/a" }]));
  assert.equal(r.rate, 0);
});

test("nothing analysable yields null, not a confident zero", () => {
  // Reporting 0% from no data is the inflation this project exists to avoid.
  assert.equal(repeatRateOf(build([{ compact: true }])).rate, null);
});

test("loading the same skill twice in a session is counted as a re-load", () => {
  const events = build([{ skill: "alpha" }, { read: "/a" }, { skill: "alpha" }, { read: "/b" }]);
  const s = skillValue(events).skills.find((x) => x.skill === "alpha")!;
  assert.equal(s.invocations, 2);
  assert.equal(s.sessions, 1);
  assert.equal(s.reloads, 1);
});

test("the same skill in two sessions is two sessions and no re-load", () => {
  const events = build([
    { skill: "alpha" }, { read: "/a" },
    { session: "s2", skill: "alpha" }, { session: "s2", read: "/b" },
  ]);
  const s = skillValue(events).skills.find((x) => x.skill === "alpha")!;
  assert.equal(s.sessions, 2);
  assert.equal(s.reloads, 0);
});

test("a compaction after a load is recorded — context re-summarised is pure loss", () => {
  const events = build([{ skill: "alpha" }, { read: "/a" }, { compact: true }]);
  assert.equal(skillValue(events).skills[0]!.compactions, 1);
});

test("the baseline is exactly what `waste` would report, or the comparison is meaningless", () => {
  // The whole claim is "this skill's window vs YOUR baseline". If the two are
  // computed by different rules the delta compares apples to oranges, and the
  // number would be worse than having none.
  const events = build([
    { read: "/a" }, { read: "/a" }, { skill: "alpha" }, { read: "/b" }, { read: "/a" },
    { write: "/b" }, { read: "/b" }, { read: "/c" }, { read: "/c" },
  ]);
  const mine = skillValue(events);
  const theirs = analyze(events);
  assert.equal(mine.baselineRepeatRate, theirs.redundancyRate);
});

test("a thin sample is refused a rating rather than given a shaky one", () => {
  const events = build([{ skill: "alpha" }, { read: "/a" }, { read: "/a" }]);
  const out = renderSkillValue(skillValue(events));
  assert.match(out, /too few analysable calls/);
  // 2 calls must not produce a confident-looking 50%.
  assert.doesNotMatch(out, /↑|↓/);
});

test("a sample above the floor does get a delta against the baseline", () => {
  const reads = Array.from({ length: MIN_ANALYSABLE + 4 }, (_, i) => ({ read: `/f${i % 3}` }));
  const out = renderSkillValue(skillValue(build([{ skill: "alpha" }, ...reads])));
  assert.doesNotMatch(out, /too few analysable/);
  // The positive half: the skill is listed WITH a rate and a comparison. Without
  // this the test also passed on "No skills invoked", which renders neither.
  assert.match(out, /alpha\s+\d+ session/);
  assert.match(out, /repeat\s+\d+%/);
  assert.match(out, /↑|↓|same/);
});

test("the report refuses to call a correlation a verdict", () => {
  // The one line that keeps this honest. If it goes, the command starts making
  // a causal claim the data cannot support.
  const out = renderSkillValue(skillValue(build([{ skill: "alpha" }, { read: "/a" }])));
  assert.match(out, /Association, not causation/);
});
