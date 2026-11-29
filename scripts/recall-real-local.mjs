#!/usr/bin/env node
/**
 * Read-only metrics of local-embedding hybrid recall on a COPY of a real ledger. Prints counts only, never fact text.
 *   node scripts/recall-real-local.mjs --ledger copy/ledger.db --model Xenova/paraphrase-multilingual-MiniLM-L12-v2 --sample 2000
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../src/ledger.ts";
import { MemoryStore } from "../src/memory.ts";
import { recallPool, words } from "../src/recall.ts";
import { semanticNeighbours, fuse } from "../src/recall-hybrid.ts";
import { unit } from "../src/embed.ts";
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const here = dirname(fileURLToPath(import.meta.url));
const model = arg("model", "Xenova/paraphrase-multilingual-MiniLM-L12-v2");
const N = +arg("sample", "2000");
const floors = arg("floors", "0.4,0.46,0.52,0.58").split(",").map(Number);
let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const ledger = new Ledger(arg("ledger"));
const store = new MemoryStore(ledger);
const events = ledger.scanAll();
const all = store.current(undefined);
const sample = [...all].sort(() => rnd() - 0.5).slice(0, N);
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { opengateHome } from "../src/ledger.ts";
const runtime = join(arg("runtime", join(opengateHome(), "embed-runtime")), "package.json"); // see `opengate embed --local`
const { pipeline, env } = await import(pathToFileURL(createRequire(runtime).resolve("@huggingface/transformers")).href);
env.cacheDir = arg("cache", join(here, "../.cache/hf"));
const pipe = await pipeline("feature-extraction", model, { dtype: "q8" });
const e5 = /e5/i.test(model); const pre = (k, s) => e5 ? `${k === "query" ? "query" : "passage"}: ${s}` : s;
async function emb(kind, texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 16) {
    const b = texts.slice(i, i + 16);
    const o = await pipe(b.map((s) => pre(kind, s.slice(0, 1000))), { pooling: "mean", normalize: true });
    const d = o.dims[1]; b.forEach((_, j) => out.push(unit(o.data.slice(j * d, (j + 1) * d))));
  }
  return out;
}
let t = performance.now();
const dvecs = await emb("document", sample.map((m) => m.content));
const embedMsPerFact = (performance.now() - t) / sample.length;
const dv = new Map(sample.map((m, i) => [m.id, dvecs[i]]));
// A) token-subset queries from sampled facts
const toks = (s) => [...new Set((s.toLowerCase().match(/[a-zçğıöşü]{4,}/g) ?? []))];
const targets = sample.filter((m) => toks(m.content).length >= 5).slice(0, +arg("targets", "200"));
const aq = targets.map((m) => { const tk = toks(m.content); const pick = []; while (pick.length < 3) { const w = tk[Math.floor(rnd() * tk.length)]; if (!pick.includes(w)) pick.push(w); } return pick.join(" "); });
// B) off-topic
const off = ["best chocolate cake recipe","istanbul'da bu hafta hava durumu","how to train for a marathon","en iyi film önerileri","tomorrow's football match score","kedi maması tavsiyesi","how to meditate for beginners","tatil için ucuz uçak bileti","explain quantum entanglement","ev kredisi faiz oranları","guitar chord progressions for beginners","ankara'dan izmir'e otobüs saati","how do vaccines work","yumurta nasıl haşlanır","best way to learn spanish","what is the capital of australia","sourdough starter feeding schedule","masaj yağı nasıl yapılır",
 "upgrade the docker base image to alpine 3.20","kubernetes ingress timeout configuration","translate the landing page copy to german","stripe webhook signature verification failing","react useEffect cleanup memory leak","faturalandırma sayfasındaki yazım hatasını düzelt"];
t = performance.now(); const aqv = await emb("query", aq); const offv = await emb("query", off); const qMs = (performance.now() - t) / (aq.length + off.length);
import { writeTimeline } from "../src/provenance.ts";
const writes = writeTimeline(events);
const minF = Math.min(...floors);
const cache = new Map(); // query -> { lex, near } computed once; floors only filter
const prep = (query, qv) => {
  if (!cache.has(query)) {
    const lex = recallPool(store, events, query, { writes });
    cache.set(query, { lex, near: semanticNeighbours(sample, dv, qv, events, { writes }, minF) });
  }
  return cache.get(query);
};
const run = (query, qv, floor) => {
  const { lex, near } = prep(query, qv);
  if (floor === null) return lex.slice(0, 5).map((r) => r.id);
  const nn = near.filter((n) => n.sim >= floor);
  if (arg("fusion", "rrf") === "append") { // lexical order kept; semantic-only neighbours follow
    const ids = lex.map((r) => r.id); for (const n of nn) if (!ids.includes(n.m.id)) ids.push(n.m.id);
    return ids.slice(0, 5);
  }
  return fuse(lex, nn).slice(0, 5).map((r) => r.id);
};
const rank = (ids, id) => { const i = ids.indexOf(id); return i < 0 ? null : i + 1; };
const stat = (ranks) => { const n = ranks.length; return { n, at1: ranks.filter((r) => r === 1).length, at3: ranks.filter((r) => r && r <= 3).length, at5: ranks.filter((r) => r).length, mrr: +(ranks.reduce((s, r) => s + (r ? 1 / r : 0), 0) / n).toFixed(3) }; };
const out = { model, brainFacts: all.length, sample: sample.length, embedMsPerFact: +embedMsPerFact.toFixed(1), msPerQuery: +qMs.toFixed(1), tokenQueries: aq.length, offTopic: off.length };
const wo = aq.map((q, i) => rank(run(q, aqv[i], null), targets[i].id));
out.wordsOnly = { target: stat(wo), offTopicAnswered: off.filter((q, i) => run(q, offv[i], null).length).length };
out.hybrid = {};
for (const f of floors) {
  const h = aq.map((q, i) => rank(run(q, aqv[i], f), targets[i].id));
  const semOnly = aq.reduce((s, q, i) => { const { lex, near } = prep(q, aqv[i]); const L = new Set(lex.map((r) => r.id)); return s + near.filter((n) => n.sim >= f && !L.has(n.m.id)).length; }, 0);
  out.hybrid[f] = { target: stat(h), offTopicAnswered: off.filter((q, i) => run(q, offv[i], f).length).length, offTopicAnsweredBySemanticOnly: off.filter((q, i) => prep(q, offv[i]).near.some((n) => n.sim >= f)).length, semanticOnlyExtrasPerQuery: +(semOnly / aq.length).toFixed(2) };
}
if (process.argv.includes("--which")) for (const f of floors) console.log(f, "semantic-only off-topic:", off.filter((q, i) => prep(q, offv[i]).near.some((n) => n.sim >= f)).join(" | "), "; words-only answered:", off.filter((q, i) => prep(q, offv[i]).lex.length).join(" | "));
console.log(JSON.stringify(out, null, 1));
