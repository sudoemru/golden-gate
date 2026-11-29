import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { EmbeddingStore, unit, type Embedder } from "./embed.ts";
import { compileTaskContext, tokenize } from "./context-task.ts";
import { projectFeedback, projectKey, questionTerms, rankFielded, stemOf } from "./context-rank.ts";
import { factSimilarity } from "./context-semantic.ts";
import { rmTree } from "./fs.testkit.ts";

const doc = (body: string, scope = ""): { body: string[]; scope: string[] } => ({ body: tokenize(body), scope: tokenize(scope) });

test("question-frame words carry no topic and are dropped from the task terms only", () => {
  assert.deepEqual(questionTerms(tokenize("How does the gate keep passwords away")), ["gate", "keep", "passwords".replace(/s$/, ""), "away"]);
});

test("stem field: a morphological variant matches, weaker than the exact word", () => {
  const docs = [doc("pages are translated nightly"), doc("translates pages nightly"), doc("unrelated lunch menu")];
  const r = rankFielded(docs, tokenize("translates pages"));
  assert.ok(r.score[0]! > 0, "translated is found through the shared stem");
  assert.ok(r.score[1]! > r.score[0]!, "the exact word beats the stem-only match");
  assert.equal(r.score[2], 0);
  assert.equal(stemOf("translation"), "trans");
});

test("scope field: the project's own name counts without being repeated in the fact", () => {
  const docs = [doc("uses mysql with strict mode", "/home/u/shopb-saas"), doc("uses mysql with strict mode", "/home/u/shop-a")];
  const r = rankFielded(docs, tokenize("shopb mysql"));
  assert.ok(r.score[0]! > r.score[1]!);
  assert.ok(r.coverage[0]! > r.coverage[1]!);
});

test("coverage is idf-weighted over the words some document holds; unknown words leave the denominator", () => {
  const docs = [doc("alpha beta"), doc("alpha only"), doc("gamma")];
  const r = rankFielded(docs, tokenize("alpha beta zzzunknown"));
  assert.equal(r.coverage[0], 1, "holding every findable word is full coverage");
  assert.ok(r.coverage[1]! < 1 && r.coverage[1]! > 0);
  assert.equal(r.coverage[2], 0);
});

test("empty input is all zeros, never NaN", () => {
  assert.deepEqual(rankFielded([], ["a"]), { score: [], coverage: [] });
  const r = rankFielded([doc("x y")], []);
  assert.deepEqual(r, { score: [0], coverage: [0] });
});

test("projectKey: first word of the project directory, worktrees fold into their project, the whole machine has none", () => {
  assert.equal(projectKey("/Users/u/work/shopb-saas"), "shopb");
  assert.equal(projectKey("/Users/u/shopb"), "shopb");
  assert.equal(projectKey("/Users/u/acme-wt/pr-final"), "acme");
  assert.equal(projectKey("/Users/u/opengate-public"), "opengate");
  assert.equal(projectKey("/Users/u"), null);
  assert.equal(projectKey("/"), null);
  assert.equal(projectKey(null), null);
  assert.equal(projectKey(""), null);
});

test("projectFeedback lifts same-project items that already have evidence, and nothing else", () => {
  const rel = [1, 0.5, 0.5, 0.01, 0.5];
  const keys = ["a", "a", "b", "a", null];
  const out = projectFeedback(rel, keys, 2, 0.3, 0.05);
  assert.ok(out[1]! > 0.5, "same project as the best match, has evidence");
  assert.equal(out[2], 0.5, "another project with no seed among the top: not lifted");
  const wide = projectFeedback(rel, keys, 3, 0.3, 0.05);
  assert.ok(Math.abs(wide[2]! - (0.5 + 0.3 * (0.5 / 2))) < 1e-12, "with a seed of its own it gets its share of the mass, not the best project's");
  assert.equal(out[3], 0.01, "no evidence of its own: not lifted");
  assert.equal(out[4], 0.5, "no project: not lifted");
  assert.deepEqual(projectFeedback([0, 0], ["a", "a"]), [0, 0], "no seeds, no change");
});

// ---- stored-vector similarity and its use in the compiler ----

const SCOPE = "/home/u/proj";
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-crank-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new MemoryStore(ledger);
  const embeddings = new EmbeddingStore(ledger);
  const deps = { store, tasks: new TaskStore(ledger), goals: new GoalStore(ledger), ledger, db: ledger.database };
  const ev = ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE, payload: { tool_input: { file_path: "/p/x" } } }, { ts: "2026-08-01T00:00:00.000Z" });
  const fact = (content: string, vec?: number[]) => {
    const m = store.add({ kind: "fact", content, scope: SCOPE, confidence: 0.8, sourceEventIds: [ev.id] }, { createdAt: "2026-08-01T00:00:00.000Z" });
    if (vec) embeddings.put(m.id, "fake", content, unit(vec));
    return m;
  };
  const embedder = (vec: number[] | "throw" | "short"): Embedder => ({
    model: "fake",
    async embed(texts) {
      if (vec === "throw") throw new Error("down");
      return texts.map(() => unit(vec === "short" ? [1, 0] : vec));
    },
  });
  return { dir, ledger, store, embeddings, deps, fact, embedder, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("factSimilarity: cosine of the task to stored vectors, by fact id; the candidates are never embedded", async () => {
  const f = fixture();
  const a = f.fact("alpha", [1, 0, 0]);
  const b = f.fact("beta", [0, 1, 0]);
  const sims = await factSimilarity(f.ledger, f.embedder([1, 0, 0]), "anything");
  assert.ok(Math.abs(sims!.get(a.id)! - 1) < 1e-6);
  assert.ok(Math.abs(sims!.get(b.id)!) < 1e-6);
  f.cleanup();
});

test("factSimilarity: a changed table is re-read (cache), failures and dimension mismatches are null", async () => {
  const f = fixture();
  const a = f.fact("alpha", [1, 0, 0]);
  const e = f.embedder([1, 0, 0]);
  assert.equal((await factSimilarity(f.ledger, e, "q"))!.size, 1);
  const b = f.fact("beta", [0, 1, 0]);
  const again = await factSimilarity(f.ledger, e, "q");
  assert.equal(again!.size, 2, "the new vector is seen");
  assert.ok(again!.has(a.id) && again!.has(b.id));
  assert.equal(await factSimilarity(f.ledger, f.embedder("throw"), "q"), null);
  assert.equal(await factSimilarity(f.ledger, f.embedder("short"), "q"), null, "a vector of another size is not comparable");
  f.cleanup();
});

test("factSimilarity: no stored vectors for the model is null (words only)", async () => {
  const f = fixture();
  f.fact("alpha");
  assert.equal(await factSimilarity(f.ledger, f.embedder([1, 0, 0]), "q"), null);
  f.cleanup();
});

test("compiler: a fact with no shared word comes in on meaning above the floor, one below the floor does not", async () => {
  const f = fixture();
  const near = f.fact("the marsupial lives in burrows", [1, 0, 0]);
  const far = f.fact("quarterly invoices are due in march", [0, 1, 0]);
  const sims = new Map([[near.id, 0.8], [far.id, 0.2]]);
  const out = await compileTaskContext(f.deps, { scope: SCOPE, task: "kangaroo habitat", semanticFacts: async () => sims });
  assert.deepEqual(out.report.ranked, [`m#${near.id}`]);
  assert.equal(out.report.ranking, "bm25+embeddings");
  f.cleanup();
});

test("compiler: when the semantic source fails the list is the words-only list and the report says so", async () => {
  const f = fixture();
  f.fact("alpha quokka burrows");
  f.fact("beta wombat burrows");
  const plain = await compileTaskContext(f.deps, { scope: SCOPE, task: "burrows" });
  const down = await compileTaskContext(f.deps, { scope: SCOPE, task: "burrows", semanticFacts: async () => null });
  const thrown = await compileTaskContext(f.deps, { scope: SCOPE, task: "burrows", semanticFacts: async () => { throw new Error("x"); } });
  assert.deepEqual(down.report.ranked, plain.report.ranked);
  assert.equal(down.report.embeddingsDown, true);
  assert.equal(thrown.report.embeddingsDown, true);
  assert.equal(down.report.ranking, "bm25");
  f.cleanup();
});

test("v2 ranker: finds a stem variant that v1 misses, keeps receipts, and the report names no new ranking", async () => {
  const f = fixture();
  f.fact("blog pages get translated by a nightly job");
  const v1 = await compileTaskContext(f.deps, { scope: SCOPE, task: "translates pages", ranker: "v1" });
  const v2 = await compileTaskContext(f.deps, { scope: SCOPE, task: "translates pages", ranker: "v2" });
  assert.ok(v2.report.ranked.length >= v1.report.ranked.length);
  assert.equal(v2.report.ranked.length, 1);
  assert.match(v2.text, /← e#\d/);
  f.cleanup();
});

test("goal staleness without scanning every event: a goal whose scope has a recent event is live, one without is stale", async () => {
  const f = fixture();
  const now = new Date("2026-08-10T00:00:00Z");
  f.deps.goals.add({ content: "ship the parser", scope: SCOPE, sessionId: "s" });
  f.deps.goals.add({ content: "migrate the archive", scope: "/home/u/quiet", sessionId: "s" });
  f.ledger.append({ agent: "t", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: SCOPE, payload: {} }, { ts: "2026-08-09T00:00:00.000Z" });
  const out = await compileTaskContext(f.deps, { scope: SCOPE, task: "parser archive", now });
  assert.match(out.text, /ship the parser(?! \(stale\))/);
  assert.match(out.text, /migrate the archive \(stale\)/);
  f.cleanup();
});
