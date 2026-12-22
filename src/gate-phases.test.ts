// PR-5: the gate's phase clock, its receipt fields, the breakdown report and the bench's verdict.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { GATE_PHASES, PhaseClock, TAIL_PHASES, phasesOf } from "./phase-clock.ts";
import { PHASE_GROUP, gateBreakdown, renderBreakdown, type BreakdownSample } from "./gate-breakdown.ts";
import { BENCH_SCHEMA, compareBench, dist, phaseMedians, staticGraph, validateReport, type BenchReport } from "./gate-bench.testkit.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { DEFAULT_POLICY } from "./policy.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const sum = (m: Record<string, number>): number => Object.values(m).reduce((a, b) => a + b, 0);

test("laps never overlap: the phases sum to the time from the origin to the last lap", () => {
  let now = 100;
  const c = new PhaseClock(100, () => now);
  now = 160; c.lap("boot");
  now = 400; c.lap("load");
  now = 400.02; c.lap("counters");           // under 0.05 ms: booked, not printed
  now = 520.02; c.lap("decide");
  now = 530.02; c.lap("decide");                // a phase passed twice accumulates
  const s = c.stamp("receipt");
  assert.ok(Math.abs(c.total() - 430.02) < 1e-9);
  assert.equal(s.ms, 430);
  assert.deepEqual(s.phases, { boot: 60, load: 240, decide: 130 });
  assert.ok(Math.abs(sum(s.phases) - s.ms) <= 0.5);
  assert.ok(Math.abs(c.of("decide") - 130) < 1e-9);
  assert.equal(c.of("never"), 0);
});

test("a receipt's phases field is read back only when it is one", () => {
  assert.deepEqual(phasesOf({ boot: 60.1, load: 240 }), { boot: 60.1, load: 240 });
  assert.equal(phasesOf(null), null);
  assert.equal(phasesOf([1, 2]), null);
  assert.equal(phasesOf({ boot: "60" }), null);
  assert.deepEqual(phasesOf({ boot: 1, bad: -1, worse: Number.NaN, fine: 0 }), { boot: 1, fine: 0 });
  // Every phase the gate laps belongs to a group the breakdown can print.
  for (const p of [...GATE_PHASES, ...TAIL_PHASES]) assert.ok(PHASE_GROUP[p], `${p} has no group`);
});

test("runGate with a clock writes ms, the phases that sum to it (±5%), warm, and the previous call's tail", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-phases-"));
  try {
    const ledger = new Ledger(join(dir, "ledger.db"));
    const raw = JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Bash", tool_input: { command: "ls -la" } });
    const clock = new PhaseClock(performance.now());
    clock.lap("load");
    const out = await runGate(raw, { policy: DEFAULT_POLICY, ledger, clock, warm: true, tail: { write: 4.2, close: 1.1 } });
    assert.equal(out.exitCode, 0);
    const p = JSON.parse(ledger.recent(1)[0]!.payload!) as { ms: number; warm?: boolean; phases: Record<string, number>; tail?: Record<string, number> };
    assert.equal(p.warm, true);
    assert.deepEqual(p.tail, { write: 4.2, close: 1.1 });
    assert.ok(p.phases.decide !== undefined, "the decision itself is a phase");
    for (const k of Object.keys(p.phases)) assert.ok((GATE_PHASES as readonly string[]).includes(k), `unknown phase ${k}`);
    assert.ok(Math.abs(sum(p.phases) - p.ms) <= Math.max(1.5, p.ms * 0.05), `phases ${sum(p.phases)} vs ms ${p.ms}`);
    assert.ok(clock.of("write") > 0, "writing the receipt is lapped after it, for the tail");
    // Without a clock nothing changes: the old `elapsedMs` seam still gives a bare ms, and no clock gives none.
    await runGate(raw, { policy: DEFAULT_POLICY, ledger, elapsedMs: () => 12.4 });
    const q = JSON.parse(ledger.recent(1)[0]!.payload!) as Record<string, unknown>;
    assert.equal(q.ms, 12);
    assert.equal(q.phases, undefined);
    assert.equal(q.warm, undefined);
    ledger.close();
  } finally { rmTree(dir); }
});

test("a real `opengate gate` process: boot, load, decide on the receipt; the sum is ms; the next call carries the tail", () => {
  const home = mkdtempSync(join(tmpdir(), "og-phases-cli-"));
  try {
    const trace = join(home, "trace.jsonl");
    const call = (command: string) => spawnSync(process.execPath, [CLI, "gate"], {
      input: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: home, tool_name: "Bash", tool_input: { command } }),
      encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, { OPENGATE_GATE_TRACE: trace }),
    });
    assert.equal(call("ls").status, 0);
    assert.equal(call("pwd").status, 0);
    const db = new DatabaseSync(join(home, "ledger.db"), { readOnly: true });
    const rows = (db.prepare("SELECT payload FROM events WHERE event_type = 'GateDecision' ORDER BY id").all() as Array<{ payload: string }>).map((r) => JSON.parse(r.payload) as { ms: number; phases: Record<string, number>; tail?: Record<string, number>; warm?: boolean });
    db.close();
    assert.equal(rows.length, 2);
    for (const p of rows) {
      for (const k of ["boot", "load", "ledger_open", "decide", "receipt"]) assert.ok(p.phases[k]! > 0, `${k} missing: ${JSON.stringify(p.phases)}`);
      assert.ok(Math.abs(sum(p.phases) - p.ms) <= Math.max(1.5, p.ms * 0.05), `phases ${sum(p.phases)} vs ms ${p.ms}`);
      assert.equal(p.warm, undefined, "a fresh process is not warm");
    }
    assert.equal(rows[0]!.tail, undefined, "the first call has no previous one");
    assert.ok(rows[1]!.tail && rows[1]!.tail.write! > 0, "the second call reports the first one's ledger write");
    // The bench seam: one line per decision, the whole clock (tail included) and the process's CPU time.
    const lines = readFileSync(trace, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ms: number; cpu_ms: number; phases: Record<string, number> });
    assert.equal(lines.length, 2);
    assert.ok(lines[0]!.phases.write! > 0 && lines[0]!.cpu_ms > 0);
    // And the breakdown command reads them back.
    const r = spawnSync(process.execPath, [CLI, "latency", "--breakdown", "--json"], { encoding: "utf8", timeout: 60_000, env: hermeticEnv(home) });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { breakdown: Array<{ agent: string; start: string; n: number; sufficient: boolean; phases: Array<{ phase: string; share: number }> }>; without: number };
    assert.equal(out.breakdown.length, 1);
    assert.deepEqual({ agent: out.breakdown[0]!.agent, start: out.breakdown[0]!.start, n: out.breakdown[0]!.n, sufficient: out.breakdown[0]!.sufficient }, { agent: "claude-code", start: "cold", n: 2, sufficient: false });
    assert.ok(Math.abs(out.breakdown[0]!.phases.reduce((s, p) => s + p.share, 0) - 1) < 0.02, "shares add up to the whole decision");
    assert.equal(out.without, 0);
  } finally { rmTree(home); }
});

test("the breakdown: per harness and start, shares of the mean, a phase not passed counts as zero, tail apart", () => {
  const samples: BreakdownSample[] = [
    { agent: "hermes", ms: 100, phases: { boot: 50, load: 30, decide: 20 }, tail: { write: 6, close: 2 } },
    { agent: "hermes", ms: 300, phases: { boot: 50, load: 30, decide: 20, judge: 200 }, tail: null },
    { agent: "hermes", warm: true, ms: 10, phases: { decide: 10 } },
    { agent: "codex", ms: 80, phases: { boot: 40, future_phase: 40 } },
  ];
  const b = gateBreakdown(samples);
  assert.deepEqual(b.map((x) => `${x.agent}/${x.start}/${x.n}`), ["hermes/cold/2", "codex/cold/1", "hermes/warm/1"]);
  const cold = b[0]!;
  assert.deepEqual(cold.phases.map((p) => p.phase), ["boot", "load", "decide", "judge"], "the order a decision passes them");
  const judge = cold.phases.find((p) => p.phase === "judge")!;
  assert.deepEqual({ p50: judge.p50, p95: judge.p95, mean: judge.mean, share: judge.share }, { p50: 0, p95: 200, mean: 100, share: 0.5 });
  assert.equal(cold.groups[0]!.group, "judge");
  assert.deepEqual(cold.tail, { n: 1, phases: [{ phase: "write", group: "write", p50: 6, p95: 6, mean: 6, share: 0 }, { phase: "close", group: "write", p50: 2, p95: 2, mean: 2, share: 0 }] });
  assert.equal(cold.maxDrift, 0);
  assert.equal(cold.sufficient, false);
  assert.equal(b[1]!.phases.at(-1)!.phase, "future_phase", "a phase this build does not know is still shown, last");
  const text = renderBreakdown({ days: 7, version: "1.2.3", breakdown: b, without: 5 });
  assert.match(text, /hermes · cold · 2 decision\(s\).*INSUFFICIENT \(n=2 < 256/);
  assert.match(text, /judge\s+judge\s+0\.0 ms\s+200\.0 ms\s+100\.0 ms\s+50%/);
  assert.match(text, /after the receipt \(previous call's, 1 sample/);
  assert.match(text, /5 decision\(s\) in the window carry no phases/);
  assert.match(renderBreakdown({ days: 7, breakdown: [], without: 0 }), /no decision in the window carries phases yet/);
});

const report = (over: Partial<BenchReport> = {}): BenchReport => ({
  schema: BENCH_SCHEMA,
  stamp: { version: "0.9.0", node: "v24.1.0", platform: "linux", arch: "x64", cpus: 4, load1: 0.5, n: 5, corpus: "abc", entry: "dist/gate-cmd.js", at: "2026-12-16T00:00:00.000Z" },
  graph: { modules: 77, bytes: 1_200_000 },
  rows: [
    { id: "floor", n: 15, wall: { p50: 50, p95: 60 }, cpu: { p50: 40, p95: 45 }, bad: 0 },
    { id: "builtin/cold", n: 40, wall: { p50: 250, p95: 300 }, ms: { p50: 240, p95: 290 }, cpu: { p50: 200, p95: 240 }, phases: { boot: 55, load: 100 }, bad: 0 },
    { id: "own-rule/cold", n: 40, wall: { p50: 350, p95: 420 }, ms: { p50: 340, p95: 400 }, cpu: { p50: 400, p95: 450 }, bad: 0 },
  ],
  ...over,
});

test("the bench report has a fixed shape, and a malformed one says where", () => {
  assert.deepEqual(validateReport(report()), []);
  assert.deepEqual(validateReport(null), ["not an object"]);
  assert.ok(validateReport({ ...report(), schema: 9 }).some((e) => /schema/.test(e)));
  assert.ok(validateReport({ ...report(), rows: [] }).includes("rows missing"));
  assert.ok(validateReport(report({ rows: report().rows.slice(1) })).includes("no floor row"));
  const noWall = report(); delete (noWall.rows[1] as { wall?: unknown }).wall;
  assert.ok(validateReport(noWall).includes("builtin/cold: wall missing"));
  const badId = report(); badId.rows[1]!.id = "Builtin";
  assert.ok(validateReport(badId).some((e) => /<policy>\/<cold\|warm>/.test(e)));
  assert.ok(validateReport({ ...report(), graph: { modules: 0, bytes: 0 } }).includes("graph missing"));
  assert.deepEqual(dist([5, 1, 3, 2, 4]), { p50: 3, p95: 5 });
  assert.deepEqual(phaseMedians([{ a: 1, b: 10 }, { a: 3 }, { a: 2, b: 30 }]), { a: 2, b: 10 });
});

test("the bench verdict: REGRESSED on a grown import graph or CPU past both tolerances; never on noise or a faster machine", () => {
  const base = report();
  assert.equal(compareBench(base, report()).verdict, "OK");
  // The regression this was written after: one import pulling a subsystem into every gate process.
  const fat = compareBench(base, report({ graph: { modules: 104, bytes: 1_560_000 } }));
  assert.equal(fat.verdict, "REGRESSED");
  assert.equal(fat.findings.length, 2);
  assert.equal(compareBench(base, report({ graph: { modules: 79, bytes: 1_250_000 } })).verdict, "OK", "inside the allowance");
  // CPU: +50% on a row is a regression; +10% is not; +40% of a tiny absolute amount is not.
  const slow = report(); slow.rows[2]!.cpu = { p50: 600, p95: 700 };
  assert.match(compareBench(base, slow).findings[0]!, /^own-rule\/cold: CPU p50 600 ms against 400 ms expected/);
  const noise = report(); noise.rows[2]!.cpu = { p50: 440, p95: 500 };
  assert.equal(compareBench(base, noise).verdict, "OK");
  // A machine twice as slow (its floor says so) is not a regression of the code.
  const slowHost = report(); for (const r of slowHost.rows) r.cpu = { p50: r.cpu!.p50 * 2, p95: r.cpu!.p95 * 2 };
  assert.equal(compareBench(base, slowHost).verdict, "OK");
  // A row that disappeared or failed is.
  assert.match(compareBench(base, report({ rows: report().rows.slice(0, 2) })).findings[0]!, /own-rule\/cold: in the baseline, missing/);
  const failing = report(); failing.rows[1]!.bad = 3;
  assert.equal(compareBench(base, failing).verdict, "REGRESSED");
  // Another Node major: timing is not compared (and not called OK); the graph still is.
  const other = report(); other.stamp.node = "v26.0.0";
  assert.equal(compareBench(base, other).verdict, "INCOMPARABLE");
  assert.equal(compareBench(base, { ...other, graph: { modules: 120, bytes: 2_000_000 } }).verdict, "REGRESSED");
  // A gain is pointed out so the baseline can keep it.
  const fast = report(); fast.rows[2]!.cpu = { p50: 200, p95: 240 };
  assert.match(compareBench(base, fast).notes[0]!, /rewrite the baseline/);
});

test("the static import graph follows value imports only", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-graph-"));
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "a.ts"), 'import { b } from "./b.ts";\nimport type { T } from "./types.ts";\nimport "./side.ts";\nexport { c } from "./sub/c.ts";\nconst lazy = () => import("./lazy.ts");\n');
    for (const f of ["b.ts", "types.ts", "side.ts", "lazy.ts"]) writeFileSync(join(dir, f), 'import { c } from "./sub/c.ts";\n');
    writeFileSync(join(dir, "sub", "c.ts"), "export const c = 1;\n");
    assert.equal(staticGraph(join(dir, "a.ts")).modules, 4, "a, b, side, sub/c — not the type import, not the dynamic one");
  } finally { rmTree(dir); }
});
