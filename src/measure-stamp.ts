/**
 * Measurement stamp (NB-002): what a run measured, how it was scored and under which conditions, recorded
 * in the result itself — so whether two results may be compared is computed, not remembered.
 *
 * `compareStamps` answers COMPARABLE (same workload, estimator and conditions: a difference between the
 * two is a real change), BREAK (one of them differs: the difference is not a delta and is not printed) or
 * UNKNOWN (a stamp is missing or unreadable — never assumed comparable). The code under test is recorded
 * but never a BREAK: it is what a before/after comparison is about. No runtime dependencies.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { canonicalJson } from "./canonical-json.ts";

export const STAMP_VERSION = 1;

export type MeasureStamp = {
  v: number;
  /** Digest of every input that defines what was measured (task set, battery file, distractors). */
  workload: Record<string, string>;
  /** How results become a number: estimator name, version and parameters. */
  estimator: { name: string; version: number; params: Record<string, unknown> };
  /** Conditions that change the answer (lane, model, runs per arm…). */
  conditions: Record<string, string | number | boolean | null>;
  /** Recorded, never a BREAK: the code measured, and the host it ran on. */
  code: { head: string | null; dirty: boolean | null };
  host: { node: string; platform: string };
};

export type Verdict = "COMPARABLE" | "BREAK" | "UNKNOWN";
export type Comparison = { verdict: Verdict; reasons: string[]; notes: string[] };

export function digest(value: unknown): string {
  const text = typeof value === "string" || Buffer.isBuffer(value) ? value : canonicalJson(value);
  return createHash("sha256").update(text).digest("hex");
}

/** HEAD and whether tracked files differ from it; nulls outside a git checkout or without git. */
export function gitCode(cwd: string): MeasureStamp["code"] {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim() !== "";
    return { head, dirty };
  } catch {
    return { head: null, dirty: null };
  }
}

export function measureStamp(o: { workload: MeasureStamp["workload"]; estimator: MeasureStamp["estimator"]; conditions: MeasureStamp["conditions"]; cwd: string }): MeasureStamp {
  return { v: STAMP_VERSION, workload: o.workload, estimator: o.estimator, conditions: o.conditions, code: gitCode(o.cwd), host: { node: process.version, platform: process.platform } };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function readable(s: unknown): s is MeasureStamp {
  return isObj(s) && typeof s.v === "number" && isObj(s.workload) && isObj(s.estimator) && typeof s.estimator.name === "string"
    && isObj(s.conditions) && isObj(s.code) && isObj(s.host);
}

/** Keys whose values differ between two flat records, both directions, sorted. */
function differing(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  return keys.filter((k) => !Object.hasOwn(a, k) || !Object.hasOwn(b, k) || canonicalJson(a[k]) !== canonicalJson(b[k]));
}

export function compareStamps(a: unknown, b: unknown): Comparison {
  if (!readable(a) || !readable(b)) {
    const which = [!readable(a) ? "first" : null, !readable(b) ? "second" : null].filter(Boolean).join(" and ");
    return { verdict: "UNKNOWN", reasons: [`no readable measurement stamp in the ${which} result`], notes: [] };
  }
  if (a.v !== b.v) return { verdict: "UNKNOWN", reasons: [`stamp versions differ (${a.v} vs ${b.v})`], notes: [] };
  const reasons: string[] = [];
  for (const k of differing(a.workload, b.workload)) reasons.push(`workload '${k}' differs`);
  if (a.estimator.name !== b.estimator.name || a.estimator.version !== b.estimator.version) {
    reasons.push(`estimator differs (${a.estimator.name} v${a.estimator.version} vs ${b.estimator.name} v${b.estimator.version})`);
  }
  for (const k of differing(a.estimator.params, b.estimator.params)) reasons.push(`estimator parameter '${k}' differs`);
  for (const k of differing(a.conditions, b.conditions)) reasons.push(`condition '${k}' differs (${canonicalJson(a.conditions[k] ?? null)} vs ${canonicalJson(b.conditions[k] ?? null)})`);
  const notes: string[] = [];
  const code = (c: MeasureStamp["code"]) => (c.head ? `${c.head.slice(0, 9)}${c.dirty ? "+dirty" : ""}` : "unknown");
  notes.push(`code: ${code(a.code)} → ${code(b.code)}`);
  if (a.code.dirty || b.code.dirty) notes.push("a dirty tree was measured: that side's code cannot be reproduced exactly");
  if (a.host.node !== b.host.node || a.host.platform !== b.host.platform) notes.push(`host differs (${a.host.platform} ${a.host.node} vs ${b.host.platform} ${b.host.node})`);
  return { verdict: reasons.length ? "BREAK" : "COMPARABLE", reasons, notes };
}
