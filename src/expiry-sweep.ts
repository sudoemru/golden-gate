/**
 * A deferred request is answered long after the hook that asked it has exited, so nobody is left running when it
 * EXPIRES: the Telegram message would keep its buttons and an operator could tap a stale one. When a request is
 * sent to the phone, the gate therefore starts one small detached `opengate telegram reconcile --at <expiresAt>`
 * that sleeps until the request has expired, edits every settled message ("⏱ Expired — silence is a deny", buttons
 * removed) and exits. Best effort: a failure here never changes a decision; the chat loop and the approval page
 * still tidy the same messages when they run (approval-notify.ts `reconcileMessages`).
 */
import { spawn } from "node:child_process";

/** Longest a sweeper sleeps: the maximum `approvals.pending` (60m) plus a minute. */
export const SWEEP_MAX_WAIT_MS = 61 * 60_000;
/** Slack after the expiry instant, so the request is expired by the sweeper's clock too. */
export const SWEEP_SLACK_MS = 1500;

/** How long a sweeper started now should sleep for a request expiring at `expiresAt`. */
export function sweepDelayMs(expiresAt: number, now = Date.now()): number {
  if (!Number.isFinite(expiresAt)) return 0;
  return Math.min(Math.max(expiresAt - now, 0) + SWEEP_SLACK_MS, SWEEP_MAX_WAIT_MS);
}

/** The argv a sweeper runs with (after the node binary). Pure, so tests can check it without spawning. */
export function sweepArgv(cli: string, expiresAt: number, execArgv: readonly string[] = process.execArgv): string[] {
  return [...execArgv, cli, "telegram", "reconcile", "--at", String(Math.floor(expiresAt))];
}

/** Start the detached sweeper. Off with OPENGATE_NO_SWEEP=1; never throws. */
export function spawnExpirySweep(expiresAt: number, env: NodeJS.ProcessEnv = process.env, cli: string | undefined = process.argv[1]): boolean {
  if (env.OPENGATE_NO_SWEEP === "1" || !cli || !Number.isFinite(expiresAt)) return false;
  try {
    const child = spawn(process.execPath, sweepArgv(cli, expiresAt), { detached: true, stdio: "ignore", env });
    child.on("error", () => { /* best effort */ });
    child.unref();
    return true;
  } catch { return false; }
}
