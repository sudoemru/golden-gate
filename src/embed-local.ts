/**
 * Meaning without a daemon — an opt-in, in-process embedder for machines that
 * have no Ollama.
 *
 * Measured (docs/measurement.md §5.81, scripts/recall-bench-local.mjs): a small
 * multilingual sentence model (paraphrase-multilingual-MiniLM-L12-v2, int8 ONNX,
 * ~118 MB) run by transformers.js on the CPU closes vocabulary gaps and
 * Turkish→English questions, with the distractor floor still silent.
 *
 * THREE RULES, because the product is "keyless, local, private":
 *   - NEVER on the gate's hot path. Only recall / search / `opengate embed` use it.
 *   - NEVER network without consent. The model is fetched by `opengate embed --local --yes`
 *     alone, from a fixed URL, and every file must match the sha256 pinned below or it is
 *     deleted. At run time remote loading is switched off: a missing model is "words only".
 *   - NEVER a hard dependency. The runtime (@huggingface/transformers, ~700 MB with its
 *     native onnxruntime) is installed by the operator into `<home>/embed-runtime`; if it
 *     is not there this embedder simply fails and recall stays lexical.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { type Embedder, type EmbedConfig, type EmbedKind, LOCAL_MODEL_NAME, ollamaEmbedder, unit } from "./embed.ts";
import { opengateHome } from "./ledger.ts";
import { redact } from "./redact.ts";

export const LOCAL_MODEL_ID = LOCAL_MODEL_NAME;
const BASE_URL = `https://huggingface.co/${LOCAL_MODEL_ID}/resolve/main/`;

/** The model, file by file. A file whose bytes do not hash to this is not the model. */
export const LOCAL_MODEL_FILES: ReadonlyArray<{ path: string; bytes: number; sha256: string }> = [
  { path: "config.json", bytes: 673, sha256: "05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7" },
  { path: "tokenizer_config.json", bytes: 496, sha256: "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2" },
  { path: "tokenizer.json", bytes: 17082913, sha256: "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441" },
  { path: "onnx/model_quantized.onnx", bytes: 118308126, sha256: "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc" },
];

export const localModelsRoot = (home = opengateHome()): string => join(home, "models");
export const localModelDir = (home = opengateHome()): string => join(localModelsRoot(home), ...LOCAL_MODEL_ID.split("/"));
export const localRuntimeDir = (home = opengateHome()): string => join(home, "embed-runtime");
export const LOCAL_RUNTIME_INSTALL = (home = opengateHome()): string =>
  `npm install --prefix "${localRuntimeDir(home)}" @huggingface/transformers`;

/** Cheap check: every file present at its pinned size. (`verifyLocalModel` hashes.) */
export function localModelPresent(home = opengateHome()): boolean {
  const dir = localModelDir(home);
  return LOCAL_MODEL_FILES.every((f) => {
    try { return statSync(join(dir, f.path)).size === f.bytes; } catch { return false; }
  });
}

export function localRuntimePresent(home = opengateHome()): boolean {
  try {
    createRequire(join(localRuntimeDir(home), "package.json")).resolve("@huggingface/transformers");
    return true;
  } catch { return false; }
}

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  await streamPipeline(createReadStream(path), h);
  return h.digest("hex");
}

/** Hash every file. Returns the paths that do not match (empty = the model is the pinned one). */
export async function verifyLocalModel(home = opengateHome()): Promise<string[]> {
  const bad: string[] = [];
  for (const f of LOCAL_MODEL_FILES) {
    try { if ((await sha256File(join(localModelDir(home), f.path))) !== f.sha256) bad.push(f.path); } catch { bad.push(f.path); }
  }
  return bad;
}

export type DownloadResult = { downloaded: string[]; skipped: string[] };

/**
 * Fetch the model. The ONLY network call in this file, reached only from the
 * explicit CLI command with `--yes`. Each file streams to `<name>.part`, is hashed,
 * and is renamed into place only on a match; a mismatch deletes it and throws.
 */
export async function downloadLocalModel(
  home = opengateHome(),
  fetchImpl: typeof fetch = fetch,
  log: (s: string) => void = () => {},
  files: ReadonlyArray<{ path: string; bytes: number; sha256: string }> = LOCAL_MODEL_FILES,
): Promise<DownloadResult> {
  const out: DownloadResult = { downloaded: [], skipped: [] };
  for (const f of files) {
    const dest = join(localModelDir(home), f.path);
    if (existsSync(dest) && statSync(dest).size === f.bytes && (await sha256File(dest)) === f.sha256) { out.skipped.push(f.path); continue; }
    mkdirSync(dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    log(`  ${f.path} (${(f.bytes / 1e6).toFixed(1)} MB)`);
    const res = await fetchImpl(BASE_URL + f.path, { redirect: "follow" });
    if (!res.ok || !res.body) throw new Error(`download ${f.path}: HTTP ${res.status}`);
    const h = createHash("sha256");
    const tee = Readable.fromWeb(res.body as never);
    tee.on("data", (c: Buffer) => h.update(c));
    try {
      await streamPipeline(tee, createWriteStream(part));
      if (h.digest("hex") !== f.sha256) throw new Error(`download ${f.path}: sha256 mismatch — refusing the file`);
      renameSync(part, dest);
    } catch (e) {
      try { unlinkSync(part); } catch { /* nothing to clean */ }
      throw e;
    }
    out.downloaded.push(f.path);
  }
  return out;
}

type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<{ data: Float32Array | number[]; dims: number[] }>;
/** Test seam: how the extractor is made. The default loads transformers.js from the operator's runtime dir. */
export type ExtractorLoader = () => Promise<Extractor>;

async function loadTransformers(home: string): Promise<Extractor> {
  const req = createRequire(join(localRuntimeDir(home), "package.json"));
  // Not a dependency of this package: typed by hand, resolved from the operator's runtime dir.
  const mod = await import(pathToFileURL(req.resolve("@huggingface/transformers")).href) as {
    env: { allowRemoteModels: boolean; allowLocalModels: boolean; localModelPath: string };
    pipeline(task: string, model: string, opts: { dtype: string }): Promise<unknown>;
  };
  mod.env.allowRemoteModels = false; // never network at run time
  mod.env.allowLocalModels = true;
  mod.env.localModelPath = localModelsRoot(home);
  const p = await mod.pipeline("feature-extraction", LOCAL_MODEL_ID, { dtype: "q8" });
  return p as unknown as Extractor;
}

const MAX_CHARS = 1000;

/**
 * The in-process embedder. The model loads on first use (~3–5 s warm disk cache) and
 * stays loaded; a call that cannot wait that long fails by `cfg.timeoutMs` like any
 * embedder — recall answers by words — while the load carries on for the next call.
 */
export function localEmbedder(cfg: Pick<EmbedConfig, "timeoutMs">, home = opengateHome(), loader?: ExtractorLoader): Embedder {
  let ready: Promise<Extractor> | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  const load = (): Promise<Extractor> => {
    if (!localModelPresent(home)) return Promise.reject(new Error("local embed: model not downloaded — run `opengate embed --local --yes`"));
    ready ??= (loader ?? (() => loadTransformers(home)))().catch((e) => { ready = undefined; throw e; });
    return ready;
  };
  const run = async (texts: string[]): Promise<Float32Array[]> => {
    const ex = await load();
    const o = await ex(texts.map((t) => redact(t).slice(0, MAX_CHARS)), { pooling: "mean", normalize: true });
    const d = o.dims[1]!;
    if (!d || o.dims[0] !== texts.length) throw new Error("local embed: malformed output");
    return texts.map((_, i) => unit(Array.prototype.slice.call(o.data, i * d, (i + 1) * d) as number[]));
  };
  return {
    model: LOCAL_MODEL_ID,
    embed(texts: string[], _kind: EmbedKind): Promise<Float32Array[]> {
      if (!texts.length) return Promise.resolve([]);
      // One pipeline call at a time: the extractor is not re-entrant.
      const work = chain.then(() => run(texts));
      chain = work.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("local embed: timeout")), cfg.timeoutMs); timer.unref?.(); });
      return Promise.race([work, limit]).finally(() => clearTimeout(timer));
    },
  };
}

/** The embedder a config asks for: local in-process, or Ollama. */
export function embedderFor(cfg: EmbedConfig, env: NodeJS.ProcessEnv = process.env): Embedder {
  return cfg.provider === "local" ? localEmbedder(cfg) : ollamaEmbedder(cfg, env);
}
