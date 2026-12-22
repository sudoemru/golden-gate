/**
 * The gate benchmark's pure half (plan v3 PR-5): the report's shape, the summary arithmetic, the static import
 * graph of an entry, and the regression verdict against a stored baseline. `scripts/gate-bench.mjs` spawns the
 * processes; everything that decides lives here so it is tested without a clock.
 *
 * What is compared, and why:
 *  - CPU time (user + system of the gate process, worker thread included), not wall time: on a shared host the
 *    wall clock measures the neighbours. Each row is normalised by the same run's `node -e 0` floor, so a
 *    baseline written on one machine still says something on another.
 *  - The static import graph of the gate's entry (module count and bytes). Deterministic, machine-independent,
 *    and the regression this benchmark was written after: a single import had pulled the team hub, sync and
 *    bundle modules into every gate process (measurement.md §5.97).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const BENCH_SCHEMA = 1;

export type Dist = { p50: number; p95: number };
export type BenchRow = {
  /** `floor` (node -e 0), or `<policy>/<start>`: policy `builtin` | `own-rule`, start `cold` | `warm`. */
  id: string;
  n: number;
  /** Wall time of the whole process, as the harness waits for it. */
  wall: Dist;
  /** The gate's own clock (process start to after the ledger closed); absent for the floor. */
  ms?: Dist;
  /** user + system CPU of the process; absent when the platform could not report it. */
  cpu?: Dist;
  /** Median of each phase (phase-clock.ts), ms. */
  phases?: Record<string, number>;
  /** Runs whose exit status was neither 0 nor 2 (the gate's two answers). */
  bad: number;
  /** The same row over the calls a judge covers by default (Bash) only: where a judge on the hot path would show. */
  judged?: { n: number; wall: Dist; ms?: Dist };
  /** The `shadow-judge` rows: what the receipts say happened to the judge (counts of decisions, warm-up runs included). */
  shadow?: { decisions: number; served_warm?: number; inline: number; deferred: number; verdicts: number; dropped: number; unanswered: number };
};
export type BenchReport = {
  schema: number;
  stamp: { version: string; node: string; platform: string; arch: string; cpus: number; load1: number; n: number; corpus: string; entry: string; at: string };
  graph: { modules: number; bytes: number };
  rows: BenchRow[];
};

export const pct = (sorted: readonly number[], p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;
const round1 = (x: number): number => Math.round(x * 10) / 10;
export function dist(xs: readonly number[]): Dist {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return { p50: round1(pct(s, 0.5)), p95: round1(pct(s, 0.95)) };
}

/** Median per phase over the traced runs; a phase a run did not pass counts as 0 for it. */
export function phaseMedians(runs: ReadonlyArray<Record<string, number>>): Record<string, number> {
  const names = new Set<string>();
  for (const r of runs) for (const k of Object.keys(r)) names.add(k);
  const out: Record<string, number> = {};
  for (const k of names) out[k] = round1(pct(runs.map((r) => r[k] ?? 0).sort((a, b) => a - b), 0.5));
  return out;
}

/** Every module an entry statically imports (relative specifiers only), with the bytes of their source. */
export function staticGraph(entry: string): { modules: number; bytes: number } {
  const seen = new Map<string, number>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { return; }
    seen.set(file, Buffer.byteLength(text));
    // `import … from "./x"`, `export … from "./x"`, `import "./x"`; type-only imports are erased from dist and skipped in source.
    for (const m of text.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+"(\.[^"]+)";|^import\s+"(\.[^"]+)";/gm)) walk(resolve(dirname(file), (m[1] ?? m[2])!));
  };
  walk(resolve(entry));
  return { modules: seen.size, bytes: [...seen.values()].reduce((a, b) => a + b, 0) };
}

const isDist = (x: unknown): x is Dist => typeof x === "object" && x !== null && Number.isFinite((x as Dist).p50) && Number.isFinite((x as Dist).p95);

/** Why a value is not a bench report; empty = it is one. */
export function validateReport(x: unknown): string[] {
  const bad: string[] = [];
  const r = x as Partial<BenchReport> | null;
  if (!r || typeof r !== "object") return ["not an object"];
  if (r.schema !== BENCH_SCHEMA) bad.push(`schema is ${String(r.schema)}, expected ${BENCH_SCHEMA}`);
  const st = r.stamp as Record<string, unknown> | undefined;
  if (!st || typeof st !== "object") bad.push("stamp missing");
  else for (const k of ["version", "node", "platform", "arch", "corpus", "entry", "at"]) if (typeof st[k] !== "string" || !st[k]) bad.push(`stamp.${k} missing`);
  if (st) for (const k of ["cpus", "load1", "n"]) if (!Number.isFinite(st[k] as number)) bad.push(`stamp.${k} missing`);
  if (!r.graph || !Number.isInteger(r.graph.modules) || !Number.isInteger(r.graph.bytes) || r.graph.modules < 1) bad.push("graph missing");
  if (!Array.isArray(r.rows) || !r.rows.length) { bad.push("rows missing"); return bad; }
  if (!r.rows.some((row) => row?.id === "floor")) bad.push("no floor row");
  for (const row of r.rows) {
    const id = typeof row?.id === "string" ? row.id : "?";
    if (id === "?") bad.push("a row has no id");
    if (!Number.isInteger(row?.n) || row.n < 1) bad.push(`${id}: n missing`);
    if (!isDist(row?.wall)) bad.push(`${id}: wall missing`);
    if (row?.ms !== undefined && !isDist(row.ms)) bad.push(`${id}: ms malformed`);
    if (row?.cpu !== undefined && !isDist(row.cpu)) bad.push(`${id}: cpu malformed`);
    if (!Number.isInteger(row?.bad) || row.bad < 0) bad.push(`${id}: bad missing`);
    if (id !== "floor" && id !== "?" && !/^[a-z-]+\/(cold|warm)$/.test(id)) bad.push(`${id}: id is not <policy>/<cold|warm>`);
  }
  return bad;
}

export const BENCH_TOLERANCE = {
  /** A row regressed when its floor-normalised CPU median grew by more than this share… */
  cpuRatio: 0.35,
  /** …and by more than this many ms (scaled to this machine's floor): small rows jitter by a few ms. */
  cpuMs: 20,
  /** Modules the gate's entry may gain before the release stops. */
  modules: 2,
  /** Share the graph's bytes may grow. */
  bytes: 0.1,
} as const;

export type BenchVerdict = "OK" | "REGRESSED" | "INCOMPARABLE";
export type BenchComparison = { verdict: BenchVerdict; findings: string[]; notes: string[] };

const major = (node: string): string => node.replace(/^v/, "").split(".")[0] ?? "";

/**
 * REGRESSED when the import graph grew past its allowance, a baseline row is gone or failed, or a cold row's
 * normalised CPU grew past both tolerances. Timing is INCOMPARABLE (never OK by default) across Node majors or
 * when either side has no CPU figures; the graph check holds regardless. Warm rows are reported, not gated: the
 * daemon's CPU is not the client's.
 */
export function compareBench(baseline: BenchReport, current: BenchReport): BenchComparison {
  const findings: string[] = [];
  const notes: string[] = [];
  const g0 = baseline.graph, g1 = current.graph;
  if (g1.modules > g0.modules + BENCH_TOLERANCE.modules) findings.push(`the gate's static import graph grew from ${g0.modules} to ${g1.modules} modules (allowance ${BENCH_TOLERANCE.modules}): every gate call loads them`);
  if (g1.bytes > g0.bytes * (1 + BENCH_TOLERANCE.bytes)) findings.push(`the gate's static import graph grew from ${g0.bytes} to ${g1.bytes} bytes (allowance ${BENCH_TOLERANCE.bytes * 100}%)`);
  if (g1.modules < g0.modules - BENCH_TOLERANCE.modules) notes.push(`import graph shrank ${g0.modules} → ${g1.modules} modules: rewrite the baseline (--write-baseline) to keep the gain`);

  for (const row of current.rows) if (row.bad > 0) findings.push(`${row.id}: ${row.bad} run(s) exited with neither 0 nor 2`);
  const floor0 = baseline.rows.find((r) => r.id === "floor")?.cpu?.p50;
  const floor1 = current.rows.find((r) => r.id === "floor")?.cpu?.p50;
  let timing = true;
  if (major(baseline.stamp.node) !== major(current.stamp.node)) { timing = false; notes.push(`timing not compared: baseline is Node ${baseline.stamp.node}, this run ${current.stamp.node}`); }
  else if (!floor0 || !floor1) { timing = false; notes.push("timing not compared: no CPU figures for the floor row on one side"); }

  for (const b of baseline.rows) {
    if (b.id === "floor" || !b.id.endsWith("/cold")) continue;
    const c = current.rows.find((r) => r.id === b.id);
    if (!c) { findings.push(`${b.id}: in the baseline, missing from this run`); continue; }
    if (!timing) continue;
    if (!b.cpu || !c.cpu) { notes.push(`${b.id}: no CPU figures, not compared`); continue; }
    const scale = floor1! / floor0!;
    const expected = b.cpu.p50 * scale;
    if (c.cpu.p50 > expected * (1 + BENCH_TOLERANCE.cpuRatio) && c.cpu.p50 - expected > BENCH_TOLERANCE.cpuMs * Math.max(1, scale)) {
      findings.push(`${b.id}: CPU p50 ${c.cpu.p50} ms against ${round1(expected)} ms expected from the baseline (${b.cpu.p50} ms × this machine's floor ratio ${round1(scale)}), over the ${BENCH_TOLERANCE.cpuRatio * 100}% / ${BENCH_TOLERANCE.cpuMs} ms tolerance`);
    } else if (c.cpu.p50 < expected * (1 - BENCH_TOLERANCE.cpuRatio)) {
      notes.push(`${b.id}: CPU p50 ${c.cpu.p50} ms, well under the baseline's ${round1(expected)} ms: rewrite the baseline to keep the gain`);
    }
  }
  return { verdict: findings.length ? "REGRESSED" : timing ? "OK" : "INCOMPARABLE", findings, notes };
}

/**
 * The asynchronous shadow judge's acceptance: over the calls a judge covers (Bash), the gate costs the same with a
 * shadow judge configured as without one. `no-judge` and `shadow-judge` are measured interleaved, so both saw the same
 * host; the fake judge takes hundreds of ms, so a judge asked on the hot path moves EVERY covered call by that much.
 * A row "is the same" when its wall-time p50 and p95 are within the larger of an absolute and a relative allowance.
 */
export const SHADOW_TOLERANCE = { p50Ms: 40, p50Ratio: 0.2, p95Ms: 120, p95Ratio: 0.5 } as const;
export type ShadowVerdict = "OK" | "FAILED" | "ABSENT";

export function shadowAcceptance(r: BenchReport): { verdict: ShadowVerdict; findings: string[]; notes: string[] } {
  const findings: string[] = [];
  const notes: string[] = [];
  let compared = 0;
  for (const start of ["cold", "warm"] as const) {
    const off = r.rows.find((row) => row.id === `no-judge/${start}`);
    const on = r.rows.find((row) => row.id === `shadow-judge/${start}`);
    if (!off?.judged || !on?.judged) continue;
    compared++;
    const a = off.judged.wall, b = on.judged.wall;
    const over = (x: number, base: number, ms: number, ratio: number): boolean => x - base > Math.max(ms, base * ratio);
    const line = `${start}: Bash wall p50 ${a.p50} → ${b.p50} ms, p95 ${a.p95} → ${b.p95} ms (judge off → on, n=${on.judged.n})`;
    if (over(b.p50, a.p50, SHADOW_TOLERANCE.p50Ms, SHADOW_TOLERANCE.p50Ratio)) findings.push(`${line}: the median moved by more than max(${SHADOW_TOLERANCE.p50Ms} ms, ${SHADOW_TOLERANCE.p50Ratio * 100}%) — the judge is on the hot path`);
    else if (over(b.p95, a.p95, SHADOW_TOLERANCE.p95Ms, SHADOW_TOLERANCE.p95Ratio)) findings.push(`${line}: the p95 moved by more than max(${SHADOW_TOLERANCE.p95Ms} ms, ${SHADOW_TOLERANCE.p95Ratio * 100}%)`);
    else notes.push(line);
    if (off.judged.ms && on.judged.ms) notes.push(`${start}: the gate's own clock on Bash p50 ${off.judged.ms.p50} → ${on.judged.ms.p50} ms, p95 ${off.judged.ms.p95} → ${on.judged.ms.p95} ms`);
    const s = on.shadow;
    if (s) {
      notes.push(`${start}: ${s.decisions} decisions${s.served_warm !== undefined ? ` (${s.served_warm} served by the warm daemon)` : ""}; judge asked in line ${s.inline}, queued ${s.deferred}, JudgeShadow receipts ${s.verdicts}, drop receipts ${s.dropped}, left in the queue ${s.unanswered}`);
      if (s.inline > 0) findings.push(`${start}: ${s.inline} decision(s) asked the shadow judge in line`);
      if (s.deferred > 0 && s.verdicts + s.dropped === 0) findings.push(`${start}: ${s.deferred} verdict(s) were queued and none was recorded — the drainer did not run`);
      if (start === "warm" && s.served_warm === 0) findings.push("warm: the daemon served no call of a shadow-judge policy");
    }
  }
  return { verdict: !compared ? "ABSENT" : findings.length ? "FAILED" : "OK", findings, notes };
}

export function renderBench(r: BenchReport): string {
  const f = (d?: Dist): string => (d ? `${d.p50.toFixed(0)} / ${d.p95.toFixed(0)}` : "—");
  const out = [
    `gate-bench · opengate ${r.stamp.version} · node ${r.stamp.node} · ${r.stamp.platform}/${r.stamp.arch} · ${r.stamp.cpus} cpu · load1 ${r.stamp.load1.toFixed(2)} · n=${r.stamp.n}/call · corpus ${r.stamp.corpus.slice(0, 12)}`,
    `static import graph of the gate: ${r.graph.modules} modules, ${(r.graph.bytes / 1024).toFixed(0)} KiB`,
    `  ${"row".padEnd(18)} ${"n".padStart(5)}  ${"wall p50/p95".padStart(13)}  ${"gate ms p50/p95".padStart(15)}  ${"cpu p50/p95".padStart(12)}  bad`,
  ];
  for (const row of r.rows) out.push(`  ${row.id.padEnd(18)} ${String(row.n).padStart(5)}  ${f(row.wall).padStart(13)}  ${f(row.ms).padStart(15)}  ${f(row.cpu).padStart(12)}  ${row.bad}`);
  for (const row of r.rows) {
    if (!row.phases) continue;
    const top = Object.entries(row.phases).filter(([, v]) => v >= 1).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(" · ");
    out.push(`  ${row.id}: phase medians (ms) ${top}`);
  }
  return out.join("\n");
}
