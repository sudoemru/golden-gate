import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import {
  ScheduleError,
  ScheduleStore,
  mergeCrontab,
  nextRun,
  planSchedule,
} from "./schedule.ts";
import { rmTree } from "./fs.testkit.ts";

const bin = "/opt/open gate/bin/opengate";

test("the macOS daily planner writes the resolved binary and calendar time", () => {
  const plan = planSchedule(
    { name: "maintain", spec: "daily@03:40", argv: [bin, "maintain"] },
    "darwin", "/Users/a", bin,
  );
  assert.equal(plan.path, "/Users/a/Library/LaunchAgents/com.opengate.maintain.plist");
  assert.match(plan.content, /<key>Hour<\/key>\s*<integer>3<\/integer>/);
  assert.match(plan.content, /<key>Minute<\/key>\s*<integer>40<\/integer>/);
  assert.match(plan.content, /\/opt\/open gate\/bin\/opengate/);
  assert.match(plan.content, /<key>StandardOutPath<\/key>\s*<string>[^<]*schedule-maintain\.log</);
  // stderr goes to its own file: launchd does not append, and one file shared by two descriptors loses one of them.
  assert.match(plan.content, /<key>StandardErrorPath<\/key>\s*<string>[^<]*schedule-maintain\.err\.log</);
  assert.match(plan.install[0]!, /^launchctl bootout /);
  assert.match(plan.install[1]!, /^launchctl bootstrap /);
});

test("the macOS weekly planner maps cron Monday to launchd weekday 2", () => {
  const plan = planSchedule(
    { name: "weekly", spec: "weekly@1:04:15", argv: [bin, "maintain", "--vacuum"] },
    "darwin", "/Users/a", bin,
  );
  assert.match(plan.content, /<key>Weekday<\/key>\s*<integer>2<\/integer>/);
  assert.match(plan.content, /<key>Hour<\/key>\s*<integer>4<\/integer>/);
  assert.match(plan.content, /<key>Minute<\/key>\s*<integer>15<\/integer>/);
});

test("the planner refuses a command whose argv zero is not this opengate binary", () => {
  assert.throws(
    () => planSchedule({ name: "bad", spec: "hourly", argv: ["/bin/sh", "-c", "date"] }, "darwin", "/Users/a", bin),
    (error: unknown) => error instanceof ScheduleError && /only run opengate/.test(error.message),
  );
});

test("Linux crontab merge replaces one tagged job, preserves others, and is idempotent", () => {
  const before = "MAILTO=ops@example.test\n0 1 * * * backup\n# opengate:old\n5 2 * * * /old/opengate maintain\n";
  const line = "40 3 * * * '/opt/open gate/bin/opengate' 'maintain'";
  const once = mergeCrontab(before, "old", line);
  const twice = mergeCrontab(once, "old", line);
  assert.equal(once, twice);
  assert.match(once, /MAILTO=ops@example\.test/);
  assert.match(once, /0 1 \* \* \* backup/);
  assert.doesNotMatch(once, /\/old\/opengate/);
  assert.equal(once.match(/# opengate:old/g)?.length, 1);
});

test("schedule store add, list, and remove round-trip with session receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-schedule-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { n: 1 } });
    ledger.append({ agent: "a", sessionId: "other", eventType: "PostToolUse", toolName: "Read", payload: { n: 2 } });
    const store = new ScheduleStore(ledger);
    const added = store.add({
      name: "maintain", spec: "hourly", argv: [bin, "maintain"], path: "/tmp/job", sessionId: "s",
    });
    assert.deepEqual(added.sourceEventIds, [1]);
    assert.deepEqual(store.all(), [added]);
    assert.equal(store.remove("maintain"), true);
    assert.deepEqual(store.all(), []);
    assert.equal((ledger.database.prepare("SELECT count(*) AS n FROM schedule_sources").get() as { n: number }).n, 0);
    assert.equal(store.remove("maintain"), false);
  } finally {
    ledger.close();
    rmTree(dir);
  }
});

test("nextRun computes hourly, daily, and weekly schedules", () => {
  const now = new Date(2026, 8, 14, 3, 50, 30); // Monday
  assert.equal(nextRun("hourly", now).getTime(), new Date(2026, 8, 14, 4, 0, 0).getTime());
  assert.equal(nextRun("daily@03:40", now).getTime(), new Date(2026, 8, 15, 3, 40, 0).getTime());
  assert.equal(nextRun("weekly@1:04:15", now).getTime(), new Date(2026, 8, 14, 4, 15, 0).getTime());
});

test("the planner writes the absolute node runtime before the binary — launchd has no PATH to find it", () => {
  // Measured 17.09: the first real run failed with `env: node: No such file or directory`.
  const plan = planSchedule(
    { name: "maintain", spec: "daily@03:40", argv: [bin, "maintain"] },
    "darwin", "/Users/a", bin, "/opt/node/bin/node",
  );
  const order = plan.content.indexOf("/opt/node/bin/node");
  assert.ok(order > 0 && order < plan.content.indexOf(bin), "node runtime precedes the opengate binary");
  const cron = planSchedule({ name: "maintain", spec: "hourly", argv: [bin, "maintain"] }, "linux", "/home/a", bin, "/opt/node/bin/node");
  assert.match(cron.content, /'\/opt\/node\/bin\/node' '\/opt\/open gate\/bin\/opengate' 'maintain'/);
  const live = planSchedule({ name: "maintain", spec: "hourly", argv: [bin, "maintain"] }, "darwin", "/Users/a", bin);
  assert.ok(live.content.includes(process.execPath), "defaults to the running node");
});
