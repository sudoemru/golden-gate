#!/usr/bin/env node
// Runs straight from src/ via Node type stripping (same as scripts/*-battery.mjs); no build needed.
// Usage: node scripts/parse-fixtures.mjs [--write|--check]
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { buildCorpus, snapshot, differences } from "../src/parse-fixtures.testkit.ts";
const file = new URL("../docs/tests/parse-fixtures.json", import.meta.url);
const args = process.argv.slice(2);
if (args.length > 1 || args.some(a => !["--write", "--check"].includes(a))) {
  console.error("usage: node scripts/parse-fixtures.mjs [--write|--check]");
  process.exit(1);
}
const vectorsFile = new URL("../docs/tests/parity-vectors.json", import.meta.url);
if (!existsSync(vectorsFile)) {
  // The external vector file and the fixture snapshot derived from it are not part of the public mirror.
  console.log("parse-fixtures: no private parity vectors here (public mirror or fresh clone) - skipped");
  process.exit(0);
}
const vectors = JSON.parse(readFileSync(vectorsFile, "utf8")).vectors;
const start = performance.now();
const current = snapshot(buildCorpus(vectors));
const counts = {};
for (const e of current.entries) counts[e.source] = (counts[e.source] ?? 0) + 1;
console.log(`${current.entries.length} entries ${JSON.stringify(counts)}, ${Object.keys(current.entries[0].readers).length} readers, ${((performance.now() - start) / 1000).toFixed(3)} s`);
if (args.includes("--write")) {
  writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
  console.log(`wrote ${statSync(file).size} bytes`);
} else if (args.includes("--check")) {
  let previous;
  try { previous = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { console.error(`Cannot read snapshot: ${error.message}; run --write`); process.exit(1); }
  const diffs = differences(previous, current);
  for (const diff of diffs) console.error(diff);
  console.log(`${diffs.length} differences`);
  if (diffs.length) process.exitCode = 1;
}
