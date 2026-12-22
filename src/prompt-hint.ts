/**
 * A pointer at the brain, offered when a prompt arrives — never the brain itself.
 *
 * Measured before this was written: 3 recall calls in ~48k events, and 76 of
 * 88 installed skills never invoked (operator's count) — not because the
 * knowledge was missing but because nothing said "this is known" at the moment
 * it mattered. The harness lets us say one thing at that moment: a line on
 * UserPromptSubmit. The rules that keep it from becoming the thing it replaces:
 *
 *   pointer, never payload  — the line names how many facts match and the
 *                             terms to ask with; no fact text (R-17: a memory
 *                             layer that prints itself costs more than it saves)
 *   silence is the default  — below the floor nothing is printed at all
 *   model-free              — recall's own tokenizer and term matching,
 *                             milliseconds, nothing leaves the machine
 *   a hard budget           — one line, HINT_MAX_CHARS, cut rather than grown
 *
 * The floor is NOT recall's, and that was measured (docs/measurement.md 5.41).
 * Recall's unknown-topic gate closes on 72% of this operator's real prompts —
 * a Turkish sentence naming one English identifier is mostly "unknown" — and
 * its "cover every known term" rule then closes the rest: replayed over 331
 * prompts the first version spoke 0 times. A volunteered hint asks a different
 * question: does some fact share several SPECIFIC terms with this prompt? A
 * term is specific when few facts contain it and it is long enough to mean
 * something ("by", "now", "2026" all matched facts and meant nothing). And a
 * prompt the harness wrote — a task notification, a system reminder — is not
 * the operator asking anything.
 */
import { readFileSync } from "node:fs";
import type { LedgerEvent } from "./ledger.ts";
import type { Memory, MemoryStore } from "./memory.ts";
import { isStale, provenanceOf, writeTimeline, type Write } from "./provenance.ts";
import { estTokens, termHits, words } from "./recall.ts";
import { redact } from "./redact.ts";

/** A prompt shorter than this in content words is a reply, not a question worth a pointer. */
export const HINT_MIN_TERMS = 3;
/** Specific terms a fact must share with the prompt. With the rarity cap below, two is a topic (measured 22.09: 7 of 9 read were on point). */
export const HINT_MIN_HITS = 2;
/** A term this short carries no topic ("by", "now", "code" — measured). */
export const HINT_TERM_MIN_LEN = 4;
/**
 * A term in more of the facts than this is about the brain, not the prompt. This
 * is the knob that mattered: at 10% "document", "check", "command" still counted
 * and pasted e-mails and probes fired; at 2% (ten facts on this brain) they do
 * not, and what fires is identifiers — a domain, a file, a product name. On a
 * tiny brain the absolute floor rules.
 */
export const HINT_MAX_SHARE = 0.02;
const HINT_MAX_DF_FLOOR = 2;
/** The whole line. ~40 tokens; the budget is the point, not the number. */
export const HINT_MAX_CHARS = 160;
/** Terms named in the pointer. Enough to re-find the facts, not enough to be the facts. */
const HINT_TERMS = 4;
/** Text the harness itself submits as a "prompt". Measured: 78 of 331 in a week. */
export const MACHINE_PROMPT = /^\s*(<task-notification>|<system-reminder>|<ci-monitor-event>|<command-name>|<agent-message\b|\[SYSTEM NOTIFICATION)/i;

export type Hint = { line: string; facts: number; terms: string[] };

export type HintOptions = { scope?: string };

/** Pasted text is someone else's words, not the question. */
const PASTED = /<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/gi;
/** Above this, a prompt is mostly material; its question sits at the start or the end. */
export const HINT_WINDOW_CHARS = 1200;
const HINT_WINDOW_EDGE = 400;

/** The part of a prompt that is the operator asking: pasted blocks removed, a long body windowed to its two ends. */
export function focusText(prompt: string): string {
  // A path under the home directory names a place, and "Users/<name>" is in every such path.
  const own = prompt.replace(PASTED, " ").replace(/\/(?:Users|home)\/[^/\s]+\//g, "/").trim();
  if (own.length <= HINT_WINDOW_CHARS) return own;
  return `${own.slice(0, HINT_WINDOW_EDGE)} ${own.slice(-HINT_WINDOW_EDGE)}`;
}

/**
 * The one line, or null. Facts are matched as they stand — staleness is
 * recall's to report when it is actually asked.
 */
export function promptHint(store: MemoryStore, prompt: string, opts: HintOptions = {}): Hint | null {
  if (MACHINE_PROMPT.test(prompt)) return null;
  const terms = [...new Set(words(focusText(prompt)))];
  if (terms.length < HINT_MIN_TERMS) return null;
  const facts = store.current(opts.scope).map((m) => ({ m, hay: words(m.content) }));
  if (!facts.length) return null;
  const maxDf = Math.max(HINT_MAX_DF_FLOOR, Math.floor(facts.length * HINT_MAX_SHARE));
  // Specific: long enough to mean something, in a few facts but not in most.
  const specific = terms
    .filter((t) => t.length >= HINT_TERM_MIN_LEN)
    .map((t) => ({ t, df: facts.filter((f) => termHits(t, f.hay)).length }))
    .filter((x) => x.df > 0 && x.df <= maxDf)
    .map((x) => x.t);
  if (specific.length < HINT_MIN_HITS) return null;
  const matching = facts.filter((f) => specific.filter((t) => termHits(t, f.hay)).length >= HINT_MIN_HITS);
  if (!matching.length) return null;
  // Name the rarest shared terms: they re-find these facts, a common word finds everything.
  const dfOf = (t: string): number => facts.filter((f) => termHits(t, f.hay)).length;
  const ask = specific
    .filter((t) => matching.some((f) => termHits(t, f.hay)))
    .map((t) => ({ t, df: dfOf(t) }))
    .sort((a, b) => a.df - b.df || b.t.length - a.t.length || a.t.localeCompare(b.t))
    .slice(0, HINT_TERMS)
    .map((x) => x.t);
  const n = matching.length;
  let line = `Golden Gate: ${n} fact${n === 1 ? "" : "s"} match this prompt — recall("${ask.join(" ")}") before exploring.`;
  if (line.length > HINT_MAX_CHARS) line = `${line.slice(0, HINT_MAX_CHARS - 1)}…`;
  return { line, facts: n, terms: ask };
}

/**
 * The facts themselves, not a pointer to them — operator decision 24.09.2026.
 *
 * Measured first (measurement.md 5.49): with the pointer wired for two days,
 * 208 prompts drew 20 hints and 8 recall calls, in 4 of 40 sessions. An agent
 * told "the brain knows this, ask it" mostly did not ask. So the answer is now
 * handed over at the moment the question arrives — with the limits that kept
 * the pointer honest, made tighter rather than looser:
 *
 *   silence is still the default — same specific-term floor as the pointer
 *   at most HINT_FACTS_MAX facts inside HINT_FACTS_TOKENS — cut, never grown
 *   ranked by how RARE the shared terms are, not how many facts share them
 *   a stale fact (its source file changed since) is never volunteered
 *   every fact carries its id and receipts, so it can be checked, not trusted
 */
export const HINT_FACTS_MAX = 3;
/** Shared terms that let a fact through without a rare name among them. */
export const HINT_FACTS_MIN_PLAIN = 4;
/**
 * A name only vouches for a fact when it is rare even among names: in at most
 * this share of the facts (floor 2). "github", "html", "downloads" are names to
 * a dictionary and noise on this machine — measured 24.09, they carried most of
 * the wrong samples at the pointer's 2% cap.
 */
export const HINT_NAME_MAX_SHARE = 0.005;

/**
 * Is this term a NAME (a product, a project, a host, an identifier) rather than
 * a word of the language? Measured 24.09 (measurement.md 5.49): a rarity floor
 * alone let "education profile", "html link", "shell echo" pull unrelated facts
 * in half the samples — rare in the brain, but ordinary words. A fact is
 * volunteered only when it shares a name with the prompt, or HINT_FACTS_MIN_PLAIN
 * plain words. The dictionary is the OS word list; without one, every term
 * counts as a name and the rarity floor alone decides (the pointer's behaviour).
 */
let DICT: Set<string> | null | undefined;
function dictionary(): Set<string> | null {
  if (DICT !== undefined) return DICT;
  DICT = null;
  for (const path of ["/usr/share/dict/words", "/usr/dict/words"]) {
    try {
      DICT = new Set(readFileSync(path, "utf8").split("\n").map((w) => w.trim().toLowerCase()).filter(Boolean));
      break;
    } catch { /* try the next */ }
  }
  return DICT;
}
export function isName(term: string, dict: Set<string> | null = dictionary()): boolean {
  if (!dict) return true;
  if (/[\d._/-]/.test(term)) return true; // github.com, v3, beyin_v3, a/b — identifiers
  const t = term.toLowerCase();
  const stems = [t, t.replace(/s$/, ""), t.replace(/es$/, ""), t.replace(/ies$/, "y"), t.replace(/ed$/, ""), t.replace(/ing$/, "")];
  return !stems.some((w) => w.length >= 3 && dict.has(w));
}
export const HINT_FACTS_TOKENS = 260;

export type HintFact = { id: number; content: string; sources: number[]; score: number };
export type HintFacts = { text: string; facts: HintFact[]; matched: number; terms: string[]; tokens: number };

/** K11: the prompt hook's hint has a hard time budget; past it the hint is dropped, never late. */
export const HINT_BUDGET_MS = 800;
export class HintBudgetExceeded extends Error {
  readonly stage: string;
  constructor(stage: string) { super(`hint budget exceeded at ${stage}`); this.name = "HintBudgetExceeded"; this.stage = stage; }
}
/** How many facts are scanned between two looks at the clock. */
const BUDGET_STRIDE = 256;

/** Reads only what staleness needs (the pattern of tasks.ts): the candidates' own receipts, and the writes since the oldest of them. */
export type StalenessSource = { getMany(ids: number[]): LedgerEvent[]; writeTargetsSince(ts: string): Write[] };

export function promptFacts(
  store: MemoryStore, prompt: string,
  opts: HintOptions & {
    events?: LedgerEvent[]; cwd?: string;
    /** Instead of `events` (every write and every cited receipt, read up front): look staleness up for the candidates only. */
    staleness?: StalenessSource;
    /** True once the caller's time is up. Checked between stages and every 256 facts; throws HintBudgetExceeded. */
    expired?: () => boolean;
  } = {},
): HintFacts | null {
  if (MACHINE_PROMPT.test(prompt)) return null;
  const terms = [...new Set(words(focusText(prompt)))];
  if (terms.length < HINT_MIN_TERMS) return null;
  const check = (stage: string): void => { if (opts.expired?.()) throw new HintBudgetExceeded(stage); };
  check("start");
  const current = store.current(opts.scope);
  check("facts read");
  const all = current.map((m, i) => { if (i % BUDGET_STRIDE === BUDGET_STRIDE - 1) check("tokenising"); return { m, hay: words(m.content) }; });
  if (!all.length) return null;
  const maxDf = Math.max(HINT_MAX_DF_FLOOR, Math.floor(all.length * HINT_MAX_SHARE));
  const df = new Map<string, number>();
  for (const t of terms) {
    if (t.length < HINT_TERM_MIN_LEN) continue;
    check("term frequency");
    const n = all.filter((f) => termHits(t, f.hay)).length;
    if (n > 0 && n <= maxDf) df.set(t, n);
  }
  if (df.size < HINT_MIN_HITS) return null;
  const specific = [...df.keys()];
  const nameMaxDf = Math.max(HINT_MAX_DF_FLOOR, Math.floor(all.length * HINT_NAME_MAX_SHARE));

  const byId = opts.events ? new Map(opts.events.map((e) => [e.id, e])) : null;
  const writes = opts.events ? writeTimeline(opts.events) : null;
  const sameProject = (scope: string): boolean => {
    if (!opts.cwd) return false;
    const a = scope.replace(/\/+$/, ""), b = opts.cwd.replace(/\/+$/, "");
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  };

  const matched = all
    .map(({ m, hay }, i) => {
      if (i % BUDGET_STRIDE === BUDGET_STRIDE - 1) check("ranking");
      const shared = specific.filter((t) => termHits(t, hay));
      // A term in 1 fact says far more than a term in 17: weight by rarity.
      const score = shared.reduce((sum, t) => sum + 1 / df.get(t)!, 0);
      return { m, shared, score };
    })
    .filter((x) => x.shared.length >= HINT_MIN_HITS)
    .filter((x) => x.shared.length >= HINT_FACTS_MIN_PLAIN || x.shared.some((t) => isName(t) && df.get(t)! <= nameMaxDf));
  // Staleness for the candidates only: their receipts, and the writes since the oldest point any of them was current as of
  // (a write before that can make none of them stale). Same verdicts as reading every write ever; a fraction of the rows.
  let staleOf: (m: Memory) => boolean = (m) => Boolean(byId && writes && isStale(provenanceOf(m.sourceEventIds, byId), writes));
  if (opts.staleness && !opts.events && matched.length) {
    check("staleness");
    const own = new Map(opts.staleness.getMany(matched.flatMap((x) => x.m.sourceEventIds)).map((e) => [e.id, e]));
    const prov = new Map(matched.map((x) => [x.m.id, provenanceOf(x.m.sourceEventIds, own)]));
    const withFiles = [...prov.values()].filter((p) => p.targets.size > 0);
    const since = withFiles.length ? opts.staleness.writeTargetsSince(withFiles.reduce((min, p) => (p.asOf.ts < min ? p.asOf.ts : min), withFiles[0]!.asOf.ts)) : [];
    staleOf = (m) => isStale(prov.get(m.id)!, since);
  }
  const ranked = matched
    .filter((x) => !staleOf(x.m))
    .sort((a, b) => b.score - a.score || Number(sameProject(b.m.scope)) - Number(sameProject(a.m.scope)) || b.m.confidence - a.m.confidence || b.m.id - a.m.id);
  if (!ranked.length) return null;

  const head = "Golden Gate — the brain already knows this (receipts attached; `opengate why \"<fact>\"` to check one):";
  let budget = HINT_FACTS_TOKENS - estTokens(head);
  const kept: HintFact[] = [];
  const lines: string[] = [];
  for (const x of ranked) {
    if (kept.length >= HINT_FACTS_MAX) break;
    const line = `- ${redact(x.m.content)} [fact #${x.m.id} · receipts ${x.m.sourceEventIds.slice(0, 3).join(", ")}]`;
    const cost = estTokens(line);
    if (cost > budget) continue;
    budget -= cost;
    kept.push({ id: x.m.id, content: x.m.content, sources: x.m.sourceEventIds, score: Math.round(x.score * 100) / 100 });
    lines.push(line);
  }
  if (!kept.length) return null;
  const text = [head, ...lines].join("\n");
  const usedTerms = [...new Set(ranked.slice(0, kept.length).flatMap((x) => x.shared))]
    .sort((a, b) => df.get(a)! - df.get(b)!).slice(0, HINT_TERMS);
  return { text, facts: kept, matched: ranked.length, terms: usedTerms, tokens: estTokens(text) };
}

export type HintReplay = {
  prompts: number;
  fired: number;
  /** How many facts the hint claimed, over the prompts it fired on. */
  facts: { p50: number; max: number };
  /** Prompts that were silent, by why. */
  silent: { machine: number; short: number; noMatch: number };
  sample: { line: string; prompt: string }[];
  /** Facts mode: prompts it would speak on, the tokens it would add, and what it would say. */
  factsMode?: { fired: number; tokens: { p50: number; max: number }; sample: { prompt: string; text: string }[] };
};

const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
};

/**
 * What the hint WOULD have said on past prompts — the measurement that decides
 * whether it is wired at all. The fire rate is the number to look at: a hint
 * on most turns is a banner, and a banner is ignored.
 */
export function replayHints(store: MemoryStore, prompts: string[], opts: { sample?: number; events?: LedgerEvent[] } = {}): HintReplay {
  const factTokens: number[] = [];
  const factSample: { prompt: string; text: string }[] = [];
  for (const prompt of prompts) {
    const f = promptFacts(store, prompt, { events: opts.events });
    if (!f) continue;
    factTokens.push(f.tokens);
    if (factSample.length < (opts.sample ?? 8)) factSample.push({ prompt: focusText(prompt).replace(/\s+/g, " ").slice(0, 100), text: f.text });
  }
  const counts: number[] = [];
  const silent = { machine: 0, short: 0, noMatch: 0 };
  const sample: HintReplay["sample"] = [];
  for (const prompt of prompts) {
    if (MACHINE_PROMPT.test(prompt)) { silent.machine++; continue; }
    if (new Set(words(prompt)).size < HINT_MIN_TERMS) { silent.short++; continue; }
    const h = promptHint(store, prompt);
    if (!h) { silent.noMatch++; continue; }
    counts.push(h.facts);
    if (sample.length < (opts.sample ?? 8)) sample.push({ line: h.line, prompt: prompt.replace(/\s+/g, " ").slice(0, 100) });
  }
  return {
    prompts: prompts.length,
    fired: counts.length,
    facts: { p50: percentile(counts, 0.5), max: Math.max(0, ...counts) },
    silent,
    sample,
    factsMode: { fired: factTokens.length, tokens: { p50: percentile(factTokens, 0.5), max: Math.max(0, ...factTokens) }, sample: factSample },
  };
}
