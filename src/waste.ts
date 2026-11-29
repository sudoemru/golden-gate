/**
 * Where the quota actually went.
 *
 * Two rules make this number trustworthy, and both cost us waste we could
 * otherwise have claimed:
 *
 *   A WRITE RESETS THE COUNTER. Reading a file again after it changed is not
 *   waste, it is correctness. An analyser that misses this reports a large,
 *   wrong figure — and one inflated number discredits the whole product.
 *
 *   A WRITE ALSO RESETS EVERY SEARCH. We do not know which files a grep
 *   covered, so we cannot know whether a write changed its answer. Counting
 *   the repeat anyway would over-report.
 *
 * Everything else follows the same bias: an unknown size costs zero, an
 * ambiguous call is skipped entirely. Under-report, never over-report.
 *
 * Token figures are ESTIMATES (bytes ÷ 4), printed with `~` and never called
 * measured. See docs/measurement.md.
 */
import { fingerprint, type CallKind } from "./fingerprint.ts";
import type { LedgerEvent } from "./ledger.ts";

export const BYTES_PER_TOKEN = 4;

export type WasteItem = {
  key: string;
  target: string;
  kind: CallKind;
  total: number;
  redundant: number;
  sessions: string[];
  agents: string[];
  estTokens: number;
};

export type WasteReport = {
  /** Events before the window — set only when the window itself is empty, so the report can say where they are. */
  olderEvents?: number;
  events: number;
  windowDays: number | null;
  agents: string[];
  items: WasteItem[];
  /** Items whose work was repeated by more than one agent — fleet duplication. */
  crossAgent: WasteItem[];
  estWastedTokens: number;
  measuredOutputTokens: number;
  /** Calls the fingerprinter could classify as read or search. */
  analysable: number;
  redundantCalls: number;
  /** redundantCalls / analysable — the primary metric (measurement.md §4). */
  redundancyRate: number;
};

type Acc = {
  key: string;
  target: string;
  kind: CallKind;
  total: number;
  redundant: number;
  bytes: number;
  sessions: Set<string>;
  agents: Set<string>;
};

export function analyze(events: LedgerEvent[], opts: { days?: number; now?: Date } = {}): WasteReport {
  const now = opts.now ?? new Date();
  const cutoff = opts.days != null ? now.getTime() - opts.days * 86_400_000 : null;

  const acc = new Map<string, Acc>();
  /** Keys seen since the last write that could have invalidated them. */
  const live = new Set<string>();
  const agents = new Set<string>();
  let considered = 0;
  let outputBytes = 0;
  let analysable = 0;
  let redundantCalls = 0;

  for (const e of events) {
    if (cutoff != null && Date.parse(e.ts) < cutoff) continue;
    considered++;
    agents.add(e.agent);
    outputBytes += e.payloadBytes ?? 0;

    const fp = fingerprint(e.toolName, e.payload);
    if (!fp || fp.kind === "other") continue;

    if (fp.kind === "write") {
      // The file changed, so what was known about it is stale and the next
      // read starts a fresh, legitimate cycle.
      live.delete(`read:${fp.target}`);
      // And any search may now answer differently — we cannot tell which, so
      // all of them go.
      for (const k of live) if (k.startsWith("search:") || k.startsWith("sh:")) live.delete(k);
      continue;
    }

    analysable++;
    let a = acc.get(fp.key);
    if (!a) {
      a = {
        key: fp.key,
        target: fp.target ?? fp.key,
        kind: fp.kind,
        total: 0,
        redundant: 0,
        bytes: 0,
        sessions: new Set(),
        agents: new Set(),
      };
      acc.set(fp.key, a);
    }
    a.total++;
    a.sessions.add(e.sessionId);
    a.agents.add(e.agent);
    if (live.has(fp.key)) {
      a.redundant++;
      redundantCalls++;
      a.bytes += e.payloadBytes ?? 0; // unknown size adds nothing, by design
    }
    live.add(fp.key);
  }

  const items: WasteItem[] = [...acc.values()]
    .filter((a) => a.redundant > 0)
    .map((a) => ({
      key: a.key,
      target: a.target,
      kind: a.kind,
      total: a.total,
      redundant: a.redundant,
      sessions: [...a.sessions],
      agents: [...a.agents],
      estTokens: Math.round(a.bytes / BYTES_PER_TOKEN),
    }))
    .sort((x, y) => y.estTokens - x.estTokens || y.redundant - x.redundant);

  return {
    events: considered,
    windowDays: opts.days ?? null,
    agents: [...agents],
    items,
    crossAgent: items.filter((i) => i.agents.length > 1),
    estWastedTokens: items.reduce((s, i) => s + i.estTokens, 0),
    measuredOutputTokens: Math.round(outputBytes / BYTES_PER_TOKEN),
    analysable,
    redundantCalls,
    redundancyRate: analysable > 0 ? redundantCalls / analysable : 0,
  };
}
