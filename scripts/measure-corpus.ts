// Dev tool: judge the beta.14 corpora (src/bypass-corpus.testkit.ts) with ANOTHER checkout's policy.
//   node --no-warnings scripts/measure-corpus.ts /path/to/checkout [--list]
// Strings are DATA; nothing is run. Prints false-positive (benign not allowed) and false-negative (bypass allowed) counts.
import { resolve } from "node:path";
import { BENIGN, HELD_OUT, bypassVectors, longScript } from "../src/bypass-corpus.testkit.ts";

const root = resolve(process.argv[2] ?? ".");
const list = process.argv.includes("--list");
const { DEFAULT_POLICY, decide } = await import(`${root}/src/policy.ts`);
const act = (c: string): string => (decide(DEFAULT_POLICY, "Bash", { command: c }) as { action: string }).action;

const fp: string[] = [];
const benign = [...BENIGN, longScript(60), longScript(300), longScript(900)];
for (const c of benign) if (act(c) !== "allow") fp.push(c);
const byCat: Record<string, { n: number; fn: number }> = {};
const fn: string[] = [];
for (const v of bypassVectors()) {
  const b = (byCat[v.cat] ??= { n: 0, fn: 0 });
  b.n++;
  if (act(v.cmd) === "allow") { b.fn++; fn.push(v.cmd); }
}
const heldFn = HELD_OUT.filter((c) => act(c) === "allow");
console.log(JSON.stringify({ root, benign: benign.length, falsePositives: fp.length, vectors: Object.values(byCat).reduce((a, b) => a + b.n, 0), falseNegatives: fn.length, byCat, heldOut: HELD_OUT.length, heldOutFalseNegatives: heldFn.length }));
if (list) { for (const c of heldFn) console.log("FN2", JSON.stringify(c).slice(0, 160)); for (const c of fp) console.log("FP ", JSON.stringify(c).slice(0, 160)); for (const c of fn) console.log("FN ", JSON.stringify(c).slice(0, 160)); }
