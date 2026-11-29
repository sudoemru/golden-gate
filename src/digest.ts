/**
 * The daily digest — what happened, in one short read, from the ledger.
 *
 * The operator asked for a conversational surface instead of a dashboard
 * (26.09: "Hermes gibi bir şey yetmez mi?"). An agent answering "what happened
 * yesterday?" through MCP needs one call that returns a bounded, counted
 * summary — not ten tool calls and not a dump. Every number is counted by SQL
 * over the window; nothing is estimated; every string passes redact().
 */
import { TOOL_RESULT_SQL, type Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { silencedNoteIds } from "./note-groups.ts";

export type Digest = {
  hours: number;
  from: string;
  sessions: number;
  agents: Array<{ agent: string; calls: number }>;
  prompts: number;
  gate: { deny: number; ask: number; route: number; allow: number; topReasons: Array<{ reason: string; n: number }> };
  approvals: { asked: number; answered: number; pending: number };
  brain: { learned: number; standing: number; handedHints: number; recalls: number };
  distill: { runs: number; failed: number; costUsd: number | null };
  work: { todosOpened: number; todosClosed: number; decisions: string[]; friction: string[] };
  forge: { open: number };
  chain: { events: number };
};

const json = (s: string | null): Record<string, unknown> => { try { return JSON.parse(s ?? "{}") as Record<string, unknown>; } catch { return {}; } };

export function digest(ledger: Ledger, opts: { hours?: number; now?: number } = {}): Digest {
  const hours = Math.max(1, Math.min(24 * 14, opts.hours ?? 24));
  const now = opts.now ?? Date.now();
  const from = new Date(now - hours * 3_600_000).toISOString();
  const db = ledger.database;
  const one = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...(a as never[])) as { n: number | null }).n ?? 0;
  const has = (t: string) => one("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?", t) > 0;
  const rows = (types: string[]) =>
    db.prepare(`SELECT event_type, payload FROM events WHERE ts >= ? AND event_type IN (${types.map(() => "?").join(",")})`).all(from, ...types) as Array<{ event_type: string; payload: string | null }>;

  const gate = { deny: 0, ask: 0, route: 0, allow: 0 } as Record<string, number>;
  const reasons = new Map<string, number>();
  let asked = 0, answered = 0, handed = 0, recalls = 0, runs = 0, failed = 0, cost = 0, costSeen = false;
  const decided = new Set<string>(), requested: Array<{ nonce: string; exp: number }> = [];
  for (const r of rows(["GateDecision", "ApprovalRequested", "ApprovalDecision", "PromptHint", "Recall", "DistillRun"])) {
    const p = json(r.payload);
    if (r.event_type === "GateDecision") {
      const d = String(p.decision ?? "");
      if (Object.hasOwn(gate, d)) gate[d]!++;
      if (d !== "allow" && p.reason) { const k = redact(String(p.reason)).slice(0, 80); reasons.set(k, (reasons.get(k) ?? 0) + 1); }
    } else if (r.event_type === "ApprovalRequested") {
      asked++; if (typeof p.nonce === "string" && typeof p.expiresAt === "number") requested.push({ nonce: p.nonce, exp: p.expiresAt });
    } else if (r.event_type === "ApprovalDecision") {
      answered++; if (typeof p.nonce === "string") decided.add(p.nonce);
    } else if (r.event_type === "PromptHint") {
      if (Array.isArray(p.returned)) handed += (p.returned as unknown[]).length;
    } else if (r.event_type === "Recall") {
      if (p.via !== "hint") recalls++;
    } else {
      runs++;
      if (typeof p.failed === "number" && p.failed > 0 && !(typeof p.accepted === "number" && p.accepted > 0)) failed++;
      if (typeof p.costUsd === "number") { cost += p.costUsd; costSeen = true; }
    }
  }
  // operator-set wontfix and resolved-and-quiet groups are not pushed (note-groups.ts); read through the Ledger so sealed events count
  const silent = has("notes") ? silencedNoteIds(ledger) : new Set<number>();
  const notes = (kind: string) => has("notes")
    ? (db.prepare("SELECT id, content FROM notes WHERE kind = ? AND created_at >= ? ORDER BY id DESC").all(kind, from) as Array<{ id: number; content: string }>)
      .filter((n) => !silent.has(n.id)).slice(0, 3).map((n) => redact(n.content).slice(0, 140))
    : [];

  return {
    hours, from,
    sessions: one("SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE ts >= ? AND agent NOT IN ('opengate','panel')", from),
    agents: db.prepare(`SELECT agent, COUNT(*) AS calls FROM events WHERE ts >= ? AND event_type IN ${TOOL_RESULT_SQL} GROUP BY agent ORDER BY calls DESC`).all(from) as Array<{ agent: string; calls: number }>,
    prompts: one("SELECT COUNT(*) AS n FROM events WHERE ts >= ? AND event_type = 'UserPromptSubmit'", from),
    gate: { deny: gate.deny!, ask: gate.ask!, route: gate.route!, allow: gate.allow!, topReasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, n]) => ({ reason, n })) },
    approvals: { asked, answered, pending: requested.filter((q) => !decided.has(q.nonce) && q.exp > now).length },
    brain: {
      learned: has("memories") ? one("SELECT COUNT(*) AS n FROM memories WHERE created_at >= ?", from) : 0,
      standing: has("memories") ? one("SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NULL") : 0,
      handedHints: handed, recalls,
    },
    distill: { runs, failed, costUsd: costSeen ? Math.round(cost * 1000) / 1000 : null },
    work: {
      todosOpened: has("tasks") ? one("SELECT COUNT(*) AS n FROM tasks WHERE created_at >= ?", from) : 0,
      todosClosed: has("tasks") ? one("SELECT COUNT(*) AS n FROM tasks WHERE closed_at >= ?", from) : 0,
      decisions: notes("decision"), friction: notes("friction"),
    },
    forge: { open: has("forge_proposals") ? one("SELECT COUNT(*) AS n FROM forge_proposals WHERE status = 'proposed'") : 0 },
    chain: { events: one("SELECT COUNT(*) AS n FROM events WHERE ts >= ?", from) },
  };
}

/** The digest as a few lines an agent can relay as-is. Bounded: no list grows past 3. */
export function renderDigest(d: Digest): string {
  const g = d.gate;
  const lines = [
    `Last ${d.hours} h — ${d.sessions} session(s), ${d.prompts} prompt(s), ${d.chain.events} ledger event(s).`,
    `Agents: ${d.agents.length ? d.agents.slice(0, 4).map((a) => `${a.agent} ${a.calls} calls`).join(", ") : "none"}.`,
    `Gate: ${g.deny} denied, ${g.ask} asked, ${g.route} routed, ${g.allow} allowed.${g.topReasons.length ? ` Most often: ${g.topReasons.map((r) => `${r.reason} ×${r.n}`).join("; ")}.` : ""}`,
    `Approvals: ${d.approvals.asked} asked, ${d.approvals.answered} answered, ${d.approvals.pending} waiting now.`,
    `Brain: +${d.brain.learned} facts (${d.brain.standing} standing), ${d.brain.handedHints} handed to agents on prompts, ${d.brain.recalls} recall(s).`,
    `Distill: ${d.distill.runs} run(s)${d.distill.failed ? `, ${d.distill.failed} failed` : ""}${d.distill.costUsd != null ? `, $${d.distill.costUsd.toFixed(2)}` : ""}.`,
    `Work: ${d.work.todosOpened} todo(s) opened, ${d.work.todosClosed} closed; ${d.forge.open} skill proposal(s) open.`,
    ...(d.work.decisions.length ? [`Decided: ${d.work.decisions.join(" | ")}`] : []),
    ...(d.work.friction.length ? [`Rough: ${d.work.friction.join(" | ")}`] : []),
  ];
  return redact(lines.join("\n"));
}
