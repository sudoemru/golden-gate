import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addSnapshots, claudeSnapshot, codexSnapshot, readCodexLogs, readSnapshots, snapshotsPath } from "./pace-data.ts";
import type { Snapshot } from "./pace.ts";

// SYNTHETIC fixtures: the field names are the ones the tools write (checked read-only on a real host and against the
// Claude Code status line documentation); every value is made up.
const T = Date.UTC(2026, 11, 20, 8, 0);

function codexLine(over: Record<string, unknown> = {}, at = T): Record<string, unknown> {
  return {
    timestamp: new Date(at).toISOString(), ordinal: 7, type: "event_msg",
    payload: {
      type: "token_count", info: { total_token_usage: { input_tokens: 1, output_tokens: 1 } },
      rate_limits: {
        limit_id: "codex", limit_name: null,
        primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1798000000 },
        secondary: { used_percent: 41, window_minutes: 10080, resets_at: 1798400000 },
        credits: { has_credits: false, unlimited: false, balance: "0" }, plan_type: "pro", ...over,
      },
    },
  };
}

test("codexSnapshot: token_count rate limits → weekly and 5-hour windows, epoch seconds → ms", () => {
  const s = codexSnapshot(codexLine())!;
  assert.deepEqual(s, {
    ts: T, provider: "codex", source: "codex-log",
    weekly: { usedPct: 41, resetAt: 1798400000_000 }, fiveHour: { usedPct: 12.5, resetAt: 1798000000_000 },
  });
});

test("codexSnapshot tells the windows apart by their length, not by their slot", () => {
  const swapped = codexSnapshot(codexLine({
    primary: { used_percent: 41, window_minutes: 10080, resets_at: 1798400000 },
    secondary: { used_percent: 12.5, window_minutes: 300, resets_at: 1798000000 },
  }))!;
  assert.equal(swapped.weekly!.usedPct, 41);
  assert.equal(swapped.fiveHour!.usedPct, 12.5);
  // No length at all: primary is the short window, secondary the weekly one.
  const bare = codexSnapshot(codexLine({ primary: { used_percent: 5, resets_at: 1798000000 }, secondary: { used_percent: 60, resets_at: 1798400000 } }))!;
  assert.equal(bare.fiveHour!.usedPct, 5);
  assert.equal(bare.weekly!.usedPct, 60);
  // Only a weekly window (a plan without the short one).
  const onlyWeekly = codexSnapshot(codexLine({ primary: null }))!;
  assert.equal(onlyWeekly.fiveHour, null);
  assert.equal(onlyWeekly.weekly!.usedPct, 41);
});

test("codexSnapshot: the older relative `resets_in_seconds` is read against the event's own time", () => {
  const s = codexSnapshot(codexLine({ primary: { used_percent: 10, window_minutes: 300, resets_in_seconds: 3600 }, secondary: { used_percent: 20, window_minutes: 10080, resets_in_seconds: 86400 } }))!;
  assert.equal(s.fiveHour!.resetAt, T + 3600_000);
  assert.equal(s.weekly!.resetAt, T + 86_400_000);
});

test("codexSnapshot refuses what is not a reading of the plan's own limit", () => {
  assert.equal(codexSnapshot(null), null);
  assert.equal(codexSnapshot("x"), null);
  assert.equal(codexSnapshot({ timestamp: new Date(T).toISOString(), type: "event_msg", payload: { type: "agent_message", rate_limits: {} } }), null);
  assert.equal(codexSnapshot(codexLine({ limit_id: "some-other-meter" })), null);
  assert.equal(codexSnapshot({ ...codexLine(), timestamp: "not a time" }), null);
  assert.equal(codexSnapshot(codexLine({ primary: null, secondary: null })), null);
  assert.equal(codexSnapshot(codexLine({ primary: { used_percent: "12" }, secondary: { used_percent: -1 } })), null);
  const noPayload = { timestamp: new Date(T).toISOString(), type: "event_msg" };
  assert.equal(codexSnapshot(noPayload), null);
});

test("readCodexLogs: the newest reading of the most recently written logs, read-only, tolerant of junk", () => {
  const root = mkdtempSync(join(tmpdir(), "og-pace-codex-"));
  const day = join(root, "sessions", "2026", "12", "20");
  const older = join(root, "sessions", "2026", "12", "19");
  mkdirSync(day, { recursive: true });
  mkdirSync(older, { recursive: true });
  const a = join(day, "rollout-a.jsonl");
  writeFileSync(a, [
    JSON.stringify(codexLine({}, T - 3600_000)),
    JSON.stringify({ timestamp: new Date(T).toISOString(), type: "response_item", payload: { type: "message" } }),
    JSON.stringify(codexLine({ secondary: { used_percent: 44, window_minutes: 10080, resets_at: 1798400000 } }, T)),
    "{ torn line",
  ].join("\n") + "\n");
  const b = join(older, "rollout-b.jsonl");
  writeFileSync(b, JSON.stringify(codexLine({ secondary: { used_percent: 30, window_minutes: 10080, resets_at: 1798400000 } }, T - 86_400_000)) + "\n");
  writeFileSync(join(day, "notes.txt"), "not a log");
  writeFileSync(join(day, "empty.jsonl"), "");
  utimesSync(b, new Date(T - 86_400_000), new Date(T - 86_400_000));
  utimesSync(a, new Date(T), new Date(T));
  const before = readFileSync(a, "utf8");
  const got = readCodexLogs(root);
  assert.equal(got.length, 2);
  assert.equal(got[0]!.weekly!.usedPct, 44, "the LAST reading in the newest file");
  assert.equal(got[0]!.ts, T);
  assert.equal(got[1]!.weekly!.usedPct, 30);
  assert.equal(readFileSync(a, "utf8"), before, "the log is not touched");
  assert.deepEqual(readCodexLogs(join(root, "nowhere")), []);
});

test("claudeSnapshot: the documented status line fields", () => {
  const input = {
    session_id: "abc", model: { id: "claude-opus", display_name: "Opus" },
    rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1798000000 }, seven_day: { used_percentage: 41.2, resets_at: 1798400000 }, spend_limit: { used_percentage: 62.8, resets_at: 1799000000 } },
  };
  assert.deepEqual(claudeSnapshot(input, T), {
    ts: T, provider: "claude", source: "claude-statusline",
    weekly: { usedPct: 41.2, resetAt: 1798400000_000 }, fiveHour: { usedPct: 23.5, resetAt: 1798000000_000 },
  });
  // Each window may be absent on its own; with neither there is nothing to record (API key, first turn).
  assert.deepEqual(claudeSnapshot({ rate_limits: { seven_day: { used_percentage: 9, resets_at: 1798400000 } } }, T)!.fiveHour, null);
  assert.equal(claudeSnapshot({ rate_limits: {} }, T), null);
  assert.equal(claudeSnapshot({ model: {} }, T), null);
  assert.equal(claudeSnapshot({ rate_limits: { seven_day: { used_percentage: null } } }, T), null);
  assert.equal(claudeSnapshot("{}", T), null);
});

test("addSnapshots: keeps new readings, skips repeats, survives a torn file", () => {
  const home = mkdtempSync(join(tmpdir(), "og-pace-home-"));
  const snap = (ts: number, used: number, source: Snapshot["source"] = "claude-statusline"): Snapshot =>
    ({ ts, provider: "claude", source, weekly: { usedPct: used, resetAt: T + 86_400_000 }, fiveHour: null });
  assert.equal(addSnapshots([snap(T, 40)], home), 1);
  assert.equal(addSnapshots([snap(T, 40)], home), 0, "the same instant from the same source");
  assert.equal(addSnapshots([snap(T + 60_000, 40)], home), 0, "the same numbers a minute later (a status line re-run)");
  assert.equal(addSnapshots([snap(T + 60_000, 41)], home), 1, "a changed number is kept at once");
  assert.equal(addSnapshots([snap(T + 20 * 60_000, 41)], home), 1, "the same number is kept again after 15 minutes: it shows the burn stopped");
  assert.equal(addSnapshots([snap(T - 60_000, 12)], home), 0, "older than what is on file");
  assert.equal(addSnapshots([snap(T + 61_000, 41, "manual")], home), 1, "a typed-in number is always kept");
  assert.equal(addSnapshots([{ ...snap(T + 62_000, 41), provider: "gemini" } as unknown as Snapshot], home), 0);
  writeFileSync(snapshotsPath(home), readFileSync(snapshotsPath(home), "utf8") + "{ torn\n\n");
  assert.equal(readSnapshots(home).length, 4);
  assert.deepEqual(readSnapshots(join(home, "nothing-here")), []);
});
