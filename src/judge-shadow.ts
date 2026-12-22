/**
 * The shadow judge's drainer — the half that runs AFTER the decision, in its own process.
 *
 * `opengate judge drain` (started detached by the gate through judge-shadow-queue.ts `kickShadowDrain`, and run once
 * by `opengate maintain`) takes the queued entries oldest first, asks the judge exactly what the synchronous shadow
 * call used to ask, and writes one `JudgeShadow` receipt per entry:
 *
 *   { decision: <GateDecision id>, policy_action, judge: { …the block the decision receipt used to carry… }, queued_ms }
 *
 * Rules it keeps:
 *  - The policy is read again HERE. A judge that was switched off or moved to `enforce` is not asked: those entries are
 *    discarded and counted (`JudgeShadowDropped`, why `judge-off`). Queued text never leaves the machine on the
 *    strength of a consent that has since been withdrawn. The same goes, entry by entry (why `not-sent`), for a tool
 *    the judge no longer covers, a malformed entry, and text the synchronous call would never have sent (a critical
 *    finding, or longer than the state cap): the queue is a directory, and is trusted no further than that.
 *  - An entry is claimed by deleting it BEFORE the judge is asked: at most once, whatever crashes.
 *  - Entries the queue dropped because it was full are reported once (`JudgeShadowDropped`, why `queue-full`).
 *  - One drainer at a time (the lock file); it lingers a little after the last entry so a burst of calls shares it.
 *  - Nothing here can touch a decision: it has been made and receipted. Every failure is logged and swallowed.
 */
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GATE_QUESTIONS, GATE_QUESTIONS_VERSION, JUDGE_STATE_MAX_CHARS, JUDGE_TIMEOUT_MAX_MS, JUDGE_TIMEOUT_MS, verdictOf, type Judge, type JudgeConfig, type JudgeResult } from "./judge.ts";
import { critical, findings } from "./redact.ts";
import { LOCK_BEAT_MS, LOCK_STALE_MS, SHADOW_QUEUE_MAX, shadowDroppedFile, shadowEntries, shadowLockFile, shadowQueueDir, type ShadowEntry } from "./judge-shadow-queue.ts";
import type { EventInput } from "./ledger.ts";
import type { Policy } from "./policy.ts";

/** How long past its own budget the judge is given (the same grace the gate gives an enforcing judge). */
const JUDGE_GRACE_MS = 250;
/** How long a drainer waits for more work after its last entry, by default. */
export const DRAIN_LINGER_MS = 15_000;
/** A drainer never outlives this: a build that was replaced must not keep answering for long. */
export const DRAIN_MAX_LIFE_MS = 5 * 60_000;
const POLL_MS = 250;

export type DrainDeps = {
  home: string;
  /** Read per batch: the consent is the CURRENT policy's. */
  policy: () => Policy;
  judgeFor: (jc: JudgeConfig) => Judge | undefined;
  /** Opened per batch and closed after it: an idle drainer holds no database handle. */
  openLedger: () => { append: (e: EventInput) => unknown; close?: () => void };
  now?: () => number;
  onError?: (err: unknown) => void;
};

export type DrainStats = { seen: number; answered: number; failed: number; discarded: number; dropped: number };

const isEntry = (x: unknown): x is ShadowEntry => {
  const e = x as Partial<ShadowEntry> | null;
  return !!e && typeof e === "object" && e.v === 1 && Number.isInteger(e.decision) && typeof e.at === "number"
    && typeof e.sessionId === "string" && typeof e.agent === "string" && typeof e.toolName === "string"
    && (e.cwd === null || typeof e.cwd === "string") && (e.policyAction === "allow" || e.policyAction === "ask")
    && typeof e.state === "string" && typeof e.input === "string";
};

async function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The judge block of a JudgeShadow receipt: field for field what the decision receipt carried when the call was synchronous. */
export async function shadowVerdict(judge: Judge, jc: JudgeConfig, entry: Pick<ShadowEntry, "state" | "input">): Promise<Record<string, unknown>> {
  let available = false;
  try { available = judge.available(); } catch { /* unavailable is a result */ }
  if (!available) return { name: judge.name, mode: "shadow", failed: "unavailable", ms: 0 };
  const asked = jc.timeoutMs ?? JUDGE_TIMEOUT_MS;
  const budget = Math.min(JUDGE_TIMEOUT_MAX_MS, asked > 0 ? asked : JUDGE_TIMEOUT_MS);
  let result: JudgeResult;
  try {
    result = await withDeadline(judge.ask(entry.state, GATE_QUESTIONS, budget), budget + JUDGE_GRACE_MS, { ok: false, why: "timeout", ms: budget + JUDGE_GRACE_MS } as const);
  } catch {
    result = { ok: false as const, why: "error" as const, ms: 0 };
  }
  if (!result.ok) return { name: judge.name, mode: "shadow", failed: result.why, ms: result.ms };
  const verdict = verdictOf(result.answers, jc.escalateAt ?? 0.9);
  return { name: judge.name, mode: "shadow", q: GATE_QUESTIONS_VERSION, risk: verdict.risk, flags: verdict.flags, escalated: false, ms: result.ms, input: entry.input };
}

/** Claim the "queue was full" counter: rename, read its size, delete. Racing enqueuers start a fresh file. */
function takeDropped(home: string): number {
  const mine = `${shadowDroppedFile(home)}.${process.pid}`;
  try {
    renameSync(shadowDroppedFile(home), mine);
    const n = statSync(mine).size;
    unlinkSync(mine);
    return n;
  } catch { return 0; }
}

/** Half-written entries whose writer died: gone after a minute. */
function sweepTmp(home: string, now: number): void {
  try {
    const dir = shadowQueueDir(home);
    for (const f of readdirSync(dir)) {
      if (!f.startsWith(".") || !f.endsWith(".tmp")) continue;
      try { if (now - statSync(join(dir, f)).mtimeMs > 60_000) unlinkSync(join(dir, f)); } catch { /* gone */ }
    }
  } catch { /* no queue yet */ }
}

/** Everything queued right now, once. Never throws. */
export async function drainOnce(deps: DrainDeps): Promise<DrainStats> {
  const stats: DrainStats = { seen: 0, answered: 0, failed: 0, discarded: 0, dropped: 0 };
  const now = deps.now ?? Date.now;
  const fail = (err: unknown): void => { try { deps.onError?.(err); } catch { /* a failing error log is not a second failure */ } };
  try {
    sweepTmp(deps.home, now());
    const names = shadowEntries(deps.home);
    stats.dropped = takeDropped(deps.home);
    if (!names.length && !stats.dropped) return stats;

    let ledger: ReturnType<DrainDeps["openLedger"]> | undefined;
    try { ledger = deps.openLedger(); } catch (err) { fail(err); }
    const write = (e: EventInput): void => { try { ledger?.append(e); } catch (err) { fail(err); } };
    try {
      if (stats.dropped) write({ agent: "opengate", sessionId: "judge-shadow", eventType: "JudgeShadowDropped", payload: { dropped: stats.dropped, why: "queue-full", max: SHADOW_QUEUE_MAX } });

      let jc: JudgeConfig | undefined;
      try { jc = deps.policy().judge; } catch (err) { fail(err); }
      const shadow = jc?.mode === "shadow" ? jc : undefined;
      let judge: Judge | undefined;
      if (shadow) { try { judge = deps.judgeFor(shadow); } catch (err) { fail(err); } }
      const tools = shadow?.tools ?? ["Bash"];

      for (const name of names) {
        const file = join(shadowQueueDir(deps.home), name);
        let entry: unknown;
        try { entry = JSON.parse(readFileSync(file, "utf8")); } catch { entry = null; }
        // The claim: whoever deletes the file owns the entry. Losing the race (another drainer, the queue's own
        // drop-oldest) means it is not ours.
        try { unlinkSync(file); } catch { continue; }
        stats.seen++;
        // The queue is a directory this user can write: an entry is trusted no further than the synchronous call would
        // have gone. Text that judgeState() would have refused (a critical finding) or could not have produced (over
        // its cap) is never sent, whoever put it there.
        if (isEntry(entry) && (entry.state.length > JUDGE_STATE_MAX_CHARS || critical(findings(entry.state)))) entry = null;
        if (!isEntry(entry) || !shadow || !judge || !tools.includes(entry.toolName)) { stats.discarded++; continue; }
        const receipt = await shadowVerdict(judge, shadow, entry);
        if (typeof receipt.failed === "string") stats.failed++; else stats.answered++;
        write({
          agent: entry.agent, sessionId: entry.sessionId, eventType: "JudgeShadow", toolName: entry.toolName, cwd: entry.cwd,
          payload: { decision: entry.decision, policy_action: entry.policyAction, judge: receipt, queued_ms: Math.max(0, Math.round(now() - entry.at)) },
        });
      }
      if (stats.discarded) write({ agent: "opengate", sessionId: "judge-shadow", eventType: "JudgeShadowDropped", payload: { dropped: stats.discarded, why: shadow && judge ? "not-sent" : "judge-off" } });
    } finally {
      try { ledger?.close?.(); } catch (err) { fail(err); }
    }
  } catch (err) { fail(err); }
  return stats;
}

type Lock = { pid: number; kick?: number };
const readLock = (home: string): Lock | null => { try { return JSON.parse(readFileSync(shadowLockFile(home), "utf8")) as Lock; } catch { return null; } };

/** Take the drainer lock: free, stale, or left by the kick that started us. A live drainer keeps it. */
export function acquireDrainLock(home: string, now: number = Date.now()): boolean {
  const lock = shadowLockFile(home);
  const me = JSON.stringify({ pid: process.pid });
  try {
    const fd = openSync(lock, "wx", 0o600);
    try { writeSync(fd, me); } finally { closeSync(fd); }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  try {
    const held = readLock(home);
    const age = now - statSync(lock).mtimeMs;
    if (held && held.pid !== 0 && held.pid !== process.pid && age < LOCK_STALE_MS) return false;
    writeFileSync(lock, me, { mode: 0o600 });
    return true;
  } catch { return false; }
}

const mine = (home: string): boolean => readLock(home)?.pid === process.pid;
export function releaseDrainLock(home: string): void { try { if (mine(home)) unlinkSync(shadowLockFile(home)); } catch { /* already gone */ } }

/**
 * The drainer process: lock, drain, linger for more, release. `lingerMs` 0 = one pass (`--once`, `maintain`).
 * Returns the totals; `locked: false` when another drainer already holds the queue.
 */
export async function runDrainer(deps: DrainDeps, opts: { lingerMs?: number; maxLifeMs?: number; pollMs?: number } = {}): Promise<DrainStats & { locked: boolean }> {
  const total = { seen: 0, answered: 0, failed: 0, discarded: 0, dropped: 0, locked: false };
  const now = deps.now ?? Date.now;
  const linger = Math.max(0, opts.lingerMs ?? DRAIN_LINGER_MS);
  const maxLife = opts.maxLifeMs ?? DRAIN_MAX_LIFE_MS;
  const poll = Math.max(10, opts.pollMs ?? POLL_MS);
  const started = now();
  if (!acquireDrainLock(deps.home, started)) return total;
  total.locked = true;
  const beat = setInterval(() => { try { if (mine(deps.home)) { const t = new Date(); utimesSync(shadowLockFile(deps.home), t, t); } } catch { /* next beat */ } }, LOCK_BEAT_MS);
  beat.unref();
  try {
    let idleSince = now();
    for (let pass = 0; ; pass++) {
      // Someone decided our lock was stale and took it: the queue is theirs now.
      if (pass > 0 && !mine(deps.home)) break;
      const s = await drainOnce(deps);
      total.seen += s.seen; total.answered += s.answered; total.failed += s.failed; total.discarded += s.discarded; total.dropped += s.dropped;
      if (s.seen) idleSince = now();
      if (now() - started >= maxLife) break;
      if (now() - idleSince >= linger) {
        // Leaving: release first, then look once more. An entry queued while the lock still looked alive would
        // otherwise wait for the next call's kick.
        releaseDrainLock(deps.home);
        if (!shadowEntries(deps.home).length || !acquireDrainLock(deps.home, now())) break;
        continue;
      }
      await new Promise<void>((r) => setTimeout(r, poll));
    }
  } finally {
    clearInterval(beat);
    releaseDrainLock(deps.home);
  }
  return total;
}

/** `opengate judge drain [--once]` — the process entry (cli.ts routes here without loading the full CLI). Always exits 0. */
export async function cmdJudgeDrain(argv: string[]): Promise<void> {
  const [{ Ledger, opengateHome }, { loadPolicy }, { gateJudge }, { logError }, { knownSecretRef }] = await Promise.all([
    import("./ledger.ts"), import("./policy.ts"), import("./judge-pick.ts"), import("./hook-cmd.ts"), import("./vault.ts"),
  ]);
  try {
    const asked = Number(process.env.OPENGATE_JUDGE_DRAIN_LINGER_MS);
    const lingerMs = argv.includes("--once") ? 0 : Number.isFinite(asked) && asked >= 0 && process.env.OPENGATE_JUDGE_DRAIN_LINGER_MS !== "" && process.env.OPENGATE_JUDGE_DRAIN_LINGER_MS !== undefined ? Math.min(asked, 60_000) : DRAIN_LINGER_MS;
    const stats = await runDrainer({
      home: opengateHome(),
      policy: () => loadPolicy(),
      judgeFor: (jc) => gateJudge(jc, knownSecretRef),
      openLedger: () => new Ledger(),
      onError: logError,
    }, { lingerMs });
    if (argv.includes("--once")) {
      process.stdout.write(stats.locked
        ? `judge shadow queue: ${stats.answered} answered, ${stats.failed} failed, ${stats.discarded} discarded (judge off), ${stats.dropped} dropped (queue full)\n`
        : "judge shadow queue: another drainer is running\n");
    }
  } catch (err) { logError(err); }
}
