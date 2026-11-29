#!/usr/bin/env node
/** Regenerate (or with --check, verify) the derived reference pages. See docs-lib.mjs. */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { ROOT, generate } from "./docs-lib.mjs";

const check = process.argv.includes("--check");
const files = await generate();
let stale = 0;
for (const [rel, text] of Object.entries(files)) {
  const dest = join(ROOT, rel);
  const current = existsSync(dest) ? readFileSync(dest, "utf8") : null;
  if (current === text) { console.log(`docs-gen: ${rel} up to date`); continue; }
  if (check) { console.error(`docs-gen: ${rel} is stale; run npm run docs:gen`); stale++; continue; }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text);
  console.log(`docs-gen: wrote ${rel}`);
}
process.exit(stale ? 1 : 0);
