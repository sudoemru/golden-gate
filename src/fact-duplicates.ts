/**
 * Finding the facts that say the same thing — without a model.
 *
 * Distillation learns from whatever a session touched, so a stable truth is
 * learned again every time someone runs the tests: measured 20.09.2026, one
 * project's brain held "tests run with npm test" seven times. Duplicates cost
 * recall its budget (five facts, 800 tokens) and drown everything that compares
 * facts — `judge conflicts` could not reach a known contradiction through them,
 * and a local model asked to separate them called duplicates contradictions.
 *
 * Saying the same thing is a question about words, and words need no judge:
 * rarity-weighted overlap of crudely stemmed terms. What DOES need judgement is
 * the near-duplicate that differs in a number or a count — "1083 passing tests"
 * beside "1128", "seven adapters" beside "eight". That is a stale version or a
 * contradiction, the newer one is not always the right one (it was not, on
 * 20.09), and so it is never proposed for supersession: it is listed, with what
 * differs, for a person to read.
 *
 * Proposes; applies nothing. The output is `opengate fact supersede` lines.
 */
import { words } from "./recall.ts";
import { inScope } from "./fact-grade.ts";
import type { Memory } from "./memory.ts";

/**
 * Weighted overlap at or above which two facts are the same statement.
 * Measured on a real brain of 305 facts (docs/measurement.md, 20.09.2026): at 0.5 all 14
 * groups were genuine duplicates; at 0.4 the first wrong ones appear
 * (`maintain.ts` beside `maintain.test.ts`, two different exported functions)
 * and single-link clustering starts chaining build facts into test facts.
 */
export const DUPLICATE_MIN = 0.5;

const NUMBER_WORDS = new Set(["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "no", "none", "only", "never", "always", "not"]);
const numberish = (t: string): boolean => /\p{N}/u.test(t) || NUMBER_WORDS.has(t);

/**
 * Six letters is enough to make "operator"/"operators" and "communicate"/
 * "communication" one term and keep "commit"/"comments" apart. Anything with a
 * digit is left whole: "1083" and "1128" must never meet.
 */
const ZERO = new Set(["no", "none", "zero"]);
// "zero runtime dependencies" and "no runtime dependencies" are one claim (seen on the real brain).
const stem = (t: string): string => (ZERO.has(t) ? "zero" : numberish(t) ? t : t.slice(0, 6));

// `words` drops a few of these as stop words; a negation or a count must survive.
const termsOf = (m: Memory): Set<string> => {
  const out = new Set(words(m.content).map(stem));
  for (const w of m.content.toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (NUMBER_WORDS.has(w)) out.add(stem(w));
  return out;
};

type Weights = (t: string) => number;

function weights(sets: Set<string>[]): Weights {
  const df = new Map<string, number>();
  for (const set of sets) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  return (t) => Math.log(1 + sets.length / (df.get(t) ?? 1));
}

function overlap(a: Set<string>, b: Set<string>, w: Weights): number {
  let shared = 0, union = 0;
  for (const t of a) { const x = w(t); union += x; if (b.has(t)) shared += x; }
  for (const t of b) if (!a.has(t)) union += w(t);
  return union ? shared / union : 0;
}

/** For tests and for measuring: the similarity of two facts within a corpus. */
export function similarity(a: Memory, b: Memory, corpus: Memory[]): number {
  return overlap(termsOf(a), termsOf(b), weights(corpus.map(termsOf)));
}

export type DuplicateReport = {
  /** Same statement: `keep` is the newest, `retire` the rest, oldest first. */
  same: { keep: number; retire: number[]; similarity: number }[];
  /** Same statement except for a number, a count or a negation. Never proposed. */
  differs: { newer: number; older: number; similarity: number; onlyNewer: string[]; onlyOlder: string[] }[];
  facts: number;
};

export function findDuplicates(facts: Memory[], opts: { scope?: string; min?: number }): DuplicateReport {
  const min = opts.min ?? DUPLICATE_MIN;
  const standing = facts.filter((m) => m.supersededBy === null && inScope(m.scope, opts.scope)).sort((a, b) => a.id - b.id);
  const sets = standing.map(termsOf);
  const w = weights(sets);

  const parent = standing.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const best = new Map<number, number>();
  const differs: DuplicateReport["differs"] = [];

  for (let i = 0; i < standing.length; i++) {
    for (let j = i + 1; j < standing.length; j++) {
      if (standing[i]!.kind !== standing[j]!.kind) continue;
      const sim = overlap(sets[i]!, sets[j]!, w);
      if (sim < min) continue;
      const onlyOlder = [...sets[i]!].filter((t) => !sets[j]!.has(t) && numberish(t)).sort();
      const onlyNewer = [...sets[j]!].filter((t) => !sets[i]!.has(t) && numberish(t)).sort();
      if (onlyOlder.length || onlyNewer.length) {
        differs.push({ newer: standing[j]!.id, older: standing[i]!.id, similarity: sim, onlyNewer, onlyOlder });
        continue;
      }
      const a = find(i), b = find(j);
      if (a !== b) parent[a] = b;
      for (const k of [i, j]) best.set(k, Math.max(best.get(k) ?? 0, sim));
    }
  }

  const clusters = new Map<number, number[]>();
  for (let i = 0; i < standing.length; i++) {
    if (!best.has(i)) continue;
    const root = find(i);
    clusters.set(root, [...(clusters.get(root) ?? []), i]);
  }
  const same = [...clusters.values()].map((members) => {
    const ids = members.map((i) => standing[i]!.id).sort((a, b) => a - b);
    return { keep: ids[ids.length - 1]!, retire: ids.slice(0, -1), similarity: Math.min(...members.map((i) => best.get(i)!)) };
  }).sort((a, b) => b.retire.length - a.retire.length || b.keep - a.keep);
  differs.sort((a, b) => b.similarity - a.similarity || b.newer - a.newer);
  return { same, differs, facts: standing.length };
}

const clip = (s: string): string => (s.length <= 110 ? s : `${s.slice(0, 109)}…`);

export function renderDuplicates(r: DuplicateReport, byId: Map<number, Memory>): string {
  const text = (id: number): string => clip(byId.get(id)?.content ?? "?");
  const retiring = r.same.reduce((n, c) => n + c.retire.length, 0);
  const lines = [`${r.facts} standing facts; ${r.same.length} groups say the same thing (${retiring} facts could be retired); ${r.differs.length} pairs differ only in a number, a count or a negation.`];
  if (r.same.length) {
    lines.push("", "Same statement — the newest stands. Nothing is applied; run the lines you agree with:");
    for (const c of r.same) {
      lines.push(`  keep #${c.keep}  "${text(c.keep)}"`);
      for (const id of c.retire) lines.push(`    opengate fact supersede ${id} ${c.keep} --because "duplicate"    # "${text(id)}"`);
    }
  }
  if (r.differs.length) {
    lines.push("", "Same statement except for what is shown — a stale version or a contradiction. The newer one is not assumed right; read both (`opengate why <id>`):");
    for (const d of r.differs) {
      lines.push(`  #${d.newer} vs #${d.older}   newer has [${d.onlyNewer.join(", ")}], older has [${d.onlyOlder.join(", ")}]`);
      lines.push(`    #${d.newer}  "${text(d.newer)}"`, `    #${d.older}  "${text(d.older)}"`);
    }
  }
  return lines.join("\n");
}
