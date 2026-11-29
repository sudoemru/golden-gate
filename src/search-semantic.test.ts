import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { NoteStore } from "./notes.ts";
import { indexPending } from "./search.ts";
import { unit, type Embedder } from "./embed.ts";
import { TextEmbeddingStore, chunks, searchHybrid, textItems } from "./search-semantic.ts";
import { rmTree } from "./fs.testkit.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

// Concepts, not words: "dashboard" and "panel" land on the same axis.
const AXES: Array<RegExp> = [/panel|dashboard|screen/i, /freez|frozen|stop|no longer/i, /telegram|phone/i, /restore|undo|rollback/i];
const fake = (model = "bge-m3"): Embedder & { calls: number } => {
  const e = {
    model, calls: 0,
    async embed(texts: string[]) {
      e.calls++;
      return texts.map((t) => unit(AXES.map((re) => (re.test(t) ? 1 : 0)).concat([0.01])));
    },
  };
  return e;
};
const down: Embedder = { model: "bge-m3", embed: async () => { throw new Error("connection refused"); } };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-ssem-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const notes = new NoteStore(ledger);
  notes.add({ kind: "decision", content: "The panel is frozen as an optional window — because: the digest replaces it", sessionId: "s" });
  notes.add({ kind: "friction", content: "Telegram setup needs the operator's own bot", sessionId: "s" });
  indexPending(ledger.database);
  return { ledger, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a question sharing no word with a decision finds it by meaning, and says so", async () => {
  const f = fixture();
  const q = "why is the dashboard no longer developed";
  const words = await searchHybrid(f.ledger.database, q, {});
  assert.equal(words.hits.length, 0, "no shared word — FTS alone finds nothing");
  const both = await searchHybrid(f.ledger.database, q, {}, { embedder: fake() });
  assert.equal(both.hits[0]?.kind, "note");
  assert.equal(both.hits[0]?.via, "meaning");
  assert.match(both.hits[0]!.snippet, /panel is frozen/);
  assert.equal(both.info?.status, "on");
  f.cleanup();
});

test("a word match that is also a meaning match is one hit, marked both", async () => {
  const f = fixture();
  const r = await searchHybrid(f.ledger.database, "Telegram setup", {}, { embedder: fake() });
  const tg = r.hits.filter((h) => h.snippet.includes("Telegram") || h.snippet.includes("[Telegram]"));
  assert.equal(tg.length, 1);
  assert.equal(tg[0]!.via, "both");
  f.cleanup();
});

test("a model that is down leaves the word results exactly as they were, and the info says unavailable", async () => {
  const f = fixture();
  const plain = await searchHybrid(f.ledger.database, "Telegram", {});
  const r = await searchHybrid(f.ledger.database, "Telegram", {}, { embedder: down });
  assert.deepEqual(r.hits, plain.hits);
  assert.equal(r.info?.status, "unavailable");
  f.cleanup();
});

test("a model that fails SLOWLY (connection refused after the first await) is still just a degraded search", async () => {
  // The query vector is requested up front and awaited last; a rejection that lands in between had no
  // handler and killed the process with an uncaught ECONNREFUSED when Ollama was not running.
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  const slowDown: Embedder = { model: "bge-m3", embed: () => new Promise((_, no) => setTimeout(() => no(new Error("connect ECONNREFUSED 127.0.0.1:11434")), 25)) };
  const f = fixture();
  try {
    const plain = await searchHybrid(f.ledger.database, "Telegram", {});
    const r = await searchHybrid(f.ledger.database, "Telegram", {}, { embedder: slowDown });
    await new Promise((res) => setTimeout(res, 60));
    assert.deepEqual(r.hits, plain.hits);
    assert.equal(r.info?.status, "unavailable");
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    f.cleanup();
  }
});

test("opengate search with semantic search on and Ollama absent prints the word hits and one notice, exit 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-search-down-"));
  try {
    const ledger = new Ledger(join(dir, "ledger.db"));
    new NoteStore(ledger).add({ kind: "friction", content: "Telegram setup needs the operator's own bot", sessionId: "s" });
    indexPending(ledger.database);
    ledger.close();
    const r = spawnSync(process.execPath, [CLI, "search", "Telegram"], {
      encoding: "utf8", timeout: 60_000,
      env: { ...process.env, OPENGATE_HOME: dir, OPENGATE_EMBED: "ollama", OPENGATE_OLLAMA_HOST: "http://127.0.0.1:1", OPENGATE_NO_UPDATE_CHECK: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[Telegram\] setup needs/);
    assert.match(r.stdout, /did not answer in [0-9.]+ m?s — these matched by words only/);
    assert.doesNotMatch(r.stderr, /ECONNREFUSED|Unhandled|at .*\.ts:\d+/);
  } finally { rmTree(dir); }
});

test("vectors are cached by text hash: a second search embeds nothing new", async () => {
  const f = fixture();
  const e = fake();
  await searchHybrid(f.ledger.database, "dashboard", {}, { embedder: e });
  const store = new TextEmbeddingStore(f.ledger.database);
  const items = textItems(f.ledger.database);
  assert.equal(store.vectors("bge-m3", items).size, items.length);
  const before = e.calls;
  await searchHybrid(f.ledger.database, "dashboard", {}, { embedder: e });
  assert.equal(e.calls - before, 1, "only the query is embedded");
  f.cleanup();
});

test("documents are cut at paragraph ends into bounded pieces", () => {
  const text = ["a".repeat(700), "b".repeat(700), "c".repeat(3000)].join("\n\n");
  const parts = chunks(text, 1200);
  assert.ok(parts.every((p) => p.length <= 1200));
  assert.equal(parts[0], "a".repeat(700));
  assert.equal(parts.join("").replace(/\n/g, "").length, 4400);
});
