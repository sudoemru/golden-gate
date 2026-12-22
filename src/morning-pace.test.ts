/** The pace line on `opengate morning`: handed in like the doctor checks, shown only when there is one, sent nowhere. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { morning, renderMorning } from "./morning.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

test("morning: no pace line unless one is handed in; a handed-in line is the last row, on one line", () => {
  const home = mkdtempSync(join(tmpdir(), "og-morning-pace-"));
  const l = new Ledger(join(home, "ledger.db"));
  try {
    const off = morning(l, {});
    assert.equal(off.pace, null);
    assert.doesNotMatch(renderMorning(off), /Pace:/);
    assert.equal(morning(l, { pace: null }).pace, null);
    const on = morning(l, { pace: "claude conserve → effort low (80% used,\n 2.0d left) · codex no recommendation (stale)" });
    assert.equal(on.pace, "claude conserve → effort low (80% used, 2.0d left) · codex no recommendation (stale)");
    const lines = renderMorning(on).split("\n");
    assert.equal(lines[lines.length - 1], "Pace: claude conserve → effort low (80% used, 2.0d left) · codex no recommendation (stale) (opengate pace)");
    assert.ok(lines.length <= 24);
  } finally { l.close(); }
});

test("CLI: `opengate morning` carries the pace line when pace is on, none when it is off", () => {
  const run = (pace: unknown): string => {
    const home = mkdtempSync(join(tmpdir(), "og-morning-pace-cli-"));
    const cwd = mkdtempSync(join(tmpdir(), "og-morning-pace-cwd-"));
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], pace }));
    mkdirSync(join(home, "pace"));
    const snap = { ts: Date.now() - 60_000, provider: "claude", source: "manual", weekly: { usedPct: 80, resetAt: Date.now() + 48 * 3_600_000 }, fiveHour: null };
    writeFileSync(join(home, "pace", "snapshots.jsonl"), JSON.stringify(snap) + "\n");
    const env = { ...process.env, OPENGATE_HOME: home, CODEX_HOME: cwd, HOME: cwd, OPENGATE_NO_UPDATE_CHECK: "1" };
    for (const k of ["OPENGATE_TG_TOKEN", "OPENGATE_TG_CHAT", "OPENGATE_KEY"]) delete (env as Record<string, string | undefined>)[k];
    const r = spawnSync(process.execPath, [CLI, "morning", "--no-doctor"], { env, cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.match(run({ enabled: true, timezone: "UTC" }), /^Pace: claude conserve → effort medium \(80% used, 48\.0h left\) — tavana \d\d\.\d\d \d\d:\d\d varılır · codex no recommendation \(no-data\) \(opengate pace\)$/m);
  assert.doesNotMatch(run({ enabled: false }), /Pace:/);
});
