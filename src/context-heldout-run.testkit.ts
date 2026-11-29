/**
 * `OG_CTX_EVAL_LEDGER=<ledger copy> OG_CTX_JUDGED=<judged.json> [OG_CTX_RANKER=v1|v2] [OG_CTX_REPS=3] node src/context-heldout-run.testkit.ts`
 * prints the held-out table (dev / heldout / dense subset = questions with >= 5 relevant items, where P@5 can reach 1).
 */
import { loadJudged, runHeldout, summarize, type HeldRow } from "./context-heldout.testkit.ts";

const ledger = process.env.OG_CTX_EVAL_LEDGER, file = process.env.OG_CTX_JUDGED;
if (!ledger || !file) { console.error("set OG_CTX_EVAL_LEDGER and OG_CTX_JUDGED"); process.exit(2); }
const ranker = process.env.OG_CTX_RANKER;
const judged = loadJudged(file).filter((j) => process.env.OG_CTX_DEVONLY !== "1" || j.split === "dev");
const rows = await runHeldout(ledger, judged, { reps: Number(process.env.OG_CTX_REPS ?? 1), extra: { ...(ranker ? { ranker } : {}), ...(process.env.OG_CTX_OPTS ? JSON.parse(process.env.OG_CTX_OPTS) : {}) } as never });
const line = (name: string, rs: HeldRow[]): string => {
  const s = summarize(rs);
  return `| ${name} | ${s.n} | ${s.p5.toFixed(3)} | ${s.p5Ceiling.toFixed(3)} | ${s.r10.toFixed(3)} | ${s.mrr.toFixed(3)} | ${s.keptRecall.toFixed(3)} | ${Math.round(s.p50)} | ${Math.round(s.p95)} |`;
};
console.log(`ranker ${ranker ?? "default"}`);
console.log("| set | n | P@5 | P@5 ceiling | R@10 | MRR | kept-recall | p50 ms | p95 ms |\n|---|---|---|---|---|---|---|---|---|");
console.log(line("dev", rows.filter((r) => r.split === "dev")));
console.log(line("heldout", rows.filter((r) => r.split === "heldout")));
console.log(line("heldout dense (>=5 rel)", rows.filter((r) => r.split === "heldout" && r.nRel >= 5)));
console.log(line("all", rows));
if (process.env.OG_CTX_PERQ) for (const r of rows) console.log(`${r.id} ${r.split} nrel=${r.nRel} p5=${r.p5.toFixed(1)} r10=${r.r10.toFixed(2)} mrr=${r.mrr.toFixed(2)} kept=${r.kept} top10=${r.top10.join(" ")}`);
