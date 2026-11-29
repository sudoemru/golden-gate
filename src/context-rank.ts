/**
 * Ranker v2 for `context --task`: BM25F over fields, with a prefix-stem field, idf-weighted query coverage and (optionally)
 * pseudo-relevance feedback through a co-citation graph. Pure functions over token arrays: no ledger, no clock, no network,
 * deterministic. The ledger-reading part (gather, graph edges, receipts) stays in context-task.ts.
 *
 * Why not plain BM25: a brain holds the same fact in ten wordings, in two languages, and the question rarely uses the words the
 * fact does ("prove the files arrived unchanged" ↔ "md5 verification after upload"). Fields let the project's own name
 * (scope path) count without being repeated in every fact; the stem field lets "translates / translation / translated" meet;
 * feedback lets the words of the best matches pull in their neighbours.
 */

/** Extra stop words for QUESTIONS (the task text), not for documents: question frames carry no topic. */
const QUESTION_STOP = new Set(("how what which where when why who whom does do did can could should would will shall happens happen " +
  "each every any some our my your their we us me them it its there here than then so if while about into over under per " +
  "use used using need needs want wants get gets make makes made work works").split(/\s+/));

export type RankDoc = {
  /** Item text. */
  body: string[];
  /** Words of where the item was learned (project name, path segments). */
  scope: string[];
};

export type RankParams = {
  k1: number;
  wBody: number; bBody: number;
  wScope: number; bScope: number;
  wStem: number; bStem: number;
  /** Prefix length of the stem field. */
  stemLen: number;
};

export const RANK_PARAMS: RankParams = { k1: 1.2, wBody: 1, bBody: 0.75, wScope: 0.5, bScope: 0.3, wStem: 0.4, bStem: 0.75, stemLen: 5 };

export const stemOf = (w: string, len = RANK_PARAMS.stemLen): string => (w.length > len ? w.slice(0, len) : w);

/** Task words for v2: the shared tokenizer's output minus question-frame words. */
export const questionTerms = (tokens: string[]): string[] => tokens.filter((w) => !QUESTION_STOP.has(w));

export type Ranked = { score: number[]; coverage: number[] };

/**
 * BM25F score and idf-weighted coverage of every doc for the query terms. A term "matches" a doc through its exact word in the
 * body or scope field, or through its prefix stem in the stem field (weighted less).
 */
export function rankFielded(docs: RankDoc[], query: string[], p: RankParams = RANK_PARAMS): Ranked {
  const n = docs.length;
  const q = [...new Set(query)];
  if (!n || !q.length) return { score: docs.map(() => 0), coverage: docs.map(() => 0) };
  const m = q.length;
  const qIdx = new Map(q.map((w, j) => [w, j]));
  const qStemIdx = new Map<string, number[]>();
  q.forEach((w, j) => { const k = stemOf(w, p.stemLen); const a = qStemIdx.get(k); if (a) a.push(j); else qStemIdx.set(k, [j]); });
  const avgBody = docs.reduce((s, d) => s + d.body.length, 0) / n || 1;
  const avgScope = docs.reduce((s, d) => s + d.scope.length, 0) / n || 1;

  // One pass per doc, touching only tokens that are query words (or share a query word's stem): no per-doc maps.
  const tfw = new Float64Array(n * m), exact = new Uint8Array(n * m);
  const df = new Array<number>(m).fill(0);
  const fb = new Float64Array(m), fs = new Float64Array(m), ft = new Float64Array(m);
  docs.forEach((d, i) => {
    fb.fill(0); fs.fill(0); ft.fill(0);
    for (const w of d.body) {
      const j = qIdx.get(w);
      if (j !== undefined) fb[j]!++;
      const sj = qStemIdx.get(stemOf(w, p.stemLen));
      if (sj) for (const k of sj) ft[k]!++;
    }
    for (const w of d.scope) { const j = qIdx.get(w); if (j !== undefined) fs[j]!++; }
    const nb = 1 - p.bBody + (p.bBody * d.body.length) / avgBody;
    const ns = 1 - p.bScope + (p.bScope * d.scope.length) / avgScope;
    // Stem field: length-normalised like the body (it has the same number of tokens), and it only adds what no exact word said.
    const nt = nb;
    for (let j = 0; j < m; j++) {
      const v = (p.wBody * fb[j]!) / nb + (p.wScope * fs[j]!) / ns + (fb[j]! ? 0 : (p.wStem * ft[j]!) / nt);
      tfw[i * m + j] = v;
      exact[i * m + j] = fb[j]! + fs[j]! > 0 ? 1 : 0;
      if (v > 0) df[j]!++;
    }
  });
  const idf = df.map((d) => Math.log(1 + (n - d + 0.5) / (d + 0.5)));
  const totalIdf = idf.reduce((s, v, j) => s + (df[j]! > 0 ? v : 0), 0);
  const score = new Array<number>(n).fill(0), coverage = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    let sc = 0, cv = 0;
    for (let j = 0; j < m; j++) {
      const t = tfw[i * m + j]!;
      if (t <= 0) continue;
      sc += idf[j]! * ((t * (p.k1 + 1)) / (t + p.k1));
      // A stem-only match counts half toward coverage (it may be a different word).
      cv += idf[j]! * (exact[i * m + j] ? 1 : 0.5);
    }
    score[i] = sc;
    coverage[i] = totalIdf > 0 ? cv / totalIdf : 0;
  }
  return { score, coverage };
}

/**
 * Which project an item belongs to, as a short key: the first word of the last path segment ("shopb-saas" and "shopb" are one
 * project; "acme-wt/pr-final" is acme's worktree). Items that speak for no project (decisions, notes) have no key.
 */
export function projectKey(scope: string | null): string | null {
  if (!scope) return null;
  const segs = scope.split("/").filter(Boolean);
  if (segs.length < 3) return null; // "/", "/Users/x": the whole machine, not a project
  let seg = segs[segs.length - 1]!;
  const parent = segs[segs.length - 2]!;
  if (/-wt$/.test(parent) || /^(worktrees|src|docs|test|tests)$/.test(seg)) seg = parent;
  const word = seg.toLowerCase().split(/[-_ .]/).find((x) => x.length > 1);
  return word ?? null;
}

/**
 * Project feedback: the projects the best matches belong to say what the question is about, even when the question never names the
 * project ("the tour booking API" ↔ scope shopb-saas). Each project's share of the top `seeds` relevance mass lifts every item of
 * that project that already has some evidence of its own (a floor of `minRel`): context from the same project, not a flood.
 */
export function projectFeedback(rel: number[], keys: Array<string | null>, seeds = 10, mu = 0.3, minRel = 0.05): number[] {
  const order = rel.map((_, i) => i).filter((i) => rel[i]! > 0).sort((a, b) => rel[b]! - rel[a]! || a - b).slice(0, seeds);
  const mass = new Map<string, number>();
  let total = 0;
  for (const i of order) { const k = keys[i]; if (k) { mass.set(k, (mass.get(k) ?? 0) + rel[i]!); total += rel[i]!; } }
  if (total <= 0) return rel;
  return rel.map((r, i) => { const k = keys[i]; return k && r >= minRel ? r + mu * ((mass.get(k) ?? 0) / total) : r; });
}
