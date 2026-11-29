/**
 * What the agent gets back when it asks — and why it is small.
 *
 * TWO PROPERTIES DEFINE THIS FILE.
 *
 * The budget is a number, not an intention. A memory layer that eats more
 * context than it saves becomes the problem it set out to solve; a measured
 * comparison put that cost at 17,000 tokens per session open in another
 * system (docs/prior-art.md §0). So recall returns at most a handful of facts
 * inside a hard token ceiling, and the caller cannot ask for more.
 *
 * Staleness is computed at query time, with no background job. A memory is
 * stale when a file it was drawn from was written to afterwards — the memory
 * analogue of the waste engine's "a write resets the counter", true for the
 * same reason: once the file changed, what was read from it is no longer
 * evidence. Stale facts are hidden by default rather than deleted, because the
 * receipt trail stays worth reading.
 */
import type { Ledger } from "./ledger.ts";
import { isStale, isStaleAt, provenanceOf, writeTimeline, type Stamp, type Write } from "./provenance.ts";
import type { LedgerEvent } from "./ledger.ts";
import type { Memory, MemoryKind, MemoryStore } from "./memory.ts";
import { redact } from "./redact.ts";

export type Recalled = {
  id: number;
  kind: MemoryKind;
  content: string;
  confidence: number;
  sources: number[];
  stale: boolean;
  /**
   * Which path found it — set only when semantic recall ran (recall-hybrid.ts).
   * Absent means lexical, the only path there is when embeddings are off.
   */
  via?: "lexical" | "semantic" | "both";
  /** Set only when a question about the past (see historyIntent) reached a fact that has since been retired. */
  superseded?: true;
};

/** Deliberately small. Five relevant facts beat fifty that need reading. */
export const RECALL_LIMIT = 5;

/** Estimated tokens across the whole response (bytes ÷ 4, as everywhere). */
export const RECALL_TOKEN_BUDGET = 800;

const STOP = new Set([
  "a", "an", "the", "is", "are", "was", "were", "do", "does", "did", "how", "what",
  "why", "when", "where", "which", "to", "of", "in", "on", "for", "with", "and",
  "or", "i", "my", "this", "that", "it", "can", "should", "would", "after", "before", "from", "about", "into", "then",
]);

/**
 * Letters are letters in every script. The ASCII-only split this replaces cut
 * "kapı" down to "kap", which then matched "kapanis" — an operator who asks in
 * Turkish got answers to a question they had not asked. Edge punctuation goes
 * too, so "--test" and "done." are the words they look like.
 */
export const words = (s: string): string[] =>
  s.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u)
    .map((w) => w.replace(/^[-._]+|[-._]+$/g, ""))
    .filter((w) => w.length > 1 && !STOP.has(w));

export const estTokens = (s: string): number => Math.ceil(s.length / 4);

/**
 * What an agent is told when nothing clears the floor. It names the next step
 * because the brain holds only what was distilled, while the ledger holds
 * everything that happened — "nothing" with no pointer sends an agent off to
 * re-explore what `search` would have found.
 */
export const NOTHING_RECALLED = "Nothing recalled. Try search — the ledger may hold events no fact was distilled from.";

/**
 * An unknown part this large means the question is about something the brain
 * has never seen, and recall answers nothing rather than its small talk.
 *
 * Found the hard way: asked about a topic no fact mentioned,
 * recall returned five unrelated facts — one shared common word was enough.
 * The first fix tried was a rarity-weighted coverage floor per fact. Measured
 * against the twelve real queries in this operator's ledger it was wrong: a
 * word the brain knows a lot about ("hooks", "model") becomes cheap, a generic
 * one ("configured", "chosen") becomes dear, and good answers were dropped
 * while a bad one survived. The signal that does separate the cases is cruder
 * and sturdier: a query term that NO fact in scope contains.
 */
export const RECALL_MAX_UNKNOWN = 0.5;

/** A term this long may match anywhere inside a word: "model" finds "resolvemodel". */
export const SUBSTRING_MIN = 4;

/** A term this long may match the START of a word: "run" finds "runs" — but "one" never finds "done". */
export const PREFIX_MIN = 3;

/**
 * A plural reaches its singular: "policies" finds "policy.ts", "methods" finds
 * "method". A stem is tried only at PREFIX_MIN or more, and formHit keeps the
 * short-term rules above (a 3-letter term never sits inside a word) for it too.
 */
export const termForms = (t: string): string[] => {
  const forms = [t];
  const add = (x: string) => { if (x.length >= PREFIX_MIN) forms.push(x); };
  if (t.endsWith("ies")) add(`${t.slice(0, -3)}y`);
  else {
    if (t.endsWith("es")) add(t.slice(0, -2));
    if (t.endsWith("s") && !t.endsWith("ss")) add(t.slice(0, -1));
  }
  return forms;
};

const formHit = (t: string, hay: string[]): boolean =>
  t.startsWith("xmonth") ? hay.some((h) => h.length === 10 && h[4] === "-" && h.slice(5, 7) === t.slice(6, 8)) :
  hay.some((h) => h === t
    || (t.length >= PREFIX_MIN && h.startsWith(t))
    || (t.length >= SUBSTRING_MIN && h.includes(t)));

/** Does a query term hit a fact's words? Shared with the prompt hint, so the two never drift. */
export const termHits = (t: string, hay: string[]): boolean => termForms(t).some((x) => formHit(x, hay));

/** The query terms at least one fact in scope contains. The rest are unknown to the brain. */
export function knownTerms(terms: string[], hays: string[][]): string[] {
  return terms.filter((t) => hays.some((hay) => termHits(t, hay)));
}


// ---------------------------------------------------------------------------------------------------------------
// Matching aids (measured on the held-out set scripts/recall-eval, docs/measurement.md §5.91). Each one only ADDS a
// way for a query term to meet a fact; none of them opens the unknown-topic gate for a term nothing resembles.

/** Case, diacritics and the Turkish dotless ı are not a different word: "kuyruğu" and "kuyrugu" meet. */
export const fold = (s: string): string =>
  s.toLowerCase().replace(/\u0307/g, "").normalize("NFD").replace(/\p{M}/gu, "").replace(/ı/g, "i");

const MONTHS: Array<[string, string]> = [
  ["01", "january|jan|ocak"], ["02", "february|feb|subat"], ["03", "march|mar|mart"], ["04", "april|apr|nisan"], ["05", "may|mayis"], ["06", "june|jun|haziran"],
  ["07", "july|jul|temmuz"], ["08", "august|aug|agustos"], ["09", "september|sept|sep|eylul"], ["10", "october|oct|ekim"], ["11", "november|nov|kasim"], ["12", "december|dec|aralik"],
];
const monthOf = (w: string): string | undefined => MONTHS.find(([, names]) => names.split("|").includes(w))?.[0];
const MONTH_RE = MONTHS.map(([, n]) => n).join("|");
/** "may" and "mart"/"march" are also ordinary words: alone (no day beside them) they are not a month. */
const AMBIGUOUS_MONTH = new Set(["may", "mar", "mart", "march", "jun", "sep", "dec", "oct", "nov", "jan", "feb", "apr", "aug", "jul"]);

/**
 * "October 4", "4th of October", "4 Eylül" become `10-04`, the tail of the ISO date a fact carries ("2026-10-04: …");
 * a month alone ("in September") becomes the marker `xmonth09`, which meets any date in that month. The year is not
 * guessed: facts say it, questions rarely do.
 */
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";
const DAY_MONTH = new RegExp(`\\b${DAY}\\s+(?:of\\s+)?(${MONTH_RE})\\b`, "g");
const MONTH_DAY = new RegExp(`\\b(${MONTH_RE})\\s+${DAY}\\b`, "g");
const MONTH_ONLY = new RegExp(`\\b(${MONTH_RE})\\b`, "g");
export function normalizeDates(folded: string): string {
  if (!/\d|[a-z]/.test(folded)) return folded;
  const dm = DAY_MONTH, md = MONTH_DAY;
  const mark = (m: string, d: string): string => `${monthOf(m)}-${d.padStart(2, "0")}`;
  let out = folded.replace(dm, (_x, d: string, m: string) => mark(m, d)).replace(md, (_x, m: string, d: string) => mark(m, d));
  out = out.replace(MONTH_ONLY, (x, m: string) => (AMBIGUOUS_MONTH.has(m) ? x : `xmonth${monthOf(m)}`));
  return out;
}

/** The words recall matches on: folded, dates normalised, then split like `words`. */
export const matchWords = (s: string): string[] => words(normalizeDates(fold(s)));

/** A fact's words never change for the same text, and a long-lived process (MCP) asks many questions of the same brain. */
const HAY_CACHE_MAX = 20000;
const hayCache = new Map<string, string[]>();
const hayOf = (content: string): string[] => {
  let h = hayCache.get(content);
  if (!h) {
    if (hayCache.size >= HAY_CACHE_MAX) hayCache.clear();
    h = matchWords(content);
    hayCache.set(content, h);
  }
  return h;
};

/** Phrases, not single words: "before giving up" and "old records" are not questions about the past. */
const PAST = new RegExp([
  "\\b(previous|previously|formerly|former|used to|originally|eskiden|onceki|onceden|evvel)\\b",
  "\\b(older|old|earlier|prior|original|initial) (value|version|setting|limit|default|number|decision|config|one)\\b",
  "\\bbefore (it|they|the|that|this|we)\\b.*\\b(was|were|changed|updated|switched|moved|replaced)\\b",
  "\\b(was|were|set|worded)\\b.*\\b(earlier|before|previously)\\s*$",
].join("|"));
const PRESENT = /\b(now|current|currently|still|anymore|any more|today|latest|nowadays|simdi|su an|hala|artik|guncel)\b/;
/** Is the question about how things WERE ("what was the limit before")? A present-tense cue ("not the old one, what is it now") cancels it. */
export const historyIntent = (query: string): boolean => {
  const q = fold(query);
  return PAST.test(q) && !PRESENT.test(q);
};
const HISTORY_CUES = new Set(["before", "previous", "previously", "prior", "earlier", "formerly", "former", "old", "older", "original", "originally", "initial", "eskiden", "onceki", "onceden", "evvel", "used"]);

/** Developer shorthand with no letter-prefix relation to its word. (Prefixes — "sched", "notif", "retr" — need no entry.) */
export const ABBREVIATIONS: Record<string, string[]> = {
  cfg: ["config", "configuration"], conf: ["config"], tkn: ["token"], auth: ["authentication", "authorization"], gw: ["gateway"], idx: ["index", "indexer"],
  db: ["database"], repo: ["repository"], env: ["environment"], req: ["request"], resp: ["response"], tmo: ["timeout"], sz: ["size"], hb: ["heartbeat"],
  rpt: ["report", "reporter"], cch: ["cache"], mig: ["migrator", "migration"], sess: ["session"], upl: ["uploader", "upload"], notif: ["notifier", "notification"],
  ttl: ["lifetime", "ttl"], conc: ["concurrency"], lim: ["limit"], retn: ["retention"], prod: ["production"], dev: ["development"], msg: ["message"], dir: ["directory"],
  perm: ["permission"], pkg: ["package"], dep: ["dependency", "deploy"], impl: ["implemented", "implementation"], init: ["initialize"], param: ["parameter"], ver: ["version"],
  q: ["queue"], que: ["queue"], rtry: ["retry"], retr: ["retry"],
};

const EN_SUFFIX: Array<[string, number]> = [["ing", 4], ["ers", 4], ["ed", 4], ["er", 5], ["ure", 4], ["ions", 5], ["ion", 5], ["ment", 5], ["ly", 5]];
const TR_SUFFIX = ["lerinin", "larinin", "lerden", "lardan", "lerde", "larda", "lerin", "larin", "ler", "lar", "nin", "nun", "yi", "yu", "ya", "ye", "dan", "den", "tan", "ten", "nda", "nde", "da", "de", "ta", "te", "un", "in", "si", "su", "u", "i", "a", "e"];
const SOFTEN: Record<string, string> = { g: "k", b: "p", d: "t" };

/** Edit distance ≤ 1 (substitution, insertion, deletion, adjacent swap). */
export function within1(a: string, b: string): boolean {
  if (a === b) return true;
  const d = a.length - b.length;
  if (d > 1 || d < -1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (d === 0) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return d > 0 ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/**
 * Other forms of a query term that may meet a fact, given the words the facts hold. Only for the terms that
 * `known` says nothing contains is a typo repaired; Turkish stems are accepted only when they ARE a word of the brain
 * (so an English "table" never becomes "tabl"); derivation stems and abbreviations are prefix forms like termForms.
 */
export function termAliases(t: string, vocab: Set<string>): string[] {
  const out = new Set<string>(ABBREVIATIONS[t] ?? []);
  for (const [suf, min] of EN_SUFFIX) if (t.endsWith(suf) && t.length - suf.length >= min) out.add(t.slice(0, -suf.length));
  for (const suf of TR_SUFFIX) {
    if (!t.endsWith(suf) || t.length - suf.length < 3) continue;
    const stem = t.slice(0, -suf.length);
    for (const cand of [stem, SOFTEN[stem.slice(-1)] ? stem.slice(0, -1) + SOFTEN[stem.slice(-1)] : stem]) if (cand !== t && vocab.has(cand)) out.add(cand);
  }
  out.delete(t);
  return [...out];
}

/** Vocabulary words one edit away from an unknown term of 4+ letters — the typo repair. Same first letter keeps it cheap and safe. */
export function typoCandidates(t: string, vocab: Set<string>): string[] {
  if (t.length < 4) return [];
  const out: string[] = [];
  // A 4-letter slip ("etry") is read only as a deletion that keeps both ends ("entry"): shorter words are too often real words.
  for (const w of vocab) {
    if (w.length < 5 || w[0] !== t[0] || Math.abs(w.length - t.length) > 1 || !within1(t, w)) continue;
    if (t.length === 4 && (w.length !== 5 || w[w.length - 1] !== t[3])) continue;
    out.push(w);
  }
  return out.slice(0, 3);
}

export type RecallOptions = {
  scope?: string;
  includeStale?: boolean;
  golden?: Set<number>;
  /**
   * Where the question is being asked from. A tie-break, never a filter: on an
   * equal match, a fact from the project being worked in comes first. Measured
   * 19.09: asked in one repository about its publish script, recall answered
   * with a booking rule from another project that shared the word "block".
   */
  cwd?: string;
  /**
   * `writeTimeline(events)`, when the caller already built it. A cost hint,
   * never a change in the answer: it is ~50 ms on a real ledger, and hybrid
   * recall needs it twice.
   */
  writes?: Write[];
  /** Event-time cutoff. Omitted keeps the current-recall path unchanged. */
  asOf?: Stamp;
  /**
   * `store.at(asOf, scope)`, when the caller already read it. A cost hint like
   * `writes`: the callers need the standing set for its sources anyway, and
   * reading it again per pass was the review's measured double cost.
   */
  asOfFacts?: Memory[];
  /**
   * Search retired (superseded) facts too. Omitted: only when the question is about the past (historyIntent).
   * `false` pins the old behaviour, `true` is the "no supersession awareness" control of scripts/recall-eval.mjs.
   */
  includeSuperseded?: boolean;
};

/** What a match through an alias is worth next to a match on the written word. */
export const ALIAS_WEIGHT = 0.6;

/** Evidence rule (see recallPool): the same shape as the prompt hint's floor, a little looser because an explicit ask is not an unsolicited line. */
export const EVIDENCE_MIN_TERMS = 2;
export const EVIDENCE_TERM_MIN_LEN = 3;
/** Three-letter words of the language, not names: "one", "new", "use" meet in any two facts. ("hub", "css", "git" are names.) */
const WEAK_SHORT = new Set(["one", "two", "new", "use", "get", "set", "add", "run", "all", "any", "not", "out", "now", "its", "has", "had", "but", "our", "you", "who", "may", "per", "via", "yes", "see", "way", "own", "off", "end", "let", "put", "too"]);
export const EVIDENCE_MAX_SHARE = 0.05;
const EVIDENCE_DF_FLOOR = 2;

/** Are two directories the same project — one inside the other, either way? */
const sameProject = (scope: string, cwd: string | undefined): boolean => {
  if (!cwd) return false;
  const a = scope.replace(/\/+$/, "");
  const b = cwd.replace(/\/+$/, "");
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

/**
 * Every fact that qualifies, ranked, BEFORE the budget is applied.
 *
 * Exists for one caller: a reranker needs more candidates than the five an
 * agent is finally shown, or it can only reshuffle what lexical matching had
 * already decided. It is not a way around the budget — `fitBudget` is applied
 * to whatever comes back, by every path that reaches an agent.
 */
export function recallPool(
  store: MemoryStore,
  events: LedgerEvent[],
  query: string,
  opts: RecallOptions = {},
): Recalled[] {
  const history = opts.includeSuperseded ?? historyIntent(query);
  const terms = matchWords(query).filter((t) => !(history && HISTORY_CUES.has(t)));
  // No query is not a request for everything. Returning the whole brain here
  // would be the push-into-context failure this design exists to avoid.
  if (!terms.length) return [];

  const byId = new Map(events.map((e) => [e.id, e]));
  const writes = opts.writes ?? writeTimeline(events);

  // Each fact is split into words once; the gate and the match share them.
  const pool = opts.asOf ? (opts.asOfFacts ?? store.at(opts.asOf, opts.scope)) : history ? store.all(opts.scope) : store.current(opts.scope);
  const candidates = pool.map((m) => ({ m, hay: hayOf(m.content) }));
  const uniq = [...new Set(terms)];
  // Other forms a term may meet a fact in (suffixes, shorthand, a one-letter slip) — see termAliases.
  const vocab = new Set(candidates.flatMap((c) => c.hay.flatMap((w) => (/[._-]/.test(w) ? [w, ...w.split(/[._-]+/).filter(Boolean)] : [w]))));
  const alias = new Map<string, string[]>();
  for (const t of uniq) {
    const forms = termAliases(t, vocab);
    if (!candidates.some((c) => termHits(t, c.hay) || forms.some((a) => termHits(a, c.hay)))) forms.push(...typoCandidates(t, vocab));
    alias.set(t, forms);
  }
  const hit = (t: string, hay: string[]): boolean => termHits(t, hay) || (alias.get(t) ?? []).some((a) => termHits(a, hay));
  const dfOf = new Map(uniq.map((t) => [t, candidates.filter((c) => hit(t, c.hay)).length]));
  const known = terms.filter((t) => candidates.some((c) => hit(t, c.hay)));
  const unknown = terms.length - known.length;
  // Rarity, not count: a term in one fact says far more than a term in five.
  const weight = (t: string): number => 1 / Math.max(1, dfOf.get(t) ?? 1);

  type Row = { m: Memory; score: number; hits: number };
  const rowOf = (m: Memory, hay: string[], over: string[], h: (t: string, hay: string[]) => boolean = hit): Row => {
    const hitT = over.filter((t) => h(t, hay));
    // A term that met the fact only through an alias (stem, shorthand, repaired typo) counts for less than the word itself.
    return { m, hits: hitT.length, score: hitT.reduce((sum, t) => sum + weight(t) * (termHits(t, hay) ? 1 : ALIAS_WEIGHT), 0) };
  };

  let rows: Row[] = [];
  if (unknown / terms.length < RECALL_MAX_UNKNOWN) {
    // With nothing unknown, any shared term qualifies — as it always has. With
    // an unknown part, a fact must speak to ALL of the rest: the question named
    // something we cannot answer for, so a loose match on what remains is a guess.
    const need = unknown > 0 ? known.length : 1;
    rows = candidates.map(({ m, hay }) => rowOf(m, hay, known)).filter((r) => r.hits >= need);
  }
  if (!rows.length) {
    // The unknown-topic gate closes on a whole task prompt (README.md, engines,
    // "everywhere", "explain" are in no fact) and on a loose ask ("environment
    // variable"). Measured on the 33 ablation tasks: 0 of 33 prompts reached
    // their fact. What still separates "about something else" from "worded
    // around the answer" is evidence: two distinct SPECIFIC terms (long enough,
    // in few facts) meeting inside ONE fact. One shared term, or two terms in
    // two different facts, stays the silence it always was.
    const maxDf = Math.max(EVIDENCE_DF_FLOOR, Math.floor(candidates.length * EVIDENCE_MAX_SHARE));
    // The evidence rule is the loose fallback for whole task prompts: it reads words as they are written (folded, no
    // stems, no shorthand, no typo repair), so "failing" in a prompt never becomes evidence for a fact about "failures".
    // "package.json" is two names glued by a dot: the evidence reads the parts too.
    const pieces = uniq.flatMap((t) => (/[._-]/.test(t) ? t.split(/[._-]+/).filter((x) => x.length >= EVIDENCE_TERM_MIN_LEN && !STOP.has(x)) : []));
    const specific = [...new Set([...uniq, ...pieces])]
      .filter((t) => t.length >= EVIDENCE_TERM_MIN_LEN && !(t.length === EVIDENCE_TERM_MIN_LEN && WEAK_SHORT.has(t)))
      .map((t) => ({ t, df: candidates.filter((c) => termHits(t, c.hay)).length }))
      .filter((x) => x.df > 0 && x.df <= maxDf);
    for (const x of specific) dfOf.set(x.t, x.df);
    if (specific.length >= EVIDENCE_MIN_TERMS) {
      rows = candidates.map(({ m, hay }) => rowOf(m, hay, specific.map((x) => x.t), termHits)).filter((r) => r.hits >= EVIDENCE_MIN_TERMS);
    }
  }

  const scored = rows
    .map((r) => {
      const provenance = provenanceOf(r.m.sourceEventIds, byId);
      const stale = opts.asOf ? isStaleAt(provenance, writes, opts.asOf) : isStale(provenance, writes);
      return { m: r.m, score: r.score, hits: r.hits, stale, retired: r.m.supersededBy !== null };
    })
    .filter((s) => opts.includeStale || !s.stale)
    // Golden first: a rule the operator promoted by hand outranks anything the
    // distiller scored, because a human said so. Then relevance — weighted by
    // how rare the shared terms are — then confidence: a shakier fact ranks
    // below a firm one that answers the question equally well.
    .sort((a, b) =>
      Number(opts.golden?.has(b.m.id) ?? false) - Number(opts.golden?.has(a.m.id) ?? false) ||
      // A question about the past wants the value that WAS: on a tie in relevance the retired fact leads.
      (history && Math.abs(b.score - a.score) <= 1e-9 ? Number(b.retired) - Number(a.retired) : 0) ||
      (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : 0) ||
      b.hits - a.hits ||
      Number(sameProject(b.m.scope, opts.cwd)) - Number(sameProject(a.m.scope, opts.cwd)) ||
      b.m.confidence - a.m.confidence || a.m.id - b.m.id);

  return scored.map((s) => ({
    id: s.m.id,
    kind: s.m.kind,
    content: redact(s.m.content),
    confidence: s.m.confidence,
    sources: s.m.sourceEventIds,
    stale: s.stale,
    ...(s.retired ? { superseded: true as const } : {}),
  }));
}

/** What the budget did to a ranked list: the facts kept, and each one left out with why. */
export type BudgetFit = {
  kept: Recalled[];
  /** `budget`: did not fit the tokens left; `limit`: ranked below the fact cap. */
  dropped: Array<{ id: number; reason: "budget" | "limit" }>;
  /** Estimated tokens of what was kept. */
  tokens: number;
};

/** The budget, applied to a ranked list: at most five facts inside the token ceiling —
 * and a record of what it left out. A retrieval that cannot say what it trimmed
 * is a retrieval nobody can audit. */
export function fitBudgetReport(ranked: Recalled[]): BudgetFit {
  const kept: Recalled[] = [];
  const dropped: BudgetFit["dropped"] = [];
  let budget = RECALL_TOKEN_BUDGET;
  for (const r of ranked) {
    if (kept.length >= RECALL_LIMIT) { dropped.push({ id: r.id, reason: "limit" }); continue; }
    const cost = estTokens(r.content);
    // A single oversized memory must not spend the whole budget: skip it and
    // let smaller, equally relevant facts through.
    if (cost > budget) { dropped.push({ id: r.id, reason: "budget" }); continue; }
    budget -= cost;
    kept.push(r);
  }
  return { kept, dropped, tokens: RECALL_TOKEN_BUDGET - budget };
}

export function fitBudget(ranked: Recalled[]): Recalled[] {
  return fitBudgetReport(ranked).kept;
}

/**
 * The receipt of one recall: what was asked, what came back, what the budget
 * left out and why. Written by every path that puts facts in front of an
 * agent: CLI, MCP, and the prompt hint in facts mode (`via: "hint"`).
 * Fail-open: a receipt that cannot be written must not turn a recall into an
 * error. The query is redacted and capped like any payload.
 */
export function recallReceipt(
  ledger: Ledger,
  r: {
    sessionId: string; query: string; scope?: string; fit: BudgetFit; via: "cli" | "mcp" | "hint" | "telegram"; reranked?: boolean; cwd?: string | null;
    /** Present only when semantic recall was configured: what it did on this call. */
    semantic?: { model: string; status: "on" | "unavailable"; embedded: number; missing: number; ms: number };
    asOf?: { eventId: number | null; ts: string };
  },
): void {
  try {
    ledger.append({
      agent: "opengate",
      sessionId: r.sessionId,
      eventType: "Recall",
      cwd: r.cwd ?? null,
      payload: {
        query: redact(r.query).slice(0, 200),
        scope: r.scope ?? null,
        as_of: r.asOf ? { event_id: r.asOf.eventId, ts: r.asOf.ts } : null,
        via: r.via,
        reranked: r.reranked ?? false,
        budget: RECALL_TOKEN_BUDGET,
        limit: RECALL_LIMIT,
        tokens: r.fit.tokens,
        returned: r.fit.kept.map((k) => k.id),
        dropped: r.fit.dropped,
        // Per returned fact, the path that found it: "why did this come back" has an answer.
        ...(r.semantic ? {
          semantic: r.semantic,
          returnedVia: Object.fromEntries(r.fit.kept.map((k) => [String(k.id), k.via ?? "lexical"])),
        } : {}),
      },
    });
  } catch { /* fail open: the answer still goes out */ }
}

export function recall(
  store: MemoryStore,
  events: LedgerEvent[],
  query: string,
  opts: RecallOptions = {},
): Recalled[] {
  return fitBudget(recallPool(store, events, query, opts));
}
