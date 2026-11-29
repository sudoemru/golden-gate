// Dev tool: replay the Bash commands recorded in a ledger (read-only) through two checkouts' policies; report decision changes.
//   node --no-warnings scripts/replay-ledger.ts <ledger.db> <rootBefore> <rootAfter> [limit]
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

const [dbPath, before, after, lim] = process.argv.slice(2);
if (!dbPath || !before || !after) throw new Error("usage: replay-ledger.ts <ledger.db> <rootBefore> <rootAfter> [limit]");
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare("SELECT payload FROM events WHERE tool_name = 'Bash' AND payload IS NOT NULL ORDER BY id DESC LIMIT ?").all(Number(lim ?? 100000)) as Array<{ payload: string }>;
const cmds = new Set<string>();
for (const r of rows) {
  try {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    const input = (p.tool_input ?? p.input ?? p) as Record<string, unknown>;
    const c = input.command ?? p.command;
    if (typeof c === "string" && c.length < 20000) cmds.add(c);
  } catch { /* sealed or truncated payload */ }
}
const b = await import(`${resolve(before)}/src/policy.ts`);
const a = await import(`${resolve(after)}/src/policy.ts`);
const act = (m: { DEFAULT_POLICY: unknown; decide: (p: unknown, t: string, i: unknown) => { action: string } }, c: string) => m.decide(m.DEFAULT_POLICY, "Bash", { command: c }).action;
let same = 0;
const changed: Array<{ from: string; to: string; cmd: string }> = [];
for (const c of cmds) {
  const x = act(b, c), y = act(a, c);
  if (x === y) same++; else changed.push({ from: x, to: y, cmd: c.slice(0, 200) });
}
console.log(JSON.stringify({ rows: rows.length, distinctCommands: cmds.size, unchanged: same, changed: changed.length, loosened: changed.filter((c) => c.to === "allow").length }));
for (const c of changed.slice(0, 60)) console.log(`${c.from}->${c.to}`, JSON.stringify(c.cmd));
