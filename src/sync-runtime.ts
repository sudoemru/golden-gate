/**
 * Sync S1 runtime (sync plan §5.6): push at every Stop, a bounded pull at
 * session start, and the hub guard both of them — and the agent — run behind.
 *
 * Contracts:
 *   - The Stop hook never waits on the network. It writes a one-line push
 *     request and starts a detached `opengate sync push --quiet`; that costs a
 *     stat, a small write and a spawn (measured: docs/plans/notes/sync-w3.md).
 *   - The push serves every request made before it started. A request that
 *     lands while another run holds `sync/lock` is served by that holder when
 *     it finishes (`runCovering`), or by the one waiter that queues behind it.
 *   - The session-start pull is bounded twice: the engine stops starting new
 *     records at the deadline, and every hub call is cut at the same deadline,
 *     so a hung hub costs the session the budget and no more. A cut call's
 *     own work (an ssh child, an fs read) may still be in flight: the caller
 *     ends its process once its output is flushed (`exitWhenFlushed`).
 *   - Fail-open everywhere: nothing here throws into a hook.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { syncNow, type SyncProblem, type SyncResult } from "./sync-engine.ts";
import { hubFromAddress, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { readSyncSettings, readSyncState, settingsPath } from "./sync-state.ts";
import { roster } from "./team.ts";

/** Sync plan §7: session-start pull ≤ 1.5 s p95, fail-open. */
export const START_PULL_BUDGET_MS = 1500;
/** A hub call that takes longer than this outside session start is treated as unreachable. */
export const HUB_CALL_TIMEOUT_MS = 30_000;

export const syncConfigured = (home: string): boolean => existsSync(settingsPath(home));
export const pushRequestPath = (home: string): string => join(home, "sync", "push-request");
const lockPath = (home: string): string => join(home, "sync", "lock");
const waiterPath = (home: string): string => join(home, "sync", "push-waiter");

const message = (err: unknown): string => redact(err instanceof Error ? err.message : String(err));
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// ── the hub guard ───────────────────────────────────────────────────────────

/**
 * Race one hub call against a timer. The losing call is not cancelled (no hub
 * takes a signal): its result is dropped and `onCut` is told, so a short-lived
 * process knows it must exit rather than wait for it.
 */
function bounded<T>(op: () => Promise<T>, ms: number, what: string, onCut?: () => void, signal?: AbortSignal): Promise<T> {
  // Never started, so nothing is left running: not a cut.
  if (ms <= 0) return Promise.reject(new Error(`hub ${what} skipped: no time left`));
  if (signal?.aborted) return Promise.reject(new Error(`hub ${what} skipped: stopping`));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = Number.isFinite(ms) ? setTimeout(() => finish(() => { onCut?.(); reject(new Error(`hub ${what} did not answer within ${Math.round(ms)} ms`)); }), ms) : undefined;
    const onAbort = () => finish(() => { onCut?.(); reject(new Error(`hub ${what} abandoned: stopping`)); });
    function finish(then: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      then();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    let started: Promise<T>;
    try { started = op(); } catch (err) { started = Promise.reject(err); }
    started.then((value) => finish(() => resolve(value)), (err: unknown) => finish(() => reject(err)));
  });
}

/**
 * A hub whose sync calls cannot hang: each one gets `limit()` ms (re-read per
 * call, so a deadline shrinks it). After one call is cut, every later call on
 * this guard fails at once — a hub that hung once in a run costs the run one
 * timeout, not one per call, and the next hub gets the time (pull falls back).
 * So build a fresh guard per run. `watch` gets its own long-poll time plus a
 * margin. Pairing calls pass through untouched — they have their own clock.
 */
export function guardHub(hub: SyncHub, limit: number | (() => number), onCut?: () => void, signal?: AbortSignal): SyncHub {
  const ms = typeof limit === "function" ? limit : () => limit;
  let dead = false;
  const cut = () => { dead = true; onCut?.(); };
  const call = <T>(op: () => Promise<T>, what: string): Promise<T> =>
    dead ? Promise.reject(new Error(`hub ${what} skipped: it did not answer earlier in this run`)) : bounded(op, ms(), what, cut, signal);
  const guarded: SyncHub = {
    address: hub.address,
    put: (device, seq, blob) => call(() => hub.put(device, seq, blob), "put"),
    heads: () => call(() => hub.heads(), "heads"),
    get: (device, after) => call(() => hub.get(device, after), "get"),
    list: (device) => call(() => hub.list(device), "list"),
    pairPut: (token, name, blob) => hub.pairPut(token, name, blob),
    pairGet: (token, name) => hub.pairGet(token, name),
  };
  if (hub.pairClear) guarded.pairClear = (mailbox) => hub.pairClear!(mailbox);
  // A watch that outlives its own timeout is cut, but it does not mark the hub dead: the next poll decides.
  if (hub.watch) guarded.watch = (cursor, timeoutMs) => bounded(() => hub.watch!(cursor, timeoutMs), timeoutMs + 10_000, "watch", onCut, signal);
  return guarded;
}

/** The hubs in sync.json, each behind the guard. */
export function configuredHubs(home: string, limit: number | (() => number) = HUB_CALL_TIMEOUT_MS, onCut?: () => void): SyncHub[] {
  return readSyncSettings(home).hubs.map((address) => guardHub(hubFromAddress(address, undefined, { home }), limit, onCut));
}

// ── push at every Stop ──────────────────────────────────────────────────────

export type Spawner = (command: string, args: string[]) => void;

const detachedSpawn: Spawner = (command, args) => {
  // Detached + ignored stdio: the hook's pipes are not inherited, so the
  // harness does not wait for the push, and the push outlives the hook.
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
};

function writeRequest(home: string, at: number): void {
  const path = pushRequestPath(home);
  mkdirSync(join(home, "sync"), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, String(at), { mode: 0o600 });
  renameSync(tmp, path);
}

/** When the newest push request was made (epoch ms), or null. A torn or odd file counts as "just now". */
export function readPushRequest(home: string, now: () => number = Date.now): number | null {
  let text: string;
  try { text = readFileSync(pushRequestPath(home), "utf8"); } catch { return null; }
  const at = Number(text.trim());
  return Number.isFinite(at) && at > 0 ? at : now();
}

/**
 * The Stop hook's part: ask for a push and return. Nothing when sync is not
 * configured. Never throws; the elapsed time is returned so it can be measured.
 */
export function requestPush(home: string, deps: { spawn?: Spawner; command?: string; args?: string[]; now?: () => number } = {}): { requested: boolean; ms: number; error?: string } {
  const started = performance.now();
  const took = () => Math.round((performance.now() - started) * 100) / 100;
  try {
    if (!syncConfigured(home)) return { requested: false, ms: took() };
    writeRequest(home, (deps.now ?? Date.now)());
    const command = deps.command ?? process.execPath;
    const args = deps.args ?? [...process.execArgv, realpathSync(process.argv[1]!), "sync", "push", "--quiet"];
    (deps.spawn ?? detachedSpawn)(command, args);
    return { requested: true, ms: took() };
  } catch (err) {
    return { requested: false, ms: took(), error: message(err) };
  }
}

const isBusy = (result: SyncResult): boolean => result.problems.some((p) => p.kind === "busy");

/**
 * Run, then run again while a push request is as new as the run's start: a
 * Stop that fired while this run held the lock got "busy" and left its request
 * for whoever holds the lock to serve. Checked AFTER the run released the lock,
 * so a request either sees a free lock or is seen here. Returns busy when
 * another process held the lock for the first round.
 */
export async function runCovering(home: string, run: () => Promise<SyncResult>, opts: { now?: () => number; maxRounds?: number } = {}): Promise<{ result: SyncResult | null; rounds: number; busy: boolean }> {
  const now = opts.now ?? Date.now;
  const maxRounds = opts.maxRounds ?? 3;
  let last: SyncResult | null = null;
  for (let round = 1; round <= maxRounds; round++) {
    const startedAt = now();
    const result = await run();
    if (isBusy(result)) return { result: last ?? result, rounds: round, busy: last === null };
    last = result;
    const asked = readPushRequest(home, now);
    if (asked === null || asked < startedAt) return { result, rounds: round, busy: false };
  }
  return { result: last, rounds: maxRounds, busy: false };
}

/** Whether a live sync run holds the home's lock (same staleness rule as the engine's). */
export function syncLockHeld(home: string): boolean {
  try {
    const held = JSON.parse(readFileSync(lockPath(home), "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (!Number.isSafeInteger(held.pid) || typeof held.startedAt !== "number" || Date.now() - held.startedAt >= 10 * 60_000) return false;
    try { process.kill(Number(held.pid), 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
  } catch { return false; }
}

function takeWaiter(home: string): boolean {
  const path = waiterPath(home);
  mkdirSync(join(home, "sync"), { recursive: true, mode: 0o700 });
  const body = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  try { writeFileSync(path, body, { flag: "wx", mode: 0o600 }); return true; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false; }
  try {
    const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (Number.isSafeInteger(held.pid) && typeof held.startedAt === "number" && Date.now() - held.startedAt < 5 * 60_000) {
      try { process.kill(Number(held.pid), 0); return false; } catch (e) { if ((e as NodeJS.ErrnoException).code === "EPERM") return false; }
    }
  } catch { /* unreadable: stale */ }
  try { unlinkSync(path); writeFileSync(path, body, { flag: "wx", mode: 0o600 }); return true; } catch { return false; }
}

function dropWaiter(home: string): void {
  try {
    const held = JSON.parse(readFileSync(waiterPath(home), "utf8")) as { pid?: unknown };
    if (held.pid === process.pid) unlinkSync(waiterPath(home));
  } catch { /* gone */ }
}

export type PushOutcome = { result: SyncResult | null; rounds: number; waitedMs: number; servedBy: "this" | "holder" | "waiter" };

/**
 * `opengate sync push`: push only, every request before it started. When
 * another run holds the lock, one waiter queues behind it (the holder may be
 * a session-start pull or a manual `sync now`, which do not serve requests);
 * any further push leaves its request to that waiter.
 */
export async function runPush(input: { home: string; ledger: Ledger; keys?: SyncKeyStore; hubs?: SyncHub[]; now?: () => number; waitMs?: number; pollMs?: number }): Promise<PushOutcome> {
  const hubs = input.hubs ?? configuredHubs(input.home);
  const run = () => syncNow({ home: input.home, ledger: input.ledger, keys: input.keys, hubs, pull: false, receipt: "on-change" });
  const first = await runCovering(input.home, run, { now: input.now });
  if (!first.busy) return { result: first.result, rounds: first.rounds, waitedMs: 0, servedBy: "this" };
  if (!takeWaiter(input.home)) return { result: null, rounds: first.rounds, waitedMs: 0, servedBy: "waiter" };
  const started = Date.now();
  try {
    const waitMs = input.waitMs ?? 120_000;
    while (Date.now() - started < waitMs) {
      await sleep(input.pollMs ?? 250);
      if (syncLockHeld(input.home)) continue;
      const next = await runCovering(input.home, run, { now: input.now });
      if (!next.busy) return { result: next.result, rounds: first.rounds + next.rounds, waitedMs: Date.now() - started, servedBy: "this" };
    }
    return { result: null, rounds: first.rounds, waitedMs: Date.now() - started, servedBy: "holder" };
  } finally {
    dropWaiter(input.home);
  }
}

// ── bounded pull at session start ───────────────────────────────────────────

function releaseLockOf(home: string, pid: number): void {
  try {
    const held = JSON.parse(readFileSync(lockPath(home), "utf8")) as { pid?: unknown };
    if (held.pid === pid) unlinkSync(lockPath(home));
  } catch { /* gone or unreadable */ }
}

/** One device whose records this pull applied: its log moved from `from` to `to`. */
export type PulledDevice = { device: string; name: string; from: number; to: number };
/**
 * What the session-start pull did. `cut`: a hub call was abandoned at the
 * deadline and may still be running — end the process once output is flushed
 * (`exitWhenFlushed`). W5's resume block reads the ledger after this returns;
 * `devices` says whose records just landed.
 */
export type StartPull = {
  ran: boolean; ms: number; budgetMs: number; deadlineHit: boolean; cut: boolean; busy: boolean;
  pulled: number; applied: number; devices: PulledDevice[]; problems: SyncProblem[]; error?: string;
};

function appliedHeads(home: string): Record<string, number> {
  try { return Object.fromEntries(Object.entries(readSyncState(home).applied).map(([device, head]) => [device, head.seq])); } catch { return {}; }
}

/**
 * Pull only, within `budgetMs` (default 1.5 s): the engine stops starting new
 * records at the deadline, every hub call is cut at it, and the whole run is
 * raced against it as a last resort. Never throws; leaves a `SyncStartPull`
 * receipt (timing, counts) when sync is configured.
 */
export async function sessionStartPull(input: { home: string; ledger: Ledger; keys?: SyncKeyStore; hubs?: SyncHub[]; budgetMs?: number; sessionId?: string }): Promise<StartPull> {
  const budgetMs = input.budgetMs ?? START_PULL_BUDGET_MS;
  const started = performance.now();
  const out: StartPull = { ran: false, ms: 0, budgetMs, deadlineHit: false, cut: false, busy: false, pulled: 0, applied: 0, devices: [], problems: [] };
  if (!syncConfigured(input.home)) return out;
  out.ran = true;
  const deadline = Date.now() + budgetMs;
  // The engine's own deadline sits a little before the hard one, so a
  // responsive hub finishes cleanly (receipt written, lock released).
  const soft = deadline - Math.min(150, Math.round(budgetMs / 10));
  try {
    const before = appliedHeads(input.home);
    const onCut = () => { out.cut = true; };
    const raw = input.hubs ?? readSyncSettings(input.home).hubs.map((address) => hubFromAddress(address, undefined, { home: input.home }));
    // With a mirror to fall back to, no single call may take more than half
    // the budget: a hung first hub must leave the second one time to answer.
    const cap = raw.length > 1 ? Math.round(budgetMs / 2) : Infinity;
    const remaining = () => Math.min(cap, soft - Date.now());
    const hubs = raw.map((hub) => guardHub(hub, remaining, onCut));
    const run = syncNow({ home: input.home, ledger: input.ledger, keys: input.keys, hubs, push: false, deadline: soft, receipt: "on-change" });
    run.catch(() => undefined); // a run that loses the race must not become an unhandled rejection
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), Math.max(0, deadline - Date.now())); });
    const result = await Promise.race([run, late]).finally(() => clearTimeout(timer));
    if (result === "late") {
      out.cut = true;
      out.deadlineHit = true;
      // The run still holds sync/lock; this process ends before it finishes
      // (exitWhenFlushed). Releasing at exit — when no line of it can run any
      // more — spares the next run a takeover.
      process.once("exit", () => releaseLockOf(input.home, process.pid));
    } else {
      out.busy = result.problems.some((p) => p.kind === "busy");
      out.pulled = result.pulled;
      out.applied = result.applied;
      out.deadlineHit = result.deadlineHit === true;
      out.problems = result.problems;
    }
    const after = appliedHeads(input.home);
    const names = new Map<string, string>();
    try { for (const member of roster(input.ledger).members) names.set(member.fingerprint.replaceAll(":", "").slice(0, 8), member.name); } catch { /* names are a courtesy */ }
    for (const [device, to] of Object.entries(after)) {
      const from = before[device] ?? 0;
      if (to > from) out.devices.push({ device, name: names.get(device) ?? device, from, to });
    }
  } catch (err) {
    out.error = message(err);
  }
  out.ms = Math.round(performance.now() - started);
  try {
    input.ledger.append({
      agent: "opengate", sessionId: input.sessionId ?? "sync", eventType: "SyncStartPull",
      payload: { ms: out.ms, budgetMs, pulled: out.pulled, applied: out.applied, devices: out.devices.map((d) => d.device), deadlineHit: out.deadlineHit, cut: out.cut, busy: out.busy, problems: out.problems.length, ...(out.error ? { error: out.error } : {}) },
    });
  } catch { /* a receipt we cannot write never costs the session */ }
  return out;
}

/**
 * End a hook process whose session-start pull abandoned a hub call: the call's
 * own work would otherwise keep the process — and the session — waiting.
 * Exits only after stdout has flushed what the hook printed.
 */
export function exitWhenFlushed(code = 0): void {
  process.stdout.write("", () => process.exit(code));
}
