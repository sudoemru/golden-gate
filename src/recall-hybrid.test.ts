import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSemantic, type Check, type DoctorInput } from "./doctor.ts";
import { EmbeddingStore, embedMissing, unit, type Embedder } from "./embed.ts";
import { Ledger } from "./ledger.ts";
import { handleAsync } from "./mcp.ts";
import { MemoryStore, type NewMemory } from "./memory.ts";
import { fitBudget, fitBudgetReport, recallPool, recallReceipt, RECALL_LIMIT, type Recalled } from "./recall.ts";
import {
  EMBED_ON_RECALL, SEMANTIC_FLOOR_UNMEASURED, floorFor, fuse, hybridPool, recallPoolMaybeHybrid,
} from "./recall-hybrid.ts";
import { rmTree } from "./fs.testkit.ts";

/**
 * A fake embedder that understands a handful of concepts in two languages —
 * enough to show a Turkish question finding an English fact, with no model.
 * A text with none of the concepts is the zero vector: similar to nothing.
 */
const CONCEPTS: Record<string, number> = {
  ledger: 0, defter: 0,
  database: 1, veritabanı: 1, sqlite: 1,
  stored: 2, lives: 2, tutuluyor: 2,
  where: 3, nerede: 3,
  deploy: 4, dağıtım: 4,
  script: 5, betik: 5,
  tests: 6, test: 6,
};
function conceptEmbedder(opts: { fail?: boolean } = {}): Embedder & { calls: Array<{ n: number; kind: string }> } {
  const calls: Array<{ n: number; kind: string }> = [];
  return {
    model: "fake",
    calls,
    async embed(texts, kind) {
      calls.push({ n: texts.length, kind });
      if (opts.fail) throw new Error("model down");
      return texts.map((t) => {
        const v = new Array(8).fill(0);
        for (const w of t.toLowerCase().split(/[^\p{L}]+/u)) if (w in CONCEPTS) v[CONCEPTS[w]!] += 1;
        return unit(v);
      });
    },
  };
}

const FLOOR = 0.5;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-hyb-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const read = ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: "/p/a.ts" } } });
  const store = new MemoryStore(ledger);
  const add = (content: string, over: Partial<NewMemory> = {}) =>
    store.add({ kind: "fact", content, scope: "/p", confidence: 0.8, sourceEventIds: [read.id], ...over });
  return {
    ledger, store, add, read,
    embeddings: new EmbeddingStore(ledger),
    events: () => ledger.scanAll(),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const r = (id: number): Recalled => ({ id, kind: "fact", content: `fact ${id}`, confidence: 0.8, sources: [1], stale: false });

test("fuse: a fact both paths found outranks one only a single path found, and each says how it came", () => {
  const lexical = [r(1), r(2), r(3)];
  const near = [3, 9].map((id) => ({ m: { id, kind: "fact" as const, content: `fact ${id}`, scope: "/p", confidence: 0.8, sourceEventIds: [1], createdAt: "", supersededBy: null }, sim: 0.9, stale: false }));
  const out = fuse(lexical, near);
  assert.deepEqual(out.map((x) => [x.id, x.via]), [[3, "both"], [1, "lexical"], [2, "lexical"], [9, "semantic"]]); // equal scores: the lexical order wins the tie
  // A golden rule the lexical path found stays on top, whatever the fusion says.
  assert.equal(fuse(lexical, near, new Set([2]))[0]!.id, 2);
});

test("a Turkish question finds an English fact by meaning, where the word gate alone answers nothing", async () => {
  const f = fixture();
  const fact = f.add("The ledger lives in a sqlite database under the home directory");
  f.add("The deploy script copies the build to the server");
  const emb = conceptEmbedder();
  const q = "ledger veritabanı nerede tutuluyor";
  const lexical = recallPool(f.store, f.events(), q);
  assert.deepEqual(lexical, [], "the unknown-topic gate closes on a mostly-Turkish question");
  const { pool, info } = await hybridPool({ store: f.store, embeddings: f.embeddings, embedder: emb, events: f.events(), query: q, lexical, floor: FLOOR });
  assert.equal(info.status, "on");
  assert.deepEqual(pool.map((x) => [x.id, x.via]), [[fact.id, "semantic"]]);
  f.cleanup();
});

test("meaning does not reopen the unknown-topic gate: a question near nothing returns nothing", async () => {
  const f = fixture();
  f.add("The ledger lives in a sqlite database under the home directory");
  const q = "evde ekşi mayalı ekmek nasıl yapılır";
  const { pool } = await hybridPool({ store: f.store, embeddings: f.embeddings, embedder: conceptEmbedder(), events: f.events(), query: q, lexical: recallPool(f.store, f.events(), q), floor: FLOOR });
  assert.deepEqual(pool, []);
  f.cleanup();
});

test("a model that is down leaves the lexical pool exactly as it was, and says so", async () => {
  const f = fixture();
  f.add("this project runs tests with node --test");
  const q = "how are tests run";
  const lexical = recallPool(f.store, f.events(), q);
  assert.equal(lexical.length, 1);
  const { pool, info } = await hybridPool({ store: f.store, embeddings: f.embeddings, embedder: conceptEmbedder({ fail: true }), events: f.events(), query: q, lexical, floor: FLOOR });
  assert.equal(info.status, "unavailable");
  assert.deepEqual(pool.map((x) => ({ ...x, via: undefined })), lexical.map((x) => ({ ...x, via: undefined })));
  assert.ok(pool.every((x) => x.via === "lexical"));
  f.cleanup();
});

test("off means off: with no semantic config the pool is recallPool's, field for field", async () => {
  const f = fixture();
  f.add("this project runs tests with node --test");
  f.add("The deploy script copies the build to the server");
  const q = "how are tests run";
  const { pool, info } = await recallPoolMaybeHybrid({ store: f.store, events: f.events(), query: q }, undefined);
  assert.equal(info, undefined);
  assert.deepEqual(pool, recallPool(f.store, f.events(), q));
  assert.ok(pool.every((x) => !("via" in x)));
  f.cleanup();
});

test("on-demand embedding is capped per recall, so the first recalls after turning it on stay fast", async () => {
  const f = fixture();
  for (let i = 0; i < EMBED_ON_RECALL + 5; i++) f.add(`fact number ${i} about the ledger`);
  const emb = conceptEmbedder();
  const { info } = await hybridPool({ store: f.store, embeddings: f.embeddings, embedder: emb, events: f.events(), query: "where is the ledger", lexical: [], floor: FLOOR });
  assert.equal(info.embedded, EMBED_ON_RECALL);
  assert.equal(info.missing, 5);
  const docs = emb.calls.filter((c) => c.kind === "document").reduce((n, c) => n + c.n, 0);
  assert.equal(docs, EMBED_ON_RECALL);
  f.cleanup();
});

test("a semantic hit drawn from a file written since is stale, and hidden unless asked for", async () => {
  const f = fixture();
  const fact = f.add("The ledger lives in a sqlite database under the home directory");
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Write", cwd: "/p", payload: { tool_input: { file_path: "/p/a.ts" } } });
  const q = "ledger veritabanı nerede tutuluyor";
  const args = { store: f.store, embeddings: f.embeddings, embedder: conceptEmbedder(), events: f.events(), query: q, lexical: [], floor: FLOOR };
  assert.deepEqual((await hybridPool(args)).pool, []);
  const withStale = await hybridPool({ ...args, opts: { includeStale: true } });
  assert.deepEqual(withStale.pool.map((x) => [x.id, x.stale]), [[fact.id, true]]);
  f.cleanup();
});

test("semantic recall cannot reintroduce a fact outside the as-of eligible set", async () => {
  const f = fixture();
  const old = f.add("The ledger database is stored locally");
  const source = f.ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: "/p/b.ts" } } });
  const fresh = f.add("The ledger database is stored locally and says where it lives", { sourceEventIds: [source.id] });
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } });
  f.store.supersede(old.id, fresh.id, receipt.id);
  const emb = conceptEmbedder();
  await embedMissing(f.embeddings, emb, f.store.all(), Infinity);
  const opts = { asOf: { ts: f.read.ts, id: f.read.id } };
  const q = "ledger veritabanı nerede tutuluyor";
  const { pool } = await recallPoolMaybeHybrid({ store: f.store, events: f.events(), query: q, opts }, { embedder: emb, embeddings: f.embeddings, floor: FLOOR });
  assert.deepEqual(pool.map((row) => row.id), [old.id]);
  assert.ok(!pool.some((row) => row.id === fresh.id));
  f.cleanup();
});

test("hybrid as-of recall reads the standing set once, and uses the caller's when given", async () => {
  const f = fixture();
  f.add("The ledger database is stored locally");
  const emb = conceptEmbedder();
  await embedMissing(f.embeddings, emb, f.store.all(), Infinity);
  let ats = 0;
  const at = f.store.at.bind(f.store);
  f.store.at = (...args: Parameters<typeof at>) => { ats++; return at(...args); };
  const asOf = { ts: new Date().toISOString(), id: Number.MAX_SAFE_INTEGER };
  const q = "where is the ledger database";
  const semantic = { embedder: emb, embeddings: f.embeddings, floor: FLOOR };
  const own = await recallPoolMaybeHybrid({ store: f.store, events: f.events(), query: q, opts: { asOf } }, semantic);
  assert.equal(ats, 1);
  ats = 0;
  const standing = at(asOf);
  const given = await recallPoolMaybeHybrid({ store: f.store, events: f.events(), query: q, opts: { asOf, asOfFacts: standing } }, semantic);
  assert.equal(ats, 0);
  assert.deepEqual(given.pool.map((r) => r.id), own.pool.map((r) => r.id));
  f.cleanup();
});

test("the budget still applies after fusion", async () => {
  const f = fixture();
  for (let i = 0; i < RECALL_LIMIT + 4; i++) f.add(`the ledger database fact ${i}`);
  const emb = conceptEmbedder();
  await embedMissing(f.embeddings, emb, f.store.current(), Infinity);
  const q = "where is the ledger database";
  const { pool } = await hybridPool({ store: f.store, embeddings: f.embeddings, embedder: emb, events: f.events(), query: q, lexical: recallPool(f.store, f.events(), q), floor: FLOOR });
  assert.ok(pool.length > RECALL_LIMIT);
  assert.equal(fitBudget(pool).length, RECALL_LIMIT);
  f.cleanup();
});

test("the Recall receipt says which path found each returned fact — only when semantic recall ran", () => {
  const f = fixture();
  const fit = fitBudgetReport([{ ...r(1), via: "both" }, { ...r(2), via: "semantic" }]);
  recallReceipt(f.ledger, { sessionId: "s", query: "q", fit, via: "cli", semantic: { model: "fake", status: "on", embedded: 0, missing: 0, ms: 3 } });
  recallReceipt(f.ledger, { sessionId: "s", query: "q", fit: fitBudgetReport([r(1)]), via: "cli" });
  const [on, off] = f.events().filter((e) => e.eventType === "Recall").map((e) => JSON.parse(e.payload!) as Record<string, unknown>);
  assert.deepEqual(on!.returnedVia, { 1: "both", 2: "semantic" });
  assert.equal((on!.semantic as { model: string }).model, "fake");
  assert.equal(off!.returnedVia, undefined);
  assert.equal(off!.semantic, undefined);
  f.cleanup();
});

test("floorFor: measured models have their own floor; an unmeasured one gets the high default", () => {
  assert.equal(floorFor("bge-m3:latest"), floorFor("bge-m3"));
  assert.ok(floorFor("bge-m3") < SEMANTIC_FLOOR_UNMEASURED);
  assert.equal(floorFor("some-new-embedder"), SEMANTIC_FLOOR_UNMEASURED);
});

test("MCP recall by meaning: the agent gets the fact, the receipt says it came by meaning", async () => {
  const f = fixture();
  f.add("The ledger lives in a sqlite database under the home directory");
  const call = { jsonrpc: "2.0" as const, id: 1, method: "tools/call", params: { name: "recall", arguments: { query: "ledger veritabanı nerede tutuluyor" } } };
  const res = await handleAsync(call, f.store, f.ledger, {}, undefined, { embedder: conceptEmbedder(), embeddings: f.embeddings, floor: FLOOR });
  const text = (res!.result as { content: Array<{ text: string }> }).content[0]!.text;
  assert.match(text, /sqlite database/);
  assert.match(text, /receipts:/);
  const receipt = f.events().filter((e) => e.eventType === "Recall").map((e) => JSON.parse(e.payload!) as { returnedVia?: Record<string, string> })[0]!;
  assert.deepEqual(Object.values(receipt.returnedVia!), ["semantic"]);
  f.cleanup();
});

test("doctor: semantic search is reported off, on with coverage, or failing when the model does not answer", () => {
  const base = { expectedTails: [], ledgerPath: "", mcpConfigPath: "", policy: { version: 1, default: "allow", rules: [] } } as unknown as DoctorInput;
  const run = (semantic: DoctorInput["semantic"], projectEmbed = false): Check[] => {
    const checks: Check[] = [];
    checkSemantic({ ...base, semantic, ...(projectEmbed ? { projectPolicy: { ...base.policy, embed: { provider: "ollama", model: "m", timeoutMs: 1 } } } : {}) } as DoctorInput, checks);
    return checks;
  };
  assert.match(run({ on: false })[0]!.detail, /^off/);
  const on = run({ on: true, model: "bge-m3", reachable: true, embedded: 3, total: 5 })[0]!;
  assert.ok(on.ok);
  assert.match(on.detail, /3 of 5 facts embedded/);
  assert.equal(on.fix, "opengate embed --all");
  const down = run({ on: true, model: "bge-m3", reachable: false, embedded: 0, total: 5 })[0]!;
  assert.equal(down.ok, false);
  assert.match(down.fix!, /ollama pull bge-m3/);
  assert.equal(run(undefined, true)[0]!.name, "project policy embed");
});

test("a recall that fell back to words says so to the agent, and a full one says nothing", async () => {
  const { degradedLine } = await import("./recall-hybrid.ts");
  assert.equal(degradedLine(undefined), null, "never on: silent");
  assert.equal(degradedLine({ model: "bge-m3", status: "on", embedded: 0, missing: 0, ms: 3 }), null);
  assert.match(degradedLine({ model: "bge-m3", status: "unavailable", embedded: 0, missing: 0, ms: 3 })!, /bge-m3 did not answer in [0-9.]+ m?s — these matched by words only/);
  assert.match(degradedLine({ model: "bge-m3", status: "on", embedded: 2, missing: 5, ms: 3 })!, /5 fact\(s\) not embedded yet/);
});
