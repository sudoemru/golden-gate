import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { GATE_P95_BUDGET_MS, gateInProcess, hookRunOf, latencyRows, latencyStamp, latencyVerdict, renderLatency, scanTranscripts, type HookRun } from "./hook-latency.ts";
import { TAIL } from "./tail-stats.ts";
import { rmTree } from "./fs.testkit.ts";

const NODE = "/opt/node/bin/node --disable-warning=ExperimentalWarning /home/u/opengate/dist/cli.js";
const line = (o: { event: string; command?: string; ms?: number; type?: string; ts?: string }) => JSON.stringify({
  type: "attachment", timestamp: o.ts ?? "2026-10-04T10:00:00.000Z",
  attachment: { type: o.type ?? "hook_success", hookEvent: o.event, hookName: `${o.event}:x`, ...(o.command ? { command: o.command, exitCode: 0, stdout: "{}" } : {}), ...(o.ms === undefined ? {} : { durationMs: o.ms }) },
});

test("a transcript hook record is ours only when its command runs the opengate CLI; the subcommand names the row", () => {
  assert.deepEqual(hookRunOf(line({ event: "PreToolUse", command: `${NODE} gate`, ms: 201 })), { event: "PreToolUse", sub: "gate", ms: 201, ts: "2026-10-04T10:00:00.000Z" });
  assert.equal(hookRunOf(line({ event: "UserPromptSubmit", command: `${NODE} hook --hint`, ms: 440 }))?.sub, "hook");
  const win = `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@sudoemru\\open-gate\\dist\\cli.js" session-hint`;
  assert.equal(hookRunOf(line({ event: "SessionStart", command: win, ms: 700 }))?.sub, "session-hint");
  assert.equal(hookRunOf(line({ event: "PreToolUse", command: "node /x/other-tool/cli.js hook", ms: 5 })), null, "someone else's cli.js");
  assert.equal(hookRunOf(line({ event: "UserPromptSubmit", type: "hook_additional_context" })), null, "no command: cannot be attributed");
  assert.equal(hookRunOf("not json at all opengate hook_success"), null);
  assert.equal(hookRunOf(line({ event: "PreToolUse", command: `${NODE} gate` }))?.ms, null, "ours, but untimed");
});

test("the scan reads newest transcripts first, keeps the window by each record's own time, and says when a cap stopped it", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-lat-"));
  try {
    mkdirSync(join(dir, "-proj-a"));
    mkdirSync(join(dir, "-proj-b"));
    const now = Date.parse("2026-10-04T12:00:00.000Z");
    const recent = [line({ event: "PreToolUse", command: `${NODE} gate`, ms: 100, ts: "2026-10-04T11:00:00.000Z" }), line({ event: "PreToolUse", command: `${NODE} gate`, ms: 900, ts: "2026-09-20T11:00:00.000Z" })].join("\n");
    writeFileSync(join(dir, "-proj-a", "s1.jsonl"), recent);
    writeFileSync(join(dir, "-proj-b", "s2.jsonl"), line({ event: "PreToolUse", command: `${NODE} gate`, ms: 300, ts: "2026-10-03T11:00:00.000Z" }));
    writeFileSync(join(dir, "-proj-b", "old.jsonl"), line({ event: "PreToolUse", command: `${NODE} gate`, ms: 999, ts: "2026-09-01T11:00:00.000Z" }));
    utimesSync(join(dir, "-proj-b", "old.jsonl"), new Date("2026-09-01"), new Date("2026-09-01"));
    utimesSync(join(dir, "-proj-b", "s2.jsonl"), new Date("2026-10-03T11:00:00Z"), new Date("2026-10-03T11:00:00Z"));
    utimesSync(join(dir, "-proj-a", "s1.jsonl"), new Date("2026-10-04T11:00:00Z"), new Date("2026-10-04T11:00:00Z"));
    // A subagent's transcript lives under its session: <project>/<session>/subagents/*.jsonl.
    mkdirSync(join(dir, "-proj-a", "s1", "subagents"), { recursive: true });
    writeFileSync(join(dir, "-proj-a", "s1", "subagents", "agent-1.jsonl"), line({ event: "PreToolUse", command: `${NODE} gate`, ms: 200, ts: "2026-10-04T10:30:00.000Z" }));
    utimesSync(join(dir, "-proj-a", "s1", "subagents", "agent-1.jsonl"), new Date("2026-10-04T10:30:00Z"), new Date("2026-10-04T10:30:00Z"));
    const since = now - 7 * 86_400_000;
    const all = scanTranscripts(dir, { sinceMs: since });
    assert.deepEqual(all.runs.map((r) => r.ms).sort(), [100, 200, 300], "the out-of-window record and the old file are left out; the subagent's is in");
    assert.equal(all.files, 3);
    assert.equal(all.capped, false);
    const capped = scanTranscripts(dir, { sinceMs: since, maxFiles: 1 });
    assert.deepEqual(capped.runs.map((r) => r.ms), [100], "newest file first");
    assert.equal(capped.capped, true);
    assert.deepEqual(scanTranscripts(join(dir, "missing"), { sinceMs: since }), { runs: [], files: 0, bytes: 0, capped: false });
  } finally {
    rmTree(dir);
  }
});

test("rows give nearest-rank percentiles, coverage against the ledger, and name the recorder runs the host never timed", () => {
  const runs: HookRun[] = [
    ...[100, 200, 300, 400, 500, 600, 700, 800, 900, 1000].map((ms) => ({ event: "PreToolUse", sub: "gate", ms, ts: "" })),
    { event: "UserPromptSubmit", sub: "hook", ms: 440, ts: "" },
    { event: "UserPromptSubmit", sub: "hook", ms: null, ts: "" },
  ];
  const rows = latencyRows(runs, new Map([["PreToolUse", 10], ["UserPromptSubmit", 50], ["PostToolUse", 4000], ["Stop", 0]]));
  const gate = rows.find((r) => r.sub === "gate")!;
  assert.deepEqual({ timed: gate.timed, runs: gate.runs, p50: gate.p50, p95: gate.p95, max: gate.max }, { timed: 10, runs: 10, p50: 500, p95: 1000, max: 1000 });
  const prompt = rows.find((r) => r.event === "UserPromptSubmit")!;
  assert.deepEqual({ timed: prompt.timed, runs: prompt.runs }, { timed: 1, runs: 50 });
  const silent = rows.find((r) => r.event === "PostToolUse")!;
  assert.deepEqual({ sub: silent.sub, timed: silent.timed, runs: silent.runs, p50: silent.p50 }, { sub: "hook", timed: 0, runs: 4000, p50: null });
  assert.equal(rows.some((r) => r.event === "Stop"), false, "no ledger runs, nothing to say");
});

test("the report says whose clock it is, marks partial coverage, and shows the gate's own share per harness", () => {
  const rows = latencyRows([
    { event: "PreToolUse", sub: "gate", ms: 201, ts: "" },
    { event: "PreToolUse", sub: "gate", ms: 20_087, ts: "" },
    { event: "UserPromptSubmit", sub: "hook", ms: 440, ts: "" },
  ], new Map([["PreToolUse", 2], ["UserPromptSubmit", 40], ["PostToolUse", 9]]));
  const text = renderLatency({ days: 7, rows, scan: { files: 3, bytes: 5 * 1024 * 1024, capped: false }, gate: gateInProcess([70, 70, 90, 80].map((ms) => ({ agent: "codex", ms }))) });
  assert.match(text, /last 7 days/);
  assert.match(text, /process start included/);
  assert.match(text, /20\.1 s/);
  assert.match(text, /only runs that printed/);
  assert.match(text, /not timed/);
  assert.match(text, /codex\s+cold p50 70 ms · p95 90 ms · 4 decision\(s\) · INSUFFICIENT \(n=4 < 256/);
  assert.match(text, /3 transcript\(s\), 5\.0 MiB/);
});

test("`opengate latency --json` joins the transcripts with the ledger's own counts and the gate's receipts", () => {
  const home = mkdtempSync(join(tmpdir(), "og-lat-cli-"));
  try {
    const og = join(home, ".opengate");
    mkdirSync(og);
    const ledger = new Ledger(join(og, "ledger.db"));
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Read", payload: { decision: "allow", ms: 60 } });
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", ms: 80 } });
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: {} } });
    ledger.close();
    const projects = join(home, "projects", "-p");
    mkdirSync(projects, { recursive: true });
    const ts = new Date().toISOString();
    writeFileSync(join(projects, "s1.jsonl"), [line({ event: "PreToolUse", command: `${NODE} gate`, ms: 150, ts }), line({ event: "PreToolUse", command: `${NODE} gate`, ms: 250, ts })].join("\n"));
    const env = { ...process.env, HOME: home, OPENGATE_HOME: og };
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "latency", "--dir", join(home, "projects"), "--json"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { rows: Array<{ event: string; sub: string; timed: number; runs: number | null; p50: number | null; verdict: string }>; gate: Array<{ agent: string; start: string; n: number; p50: number; p95: number; verdict: string; interval: { lo: number | null; hi: number | null } }>; stamp: { version: string; window: { days: number; since: string; until: string }; n: { decisions: number; hookRuns: number; transcripts: number }; minSamples: number } };
    assert.deepEqual(out.rows.find((x) => x.sub === "gate"), { ...out.rows.find((x) => x.sub === "gate"), timed: 2, runs: 2, p50: 150 });
    assert.equal(out.rows.find((x) => x.event === "PostToolUse")?.timed, 0);
    assert.deepEqual(out.gate, [{ agent: "claude-code", start: "cold", n: 2, p50: 60, p95: 80, interval: out.gate[0]!.interval, budgetMs: 300, verdict: "INSUFFICIENT" }]);
    assert.equal(out.gate[0]!.interval.hi, null, "two samples cannot bound the p95 from above");
    // PR-1 acceptance: the stamp is there, and a handful of decisions is INSUFFICIENT, not a p95 to quote.
    assert.match(out.stamp.version, /^\d+\.\d+\.\d+/);
    assert.deepEqual({ days: out.stamp.window.days, n: out.stamp.n, min: out.stamp.minSamples }, { days: 7, n: { decisions: 2, hookRuns: 2, transcripts: 1 }, min: 256 });
    assert.ok(Date.parse(out.stamp.window.until) - Date.parse(out.stamp.window.since) === 7 * 86_400_000);
    assert.equal(out.rows.find((x) => x.sub === "gate")?.verdict, "INSUFFICIENT");
    const text = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "cli.ts"), "latency", "--dir", join(home, "projects")], { env, encoding: "utf8" });
    assert.match(text.stdout, /claude-code\s+cold p50 60 ms · p95 80 ms · 2 decision\(s\) · INSUFFICIENT \(n=2 < 256/);
  } finally {
    rmTree(home);
  }
});

test("PR-1: under 256 samples a row is INSUFFICIENT; with enough, the verdict needs the whole p95 interval on one side of the budget", () => {
  assert.equal(TAIL.minSamples, 256);
  assert.equal(latencyVerdict([639, 587, 655, 1046], GATE_P95_BUDGET_MS), "INSUFFICIENT");
  assert.equal(latencyVerdict(Array.from({ length: 255 }, () => 50), GATE_P95_BUDGET_MS), "INSUFFICIENT", "255 is not 256");
  assert.equal(latencyVerdict(Array.from({ length: 256 }, (_, i) => 50 + (i % 40)), GATE_P95_BUDGET_MS), "WITHIN_BUDGET");
  assert.equal(latencyVerdict(Array.from({ length: 400 }, (_, i) => 900 + i), GATE_P95_BUDGET_MS), "OVER_BUDGET");
  // 93% fast, 7% slow: the p95 itself is over, but its interval reaches under the budget — not called either way.
  assert.equal(latencyVerdict(Array.from({ length: 300 }, (_, i) => (i % 100 < 93 ? 100 : 2000)), GATE_P95_BUDGET_MS), "UNCERTAIN");
  assert.equal(latencyVerdict(Array.from({ length: 300 }, () => 100), null), "NO_BUDGET");

  const rows = latencyRows([
    ...Array.from({ length: 4 }, () => ({ event: "PreToolUse", sub: "gate", ms: 700, ts: "" })),
    ...Array.from({ length: 300 }, () => ({ event: "UserPromptSubmit", sub: "hook", ms: 6000, ts: "" })),
    ...Array.from({ length: 300 }, () => ({ event: "Stop", sub: "closeout", ms: 30, ts: "" })),
  ], new Map([["PreToolUse", 4], ["UserPromptSubmit", 300], ["Stop", 300]]));
  const by = (e: string) => rows.find((r) => r.event === e)!;
  assert.deepEqual({ v: by("PreToolUse").verdict, b: by("PreToolUse").budgetMs }, { v: "INSUFFICIENT", b: 400 });
  assert.deepEqual({ v: by("UserPromptSubmit").verdict, b: by("UserPromptSubmit").budgetMs }, { v: "OVER_BUDGET", b: 800 });
  assert.deepEqual({ v: by("Stop").verdict, b: by("Stop").budgetMs }, { v: "NO_BUDGET", b: null });
});

test("PR-1: the gate's share is split per harness AND per start — a warm daemon's decisions are not a cold process's", () => {
  const gate = gateInProcess([
    ...Array.from({ length: 300 }, (_, i) => ({ agent: "hermes", ms: 900 + i })),
    ...Array.from({ length: 260 }, () => ({ agent: "hermes", ms: 20, warm: true })),
    ...[639, 587, 655, 1046].map((ms) => ({ agent: "claude-code", ms })),
  ]);
  assert.deepEqual(gate.map((g) => `${g.agent}/${g.start}/${g.n}/${g.verdict}`), ["hermes/cold/300/OVER_BUDGET", "hermes/warm/260/WITHIN_BUDGET", "claude-code/cold/4/INSUFFICIENT"]);
  assert.ok(gate[0]!.interval.lo! > 300 && gate[0]!.interval.hi! >= gate[0]!.p95);
  assert.equal(gate[2]!.interval.hi, null, "four samples cannot bound the p95 from above");
  assert.equal(gate[0]!.budgetMs, 300);
});

test("PR-1: the stamp names the build, the window and the sample sizes; the text report prints it", () => {
  const stamp = latencyStamp({ version: "0.9.0-beta.34", days: 7, sinceMs: Date.parse("2026-12-09T00:00:00Z"), nowMs: Date.parse("2026-12-16T00:00:00Z"), decisions: 7565, hookRuns: 150, transcripts: 131 });
  assert.deepEqual(stamp, {
    version: "0.9.0-beta.34", generatedAt: "2026-12-16T00:00:00.000Z",
    window: { days: 7, since: "2026-12-09T00:00:00.000Z", until: "2026-12-16T00:00:00.000Z" },
    n: { decisions: 7565, hookRuns: 150, transcripts: 131 }, minSamples: 256, quantile: 0.95, node: process.version,
  });
  const text = renderLatency({ days: 7, stamp, rows: [], scan: { files: 0, bytes: 0, capped: false }, gate: [] });
  assert.match(text, /opengate 0\.9\.0-beta\.34 · 2026-12-09T00:00:00\.000Z → 2026-12-16T00:00:00\.000Z · 7565 gate decision\(s\), 150 timed hook run\(s\) · a verdict needs 256\+ samples/);
});
