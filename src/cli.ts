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
import { homedir } from "node:os";
import { setFlagsFromString } from "node:v8";
import { join } from "node:path";

// V8 code cache for the built CLI (not for `node src/cli.ts` runs, which test harnesses spawn by the hundred).
// Lives in the operator's own home, not the shared tmpdir: a code cache is trusted bytes. Keyed by Node on the
// source hash and V8 version, so an upgrade or an edit recompiles on its own. OPENGATE_NO_COMPILE_CACHE=1 opts out.
if (import.meta.url.endsWith(".js") && !process.env.OPENGATE_NO_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE) {
  try {
    enableCompileCache(process.env.NODE_COMPILE_CACHE ?? join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "compile-cache"));
  } catch { /* a cache that cannot be had costs speed, never the command */ }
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
  await cmdHook(argv, raw);
} else if (lean) {
  const { runGateCommand } = await import("./gate-cmd.ts");
  await runGateCommand(argv, raw);
} else {
  await import("./cli-main.ts");
}
