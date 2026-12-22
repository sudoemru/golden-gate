/**
 * Where a gate decision's time goes (plan v3 PR-5).
 *
 * A lap clock: `lap(name)` books the time since the previous lap under `name`. Laps never overlap, so the
 * phases of one decision sum to the time between the clock's origin and its last lap — which is the `ms`
 * the receipt already carried. One `performance.now()` and one Map write per lap; no timers, no I/O.
 *
 * Imported by the process entry (cli.ts), so this file must stay free of imports.
 */

/** The fixed vocabulary, in the order a decision passes them. `latency --breakdown` prints them in this order. */
export const GATE_PHASES = [
  "boot",        // process start → first line of cli.ts (node bootstrap, compile cache)
  "daemon",      // offered to the warm daemon and handed back (only when its socket exists)
  "load",        // importing the gate's module graph
  "stdin",       // reading the tool call
  "ledger_open", // opening SQLite, schema statements, migration check
  "policy",      // home + project policy read/merge, policy-timeline stat
  "setup",       // halt, standing grants, team, parked asks, approval stores
  "notify_load", // loading the phone notifier modules (Hermes): only for a call that asks
  "parse",       // wire format → call; halt check; approver scope
  "counters",    // budget counters / reservation (only with `when` rules)
  "taint",       // script-taint lookup
  "decide",      // the decision itself (rules; inline or in the deadline worker)
  "views",       // symlink target, tool aliases, lease overlay re-judging
  "inspect",     // script-taint recording, rate guards, shadow rules, remembered approval
  "judge",       // the optional judge (a model call when configured)
  "injection",   // prompt-injection taint lookup
  "approval",    // approver I/O: standing grant, deferred request, Telegram/SMTP/panel, session code
  "checkpoint",  // restore point before a destructive shell command
  "receipt",     // building the receipt (summary, redaction)
] as const;

/** After the receipt, so they cannot be on it: kept in `gate-tail.json` and reported by the NEXT decision as `tail`. */
export const TAIL_PHASES = ["write", "close"] as const;

export type PhaseMap = Record<string, number>;

const round1 = (x: number): number => Math.round(x * 10) / 10;

export class PhaseClock {
  private readonly acc = new Map<string, number>();
  private last: number;
  readonly origin: number;
  private readonly now: () => number;

  /** `origin`: the instant phases are counted from, on `now`'s scale. 0 with the default clock = process start. */
  constructor(origin = 0, now: () => number = () => performance.now()) {
    this.origin = origin;
    this.last = origin;
    this.now = now;
  }

  /** Book everything since the previous lap under `name`. */
  lap(name: string): void {
    const t = this.now();
    this.acc.set(name, (this.acc.get(name) ?? 0) + (t - this.last));
    this.last = t;
  }

  /** Milliseconds from the origin to the last lap: exactly the sum of the phases. */
  total(): number {
    return this.last - this.origin;
  }

  /** Phases in 0.1 ms, without the ones under 0.05 ms (a receipt should not carry a row of zeros). */
  phases(): PhaseMap {
    const out: PhaseMap = {};
    for (const [k, v] of this.acc) { const r = round1(v); if (r > 0) out[k] = r; }
    return out;
  }

  /** What the receipt carries: closes the open lap as `name`, then `ms` (whole) and the phases that make it up. */
  stamp(name = "receipt"): { ms: number; phases: PhaseMap } {
    this.lap(name);
    return { ms: Math.round(this.total()), phases: this.phases() };
  }

  /** The value of one phase so far (0 if never lapped). */
  of(name: string): number {
    return this.acc.get(name) ?? 0;
  }
}

/** A receipt's `phases` field, or null when it is not one (older receipts, a foreign writer). Unknown names are kept. */
export function phasesOf(value: unknown): PhaseMap | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: PhaseMap = {};
  let n = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && k.length <= 32) { out[k] = v; n++; }
  }
  return n ? out : null;
}
