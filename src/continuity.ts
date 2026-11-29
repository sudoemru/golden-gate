/**
 * What does it cost that knowledge dies at the session boundary?
 *
 * This is the measurement the product's claim rests on, and the one most
 * capable of being inflated, so the definition is deliberately narrow.
 *
 * A REDISCOVERY is a read of something that
 *   1. a DIFFERENT, EARLIER session already read, and
 *   2. has not been written to since that earlier read.
 *
 * Both conditions matter. Within a session, prompt caching already handles
 * repetition and counting it would be dishonest. And re-reading a file that
 * changed is not rediscovery, it is doing the work — excluding those is what
 * keeps the number defensible.
 *
 * Ordering is by TIME, not by row id. After `import` the two disagree: live
 * rows and backfilled rows interleave in id space while spanning different
 * months, so an id-ordered walk would call June "after" September.
 *
 * WHAT THIS NUMBER IS NOT: a saving. A brain returns facts, not file contents,
 * so it can only ever address part of this. The report says so in its own body
 * rather than in a footnote nobody reads, and refuses to convert the total into
 * money — see docs/measurement.md.
 */
import { fingerprint } from "./fingerprint.ts";
import type { LedgerEvent } from "./ledger.ts";

export type RediscoveredItem = {
  target: string;
  /** Distinct sessions that read it. The first is free; the rest are the cost. */
  sessions: number;
  rediscoveries: number;
  estTokens: number;
};

export type ContinuityReport = {
  windowDays: number | null;
  sessions: number;
  /** Every event in the window, classifiable or not. */
  totalEvents: number;
  /** Reads we could classify and price. */
  analysableReads: number;
  rediscoveries: number;
  /** rediscoveries / analysableReads. */
  rate: number | null;
  estTokens: number;
  /** Reads excluded because the file had changed — honest work, not rediscovery. */
  excludedChanged: number;
  items: RediscoveredItem[];
};

const bytesToTokens = (b: number): number => Math.round(b / 4);

export function continuity(events: LedgerEvent[], opts: { days?: number; now?: Date } = {}): ContinuityReport {
  const now = opts.now ?? new Date();
  const cutoff = opts.days != null ? now.getTime() - opts.days * 86_400_000 : null;

  // Time order, because ids stopped meaning chronology when import landed.
  const ordered = [...events]
    .filter((e) => cutoff == null || Date.parse(e.ts) >= cutoff)
    .sort((a, b) => (a.ts === b.ts ? a.id - b.id : a.ts < b.ts ? -1 : 1));

  /** target -> sessions that have read it, and when it was last written. */
  const seenBy = new Map<string, Set<string>>();
  const lastWrite = new Map<string, string>();
  /** target -> the last time some session finished reading it. */
  const lastRead = new Map<string, string>();

  const per = new Map<string, RediscoveredItem>();
  const sessions = new Set<string>();
  let analysableReads = 0;
  let rediscoveries = 0;
  let excludedChanged = 0;
  let estTokens = 0;

  for (const e of ordered) {
    sessions.add(e.sessionId);
    const fp = fingerprint(e.toolName, e.payload);
    if (!fp) continue;
    const target = fp.target ?? fp.key;

    if (fp.kind === "write") {
      lastWrite.set(target, e.ts);
      continue;
    }
    if (fp.kind !== "read") continue; // searches are not rediscovery of a known thing

    analysableReads++;
    const readers = seenBy.get(target) ?? new Set<string>();
    // ONLY a session that has not read this before. The second clause here used
    // to also count a re-read by a session that HAD already read it, whenever
    // some other session had too — which is in-session repetition, the exact
    // thing the rule at the top of this file forbids counting. Prompt caching
    // already handles that, and counting it inflates the headline number. This
    // is the over-report direction, which is the one that discredits the whole
    // measurement.
    const seenElsewhere = readers.size > 0 && !readers.has(e.sessionId);

    if (seenElsewhere) {
      const written = lastWrite.get(target);
      const read = lastRead.get(target);
      // Changed since the last time anyone read it? Then this is work, not loss.
      if (written && read && written > read) {
        excludedChanged++;
      } else if (written && !read) {
        excludedChanged++;
      } else {
        rediscoveries++;
        const size = e.payloadBytes ?? 0;
        const tokens = bytesToTokens(size);
        estTokens += tokens;
        const item = per.get(target) ?? { target, sessions: 0, rediscoveries: 0, estTokens: 0 };
        item.rediscoveries++;
        item.estTokens += tokens;
        per.set(target, item);
      }
    }

    readers.add(e.sessionId);
    seenBy.set(target, readers);
    lastRead.set(target, e.ts);
  }

  for (const [target, item] of per) item.sessions = seenBy.get(target)?.size ?? 0;

  return {
    windowDays: opts.days ?? null,
    sessions: sessions.size,
    totalEvents: ordered.length,
    analysableReads,
    rediscoveries,
    rate: analysableReads > 0 ? rediscoveries / analysableReads : null,
    estTokens,
    excludedChanged,
    items: [...per.values()].sort((a, b) => b.estTokens - a.estTokens || b.rediscoveries - a.rediscoveries),
  };
}

const k = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

export function renderContinuity(r: ContinuityReport, limit = 10): string {
  const out: string[] = [];
  out.push(`Memory continuity · ${r.windowDays ? `last ${r.windowDays} days` : "all time"} · ${r.sessions} session(s)`);
  out.push("");
  if (!r.analysableReads) {
    out.push("  Not enough readable history yet.");
    return out.join("\n");
  }
  // Coverage first. A rate quoted without saying what it is a rate OF is the
  // easiest way for an honest number to become a dishonest one — and here the
  // uncovered majority is Bash, where this operator does most of their work.
  out.push(
    `Coverage: ${r.analysableReads} of ${r.totalEvents} events could be classified as reads ` +
    `(${Math.round((r.analysableReads / Math.max(1, r.totalEvents)) * 100)}%).`,
  );
  out.push("The rest are mostly shell commands, which we do not price: they are");
  out.push("near-unique, so exact repetition across sessions is not a signal here.");
  out.push("");
  out.push("Work a previous session had already done");
  out.push(
    `  ${r.rediscoveries} of ${r.analysableReads} reads (${Math.round((r.rate ?? 0) * 100)}%) were of something` +
    `\n  another session had already read, and that had not changed since.`,
  );
  out.push(`  ~${k(r.estTokens)} tokens.`);
  if (r.excludedChanged) {
    out.push(`  ${r.excludedChanged} more were excluded: the file HAD changed, so re-reading it was the work.`);
  }
  out.push("");
  if (r.items.length) {
    out.push("Most rediscovered");
    for (const i of r.items.slice(0, limit)) {
      const name = i.target.length > 44 ? `…${i.target.slice(-43)}` : i.target;
      out.push(`  ${name.padEnd(45)} ${String(i.sessions).padStart(3)} sessions  ~${k(i.estTokens)}`);
    }
    out.push("");
  }
  // In the body, not a footnote. The failure mode here is a number that gets
  // quoted without its ceiling.
  out.push("This is a CEILING, not a saving. A brain returns facts, not file contents,");
  out.push("so it can address some of this and never all of it. Token figures are");
  out.push("bytes ÷ 4, estimates. No dollar figure is given, deliberately: the honest");
  out.push("comparison is against what distillation costs, which the distill command");
  out.push("reports as a real billed number. Method: docs/measurement.md");
  return out.join("\n");
}
