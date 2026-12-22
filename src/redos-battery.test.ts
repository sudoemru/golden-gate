import { test } from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

/**
 * ReDoS battery (#99). `decide()` and everything else on the gate path is synchronous regex work on text the
 * agent controls. decide-guard.ts BOUNDS the damage of a slow pattern; this battery is the regression net that
 * keeps the patterns we ship from being slow in the first place (a guarded timeout is a denied call the operator
 * did not ask for). Every entry point runs on 164 hostile inputs of 200 KB and of 300 chars, each in a worker
 * with a hard stop, so a regression fails a test instead of hanging it.
 *
 * One test per entry point (and per ten built-in rules): one test over all of them needed more than its 600 s
 * when several paths were slow, and its sweep kept running after the timeout. A test that times out now stops
 * its worker through the test's abort signal.
 *
 * What fails is growth, not a slow machine (audit MEDIUM-1, 11.10.2026: a 2-core Windows runner took 2.3 s on a
 * linear 200 KB case that takes ~90 ms here). An input over the bound is timed again, and at half size in a
 * half-size worker; it fails only when it stays over the bound AND doubling the input more than triples the time
 * (linear ≈ 2×, quadratic ≈ 4×), or when it reaches the hard ceiling.
 */
const WORKER = new URL("./redos-battery.worker.testkit.ts", import.meta.url);
/** Nothing linear takes this long even on a slow runner; the worker is stopped here. */
const CEILING_MS = 10_000;

type Ready = { ready: true; entries: string[]; cases: string[] };
type Slow = { entry: string; input: string; ms: number | "timeout"; half?: number | "timeout" };
type InputSet = "tokens" | "structured";
type Opts = { only?: (name: string) => boolean; signal?: AbortSignal; set?: InputSet };

/** One battery worker: `time(entry, i)` runs one case and returns its ms, "timeout" at the ceiling, or "aborted". */
async function session(size: number, set: InputSet | undefined, signal: AbortSignal | undefined, half = false) {
  let w: Worker | null = null;
  let names: string[] = [];
  const start = (): Promise<void> => new Promise((resolve, reject) => {
    w = new Worker(WORKER, { workerData: { size, set, half } });
    w.once("error", reject);
    w.once("message", (m: Ready) => { names = m.cases; resolve(); });
  });
  await start();
  const time = async (entry: string, index: number): Promise<number | "timeout" | "aborted"> => {
    if (signal?.aborted) return "aborted";
    const ms = await new Promise<number | "timeout" | "aborted">((resolve) => {
      const done = (v: number | "timeout" | "aborted") => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onAbort = () => { void w?.terminate(); done("aborted"); };
      const timer = setTimeout(() => { void w!.terminate(); done("timeout"); }, CEILING_MS);
      signal?.addEventListener("abort", onAbort, { once: true });
      w!.once("message", (m: { ms: number }) => done(m.ms));
      w!.postMessage({ entry, index });
    });
    if (ms === "timeout") await start();
    return ms;
  };
  return { names: () => names, time, stop: async () => { await w?.terminate(); } };
}

const min = (a: number | "timeout", b: number | "timeout"): number | "timeout" => (a === "timeout" ? b : b === "timeout" ? a : Math.min(a, b));

/** A case over the bound, timed again at full and at half size: is it still slow AND growing faster than linear? */
async function confirm(cand: Slow[], size: number, boundMs: number, set: InputSet | undefined, signal: AbortSignal | undefined): Promise<Slow[]> {
  if (!cand.length) return [];
  const full = await session(size, set, signal);
  const half = await session(Math.floor(size / 2), set, signal, true);
  const out: Slow[] = [];
  try {
    for (const c of cand) {
      const i = full.names().indexOf(c.input);
      // Timed twice, like the half size below: the first call in a fresh worker also pays for compiling every rule
      // regex the input reaches (~150 ms for `$(` x150), which is a one-off cost, not growth with input size.
      const again1 = await full.time(c.entry, i);
      if (again1 === "aborted") return out;
      const again2 = again1 === "timeout" ? again1 : await full.time(c.entry, i);
      if (again2 === "aborted") return out;
      const best = min(c.ms, min(again1, again2));
      if (best !== "timeout" && best <= boundMs) continue; // it was the machine, not the input
      const h1 = await half.time(c.entry, i);
      const h2 = h1 === "timeout" || h1 === "aborted" ? h1 : await half.time(c.entry, i);
      if (h1 === "aborted" || h2 === "aborted") return out;
      const h = min(h1, h2);
      const grows = best === "timeout" || h === "timeout" || best / Math.max(h, 1) >= 3;
      if (grows || best >= CEILING_MS) out.push({ ...c, ms: best === "timeout" ? best : Math.round(best), half: h === "timeout" ? h : Math.round(h) });
    }
  } finally {
    await full.stop();
    await half.stop();
  }
  return out;
}

async function sweep(entries: string[], size: number, boundMs: number, { only, signal, set }: Opts = {}): Promise<Slow[]> {
  const cand: Slow[] = [];
  const s = await session(size, set, signal);
  const abort = () => { void s.stop(); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (const entry of entries) {
      const names = s.names();
      for (let i = 0; i < names.length; i++) {
        if (only && !only(names[i]!)) continue;
        const ms = await s.time(entry, i);
        if (ms === "aborted") return cand;
        if (ms === "timeout" || ms > boundMs) cand.push({ entry, input: names[i]!, ms: ms === "timeout" ? ms : Math.round(ms) });
      }
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await s.stop();
  }
  return confirm(cand, size, boundMs, set, signal);
}

const probe = (): Promise<string[]> => new Promise((resolve, reject) => {
  const w = new Worker(WORKER);
  w.once("error", reject);
  w.once("message", (m: Ready) => { void w.terminate(); resolve(m.entries); });
});

const show = (slow: Slow[]) => slow.map((s) => `${s.entry} on ${s.input}: ${s.ms}${typeof s.ms === "number" ? " ms" : ""}, half size ${s.half}${typeof s.half === "number" ? " ms" : ""}`).join("\n");

/**
 * `npm test` runs a representative subset (every entry point, one in FAST_RULE_STRIDE rule chunks, structured and short
 * sets); `npm run test:redos` (OPENGATE_REDOS=full) runs every case and is what release:check and CI run, so no case is
 * dropped from CI — the full sweep takes tens of minutes, too long for the inner loop.
 */
const FULL = process.env.OPENGATE_REDOS === "full";
const FAST_RULE_STRIDE = 5;
/** The fast subset also times every second hostile input (chosen by a stable hash of its name); the full sweep times all of them (#352). */
const FAST_INPUT_STRIDE = 2;
const nameHash = (n: string): number => { let h = 0; for (let i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) >>> 0; return h; };
const inFastSample = (n: string): boolean => FULL || nameHash(n) % FAST_INPUT_STRIDE === 0;
/**
 * A sweep's wall time is cases x ~150 ms on a quiet core and several times that under a loaded host (221-254 s measured for
 * rules 150-159 when the whole chunk ran, `decide` and `normalise` hit the old 300 s on a loaded host). Slowness is judged per case (1.5 s bound + growth check), never by
 * this guard, which only stops a hung sweep.
 */
const SWEEP_TIMEOUT_MS = 900_000;

const ENTRIES = await probe();
const RULES = ENTRIES.filter((e) => e.startsWith("rule#"));

test("battery has the shape the issue asks for", () => {
  assert.ok(RULES.length >= 100, "one entry per built-in rule");
  for (const e of ["decide", "normalise", "resolve", "canonCommand", "canonPath", "redact", "findings", "approvalSummary", "summarize", "judgeState", "checkpointParse", "redactJson", "redactValue"]) {
    assert.ok(ENTRIES.includes(e), e);
  }
});

for (const entry of ENTRIES.filter((e) => !e.startsWith("rule#"))) {
  test(`${entry} is fast on 200 KB hostile input`, { timeout: SWEEP_TIMEOUT_MS }, async (t) => {
    const slow = await sweep([entry], 200_000, 1_500, { signal: t.signal });
    assert.deepEqual(slow, [], `\n${show(slow)}`);
  });
}

for (let k = 0; k < RULES.length; k += 10) {
  const chunk = RULES.slice(k, k + 10);
  const sampled = FULL || (k / 10) % FAST_RULE_STRIDE === 0;
  test(`built-in rules ${chunk[0]}–${chunk.at(-1)} alone are fast on 200 KB hostile input`, { timeout: SWEEP_TIMEOUT_MS, skip: sampled ? false : "fast subset (OPENGATE_REDOS=full / npm run test:redos runs it)" }, async (t) => {
    const slow = await sweep(chunk, 200_000, 1_500, { only: (n) => !n.endsWith("+z") && inFastSample(n), signal: t.signal });
    assert.deepEqual(slow, [], `\n${show(slow)}`);
  });
}

// Structured shapes (audit CRITICAL-2): small commands whose function/alias/`bash -c`/`eval`/here-string/`$( )`
// expansion multiplies. These reach the resolver on the inline path, which has no worker and no deadline. Half size
// for these is half the fan-out k.
for (const entry of ["decide", "normalise", "resolve", "approvalSummary"]) {
  test(`${entry} is fast on structured hostile shell input`, { timeout: SWEEP_TIMEOUT_MS }, async (t) => {
    const slow = await sweep([entry], 0, 1_500, { signal: t.signal, set: "structured" });
    assert.deepEqual(slow, [], `\n${show(slow)}`);
  });
}

test("short hostile input (300 chars, what a receipt summary redacts) never backs off", { timeout: SWEEP_TIMEOUT_MS }, async (t) => {
  const slow = await sweep(ENTRIES, 300, 150, { signal: t.signal });
  assert.deepEqual(slow, [], `\n${show(slow)}`);
});
