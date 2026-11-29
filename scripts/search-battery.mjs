// Battery for search by meaning over notes (26.09, measurement.md §5.55): paraphrased questions with a
// known note on THIS machine, and 25 questions this brain cannot answer. Words-only vs hybrid, hit@5.
// Run: node scripts/search-battery.mjs (needs Ollama + bge-m3). Private: never synced to the public mirror.
// --json: one object {stamp, metrics, cases, none, ms} on stdout, the per-question lines on stderr. The stamp's
// note digest covers note ids only — never note text; compare two runs with `opengate measure compare`.
const { Ledger } = await import("../src/ledger.ts");
const { indexPending } = await import("../src/search.ts");
const { searchHybrid } = await import("../src/search-semantic.ts");
const { ollamaEmbedder, sanitizeEmbed } = await import("../src/embed.ts");
const { digest, measureStamp } = await import("../src/measure-stamp.ts");
const { dirname, join } = await import("node:path");
const { fileURLToPath } = await import("node:url");
const json = process.argv.includes("--json");
const say = json ? (...a) => console.error(...a) : (...a) => console.log(...a);
const K = 5;

const cases = [
  ["why did we stop adding screens to the dashboard", 79],
  ["when does the nightly memory compaction job run", 56],
  ["is GPT hooked up to the shared memory", 57],
  ["what is the minimum runtime version", 54],
  ["where is the open-source copy of the code", 48],
  ["should the remote shell route be built", 77],
  ["prompt suggestions give the facts directly rather than a link", 73],
  ["approval from the browser page in unattended mode", 75],
  ["the health check on the golf website server was read-only", 80],
  ["baseline numbers to re-measure next week", 60],
];
const none = ["how to bake sourdough bread", "quarterly tax filing deadline", "kubernetes pod autoscaling", "best hiking trails in the alps", "how do I renew my passport",
  "how do we configure the postgres read replica", "what does our GitHub Actions CI pipeline run", "push notifications for the iOS app", "stripe webhook signature verification",
  "which font does the landing page use", "rate limiting on the public REST API", "how is the docker image tagged for staging", "redis cache eviction policy",
  "graphql schema for the orders endpoint", "who owns the on-call rotation", "why does the webpack build take so long", "terraform state file location",
  "unit test coverage threshold for pull requests", "jwt token expiry for the mobile login", "s3 bucket lifecycle rules"];

const ledger = new Ledger();
indexPending(ledger.database, ledger.key);
const embedder = ollamaEmbedder({ ...sanitizeEmbed({ provider: "ollama", model: "bge-m3" }), timeoutMs: 60_000 });
let words = 0, hybrid = 0, ms = [];
for (const [q, id] of cases) {
  const w = (await searchHybrid(ledger.database, q, { kind: "note", limit: K })).hits.some((h) => h.id === id);
  const t = performance.now();
  const r = await searchHybrid(ledger.database, q, { kind: "note", limit: K }, { embedder });
  ms.push(Math.round(performance.now() - t));
  const h = r.hits.some((x) => x.id === id);
  words += w; hybrid += h;
  say(`${h ? "HIT " : "miss"} ${w ? "(words too)" : "           "} #${id}  ${q}  → ${r.hits.slice(0, 3).map((x) => `${x.kind}#${x.id}/${x.via}`).join(" ")}  [${r.info?.status}]`);
}
let falseHits = 0;
for (const q of none) {
  const r = await searchHybrid(ledger.database, q, { kind: "note", limit: K }, { embedder });
  const meaning = r.hits.filter((x) => x.via !== "words");
  falseHits += meaning.length;
  say(`none: ${q} → ${meaning.map((x) => `#${x.id}`).join(" ") || "nothing"}`);
}
say(`\nwords-only hit@5 ${words}/${cases.length} · hybrid hit@5 ${hybrid}/${cases.length} · meaning hits on unanswerable ${falseHits} · ms ${ms.join(",")}`);
if (json) {
  const noteIds = ledger.database.prepare("SELECT id FROM notes ORDER BY id").all().map((r) => Number(r.id));
  const stamp = measureStamp({
    workload: { cases: digest({ cases, none }), notes: digest(noteIds) },
    estimator: { name: "hit-at-k", version: 1, params: { k: K } },
    conditions: { embedder: "ollama/bge-m3" },
    cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
  });
  const metrics = { "hit5.words": words / cases.length, "hit5.hybrid": hybrid / cases.length, falseHits };
  console.log(JSON.stringify({ stamp, metrics, cases: cases.length, none: none.length, ms }, null, 2));
}
ledger.close();
