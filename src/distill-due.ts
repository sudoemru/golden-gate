/**
 * `distill --due HH:MM` — once a day, at the first moment the machine can.
 *
 * Measured twice (measurement.md 5.44, 5.49): a daily@HH:MM launchd entry on a
 * laptop fires in whatever wake the OS grants at that hour. On this machine that
 * was a nine-second DarkWake on battery with no network: every batch failed,
 * and the day's facts waited a full day for the next attempt. The time was not
 * the problem; firing once was.
 *
 * So the schedule fires hourly and the command decides:
 *   not due   — a completed distill run exists since today's HH:MM (or
 *               yesterday's, before HH:MM): exit at once, nothing spent
 *   offline   — the model endpoint does not answer a TCP connect in 3 s: exit
 *               at once, nothing spent, the next hour tries again
 *   due       — distill as usual; its DistillRun receipt is what "not due"
 *               checks next hour
 *   backing off — after FAILED_BEFORE_BACKOFF failed runs since HH:MM, the next
 *               attempt waits BACKOFF_HOURS after the last one. Measured 28.09: the
 *               network answered but the claude CLI timed out every hour — 12 runs,
 *               21 failed batches, nothing learned.
 * No resident process, no new state: the ledger already holds the receipts.
 */
import { connect } from "node:net";
import type { Ledger } from "./ledger.ts";

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseDue(value: string): { hour: number; minute: number } | null {
  const m = HHMM.exec(value.trim());
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** The most recent local HH:MM at or before `now`. */
export function dueSince(due: { hour: number; minute: number }, now = new Date()): Date {
  const d = new Date(now);
  d.setHours(due.hour, due.minute, 0, 0);
  if (d.getTime() > now.getTime()) d.setDate(d.getDate() - 1);
  return d;
}

/**
 * Has a distill run COMPLETED since `since`? Completed means it did not fail —
 * a run that learned nothing because nothing was new is done; a run whose
 * batches all failed (no network, a dead login) is not, and the next hour
 * retries it.
 */
export function distilledSince(ledger: Ledger, since: Date): boolean {
  try {
    const rows = ledger.database
      .prepare("SELECT payload FROM events WHERE event_type = 'DistillRun' AND ts >= ? ORDER BY id DESC LIMIT 20")
      .all(since.toISOString()) as Array<{ payload: string | null }>;
    return rows.some((r) => {
      try {
        const p = JSON.parse(r.payload ?? "{}") as { failed?: number; accepted?: number };
        return !p.failed || (p.accepted ?? 0) > 0;
      } catch { return false; }
    });
  } catch {
    return false;
  }
}

/** Failed runs since `since`, and when the latest one happened. */
export function failedSince(ledger: Ledger, since: Date): { count: number; last: Date | null } {
  try {
    const rows = ledger.database
      .prepare("SELECT ts, payload FROM events WHERE event_type = 'DistillRun' AND ts >= ? ORDER BY id DESC LIMIT 50")
      .all(since.toISOString()) as Array<{ ts: string; payload: string | null }>;
    const failed = rows.filter((r) => {
      try {
        const p = JSON.parse(r.payload ?? "{}") as { failed?: number; accepted?: number };
        return (p.failed ?? 0) > 0 && !((p.accepted ?? 0) > 0);
      } catch { return false; }
    });
    return { count: failed.length, last: failed.length ? new Date(failed[0]!.ts) : null };
  } catch {
    return { count: 0, last: null };
  }
}

export const FAILED_BEFORE_BACKOFF = 3;
export const BACKOFF_HOURS = 4;

export type Probe = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

/** Can a TCP connection be opened? Not a health check of the API — only "is there a network". */
export const tcpProbe: Probe = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

export type DueDecision = { run: true } | { run: false; why: string };

export async function decideDue(
  ledger: Ledger, due: { hour: number; minute: number },
  opts: { now?: Date; needsNetwork: boolean; probe?: Probe; host?: string },
): Promise<DueDecision> {
  const since = dueSince(due, opts.now);
  if (distilledSince(ledger, since)) return { run: false, why: `not due — already distilled since ${since.toISOString()}` };
  const failed = failedSince(ledger, since);
  if (failed.count >= FAILED_BEFORE_BACKOFF && failed.last) {
    const next = new Date(failed.last.getTime() + BACKOFF_HOURS * 3_600_000);
    if ((opts.now ?? new Date()) < next) {
      return { run: false, why: `backing off — ${failed.count} failed run(s) since ${since.toISOString()}; next try after ${next.toISOString()}` };
    }
  }
  if (opts.needsNetwork) {
    const ok = await (opts.probe ?? tcpProbe)(opts.host ?? "api.anthropic.com", 443, 3000);
    if (!ok) return { run: false, why: "offline — no network (asleep, or a dark wake); the next scheduled hour tries again" };
  }
  return { run: true };
}
