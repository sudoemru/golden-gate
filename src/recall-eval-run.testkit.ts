/**
 * Runs the held-out recall evaluation (src/recall-eval.testkit.ts) against the recall modes.
 * Offline: no model call. A mode that needs a runtime this host lacks is reported SKIPPED, never faked.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EmbeddingStore, ollamaEmbedder, sanitizeEmbed, unit, type Embedder } from "./embed.ts";
import { localRuntimePresent, localModelPresent } from "./embed-local.ts";
import { supersedeFact } from "./fact-ops.ts";
import { rmTree } from "./fs.testkit.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { fitBudget, recallPool, type RecallOptions } from "./recall.ts";
import { floorFor, hybridPool, type Fusion } from "./recall-hybrid.ts";
import { EVAL_SCOPE, NEGATIVE_FAMILY, type EvalFact, type EvalQuery } from "./recall-eval.testkit.ts";

export const EVAL_DIR = fileURLToPath(new URL("../scripts/recall-eval", import.meta.url));
export type EvalFiles = { facts: EvalFact[]; dev: EvalQuery[]; heldout: EvalQuery[] };

export function loadEval(dir = EVAL_DIR): EvalFiles {
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, unknown>;
  const qs = (b: Record<string, unknown>): EvalQuery[] => [...(b.questions as EvalQuery[]), ...(b.negatives as EvalQuery[])];
  return { facts: read("ledger.json").facts as EvalFact[], dev: qs(read("dev.json")), heldout: qs(read("heldout.json")) };
}

export type Brain = { ledger: Ledger; store: MemoryStore; events: ReturnType<Ledger["scanAll"]>; idOf: Map<string, number>; keyOf: Map<number, string>; superseded: Set<number>; close(): void };

/** The ledger, built through the real write paths (MemoryStore.add, supersedeFact) so a retired fact has a receipt. */
export function seedBrain(facts: EvalFact[]): Brain {
  const root = mkdtempSync(join(tmpdir(), "og-recall-eval-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  const store = new MemoryStore(ledger);
  const seed = ledger.append({ agent: "recall-eval", sessionId: "seed", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "recall-eval seed" } }, cwd: EVAL_SCOPE });
  const idOf = new Map<string, number>();
  for (const f of facts) idOf.set(f.key, store.add({ kind: f.kind, content: f.content, scope: EVAL_SCOPE, confidence: 0.9, sourceEventIds: [seed.id] }).id);
  const superseded = new Set<number>();
  for (const f of facts) {
    if (!f.supersededBy) continue;
    const r = supersedeFact(ledger, store, idOf.get(f.key)!, idOf.get(f.supersededBy)!, { agent: "recall-eval", sessionId: "seed", cwd: EVAL_SCOPE, because: "synthetic supersession" });
    if (!r.ok) throw new Error(r.why);
    superseded.add(idOf.get(f.key)!);
  }
  return { ledger, store, events: ledger.scanAll(), idOf, keyOf: new Map([...idOf].map(([k, v]) => [v, k])), superseded, close: () => { ledger.close(); rmTree(root); } };
}

export type Retriever = (q: string) => number[] | Promise<number[]>;
export type Mode = { name: string; note: string; skip?: string; make(b: Brain): Retriever };

/**
 * Character-trigram hashing embedder: deterministic, offline, NOT a semantic model. It is the stand-in that lets the
 * hybrid (words + vectors, RRF) path run on a host without a runtime, and it knows spelling, not meaning.
 */
export function trigramEmbedder(dim = 512): Embedder {
  const vec = (t: string): Float32Array => {
    const v = new Float32Array(dim);
    const s = ` ${t.toLowerCase()} `;
    for (let i = 0; i + 3 <= s.length; i++) {
      let h = 2166136261;
      for (const ch of s.slice(i, i + 3)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
      v[h % dim]! += 1;
    }
    return unit(v);
  };
  return { model: "trigram-hash-512", embed: async (texts) => texts.map(vec) };
}

const ids = (xs: Array<{ id: number }>): number[] => xs.map((r) => r.id);

export function modes(opts: { extra?: Record<string, Partial<RecallOptions>> } = {}): Mode[] {
  const lex = (o: RecallOptions): Mode["make"] => (b) => (q) => ids(fitBudget(recallPool(b.store, b.events, q, { cwd: EVAL_SCOPE, ...o })));
  const out: Mode[] = [
    { name: "lexical", note: "shipped recall(): words only, retired facts hidden", make: lex({}) },
    { name: "lexical-all", note: "control: retired facts searchable on every query", make: lex({ includeSuperseded: true }) },
    {
      name: "hybrid-trigram", note: "words + char-trigram vectors, RRF (stand-in embedder, floor 0.5)",
      make: (b) => {
        const embedder = trigramEmbedder(), embeddings = new EmbeddingStore(b.ledger);
        return async (q) => {
          const lexical = recallPool(b.store, b.events, q, { cwd: EVAL_SCOPE });
          const { pool } = await hybridPool({ store: b.store, embeddings, embedder, events: b.events, query: q, opts: { cwd: EVAL_SCOPE }, lexical, embedCap: 1e6, floor: 0.5 });
          return ids(fitBudget(pool));
        };
      },
    },
  ];
  const home = mkdtempSync(join(tmpdir(), "og-eval-home-"));
  const have = localRuntimePresent(home) && localModelPresent(home);
  out.push({ name: "local-minilm", note: "paraphrase-multilingual-MiniLM via transformers.js", skip: have ? undefined : "runtime/model not installed on this host (not installed on purpose: ~700 MB)", make: () => () => [] });
  return out;
}

/**
 * Words + a real embedding model (Ollama, `bge-m3` by default) — the shipped hybrid path, measured. Resolved async
 * because presence is a network probe; a host without Ollama or the model gets SKIPPED rows, never invented numbers.
 * `fusion`: "rrf" interleaves by Reciprocal Rank Fusion, "append" keeps every word hit where it was.
 */
export async function ollamaModes(model = "bge-m3", env: NodeJS.ProcessEnv = process.env): Promise<Mode[]> {
  const cfg = sanitizeEmbed({ provider: "ollama", model, timeoutMs: 60_000 })!;
  const embedder = ollamaEmbedder(cfg, env);
  let skip: string | undefined;
  try {
    const host = (env.OPENGATE_OLLAMA_HOST ?? "http://127.0.0.1:11434").replace(/\/$/, "");
    const r = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const names = ((await r.json()) as { models?: Array<{ name: string }> }).models?.map((m) => m.name) ?? [];
    if (!names.some((n) => n === model || n === `${model}:latest`)) skip = `Ollama is up but has no '${model}' (ollama pull ${model})`;
  } catch (err) { skip = `Ollama not reachable (${String((err as Error).message).slice(0, 60)})`; }
  const mk = (fusion: Fusion): Mode["make"] => (b) => {
    const embeddings = new EmbeddingStore(b.ledger);
    return async (q) => {
      const lexical = recallPool(b.store, b.events, q, { cwd: EVAL_SCOPE });
      const { pool } = await hybridPool({ store: b.store, embeddings, embedder, events: b.events, query: q, opts: { cwd: EVAL_SCOPE }, lexical, embedCap: 1e6, floor: floorFor(model), fusion });
      return ids(fitBudget(pool));
    };
  };
  return [
    { name: `hybrid-${model}-rrf`, note: `words + ${model} vectors, Reciprocal Rank Fusion, floor ${floorFor(model)}`, ...(skip ? { skip } : {}), make: mk("rrf") },
    { name: `hybrid-${model}-append`, note: `words first, ${model} neighbours appended after them, floor ${floorFor(model)}`, ...(skip ? { skip } : {}), make: mk("append") },
  ];
}

// ---------------------------------------------------------------- metrics

export type QResult = { id: string; family: string; split: string; returned: number[]; ndcg: number; recall: number; rr: number; hit1: boolean; staleAbove: boolean; wrongTop1: boolean; answered: boolean; ms: number };

const dcg = (rels: number[]): number => rels.reduce((s, r, i) => s + r / Math.log2(i + 2), 0);

export function scoreQuery(q: EvalQuery, returned: number[], b: Brain, ms: number): QResult {
  const gold = new Set(q.expect.map((k) => b.idOf.get(k)!));
  const top = returned.slice(0, 5);
  const rels: number[] = top.map((id) => (gold.has(id) ? 1 : 0));
  const ideal = dcg(Array.from({ length: Math.min(gold.size, 5) }, () => 1));
  const firstGold = top.findIndex((id) => gold.has(id));
  const firstStale = top.findIndex((id) => b.superseded.has(id) && !gold.has(id));
  const neg = q.family === NEGATIVE_FAMILY;
  return {
    id: q.id, family: q.family, split: q.split, returned: top,
    ndcg: neg ? 0 : ideal ? dcg(rels) / ideal : 0,
    recall: neg ? 0 : rels.reduce((s, x) => s + x, 0) / (gold.size || 1),
    rr: firstGold >= 0 ? 1 / (firstGold + 1) : 0,
    hit1: firstGold === 0,
    staleAbove: firstStale >= 0 && (firstGold < 0 || firstStale < firstGold),
    wrongTop1: !neg && top.length > 0 && !gold.has(top[0]!),
    answered: top.length > 0,
    ms,
  };
}

export type FamilyRow = { n: number; ndcg5: number; recall5: number; mrr: number; hit1: number; staleAbove: number; wrongTop1: number; falseAnswer: number; p50: number; p95: number };
const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const pct = (xs: number[], p: number): number => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0; };

export function rowOf(rs: QResult[]): FamilyRow {
  return {
    n: rs.length, ndcg5: mean(rs.map((r) => r.ndcg)), recall5: mean(rs.map((r) => r.recall)), mrr: mean(rs.map((r) => r.rr)), hit1: mean(rs.map((r) => +r.hit1)),
    staleAbove: mean(rs.map((r) => +r.staleAbove)), wrongTop1: mean(rs.map((r) => +r.wrongTop1)), falseAnswer: mean(rs.map((r) => +r.answered)),
    p50: pct(rs.map((r) => r.ms), 0.5), p95: pct(rs.map((r) => r.ms), 0.95),
  };
}

export type ModeReport = { mode: string; note: string; skipped?: string; byFamily: Record<string, FamilyRow>; answerable: FamilyRow | null; unrelated: FamilyRow | null; results: QResult[] };

export async function evaluate(mode: Mode, brain: Brain, queries: EvalQuery[]): Promise<ModeReport> {
  if (mode.skip) return { mode: mode.name, note: mode.note, skipped: mode.skip, byFamily: {}, answerable: null, unrelated: null, results: [] };
  const retrieve = mode.make(brain);
  await retrieve("warm up the retriever"); // first call pays module/JIT cost; keep it out of the latency
  const results: QResult[] = [];
  for (const q of queries) {
    const t0 = performance.now();
    const returned = await retrieve(q.q);
    results.push(scoreQuery(q, returned, brain, performance.now() - t0));
  }
  const fams = [...new Set(results.map((r) => r.family))];
  const ans = results.filter((r) => r.family !== NEGATIVE_FAMILY), neg = results.filter((r) => r.family === NEGATIVE_FAMILY);
  return {
    mode: mode.name, note: mode.note,
    byFamily: Object.fromEntries(fams.map((f) => [f, rowOf(results.filter((r) => r.family === f))])),
    answerable: ans.length ? rowOf(ans) : null, unrelated: neg.length ? rowOf(neg) : null, results,
  };
}
