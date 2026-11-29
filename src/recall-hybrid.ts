/**
 * Recall by words AND by meaning, in one ranked list — and each fact says which.
 *
 * The lexical pool (recall.ts `recallPool`) is unchanged and still decides on
 * its own when embeddings are off or fail. When they are on, the facts nearest
 * the question in embedding space are fused with it by Reciprocal Rank Fusion:
 * a fact's score is the sum of 1/(K + rank) over the lists it appears in, so a
 * fact both paths agree on rises, and neither path's raw score (a hit count, a
 * cosine) has to be made comparable with the other's.
 *
 * THREE RULES.
 *
 * The budget is still the budget. This returns a POOL; `fitBudget` is applied
 * to it by every caller, exactly as before.
 *
 * Meaning does not reopen the unknown-topic gate. The gate closes when the
 * question names things no fact contains; a semantic hit gets through only
 * above a per-model floor (SEMANTIC_FLOORS), a similarity measured on this operator's brain against
 * questions it cannot answer (docs/plans/notes/K1.1.md). Everything is a
 * little similar to everything in embedding space; the floor is what says
 * "similar enough to be an answer".
 *
 * It can never make recall worse than unavailable. A model that is down, slow
 * or malformed leaves the lexical pool untouched, and the receipt says so.
 */
import type { LedgerEvent } from "./ledger.ts";
import type { Memory, MemoryStore } from "./memory.ts";
import { isStale, isStaleAt, provenanceOf, writeTimeline } from "./provenance.ts";
import { type RecallOptions, type Recalled, recallPool, words } from "./recall.ts";
import { redact } from "./redact.ts";
import { withDeadline } from "./embed-deadline.ts";
import { cosine, embedMissing, type Embedder, type EmbeddingStore } from "./embed.ts";

/**
 * How the two lists are merged. "rrf" (default, Ollama/bge-m3) interleaves by Reciprocal Rank Fusion.
 * "append" keeps every lexical hit where words put it and adds semantic-only neighbours AFTER them:
 * measured on a real brain, a small model's near-duplicates under RRF pushed the right fact down
 * (MRR 0.74 → 0.66 at floor 0.50); appended, ranking of every word hit is untouched (0.74 → 0.74).
 */
export type Fusion = "rrf" | "append";

/** The usual RRF constant: flattens the head so rank 1 vs 2 is not a cliff. */
export const RRF_K = 60;

/**
 * Below this cosine a semantic neighbour is not an answer — PER MODEL, because
 * each model spreads its cosines differently. Measured on a copy of this
 * operator's brain (scripts/recall-battery.mjs, docs/plans/notes/K1.1.md):
 * the lowest floor at which no unanswerable question returns anything.
 */
export const SEMANTIC_FLOORS: Record<string, number> = {
  "nomic-embed-text": 0.68,
  "bge-m3": 0.6,
  // K1.2 (docs/measurement.md §5.81): 0.48–0.54 is silent on the 330/990 ablation distractors, but on a real 8950-fact brain
  // 0.50 answered 4 of 24 off-topic asks by meaning alone and 0.56 answered none that words had not already answered.
  "Xenova/paraphrase-multilingual-MiniLM-L12-v2": 0.56,
};

/** An unmeasured model gets a high floor: it has to earn a lower one on a battery. */
export const SEMANTIC_FLOOR_UNMEASURED = 0.75;

export const floorFor = (model: string): number =>
  SEMANTIC_FLOORS[model.replace(/:latest$/, "")] ?? SEMANTIC_FLOOR_UNMEASURED;

/** How many semantic neighbours are fused. More than the five shown, so fusion has something to reorder. */
export const SEMANTIC_TOP = 10;

/** Facts embedded on demand during one recall — so the first recalls after enabling stay fast. */
export const EMBED_ON_RECALL = 8;

export type SemanticInfo = { model: string; status: "on" | "unavailable"; embedded: number; missing: number; ms: number };

/**
 * The line an agent sees when recall by meaning was asked for and did not
 * fully run — so "nothing about X" is read as "nothing that shares X's words".
 * The receipt already said so; the agent reading the answer did not — a
 * degraded read announces itself. Null when it ran in
 * full, or was never on.
 */
/** "1.5 s" / "340 ms": how long the read waited for the model, as a person would say it. */
export function waited(ms: number): string {
  const n = Math.max(0, Math.round(ms));
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`;
}

export function degradedLine(info: SemanticInfo | undefined): string | null {
  if (!info) return null;
  if (info.status !== "on") return `(meaning search is on but ${info.model} did not answer in ${waited(info.ms)} — these matched by words only)`;
  if (info.missing > 0) return `(${info.missing} fact(s) not embedded yet — those could only match by words)`;
  return null;
}

export type HybridArgs = {
  store: MemoryStore;
  embeddings: EmbeddingStore;
  embedder: Embedder;
  events: LedgerEvent[];
  query: string;
  opts?: RecallOptions;
  /** The lexical pool for the same query and options. */
  lexical: Recalled[];
  /** `store.current(scope)`, when the caller already has it. */
  facts?: Memory[];
  /** The query's vector, when the caller dispatched it early (`beginQuery`). */
  queryVec?: Promise<Float32Array | undefined>;
  embedCap?: number;
  floor?: number;
  fusion?: Fusion;
};

type Near = { m: Memory; sim: number; stale: boolean };

/** Current facts in scope, ranked by similarity to the query vector, above the floor. */
export function semanticNeighbours(
  facts: Memory[], vectors: Map<number, Float32Array>, q: Float32Array, events: LedgerEvent[],
  opts: RecallOptions = {}, floor = SEMANTIC_FLOOR_UNMEASURED, top = SEMANTIC_TOP,
): Near[] {
  const above = facts
    .map((m) => ({ m, v: vectors.get(m.id) }))
    .filter((x): x is { m: Memory; v: Float32Array } => !!x.v)
    .map(({ m, v }) => ({ m, sim: cosine(q, v) }))
    .filter((x) => x.sim >= floor)
    .sort((a, b) => b.sim - a.sim || a.m.id - b.m.id);
  if (!above.length) return [];
  // Staleness only for what cleared the floor: the timeline is the expensive part.
  const byId = new Map(events.map((e) => [e.id, e]));
  const writes = opts.writes ?? writeTimeline(events);
  return above
    .map((x) => {
      const provenance = provenanceOf(x.m.sourceEventIds, byId);
      return { ...x, stale: opts.asOf ? isStaleAt(provenance, writes, opts.asOf) : isStale(provenance, writes) };
    })
    .filter((x) => opts.includeStale || !x.stale)
    .slice(0, top);
}

/**
 * Reciprocal Rank Fusion of the lexical pool and the semantic neighbours.
 * Golden rules the lexical path found keep their place at the top (a human
 * promoted them, and they passed the same word gate as before); everything
 * else is ordered by fused score, ties to the lexical order.
 */
export function fuse(lexical: Recalled[], near: Near[], golden?: Set<number>, mode: Fusion = "rrf"): Recalled[] {
  const lexRank = new Map(lexical.map((r, i) => [r.id, i]));
  const semRank = new Map(near.map((n, i) => [n.m.id, i]));
  const all = new Map<number, Recalled>(lexical.map((r) => [r.id, r]));
  for (const n of near) {
    if (!all.has(n.m.id)) {
      all.set(n.m.id, {
        id: n.m.id, kind: n.m.kind, content: redact(n.m.content), confidence: n.m.confidence,
        sources: n.m.sourceEventIds, stale: n.stale,
      });
    }
  }
  const score = (id: number): number =>
    (lexRank.has(id) ? 1 / (RRF_K + lexRank.get(id)! + 1) : 0) + (semRank.has(id) ? 1 / (RRF_K + semRank.get(id)! + 1) : 0);
  if (mode === "append") {
    const via = (id: number): "both" | "lexical" | "semantic" => (lexRank.has(id) && semRank.has(id) ? "both" : lexRank.has(id) ? "lexical" : "semantic");
    return [...all.values()]
      .sort((a, b) => (lexRank.get(a.id) ?? Infinity) - (lexRank.get(b.id) ?? Infinity) || (semRank.get(a.id) ?? Infinity) - (semRank.get(b.id) ?? Infinity) || a.id - b.id)
      .map((r) => ({ ...r, via: via(r.id) }));
  }
  const goldenLex = (id: number): number => Number(!!golden?.has(id) && lexRank.has(id));
  return [...all.values()]
    .sort((a, b) =>
      goldenLex(b.id) - goldenLex(a.id) ||
      score(b.id) - score(a.id) ||
      (lexRank.get(a.id) ?? Infinity) - (lexRank.get(b.id) ?? Infinity) ||
      (semRank.get(a.id) ?? Infinity) - (semRank.get(b.id) ?? Infinity) ||
      a.id - b.id)
    .map((r) => ({
      ...r,
      via: lexRank.has(r.id) && semRank.has(r.id) ? "both" : lexRank.has(r.id) ? "lexical" : "semantic",
    }));
}

/**
 * Send the query to the embedder NOW, before the caller's synchronous lexical
 * work: a request is not written while the event loop is busy, so without this
 * the two costs add up instead of overlapping (measured: ~140 ms vs ~85 ms for
 * an 80 ms lexical pass and a ~60 ms embedding). `sent` never rejects.
 */
export function beginQuery(embedder: Embedder, query: string): { sent: Promise<void>; vec: Promise<Float32Array | undefined> } {
  try {
    if (embedder.dispatch) {
      const d = embedder.dispatch([query], "query");
      const vec = d.done.then((v) => v[0], () => undefined);
      return { sent: d.sent.catch(() => {}), vec };
    }
    return { sent: Promise.resolve(), vec: embedder.embed([query], "query").then((v) => v[0], () => undefined) };
  } catch {
    return { sent: Promise.resolve(), vec: Promise.resolve(undefined) };
  }
}

/** How long a caller waits for the query to leave before doing its own work anyway. */
const SEND_WAIT_MS = 50;

/**
 * The hybrid pool, or the lexical one with the reason it stayed lexical.
 * Never throws: an agent waiting on recall gets words-only rather than an error.
 */
export async function hybridPool(a: HybridArgs): Promise<{ pool: Recalled[]; info: SemanticInfo }> {
  const t0 = performance.now();
  const model = a.embedder.model;
  const lexicalOnly = (embedded: number, missing: number): { pool: Recalled[]; info: SemanticInfo } => ({
    pool: a.lexical.map((r) => ({ ...r, via: "lexical" as const })),
    info: { model, status: "unavailable", embedded, missing, ms: Math.round(performance.now() - t0) },
  });
  // No query words is not a request for everything — the same rule as the lexical path.
  if (!words(a.query).length) return { pool: [], info: { model, status: "on", embedded: 0, missing: 0, ms: 0 } };
  let embedded = 0;
  let missing = 0;
  try {
    const queryVec = a.queryVec ?? beginQuery(a.embedder, a.query).vec;
    const facts = a.opts?.asOf ? (a.opts.asOfFacts ?? a.store.at(a.opts.asOf, a.opts.scope)) : (a.facts ?? a.store.current(a.opts?.scope));
    const vectors = a.embeddings.vectors(model, facts);
    const run = await embedMissing(a.embeddings, a.embedder, facts, a.embedCap ?? EMBED_ON_RECALL, 16, vectors);
    embedded = run.embedded;
    missing = run.remaining;
    const q = await queryVec;
    if (!q) return lexicalOnly(embedded, missing);
    const near = semanticNeighbours(facts, vectors, q, a.events, a.opts, a.floor ?? floorFor(model));
    return {
      pool: fuse(a.lexical, near, a.opts?.golden, a.fusion),
      info: { model, status: "on", embedded, missing, ms: Math.round(performance.now() - t0) },
    };
  } catch {
    return lexicalOnly(embedded, missing);
  }
}

/** What a caller needs to recall by meaning. Absent = embeddings off. */
export type Semantic = { embedder: Embedder; embeddings: EmbeddingStore; /** Wait at most this long for the model per read (embed-deadline.ts); absent = the embedder's own timeout. */ deadlineMs?: number; onSlow?: () => void; /** Overrides the measured per-model floor (policy.embed.floor). */ floor?: number; fusion?: Fusion };

/**
 * The one entry point for CLI and MCP: exactly `recallPool` when semantic
 * recall is off (`info` undefined), the fused pool when it is on. The query is
 * dispatched before the lexical pass so the two overlap, and the write
 * timeline is built once for both paths.
 */
export async function recallPoolMaybeHybrid(
  a: { store: MemoryStore; events: LedgerEvent[]; query: string; opts?: RecallOptions; facts?: Memory[] },
  semantic: Semantic | undefined,
): Promise<{ pool: Recalled[]; info?: SemanticInfo }> {
  if (!semantic || !words(a.query).length) return { pool: recallPool(a.store, a.events, a.query, a.opts) };
  // One clock per READ: the embedder may live for hours (MCP) but each read may wait only so long on a cold model.
  const embedder = semantic.deadlineMs ? withDeadline(semantic.embedder, semantic.deadlineMs, semantic.onSlow) : semantic.embedder;
  const early = beginQuery(embedder, a.query);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([early.sent, new Promise((r) => { timer = setTimeout(r, SEND_WAIT_MS); })]);
  clearTimeout(timer);
  // The standing set at a cutoff is read once here and shared by both passes.
  const asOfFacts = a.opts?.asOf ? (a.opts.asOfFacts ?? a.store.at(a.opts.asOf, a.opts.scope)) : undefined;
  const opts: RecallOptions = { ...a.opts, writes: a.opts?.writes ?? writeTimeline(a.events), ...(asOfFacts ? { asOfFacts } : {}) };
  const lexical = recallPool(a.store, a.events, a.query, opts);
  const facts = asOfFacts ?? a.facts;
  return hybridPool({ ...a, ...semantic, embedder, opts, facts, lexical, queryVec: early.vec });
}
