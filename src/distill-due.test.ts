import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { BACKOFF_HOURS, decideDue, distilledSince, dueSince, FAILED_BEFORE_BACKOFF, parseDue } from "./distill-due.ts";

const ledger = () => new Ledger(join(mkdtempSync(join(tmpdir(), "og-due-")), "ledger.db"));
const run = (l: Ledger, payload: Record<string, unknown>) =>
  l.append({ agent: "opengate", sessionId: "s", eventType: "DistillRun", payload });

test("parseDue accepts HH:MM and nothing else", () => {
  assert.deepEqual(parseDue("09:30"), { hour: 9, minute: 30 });
  assert.deepEqual(parseDue("23:59"), { hour: 23, minute: 59 });
  for (const bad of ["9:30", "24:00", "09:60", "daily@09:30", ""]) assert.equal(parseDue(bad), null, bad);
});

test("dueSince is today's HH:MM once it has passed, yesterday's before it", () => {
  const due = { hour: 9, minute: 30 };
  const after = new Date(2026, 8, 24, 18, 0);
  assert.equal(dueSince(due, after).getTime(), new Date(2026, 8, 24, 9, 30).getTime());
  const before = new Date(2026, 8, 24, 8, 0);
  assert.equal(dueSince(due, before).getTime(), new Date(2026, 8, 23, 9, 30).getTime());
});

test("a run whose batches all failed does not count as done; one that completed (even learning nothing) does", () => {
  const l = ledger();
  const since = new Date(Date.now() - 60_000);
  run(l, { accepted: 0, failed: 3, failureReason: "claude CLI killed by timeout" });
  assert.equal(distilledSince(l, since), false, "the dark-wake failure must be retried");
  run(l, { accepted: 0, failed: 0 });
  assert.equal(distilledSince(l, since), true, "nothing new is still done");
  assert.equal(distilledSince(l, new Date(Date.now() + 60_000)), false, "a run before the due time does not count");
  l.close();
});

test("decideDue: not due after a completed run; offline skips without spending; online and due runs", async () => {
  const l = ledger();
  const now = new Date();
  const due = { hour: now.getHours(), minute: 0 };
  let probes = 0;
  const offline = async () => { probes++; return false; };
  const online = async () => { probes++; return true; };

  const skipped = await decideDue(l, due, { now, needsNetwork: true, probe: offline });
  assert.equal(skipped.run, false);
  assert.match((skipped as { why: string }).why, /offline/);
  assert.deepEqual(await decideDue(l, due, { now, needsNetwork: true, probe: online }), { run: true });
  assert.deepEqual(await decideDue(l, due, { now, needsNetwork: false, probe: offline }), { run: true }, "a local model needs no network");

  run(l, { accepted: 4, failed: 0 });
  const before = probes;
  const done = await decideDue(l, due, { now, needsNetwork: true, probe: online });
  assert.equal(done.run, false);
  assert.match((done as { why: string }).why, /not due/);
  assert.equal(probes, before, "once done, the network is not even probed");
  l.close();
});

test("after repeated failed runs the next attempt backs off instead of retrying every hour (28.09: 12 runs, 0 learned)", async () => {
  const l = ledger();
  const due = { hour: 0, minute: 0 };
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const at = (h: number) => new Date(day.getTime() + h * 3_600_000);
  const online = async () => true;
  for (let i = 0; i < FAILED_BEFORE_BACKOFF; i++) {
    l.append({ agent: "opengate", sessionId: "s", eventType: "DistillRun", payload: { failed: 3, accepted: 0 } }, { ts: at(8 + i).toISOString() });
  }
  const lastFailure = 8 + FAILED_BEFORE_BACKOFF - 1;
  const soon = await decideDue(l, due, { now: at(lastFailure + 1), needsNetwork: true, probe: online });
  assert.equal(soon.run, false);
  assert.match(!soon.run ? soon.why : "", /backing off/);
  assert.deepEqual(await decideDue(l, due, { now: at(lastFailure + BACKOFF_HOURS + 0.1), needsNetwork: true, probe: online }), { run: true });
  // Fewer failures than the threshold still retry the next hour.
  const fresh = ledger();
  fresh.append({ agent: "opengate", sessionId: "s", eventType: "DistillRun", payload: { failed: 3, accepted: 0 } }, { ts: at(8).toISOString() });
  assert.deepEqual(await decideDue(fresh, due, { now: at(9), needsNetwork: true, probe: online }), { run: true });
});
