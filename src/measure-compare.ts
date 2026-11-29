/**
 * Compare two measurement results (NB-002): may the difference between them be read as a change?
 *
 * A result carries its stamp at `.meta.stamp` (ablation results) or `.stamp` (batteries). Its numbers are a
 * flat `metrics` record, or — for an ablation result without one — `lift.<family>` taken from `report[]`.
 * Deltas are computed ONLY when the stamps say COMPARABLE: a number across a BREAK or an UNKNOWN is not a
 * measurement and is never printed. Shared by `opengate measure compare` and scripts/measure-compare.mjs.
 */
import { compareStamps, digest, type Comparison } from "./measure-stamp.ts";

export type MetricDelta = { key: string; family?: string; before: number | null; after: number | null; delta: number | null };
export type ResultComparison = Comparison & { deltas: MetricDelta[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function stampOf(result: unknown): unknown {
  if (!isObj(result)) return undefined;
  return (isObj(result.meta) ? result.meta.stamp : undefined) ?? result.stamp;
}

/** sha256 of the stamp's canonical JSON, or null when the result has none. */
export function stampDigest(result: unknown): string | null {
  const s = stampOf(result);
  return isObj(s) ? digest(s) : null;
}

/** The result's numbers by key: its own `metrics`, else `lift.<family>` from an ablation `report[]`. */
export function metricsOf(result: unknown): Map<string, number | null> {
  const out = new Map<string, number | null>();
  if (!isObj(result)) return out;
  if (isObj(result.metrics)) {
    for (const [k, v] of Object.entries(result.metrics)) out.set(k, num(v));
    return out;
  }
  if (Array.isArray(result.report)) {
    for (const f of result.report) {
      if (!isObj(f) || typeof f.family !== "string") continue;
      out.set(`lift.${f.family}`, isObj(f.lift) ? num(f.lift.lift) : null);
    }
  }
  return out;
}

export function compareResults(a: unknown, b: unknown): ResultComparison {
  const cmp = compareStamps(stampOf(a), stampOf(b));
  const deltas: MetricDelta[] = [];
  if (cmp.verdict === "COMPARABLE") {
    const ma = metricsOf(a), mb = metricsOf(b);
    for (const key of new Set([...ma.keys(), ...mb.keys()])) {
      const before = ma.get(key) ?? null, after = mb.get(key) ?? null;
      const d: MetricDelta = { key, before, after, delta: before === null || after === null ? null : after - before };
      if (key.startsWith("lift.")) d.family = key.slice("lift.".length);
      deltas.push(d);
    }
  }
  return { ...cmp, deltas };
}

/** 0 COMPARABLE · 1 BREAK · 2 UNKNOWN (3 is the caller's: usage or an unreadable file). */
export function exitCodeOf(c: Comparison): number {
  return c.verdict === "COMPARABLE" ? 0 : c.verdict === "BREAK" ? 1 : 2;
}

const pp = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(1)}`);
const plain = (v: number | null) => (v === null ? "—" : String(Number(v.toFixed(4))));
const signed = (v: number | null) => (v === null ? "—" : `${v >= 0 ? "+" : ""}${plain(v)}`);

/** Human text: verdict, reasons, notes, then one line per metric (ablation lifts in pp, as before). */
export function renderComparison(c: ResultComparison, label = "measure-compare"): string {
  const lines = [`${label}: ${c.verdict}`];
  for (const r of c.reasons) lines.push(`  - ${r}`);
  for (const n of c.notes) lines.push(`  · ${n}`);
  const width = Math.max(10, ...c.deltas.filter((d) => d.family === undefined).map((d) => d.key.length));
  for (const d of c.deltas) {
    if (d.family !== undefined) lines.push(`  ${d.family.padEnd(10)} lift ${pp(d.before)} → ${pp(d.after)} pp (Δ ${pp(d.delta)})`);
    else lines.push(`  ${d.key.padEnd(width)} ${plain(d.before)} → ${plain(d.after)} (Δ ${signed(d.delta)})`);
  }
  if (c.verdict !== "COMPARABLE") lines.push("  no delta printed: the two results did not measure the same thing");
  return lines.join("\n");
}

