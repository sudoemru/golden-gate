import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  EMBED_DEFAULT_MODEL, EMBED_TIMEOUT_MS, EmbeddingStore, cosine, embedConfigFrom, embedMissing, ollamaEmbedder,
  sanitizeEmbed, unit, type Embedder,
} from "./embed.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import { rmTree } from "./fs.testkit.ts";

// Built at runtime so no credential-shaped literal sits in the source.
const PLANTED = ["sk", "ant", "api03", "Q".repeat(40)].join("-");
const PLANTED_HEAD = PLANTED.slice(0, 20);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-embed-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  const e = ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: "/p/a.ts" } } });
  const store = new MemoryStore(ledger);
  const add = (content: string) => store.add({ kind: "fact", content, scope: "/p", confidence: 0.8, sourceEventIds: [e.id] });
  return { dir, path, ledger, store, add, embeddings: new EmbeddingStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}

/** Records every text it was sent; each vector is the text's length on one axis — enough to round-trip. */
function recordingEmbedder(fail = false): Embedder & { seen: string[] } {
  const seen: string[] = [];
  return {
    model: "fake",
    seen,
    async embed(texts) {
      if (fail) throw new Error("down");
      seen.push(...texts);
      return texts.map((t) => unit([t.length, 1, 0]));
    },
  };
}

test("sanitizeEmbed: ollama only, a default model, a clamped timeout, a floor only inside (0,1); anything else is off", () => {
  assert.deepEqual(sanitizeEmbed({ provider: "ollama" }), { provider: "ollama", model: EMBED_DEFAULT_MODEL, timeoutMs: EMBED_TIMEOUT_MS });
  assert.equal(sanitizeEmbed({ provider: "ollama", model: "nomic-embed-text" })!.model, "nomic-embed-text");
  assert.equal(sanitizeEmbed({ provider: "ollama", timeoutMs: 1e9 })!.timeoutMs, 10_000);
  assert.equal(sanitizeEmbed({ provider: "ollama", floor: 0.6 })!.floor, 0.6);
  assert.equal(sanitizeEmbed({ provider: "ollama", floor: 1.5 })!.floor, undefined);
  assert.equal(sanitizeEmbed({ provider: "ollama", model: "bad model; x" })!.model, EMBED_DEFAULT_MODEL);
  assert.equal(sanitizeEmbed({ provider: "openai" }), undefined);
  assert.equal(sanitizeEmbed("ollama"), undefined);
  assert.equal(sanitizeEmbed(null), undefined);
});

test("embedConfigFrom: off by default; OPENGATE_EMBED=ollama turns it on; OPENGATE_EMBED=off wins over the policy", () => {
  const policy = { embed: sanitizeEmbed({ provider: "ollama", model: "nomic-embed-text" }) };
  assert.equal(embedConfigFrom({}, {}), undefined);
  assert.equal(embedConfigFrom(policy, {})!.model, "nomic-embed-text");
  assert.equal(embedConfigFrom(policy, { OPENGATE_EMBED: "off" }), undefined);
  assert.equal(embedConfigFrom({}, { OPENGATE_EMBED: "ollama" })!.model, EMBED_DEFAULT_MODEL);
  assert.equal(embedConfigFrom({}, { OPENGATE_EMBED: "ollama", OPENGATE_EMBED_MODEL: "nomic-embed-text" })!.model, "nomic-embed-text");
});

test("migration v17 creates fact_embeddings on a fresh ledger", () => {
  const f = fixture();
  const raw = new DatabaseSync(f.path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  const cols = (raw.prepare("PRAGMA table_info(fact_embeddings)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.deepEqual(cols, ["memory_id", "model", "dims", "text_hash", "vec", "created_at"]);
  raw.close();
  f.cleanup();
});

test("vectors round-trip through the BLOB, per model; a fact whose text changed is unembedded again", async () => {
  const f = fixture();
  const a = f.add("the ledger lives in a sqlite file");
  const b = f.add("tests run with node --test");
  const emb = recordingEmbedder();
  const run = await embedMissing(f.embeddings, emb, [a, b], Infinity);
  assert.deepEqual({ embedded: run.embedded, failed: run.failed, remaining: run.remaining }, { embedded: 2, failed: 0, remaining: 0 });
  const got = f.embeddings.vectors("fake", [a, b]);
  assert.equal(got.size, 2);
  assert.ok(Math.abs(cosine(got.get(a.id)!, unit([a.content.length, 1, 0])) - 1) < 1e-6);
  assert.equal(f.embeddings.vectors("other-model", [a, b]).size, 0);
  // Same id, different text (as a rewrite would leave it): the old vector no longer counts.
  const changed = { ...a, content: "the ledger moved" };
  assert.deepEqual(f.embeddings.missing("fake", [changed, b]).map((m) => m.id), [a.id]);
  assert.deepEqual(f.embeddings.coverage("fake", [changed, b]), { embedded: 1, total: 2 });
  f.cleanup();
});

test("embedMissing honours its cap, counts a failure instead of throwing, and never embeds a planted credential", async () => {
  const f = fixture();
  const facts = [f.add(`the deploy key is ${PLANTED}`), f.add("fact two"), f.add("fact three")];
  const emb = recordingEmbedder();
  const one = await embedMissing(f.embeddings, emb, facts, 1);
  assert.deepEqual({ embedded: one.embedded, remaining: one.remaining }, { embedded: 1, remaining: 2 });
  assert.equal(emb.seen.length, 1);
  assert.ok(!emb.seen[0]!.includes(PLANTED_HEAD), "a credential reached the embedder");
  const down = await embedMissing(f.embeddings, recordingEmbedder(true), facts, Infinity);
  assert.deepEqual({ embedded: down.embedded, failed: down.failed, remaining: down.remaining }, { embedded: 0, failed: 2, remaining: 2 });
  f.cleanup();
});

/** A stand-in Ollama on a random local port. */
async function fakeOllama(reply: (body: { model: string; input: string[] }, res: ServerResponse) => void) {
  const bodies: Array<{ model: string; input: string[] }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw) as { model: string; input: string[] };
      bodies.push(body);
      assert.equal(req.url, "/api/embed");
      reply(body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    host, bodies,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

test("ollamaEmbedder: posts the model and redacted, task-prefixed text; returns unit vectors; says when the request left", async () => {
  const o = await fakeOllama((body, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ embeddings: body.input.map(() => [3, 4]) }));
  });
  const e = ollamaEmbedder({ provider: "ollama", model: "nomic-embed-text", host: o.host, timeoutMs: 2000 });
  const d = e.dispatch!([`where is ${PLANTED}`], "query");
  await d.sent;
  const [v] = await d.done;
  assert.ok(Math.abs(v![0]! - 0.6) < 1e-6 && Math.abs(v![1]! - 0.8) < 1e-6);
  assert.equal(o.bodies[0]!.model, "nomic-embed-text");
  assert.match(o.bodies[0]!.input[0]!, /^search_query: where is /);
  assert.ok(!o.bodies[0]!.input[0]!.includes(PLANTED_HEAD));
  await e.embed(["a document"], "document");
  assert.match(o.bodies[1]!.input[0]!, /^search_document: /);
  // Other models get the text as it is.
  const m3 = ollamaEmbedder({ provider: "ollama", model: "bge-m3", host: o.host, timeoutMs: 2000 });
  await m3.embed(["plain"], "query");
  assert.equal(o.bodies[2]!.input[0], "plain");
  await o.close();
});

test("ollamaEmbedder: an HTTP error, a malformed reply, a hang and a dead port all reject — the caller decides what that means", async () => {
  const bad = await fakeOllama((_b, res) => { res.statusCode = 500; res.end("{}"); });
  await assert.rejects(ollamaEmbedder({ provider: "ollama", model: "m", host: bad.host, timeoutMs: 2000 }).embed(["x"], "query"), /HTTP 500/);
  await bad.close();
  const wrong = await fakeOllama((_b, res) => { res.end(JSON.stringify({ embeddings: [["a"]] })); });
  await assert.rejects(ollamaEmbedder({ provider: "ollama", model: "m", host: wrong.host, timeoutMs: 2000 }).embed(["x"], "query"), /malformed/);
  await wrong.close();
  const hang = await fakeOllama(() => { /* never answers */ });
  const t0 = Date.now();
  await assert.rejects(ollamaEmbedder({ provider: "ollama", model: "m", host: hang.host, timeoutMs: 150 }).embed(["x"], "query"), /timeout/);
  assert.ok(Date.now() - t0 < 2000);
  await hang.close();
  const dead = ollamaEmbedder({ provider: "ollama", model: "m", host: "http://127.0.0.1:9", timeoutMs: 500 });
  const d = dead.dispatch!(["x"], "query");
  await d.sent; // settles even when the request never left
  await assert.rejects(d.done);
});
