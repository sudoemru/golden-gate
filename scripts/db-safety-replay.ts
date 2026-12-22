// Measurement tool (read-only): how often would db-safety ask about the shell commands recorded in a ledger?
//   node --no-warnings scripts/db-safety-replay.ts <ledger.db> [limit]
// Opens the ledger read-only and prints COUNTS only (never a command, a reason or a path). Every db-safety ask
// on real traffic is counted as a possible false alarm, so `askRate` is an upper bound on the false-positive rate.
import { DatabaseSync } from "node:sqlite";
import { dbSafetyVerdict } from "../src/db-safety.ts";
import { normaliseInput } from "../src/policy.ts";

const [dbPath, lim] = process.argv.slice(2);
if (!dbPath) throw new Error("usage: db-safety-replay.ts <ledger.db> [limit]");
const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare(
  "SELECT payload FROM events WHERE event_type IN ('PreToolUse','PostToolUse') AND payload IS NOT NULL ORDER BY id DESC LIMIT ?",
).all(Number(lim ?? 400000)) as Array<{ payload: string }>;

const commands = new Map<string, number>();
let unreadable = 0;
for (const r of rows) {
  try {
    const p = JSON.parse(r.payload) as Record<string, unknown>;
    const input = (p.tool_input ?? p.input ?? p) as Record<string, unknown>;
    const c = input?.command ?? p.command;
    if (typeof c === "string" && c) commands.set(c, (commands.get(c) ?? 0) + 1);
  } catch { unreadable++; /* sealed or truncated payload */ }
}

const kinds: Record<string, number> = {};
const clients: Record<string, number> = {};
let asked = 0, askedCalls = 0, calls = 0, mentionsClient = 0;
const t0 = performance.now();
for (const [command, n] of commands) {
  calls += n;
  if (/\b(?:mysql|mariadb|psql|sqlite3)\b/.test(command)) mentionsClient++;
  let hit: ReturnType<typeof dbSafetyVerdict> = null;
  try { hit = dbSafetyVerdict({ mode: "ask" }, normaliseInput({ command })); } catch { hit = { kind: "too-long", reason: "" }; }
  if (!hit) continue;
  asked++;
  askedCalls += n;
  kinds[hit.kind] = (kinds[hit.kind] ?? 0) + 1;
  const who = /\b(mysql|mariadb|psql|sqlite3)\b/.exec(command)?.[1] ?? "interpreter";
  clients[who] = (clients[who] ?? 0) + 1;
}
const pct = (a: number, b: number): number => (b ? Math.round((a / b) * 10000) / 100 : 0);
console.log(JSON.stringify({
  events: rows.length, unreadablePayloads: unreadable,
  shellCalls: calls, distinctCommands: commands.size, commandsNamingAClient: mentionsClient,
  asked, askedCalls, askRatePctOfDistinct: pct(asked, commands.size), askRatePctOfCalls: pct(askedCalls, calls),
  byKind: kinds, byClient: clients, seconds: Math.round((performance.now() - t0) / 100) / 10,
}));
