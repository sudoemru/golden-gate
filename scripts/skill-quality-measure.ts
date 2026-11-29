/**
 * Measures how many mined skill steps cannot be run as written, and how many of those the rendered SKILL.md warns about.
 * Self-contained detectors (no import from the code under test), so the same script runs against an older tree:
 *
 *   OG_SRC=/path/to/tree/src OG_LEDGER=<COPY of ledger.db> node scripts/skill-quality-measure.ts
 *
 * Opening a ledger can migrate it: pass a copy.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const src = resolve(process.env.OG_SRC ?? new URL("../src", import.meta.url).pathname);
const dbPath = process.env.OG_LEDGER;
if (!dbPath) { console.error("set OG_LEDGER to a copy of a ledger.db"); process.exit(2); }
const { Ledger } = await import(pathToFileURL(`${src}/ledger.ts`).href);
const { mineAll } = await import(pathToFileURL(`${src}/skill-procedures.ts`).href);
const { renderSkill } = await import(pathToFileURL(`${src}/skill-forge.ts`).href);

const t0 = performance.now();
const ledger = new Ledger(dbPath);
const events = ledger.scanAll();
const cands = mineAll(events, { all: true }) as Array<{ id: string; kind?: string; commands: string[] }>;
const mineMs = Math.round(performance.now() - t0);
ledger.close();

const detect = (cmd: string): string[] => {
  const first = cmd.split("\n")[0] ?? "";
  const out: string[] = [];
  if (/<<-?\s*(?:'[^']*'|"[^"]*"|\\?[A-Za-z_]\w*)/.test(first)) out.push("heredoc");
  if (cmd.endsWith("...") && cmd.length >= 390) out.push("cut");
  const bare = first.replace(/\\./g, "").replace(/'[^']*'/g, "").replace(/"[^"]*"/g, "");
  if (/['"]/.test(bare) && !out.includes("heredoc")) out.push("quote");
  if (/\b(?:sed|perl|awk)\b/.test(first) && /['"]\{(?:branch|issue)\}|\{(?:branch|issue)\}\\[.\w]/.test(first)) out.push("placeholder-in-pattern");
  return out;
};
const WARNS = ["do not run it", "cut at 400", "unbalanced quote", "sed/perl pattern"];

const tally = { candidates: 0, steps: 0, broken: 0, unwarned: 0, byKind: {} as Record<string, number> };
const procs = cands.filter((c) => c.kind === "procedure");
const rows: string[] = [];
for (const [label, set] of [["procedures", procs], ["all candidates", cands]] as const) {
  const t = { candidates: set.length, steps: 0, broken: 0, unwarned: 0, candidatesWithBroken: 0, byKind: {} as Record<string, number> };
  for (const c of set) {
    const md = renderSkill(c as never).split("\n");
    let any = false;
    c.commands.forEach((cmd, i) => {
      t.steps++;
      const p = detect(cmd);
      if (!p.length) return;
      any = true; t.broken++;
      for (const k of p) t.byKind[k] = (t.byKind[k] ?? 0) + 1;
      const line = md.find((l) => l.startsWith(`${i + 1}. \``)) ?? "";
      if (!WARNS.some((w) => line.includes(w))) t.unwarned++;
    });
    if (any) t.candidatesWithBroken++;
  }
  rows.push(`| ${label} | ${t.candidates} | ${t.steps} | ${t.broken} (${Object.entries(t.byKind).map(([k, n]) => `${k} ${n}`).join(", ") || "-"}) | ${t.candidatesWithBroken} | ${t.unwarned} |`);
}
void tally;
console.log(`tree: ${src}  mine ${mineMs} ms`);
console.log("| set | candidates | steps | steps that cannot run as written | candidates with one | of those, rendered with NO warning |");
console.log("|---|---|---|---|---|---|");
for (const r of rows) console.log(r);
