/**
 * `search` by meaning as well as by words — over notes (decisions, frictions,
 * ideas…) and documents, the two stores recall's hybrid path never covered.
 *
 * Hybrid retrieval belongs over docs and decisions, not facts alone. Ours did
 * it for facts only (v20): a decision
 * written as "the panel is frozen" was invisible to "why is the dashboard not
 * developed any more?" — no shared word. This adds the vectors (v21) and
 * fuses them with the FTS list by Reciprocal Rank Fusion, the way
 * recall-hybrid.ts does for facts.
 *
 * THE SAME RULES AS RECALL. Off unless semantic recall is configured. Below a
 * per-model floor a neighbour is not an answer — but NOT the facts' floor: a
 * note is several sentences, and its cosines sit on another scale. Measured
 * 26.09 on this brain's 83 notes (bge-m3): the expected note ranked first for
 * 8 of 10 paraphrased questions (cos 0.467–0.643), while 25 questions it cannot
 * answer reached up to 0.552 when they were from the same domain ("stripe
 * webhook signature verification"); neither cosine nor a z-score separated the
 * two groups. 0.58 is the operating point with no false answer on those 25
 * (margin 0.028) and 4 of 10 paraphrases found that words found 0 of.
 * Documents use the same floor, unmeasured (no documents were stored). Never
 * worse than words-only: a model that is down leaves
 * the FTS list exactly as it was, and the caller says so (degradedLine).
 * Text is redacted before it is embedded.
 */
import type { DatabaseSync } from "node:sqlite";
import { cosine, fromBlob, hashOf, toBlob, type Embedder } from "./embed.ts";
import { redact } from "./redact.ts";
import { withDeadline } from "./embed-deadline.ts";
import { RRF_K, SEMANTIC_FLOOR_UNMEASURED, type SemanticInfo } from "./recall-hybrid.ts";
import { search, type SearchHit, type SearchKind } from "./search.ts";

export type TextItem = { kind: "note" | "doc"; id: number; chunk: number; text: string; ts: string; scope: string | null };

/** Documents are embedded in pieces about this long, split at paragraph ends. */
export const CHUNK_CHARS = 1_200;
/** Vectors made while a search waits; the rest wait for `opengate embed`. */
export const EMBED_ON_SEARCH = 48;
const SEMANTIC_TOP = 8;

/** Per-model floor for notes and document pieces (see the header for the measurement). */
export const TEXT_FLOORS: Record<string, number> = { "bge-m3": 0.58 };
export const textFloorFor = (model: string): number => TEXT_FLOORS[model.replace(/:latest$/, "")] ?? SEMANTIC_FLOOR_UNMEASURED;

export function chunks(text: string, size = CHUNK_CHARS): string[] {
  const paras = text.split(/\n\s*\n/);
  const out: string[] = [];
  let buf = "";
  for (const p of paras) {
    if (buf && buf.length + p.length + 2 > size) { out.push(buf); buf = ""; }
    if (p.length > size) {
      for (let i = 0; i < p.length; i += size) out.push(p.slice(i, i + size));
      continue;
    }
    buf = buf ? `${buf}\n\n${p}` : p;
  }
  if (buf.trim()) out.push(buf);
  return out.filter((c) => c.trim());
}

/** Every note, and the latest revision of every document, in pieces. */
export function textItems(db: DatabaseSync, opts: { kind?: string; scope?: string } = {}): TextItem[] {
  const out: TextItem[] = [];
  if (!opts.kind || opts.kind === "note") {
    for (const r of db.prepare("SELECT id, content, created_at FROM notes ORDER BY id").all() as Array<{ id: number; content: string; created_at: string }>) {
      out.push({ kind: "note", id: r.id, chunk: 0, text: r.content, ts: r.created_at, scope: null });
    }
  }
  if (!opts.kind || opts.kind === "doc") {
    const docs = db.prepare(
      `SELECT d.id, d.scope, r.content, r.created_at FROM docs d
         JOIN doc_revisions r ON r.doc_id = d.id
        WHERE r.rev = (SELECT MAX(rev) FROM doc_revisions WHERE doc_id = d.id)`,
    ).all() as Array<{ id: number; scope: string | null; content: string; created_at: string }>;
    for (const d of docs) {
      if (opts.scope && d.scope !== opts.scope) continue;
      chunks(d.content).forEach((text, chunk) => out.push({ kind: "doc", id: d.id, chunk, text, ts: d.created_at, scope: d.scope }));
    }
  }
  return out;
}

const keyOf = (x: { kind: string; id: number; chunk: number }) => `${x.kind}#${x.id}#${x.chunk}`;

/** The v21 table: a derived cache, recomputable from its source. */
export class TextEmbeddingStore {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  vectors(model: string, items: TextItem[]): Map<string, Float32Array> {
    const rows = this.db.prepare("SELECT kind, ref_id, chunk, text_hash, vec FROM text_embeddings WHERE model = ?").all(model) as
      Array<{ kind: string; ref_id: number; chunk: number; text_hash: string; vec: Uint8Array }>;
    const want = new Map(items.map((x) => [keyOf(x), hashOf(redact(x.text))]));
    const out = new Map<string, Float32Array>();
    for (const r of rows) {
      const k = keyOf({ kind: r.kind, id: r.ref_id, chunk: r.chunk });
      if (want.get(k) === r.text_hash) out.set(k, fromBlob(r.vec));
    }
    return out;
  }

  put(item: TextItem, model: string, vec: Float32Array): void {
    this.db.prepare(`INSERT INTO text_embeddings (kind, ref_id, chunk, model, dims, text_hash, vec, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, ref_id, chunk, model) DO UPDATE SET dims = excluded.dims, text_hash = excluded.text_hash, vec = excluded.vec, created_at = excluded.created_at`)
      .run(item.kind, item.id, item.chunk, model, vec.length, hashOf(redact(item.text)), toBlob(vec), new Date().toISOString());
  }
}

/** Embed up to `cap` items without a current vector; a failed batch stops the run and is counted. */
export async function embedTexts(store: TextEmbeddingStore, embedder: Embedder, items: TextItem[], cap: number, have?: Map<string, Float32Array>, batch = 16): Promise<{ embedded: number; failed: number; remaining: number }> {
  const vecs = have ?? store.vectors(embedder.model, items);
  const todo = items.filter((x) => !vecs.has(keyOf(x)));
  const now = todo.slice(0, Math.max(0, cap));
  let embedded = 0;
  let failed = 0;
  for (let i = 0; i < now.length; i += batch) {
    const part = now.slice(i, i + batch);
    try {
      const out = await embedder.embed(part.map((x) => redact(x.text)), "document");
      part.forEach((x, j) => { store.put(x, embedder.model, out[j]!); vecs.set(keyOf(x), out[j]!); });
      embedded += part.length;
    } catch {
      failed += part.length;
      break;
    }
  }
  return { embedded, failed, remaining: todo.length - embedded };
}

export type SearchSemantic = { embedder: Embedder; floor?: number; deadlineMs?: number; onSlow?: () => void };

/**
 * FTS hits fused with meaning hits over notes and documents. Without
 * `semantic` this is exactly `search()`.
 */
export async function searchHybrid(
  db: DatabaseSync, query: string,
  opts: { kind?: SearchKind | string; scope?: string; limit?: number; all?: boolean; origins?: ReadonlyMap<string, string>; thisDevice?: boolean },
  semantic?: SearchSemantic,
): Promise<{ hits: SearchHit[]; info?: SemanticInfo }> {
  const lexical = search(db, query, opts);
  if (!semantic || (opts.kind && opts.kind !== "note" && opts.kind !== "doc") || !query.trim()) return { hits: lexical };
  const t0 = performance.now();
  const embedder = semantic.deadlineMs ? withDeadline(semantic.embedder, semantic.deadlineMs, semantic.onSlow) : semantic.embedder;
  const model = embedder.model;
  const store = new TextEmbeddingStore(db);
  const items = textItems(db, opts);
  let embedded = 0;
  let missing = 0;
  try {
    const qv = embedder.embed([query], "query").then((v) => v[0]);
    // Awaited only after the document vectors: a refusal landing in between must not be an unhandled rejection
    // (Ollama not running killed `opengate search` with an uncaught ECONNREFUSED). The await below still throws.
    qv.catch(() => {});
    const vecs = store.vectors(model, items);
    const run = await embedTexts(store, embedder, items, EMBED_ON_SEARCH, vecs);
    embedded = run.embedded;
    missing = run.remaining;
    const q = await qv;
    if (!q) throw new Error("no query vector");
    const floor = semantic.floor ?? textFloorFor(model);
    // Best chunk per (kind, id), above the floor.
    const best = new Map<string, { item: TextItem; sim: number }>();
    for (const x of items) {
      const v = vecs.get(keyOf(x));
      if (!v) continue;
      const sim = cosine(q, v);
      if (sim < floor) continue;
      const k = `${x.kind}#${x.id}`;
      if ((best.get(k)?.sim ?? -1) < sim) best.set(k, { item: x, sim });
    }
    const near = [...best.values()].sort((a, b) => b.sim - a.sim).slice(0, SEMANTIC_TOP);
    const score = new Map<string, number>();
    const hitOf = new Map<string, SearchHit>();
    lexical.forEach((h, i) => {
      const k = `${h.kind}#${h.id}`;
      score.set(k, (score.get(k) ?? 0) + 1 / (RRF_K + i + 1));
      hitOf.set(k, { ...h, via: "words" });
    });
    near.forEach((n, i) => {
      const k = `${n.item.kind}#${n.item.id}`;
      score.set(k, (score.get(k) ?? 0) + 1 / (RRF_K + i + 1));
      const had = hitOf.get(k);
      hitOf.set(k, had
        ? { ...had, via: "both" }
        : { kind: n.item.kind as SearchKind, id: n.item.id, ts: redact(n.item.ts), scope: n.item.scope ? redact(n.item.scope) : null, snippet: redact(n.item.text.replace(/\s+/g, " ").slice(0, 160)), score: -n.sim, via: "meaning" });
    });
    const limit = Math.min(100, Math.max(1, opts.limit ?? 10));
    const hits = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k]) => hitOf.get(k)!);
    return { hits, info: { model, status: "on", embedded, missing, ms: Math.round(performance.now() - t0) } };
  } catch {
    return { hits: lexical, info: { model, status: "unavailable", embedded, missing, ms: Math.round(performance.now() - t0) } };
  }
}
