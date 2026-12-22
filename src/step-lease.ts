/**
 * A workflow step takes a job lease (job-lease.ts) for the time its lane process runs (#356.2): one worker per step, a
 * heartbeat while the process lives, a release with the outcome. Two runners started on the same workflow (a second
 * `opengate todo --run`, a scheduler tick that overlaps a slow one) no longer both launch the same step: the second one's
 * claim is refused with the holder's name and the step is left alone, not abandoned.
 *
 * Short TTL on purpose: a runner that crashes frees its step after STEP_LEASE_TTL_MS, not after the step's own timeout.
 * Fail-open: a lease table that cannot be opened or written never stops a step (the lease is bookkeeping and a fence, not
 * authority — the gate does not read it); only a clear `held` refusal does.
 */
import { hostname } from "node:os";
import type { Ledger } from "./ledger.ts";
import { JobLeases } from "./job-lease.ts";

/** Short on purpose: a runner that dies frees its step after the TTL, and a resume waits at most that long. */
export const STEP_LEASE_TTL_MS = 15_000;
export const STEP_LEASE_BEAT_MS = 5_000;
/** Test knob: the TTL in ms (1 s – 1 h). A lease's TTL is fixed by whoever claimed it. */
const ttlFromEnv = (): number => {
  const n = Number(process.env.OPENGATE_STEP_LEASE_TTL_MS);
  return Number.isInteger(n) && n >= 1_000 && n <= 3_600_000 ? n : STEP_LEASE_TTL_MS;
};
const ownerName = (): string => `runner:${hostname().replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60)}:${process.pid}`;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type StepLease = {
  /** The fencing token, or null when the lease table was unavailable (fail-open). */
  generation: number | null;
  /** True once a heartbeat was answered `lost`: another worker may own the step now. */
  lost: () => boolean;
  /** Stop the heartbeat and release with an outcome. Never throws. */
  release: (outcome: string) => void;
};

export type StepLeaseClaim = { ok: true; lease: StepLease } | { ok: false; message: string };

export const stepJobName = (workflowId: number, step: number): string => `workflow:${workflowId}:step:${step}`;

export async function claimStepLease(ledger: Ledger, o: { workflowId: number; step: number; sessionId: string; owner?: string; beatMs?: number; ttlMs?: number }): Promise<StepLeaseClaim> {
  const job = stepJobName(o.workflowId, o.step);
  const owner = o.owner ?? ownerName();
  const ttlMs = o.ttlMs ?? ttlFromEnv();
  const noop: StepLease = { generation: null, lost: () => false, release: () => {} };
  let leases: JobLeases;
  let claimed: ReturnType<JobLeases["claim"]>;
  try {
    leases = new JobLeases(ledger);
    claimed = leases.claim({ job, owner, ttlMs, sessionId: o.sessionId });
    // The holder is a runner on THIS machine whose process is gone (kill -9, reboot): its lease cannot be taken over before it
    // expires (job-lease.ts), but it will within one TTL, so a resume waits for that instead of leaving the step behind.
    if (!claimed.ok && claimed.why === "held" && claimed.holder) {
      const m = /^runner:(.+):(\d+)$/.exec(claimed.holder.owner);
      const mine = hostname().replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60);
      if (m && m[1] === mine && !alive(Number(m[2])) && claimed.holder.expiresAt - Date.now() <= ttlMs + 1_000) {
        const until = claimed.holder.expiresAt + 500;
        // Poll the table (no receipt per look); claim once it has expired.
        while (Date.now() < until && leases.list().find((l) => l.job === job)?.state === "held") await sleep(Math.min(250, Math.max(10, until - Date.now())));
        claimed = leases.claim({ job, owner, ttlMs, sessionId: o.sessionId });
      }
    }
  } catch {
    return { ok: true, lease: noop };
  }
  if (!claimed.ok) return claimed.why === "held" ? { ok: false, message: claimed.message } : { ok: true, lease: noop };

  const { nonce, generation } = claimed.lease;
  let lost = false;
  const timer = setInterval(() => {
    try { if (!leases.heartbeat({ job, nonce, generation }).ok) lost = true; } catch { /* a missed beat is the lease's own expiry */ }
  }, o.beatMs ?? STEP_LEASE_BEAT_MS);
  timer.unref();
  return {
    ok: true,
    lease: {
      generation,
      lost: () => lost,
      release: (outcome) => {
        clearInterval(timer);
        try { leases.release({ job, nonce, generation, outcome, sessionId: o.sessionId }); } catch { /* the lease expires by itself */ }
      },
    },
  };
}
