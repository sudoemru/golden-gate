/**
 * Meaning, not just words — an optional, local embedding layer for recall.
 *
 * Recall matches words. A question asked in Turkish about a fact written in
 * English shares none, and the unknown-topic gate then (correctly) answers
 * nothing. An embedding model maps both to nearby vectors. This file holds the
 * three pieces that make that possible without a dependency and without the
 * brain leaving the machine:
 *
 *   config    — `policy.embed` (home policy only) or `OPENGATE_EMBED=ollama`;
 *               OFF by default, and off means recall behaves exactly as before
 *   embedder  — Ollama's `/api/embed` over fetch; every failure is a result,
 *               never a throw that reaches an agent
 *   storage   — `fact_embeddings`, one Float32 BLOB per (fact, model), keyed
 *               to a hash of the text that was embedded so a changed fact is
 *               re-embedded rather than silently answered with an old vector
 *
 * Text is redacted BEFORE it is embedded. The model is local, but the vector is
 * stored next to the ledger, and a secret that cannot be embedded cannot be
 * approximately recovered from its vector either.
 */
import { createHash } from "node:crypto";
// node:http(s) are fetched with getBuiltinModule at the call site: a static `import { request }` makes Node build the
// module's ESM facade, which pulls undici in (~50 ms on every process that merely parses policy.json).
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import type { Memory } from "./memory.ts";
import { redact } from "./redact.ts";

/** Measured (notes K1.1): bge-m3 is multilingual — Turkish questions find English facts; nomic-embed-text barely moved hit@3. */
export const EMBED_DEFAULT_MODEL = "bge-m3";
/** Keep in step with embed-local.ts LOCAL_MODEL_ID / LOCAL_EMBED_TIMEOUT_MS (that file imports this one). */
export const LOCAL_MODEL_NAME = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const LOCAL_TIMEOUT_MS = 8000;
const DEFAULT_HOST = "http://127.0.0.1:11434";

/** One embedding call an agent waits on. Warm, a query takes ~15–35 ms on this machine (notes K1.1). */
export const EMBED_TIMEOUT_MS = 1500;
const EMBED_TIMEOUT_MAX_MS = 10_000;

export type EmbedConfig = { provider: "ollama" | "local"; model: string; host?: string; timeoutMs: number; floor?: number };

/** A broken config means no embeddings. It never throws and never half-applies. */
export function sanitizeEmbed(raw: unknown): EmbedConfig | undefined {
  try {
    if (!raw || typeof raw !== "object") return undefined;
    const o = raw as Record<string, unknown>;
    if (o.provider !== "ollama" && o.provider !== "local") return undefined;
    if (o.provider === "local") {
      // One pinned model (embed-local.ts); the model name is not configurable — its files are checksum-pinned.
      const t = typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? Math.min(EMBED_TIMEOUT_MAX_MS, Math.round(o.timeoutMs)) : LOCAL_TIMEOUT_MS;
      const out: EmbedConfig = { provider: "local", model: LOCAL_MODEL_NAME, timeoutMs: t };
      if (typeof o.floor === "number" && o.floor > 0 && o.floor < 1) out.floor = o.floor;
      return out;
    }
    const t = typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0
      ? Math.min(EMBED_TIMEOUT_MAX_MS, Math.round(o.timeoutMs)) : EMBED_TIMEOUT_MS;
    const model = typeof o.model === "string" && /^[\w.:/-]{1,100}$/.test(o.model) ? o.model : EMBED_DEFAULT_MODEL;
    const out: EmbedConfig = { provider: "ollama", model, timeoutMs: t };
    if (typeof o.host === "string" && /^https?:\/\/[^\s]+$/.test(o.host)) out.host = o.host;
    if (typeof o.floor === "number" && o.floor > 0 && o.floor < 1) out.floor = o.floor;
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Is semantic recall on, and with what? `OPENGATE_EMBED=off` wins over the
 * policy (a way to measure lexical-only without editing a file);
 * `OPENGATE_EMBED=local` turns on the in-process model (embed-local.ts, opt-in, downloaded by `opengate embed --local --yes`);
 * `OPENGATE_EMBED=ollama` turns it on with the policy's settings or the defaults.
 */
export function embedConfigFrom(policy: { embed?: EmbedConfig }, env: NodeJS.ProcessEnv = process.env): EmbedConfig | undefined {
  const e = (env.OPENGATE_EMBED ?? "").trim().toLowerCase();
  if (e === "off" || e === "0" || e === "none") return undefined;
  if (e === "local") return policy.embed?.provider === "local" ? policy.embed : sanitizeEmbed({ provider: "local" })!;
  if (e === "ollama" || e === "1" || e === "on") {
    return policy.embed ?? sanitizeEmbed({ provider: "ollama", model: env.OPENGATE_EMBED_MODEL })!;
  }
  return policy.embed;
}

export type EmbedKind = "query" | "document";

/** Texts in, one unit vector per text out — or a throw the caller turns into "lexical only". */
export type Embedder = {
  model: string;
  embed(texts: string[], kind: EmbedKind): Promise<Float32Array[]>;
  /**
   * Start the request now and say when it has left the process. Lets a caller
   * overlap the model's work with its own synchronous work (the lexical pool),
   * which a plain promise cannot: nothing is sent while the event loop is busy.
   */
  dispatch?(texts: string[], kind: EmbedKind): { sent: Promise<void>; done: Promise<Float32Array[]> };
};

/** nomic-embed-text is trained with task prefixes; without them query↔document similarity is flatter. */
const prefixed = (model: string, kind: EmbedKind, t: string): string =>
  /nomic/i.test(model) ? `${kind === "query" ? "search_query" : "search_document"}: ${t}` : t;

export function unit(v: ArrayLike<number>): Float32Array {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  const s = n > 0 ? 1 / Math.sqrt(n) : 0;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! * s;
  return out;
}

/** Cosine of two unit vectors: the dot product. Mismatched sizes are not similar. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += a[i]! * b[i]!;
  return d;
}

/** One JSON POST over node:http(s): `sent` settles once the body is flushed, `done` with the parsed reply. */
function postJson(url: string, body: string, timeoutMs: number): { sent: Promise<void>; done: Promise<unknown> } {
  let markSent: () => void = () => {};
  const sent = new Promise<void>((r) => { markSent = r; });
  const done = new Promise<unknown>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const fail = (e: unknown): void => { if (timer) clearTimeout(timer); markSent(); reject(e); };
    try {
      const u = new URL(url);
      const send = (u.protocol === "https:" ? process.getBuiltinModule("node:https") : process.getBuiltinModule("node:http")).request;
      const req = send(u, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", fail);
        res.on("end", () => {
          if (timer) clearTimeout(timer);
          if (res.statusCode !== 200) return reject(new Error(`embed: HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); }
        });
      });
      timer = setTimeout(() => req.destroy(new Error("embed: timeout")), timeoutMs);
      req.on("error", fail);
      req.on("finish", markSent);
      req.end(body);
    } catch (e) {
      fail(e);
    }
  });
  return { sent, done };
}

function vectorsOf(body: unknown, n: number): Float32Array[] {
  const e = (body as { embeddings?: unknown } | null)?.embeddings;
  if (!Array.isArray(e) || e.length !== n) throw new Error("embed: malformed response");
  return e.map((v) => {
    if (!Array.isArray(v) || !v.length || !v.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new Error("embed: malformed vector");
    }
    return unit(v as number[]);
  });
}

/** Ollama's `/api/embed`. Every text is redacted here as well — the one place text leaves this process. */
export function ollamaEmbedder(cfg: EmbedConfig, env: NodeJS.ProcessEnv = process.env): Embedder {
  const host = (cfg.host ?? env.OPENGATE_OLLAMA_HOST ?? DEFAULT_HOST).replace(/\/$/, "");
  const dispatch = (texts: string[], kind: EmbedKind): { sent: Promise<void>; done: Promise<Float32Array[]> } => {
    if (!texts.length) return { sent: Promise.resolve(), done: Promise.resolve([]) };
    const body = JSON.stringify({ model: cfg.model, input: texts.map((t) => prefixed(cfg.model, kind, redact(t))) });
    const r = postJson(`${host}/api/embed`, body, cfg.timeoutMs);
    return { sent: r.sent, done: r.done.then((b) => vectorsOf(b, texts.length)) };
  };
  return { model: cfg.model, dispatch, embed: (texts, kind) => dispatch(texts, kind).done };
}

/** What a fact is embedded as: its redacted content. (The stored hash is of the content itself — cheap to check on every recall.) */
export const embedText = (m: Pick<Memory, "content">): string => redact(m.content);
export const hashOf = (t: string): string => createHash("sha256").update(t).digest("hex").slice(0, 32);

export const toBlob = (v: Float32Array): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
export const fromBlob = (b: Uint8Array): Float32Array => {
  // Copy: the BLOB's buffer is not guaranteed to be 4-byte aligned.
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return new Float32Array(copy.buffer);
};

/** The `fact_embeddings` table (migration v17). A derived cache: every row can be recomputed from its fact. */
export class EmbeddingStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  /** Vectors for these facts under this model, only where the stored text hash still matches. */
  vectors(model: string, facts: Memory[]): Map<number, Float32Array> {
    const rows = this.db.prepare("SELECT memory_id, text_hash, vec FROM fact_embeddings WHERE model = ?").all(model) as
      Array<{ memory_id: number; text_hash: string; vec: Uint8Array }>;
    const want = new Map(facts.map((f) => [f.id, hashOf(f.content)]));
    const out = new Map<number, Float32Array>();
    for (const r of rows) if (want.get(r.memory_id) === r.text_hash) out.set(r.memory_id, fromBlob(r.vec));
    return out;
  }

  /** Facts with no current vector under this model, oldest first. */
  missing(model: string, facts: Memory[]): Memory[] {
    const have = this.vectors(model, facts);
    return facts.filter((f) => !have.has(f.id));
  }

  /** `content` is the fact as stored; its hash says which version of the fact this vector is of. */
  put(memoryId: number, model: string, content: string, vec: Float32Array): void {
    this.db.prepare(`INSERT INTO fact_embeddings (memory_id, model, dims, text_hash, vec, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(memory_id, model) DO UPDATE SET dims = excluded.dims, text_hash = excluded.text_hash, vec = excluded.vec, created_at = excluded.created_at`)
      .run(memoryId, model, vec.length, hashOf(content), toBlob(vec), new Date().toISOString());
  }

  /** How many of these facts have a current vector. */
  coverage(model: string, facts: Memory[]): { embedded: number; total: number } {
    return { embedded: this.vectors(model, facts).size, total: facts.length };
  }
}

export type EmbedRun = { embedded: number; failed: number; remaining: number; ms: number };

/**
 * Embed up to `cap` facts that have no current vector. Batched, and a failed
 * batch is counted rather than thrown: an embedding that could not be made is
 * a fact recall still finds by its words.
 */
export async function embedMissing(
  store: EmbeddingStore, embedder: Embedder, facts: Memory[], cap: number, batch = 16,
  /** Vectors already read for these facts; filled in place with what gets embedded. Saves a second read. */
  have?: Map<number, Float32Array>,
): Promise<EmbedRun> {
  const t0 = performance.now();
  const vecs = have ?? store.vectors(embedder.model, facts);
  const todo = facts.filter((f) => !vecs.has(f.id));
  const now = todo.slice(0, Math.max(0, cap));
  let embedded = 0;
  let failed = 0;
  for (let i = 0; i < now.length; i += batch) {
    const chunk = now.slice(i, i + batch);
    const texts = chunk.map(embedText);
    try {
      const out = await embedder.embed(texts, "document");
      chunk.forEach((m, j) => {
        store.put(m.id, embedder.model, m.content, out[j]!);
        vecs.set(m.id, out[j]!);
      });
      embedded += chunk.length;
    } catch {
      failed += chunk.length;
      break; // a down model will not be up for the next batch either
    }
  }
  return { embedded, failed, remaining: todo.length - embedded, ms: Math.round(performance.now() - t0) };
}
