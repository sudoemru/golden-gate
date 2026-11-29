#!/usr/bin/env node
/**
 * Compare two measurement results (NB-002): may the difference between them be read as a change?
 *
 *   node scripts/measure-compare.mjs <before.json> <after.json> [--json]
 *
 * Thin wrapper over src/measure-compare.ts (the same logic as `opengate measure compare`, without the
 * receipt). Reads the stamp from `.meta.stamp` (ablation results) or `.stamp`. COMPARABLE prints the
 * per-metric delta (per-family lift for ablation results); BREAK and UNKNOWN print why and NO delta.
 * Exit: 0 COMPARABLE · 1 BREAK · 2 UNKNOWN · 3 usage/unreadable file.
 */
import { readFileSync } from "node:fs";
import { compareResults, exitCodeOf, renderComparison } from "../src/measure-compare.ts";

const args = process.argv.slice(2);
const json = args.includes("--json");
const files = args.filter((a) => a !== "--json");
if (files.length !== 2) { console.error("usage: node scripts/measure-compare.mjs <before.json> <after.json> [--json]"); process.exit(3); }

const read = (p) => {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch (e) { console.error(`measure-compare: cannot read ${p}: ${e.message}`); process.exit(3); }
};
const [a, b] = files.map(read);
const cmp = compareResults(a, b);
console.log(json ? JSON.stringify(cmp, null, 2) : renderComparison(cmp));
process.exit(exitCodeOf(cmp));
