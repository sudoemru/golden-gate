/**
 * Held-out recall evaluation (D5).
 *
 * The older batteries (scripts/recall-battery.json, docs/tests/ablation) have two honest defects the
 * battery audit names: no held-out split, and gold ids pooled from the systems' own top-k. This file
 * is the repair, and it is deliberately boring:
 *
 *  - A SEEDED GENERATOR writes a synthetic but realistic project ledger (decisions, supersessions,
 *    failures, handoffs, dated events, Turkish notes, ownership) and, from the SAME structure, the
 *    queries. Gold is "the fact the generator built to answer this query" — it never looks at what
 *    any retriever returned. Nothing here imports recall.
 *  - Split by ENTITY, not by query: dev uses 8 components, held-out 22 others. Anything tuned on dev
 *    meets different components, facts and values in held-out.
 *  - 16 families, ≥ 24 queries each (8 dev + 16 held-out; the unrelated family 10 + 30).
 *
 * Reproduce: `node scripts/recall-eval-gen.mjs` rewrites scripts/recall-eval/*.json byte-identically.
 */
import type { MemoryKind } from "./memory.ts";

export const EVAL_SEED = 20261102;
export const EVAL_SCOPE = "/work";

export type EvalFact = { key: string; kind: MemoryKind; content: string; supersededBy?: string };
export type EvalQuery = { id: string; family: string; split: "dev" | "heldout"; lang: "en" | "tr"; q: string; expect: string[] };
export type EvalWorld = { seed: number; facts: EvalFact[]; dev: EvalQuery[]; heldout: EvalQuery[]; negatives: { dev: EvalQuery[]; heldout: EvalQuery[] } };

export const FAMILIES = [
  "decided", "why", "failed", "who", "time", "stale", "history", "multihop", "handoff",
  "typo", "abbrev", "tr-inflect", "tr-ascii", "xling", "paraphrase",
] as const;
export const NEGATIVE_FAMILY = "unrelated";

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MODS = [{ en: "media", tr: "medya" }, { en: "billing", tr: "fatura" }, { en: "mail", tr: "posta" }];
const BASES = [
  { en: "queue", tr: "kuyruk", forms: ["kuyruğun", "kuyruğu", "kuyrukta", "kuyruktan"], abbr: "que" },
  { en: "cache", tr: "önbellek", forms: ["önbelleğin", "önbelleği", "önbellekte", "önbellekten"], abbr: "cch" },
  { en: "scheduler", tr: "zamanlayıcı", forms: ["zamanlayıcının", "zamanlayıcıyı", "zamanlayıcıda"], abbr: "sched" },
  { en: "uploader", tr: "yükleyici", forms: ["yükleyicinin", "yükleyiciyi", "yükleyicide"], abbr: "upl" },
  { en: "notifier", tr: "bildirim", forms: ["bildirimin", "bildirimi", "bildirimde"], abbr: "notif" },
  { en: "reporter", tr: "rapor", forms: ["raporun", "raporu", "raporda"], abbr: "rpt" },
  { en: "gateway", tr: "geçit", forms: ["geçidin", "geçidi", "geçitte"], abbr: "gw" },
  { en: "migrator", tr: "taşıma", forms: ["taşımanın", "taşımayı", "taşımada"], abbr: "mig" },
  { en: "indexer", tr: "dizin", forms: ["dizinin", "dizini", "dizinde"], abbr: "idx" },
  { en: "session", tr: "oturum", forms: ["oturumun", "oturumu", "oturumda"], abbr: "sess" },
];
// abbr / phrase: how a developer abbreviates the parameter; syn: a paraphrase sharing no word with `en`/flag.
const PARAMS = [
  { en: "retry limit", tr: "yeniden deneme sınırı", flag: "--max-retries", unit: "", abbr: "retr lim", syn: "how many attempts are allowed before giving up" },
  { en: "request timeout", tr: "istek zaman aşımı", flag: "--timeout-ms", unit: "ms", abbr: "req tmo", syn: "how long it waits for an answer" },
  { en: "batch size", tr: "toplu iş boyutu", flag: "--batch-size", unit: "", abbr: "batch sz", syn: "items handled in one go" },
  { en: "worker concurrency", tr: "eşzamanlı işçi sayısı", flag: "--workers", unit: "", abbr: "wrk conc", syn: "how many jobs may proceed in parallel" },
  { en: "entry lifetime", tr: "kayıt ömrü", flag: "--ttl-sec", unit: "s", abbr: "entry ttl", syn: "how long stored items stay valid" },
  { en: "rate limit", tr: "hız sınırı", flag: "--rps", unit: "", abbr: "rate lim", syn: "allowed calls each second" },
  { en: "log retention", tr: "kayıt saklama süresi", flag: "--retain-days", unit: "d", abbr: "log retn", syn: "how many days old records are kept" },
  { en: "heartbeat interval", tr: "nabız aralığı", flag: "--heartbeat-sec", unit: "s", abbr: "hb interval", syn: "how often it reports being alive" },
  { en: "payload cap", tr: "yük üst sınırı", flag: "--max-bytes", unit: "KB", abbr: "payload cap", syn: "largest message size accepted" },
  { en: "backoff base", tr: "geri çekilme tabanı", flag: "--backoff-ms", unit: "ms", abbr: "backoff", syn: "initial pause between tries" },
];
const REASONS = [
  "bursts from the Monday import overflowed the old value", "the vendor tightened its quota", "the nightly run kept stalling at the old setting",
  "a load test showed the old value wasted half the capacity", "support tickets traced slow replies to the old setting", "the new broker handles more than the old one did",
  "the old value was a guess from the prototype", "a postmortem named the old value as the trigger", "memory use doubled at the old setting", "the finance export needed a wider margin",
];
const FAILURES = [
  "a lock timeout on the shared sqlite file", "an out-of-memory kill at the 2 GB limit", "an expired signing certificate", "a DNS lookup that never resolved",
  "a schema mismatch after the partial deploy", "a full disk on the scratch volume", "a clock skew of nine minutes", "a poisoned message that crashed every worker",
  "a revoked API key", "a port already bound by a stale process", "a corrupted checkpoint file", "a proxy that dropped idle connections",
];
const ACTIONS = ["nightly run", "deploy", "rebuild", "replay", "backfill", "rollout"];
const FEATURES = [
  "chunk resume", "dead-letter routing", "dry-run switch", "audit trail", "bulk import path", "health endpoint", "priority lanes", "idempotency keys",
  "schema validation", "graceful drain", "metrics export", "config reload",
];
const VERBS = [["implemented", "implemented"], ["wrote", "wrote"], ["built", "built"], ["reviewed and merged", "merged"]] as const;
const STEPS = ["rerun the dry import", "rotate the credentials", "add the missing index", "write the rollback note", "split the oversized batch", "pin the dependency", "re-record the fixture", "delete the stale lock file"];
const EVENTS = ["moved to the new broker", "rolled back after a bad deploy", "switched to the v2 schema", "went through its first load test", "lost its staging copy", "got a second replica", "was frozen for the audit"];
const AGENTS = ["claude-1", "codex-2", "omp-3", "gemini-4", "hermes-5"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const NUMS = [2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 45, 60, 90, 120, 250, 500];
const NOISE = [
  "Tests run with node --test and finish in under a minute", "Release notes live in CHANGELOG.md under Unreleased", "The CI matrix covers Node 22 and Node 24",
  "Commits are small and use imperative subjects", "Secrets are never written to the ledger payload", "The docs site is built from the docs folder",
  "Lint is run before every push by the pre-push hook", "Pull requests need one approving review", "The staging database is wiped every Sunday",
  "Feature flags are read at start-up, not per request", "Dashboards are owned by the platform team", "The on-call rota changes on Mondays",
  "Container images are pinned by digest", "Backups are verified weekly by a restore drill", "Public API errors always carry a request id",
  "Prefer small modules over shared utility folders", "Time is stored in UTC and shown in local time", "Every migration has a down step",
  "Local development uses a single-node broker", "Load tests run against the staging cluster only", "Error budgets are reviewed monthly",
  "The wiki is read-only; edits go through pull requests", "Vendor credentials rotate every ninety days", "Alerts page only for customer-facing impact",
  "Third-party SDKs are wrapped behind an adapter", "Integration fixtures are recorded, not hand-written", "Logs are structured JSON with a trace id",
  "Dependabot updates are batched on Fridays", "The monorepo uses workspaces with a single lockfile", "Design reviews happen before work on a new service starts",
  "Proje arşivi her ay sonunda yedeklenir", "Sürüm notları İngilizce yazılır", "Üretim ortamına cuma günleri dağıtım yapılmaz", "Kod incelemesi en az bir kişiyle yapılır",
  "Hata kayıtları otuz gün saklanır", "Gizli anahtarlar defter yüküne yazılmaz",
];
const OFF_DOMAIN = [
  "how do I bake sourdough bread", "capital city of Australia", "best hiking trails near Lisbon", "how many moons does Jupiter have", "translate good morning into Japanese",
  "who won the football world cup final in France", "recipe for lentil soup", "what is the boiling point of nitrogen", "how to tie a bowline knot", "symptoms of seasonal allergies",
  "history of the Ottoman navy", "tallest mountain in South America", "how long to roast a whole chicken", "chess opening for beginners", "when does the next solar eclipse happen",
  "poodle grooming schedule", "mortgage rates comparison", "yoga poses for lower back", "origin of the word quarantine", "ten facts on octopuses",
  "ankara'da hava durumu nasıl", "karnıyarık tarifi", "en iyi telefon kamerası hangisi", "futbolda ofsayt kuralı nedir", "istanbul'dan izmir'e uçak bileti",
];
const ABSENT_ENTITY = [
  "retry limit of the payments sftp bridge", "worker concurrency of the telemetry collector", "which flag sets the ldap sync interval", "who wrote the kubernetes autoscaler",
  "why was the graphql federation layer changed", "what failed last time with the cdn purge", "handoff notes for the mobile push service", "request timeout of the ocr pipeline",
  "decision about the redis cluster sharding", "which agent built the billing invoice pdf renderer", "what happened to the vpn gateway on 3 October", "rate limit of the sms provider",
  "batch size of the search reindex over elasticsearch", "heartbeat interval of the raft cluster", "what is the s3 lifecycle rule for archives", "payload cap of the websocket relay",
  "log retention for the audit warehouse", "backoff base of the stripe webhook handler", "ödeme köprüsü için yeniden deneme sınırı nedir", "telemetri toplayıcısının eşzamanlı işçi sayısı",
];

type Comp = {
  i: number; name: string; mod: (typeof MODS)[number]; base: (typeof BASES)[number]; param: (typeof PARAMS)[number];
  v0: string; v1: string; reason: string; failure: string; action: string; agent: string; feature: string; verb: (typeof VERBS)[number];
  hand: string; step: string; date: string; event: string; job: string; owner: string;
};

export function buildWorld(seed = EVAL_SEED): EvalWorld {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const shuffle = <T,>(xs: readonly T[]): T[] => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; } return a; };

  const pairs = shuffle(MODS.flatMap((mod) => BASES.map((base) => ({ mod, base }))));
  const params = shuffle([...PARAMS, ...PARAMS, ...PARAMS]);
  const usedDates = new Set<string>();
  const syll = ["kel", "var", "mor", "tis", "pel", "dun", "ro", "xa", "lin", "bek", "zu", "fa"];
  const comps: Comp[] = pairs.map(({ mod, base }, i) => {
    const param = params[i]!;
    const [a, b] = shuffle(NUMS);
    const u = param.unit;
    let date = "";
    const event = pick(EVENTS);
    do { date = `2026-${r() < 0.5 ? "09" : "10"}-${String(1 + Math.floor(r() * 28)).padStart(2, "0")}`; } while (usedDates.has(`${event}|${date}`) || usedDates.has(date));
    usedDates.add(date);
    const agent = pick(AGENTS);
    return {
      i, name: `${mod.en}-${base.en}`, mod, base, param, v0: `${a}${u}`, v1: `${b}${u}`, reason: pick(REASONS), failure: pick(FAILURES), action: pick(ACTIONS),
      agent, feature: FEATURES[i % FEATURES.length]!, verb: pick(VERBS), hand: pick(AGENTS), step: pick(STEPS), date, event,
      job: `${pick(syll)}${pick(syll)}${pick(syll)}-sync`, owner: pick(AGENTS),
    };
  });

  const facts: EvalFact[] = [];
  const add = (key: string, kind: MemoryKind, content: string, supersededBy?: string): void => { facts.push({ key, kind, content, ...(supersededBy ? { supersededBy } : {}) }); };
  comps.forEach((c) => {
    const k = `c${String(c.i).padStart(2, "0")}`;
    const d = 100 + c.i;
    add(`${k}.cfg0`, "fact", `Decision D-${d}: ${c.name} ${c.param.en} set to ${c.v0} (flag ${c.param.flag})`, `${k}.cfg1`);
    add(`${k}.cfg1`, "fact", `Decision D-${d + 100}: ${c.name} ${c.param.en} set to ${c.v1} (flag ${c.param.flag}); the earlier value ${c.v0} no longer applies`);
    add(`${k}.why`, "fact", `Changed ${c.name} ${c.param.en} from ${c.v0} to ${c.v1} because ${c.reason}`);
    add(`${k}.fail`, "fact", `The ${c.name} ${c.action} failed last time with ${c.failure}`);
    add(`${k}.who`, "fact", `${c.agent} ${c.verb[0]} the ${c.feature} of the ${c.name}`);
    add(`${k}.hand`, "open_thread", `Handoff from ${c.hand}: ${c.name} work is unfinished; next step is to ${c.step}`);
    add(`${k}.date`, "fact", `${c.date}: ${c.name} ${c.event}`);
    add(`${k}.job`, "structure", `The ${c.job} job runs inside the ${c.name}`);
    add(`${k}.own`, "structure", `The ${c.name} is maintained by agent ${c.owner}`);
    add(`${k}.tr`, "fact", `Karar K-${d}: ${c.mod.tr} ${c.base.tr} için ${c.param.tr} ${c.v1} olarak belirlendi`);
  });
  NOISE.forEach((n, i) => add(`n${String(i).padStart(2, "0")}`, "fact", n));

  // Split by entity: 8 components feed dev, the other 22 held-out (16 sampled per family).
  const order = shuffle(comps.map((c) => c.i));
  const devSet = order.slice(0, 8);
  const heldSet = order.slice(8);
  const key = (c: Comp, s: string): string => `c${String(c.i).padStart(2, "0")}.${s}`;
  const spell = (c: Comp, n: number): string => (n % 2 ? c.name : `${c.mod.en} ${c.base.en}`);
  const monthDay = (c: Comp, n: number): string => { const [, m, dd] = c.date.split("-"); return n % 2 ? `${Number(dd)} ${MONTHS[Number(m) - 1]}` : `${MONTHS[Number(m) - 1]} ${Number(dd)}`; };
  const fold = (s: string): string => s.replace(/ç/g, "c").replace(/ğ/g, "g").replace(/ı/g, "i").replace(/ö/g, "o").replace(/ş/g, "s").replace(/ü/g, "u");
  const typo = (w: string, n: number): string => {
    if (w.length < 5) return w;
    const p = 1 + (n % (w.length - 2));
    if (n % 3 === 0) return w.slice(0, p) + w.slice(p + 1);                       // deletion
    if (n % 3 === 1) return w.slice(0, p) + w[p + 1] + w[p] + w.slice(p + 2);     // transposition
    return w.slice(0, p) + (w[p] === "e" ? "a" : "e") + w.slice(p + 1);          // substitution
  };

  type Gen = (c: Comp, n: number) => { q: string; expect: string[]; lang?: "en" | "tr" };
  const gens: Record<string, Gen> = {
    decided: (c, n) => ({ q: [`which flag sets the ${c.param.en} for ${spell(c, n)}`, `what was decided for ${spell(c, n)} ${c.param.en}, and under which flag`, `${spell(c, n)}: flag and value chosen for the ${c.param.en}`][n % 3]!, expect: [key(c, "cfg1")] }),
    why: (c, n) => ({ q: [`why was the ${spell(c, n)} ${c.param.en} changed`, `reason for changing the ${c.param.en} of ${spell(c, n)}`, `what motivated the new ${spell(c, n)} ${c.param.en}`][n % 3]!, expect: [key(c, "why")] }),
    failed: (c, n) => ({ q: [`what failed last time with the ${spell(c, n)} ${c.action}`, `why did the ${spell(c, n)} ${c.action} break before`, `cause of the earlier ${spell(c, n)} ${c.action} failure`][n % 3]!, expect: [key(c, "fail")] }),
    who: (c, n) => ({ q: [`which agent ${c.verb[1] === "merged" ? "merged" : c.verb[1]} the ${c.feature} in ${spell(c, n)}`, `who did the ${c.feature} work on the ${spell(c, n)}`, `${spell(c, n)} ${c.feature}: which agent was it`][n % 3]!, expect: [key(c, "who")] }),
    time: (c, n) => ({ q: [`what happened to the ${spell(c, n)} on ${monthDay(c, n)}`, `which component ${c.event} on ${monthDay(c, n + 1)}`, `${spell(c, n)} changes in ${MONTHS[Number(c.date.split("-")[1]) - 1]}`, `date-stamped note for ${spell(c, n)} from ${monthDay(c, n)}`][n % 4]!, expect: [key(c, "date")] }),
    stale: (c, n) => ({ q: [`is the ${spell(c, n)} ${c.param.en} still ${c.v0}`, `${spell(c, n)} ${c.param.en} is not ${c.v0} anymore, what is it now`, `current ${c.param.en} of the ${spell(c, n)}, not the old ${c.v0}`][n % 3]!, expect: [key(c, "cfg1")] }),
    history: (c, n) => ({ q: [`what was the ${spell(c, n)} ${c.param.en} before it was changed`, `previous ${c.param.en} of ${spell(c, n)}`, `${spell(c, n)} ${c.param.en} used to be what`, `older value of the ${c.param.en} setting in ${spell(c, n)}`, `how was ${spell(c, n)} ${c.param.en} set earlier`][n % 5]!, expect: [key(c, "cfg0"), key(c, "why")] }),
    multihop: (c, n) => ({ q: [`who maintains the component that runs the ${c.job} job`, `which agent owns whatever runs ${c.job}`, `${c.job} job: who is responsible for the component running it`, `name the maintainer of the service hosting the ${c.job} task`, `the component behind ${c.job} has which agent as its maintainer`, `whose maintenance covers the job called ${c.job}`][n % 6]!, expect: [key(c, "job"), key(c, "own")] }),
    handoff: (c, n) => ({ q: [`what did ${c.hand} leave unfinished on the ${spell(c, n)}`, `next step in the ${spell(c, n)} handoff`, `open work on ${spell(c, n)} after the handoff`][n % 3]!, expect: [key(c, "hand")] }),
    typo: (c, n) => ({ q: `which flag sets the ${typo(c.param.en.split(" ")[0]!, n)} ${typo(c.param.en.split(" ")[1]!, n + 1)} for ${typo(c.mod.en, n + 2)} ${typo(c.base.en, n + 3)}`, expect: [key(c, "cfg1")] }),
    abbrev: (c, n) => ({ q: [`${c.mod.en} ${c.base.abbr} ${c.param.abbr} flag`, `cfg for ${c.param.abbr} on ${c.mod.en} ${c.base.abbr}`, `${c.base.abbr} ${c.mod.en}: ${c.param.abbr} setting`, `value picked for ${c.param.abbr}, ${c.mod.en}-${c.base.abbr}`, `where is ${c.param.abbr} of the ${c.base.abbr} (${c.mod.en}) configured`][n % 5]!, expect: [key(c, "cfg1")] }),
    "tr-inflect": (c, n) => ({ lang: "tr", q: [`${c.mod.tr} ${c.base.forms[n % c.base.forms.length]} ${c.param.tr} kaç olarak belirlendi`, `${c.mod.tr} ${c.base.forms[n % c.base.forms.length]} ${c.param.tr} ne kadar`, `${c.base.forms[n % c.base.forms.length]} ${c.mod.tr} için ${c.param.tr} değeri nedir`][n % 3]!, expect: [key(c, "tr")] }),
    "tr-ascii": (c, n) => ({ lang: "tr", q: fold([`${c.mod.tr} ${c.base.forms[n % c.base.forms.length]} ${c.param.tr} kaç olarak belirlendi`, `${c.mod.tr} ${c.base.tr} ${c.param.tr} ne kadar`, `${c.base.tr} ${c.mod.tr} için ${c.param.tr} değeri nedir`][n % 3]!), expect: [key(c, "tr")] }),
    xling: (c, n) => ({ lang: "tr", q: [`${spell(c, n)} için ${c.param.tr} ne olarak belirlendi`, `${spell(c, n)} bileşeninin ${c.param.tr} değeri neydi`, `${spell(c, n)} üzerinde ${c.param.tr} kaçtı`, `${c.param.tr}: ${spell(c, n)} için seçilen değer`, `${spell(c, n)} ${c.param.tr} hakkında karar neydi`][n % 5]!, expect: [key(c, "cfg1"), key(c, "tr")] }),
    paraphrase: (c, n) => ({ q: [`${c.param.syn} for the ${spell(c, n)}`, `${spell(c, n)}: ${c.param.syn}`, `tell me ${c.param.syn} in the ${spell(c, n)}`][n % 3]!, expect: [key(c, "cfg1")] }),
  };
  const dev: EvalQuery[] = [];
  const heldout: EvalQuery[] = [];
  for (const fam of FAMILIES) {
    const gen = gens[fam]!;
    const heldPick = shuffle(heldSet).slice(0, 16);
    devSet.forEach((ci, n) => { const g = gen(comps[ci]!, n); dev.push({ id: `${fam}-d${n + 1}`, family: fam, split: "dev", lang: g.lang ?? "en", q: g.q, expect: g.expect }); });
    heldPick.forEach((ci, n) => { const g = gen(comps[ci]!, n); heldout.push({ id: `${fam}-h${n + 1}`, family: fam, split: "heldout", lang: g.lang ?? "en", q: g.q, expect: g.expect }); });
  }
  const negs = shuffle([...OFF_DOMAIN, ...ABSENT_ENTITY]);
  const mkNeg = (xs: string[], split: "dev" | "heldout"): EvalQuery[] => xs.map((q, n) => ({ id: `${NEGATIVE_FAMILY}-${split === "dev" ? "d" : "h"}${n + 1}`, family: NEGATIVE_FAMILY, split, lang: /[çğıöşü]|nedir|tarifi|nasıl|hangisi|kuralı|bileti|sayısı|sınırı/.test(q) ? "tr" : "en", q, expect: [] }));
  return { seed, facts, dev, heldout, negatives: { dev: mkNeg(negs.slice(0, 10), "dev"), heldout: mkNeg(negs.slice(10, 40), "heldout") } };
}

/** The battery-audit shape ({questions, negatives, audit}) for one split. */
export function batteryOf(w: EvalWorld, split: "dev" | "heldout"): Record<string, unknown> {
  const held = split === "heldout";
  return {
    _note: held
      ? "Held-out split of the seeded synthetic ledger (scripts/recall-eval-gen.mjs, seed " + w.seed + "). Gold = the fact the generator built to answer the query; no retriever output was consulted. Entities here never appear in the dev split. Do NOT tune on this file."
      : "Dev split of the same ledger: the only split recall changes may be tuned on. 8 components disjoint from held-out.",
    audit: held ? { heldOut: true, labelBasis: "independent", tunedOn: false } : { heldOut: false, labelBasis: "independent", tunedOn: true },
    questions: w[split],
    negatives: w.negatives[split],
  };
}
