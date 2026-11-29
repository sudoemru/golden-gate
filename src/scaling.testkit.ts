/**
 * "Is it fast?" without an absolute millisecond bound (audit MEDIUM-1, 11.10.2026). What these tests guard is
 * super-linear growth, not the speed of the machine: a shared 2-core Windows runner measured 2.3 s for a linear
 * path that takes ~90 ms on a laptop, and the red CI was that, not a regression. The rule:
 *   - under `bound` the run passes outright;
 *   - above it, doubling the input may at most triple the time (linear ≈ 2×, quadratic ≈ 4×), and nothing may
 *     pass `ceiling`.
 *
 * How the pair is measured matters as much as the rule (todo #117, 14.10): the full and half sizes used to be
 * timed one after the other, so a burst of load on a shared runner landed on one side only — `canonCommand` at
 * 303 ms against 31 ms read as 9.6×, a different test fell each run, and none of it was a regression. Now the
 * two sizes are timed INTERLEAVED (full, half, full, half, …; best of each), so load slows both sides of the
 * pair, and a pair that fails is measured once more before the test fails: a super-linear path fails every
 * time, a burst of load does not.
 */
import assert from "node:assert/strict";

/**
 * Milliseconds of CPU this process has used (user + system). A synchronous regex or parser burns CPU for as long
 * as it runs, so a super-linear blowup shows here exactly as on a wall clock; a busy host that merely
 * deschedules the process (the full suite runs ~100 files in parallel) does not. That is why the timing checks
 * measure CPU, not wall time (suite-green): the same test went red on a loaded host with no code change.
 * (Process-wide: includes GC helper threads, which is right — GC is part of the cost of a blowup.)
 */
export const cpuMs = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** CPU milliseconds `f` took. Synchronous work only: a wait (timer, I/O) costs no CPU and is not measured. */
export const timed = (f: () => unknown): number => {
  const t0 = cpuMs();
  f();
  return cpuMs() - t0;
};

/** Smallest of `rounds` CPU timings of `f`. */
export const bestOf = (f: () => unknown, rounds = 3): number => {
  let m = Infinity;
  for (let i = 0; i < rounds; i++) m = Math.min(m, timed(f));
  return m;
};

/** Best of `rounds` for each side, taken alternately so whatever slows the machine slows both. */
export function interleavedBest(full: () => number, half: () => number, rounds = 3): { full: number; half: number } {
  let f = Infinity;
  let h = Infinity;
  for (let i = 0; i < rounds; i++) {
    f = Math.min(f, full());
    h = Math.min(h, half());
  }
  return { full: f, half: h };
}

/** Doubling the input may at most `maxRatio` the time, under `ceiling`; a failing pair is re-measured once. */
export function scalesLinearly(
  label: string,
  full: () => number,
  half: () => number,
  { ceiling, maxRatio = 3, attempts = 2, rounds = 3 }: { ceiling: number; maxRatio?: number; attempts?: number; rounds?: number },
): void {
  let last = { full: Infinity, half: 1 };
  for (let a = 0; a < attempts; a++) {
    last = interleavedBest(full, half, rounds);
    if (last.full < ceiling && last.full / last.half < maxRatio) return;
  }
  assert.fail(`${label}: ${last.full.toFixed(0)} ms, ${(last.full / last.half).toFixed(1)}× the half-size input (${last.half.toFixed(0)} ms) on ${attempts} interleaved measurements`);
}

/** `run(n)` does the work at size n and returns its milliseconds. */
export function assertScales(label: string, n: number, run: (n: number) => number, { bound = 2_000, ceiling = 10_000 } = {}): void {
  const first = run(n);
  if (first < bound) return;
  scalesLinearly(label, () => run(n), () => run(Math.floor(n / 2)), { ceiling, rounds: 2 });
}
