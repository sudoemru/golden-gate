/**
 * The shadow judge's queue — the half the gate's hot path touches.
 *
 * A judge in `shadow` mode only measures: its verdict can never change a decision. Asking it inside the decision
 * therefore bought nothing and cost a model call per Bash call (p50 247 ms / p95 450 ms over 5,202 live decisions,
 * measurement.md §5.98). The gate now only QUEUES what it would have sent, after the decision's receipt is written,
 * and a detached drainer (judge-shadow.ts) asks the judge later and records a `JudgeShadow` receipt that names the
 * decision's event id.
 *
 * What is in the queue: exactly the text the synchronous call sent — `judgeState()`'s output, already redacted and
 * capped, and never produced for an input with a critical finding — plus the decision's id and the receipt's own
 * routing fields. No key, no raw tool input. The directory is 0700, each entry 0600.
 *
 * Layout under `$OPENGATE_HOME/judge-shadow/`:
 *   q/<time>-<pid>-<seq>.json   one entry per file; written to a dot-file and renamed, so a reader never sees half
 *   dropped                     one byte per entry dropped because the queue was full (its size is the counter)
 *   lock                        the live drainer (or a kick that has just started one); fresh = mtime within LOCK_STALE_MS
 *
 * Bounded: more than `max` entries → the OLDEST are deleted and counted. Everything here is fail-open: a queue that
 * cannot be written costs a shadow sample, never a decision. This file is in the gate's static import graph: node
 * builtins only.
 */
import { appendFileSync, mkdirSync, openSync, closeSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Entries kept. At ~2.5 KiB an entry the queue tops out near 0.6 MiB. */
export const SHADOW_QUEUE_MAX = 256;
/** A lock not touched for this long belongs to nobody. The drainer touches it every LOCK_BEAT_MS. */
export const LOCK_STALE_MS = 15_000;
export const LOCK_BEAT_MS = 2_000;

export type ShadowEntry = {
  v: 1;
  /** Ledger id of the GateDecision this verdict belongs to. */
  decision: number;
  /** When it was queued (ms since epoch). */
  at: number;
  sessionId: string;
  agent: string;
  toolName: string;
  cwd: string | null;
  /** What the deterministic policy said; a shadow verdict on an `allow` is the one that would have escalated. */
  policyAction: "allow" | "ask";
  /** judgeState().state: redacted, capped. The only call text in the queue. */
  state: string;
  /** judgeState().hash — the `input` field of the judge receipt. */
  input: string;
};

export const shadowDir = (home: string): string => join(home, "judge-shadow");
export const shadowQueueDir = (home: string): string => join(shadowDir(home), "q");
export const shadowDroppedFile = (home: string): string => join(shadowDir(home), "dropped");
export const shadowLockFile = (home: string): string => join(shadowDir(home), "lock");

let seq = 0;

/** Queue file names, oldest first. Dot-files (half-written entries) are not entries. */
export function shadowEntries(home: string): string[] {
  try {
    return readdirSync(shadowQueueDir(home)).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
  } catch { return []; }
}

/** Entries waiting and entries dropped since the drainer last reported them. For doctor/status; never throws. */
export function shadowQueueState(home: string): { queued: number; dropped: number } {
  let dropped = 0;
  try { dropped = statSync(shadowDroppedFile(home)).size; } catch { /* none dropped */ }
  return { queued: shadowEntries(home).length, dropped };
}

/**
 * Put one entry in the queue; drop the oldest past `max` and count them. Never throws.
 * One small write, one rename and one readdir: measured at well under a millisecond (measurement.md §5.98).
 */
export function enqueueShadow(home: string, entry: ShadowEntry, max: number = SHADOW_QUEUE_MAX): { queued: boolean; dropped: number } {
  try {
    const dir = shadowQueueDir(home);
    const name = `${Date.now().toString(36).padStart(9, "0")}-${process.pid.toString(36)}-${(seq++).toString(36).padStart(4, "0")}.json`;
    const tmp = join(dir, `.${name}.tmp`);
    const body = JSON.stringify(entry);
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, body, { mode: 0o600 });
    }
    renameSync(tmp, join(dir, name));
    let dropped = 0;
    const all = shadowEntries(home);
    for (const old of all.slice(0, Math.max(0, all.length - Math.max(1, max)))) {
      try { unlinkSync(join(dir, old)); dropped++; } catch { /* the drainer took it first: not a drop */ }
    }
    if (dropped) appendFileSync(shadowDroppedFile(home), "x".repeat(dropped), { mode: 0o600 });
    return { queued: true, dropped };
  } catch {
    return { queued: false, dropped: 0 };
  }
}

/** Is a drainer (or a kick that just started one) holding the lock? One stat. */
export function drainerAlive(home: string, now: number = Date.now()): boolean {
  try { return now - statSync(shadowLockFile(home)).mtimeMs < LOCK_STALE_MS; } catch { return false; }
}

/**
 * Make sure a drainer is running: nothing to do while the lock is fresh (one stat — the usual case, a drainer lingers
 * for a while after its last entry); otherwise take the lock as a "kick" and start one detached `opengate judge drain`,
 * which takes the lock over. The kick lock is what keeps a burst of gate processes from starting a drainer each.
 * The child gets this process's environment (in the warm daemon: the client's), as the synchronous call did.
 * Off with OPENGATE_JUDGE_SHADOW_NO_SPAWN=1 (tests; `opengate maintain` and `opengate judge drain --once` still drain).
 * Never throws; returns whether a drainer was started.
 */
export async function kickShadowDrain(home: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    if (env.OPENGATE_JUDGE_SHADOW_NO_SPAWN === "1") return false;
    if (drainerAlive(home)) return false;
    const lock = shadowLockFile(home);
    let fd: number;
    try {
      fd = openSync(lock, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
      // Stale (checked above): its owner is gone. Replace it; two kickers racing here start two drainers at worst,
      // and an entry is still handled once (the drainer claims an entry by deleting it).
      try { unlinkSync(lock); fd = openSync(lock, "wx", 0o600); } catch { return false; }
    }
    try { writeSync(fd, JSON.stringify({ pid: 0, kick: process.pid })); } finally { closeSync(fd); }
    const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [...process.execArgv, cli, "judge", "drain"], { detached: true, stdio: "ignore", env });
    child.on("error", () => { /* best effort: the kick lock goes stale and the next call tries again */ });
    child.unref();
    return true;
  } catch { return false; }
}
