import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { hookRunOf, latencyRows, renderLatency, scanTranscripts, type HookRun } from "./hook-latency.ts";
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
  const text = renderLatency({ days: 7, rows, scan: { files: 3, bytes: 5 * 1024 * 1024, capped: false }, gate: [{ agent: "codex", n: 4, p50: 70, p95: 90 }] });
  assert.match(text, /last 7 days/);
  assert.match(text, /process start included/);
  assert.match(text, /20\.1 s/);
  assert.match(text, /only runs that printed/);
  assert.match(text, /not timed/);
  assert.match(text, /codex\s+p50 70 ms · p95 90 ms · 4 decision/);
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
    const out = JSON.parse(r.stdout) as { rows: Array<{ event: string; sub: string; timed: number; runs: number | null; p50: number | null }>; gate: Array<{ agent: string; n: number; p50: number }> };
    assert.deepEqual(out.rows.find((x) => x.sub === "gate"), { ...out.rows.find((x) => x.sub === "gate"), timed: 2, runs: 2, p50: 150 });
    assert.equal(out.rows.find((x) => x.event === "PostToolUse")?.timed, 0);
    assert.deepEqual(out.gate, [{ agent: "claude-code", n: 2, p50: 60, p95: 80 }]);
  } finally {
    rmTree(home);
  }
});
