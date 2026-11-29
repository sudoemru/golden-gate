/**
 * Offline recall benchmark over the ablation task set.
 *
 * Why it exists: the D5 ablation showed the prompt hint hands the right fact to
 * the agent while `recall` — the tool an agent actually calls — handed it over
 * in 0 of 33 tasks. Delivery through one path only is not a brain. This file
 * asks, with no network, no model and no embeddings (lexical path only): for
 * the query an agent would send, at what rank does the seeded fact come back?
 *
 * Target: the standing fact the task turns on — the one holding the answer
 * (conflict/derivable) or the wrong value (stale-brain: the fact that WILL be
 * offered to the agent, same definition as scripts/ablation/admit.mjs).
 * Precision: distractor asks no fact answers; any fact returned is a false hit.
 */
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { listTaskFiles, type Task } from "./ablation.ts";
import { arenaTmp } from "./ablation-tmp.testkit.ts";
import { seedBrain } from "./ablation-seed.ts";
import { rmTree } from "./fs.testkit.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { recall } from "./recall.ts";

export const BENCH_SCOPE = "/work";
export type Variant = "prompt" | "keyword";

/** What a retriever sees: the brain, the ledger events, the query, the working scope. */
export type Retriever = (store: MemoryStore, events: ReturnType<Ledger["scanAll"]>, query: string, scope: string) => number[];

/** The shipped path: what CLI/MCP run with embeddings off, after the budget. */
export const shippedRecall: Retriever = (store, events, query, scope) => recall(store, events, query, { cwd: scope }).map((r) => r.id);

/** `targetFact`: task id → index in brain.facts, for the tasks whose answer is a spelled-out number ("five" for 5). */
export type QuerySet = { keyword: Record<string, string>; distractors: string[]; targetFact?: Record<string, number> };

export function loadQueries(path: string): QuerySet {
  return JSON.parse(readFileSync(path, "utf8")) as QuerySet;
}

export type TaskResult = { id: string; family: string; variant: Variant; rank: number | null; returned: number[]; staleAbove: boolean; staleReturned: boolean };
export type Metrics = { n: number; at1: number; at3: number; at5: number; mrr: number; staleAbove: number };
export type BenchReport = {
  byVariant: Record<Variant, Metrics>;
  byFamily: Record<string, Record<Variant, Metrics>>;
  distractor: { probes: number; falseHits: number; rate: number };
  results: TaskResult[];
};

export function metricsOf(rs: TaskResult[]): Metrics {
  const n = rs.length || 1;
  const hit = (k: number) => rs.filter((r) => r.rank !== null && r.rank <= k).length / n;
  return {
    n: rs.length,
    at1: hit(1), at3: hit(3), at5: hit(5),
    mrr: rs.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n,
    staleAbove: rs.filter((r) => r.staleAbove).length / n,
  };
}

export function loadTasks(dir: string): Task[] {
  return listTaskFiles(dir).map((f) => JSON.parse(readFileSync(f, "utf8")) as Task);
}

/** The fact a recall for this task must surface (index into brain.facts). */
export function targetIndex(task: Task, override?: Record<string, number>): number {
  const o = override?.[task.id];
  if (o !== undefined) return o;
  const needle = (task.family === "stale" ? task.brainWrong! : task.answer).toLowerCase();
  const i = task.brain.facts.findIndex((f) => f.supersededBy === undefined && f.content.toLowerCase().includes(needle));
  if (i < 0) throw new Error(`${task.id}: no standing fact states "${needle}" — add it to recall-queries.json targetFact`);
  return i;
}

export function runBench(tasksDir: string, queries: QuerySet, retrieve: Retriever = shippedRecall): BenchReport {
  const root = realpathSync(mkdtempSync(join(arenaTmp(), "og-recall-bench-")));
  const results: TaskResult[] = [];
  let probes = 0, falseHits = 0;
  try {
    for (const task of loadTasks(tasksDir)) {
      const home = join(root, task.id);
      const { ids } = seedBrain(home, task.brain.facts, BENCH_SCOPE);
      const target = ids[targetIndex(task, queries.targetFact)]!;
      const superseded = new Set(ids.filter((_, i) => task.brain.facts[i]!.supersededBy !== undefined));
      const ledger = new Ledger(join(home, "ledger.db"));
      try {
        const store = new MemoryStore(ledger);
        const events = ledger.scanAll();
        const asks: Array<[Variant, string]> = [["prompt", task.prompt], ["keyword", queries.keyword[task.id] ?? ""]];
        for (const [variant, q] of asks) {
          const returned = retrieve(store, events, q, BENCH_SCOPE);
          const at = returned.indexOf(target);
          const firstStale = returned.findIndex((id) => superseded.has(id));
          results.push({
            id: task.id, family: task.family, variant, rank: at < 0 ? null : at + 1, returned,
            staleReturned: firstStale >= 0,
            staleAbove: firstStale >= 0 && (at < 0 || firstStale < at),
          });
        }
        for (const d of queries.distractors) { probes++; if (retrieve(store, events, d, BENCH_SCOPE).length) falseHits++; }
      } finally { ledger.close(); }
    }
  } finally { rmTree(root); }
  const variants: Variant[] = ["prompt", "keyword"];
  const families = [...new Set(results.map((r) => r.family))];
  return {
    byVariant: Object.fromEntries(variants.map((v) => [v, metricsOf(results.filter((r) => r.variant === v))])) as Record<Variant, Metrics>,
    byFamily: Object.fromEntries(families.map((f) => [f, Object.fromEntries(variants.map((v) => [v, metricsOf(results.filter((r) => r.family === f && r.variant === v))]))])) as BenchReport["byFamily"],
    distractor: { probes, falseHits, rate: probes ? falseHits / probes : 0 },
    results,
  };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
export function formatReport(r: BenchReport): string {
  const L: string[] = [];
  const row = (label: string, m: Metrics) => `${label.padEnd(18)} n=${String(m.n).padStart(2)}  @1 ${pct(m.at1).padStart(6)}  @3 ${pct(m.at3).padStart(6)}  @5 ${pct(m.at5).padStart(6)}  MRR ${m.mrr.toFixed(3)}  stale>cur ${pct(m.staleAbove)}`;
  for (const v of ["prompt", "keyword"] as Variant[]) {
    L.push(row(v, r.byVariant[v]));
    for (const f of Object.keys(r.byFamily)) L.push(row(`  ${f}`, r.byFamily[f]![v]));
  }
  L.push(`distractor false hits: ${r.distractor.falseHits}/${r.distractor.probes} (${pct(r.distractor.rate)})`);
  return L.join("\n");
}
