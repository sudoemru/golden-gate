/**
 * `opengate why` — the command this whole product exists to be able to run.
 *
 * Every other agent memory layer can tell you what it believes. This one can
 * show you where it learned it: a claim, then the receipts underneath it, in
 * the order they happened. Memory that hallucinates is worse than no memory
 * because the agent trusts it, and "where did you learn that?" has to have an
 * answer that is a row number.
 *
 * A miss is not an error. Somebody asking "why do you think X" usually has the
 * wording slightly off, so the nearest facts come back instead.
 */

import type { LedgerEvent } from "./ledger.ts";
import type { Memory, MemoryStore } from "./memory.ts";
import { emptyInterval, type Stamp } from "./provenance.ts";
import { redact } from "./redact.ts";

export type WhyResult = {
  match: Memory | null;
  receipts: LedgerEvent[];
  /** Cited events the ledger could not produce. Should always be zero. */
  missingReceipts: number;
  suggestions: Memory[];
  /** A requested id that did not exist, so word matching was used instead. */
  idFallback: number | null;
  validity: { knownAt: string; validFrom: { event: number; ts: string }; invalidatedBy: { event: number; ts: string } | null } | null;
};

const STOP = new Set(["a", "an", "the", "is", "are", "with", "this", "that", "it", "to", "of", "in", "on", "for", "and", "or", "do", "does"]);

const words = (s: string): string[] =>
  s.toLowerCase().split(/[^a-z0-9_.-]+/).filter((w) => w.length > 1 && !STOP.has(w));

function score(query: string[], content: string): number {
  const hay = words(content);
  return query.filter((t) => hay.some((h) => h === t || h.includes(t))).length;
}

export type FactResolution = { match: Memory | null; suggestions: Memory[]; idFallback: number | null };

/** Resolve an explicit receipt id first; otherwise use the ordinary word matcher. */
export function resolveFact(store: MemoryStore, query: string, opts: { asOf?: Stamp } = {}): FactResolution {
  const idMatch = query.trim().match(/^(?:m#)?(\d+)$/i);
  const requestedId = idMatch ? Number(idMatch[1]) : null;
  if (requestedId !== null) {
    const direct = store.get(requestedId);
    if (direct) return { match: direct, suggestions: [], idFallback: null };
  }

  const terms = words(query);
  const ranked = (opts.asOf ? store.at(opts.asOf) : store.current())
    .map((m) => ({ m, hits: terms.length ? score(terms, m.content) : 0 }))
    .sort((a, b) => b.hits - a.hits || b.m.confidence - a.m.confidence);

  const best = ranked[0];
  // One matching word out of a long question is a coincidence, not a match.
  const matched = best && best.hits > 0 && best.hits >= Math.min(2, terms.length) ? best.m : null;

  return {
    match: matched,
    suggestions: matched ? [] : ranked.slice(0, 3).map((r) => r.m),
    idFallback: requestedId,
  };
}

/** How a validity interval ends, for text: an empty one says it never stood. */
export function validityEnd(
  from: { event: number; ts: string },
  to: { event: number; ts: string } | null,
  prefix: string,
): string {
  if (!to) return " · still valid";
  const empty = emptyInterval({ id: from.event, ts: from.ts }, { id: to.event, ts: to.ts });
  if (empty) return ` · never stood: invalidated by ${prefix}${to.event} (${to.ts}) ${empty === "at" ? "at" : "before"} its valid start`;
  return ` until ${prefix}${to.event} (${to.ts})`;
}

export function why(store: MemoryStore, events: LedgerEvent[], query: string, opts: { asOf?: Stamp } = {}): WhyResult {
  const resolved = resolveFact(store, query, opts);
  const matched = resolved.match;

  if (!matched) return { ...resolved, receipts: [], missingReceipts: 0, validity: null };

  const byId = new Map(events.map((e) => [e.id, e]));
  const receipts: LedgerEvent[] = [];
  let missing = 0;
  for (const id of matched.sourceEventIds) {
    const e = byId.get(id);
    if (e) receipts.push(e);
    else missing++;
  }
  receipts.sort((a, b) => a.id - b.id);

  const eventStamp = (id: number) => ({ event: id, ts: byId.get(id)?.ts ?? "" });
  return {
    ...resolved, match: matched, receipts, missingReceipts: missing,
    validity: {
      knownAt: matched.createdAt,
      validFrom: eventStamp(matched.validFromEvent),
      invalidatedBy: matched.invalidatedByEvent === null ? null : eventStamp(matched.invalidatedByEvent),
    },
  };
}

/**
 * One receipt line, for a reader who is checking a claim.
 *
 * Deliberately different from `opengate log`'s summary, which prefers the
 * agent's own description ("Run the suite"). Here the concrete argument wins:
 * a receipt saying "Clean up temp files" when the command was `rm -rf /` would
 * be a label, not evidence, and evidence is the entire point of this command.
 */
function receiptDetail(payloadJson: string | null): string {
  if (!payloadJson) return "";
  let input: Record<string, unknown> | undefined;
  try {
    input = (JSON.parse(payloadJson) as { tool_input?: Record<string, unknown> }).tool_input;
  } catch {
    return "";
  }
  if (!input) return "";
  for (const key of ["command", "file_path", "notebook_path", "pattern", "url", "prompt", "description"]) {
    const v = input[key];
    if (typeof v === "string" && v.trim()) {
      const one = v.replace(/\s+/g, " ").trim();
      return one.length <= 72 ? one : one.slice(0, 71) + "…";
    }
  }
  return "";
}

export function renderWhy(r: WhyResult): string {
  const fallback = r.idFallback === null
    ? []
    : [`Fact #${r.idFallback} was not found; using text match instead.`, ""];
  if (!r.match) {
    const lines = [...fallback, "No fact matches that closely enough to trace."];
    if (r.suggestions.length) {
      lines.push("", "Did you mean:");
      for (const s of r.suggestions) lines.push(`  ${s.content}`);
    } else {
      lines.push("", "The brain is empty for now — run `opengate distill` after using your agents.");
    }
    return redact(lines.join("\n"));
  }

  const m = r.match;
  const out = [...fallback,
    `"${m.content}"`,
    `${m.kind} · confidence ${m.confidence} · ${m.scope}`,
    `Known ${r.validity?.knownAt ?? m.createdAt}`,
    `Valid from event #${r.validity?.validFrom.event ?? m.validFromEvent} (${r.validity?.validFrom.ts ?? "unknown"})${r.validity ? validityEnd(r.validity.validFrom, r.validity.invalidatedBy, "event #") : " · still valid"}`,
    "",
    `Learned from ${r.receipts.length} receipt${r.receipts.length === 1 ? "" : "s"}:`,
  ];
  for (const e of r.receipts) {
    const when = e.ts.slice(5, 16).replace("T", " ");
    const tool = (e.toolName ?? e.eventType).padEnd(8);
    out.push(`  #${String(e.id).padStart(5)}  ${when}  ${e.agent.padEnd(12)} ${tool} ${receiptDetail(e.payload)}`);
  }
  if (r.missingReceipts) {
    out.push("", `WARNING: ${r.missingReceipts} cited receipt(s) are missing from the ledger.`);
  }
  return redact(out.join("\n"));
}
