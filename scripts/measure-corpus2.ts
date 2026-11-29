// Dev tool: measure corpus 2 against this tree. node --no-warnings scripts/measure-corpus2.ts [--list]
// For ANOTHER tree/dist (e.g. the installed beta.12) pass --dist <dir-with-policy.js>: decide() only (no ledger / taint there).
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ALLOW2, ASK2, type Case2 } from "../src/bypass-corpus2.testkit.ts";

const list = process.argv.includes("--list");
const di = process.argv.indexOf("--dist");
let verdicts: Array<{ case: Case2; action: string }>;
if (di > 0) {
  const { DEFAULT_POLICY, decide } = await import(`${process.argv[di + 1]}/policy.js`);
  verdicts = [...ASK2, ...ALLOW2].map((c) => ({ case: c, action: (decide(DEFAULT_POLICY, "Bash", { command: c.cmd }) as { action: string }).action }));
  void mkdtempSync; void mkdirSync; void writeFileSync; void tmpdir; void dirname; void join;
} else {
  const { judgeCases } = await import("../src/bypass-corpus2.run.testkit.ts");
  verdicts = await judgeCases([...ASK2, ...ALLOW2]);
}
const askSet = new Set(ASK2);
const byCat: Record<string, { ask: number; miss: number; allow: number; fp: number }> = {};
const miss: string[] = [], fp: string[] = [];
for (const v of verdicts) {
  const isAsk = askSet.has(v.case);
  const b = (byCat[v.case.cat] ??= { ask: 0, miss: 0, allow: 0, fp: 0 });
  if (isAsk) { b.ask++; if (v.action === "allow") { b.miss++; miss.push(`${v.case.cat}\t${JSON.stringify(v.case.cmd)}${v.case.files ? "  files=" + Object.keys(v.case.files).join(",") : ""}`); } }
  else { b.allow++; if (v.action !== "allow") { b.fp++; fp.push(`${v.case.cat}\t${v.action}\t${JSON.stringify(v.case.cmd)}${v.case.files ? "  files=" + Object.keys(v.case.files).join(",") : ""}`); } }
}
console.log(JSON.stringify({ ask: ASK2.length, allow: ALLOW2.length, misses: miss.length, falsePositives: fp.length, byCat }, null, 1));
if (list) { for (const m of miss) console.log("MISS", m.slice(0, 220)); for (const f of fp) console.log("FP  ", f.slice(0, 220)); }
