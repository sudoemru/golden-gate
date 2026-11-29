// Dev tool: print the replayed commands that changed decision, in full, to a JSON file (for why-ask.ts).
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
const [dbPath, before, after, out, lim] = process.argv.slice(2);
const db = new DatabaseSync(dbPath!, { readOnly: true });
const rows = db.prepare("SELECT payload FROM events WHERE tool_name = 'Bash' AND payload IS NOT NULL ORDER BY id DESC LIMIT ?").all(Number(lim ?? 100000)) as Array<{ payload: string }>;
const cmds = new Set<string>();
for (const r of rows) { try { const p = JSON.parse(r.payload) as Record<string, unknown>; const i = (p.tool_input ?? p.input ?? p) as Record<string, unknown>; const c = i.command ?? p.command; if (typeof c === "string" && c.length < 20000) cmds.add(c); } catch { /* */ } }
const b = await import(`${resolve(before!)}/src/policy.ts`);
const a = await import(`${resolve(after!)}/src/policy.ts`);
const act = (m: any, c: string): string => m.decide(m.DEFAULT_POLICY, "Bash", { command: c }).action;
const reason = (m: any, c: string): string => m.decide(m.DEFAULT_POLICY, "Bash", { command: c }).reason;
const changed: Array<{ cmd: string; to: string; reason: string }> = [];
for (const c of cmds) { const y = act(a, c); if (act(b, c) !== y) changed.push({ cmd: c, to: y, reason: reason(a, c) }); }
writeFileSync(out!, JSON.stringify(changed, null, 1));
const byReason: Record<string, number> = {};
for (const c of changed) byReason[c.reason] = (byReason[c.reason] ?? 0) + 1;
console.log(JSON.stringify(byReason, null, 1));
