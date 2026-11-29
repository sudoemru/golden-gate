import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { continuity, renderContinuity } from "./continuity.ts";
import { rmTree } from "./fs.testkit.ts";

function build(spec: Array<{ s: string; read?: string; write?: string; ts: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "og-cont-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  spec.forEach((x, i) =>
    ledger.append(
      { agent: "claude-code", sessionId: x.s, eventType: "PostToolUse",
        toolName: x.write ? "Write" : "Read", cwd: "/p",
        payload: { tool_input: { file_path: x.write ?? x.read } } },
      { ts: x.ts, sourceUuid: `u${i}` },
    ),
  );
  const events = ledger.scanAll();
  ledger.close();
  rmTree(dir);
  return events;
}

const T = (n: number) => `2026-08-0${n}T10:00:00.000Z`;

test("reading something twice in ONE session is not counted", () => {
  // Prompt caching already handles this. Counting it would be dishonest, and it
  // is the single easiest way to inflate this number.
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "a", read: "/p/x.ts", ts: T(2) },
  ]));
  assert.equal(r.rediscoveries, 0);
});

test("a second session reading the same unchanged thing is a rediscovery", () => {
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/x.ts", ts: T(2) },
  ]));
  assert.equal(r.rediscoveries, 1);
  assert.equal(r.items[0]!.sessions, 2);
});

test("re-reading a file that CHANGED is work, not rediscovery", () => {
  // The condition that keeps the number defensible.
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", write: "/p/x.ts", ts: T(2) },
    { s: "c", read: "/p/x.ts", ts: T(3) },
  ]));
  assert.equal(r.rediscoveries, 0);
  assert.equal(r.excludedChanged, 1);
});

test("after a change and a fresh read, the NEXT session rediscovers again", () => {
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", write: "/p/x.ts", ts: T(2) },
    { s: "c", read: "/p/x.ts", ts: T(3) },
    { s: "d", read: "/p/x.ts", ts: T(4) },
  ]));
  assert.equal(r.rediscoveries, 1);
  assert.equal(r.excludedChanged, 1);
});

test("the first session to read something is never charged", () => {
  const r = continuity(build([{ s: "a", read: "/p/x.ts", ts: T(1) }]));
  assert.equal(r.rediscoveries, 0);
  assert.equal(r.analysableReads, 1);
});

test("different files never count against each other", () => {
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/y.ts", ts: T(2) },
  ]));
  assert.equal(r.rediscoveries, 0);
});

test("time decides, not row order", () => {
  // After `import`, a backfilled row can carry a lower id than a live one from
  // months later. An id-ordered walk would call June "after" September.
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: "2026-09-05T10:00:00.000Z" },
    { s: "b", write: "/p/x.ts", ts: "2026-06-01T10:00:00.000Z" },
    { s: "c", read: "/p/x.ts", ts: "2026-09-06T10:00:00.000Z" },
  ]));
  // The write happened in June, BEFORE the September read, so the September
  // re-read is a genuine rediscovery rather than an excluded change.
  assert.equal(r.rediscoveries, 1);
  assert.equal(r.excludedChanged, 0);
});

test("the report states its own ceiling, in the body", () => {
  // The failure mode here is a number quoted without its limit. If this line
  // ever moves to a footnote or disappears, the test fails.
  const out = renderContinuity(continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/x.ts", ts: T(2) },
  ])));
  assert.match(out, /CEILING, not a saving/);
  assert.match(out, /facts, not file contents/);
});

test("no dollar figure is emitted", () => {
  // Deliberate. The honest comparison is against what distillation actually
  // costs, which distill reports as a real billed number.
  const out = renderContinuity(continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/x.ts", ts: T(2) },
  ])));
  assert.doesNotMatch(out, /\$/);
});

test("an empty window says so rather than reporting zero percent", () => {
  assert.match(renderContinuity(continuity([])), /Not enough readable history/);
});

test("the report says what its percentage is a percentage OF", () => {
  // A rate quoted without its denominator is the easiest way for an honest
  // number to become a dishonest one. On real data only ~9% of events are
  // classifiable as reads, and the uncovered majority is shell work.
  const out = renderContinuity(continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/x.ts", ts: T(2) },
  ])));
  assert.match(out, /Coverage: \d+ of \d+ events/);
});


test("a session re-reading its OWN file is not rediscovery, even after another session read it", () => {
  // The failure this replaces: the second clause also counted a re-read by a
  // session that had already read the file, whenever any other session had too.
  // That is in-session repetition — the thing the rule at the top of
  // continuity.ts forbids counting, and prompt caching already handles it.
  // It inflated the headline number, which is the direction that discredits
  // the whole measurement.
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },   // first ever: free
    { s: "b", read: "/p/x.ts", ts: T(2) },   // another session: rediscovery
    { s: "a", read: "/p/x.ts", ts: T(3) },   // session a again: NOT rediscovery
    { s: "a", read: "/p/x.ts", ts: T(4) },   // and again: still not
  ]));
  assert.equal(r.rediscoveries, 1);
  assert.equal(r.items[0].sessions, 2);
});

test("a third session is still a rediscovery", () => {
  // Tightening the rule must not stop it counting what it should.
  const r = continuity(build([
    { s: "a", read: "/p/x.ts", ts: T(1) },
    { s: "b", read: "/p/x.ts", ts: T(2) },
    { s: "c", read: "/p/x.ts", ts: T(3) },
  ]));
  assert.equal(r.rediscoveries, 2);
});
