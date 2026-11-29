#!/usr/bin/env node
/**
 * Does meaning help recall, and at what similarity is a neighbour an answer?
 *
 *   node scripts/recall-battery.mjs --db <COPY of ledger.db> [--model nomic-embed-text] [--candidates] [--json]
 *
 * Run it against a COPY of the brain: it writes embeddings into the database it
 * is given, and refuses the real ~/.opengate/ledger.db. Local model only — the
 * brain's facts never leave the machine.
 *
 * The questions (recall-battery.json) were written against the operator's brain
 * of 24.09.2026: 40+ answerable ones (a third in Turkish, the known weakness)
 * with every fact that answers them, and unanswerable ones that must come back
 * empty. Expected ids were judged by pooling: for each question the top lexical
 * and top semantic candidates were read, and every one that answers it was
 * marked — the same judgement applied to both systems' output.
 *
 * Reports hit@3 lexical-only vs hybrid, p50/p95 latency of each, and a floor
 * sweep: for each candidate floor (SEMANTIC_FLOORS), hybrid hit@3 and how many
 * unanswerable questions returned something.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { EmbeddingStore, embedMissing, ollamaEmbedder, sanitizeEmbed, cosine } from "../src/embed.ts";
import { Ledger } from "../src/ledger.ts";
import { MemoryStore } from "../src/memory.ts";
import { fitBudget, recallPool } from "../src/recall.ts";
import { floorFor, hybridPool, recallPoolMaybeHybrid } from "../src/recall-hybrid.ts";
import { RuleStore } from "../src/rules.ts";

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined; };
const has = (n) => process.argv.includes(`--${n}`);
const db = arg("db");
if (!db) { console.error("usage: --db <copy of ledger.db>"); process.exit(2); }
if (resolve(db) === resolve(join(homedir(), ".opengate", "ledger.db"))) {
  console.error("refusing the real ledger — copy it first"); process.exit(2);
}
const battery = JSON.parse(readFileSync(new URL("./recall-battery.json", import.meta.url), "utf8"));

const ledger = new Ledger(db);
const store = new MemoryStore(ledger);
const emb = new EmbeddingStore(ledger);
const embedder0 = ollamaEmbedder(sanitizeEmbed({ provider: "ollama", model: arg("model") ?? "nomic-embed-text", timeoutMs: 10000 }));
const facts = store.current();
const golden = new RuleStore(ledger).goldenIds();
const sources = facts.flatMap((m) => m.sourceEventIds);
const events = [...ledger.writeEvents(), ...ledger.getMany(sources)];

const t0 = performance.now();
const run = await embedMissing(emb, embedder0, facts, Infinity, 32);
console.error(`embedded ${run.embedded} (failed ${run.failed}) of ${facts.length} facts in ${Math.round(performance.now() - t0)} ms`);
if (run.failed) process.exit(1);
// Warm the model so the first question does not pay the load.
await embedder0.embed(["warm up"], "query");

const cwdOf = (q) => q.cwd ? q.cwd.replace(/^~/, homedir()) : undefined;
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
const vectors = emb.vectors(embedder0.model, facts);

if (has("candidates")) {
  const byId = new Map(facts.map((m) => [m.id, m]));
  for (const q of [...battery.questions, ...battery.negatives]) {
    const opts = { golden, cwd: cwdOf(q) };
    const lex = recallPool(store, events, q.q, opts).slice(0, 8).map((r) => r.id);
    const [qv] = await embedder0.embed([q.q], "query");
    const sem = facts.map((m) => ({ id: m.id, s: vectors.has(m.id) ? cosine(qv, vectors.get(m.id)) : -1 }))
      .sort((a, b) => b.s - a.s).slice(0, 8);
    console.log(`\n## ${q.q}   expect=${JSON.stringify(q.expect ?? [])}`);
    for (const id of new Set([...lex, ...sem.map((x) => x.id)])) {
      const s = sem.find((x) => x.id === id)?.s;
      console.log(`  ${id}\t${lex.includes(id) ? "L" : " "}${s !== undefined ? `S${s.toFixed(3)}` : "      "}\t${byId.get(id).content.slice(0, 150)}`);
    }
  }
  ledger.close();
  process.exit(0);
}

// One query embedding per question, reused across the floor sweep; timed once.
const qvec = new Map();
const qms = new Map();
const cached = {
  model: embedder0.model,
  async embed(texts, kind) {
    if (kind !== "query") return embedder0.embed(texts, kind);
    const out = [];
    for (const t of texts) {
      if (!qvec.has(t)) { const s = performance.now(); qvec.set(t, (await embedder0.embed([t], "query"))[0]); qms.set(t, performance.now() - s); }
      out.push(qvec.get(t));
    }
    return out;
  },
};

async function evaluate(floor, timed) {
  const rows = [];
  for (const q of [...battery.questions, ...battery.negatives]) {
    const opts = { golden, cwd: cwdOf(q) };
    let s = performance.now();
    const lexPool = recallPool(store, events, q.q, opts);
    const lex = fitBudget(lexPool);
    const lexMs = performance.now() - s;
    // Hybrid latency includes the lexical pool it fuses with, and the real query-embedding call.
    s = performance.now();
    // The timed pass goes through the same entry point the CLI and MCP use (query dispatched before the lexical pass).
    const h = timed
      ? await recallPoolMaybeHybrid({ store, events, query: q.q, opts, facts }, { embedder: embedder0, embeddings: emb, floor })
      : await hybridPool({ store, embeddings: emb, embedder: cached, events, query: q.q, opts, lexical: recallPool(store, events, q.q, opts), facts, floor });
    const hyb = fitBudget(h.pool);
    const hybMs = performance.now() - s;
    const exp = new Set(q.expect ?? []);
    const hit = (xs) => xs.slice(0, 3).some((r) => exp.has(r.id));
    rows.push({ q: q.q, lang: q.lang, negative: !q.expect, lexHit: hit(lex), hybHit: hit(hyb), lexN: lex.length, hybN: hyb.length, lexMs, hybMs, via: hyb.slice(0, 3).map((r) => `${r.id}:${r.via}`) });
  }
  return rows;
}

const summary = (rows) => {
  const pos = rows.filter((r) => !r.negative);
  const neg = rows.filter((r) => r.negative);
  const tr = pos.filter((r) => r.lang === "tr");
  const n = (xs, k) => xs.filter((r) => r[k]).length;
  return {
    questions: pos.length, turkish: tr.length, negatives: neg.length,
    lexHit3: n(pos, "lexHit"), hybHit3: n(pos, "hybHit"),
    lexHit3Tr: n(tr, "lexHit"), hybHit3Tr: n(tr, "hybHit"),
    negLexReturned: neg.filter((r) => r.lexN > 0).length, negHybReturned: neg.filter((r) => r.hybN > 0).length,
  };
};

const sweep = [];
for (let i = 0; i <= 20; i++) {
  const f = Math.round((0.4 + i * 0.02) * 100) / 100;
  sweep.push({ floor: f, ...summary(await evaluate(f, false)) });
}
// Timed pass at the shipped floor: every hybrid call makes its own query-embedding request.
const shipped = Number(arg("floor") ?? floorFor(embedder0.model));
const timed = await evaluate(shipped, true);
const lat = {
  lexP50: pct(timed.map((r) => r.lexMs), 0.5), lexP95: pct(timed.map((r) => r.lexMs), 0.95),
  hybP50: pct(timed.map((r) => r.hybMs), 0.5), hybP95: pct(timed.map((r) => r.hybMs), 0.95),
  embedQueryP50: pct([...qms.values()], 0.5), embedQueryP95: pct([...qms.values()], 0.95),
};
const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 10) / 10 : v]));
const out = { facts: facts.length, model: embedder0.model, floor: shipped, atFloor: summary(timed), latencyMs: round(lat), sweep, rows: has("json") ? timed : undefined };
if (has("json")) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`facts ${out.facts}, model ${out.model}, floor ${out.floor}`);
  console.log(JSON.stringify(out.atFloor));
  console.log(JSON.stringify(out.latencyMs));
  console.log("floor  hit@3 lex/hyb (tr lex/hyb)  negatives returning lex/hyb");
  for (const s of sweep) console.log(`${s.floor.toFixed(2)}   ${s.lexHit3}/${s.hybHit3} of ${s.questions} (${s.lexHit3Tr}/${s.hybHit3Tr} of ${s.turkish})   ${s.negLexReturned}/${s.negHybReturned} of ${s.negatives}`);
  for (const r of timed) if (r.lexHit !== r.hybHit || (r.negative && r.hybN)) console.log(`  ${r.negative ? "NEG" : r.hybHit ? "+" : "-"} [${r.lang}] ${r.q}  → ${r.via.join(" ")}`);
}
ledger.close();
