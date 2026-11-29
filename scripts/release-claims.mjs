#!/usr/bin/env node
/** Fail a release when shipped prose quotes an uncertified measured number. */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRepo, renderReleaseClaims } from "../src/release-claims.ts";

if (process.argv.length !== 2) {
  console.error("usage: node scripts/release-claims.mjs");
  process.exit(3);
}

try {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = checkRepo(root);
  console.log(renderReleaseClaims(report));
  process.exit(report.failures.length ? 1 : 0);
} catch (e) {
  console.error(`release-claims: internal error — ${e instanceof Error ? e.message : String(e)}`);
  process.exit(3);
}
