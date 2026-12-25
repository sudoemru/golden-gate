#!/usr/bin/env node
// Offline transcript-replay context measurement. No live calls, no model, no real home.
//
//   node scripts/transcript-replay.mjs [<fixture.json | dir> ...] [--json] [--min-hit 0.8]
//
// Default input: docs/tests/transcripts/. Replays each recorded transcript against a scratch ledger holding its facts
// and prints context tokens, recall tokens and the hit rate of the facts the agent needed. --min-hit exits 1 below it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const { parseTranscript, replayAll, renderReplay } = await import("../src/transcript-replay.ts");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const skip = new Set(["--min-hit", value("min-hit")]);
const inputs = args.filter((a) => !a.startsWith("--") && !skip.has(a));
const roots = inputs.length ? inputs : [resolve(import.meta.dirname, "..", "docs", "tests", "transcripts")];

const files = [];
for (const r of roots) {
  if (statSync(r).isDirectory()) for (const f of readdirSync(r).sort()) { if (f.endsWith(".json")) files.push(join(r, f)); }
  else files.push(r);
}
if (!files.length) { console.error("no transcript fixtures found"); process.exit(2); }

const report = replayAll(files.map((f) => parseTranscript(JSON.parse(readFileSync(f, "utf8")))));
console.log(flag("json") ? JSON.stringify(report, null, 2) : renderReplay(report));
const min = value("min-hit");
if (min !== undefined && report.total.hitRate < Number(min)) {
  console.error(`hit rate ${report.total.hitRate} is below --min-hit ${min}`);
  process.exit(1);
}
