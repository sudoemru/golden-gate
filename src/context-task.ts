/**
 * Task-aware context compiler: `opengate context --budget N --task "<text>"`.
 *
 * Candidates are every kind of thing the brain holds — facts, notes, decisions, open work, goals — ranked by
 * relevance to the task:
 *   BM25 over the item text (always), fused with embedding cosine when the caller supplies a similarity function
 *   (the local embedder, if configured).
 * The task decides, the scope only nudges: an item from another project still comes in when its words match, an item
 * that matches nothing never does (a budget is not a quota to fill). Then: near-duplicates are dropped, items are added
 * best-first while the rendered text fits the budget, EVERY line keeps its receipts, and the footer says what was left
 * out and why. Deterministic for a given input.
 */
import { RRF_K, SEMANTIC_TOP } from "./recall-hybrid.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import type { MemoryStore } from "./memory.ts";
import type { TaskStore } from "./tasks.ts";
import type { GoalStore } from "./goals.ts";
import { NoteStore } from "./notes.ts";
import { GOAL_STALE_DAYS } from "./goals.ts";
import { estTokens } from "./recall.ts";
import { isStale, provenanceOf } from "./provenance.ts";
import { redact } from "./redact.ts";
import { silencedNoteIds } from "./note-groups.ts";
import { rankFielded, questionTerms, projectFeedback, projectKey, RANK_PARAMS, type RankParams } from "./context-rank.ts";

export type TaskItemClass = "fact" | "note" | "decision" | "task" | "goal";

export type TaskItem = {
  ref: string;
  cls: TaskItemClass;
  text: string;
  receipts: number[];
  prior: number;
  ts: string;
  /** Where it was learned; null when it speaks for the whole machine (decisions). */
  scope: string | null;
};

export type TaskContextDeps = {
  store: MemoryStore;
  tasks: TaskStore;
  goals?: GoalStore;
  ledger: Ledger;
  db: DatabaseSync;
  events?: LedgerEvent[];
};

export type TaskContextOptions = {
  scope: string;
  task: string;
  budget?: number;
  golden?: Set<number>;
  now?: Date;
  /** Cosine similarity of each text to the task, or null when embeddings are unavailable. */
  similarity?: (task: string, texts: string[]) => Promise<number[] | null>;
  /** Cosine below this is not an answer (per model; recall-hybrid.ts floorFor). Default 0. */
  similarityFloor?: number;
  /** 0..1: how much a document's share of the task's words re-weights its BM25 score (default `COVERAGE_WEIGHT`; 0 = plain BM25). */
  coverageWeight?: number;
  /** `v2` = fielded BM25F + stem field (context-rank.ts); `v1` = the b23 ranker. Default `RANKER_DEFAULT`. */
  ranker?: "v1" | "v2";
  /** Cosine of the task to stored fact vectors by fact id (context-semantic.ts), or null when unavailable. v2 only. */
  semanticFacts?: (task: string) => Promise<Map<number, number> | null>;
  /** Cosine below this is not evidence (per model). Default `SEMANTIC_FLOOR`. */
  semanticFloor?: number;
  /** How much a fact's normalised semantic score (0..1 above the floor) adds to its lexical relevance. Default `SEMANTIC_WEIGHT`. */
  semanticWeight?: number;
  /** Project feedback strength (context-rank.ts `projectFeedback`); 0 = off. v2 only. Default `PROJECT_MU`. */
  projectMu?: number;
  projectSeeds?: number;
  rankParams?: Partial<RankParams>;
};

export type DroppedItem = { ref: string; reason: "budget" | "duplicate" | "stale"; score: number; of?: string };

export type TaskContextReport = {
  budget: number;
  tokens: number;
  ranking: "bm25" | "bm25+embeddings";
  /** Embeddings were configured and asked for, and did not answer: the ranking is words only. */
  embeddingsDown?: boolean;
  candidates: number;
  kept: Record<TaskItemClass, number>;
  /** `irrelevant` is not in `total`: it counts what matched nothing, which is no loss to the reader. */
  dropped: { budget: number; duplicate: number; stale: number; irrelevant: number; total: number };
  droppedItems: DroppedItem[];
  /** Kept refs, best first (the rendered text groups them by class). */
  ranked: string[];
};

export const TASK_BUDGET_DEFAULT = 1500;
const BUDGET_CAP = 8000;
const FOOTER_RESERVE = 300;
/** Normalised relevance below this is a stray word, not an answer (1.0 = the best match for the task). */
export const REL_FLOOR = 0.2;
/** Ranked candidates examined for staleness, duplicates and budget; everything below could not fit anyway. */
const SHORTLIST = 150;
/** Candidates the embedder is asked about (it cannot embed the whole brain per question). */
const EMBED_POOL = 300;
const IN_SCOPE_BOOST = 0.1;
/**
 * b23 measurement (copy of one operator's ledger, keyword oracle, a 14-task tuning set and a 12-task held-out set written before the
 * experiment): weight 0 → 0.4 → 0.7 → 1 raised kept-precision on both sets and never lowered kept-recall up to 0.7; at 1 the held-out
 * recall fell (0.746 → 0.681), so 0.7 is the largest weight with no recall loss on either set. One operator's brain; see the b23 report.
 */
export const COVERAGE_WEIGHT = 0.7;
export const SEMANTIC_WEIGHT = 1;
export const PROJECT_MU = 0.3;
/** v2 weighs a document by its full idf-coverage of the task (b24 measurement, held-out judgements; v1 stays at 0.7). */
export const COVERAGE_WEIGHT_V2 = 1;
/** Cosine below this is not evidence for a FACT of the brain by meaning alone (bge-m3; recall's own floor is 0.6 because it may answer with nothing but a neighbour). */
export const SEMANTIC_FLOOR = 0.5;
export const RANKER_DEFAULT: "v1" | "v2" = "v1";

const STOP = new Set(("a an the and or of to in on for with is are was be it this that at by as from do does not no we i you " +
  "bir ve ile için bu şu o da de mi mı ne ama gibi çok daha en").split(/\s+/));

/** Light plural fold (webhooks → webhook, queries → query); applied to the task and to every document alike. */
const stem = (w: string): string => {
  if (w.length > 5 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
};

/** Words, with `_` and `-` as separators: `stripe_webhook_events` and `stripe-webhook` both hold "stripe" and "webhook". */
export const tokenize = (s: string): string[] =>
  (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);

/** BM25 score of every doc against the query tokens. */
export function bm25(docs: string[][], query: string[], k1 = 1.2, b = 0.75): number[] {
  const n = docs.length;
  if (!n || !query.length) return docs.map(() => 0);
  const avg = docs.reduce((s, d) => s + d.length, 0) / n || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  const q = [...new Set(query)];
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
    let s = 0;
    for (const w of q) {
      const f = tf.get(w) ?? 0;
      if (!f) continue;
      const idf = Math.log(1 + (n - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
      s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return s;
  });
}

/**
 * Share of the task's words (weighted by BM25 idf, so a rare word counts for more) that the document holds, 0..1. BM25 alone can
 * rank a document that repeats ONE task word above one that holds all of them; coverage is how a reader judges "this is about my task".
 */
export function coverage(docs: string[][], query: string[]): number[] {
  const n = docs.length;
  const q = [...new Set(query)];
  if (!n || !q.length) return docs.map(() => 0);
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) if (q.includes(w)) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = new Map(q.map((w) => [w, Math.log(1 + (n - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5))]));
  // Words no document holds cannot be covered by anyone: they leave the denominator, or every score would shrink alike.
  const present = q.filter((w) => (df.get(w) ?? 0) > 0);
  const total = present.reduce((s, w) => s + idf.get(w)!, 0);
  if (total <= 0) return docs.map(() => 0);
  return docs.map((d) => {
    const have = new Set(d);
    return present.reduce((s, w) => s + (have.has(w) ? idf.get(w)! : 0), 0) / total;
  });
}

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (!a.size || !b.size) return 0;
  let i = 0;
  for (const w of a) if (b.has(w)) i++;
  return i / (a.size + b.size - i);
};

const oneLine = (v: string): string => redact(v).replace(/[\r\n]+/g, " ");

const inScope = (itemScope: string | null, scope: string): boolean =>
  !!itemScope && (itemScope === scope || scope.startsWith(`${itemScope}/`) || itemScope.startsWith(`${scope}/`));

/** Last two path segments of a scope: the project's own name is a word the facts about it rarely repeat. */
const scopeWords = (scope: string | null): string => (scope ? scope.split("/").filter(Boolean).slice(-2).join(" ") : "");

/**
 * Every candidate the brain holds, across ALL scopes: the task chooses, the scope only adds a boost later. No staleness
 * check here (that reads the ledger's writes); it is done for the shortlist only.
 */
export function gatherItems(deps: TaskContextDeps, opts: { scope: string; golden?: Set<number>; now?: Date }): TaskItem[] {
  const now = (opts.now ?? new Date()).getTime();
  const recency = (ts: string): number => {
    const age = (now - Date.parse(ts)) / 86_400_000;
    return Number.isFinite(age) ? 0.05 * Math.max(0, 1 - age / 30) : 0;
  };
  const items: TaskItem[] = [];

  // Straight SQL, not MemoryStore.current(): that hydrates every row with its own sources query (thousands of round trips
  // on a real brain). Receipts are read below, for the shortlist only.
  for (const m of deps.db.prepare("SELECT id, content, scope, confidence, created_at FROM memories WHERE superseded_by IS NULL ORDER BY id").all() as Array<{ id: number; content: string; scope: string; confidence: number; created_at: string }>) {
    items.push({ ref: `m#${m.id}`, cls: "fact", text: m.content, receipts: [], prior: (opts.golden?.has(m.id) ? 0.15 : 0) + 0.1 * m.confidence + recency(m.created_at), ts: m.created_at, scope: m.scope });
  }

  const silent = silencedNoteIds(deps.ledger);
  const scoped = new Set((deps.db.prepare(
    "SELECT DISTINCT ns.note_id AS id FROM note_sources ns JOIN events e ON e.id = ns.event_id WHERE e.cwd = ?",
  ).all(opts.scope) as Array<{ id: number }>).map((r) => r.id));
  for (const n of new NoteStore(deps.ledger).all(2000)) {
    if (silent.has(n.id)) continue;
    const decision = n.kind === "decision";
    // A decision binds the whole machine; any other note speaks for the scope it was written in (and is boosted there).
    items.push({ ref: `n#${n.id}`, cls: decision ? "decision" : "note", text: `${n.kind} — ${n.content}`, receipts: n.sourceEventIds, prior: (decision ? 0.1 : 0) + recency(n.createdAt), ts: n.createdAt, scope: decision ? null : scoped.has(n.id) ? opts.scope : "" });
  }

  for (const t of deps.tasks.open(deps.events)) {
    items.push({ ref: `t#${t.id}`, cls: "task", text: t.content + (t.stale ? " (stale)" : ""), receipts: t.sourceEventIds, prior: 0.05 + recency(t.createdAt), ts: t.createdAt, scope: t.scope ?? "" });
  }
  for (const g of openGoals(deps, now)) {
    items.push({ ref: `g#${g.id}`, cls: "goal", text: g.content + (g.stale ? " (stale)" : ""), receipts: g.sourceEventIds, prior: 0.2 + recency(g.createdAt), ts: g.createdAt, scope: g.scope ?? "" });
  }
  return items;
}

/**
 * Open goals with a staleness flag. `GoalStore.list` finds each scope's last activity with `GROUP BY cwd` over EVERY event (no index
 * on cwd: 0.4–0.9 s on a 140k-event ledger, the biggest cost of a compile). Stale means "no event in the last GOAL_STALE_DAYS", so a
 * windowed probe on the ts index answers the same question; when the caller hands in its own events the original path is kept.
 */
function openGoals(deps: TaskContextDeps, now: number): Array<{ id: number; content: string; scope: string | null; createdAt: string; sourceEventIds: number[]; stale: boolean }> {
  if (!deps.goals) return [];
  if (deps.events) return deps.goals.list(deps.events).filter((x) => x.closedAt === null);
  const cutoff = new Date(now - GOAL_STALE_DAYS * 86_400_000).toISOString();
  const active = deps.db.prepare("SELECT 1 FROM events WHERE ts >= ? AND cwd = ? LIMIT 1");
  return deps.goals.all().filter((g) => g.closedAt === null).map((g) => ({
    id: g.id, content: g.content, scope: g.scope, createdAt: g.createdAt, sourceEventIds: g.sourceEventIds,
    stale: !(g.scope !== null && active.get(cutoff, g.scope)),
  }));
}

/** Fill the receipts of the shortlisted facts (they were left empty at gather time). */
function loadFactReceipts(deps: TaskContextDeps, picks: TaskItem[]): void {
  const facts = new Map(picks.filter((p) => p.cls === "fact").map((p) => [Number(p.ref.slice(2)), p]));
  const ids = [...facts.keys()];
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    const rows = deps.db.prepare(`SELECT memory_id, event_id FROM memory_sources WHERE memory_id IN (${chunk.map(() => "?").join(",")}) ORDER BY memory_id, event_id`).all(...chunk) as Array<{ memory_id: number; event_id: number }>;
    for (const r of rows) facts.get(r.memory_id)!.receipts.push(r.event_id);
  }
}

/** Facts among `picks` whose files were written to after they were current. Reads only the writes that can matter. */
function staleFacts(deps: TaskContextDeps, picks: TaskItem[]): Set<string> {
  const facts = picks.filter((p) => p.cls === "fact");
  if (!facts.length) return new Set();
  const byId = new Map(deps.ledger.getMany(facts.flatMap((f) => f.receipts)).map((e) => [e.id, e]));
  const provs = facts.map((f) => provenanceOf(f.receipts, byId));
  const withFiles = provs.filter((p) => p.targets.size > 0);
  if (!withFiles.length) return new Set();
  const since = withFiles.reduce((min, p) => (p.asOf.ts < min ? p.asOf.ts : min), withFiles[0]!.asOf.ts);
  const writes = deps.ledger.writeTargetsSince(since);
  return new Set(facts.filter((_, i) => isStale(provs[i]!, writes)).map((f) => f.ref));
}

const receiptText = (r: number[]): string =>
  r.length ? `← e#${r.slice(0, 4).join(",")}${r.length > 4 ? `+${r.length - 4}` : ""}` : "← no receipt";

export async function compileTaskContext(deps: TaskContextDeps, opts: TaskContextOptions): Promise<{ text: string; report: TaskContextReport }> {
  const budget = Math.min(BUDGET_CAP, Math.max(0, Math.trunc(Number.isFinite(opts.budget ?? NaN) ? opts.budget! : TASK_BUDGET_DEFAULT)));
  const items = gatherItems(deps, opts);
  const useV2 = (opts.ranker ?? (process.env.OPENGATE_CONTEXT_RANKER === "v2" ? "v2" : RANKER_DEFAULT)) === "v2";
  const bodyToks = items.map((i) => tokenize(i.text));
  const scopeToks = items.map((i) => tokenize(scopeWords(i.scope)));
  // v1 folds the scope words of FACTS into the body; the shortlist's duplicate check uses the same token sets in both rankers.
  const toks = items.map((i, k) => (i.cls === "fact" ? [...bodyToks[k]!, ...scopeToks[k]!] : bodyToks[k]!));
  const covW = Math.min(1, Math.max(0, opts.coverageWeight ?? (useV2 ? COVERAGE_WEIGHT_V2 : COVERAGE_WEIGHT)));
  let raw: number[], cov: number[] | null, q: string[];
  if (useV2) {
    q = questionTerms(tokenize(opts.task));
    const r = rankFielded(items.map((_, k) => ({ body: bodyToks[k]!, scope: scopeToks[k]! })), q, { ...RANK_PARAMS, ...opts.rankParams });
    raw = r.score;
    cov = covW > 0 ? r.coverage : null;
  } else {
    q = tokenize(opts.task);
    raw = bm25(toks, q);
    cov = covW > 0 ? coverage(toks, q) : null;
  }
  const max = Math.max(...raw, 0);
  // Coverage re-weights BM25 (1 - w + w·coverage): a document holding every task word keeps its score, one holding a single word
  // of four keeps (1 - w·0.75). 0 = plain BM25.
  let rel = raw.map((s, i) => (max > 0 ? (s / max) * (cov ? 1 - covW + covW * cov[i]! : 1) : 0));
  let ranking: TaskContextReport["ranking"] = "bm25";
  let embeddingsDown = false;
  if (opts.similarity && items.length) {
    try {
      // The embedder sees a pool, not the brain: the best word matches plus the items nearest to the scope by prior.
      const pool = items.map((_, i) => i).sort((a, b) => raw[b]! - raw[a]! || items[b]!.prior - items[a]!.prior || a - b).slice(0, EMBED_POOL);
      const cos = await opts.similarity(opts.task, pool.map((i) => items[i]!.text));
      if (cos && cos.length === pool.length) {
        // Reciprocal Rank Fusion, not a blended score: BM25 and cosine are not on one scale, so each list contributes
        // 1/(K+rank) and an item both lists like rises. Words keep their say (zero-score items are not in that list);
        // a neighbour counts only above the model's floor and inside the top SEMANTIC_TOP, so "a little similar to
        // everything" cannot pull noise in (same rule as recall-hybrid.ts).
        const lex = new Map<number, number>();
        raw.map((s, i) => ({ s, i })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i).forEach((x, r) => lex.set(x.i, r + 1));
        const sem = new Map<number, number>();
        pool.map((i, k) => ({ c: cos[k]!, i })).filter((x) => Number.isFinite(x.c) && x.c >= (opts.similarityFloor ?? 0)).sort((a, b) => b.c - a.c || a.i - b.i).slice(0, SEMANTIC_TOP).forEach((x, r) => sem.set(x.i, r + 1));
        const top = 2 / (RRF_K + 1);
        rel = rel.map((_, i) => ((lex.has(i) ? 1 / (RRF_K + lex.get(i)!) : 0) + (sem.has(i) ? 1 / (RRF_K + sem.get(i)!) : 0)) / top);
        ranking = "bm25+embeddings";
      } else embeddingsDown = true;
    } catch { embeddingsDown = true; /* embeddings are optional: fall back to BM25, and say so */ }
  }

  if (opts.semanticFacts && items.length) {
    try {
      const sims = await opts.semanticFacts(opts.task);
      if (sims) {
        const floor = opts.semanticFloor ?? SEMANTIC_FLOOR, w = opts.semanticWeight ?? SEMANTIC_WEIGHT;
        rel = rel.map((r, i) => {
          const it = items[i]!;
          const c = it.cls === "fact" ? sims.get(Number(it.ref.slice(2))) : undefined;
          if (c === undefined) return r;
          return c >= floor ? r + (w * (c - floor)) / (1 - floor) : r;
        });
        ranking = "bm25+embeddings";
      } else embeddingsDown = true;
    } catch { embeddingsDown = true; }
  }

  const projectMu = opts.projectMu ?? PROJECT_MU;
  if (projectMu > 0) rel = projectFeedback(rel, items.map((i) => projectKey(i.scope)), opts.projectSeeds ?? 10, projectMu);

  // Relevance gate. An open goal of this very scope is always on the table; nothing else enters on prior alone.
  const eligible: Array<{ item: TaskItem; score: number; tokens: string[]; set: Set<string> }> = [];
  let irrelevant = 0;
  items.forEach((item, i) => {
    const near = inScope(item.scope, opts.scope);
    if (rel[i]! < REL_FLOOR && !(item.cls === "goal" && near)) { irrelevant++; return; }
    eligible.push({ item, score: rel[i]! + item.prior + (near ? IN_SCOPE_BOOST : 0), tokens: toks[i]!, set: new Set(toks[i]!) });
  });
  eligible.sort((a, b) => b.score - a.score || a.item.ref.localeCompare(b.item.ref));
  const shortlist = eligible.slice(0, SHORTLIST);
  loadFactReceipts(deps, shortlist.map((s) => s.item));
  const staleRefs = staleFacts(deps, shortlist.map((s) => s.item));

  const header = oneLine(`# opengate context — ${opts.scope} — task: ${opts.task.trim().slice(0, 80)}`);
  let chars = header.length + 1 + FOOTER_RESERVE;
  const kept: typeof shortlist = [];
  const droppedItems: DroppedItem[] = [];
  const lines = new Map<string, string>();
  for (const s of shortlist) {
    if (staleRefs.has(s.item.ref)) { droppedItems.push({ ref: s.item.ref, reason: "stale", score: 0 }); continue; }
    const dup = kept.find((k) => k.item.cls === s.item.cls && jaccard(k.set, s.set) >= 0.8);
    if (dup) { droppedItems.push({ ref: s.item.ref, reason: "duplicate", score: round(s.score), of: dup.item.ref }); continue; }
    const line = oneLine(`- [${s.item.ref}] ${s.item.text} ${receiptText(s.item.receipts)}`);
    if (Math.ceil((chars + line.length + 1) / 4) > budget) { droppedItems.push({ ref: s.item.ref, reason: "budget", score: round(s.score) }); continue; }
    chars += line.length + 1;
    kept.push(s);
    lines.set(s.item.ref, line);
  }
  for (const s of eligible.slice(SHORTLIST)) droppedItems.push({ ref: s.item.ref, reason: "budget", score: round(s.score) });

  const order: Array<[TaskItemClass, string]> = [["goal", "goal"], ["decision", "decisions"], ["fact", "facts"], ["note", "notes"], ["task", "open work"]];
  const out = [header];
  const keptCount: Record<TaskItemClass, number> = { fact: 0, note: 0, decision: 0, task: 0, goal: 0 };
  for (const [cls, title] of order) {
    const group = kept.filter((k) => k.item.cls === cls);
    keptCount[cls] = group.length;
    if (group.length) out.push(`## ${title} (${group.length})`, ...group.map((k) => lines.get(k.item.ref)!));
  }
  if (!kept.length) out.push("(nothing the brain holds matches this task)");
  const dropped = {
    budget: droppedItems.filter((d) => d.reason === "budget").length,
    duplicate: droppedItems.filter((d) => d.reason === "duplicate").length,
    stale: droppedItems.filter((d) => d.reason === "stale").length,
    irrelevant,
    total: droppedItems.length,
  };
  const top = droppedItems.filter((d) => d.reason === "budget").slice(0, 5).map((d) => `${d.ref}(${d.score})`).join(" ");
  let footer = `~TOK tokens · ${kept.length}/${items.length} items · ${ranking}${embeddingsDown ? " (embeddings configured but did not answer)" : ""} · dropped ${dropped.total}: ${dropped.budget} over budget, ${dropped.duplicate} duplicate, ${dropped.stale} stale · ${irrelevant} not relevant${top ? ` · best dropped: ${top}` : ""}`;
  if (footer.length > FOOTER_RESERVE - 12) footer = footer.slice(0, FOOTER_RESERVE - 15) + "...";
  let text = [...out, footer.replace("TOK", "0")].join("\n");
  const tokens = estTokens(text);
  text = [...out, footer.replace("TOK", String(tokens))].join("\n");
  const report: TaskContextReport = {
    budget, tokens: estTokens(text), ranking, ...(embeddingsDown ? { embeddingsDown } : {}), candidates: items.length,
    kept: keptCount, dropped, droppedItems: droppedItems.slice(0, 50), ranked: kept.map((k) => k.item.ref),
  };
  return { text, report };
}

const round = (n: number): number => Math.round(n * 100) / 100;

/** Receipt of one run: counts only, never the task text. Fails open. */
export function recordTaskContextRun(ledger: Ledger, sessionId: string, report: TaskContextReport, scope: string): void {
  try {
    ledger.append({
      agent: "opengate", sessionId, eventType: "context", cwd: scope,
      payload: { scope, task: true, budget: report.budget, tokens: report.tokens, ranking: report.ranking, kept: report.kept, dropped: report.dropped },
    });
  } catch { /* a pull surface, never a gate */ }
}
