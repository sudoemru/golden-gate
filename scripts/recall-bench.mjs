#!/usr/bin/env node
/**
 * Offline recall benchmark over the 33 ablation tasks (lexical path, no network).
 *   node scripts/recall-bench.mjs [--json]
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatReport, loadQueries, runBench } from "../src/recall-bench.testkit.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, "../docs/tests/ablation");
const r = runBench(join(dir, "tasks"), loadQueries(join(dir, "recall-queries.json")));
if (process.argv.includes("--json")) { const { results, ...rest } = r; console.log(JSON.stringify(rest, null, 2)); }
else console.log(formatReport(r));
