#!/usr/bin/env node
/**
 * opengate — process entry (the `bin`), kept deliberately tiny.
 *
 * The two commands wired into EVERY tool call of every agent (`gate`, `hook`) must not pay for the other
 * ~140 modules of the CLI (2.8 MB of JS): this file imports nothing heavy, enables the V8 compile cache,
 * and then loads exactly what the command needs. Everything else runs in cli-main.ts, the full CLI,
 * unchanged. Measured in docs/measurement.md §5.89.
 *
 * Decision paths stay fail-closed: both lean commands catch their own failures (gate → deny, hook → logged,
 * exit 0), and if the lean module cannot even load, Node exits non-zero — which a harness treats as a
 * blocking/failed hook, never as an allow for the gate (a pre-tool hook that exits 1 is a non-block error in
 * Claude Code, exactly as before this change when cli.js failed to load).
 */
import "./quiet-warnings.ts"; // first: before anything loads node:sqlite
import { enableCompileCache } from "node:module";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { join } from "node:path";
import { PhaseClock } from "./phase-clock.ts";

// The gate's phase clock starts at process start; everything up to here is node's bootstrap and the compile cache.
const clock = new PhaseClock();
clock.lap("boot");

// V8 code cache for the built CLI (not for `node src/cli.ts` runs, which test harnesses spawn by the hundred).
// Lives in the operator's own home, not the shared tmpdir: a code cache is trusted bytes. Keyed by Node on the
// source hash and V8 version, so an upgrade or an edit recompiles on its own. OPENGATE_NO_COMPILE_CACHE=1 opts out.
if (import.meta.url.endsWith(".js") && !process.env.OPENGATE_NO_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  try {
    enableCompileCache(process.env.NODE_COMPILE_CACHE ?? join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "compile-cache"));
  } catch { /* a cache that cannot be had costs speed, never the command */ }
}

/** Did the last decision in this home use the deadline worker? One small file read (gate-cmd.ts writes it); any doubt = no. */
function workerHint(): boolean {
  try {
    const home = process.env.OPENGATE_HOME ?? join(homedir(), ".opengate");
    return (JSON.parse(readFileSync(join(home, "gate-tail.json"), "utf8")) as { worker?: unknown }).worker === true;
  } catch { return false; }
}

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "help";

// One-shot process: V8 normally runs a regex's FIRST execution on a bytecode interpreter and recompiles it to native on
// the second, so the ~145 policy rules pay for compiling the big ones twice (measured: decide() 125 -> 57 ms CPU).
// Compiling once is pure engine strategy: matching semantics and the backtracking behaviour are unchanged, and the
// guard's deadline still bounds a runaway pattern. (--no-regexp-optimization was tried and rejected: 5-7x slower on
// large inputs.) Set before any module that executes a regex is loaded.
if (cmd === "gate" || cmd === "hook") {
  try { setFlagsFromString("--no-regexp-tier-up"); } catch { /* an engine without the flag just keeps its default */ }
}

// Opt-in warm daemon (ADR-032): only if its socket exists (one lstat) is stdin read here and offered to it. Anything but a
// complete, authenticated, matching answer returns to the ordinary path below with the same bytes: never an allow.
const lean = (cmd === "hook" && !argv.includes("--help") && !argv.includes("-h"))
  || (cmd === "gate" && argv[1] !== "replay" && !argv.includes("--report"));
let raw: string | undefined;
let served = false;
if (lean) {
  const proto = await import("./gated-proto.ts");
  if (proto.daemonPresent()) {
    raw = await proto.readStdinRaw();
    const got = await proto.attempt(cmd as "gate" | "hook", argv, raw);
    clock.lap("daemon");
    if ("served" in got) {
      process.stdout.write(got.served.stdout);
      if (got.served.stderr) process.stderr.write(got.served.stderr + "\n");
      process.exitCode = got.served.exitCode;
      served = true;
    }
  }
}

if (served) {
  // answered by the warm daemon; nothing else to load
} else if (lean && cmd === "hook") {
  const { cmdHook } = await import("./hook-cmd.ts");
  await cmdHook(argv, raw, { startedAt: 0 });
} else if (lean) {
  // The previous decision needed the deadline worker (a policy with patterns of the operator's own): start it now,
  // so that it boots on another core WHILE this thread loads the gate's modules, instead of after (PR-5: the worker's
  // boot was ~260 ms of pure waiting). Only timing moves: it is the worker DecideGuard would start, a wrong guess
  // costs an idle thread that dies with the process, and a failed start is ignored (the guard starts its own).
  let prestarted: { worker: import("node:worker_threads").Worker; dead: () => boolean } | undefined;
  if (workerHint()) {
    try {
      const { Worker } = await import("node:worker_threads");
      const worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./decide-worker.ts" : "./decide-worker.js", import.meta.url));
      let dead = false;
      // From the first tick: an unhandled worker 'error' would crash this process, and a crashed hook is not a deny.
      worker.on("error", () => { dead = true; });
      worker.on("exit", () => { dead = true; });
      worker.unref();
      prestarted = { worker, dead: () => dead };
    } catch { /* no early worker: the guard starts one when a job needs it */ }
  }
  const { runGateCommand } = await import("./gate-cmd.ts");
  clock.lap("load");
  await runGateCommand(argv, raw, clock, prestarted);
} else if (cmd === "judge" && argv[1] === "drain") {
  // The shadow judge's drainer (judge-shadow.ts): started detached by the gate, so it must not load the full CLI either.
  const { cmdJudgeDrain } = await import("./judge-shadow.ts");
  await cmdJudgeDrain(argv);
} else if (cmd === "pace" && argv[1] === "record") {
  // Runs from a status line on every message: only the snapshot writer is loaded, never the ledger (pace-data.ts).
  await (await import("./pace-data.ts")).recordFromStdin(argv.slice(2));
} else if (cmd === "statusline") {
  // Runs on every prompt redraw: its own small module, not the full CLI (statusline.ts).
  const { cmdStatusline } = await import("./statusline.ts");
  process.exitCode = await cmdStatusline(argv.slice(1));
} else {
  await import("./cli-main.ts");
}
