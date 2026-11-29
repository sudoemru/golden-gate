/**
 * Metrics, paired bootstrap and the runner for the blind set built by context-blind-build.testkit.ts.
 *
 *   run:     OG_CTX_EVAL_LEDGER=<copy> OG_CTX_BLIND=<blind.json> OG_CTX_SPLIT=dev|heldout|all [OG_CTX_EMB=ollama] [OG_CTX_OPTS='{"ranker":"v2"}']
 *            [OG_CTX_ROWS_OUT=<rows.json>] node src/context-blind.testkit.ts
 *   compare: OG_CTX_COMPARE="<base-rows.json> <cand-rows.json>" node src/context-blind.testkit.ts   (paired bootstrap, 95 % CI of cand − base)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runHeldout, type HeldRow, type Judged } from "./context-heldout.testkit.ts";
import { tokenize } from "./context-task.ts";
import { questionTerms } from "./context-rank.ts";

export type BlindRow = HeldRow & { method: string; lexHard: boolean; qlen: number };
export const METRICS = ["p5", "r10", "mrr", "hit10", "keptRecall"] as const;
export type Metric = (typeof METRICS)[number];
export const value = (r: BlindRow, m: Metric): number => (m === "hit10" ? (r.r10 > 0 ? 1 : 0) : r[m]);

const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1);

/** Seeded PRNG (mulberry32): the bootstrap is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** Percentile bootstrap CI of the mean of `x` (resampling questions). */
export function bootCI(x: number[], b = 10000, seed = 7): { mean: number; lo: number; hi: number } {
  const r = rng(seed), n = x.length;
  const means = new Float64Array(b);
  for (let i = 0; i < b; i++) { let s = 0; for (let j = 0; j < n; j++) s += x[Math.floor(r() * n)]!; means[i] = s / n; }
  means.sort();
  return { mean: mean(x), lo: means[Math.floor(0.025 * b)]!, hi: means[Math.min(b - 1, Math.floor(0.975 * b))]! };
}

/** Paired difference cand − base on the questions both ran; the interval is over questions. */
export function pairedDiff(base: BlindRow[], cand: BlindRow[], m: Metric, b = 10000, seed = 11): { n: number; base: number; cand: number; diff: number; lo: number; hi: number } {
  const bm = new Map(base.map((r) => [r.id, r]));
  const pairs = cand.filter((r) => bm.has(r.id)).map((r) => [value(bm.get(r.id)!, m), value(r, m)] as const);
  const d = pairs.map(([x, y]) => y - x);
  const ci = bootCI(d, b, seed);
  return { n: d.length, base: mean(pairs.map((p) => p[0])), cand: mean(pairs.map((p) => p[1])), diff: ci.mean, lo: ci.lo, hi: ci.hi };
}

/** Content tokens of the question that appear in NO relevant fact ≥ 2 times over: "lexically hard" when ≤ 1 of them is shared with any relevant fact. */
function flagLexHard(ledgerPath: string, qs: Judged[]): Map<string, boolean> {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const get = db.prepare("SELECT content FROM memories WHERE id = ?");
    const out = new Map<string, boolean>();
    for (const q of qs) {
      const qt = new Set(questionTerms(tokenize(q.q)));
      let best = 0;
      for (const ref of q.relevant) {
        const row = get.get(Number(ref.slice(2))) as { content: string } | undefined;
        if (!row) continue;
        const ft = new Set(tokenize(row.content));
        let shared = 0;
        for (const w of qt) if (ft.has(w)) shared++;
        best = Math.max(best, shared);
      }
      out.set(q.id, best <= 1);
    }
    return out;
  } finally { db.close(); }
}

const fmt = (x: number): string => x.toFixed(3);
export function table(name: string, rows: BlindRow[]): string {
  const ms = rows.flatMap((r) => r.ms);
  const s = [...ms].sort((a, b) => a - b);
  const ci = (m: Metric): string => { const c = bootCI(rows.map((r) => value(r, m)), 4000); return `${fmt(c.mean)} [${fmt(c.lo)}, ${fmt(c.hi)}]`; };
  const ceil = mean(rows.map((r) => Math.min(r.nRel, 5) / 5));
  return `| ${name} | ${rows.length} | ${ci("p5")} | ${fmt(ceil)} | ${ci("r10")} | ${ci("mrr")} | ${fmt(mean(rows.map((r) => value(r, "hit10"))))} | ${fmt(mean(rows.map((r) => r.keptRecall)))} | ${Math.round(s[Math.floor(s.length / 2)] ?? 0)} / ${Math.round(s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] ?? 0)} |`;
}
export const HEADER = "| set | n | P@5 [95% CI] | P@5 ceiling | R@10 [95% CI] | MRR [95% CI] | hit@10 | kept-recall | p50/p95 ms |\n|---|---|---|---|---|---|---|---|---|";

if (process.argv[1]?.endsWith("context-blind.testkit.ts")) {
  if (process.env.OG_CTX_COMPARE) {
    const [a, b] = process.env.OG_CTX_COMPARE.split(/\s+/);
    const base = JSON.parse(readFileSync(a!, "utf8")) as BlindRow[], cand = JSON.parse(readFileSync(b!, "utf8")) as BlindRow[];
    const subsets: Array<[string, (r: BlindRow) => boolean]> = [["all", () => true], ["intent", (r) => r.method === "intent"], ["prompt", (r) => r.method === "prompt"], ["lexically hard", (r) => r.lexHard]];
    console.log("| subset | metric | n | base | cand | diff | 95% CI |\n|---|---|---|---|---|---|---|");
    for (const [name, f] of subsets) for (const m of METRICS) {
      const d = pairedDiff(base.filter(f), cand.filter(f), m);
      console.log(`| ${name} | ${m} | ${d.n} | ${fmt(d.base)} | ${fmt(d.cand)} | ${d.diff >= 0 ? "+" : ""}${fmt(d.diff)} | [${fmt(d.lo)}, ${fmt(d.hi)}]${d.lo > 0 ? " **>0**" : d.hi < 0 ? " **<0**" : ""} |`);
    }
  } else {
    const ledger = process.env.OG_CTX_EVAL_LEDGER, file = process.env.OG_CTX_BLIND;
    if (!ledger || !file) { console.error("set OG_CTX_EVAL_LEDGER and OG_CTX_BLIND"); process.exit(2); }
    const split = process.env.OG_CTX_SPLIT ?? "dev";
    const all = (JSON.parse(readFileSync(file, "utf8")) as Array<Judged & { method: string }>).filter((j) => j.relevant.length > 0 && (split === "all" || j.split === split));
    const lim = process.env.OG_CTX_LIMIT ? all.slice(0, Number(process.env.OG_CTX_LIMIT)) : all;
    const hard = flagLexHard(ledger, lim);
    const raw = await runHeldout(ledger, lim, { reps: Number(process.env.OG_CTX_REPS ?? 1), extra: (process.env.OG_CTX_OPTS ? JSON.parse(process.env.OG_CTX_OPTS) : {}) as never });
    const rows: BlindRow[] = raw.map((r, i) => ({ ...r, method: lim[i]!.method, lexHard: hard.get(r.id) ?? false, qlen: lim[i]!.q.length }));
    if (process.env.OG_CTX_ROWS_OUT) writeFileSync(process.env.OG_CTX_ROWS_OUT, JSON.stringify(rows));
    const down = raw.filter((r) => r.embDown).length;
    if (process.env.OG_CTX_EMB && down) { console.error(`ABORT: embeddings did not answer for ${down}/${raw.length} questions; numbers are words only`); process.exit(3); }
    console.log(`split ${split} opts ${process.env.OG_CTX_OPTS ?? "{}"} emb ${process.env.OG_CTX_EMB ?? "off"}`);
    console.log(HEADER);
    console.log(table("all", rows));
    console.log(table("intent", rows.filter((r) => r.method === "intent")));
    console.log(table("prompt", rows.filter((r) => r.method === "prompt")));
    console.log(table("lexically hard", rows.filter((r) => r.lexHard)));
  }
}
