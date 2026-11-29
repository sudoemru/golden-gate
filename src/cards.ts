/**
 * Capability cards — one line, at most once a session, about a brain tool the
 * agents here have not used.
 *
 * A product can teach itself in the agent lane: compiled-in
 * cards, never-used detection, one low-priority line, suppression, and an
 * offered → adopted funnel. The need is measured here too: over 30 days on
 * this machine agents called the MCP tools recall, search, todos and note_add,
 * and never why, history or context (26.09) — the shell uses of those came
 * mostly from developing this product. A tool an agent does not know about is
 * a tool that does not exist.
 *
 * THE RULES. Silence by default: a card speaks only if its tool went unused
 * for USED_WINDOW_DAYS, it was not offered in the last OFFER_GAP_DAYS, and the
 * operator never dismissed it. One card per session start, never more. Every
 * offer is a `CardOffered` receipt, so whether teaching works is counted, not
 * assumed (`opengate coach cards`).
 */
import type { DatabaseSync } from "node:sqlite";

export const USED_WINDOW_DAYS = 30;
export const OFFER_GAP_DAYS = 7;
/** A use this long after an offer counts as that offer being taken up. */
export const ADOPT_WINDOW_DAYS = 7;

export type Card = {
  id: string;
  /** The MCP tool name after `mcp__opengate__`, when the capability has one. */
  mcp?: string;
  /** The CLI verb, as the agent would type it in a shell. */
  cli: string;
  line: string;
  /** Only relevant when this holds (e.g. there is something to restore). */
  onlyIf?: (db: DatabaseSync, sinceIso: string) => boolean;
};

export const CARDS: Card[] = [
  { id: "recall", mcp: "recall", cli: "recall", line: "Tip: recall(\"<topic>\") answers from receipted facts in a few hundred tokens — ask it before exploring." },
  { id: "why", mcp: "why", cli: "why", line: "Tip: why(<fact id>) shows the receipts a fact came from — check one before you rely on it." },
  { id: "history", mcp: "history", cli: "history", line: "Tip: history(file) shows what a file used to say and when it changed — read it before rewriting one." },
  { id: "decide", mcp: "decide", cli: "decide", line: "Tip: decide(what, because) records a settled direction; the next session here opens with it." },
  { id: "context", mcp: "context", cli: "context", line: "Tip: context() is a budgeted briefing — facts, open work, reports — in one call." },
  {
    id: "checkpoint", cli: "checkpoint",
    line: "Tip: the gate keeps a restore point before destructive shell commands — opengate checkpoint list · restore <id>.",
    onlyIf: (db, since) => (db.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE event_type = 'GateDecision' AND ts >= ? AND payload LIKE '%\"checkpoint\":{\"id\"%'",
    ).get(since) as { n: number }).n > 0,
  },
];

const iso = (now: number, days: number) => new Date(now - days * 86_400_000).toISOString();

/**
 * Calls per opengate MCP tool in [fromIso, toIso). The explicit name range
 * (every name starting with the prefix) lets the tool_name index answer instead
 * of every row of the window being read. LIKE alone also kept case variants of
 * the prefix, which the caller's exact-name lookup ignored anyway.
 */
const MCP_PREFIX = "mcp__opengate__";
const MCP_PREFIX_END = "mcp__opengate_`"; // "_" + 1: the first string past the prefix range
function mcpToolUses(db: DatabaseSync, fromIso: string, toIso: string): Array<[string, number]> {
  const rows = db.prepare(
    "SELECT tool_name, COUNT(*) AS n FROM events INDEXED BY idx_events_tool " +
    "WHERE tool_name >= ? AND tool_name < ? AND ts >= ? AND ts < ? " +
    "AND event_type IN ('PostToolUse','PostToolUseFailure') GROUP BY tool_name",
  ).all(MCP_PREFIX, MCP_PREFIX_END, fromIso, toIso) as Array<{ tool_name: string; n: number }>;
  return rows.map((r) => [r.tool_name, r.n]);
}

const shellVerb = (card: Card, cmd: string): boolean =>
  new RegExp(`(?:^|[;&|(]\\s*|\\n\\s*)opengate\\s+${card.cli}\\b`).test(cmd);

/**
 * "Was this card's capability used since `fromIso`?", asked card by card. The
 * same rows and the same test as `usesBetween(...) > 0`, but read newest first
 * (the tool_name index runs backwards, no sort), once for all the cards asked
 * about, and only as far as the question needs: a capability in use is answered
 * by the most recent rows instead of after a pass over the whole window.
 * Call `close()` when done.
 */
function usedSince(db: DatabaseSync, fromIso: string, mcpUses: Map<string, number>, cards: Card[]) {
  const hits = new Set<string>();
  const rows = (db.prepare(
    `SELECT json_extract(payload, '$.tool_input.command') AS cmd FROM events
      WHERE ts >= ? AND ts < '9999' AND event_type IN ('PostToolUse','PostToolUseFailure') AND tool_name = 'Bash' AND payload LIKE '%opengate %'
      ORDER BY id DESC`,
  ).iterate(fromIso) as Iterator<{ cmd: unknown }>);
  let done = false;
  return {
    used(card: Card): boolean {
      if (card.mcp && (mcpUses.get(`${MCP_PREFIX}${card.mcp}`) ?? 0) > 0) return true;
      while (!hits.has(card.id) && !done) {
        const next = rows.next();
        if (next.done) { done = true; break; }
        const cmd = next.value.cmd;
        if (typeof cmd !== "string") continue;
        for (const c of cards) if (!hits.has(c.id) && shellVerb(c, cmd)) hits.add(c.id);
      }
      return hits.has(card.id);
    },
    close(): void { rows.return?.(); },
  };
}

/**
 * Uses of every card's capability in [fromIso, toIso): its MCP tool, or its
 * CLI verb at a command position of a shell call. Only the command is read —
 * measured 26.09: matching the whole payload counted help text and greps on
 * this (the product's own development) machine as 144 uses of `why`.
 * One pass over the window; an encrypted payload matches nothing, which errs
 * toward offering a card, bounded by the offer gap.
 */
export function usesBetween(db: DatabaseSync, fromIso: string, toIso = "9999"): Map<string, number> {
  const counts = new Map<string, number>(CARDS.map((c) => [c.id, 0]));
  const byMcp = new Map(CARDS.filter((c) => c.mcp).map((c) => [`mcp__opengate__${c.mcp}`, c.id]));
  for (const [tool, n] of mcpToolUses(db, fromIso, toIso)) {
    const id = byMcp.get(tool);
    if (id) counts.set(id, counts.get(id)! + n);
  }
  const shell = db.prepare(
    `SELECT json_extract(payload, '$.tool_input.command') AS cmd FROM events
      WHERE ts >= ? AND ts < ? AND event_type IN ('PostToolUse','PostToolUseFailure') AND tool_name = 'Bash' AND payload LIKE '%opengate %'`,
  ).all(fromIso, toIso) as Array<{ cmd: unknown }>;
  for (const { cmd } of shell) {
    if (typeof cmd !== "string") continue;
    for (const card of CARDS) {
      if (shellVerb(card, cmd)) counts.set(card.id, counts.get(card.id)! + 1);
    }
  }
  return counts;
}

/** Uses of one card's capability since `sinceIso`. */
export function usesSince(db: DatabaseSync, card: Card, sinceIso: string): number {
  return usesBetween(db, sinceIso).get(card.id) ?? 0;
}

function cardEvents(db: DatabaseSync, type: "CardOffered" | "CardDismissed", sinceIso: string): Array<{ ts: string; card: string }> {
  // The type is inlined (it is one of two literals) so the planner can prove it
  // matches its partial index (idx_events_card_*) and read a handful of rows
  // instead of walking the whole ledger by ts.
  const rows = db.prepare(`SELECT ts, payload FROM events WHERE event_type = '${type}' AND ts >= ?`).all(sinceIso) as Array<{ ts: string; payload: string | null }>;
  return rows.flatMap((r) => {
    try {
      const card = (JSON.parse(r.payload ?? "{}") as { card?: unknown }).card;
      return typeof card === "string" ? [{ ts: r.ts, card }] : [];
    } catch {
      return [];
    }
  });
}

/** The one card to show at this session start, or null. */
export function pickCard(db: DatabaseSync, now = Date.now()): Card | null {
  const dismissed = new Set(cardEvents(db, "CardDismissed", "0000").map((x) => x.card));
  const recent = new Set(cardEvents(db, "CardOffered", iso(now, OFFER_GAP_DAYS)).map((x) => x.card));
  const candidates = CARDS.filter((c) => !dismissed.has(c.id) && !recent.has(c.id));
  if (!candidates.length) return null;
  const since = iso(now, USED_WINDOW_DAYS);
  const mcpUses = new Map(mcpToolUses(db, since, "9999"));
  const uses = usedSince(db, since, mcpUses, candidates);
  try {
    for (const card of candidates) {
      if (uses.used(card)) continue;
      if (card.onlyIf && !card.onlyIf(db, iso(now, OFFER_GAP_DAYS))) continue;
      return card;
    }
    return null;
  } finally {
    uses.close();
  }
}

export type CardFunnel = { id: string; offered: number; adopted: number; used: number; dismissed: boolean };

/** Offered → taken up within ADOPT_WINDOW_DAYS, and use overall, per card, over `days`. */
export function cardFunnel(db: DatabaseSync, days = USED_WINDOW_DAYS, now = Date.now()): CardFunnel[] {
  const since = iso(now, days);
  const offers = cardEvents(db, "CardOffered", since);
  const dismissed = new Set(cardEvents(db, "CardDismissed", "0000").map((x) => x.card));
  const used = usesBetween(db, since);
  return CARDS.map((card) => {
    const mine = offers.filter((o) => o.card === card.id);
    const adopted = mine.filter((o) => {
      const to = new Date(Date.parse(o.ts) + ADOPT_WINDOW_DAYS * 86_400_000).toISOString();
      return (usesBetween(db, o.ts, to).get(card.id) ?? 0) > 0;
    }).length;
    return { id: card.id, offered: mine.length, adopted, used: used.get(card.id) ?? 0, dismissed: dismissed.has(card.id) };
  });
}

export function renderFunnel(rows: CardFunnel[], days = USED_WINDOW_DAYS): string {
  const out = [`Capability cards — last ${days} days (offered → used within ${ADOPT_WINDOW_DAYS} days of the offer)`];
  for (const r of rows) {
    out.push(`  ${r.id.padEnd(11)} offered ${String(r.offered).padStart(3)} · taken up ${String(r.adopted).padStart(3)} · used ${String(r.used).padStart(4)}${r.dismissed ? " · dismissed" : ""}`);
  }
  out.push("", "Silence a card for good: opengate coach dismiss <card>");
  return out.join("\n");
}
