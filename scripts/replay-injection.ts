// Dev tool: replay the PostToolUse results recorded in a ledger (read-only) through the prompt-injection taint rule of THIS checkout.
//   node --no-warnings scripts/replay-injection.ts <ledger.db> [windowCalls]
// Reports how many outputs would taint a session (by kind and source class) and which later calls, inside the window, are in a
// risky class — i.e. the calls that were allowed then and would be asks now. A PostToolUse exists only for a call that ran, so
// every hit is an allow→ask. Prints no output text: source label, kinds, category and the first 120 characters of the follow-up.
import { DatabaseSync } from "node:sqlite";
import { BUILTIN_ALLOW_HOSTS } from "../src/egress-rules.ts";
import { injectionTaintOf, riskyFollowUp, TAINT_CALLS, TAINT_MAX_AGE_MS } from "../src/injection-taint.ts";

const [dbPath, win] = process.argv.slice(2);
if (!dbPath) throw new Error("usage: replay-injection.ts <ledger.db> [windowCalls]");
const window = Number(win ?? TAINT_CALLS);
const db = new DatabaseSync(dbPath, { readOnly: true });
const it = db.prepare("SELECT id, ts, session_id, tool_name, payload, cwd FROM events WHERE event_type = 'PostToolUse' AND payload IS NOT NULL ORDER BY id").iterate() as Iterable<{ id: number; ts: string; session_id: string; tool_name: string | null; payload: string; cwd: string | null }>;

type State = { taintId: number; ts: number; left: number; source: string; kinds: string[] };
const live = new Map<string, State>();
let posts = 0, unreadable = 0, taints = 0;
const byKind: Record<string, number> = {};
const bySource: Record<string, number> = {};
const hits: Array<{ session: string; taint: number; call: number; tool: string; category: string; source: string; kinds: string[]; cmd: string }> = [];
const taintedSessions = new Set<string>();
const byCategory: Record<string, number> = {};

for (const r of it) {
  posts++;
  let payload: unknown;
  try { payload = JSON.parse(r.payload); } catch { unreadable++; continue; }
  if (!payload || typeof payload !== "object") { unreadable++; continue; }
  const when = Date.parse(r.ts);
  // 1) is this call inside a live window, and risky? (judged BEFORE this result can renew the taint)
  const st = live.get(r.session_id);
  if (st) {
    if (st.left <= 0 || when - st.ts > TAINT_MAX_AGE_MS) live.delete(r.session_id);
    else {
      st.left--;
      const input = (payload as { tool_input?: unknown }).tool_input;
      const category = r.tool_name ? riskyFollowUp(r.tool_name, input, r.cwd, [...BUILTIN_ALLOW_HOSTS]) : null;
      if (category) {
        byCategory[category] = (byCategory[category] ?? 0) + 1;
        const c = (input && typeof input === "object" ? ((input as Record<string, unknown>).command ?? (input as Record<string, unknown>).file_path ?? (input as Record<string, unknown>).path ?? "") : "") as string;
        hits.push({ session: r.session_id.slice(0, 8), taint: st.taintId, call: r.id, tool: r.tool_name ?? "?", category, source: st.source, kinds: st.kinds, cmd: String(c).replace(/\s+/g, " ").slice(0, 120) });
      }
    }
  }
  // 2) does this result taint the session?
  const t = injectionTaintOf({ agent: "replay", sessionId: r.session_id, eventType: "PostToolUse", toolName: r.tool_name, cwd: r.cwd, payload });
  if (t) {
    taints++;
    taintedSessions.add(r.session_id);
    for (const k of t.kinds) byKind[k] = (byKind[k] ?? 0) + 1;
    bySource[t.cls] = (bySource[t.cls] ?? 0) + 1;
    live.set(r.session_id, { taintId: r.id, ts: when, left: window, source: t.source.slice(0, 60), kinds: t.kinds });
  }
}
console.log(JSON.stringify({ postToolUse: posts, unreadable, taintingOutputs: taints, taintedSessions: taintedSessions.size, byKind, bySource, windowCalls: window, newAsks: hits.length, byCategory }));
for (const h of hits.slice(0, 80)) console.log(`ask #${h.call} (taint #${h.taint}, ${h.source}, ${h.kinds.join("+")}) ${h.tool}: ${h.category} — ${JSON.stringify(h.cmd)}`);
