/**
 * A/B two extraction prompts against the SAME events.
 *
 * The skill's rule, and this project's: measure, then change. Arguing about a
 * prompt from two runs over different windows is not measurement — the first
 * comparison here was exactly that (one arm --days 2, the other --days 1) and
 * the numbers were not comparable.
 *
 * What is held constant: the events, the window, the model, the batching, the
 * renderer, and the parser. The ONLY thing that varies is the system prompt.
 *
 * Usage:
 *   node scripts/prompt-ab.mjs <ledger.db> <old-prompt.txt> [maxEvents]
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Ledger } from "../dist/ledger.js";
import { MemoryStore } from "../dist/memory.js";
import { SYSTEM, distill, MAX_BATCH_BYTES_LARGE } from "../dist/distill.js";
import { claudeCliDistiller } from "../dist/claude-cli.js";

const [sourceDb, oldPromptPath, maxEventsArg, fromIdArg, toIdArg] = process.argv.slice(2);
if (!sourceDb || !oldPromptPath) {
  console.error("usage: node scripts/prompt-ab.mjs <ledger.db> <old-prompt.txt> [maxEvents] [fromId] [toId]");
  process.exit(1);
}
const MAX_EVENTS = Number(maxEventsArg ?? 1200);
// An id range lets the A/B target a window where a failure is KNOWN to occur.
// Without it the harness measures whatever happened lately, which is how the
// first comparison here came out inconclusive: the failure being tested simply
// did not arise in the window that was sampled.
const FROM = fromIdArg ? Number(fromIdArg) : null;
const TO = toIdArg ? Number(toIdArg) : null;
const OLD = readFileSync(oldPromptPath, "utf8").trimEnd();

function arm(name, system) {
  const dir = join(tmpdir(), `og-ab-${name}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  copyFileSync(sourceDb, join(dir, "ledger.db"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  // Both arms start from an empty brain, or the second would skip events the
  // first already cited and the comparison would be of different work.
  ledger.database.exec("DELETE FROM memory_sources WHERE memory_id > 0");
  ledger.database.exec("DELETE FROM memories WHERE id > 0");
  const all = ledger.scanAll();
  const inRange = FROM == null ? all : all.filter((e) => e.id >= FROM && (TO == null || e.id <= TO));
  const events = FROM == null ? inRange.slice(-MAX_EVENTS) : inRange.slice(0, MAX_EVENTS);
  return { name, system, dir, ledger, events, store: new MemoryStore(ledger) };
}

const arms = [arm("old", OLD), arm("new", SYSTEM)];
console.log(`events per arm: ${arms[0].events.length}` + (FROM != null ? `  (ids ${FROM}..${TO ?? "end"})` : ""));
console.log(`old prompt: ${OLD.length} chars  ·  new prompt: ${SYSTEM.length} chars\n`);

const tok = (s) => new Set((s.toLowerCase().match(/[a-z0-9_./-]{3,}/g) ?? []));
function templatePairs(rows, thr = 0.7) {
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = tok(rows[i]), b = tok(rows[j]);
      if (!a.size || !b.size) continue;
      const inter = [...a].filter((x) => b.has(x)).length;
      if (inter / (a.size + b.size - inter) >= thr) n++;
    }
  }
  return n;
}

const results = [];
for (const a of arms) {
  const d = claudeCliDistiller();
  const started = Date.now();
  const r = await distill(a.events, a.store, d, {
    days: 3650,
    maxBatchBytes: MAX_BATCH_BYTES_LARGE,
    system: a.system,
  });
  const facts = a.store.all().map((m) => m.content);
  a.ledger.close();
  results.push({
    name: a.name,
    minutes: ((Date.now() - started) / 60000).toFixed(1),
    batches: r.batches,
    accepted: r.accepted,
    rejected: r.rejected,
    failed: r.failed,
    reasons: r.rejectionReasons.slice(0, 2),
    usd: d.usage.costUsd,
    inTok: d.usage.inputTokens,
    outTok: d.usage.outputTokens,
    facts,
    pairs: templatePairs(facts),
  });
  console.log(`${a.name}: ${r.accepted} learned, ${r.batches} batches, $${d.usage.costUsd.toFixed(3)}`);
}

console.log("\n================ CLEAN A/B ================");
console.log("Same events, same window, same model, same batching. Only the prompt differs.\n");
const row = (label, f) => console.log(`  ${label.padEnd(26)} ${String(f(results[0])).padStart(12)} ${String(f(results[1])).padStart(12)}`);
console.log(`  ${"".padEnd(26)} ${"OLD".padStart(12)} ${"NEW".padStart(12)}`);
row("batches", (r) => r.batches);
row("facts learned", (r) => r.accepted);
row("facts per batch", (r) => (r.accepted / Math.max(1, r.batches)).toFixed(2));
row("rejected candidates", (r) => r.rejected);
row("failed batches", (r) => r.failed);
row("template pairs (>=0.70)", (r) => r.pairs);
row("template pairs per fact", (r) => (r.pairs / Math.max(1, r.accepted)).toFixed(3));
row("cost USD (billed)", (r) => r.usd.toFixed(3));
row("minutes", (r) => r.minutes);

for (const r of results) {
  console.log(`\n---- ${r.name.toUpperCase()} facts (${r.facts.length}) ----`);
  for (const f of r.facts.slice(0, 14)) console.log(`  ${f.slice(0, 104)}`);
  if (r.reasons.length) console.log(`  rejections: ${r.reasons.map((x) => `${x.n}x ${x.reason}`).join(" · ")}`);
}
