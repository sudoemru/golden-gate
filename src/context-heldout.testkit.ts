/**
 * Held-out evaluation of `context --task` with HUMAN relevance judgements, not a keyword oracle.
 *
 * Questions are natural-language and avoid the answer's own words; the relevant items of each question were found by pooling
 * (the top of several independent rankers: plain BM25, prefix-stem BM25, character-trigram tf-idf, the compiler of the day), reading
 * every pooled item and marking the ones that state part of the answer. The dataset holds private ledger text, so it is NOT in the
 * repo: `OG_CTX_JUDGED=<judged.json>` (`[{id, q, split: "dev"|"heldout", relevant: ["m#12", "n#3", ...]}]`) and a COPY of the ledger.
 * Design decisions were made on the `dev` split only; `heldout` is for the before/after table.
 */
import { readFileSync } from "node:fs";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { compileTaskContext, type TaskContextOptions } from "./context-task.ts";
import { EVAL_SCOPE } from "./context-eval.testkit.ts";
import { factSimilarity } from "./context-semantic.ts";
import { ollamaEmbedder, sanitizeEmbed } from "./embed.ts";

export type Judged = { id: string; q: string; split: "dev" | "heldout"; relevant: string[] };
export type HeldRow = { id: string; split: string; nRel: number; p5: number; r10: number; mrr: number; keptRecall: number; ms: number[]; top10: string[]; kept: number; embDown?: boolean };
export type HeldSummary = { n: number; p5: number; p5Ceiling: number; r10: number; mrr: number; keptRecall: number; p50: number; p95: number };

export const loadJudged = (path: string): Judged[] => (JSON.parse(readFileSync(path, "utf8")) as Judged[]).filter((j) => j.relevant.length > 0);

export async function runHeldout(ledgerPath: string, judged: Judged[], opts: { budget?: number; reps?: number; extra?: Partial<TaskContextOptions> } = {}): Promise<HeldRow[]> {
  const ledger = new Ledger(ledgerPath);
  try {
    const deps = { store: new MemoryStore(ledger), tasks: new TaskStore(ledger), goals: new GoalStore(ledger), ledger, db: ledger.database };
    const rows: HeldRow[] = [];
    for (const j of judged) {
      const rel = new Set(j.relevant);
      const ms: number[] = [];
      let ranked: string[] = [];
      let embDown = false;
      for (let k = 0; k < (opts.reps ?? 1); k++) {
        const t0 = performance.now();
        const emb = process.env.OG_CTX_EMB === "ollama" ? ollamaEmbedder(sanitizeEmbed({ provider: "ollama", timeoutMs: 15000 })!) : undefined;
        const out = await compileTaskContext(deps, { scope: EVAL_SCOPE, task: j.q, budget: opts.budget ?? 1500, ...(emb ? { semanticFacts: async (t: string) => { for (let k = 0; k < 4; k++) { const m = await factSimilarity(ledger, emb, t); if (m) return m; } return null; } } : {}), ...opts.extra });
        ms.push(performance.now() - t0);
        ranked = out.report.ranked;
        embDown = !!out.report.embeddingsDown;
      }
      const top5 = ranked.slice(0, 5), top10 = ranked.slice(0, 10);
      const first = ranked.findIndex((r) => rel.has(r));
      rows.push({
        id: j.id, split: j.split, nRel: rel.size,
        p5: top5.filter((r) => rel.has(r)).length / 5,
        r10: top10.filter((r) => rel.has(r)).length / rel.size,
        mrr: first < 0 ? 0 : 1 / (first + 1),
        keptRecall: ranked.filter((r) => rel.has(r)).length / rel.size,
        ms, top10, kept: ranked.length, ...(embDown ? { embDown } : {}),
      });
    }
    return rows;
  } finally {
    ledger.close();
  }
}

const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const pct = (a: number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] ?? 0; };

export function summarize(rows: HeldRow[]): HeldSummary {
  const all = rows.flatMap((r) => r.ms);
  return {
    n: rows.length, p5: mean(rows.map((r) => r.p5)), p5Ceiling: mean(rows.map((r) => Math.min(r.nRel, 5) / 5)),
    r10: mean(rows.map((r) => r.r10)), mrr: mean(rows.map((r) => r.mrr)), keptRecall: mean(rows.map((r) => r.keptRecall)),
    p50: pct(all, 0.5), p95: pct(all, 0.95),
  };
}

/** Items shown in a top-10 that no judgement covers: judge them (blind to the ranker) before trusting the numbers. */
export function unjudged(rows: HeldRow[], judged: Judged[], seen: Set<string>): Array<{ id: string; ref: string }> {
  const out: Array<{ id: string; ref: string }> = [];
  for (const r of rows) for (const ref of r.top10) if (!seen.has(`${r.id}:${ref}`)) out.push({ id: r.id, ref });
  void judged;
  return out;
}
