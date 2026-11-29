#!/usr/bin/env node
/**
 * Recall benchmark: words-only vs hybrid with a LOCAL transformers.js model (no Ollama).
 *   node scripts/recall-bench-local.mjs --model Xenova/multilingual-e5-small [--dtype q8] [--floors 0.8,0.85]
 * Needs @huggingface/transformers resolvable (see docs). Model cache: $OPENGATE_MODEL_CACHE or ./.cache/hf
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadQueries, loadTasks, runBench, formatReport } from "../src/recall-bench.testkit.ts";
import { semanticNeighbours, fuse } from "../src/recall-hybrid.ts";
import { recallPool } from "../src/recall.ts";
import { unit } from "../src/embed.ts";

const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const model = arg("model", "Xenova/multilingual-e5-small");
const dtype = arg("dtype", "q8");
const floors = arg("floors", "0.5,0.6,0.7,0.75,0.8,0.85,0.9").split(",").map(Number);
const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "../docs/tests/ablation");
const q = loadQueries(join(dir, arg("queries", "recall-queries.json")));
const tasks = loadTasks(join(dir, "tasks"));
const cache = arg("cache", process.env.OPENGATE_MODEL_CACHE ?? join(here, "../.cache/hf"));
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { opengateHome } from "../src/ledger.ts";
const runtime = join(arg("runtime", join(opengateHome(), "embed-runtime")), "package.json"); // see `opengate embed --local`
const { pipeline, env } = await import(pathToFileURL(createRequire(runtime).resolve("@huggingface/transformers")).href);
env.cacheDir = cache; // downloads (first run only) land here; point it at a scratch dir
let t = performance.now();
const pipe = await pipeline("feature-extraction", model, { dtype });
const loadMs = Math.round(performance.now() - t);
const e5 = /e5/i.test(model);
const pre = (kind, s) => e5 ? `${kind === "query" ? "query" : "passage"}: ${s}` : s;
const vecs = { query: new Map(), document: new Map() };
async function embed(kind, texts) {
  const todo = [...new Set(texts)].filter((s) => !vecs[kind].has(s));
  for (let i = 0; i < todo.length; i += 16) {
    const b = todo.slice(i, i + 16);
    const o = await pipe(b.map((s) => pre(kind, s)), { pooling: "mean", normalize: true });
    const d = o.dims[1];
    b.forEach((s, j) => vecs[kind].set(s, unit(o.data.slice(j * d, (j + 1) * d))));
  }
  return todo.length;
}
const facts = tasks.flatMap((k) => k.brain.facts.map((f) => f.content));
const queries = [...tasks.map((k) => k.prompt), ...Object.values(q.keyword), ...q.distractors];
t = performance.now(); const nf = await embed("document", facts); const factMs = performance.now() - t;
t = performance.now(); const nq = await embed("query", queries); const qMs = performance.now() - t;
console.log(JSON.stringify({ model, dtype, loadMs, rssMB: Math.round(process.memoryUsage().rss / 1e6), facts: nf, msPerFact: +(factMs / nf).toFixed(1), queries: nq, msPerQuery: +(qMs / nq).toFixed(1) }));

console.log("== words-only =="); console.log(formatReport(runBench(join(dir, "tasks"), q))); if (process.argv.includes("--wordsonly")) process.exit(0);
console.log(formatReport(runBench(join(dir, "tasks"), q)));
for (const floor of floors) {
  const retr = (store, events, query, scope) => {
    const opts = { cwd: scope };
    const lexical = recallPool(store, events, query, opts);
    const qv = vecs.query.get(query);
    const cur = store.current(undefined);
    const dv = new Map(cur.map((m) => [m.id, vecs.document.get(m.content)]).filter(([, v]) => v));
    const near = qv ? semanticNeighbours(cur, dv, qv, events, opts, floor) : [];
    if (arg("fusion", "rrf") === "append") { const ids = lexical.map((r) => r.id); for (const n of near) if (!ids.includes(n.m.id)) ids.push(n.m.id); return ids.slice(0, 5); }
    return fuse(lexical, near).slice(0, 5).map((r) => r.id);
  };
  console.log(`== hybrid floor ${floor} ==`);
  console.log(formatReport(runBench(join(dir, "tasks"), q, retr)));
}
