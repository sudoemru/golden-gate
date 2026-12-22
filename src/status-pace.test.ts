/** The pace row on `opengate status`: read from the snapshots on file, shown only while pace is on, never a write. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderStatus, statusReport } from "./status.ts";

const NOW = Date.parse("2026-12-20T00:00:00.000Z");

function home(pace: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "og-status-pace-"));
  if (pace !== undefined) writeFileSync(join(dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], pace }));
  mkdirSync(join(dir, "pace"));
  const snap = { ts: NOW - 60_000, provider: "claude", source: "manual", weekly: { usedPct: 80, resetAt: NOW + 48 * 3_600_000 }, fiveHour: null };
  writeFileSync(join(dir, "pace", "snapshots.jsonl"), JSON.stringify(snap) + "\n");
  return dir;
}

test("status: no pace row while pace is off (the default), even with readings on file", () => {
  for (const pace of [undefined, { enabled: false }, { enabled: "yes" }]) {
    const r = statusReport(home(pace), "9.9.9", { now: NOW });
    assert.equal(r.pace, null);
    assert.doesNotMatch(renderStatus(r), /^\s+pace\s/m);
  }
});

test("status: with pace on, one row with mode, effort, used % and time left per provider; reading it writes nothing", () => {
  const dir = home({ enabled: true, timezone: "UTC" });
  const before = readdirSync(join(dir, "pace")).sort();
  const r = statusReport(dir, "9.9.9", { now: NOW });
  assert.match(r.pace!, /^claude conserve → effort medium \(80% used, 2\.0d left\) — tavana \d\d\.\d\d \d\d:\d\d varılır · codex no recommendation \(no-data\)$/);
  assert.match(renderStatus(r), /^  pace      claude conserve → effort medium \(80% used, 2\.0d left\) — tavana \d\d\.\d\d \d\d:\d\d varılır · codex no recommendation \(no-data\) \(opengate pace\)$/m);
  assert.deepEqual(readdirSync(join(dir, "pace")).sort(), before, "no state, no env.sh: status only reads");
});
