#!/usr/bin/env node
/**
 * Held-out recall evaluation across recall modes (src/recall-eval-run.testkit.ts). Offline, no model call.
 *   node scripts/recall-eval.mjs [--split heldout|dev] [--mode lexical,hybrid-trigram] [--json out.json] [--ollama [--model bge-m3]]
 * --ollama adds the real-embedding hybrid modes (needs a local Ollama with the model; skipped, never faked, when absent).
 * Tune on --split dev. Report --split heldout (the default). Latency is wall-clock on this host, indicative only.
 */
import { writeFileSync } from "node:fs";
import { evaluate, loadEval, modes, ollamaModes, seedBrain } from "../src/recall-eval-run.testkit.ts";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const split = arg("split", "heldout");
const want = arg("mode", "").split(",").filter(Boolean);
const data = loadEval();
const brain = seedBrain(data.facts);
const reports = [];
try {
  const all = [...modes(), ...(process.argv.includes("--ollama") ? await ollamaModes(arg("model", "bge-m3")) : [])];
  for (const m of all) {
    if (want.length && !want.includes(m.name)) continue;
    reports.push(await evaluate(m, brain, data[split]));
  }
} finally { brain.close(); }

const f = (x) => x.toFixed(3);
const fams = [...new Set(data[split].map((q) => q.family))];
console.log(`split=${split}  facts=${data.facts.length}  queries=${data[split].length}`);
for (const r of reports) {
  console.log(`\n## ${r.mode} — ${r.note}`);
  if (r.skipped) { console.log(`SKIPPED: ${r.skipped}`); continue; }
  console.log("family        n   nDCG@5  Recall@5  MRR    hit@1  wrongTop1  staleAbove  p50ms  p95ms");
  for (const fam of fams) {
    const x = r.byFamily[fam];
    if (fam === "unrelated") console.log(`${fam.padEnd(12)} ${String(x.n).padStart(3)}  wrong-answer rate ${f(x.falseAnswer)} (returned something for an unanswerable query)  p50 ${x.p50.toFixed(1)} p95 ${x.p95.toFixed(1)}`);
    else console.log(`${fam.padEnd(12)} ${String(x.n).padStart(3)}  ${f(x.ndcg5)}   ${f(x.recall5)}    ${f(x.mrr)}  ${f(x.hit1)}  ${f(x.wrongTop1)}      ${f(x.staleAbove)}       ${x.p50.toFixed(1).padStart(5)}  ${x.p95.toFixed(1).padStart(5)}`);
  }
  const a = r.answerable;
  console.log(`ALL answerable ${String(a.n).padStart(3)}  ${f(a.ndcg5)}   ${f(a.recall5)}    ${f(a.mrr)}  ${f(a.hit1)}  ${f(a.wrongTop1)}      ${f(a.staleAbove)}       ${a.p50.toFixed(1).padStart(5)}  ${a.p95.toFixed(1).padStart(5)}`);
}
const out = arg("json");
if (out) { writeFileSync(out, JSON.stringify(reports.map(({ results, ...r }) => ({ ...r, misses: results.filter((x) => x.family !== "unrelated" && x.recall === 0).map((x) => x.id) })), null, 1) + "\n"); }
