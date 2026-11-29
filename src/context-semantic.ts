/**
 * Semantic evidence for `context --task` from vectors that are ALREADY stored (`fact_embeddings`): only the task is embedded at
 * question time (one short text, ~15–35 ms warm), never the candidates. Cosines come back per fact id; the compiler fuses them
 * with the lexical score (context-task.ts) and only looks up the facts it is ranking, so superseded facts need no filtering here.
 * Any failure is `null` = words only, and the report says so.
 *
 * Reading ~9000 vectors (1024 floats each) is the cost of a question (~100 ms cold), so a long-lived process (the MCP server)
 * keeps the matrix and re-reads it only when the table changed.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { fromBlob, type Embedder } from "./embed.ts";

type Matrix = { sig: string; dims: number; ids: Int32Array; mat: Float32Array };
const cache = new WeakMap<DatabaseSync, Map<string, Matrix>>();

function load(db: DatabaseSync, model: string): Matrix | null {
  const head = db.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS at, MAX(memory_id) AS top FROM fact_embeddings WHERE model = ?").get(model) as { n: number; at: string | null; top: number | null };
  if (!head.n) return null;
  const sig = `${head.n}:${head.at}:${head.top}`;
  const byModel = cache.get(db) ?? new Map<string, Matrix>();
  const hit = byModel.get(model);
  if (hit && hit.sig === sig) return hit;
  const ids: number[] = [];
  const vecs: Float32Array[] = [];
  for (const r of db.prepare("SELECT memory_id AS id, vec FROM fact_embeddings WHERE model = ?").iterate(model) as Iterable<{ id: number; vec: Uint8Array }>) {
    ids.push(r.id);
    vecs.push(fromBlob(r.vec));
  }
  const dims = vecs[0]?.length ?? 0;
  const good = vecs.map((v, i) => (v.length === dims ? i : -1)).filter((i) => i >= 0);
  const mat = new Float32Array(good.length * dims);
  good.forEach((src, k) => mat.set(vecs[src]!, k * dims));
  const m: Matrix = { sig, dims, ids: Int32Array.from(good.map((i) => ids[i]!)), mat };
  byModel.set(model, m);
  cache.set(db, byModel);
  return m;
}

/** Cosine of the task to every fact with a stored vector under the embedder's model; null when the model cannot answer. */
export async function factSimilarity(ledger: Ledger, embedder: Embedder, task: string): Promise<Map<number, number> | null> {
  try {
    const [q] = await embedder.embed([task], "query");
    if (!q) return null;
    const m = load(ledger.database, embedder.model);
    if (!m || m.dims !== q.length) return null;
    const out = new Map<number, number>();
    for (let k = 0; k < m.ids.length; k++) {
      let d = 0;
      const off = k * m.dims;
      for (let i = 0; i < m.dims; i++) d += q[i]! * m.mat[off + i]!;
      out.set(m.ids[k]!, d);
    }
    return out;
  } catch {
    return null;
  }
}
