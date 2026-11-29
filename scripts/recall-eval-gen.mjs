#!/usr/bin/env node
/**
 * Regenerates the held-out recall evaluation set (src/recall-eval.testkit.ts) byte-identically.
 *   node scripts/recall-eval-gen.mjs [--seed N] [--check]   # --check: exit 1 if the committed files differ
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_SEED, batteryOf, buildWorld } from "../src/recall-eval.testkit.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "recall-eval");
const i = process.argv.indexOf("--seed");
const w = buildWorld(i > 0 ? Number(process.argv[i + 1]) : EVAL_SEED);
const out = {
  "ledger.json": { _note: "Synthetic project ledger (seed " + w.seed + "). `supersededBy` is a fact key: that fact was retired by a receipt.", seed: w.seed, facts: w.facts },
  "dev.json": batteryOf(w, "dev"),
  "heldout.json": batteryOf(w, "heldout"),
};
let drift = 0;
mkdirSync(dir, { recursive: true });
for (const [name, data] of Object.entries(out)) {
  const text = JSON.stringify(data, null, 1) + "\n";
  const f = join(dir, name);
  if (process.argv.includes("--check")) { if (!existsSync(f) || readFileSync(f, "utf8") !== text) { console.error(`${name}: differs`); drift++; } continue; }
  writeFileSync(f, text);
  console.log(`wrote ${f}`);
}
if (drift) process.exit(1);
