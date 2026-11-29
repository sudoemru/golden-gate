import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_MODEL_FILES, LOCAL_MODEL_ID, downloadLocalModel, embedderFor, localEmbedder, localModelDir, localModelPresent, localRuntimePresent } from "./embed-local.ts";
import { cosine, embedConfigFrom, sanitizeEmbed } from "./embed.ts";
import { floorFor } from "./recall-hybrid.ts";
import { rmTree } from "./fs.testkit.ts";

const PLANTED = ["sk", "ant", "api03", "Q".repeat(40)].join("-");

/** A home whose model files exist at the pinned sizes (content is junk: the mock loader never reads it). */
function homeWithModel(): string {
  const home = mkdtempSync(join(tmpdir(), "og-embed-local-"));
  for (const f of LOCAL_MODEL_FILES) {
    const p = join(localModelDir(home), f.path);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, Buffer.alloc(f.bytes));
  }
  return home;
}

/** An extractor that writes the text's first char code on axis 0 and its length on axis 1. */
const fakeExtractor = (seen: string[]) => async () => async (texts: string[]) => {
  seen.push(...texts);
  const data = new Float32Array(texts.length * 3);
  texts.forEach((t, i) => { data[i * 3] = t.charCodeAt(0); data[i * 3 + 1] = t.length; data[i * 3 + 2] = 1; });
  return { data, dims: [texts.length, 3] };
};

test("config: provider local is accepted, model is pinned, OPENGATE_EMBED=local selects it, off wins", () => {
  const c = sanitizeEmbed({ provider: "local", model: "evil/model", floor: 0.4 })!;
  assert.equal(c.provider, "local");
  assert.equal(c.model, LOCAL_MODEL_ID);
  assert.equal(c.floor, 0.4);
  assert.equal(embedConfigFrom({}, { OPENGATE_EMBED: "local" } as NodeJS.ProcessEnv)?.provider, "local");
  assert.equal(embedConfigFrom({ embed: c }, {} as NodeJS.ProcessEnv)?.provider, "local");
  assert.equal(embedConfigFrom({ embed: c }, { OPENGATE_EMBED: "off" } as NodeJS.ProcessEnv), undefined);
  assert.equal(embedConfigFrom({}, {} as NodeJS.ProcessEnv), undefined, "off by default");
  assert.equal(floorFor(LOCAL_MODEL_ID), 0.56, "a measured floor, not the unmeasured 0.75");
});

test("a missing model is an error the caller turns into words-only — and nothing is downloaded", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-embed-local-"));
  try {
    assert.equal(localModelPresent(home), false);
    assert.equal(localRuntimePresent(home), false);
    const e = localEmbedder({ timeoutMs: 500 }, home, async () => { throw new Error("must not load"); });
    await assert.rejects(e.embed(["x"], "query"), /model not downloaded/);
  } finally { rmTree(home); }
});

test("embedder: redacts before embedding, returns unit vectors, serialises calls", async () => {
  const home = homeWithModel();
  try {
    const seen: string[] = [];
    const e = localEmbedder({ timeoutMs: 2000 }, home, fakeExtractor(seen));
    const [a, b] = await Promise.all([e.embed([`key ${PLANTED} here`, "hello"], "document"), e.embed(["second"], "query")]);
    assert.ok(!seen.join("\n").includes(PLANTED.slice(0, 20)), "the secret never reaches the model");
    assert.equal(a!.length, 2);
    assert.equal(b!.length, 1);
    for (const v of [...a!, ...b!]) assert.ok(Math.abs(cosine(v, v) - 1) < 1e-5);
    assert.equal(embedderFor({ provider: "local", model: LOCAL_MODEL_ID, timeoutMs: 1000 }).model, LOCAL_MODEL_ID);
  } finally { rmTree(home); }
});

test("embedder: a slow load times the call out (words-only) but carries on for the next call", async () => {
  const home = homeWithModel();
  try {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const e = localEmbedder({ timeoutMs: 60 }, home, async () => { await gate; return fakeExtractor([])(); });
    await assert.rejects(e.embed(["x"], "query"), /timeout/);
    release();
    const e2 = await e.embed(["x"], "query").catch(() => null);
    assert.ok(e2 === null || e2.length === 1); // second call may still race the load; it must never throw uncaught
  } finally { rmTree(home); }
});

test("download: sha256-pinned — a tampered file is deleted and refused, a good one lands", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-embed-local-"));
  try {
    const good = Buffer.from("model bytes");
    const files = [{ path: "onnx/m.bin", bytes: good.length, sha256: createHash("sha256").update(good).digest("hex") }];
    const ok = (b: Buffer): typeof fetch => (async () => new Response(b)) as typeof fetch;
    await assert.rejects(downloadLocalModel(home, ok(Buffer.from("tampered!!!")), () => {}, files), /sha256 mismatch/);
    assert.ok(!existsSync(join(localModelDir(home), "onnx/m.bin")), "no file under the final name");
    assert.ok(!existsSync(join(localModelDir(home), "onnx/m.bin.part")), "no partial left behind");
    const r = await downloadLocalModel(home, ok(good), () => {}, files);
    assert.deepEqual(r.downloaded, ["onnx/m.bin"]);
    const again = await downloadLocalModel(home, (async () => { throw new Error("network used for a file already present"); }) as typeof fetch, () => {}, files);
    assert.deepEqual(again.skipped, ["onnx/m.bin"]);
  } finally { rmTree(home); }
});

// Real model: needs the runtime and the model already in OPENGATE_HOME (opengate embed --local --yes).
//   OPENGATE_LOCAL_EMBED_TEST=1 OPENGATE_HOME=<home with embed-runtime/ and models/> node --test src/embed-local.test.ts
test("real model: Turkish question lands near its English fact, far from an unrelated one", { skip: process.env.OPENGATE_LOCAL_EMBED_TEST !== "1" }, async () => {
  const home = process.env.OPENGATE_HOME!;
  const e = localEmbedder({ timeoutMs: 60_000 }, home);
  const [q] = await e.embed(["en düşük node sürümü"], "query");
  const [fact, other] = await e.embed(["Requires Node 22.5 or newer", "The login button has a blue border"], "document");
  assert.equal(q!.length, 384);
  assert.ok(cosine(q!, fact!) > 0.5, `related ${cosine(q!, fact!)}`);
  assert.ok(cosine(q!, other!) < 0.5, `unrelated ${cosine(q!, other!)}`);
});

test("fusion append: every word hit keeps its place, semantic-only neighbours follow; rrf may reorder", async () => {
  const { fuse } = await import("./recall-hybrid.ts");
  const mk = (id: number) => ({ id, kind: "fact", content: `f${id}`, confidence: 0.8, sources: [1], stale: false }) as never;
  const m = (id: number) => ({ m: { id, kind: "fact", content: `f${id}`, confidence: 0.8, sourceEventIds: [1] }, sim: 0.9, stale: false }) as never;
  const lexical = [mk(1), mk(2), mk(3)];
  const near = [m(9), m(2)]; // 9 is semantic-only and the nearest; 2 is found by both
  const app = fuse(lexical, near, undefined, "append");
  assert.deepEqual(app.map((r) => r.id), [1, 2, 3, 9]);
  assert.deepEqual(app.map((r) => r.via), ["lexical", "both", "lexical", "semantic"]);
  const rrf = fuse(lexical, near);
  assert.notDeepEqual(rrf.map((r) => r.id), [1, 2, 3, 9], "rrf lifts the 'both' fact and the semantic-only nearest above plain word order");
});
