#!/usr/bin/env node
/**
 * Battery quality audit (NB-006, src/battery-audit.ts).
 *
 *   node scripts/battery-audit.mjs                 # judge, injection and recall batteries
 *   node scripts/battery-audit.mjs <file.json>...  # any battery of the same shapes
 *   --json                                         # the reports as JSON
 *
 * Exit 1 if any battery is INVALID (a text labelled two ways, an unanswerable question).
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditBattery, renderAudit } from "../src/battery-audit.ts";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith("--"));
const targets = files.length ? files : ["judge-battery.json", "injection-battery.json", "recall-battery.json", "recall-eval/heldout.json"].map((f) => join(here, f));
const reports = targets.map((f) => auditBattery(basename(f), JSON.parse(readFileSync(f, "utf8"))));
console.log(args.includes("--json") ? JSON.stringify(reports, null, 2) : reports.map(renderAudit).join("\n\n"));
if (reports.some((r) => r.status === "INVALID")) process.exitCode = 1;
