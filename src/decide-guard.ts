/**
 * A bounded clock for the gate's synchronous judgement.
 *
 * The gate's 120 s timer (gate.ts) lives on the event loop; `decide()` is plain
 * synchronous regex work on attacker-influenced text, so one pattern that backs
 * off exponentially (or quadratically on 200 KB) blocks that loop, the timer
 * never fires, and the process outlives the harness's 600 s ceiling — where a
 * PreToolUse timeout fails OPEN. The only thing that can stop a running regex is
 * to run it somewhere else and give up on it: a worker thread has its own loop,
 * and `terminate()` interrupts it even mid-regex.
 *
 * Why not V8's linear-engine fallback (`--enable-experimental-regexp-engine-on-
 * excessive-backtracks`)? Measured 11.10.2026, Node 24.18: it takes `(a+)+$` on
 * a{26}b from 2.76 s to 1 ms, but the same shape behind a lookahead
 * (`(?=a)(a+)+$`) still takes 2.73 s — and it is a flag on the node command
 * line, not ours to set for every harness. This guard holds for any pattern,
 * including ones not written yet.
 *
 * On a timeout the caller gets a `GuardTimeout` and DENIES (rule 1: the gate
 * fails closed). The worker is terminated and the next job gets a fresh one.
 * A worker that cannot start, crashes, or cannot be handed the job gives a
 * `GuardUnavailable` — also a deny, also with a receipt.
 *
 * A job that touches only our own patterns on a small input runs on the calling
 * thread with no worker (`inlineSafe`): the worker is the backstop for patterns
 * someone else wrote, and costs ~65 ms at p50 on every `opengate gate`.
 */
import { Worker } from "node:worker_threads";
import type { Counters } from "./ledger.ts";
import { DEFAULT_POLICY, type Decision, type Policy, type RateRule, type Rule } from "./policy.ts";
import type { Checkpoint } from "./checkpoint.ts";
import { builtinMarks, runJob } from "./decide-job.ts";

/**
 * 8 s. Far under the harness's 600 s, far over anything legitimate: every entry
 * point judges 200 KB hostile inputs under its battery bound (redos-battery.test.ts),
 * and starting a worker adds ~65 ms to a gate call (p50, measured on a loaded
 * machine). The slack absorbs a loaded machine; the cost of a hostile call is one
 * 8 s wait followed by a deny.
 */
export const DECIDE_DEADLINE_MS = 8_000;
/** Below this a typo in the override would deny every call. */
const DEADLINE_FLOOR_MS = 100;

/**
 * `OPENGATE_DECIDE_DEADLINE_MS` may SHORTEN the deadline (tests, a stricter operator) and never
 * lengthen it: an environment that can raise the bound is an environment that can disarm it.
 */
export function clampDeadline(raw: string | undefined): number {
  const n = raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DECIDE_DEADLINE_MS;
  return Math.max(DEADLINE_FLOOR_MS, Math.min(DECIDE_DEADLINE_MS, Math.floor(n)));
}

/**
 * Every way the guard can fail to hand back a decision. The caller DENIES (rule 1: the gate fails
 * closed) and writes a receipt whose reason is `denial` — a failure is never a silent deny.
 */
export abstract class GuardFailure extends Error {
  /** One line for the receipt and the deny message. */
  abstract readonly denial: string;
}

export class GuardTimeout extends GuardFailure {
  readonly ms: number;
  readonly denial: string;
  constructor(ms: number, op: string) {
    super(`decision (${op}) did not finish in ${ms} ms`);
    this.name = "GuardTimeout";
    this.ms = ms;
    this.denial = `decision timed out after ${ms} ms — denied to stay closed`;
  }
}

/**
 * The worker could not judge the job: it failed to start or load, crashed or was stopped mid-job,
 * the job could not be sent to it (not cloneable), or judging it threw.
 */
export class GuardUnavailable extends GuardFailure {
  readonly why: string;
  readonly denial: string;
  constructor(why: string, op: string) {
    super(`decision (${op}) could not be made: ${why}`);
    this.name = "GuardUnavailable";
    this.why = why;
    this.denial = `decision could not be made (${why}) — denied to stay closed`;
  }
}

/** `tainted`: absolute paths of scripts the agent wrote earlier that the call names (script-taint.ts); the worker reads them. */
type Common = { cwd: string | null; agent: string | undefined; nowMs: number | undefined; tainted?: string[] };
export type GuardJob =
  | ({ op: "judge" | "layered"; policy: Policy; projectPolicy: Policy | null; toolName: string; toolInput: unknown; counters: Counters | undefined } & Common)
  | { op: "summary"; toolName: string; toolInput: unknown; rule: Rule | null | undefined }
  | { op: "judgeState"; toolName: string; toolInput: unknown }
  | { op: "checkpoint"; command: string; cwd: string | null; home: string };
export type GuardResult =
  | { op: "layered"; decision: Decision }
  | { op: "judge"; decision: Decision; homeOrdinary: Decision; rateHome: RateRule[]; rateProject: RateRule[]; writes?: string[] }
  | { op: "summary"; text: string }
  | { op: "judgeState"; state: { state: string; hash: string } | { skip: "critical-finding" } }
  | { op: "checkpoint"; checkpoint: Checkpoint | null };
type ResultOf<J extends GuardJob> = Extract<GuardResult, { op: J["op"] }>;

/**
 * Above this much serialized input a job always goes to the worker, whatever its patterns: every
 * pattern we ship is linear today (redos-battery.test.ts, 200 KB), and the cap keeps a future
 * regression in one of them bounded on the calling thread too.
 */
export const INLINE_MAX_INPUT_BYTES = 32 * 1024;

const BUILTIN_RULES = new Set<Rule>(DEFAULT_POLICY.rules);
const BUILTIN_JSON = new Set(DEFAULT_POLICY.rules.map((r) => JSON.stringify(r)));

/** A pattern of some kind: matched against the call (`argMatches`), a file it names (`fileMatches`), or rewriting it (`rewrite`). */
function carriesPattern(r: Rule): boolean {
  return Object.keys(r.argMatches ?? {}).length > 0 || Object.keys(r.fileMatches ?? {}).length > 0 || r.rewrite !== undefined;
}

/**
 * Today's built-in, byte for byte — the object itself (`withBuiltins` appends these) or an exact copy in a
 * policy file. A copy frozen from an older version differs somewhere, so it is not one.
 */
function currentBuiltin(r: Rule): boolean {
  return BUILTIN_RULES.has(r) || BUILTIN_JSON.has(JSON.stringify(r));
}

/** A rule whose patterns, if any, are ours as shipped today. Anything malformed counts as foreign. */
function vetted(r: unknown): boolean {
  if (!r || typeof r !== "object") return false;
  return !carriesPattern(r as Rule) || currentBuiltin(r as Rule);
}

const vettedPolicies = new WeakMap<Policy, boolean>();
/** Every rule (and timed allow) is vetted. Cached per policy object: the proxies judge many calls against one. */
function vettedPolicy(p: Policy): boolean {
  let ok = vettedPolicies.get(p);
  if (ok === undefined) {
    ok = Array.isArray(p.rules) && p.rules.every(vetted) && (p.timedAllows ?? []).every(vetted);
    vettedPolicies.set(p, ok);
  }
  return ok;
}

function small(value: unknown): boolean {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    return Buffer.byteLength(text, "utf8") <= INLINE_MAX_INPUT_BYTES;
  } catch {
    return false;
  }
}

/**
 * May this job run on the calling thread, with no worker at all? Only when no pattern of anyone else's can
 * touch it — every rule in the home and project policy is a current built-in or carries no pattern (an older
 * frozen copy, a user, project or timed rule with a pattern sends it to the worker) — and its input is small.
 * Measured on `opengate gate`: the worker costs ~65 ms at p50 on a typical call (commit message).
 */
export function inlineSafe(job: GuardJob): boolean {
  switch (job.op) {
    case "judge":
    case "layered":
      return vettedPolicy(job.policy) && (job.projectPolicy === null || vettedPolicy(job.projectPolicy)) && small(job.toolInput);
    // The approval text locates the matched rule's own patterns in the call.
    case "summary": return (job.rule == null || vetted(job.rule)) && small(job.toolInput);
    case "judgeState": return small(job.toolInput);
    case "checkpoint": return small(job.command);
  }
}

/**
 * A decision worker started before this module was loaded. `dead()` is true once it errored or exited: the
 * starter must keep an 'error' listener on it from the first tick (an unhandled worker error would crash the
 * gate process, and a crashed PreToolUse hook is not a deny).
 */
export type PrestartedWorker = { worker: Worker; dead: () => boolean };

type Pending = { worker: Worker; job: GuardJob; deadlineMs: number; resolve: (v: GuardResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** The worker module next to this one: `.ts` when run from source, `.js` from the compiled dist. */
function defaultWorkerUrl(): URL {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return new URL(`./decide-worker${ext}`, import.meta.url);
}

export class DecideGuard {
  readonly deadlineMs: number;
  private readonly workerUrl: URL;
  private readonly inline: boolean;
  private worker: Worker | null = null;
  private spawned = 0;
  private dispatched = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  /**
   * Starts no worker: the first job that needs one starts it (`inlineSafe` jobs never do).
   * `workerUrl` and `inline: false` are test seams only (a worker that fails to load; the worker path for a
   * job that would run inline). Nothing reads them from the environment — whoever chose the worker would
   * choose the decision.
   */
  constructor(opts: { deadlineMs?: number; workerUrl?: URL; inline?: boolean; prestarted?: PrestartedWorker } = {}) {
    this.deadlineMs = opts.deadlineMs ?? DECIDE_DEADLINE_MS;
    this.workerUrl = opts.workerUrl ?? defaultWorkerUrl();
    this.inline = opts.inline ?? true;
    // A worker the process entry started while the gate's modules were still loading (cli.ts). It is the same
    // module a spawn() here would start; adopting it only moves WHEN it boots. One that already died is not
    // adopted, so the first job starts a fresh worker exactly as before.
    const pre = opts.prestarted;
    if (pre) {
      if (pre.dead()) void pre.worker.terminate().catch(() => {});
      else { try { this.wire(pre.worker); } catch { void pre.worker.terminate().catch(() => {}); } }
    }
  }

  /** Did any job go to a worker (rather than run inline)? The process entry uses it to start the next call's worker early. */
  get used(): boolean {
    return this.dispatched;
  }

  /** How many workers this guard has started (a timeout or crash costs one more). */
  get started(): number {
    return this.spawned;
  }

  private spawn(): Worker {
    return this.wire(new Worker(this.workerUrl));
  }

  private wire(w: Worker): Worker {
    this.spawned++;
    w.on("message", (m: { id?: number; ok?: boolean; value?: GuardResult; error?: string }) => {
      if (m.id === undefined) return;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m.value!);
      else p.reject(new GuardUnavailable(`judging it threw: ${m.error ?? "unknown error"}`, p.job.op));
    });
    const lost = (why: string) => {
      if (this.worker === w) this.worker = null;
      for (const [id, p] of this.pending) if (p.worker === w) { clearTimeout(p.timer); p.reject(new GuardUnavailable(why, p.job.op)); this.pending.delete(id); }
    };
    w.on("error", (e: Error) => lost(`decision worker crashed: ${e.message}`));
    // A worker abandoned for a timeout has nothing left on it by now: its other jobs were handed on (handOn).
    w.on("exit", (code) => lost(`decision worker exited (${code})`));
    // A worker must never keep the process alive: the gate exits when it has its answer. After the
    // listeners, because adding a 'message' listener re-refs the port; the pending job's timer keeps us alive while we wait.
    w.unref();
    this.worker = w;
    return w;
  }

  /**
   * Runs one job under the deadline. Rejects with a `GuardFailure` — `GuardTimeout` or `GuardUnavailable` —
   * and the caller denies with a receipt. Never throws synchronously.
   */
  run<J extends GuardJob>(job: J, deadlineMs = this.deadlineMs): Promise<ResultOf<J>> {
    if (this.inline && inlineSafe(job)) {
      // Only our own, linear patterns on a small input (inlineSafe): judged here, no worker started.
      try {
        return Promise.resolve(runJob(job) as ResultOf<J>);
      } catch (err) {
        return Promise.reject(new GuardUnavailable(`judging it threw: ${err instanceof Error ? err.message : String(err)}`, job.op));
      }
    }
    this.dispatched = true;
    const id = this.nextId++;
    return new Promise<GuardResult>((resolve, reject) => {
      const failure = this.dispatch(id, { job, deadlineMs, resolve, reject });
      if (failure) reject(failure);
    }) as Promise<ResultOf<J>>;
  }

  /** Hands one job to the current worker (starting one if there is none) under its own deadline. Returns why it could not, or null. */
  private dispatch(id: number, entry: Omit<Pending, "worker" | "timer">): GuardUnavailable | null {
    let w: Worker;
    try {
      w = this.worker ?? this.spawn();
    } catch (err) {
      return new GuardUnavailable(`decision worker did not start: ${err instanceof Error ? err.message : String(err)}`, entry.job.op);
    }
    const timer = setTimeout(() => {
      this.pending.delete(id);
      // Abandon, do not wait: terminate() interrupts a running regex, but even if it were slow the answer is already "deny".
      if (this.worker === w) this.worker = null;
      void w.terminate();
      this.handOn(w);
      entry.reject(new GuardTimeout(entry.deadlineMs, entry.job.op));
    }, entry.deadlineMs);
    this.pending.set(id, { ...entry, worker: w, timer });
    try {
      // Built-ins are recognised by identity (policy.ts firstMatch); the clone carries it as indexes.
      w.postMessage({ id, job: entry.job, builtins: builtinMarks(entry.job) });
    } catch (err) {
      clearTimeout(timer);
      this.pending.delete(id);
      return new GuardUnavailable(`the call could not be handed to the decision worker: ${err instanceof Error ? err.message : String(err)}`, entry.job.op);
    }
    return null;
  }

  /**
   * The jobs still waiting on a worker abandoned for ANOTHER job's timeout did nothing wrong (todo #111): they go to
   * a fresh worker under a fresh deadline instead of being denied with it. Done at the timeout, not on the worker's
   * exit, so their first deadlines cannot fire in between. A job is handed on once per abandoned worker ahead of it,
   * so its wait stays bounded by the deadlines of the calls queued before it.
   */
  private handOn(from: Worker): void {
    for (const [id, p] of [...this.pending]) {
      if (p.worker !== from) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      const failure = this.dispatch(id, p);
      if (failure) p.reject(failure);
    }
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new GuardUnavailable("guard closed", p.job.op)); this.pending.delete(id); }
    if (w) await w.terminate();
  }
}
