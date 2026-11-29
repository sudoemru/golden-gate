/**
 * `OG_CTX_EVAL_LEDGER=<copy of ledger.db> [OG_CTX_SET=heldout|both] [OG_CTX_COV=<0..1>] node src/context-eval-run.testkit.ts`
 * prints the context-compiler eval table. Use a COPY: opening a ledger can migrate it.
 */
import { runContextEval, meanP5, medianMs, keptPrecision, keptRecall, EVAL_TASKS, EVAL_TASKS_HELDOUT } from "./context-eval.testkit.ts";

const path = process.env.OG_CTX_EVAL_LEDGER;
if (!path) { console.error("set OG_CTX_EVAL_LEDGER to a copy of a ledger.db"); process.exit(2); }
const set = process.env.OG_CTX_SET ?? "tuning";
const tasks = set === "heldout" ? EVAL_TASKS_HELDOUT : set === "both" ? [...EVAL_TASKS, ...EVAL_TASKS_HELDOUT] : EVAL_TASKS;
const cov = process.env.OG_CTX_COV;
const rows = await runContextEval(path, 1500, tasks, cov !== undefined ? { coverageWeight: Number(cov) } : {});
console.log("| task | oracle items | kept | hits in top 5 | P@5 | ms | top 5 |");
console.log("|---|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.task} | ${r.expected} | ${r.got} | ${r.hits5} | ${r.p5 === null ? "n/a" : r.p5.toFixed(2)} | ${Math.round(r.ms)} | ${r.ranked.join(" ")} |`);
console.log(`\nset ${set} · coverageWeight ${cov ?? "default"} · scored ${rows.filter((r) => r.p5 !== null).length} · mean P@5 ${meanP5(rows).toFixed(3)} · kept-precision ${keptPrecision(rows).toFixed(3)} · kept-recall ${keptRecall(rows).toFixed(3)} · kept ${rows.reduce((a, r) => a + r.got, 0)} · median ${Math.round(medianMs(rows))} ms · max ${Math.round(Math.max(...rows.map((r) => r.ms)))} ms · ranking ${rows[0]?.ranking}`);
