/** Agent names attached to ledger events, plus optional harness and persona metadata. */
import type { DatabaseSync } from "node:sqlite";
import { HARNESSES } from "./adapters.ts";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { deviceLabel, formatAgentId, parseAgentId, type AgentIdentity } from "./agent-id.ts";
export { agentSpecMatches, deviceLabel, formatAgentId, parseAgentId, type AgentIdentity } from "./agent-id.ts";
import { RECEIPT_WINDOW } from "./tasks.ts";

export const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
export const DEFAULT_AGENT = "claude-code";

export const agentName = (env: Record<string, string | undefined> = process.env): string => {
  const value = env.OPENGATE_AGENT;
  return value && AGENT_NAME.test(value) ? value : DEFAULT_AGENT;
};

/**
 * Names only a harness adapter may speak as (#212-identity). `OPENGATE_AGENT` is a string any process can export, so an
 * event delivered by one harness's hook must not become another harness's identity by claiming its name: a policy rule
 * `agent: "hermes"` would then apply (or not) to whoever wrote the variable.
 */
export const reservedAgentNames = (): Set<string> => new Set([...HARNESSES.map((h) => h.name), "mcp-proxy", "other"]);

/**
 * Bind the identity of this process to the harness adapter that delivered the call (`gate|hook --harness <h>`;
 * a bare `gate` is the Claude Code wiring). Mutates `env`:
 *  - OPENGATE_HARNESS is the delivering harness, whatever the variable said (a harness: policy spec reads it);
 *  - OPENGATE_AGENT unset → the harness name (as before);
 *  - OPENGATE_AGENT equals the harness, or is a name no harness owns (a persona label) → kept as the label;
 *  - OPENGATE_AGENT names ANOTHER harness (or the proxy) → a forgery: the label is dropped, the harness name is used,
 *    and the claim is kept in OPENGATE_AGENT_CLAIMED so the ledger can show it.
 * Returns the dropped claim, if any. Not tamper-proof against whoever controls the hook's own environment (CLAUDE.md rule 3).
 */
export function bindHarnessIdentity(harness: string | undefined, env: Record<string, string | undefined> = process.env): string | null {
  if (!harness || !AGENT_NAME.test(harness)) return null;
  env.OPENGATE_HARNESS = harness;
  delete env.OPENGATE_AGENT_CLAIMED;
  const label = env.OPENGATE_AGENT;
  if (!label || !AGENT_NAME.test(label)) { env.OPENGATE_AGENT = harness; return null; }
  if (label !== harness && reservedAgentNames().has(label)) {
    env.OPENGATE_AGENT = harness;
    env.OPENGATE_AGENT_CLAIMED = label;
    return label;
  }
  return null;
}

/** The claim `bindHarnessIdentity` dropped, for the ledger. */
export const claimedAgent = (env: Record<string, string | undefined> = process.env): string | undefined => {
  const v = env.OPENGATE_AGENT_CLAIMED;
  return v && AGENT_NAME.test(v) ? v : undefined;
};

/** The harness speaking: OPENGATE_HARNESS if valid, else a harness-named agent, else what the environment shows. */
export function harnessFromEnv(env: Record<string, string | undefined> = process.env): string {
  const set = env.OPENGATE_HARNESS;
  if (set && AGENT_NAME.test(set)) return set;
  const name = agentName(env);
  if (harnessNames.includes(name)) return name;
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SESSION_ID) return "claude-code";
  if (env.CODEX_HOME || env.CODEX_SESSION_ID) return "codex";
  return "other";
}

export function agentIdentity(env: Record<string, string | undefined> = process.env): AgentIdentity {
  const name = agentName(env);
  const harness = harnessFromEnv(env);
  const device = deviceLabel(env);
  return { name, harness, device, id: formatAgentId(harness, name, device) };
}

/** name → latest identity id seen in SessionStart events (`payload.ident`); display only, never trusted for policy. */
export function seenIdentities(db: DatabaseSync): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const rows = db.prepare(
      `SELECT agent, json_extract(payload, '$.ident') AS ident FROM events
        WHERE event_type = 'SessionStart' AND payload LIKE '%"ident"%' ORDER BY id`,
    ).all() as Array<{ agent: string; ident: string | null }>;
    for (const row of rows) if (row.ident && parseAgentId(row.ident)) out.set(row.agent, row.ident);
  } catch { /* an unreadable payload means no label, not a failure */ }
  return out;
}

export type Agent = {
  name: string;
  harness: string;
  persona: string | null;
  sessionId: string;
  registeredAt: string;
  sourceEventIds: number[];
};

export type SeenAgent = {
  name: string;
  harness: string | null;
  persona: string | null;
  registered: boolean;
  /** Stable identity (`harness[/name]@device`) from the latest SessionStart stamp; null before one was seen. */
  id?: string;
  events: number;
  sessions: number;
  firstSeen: string | null;
  lastSeen: string | null;
};

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

const harnessNames = [...HARNESSES.map((harness) => harness.name), "other"];

export class AgentStore {
  private db: DatabaseSync;

  constructor(ledger: Ledger) {
    this.db = ledger.database;
  }

  register(
    name: string,
    input: { harness: string; persona?: string | null; sessionId?: string },
  ): Agent {
    if (!AGENT_NAME.test(name)) {
      throw new AgentError(`Invalid agent name '${name}'. Use lowercase letters, numbers, dots, underscores, or dashes (max 40).`);
    }
    if (!harnessNames.includes(input.harness)) {
      throw new AgentError(`Unknown harness '${input.harness}'. Known: ${harnessNames.join(", ")}.`);
    }

    const persona = input.persona ?? null;
    const sessionId = input.sessionId ?? "manual";
    const registeredAt = new Date().toISOString();
    const sourceEventIds = (
      this.db
        .prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
        .all(sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
    ).map((row) => row.id).reverse();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO agents (name, harness, persona, session_id, registered_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           harness = excluded.harness,
           persona = excluded.persona,
           session_id = excluded.session_id,
           registered_at = excluded.registered_at`,
      ).run(name, input.harness, persona, sessionId, registeredAt);
      this.db.prepare("DELETE FROM agent_sources WHERE agent_name = ?").run(name);
      const link = this.db.prepare("INSERT INTO agent_sources (agent_name, event_id) VALUES (?, ?)");
      for (const eventId of sourceEventIds) link.run(name, eventId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { name, harness: input.harness, persona, sessionId, registeredAt, sourceEventIds };
  }

  private rows(where: string, ...params: unknown[]): Agent[] {
    const rows = this.db.prepare(
      `SELECT name, harness, persona, session_id, registered_at FROM agents ${where}`,
    ).all(...(params as never[])) as Array<{
      name: string;
      harness: string;
      persona: string | null;
      session_id: string;
      registered_at: string;
    }>;
    const sources = this.db.prepare("SELECT event_id FROM agent_sources WHERE agent_name = ? ORDER BY event_id");
    return rows.map((row) => ({
      name: row.name,
      harness: row.harness,
      persona: row.persona,
      sessionId: row.session_id,
      registeredAt: row.registered_at,
      sourceEventIds: (sources.all(row.name) as Array<{ event_id: number }>).map((source) => source.event_id),
    }));
  }

  all(): Agent[] {
    return this.rows("ORDER BY name");
  }

  get(name: string): Agent | null {
    return this.rows("WHERE name = ? LIMIT 1", name)[0] ?? null;
  }

  forget(name: string): boolean {
    return this.db.prepare("DELETE FROM agents WHERE name = ?").run(name).changes > 0;
  }

  seen(events: LedgerEvent[]): SeenAgent[] {
    type Working = SeenAgent & { sessionIds: Set<string> };
    const byName = new Map<string, Working>();
    const ids = seenIdentities(this.db);
    for (const agent of this.all()) {
      byName.set(agent.name, {
        name: agent.name,
        harness: agent.harness,
        persona: agent.persona,
        registered: true,
        ...(ids.has(agent.name) ? { id: ids.get(agent.name)! } : {}),
        events: 0,
        sessions: 0,
        firstSeen: null,
        lastSeen: null,
        sessionIds: new Set(),
      });
    }
    for (const event of events) {
      let row = byName.get(event.agent);
      if (!row) {
        row = {
          name: event.agent,
          harness: null,
          persona: null,
          registered: false,
          ...(ids.has(event.agent) ? { id: ids.get(event.agent)! } : {}),
          events: 0,
          sessions: 0,
          firstSeen: null,
          lastSeen: null,
          sessionIds: new Set(),
        };
        byName.set(event.agent, row);
      }
      row.events++;
      row.sessionIds.add(event.sessionId);
      if (row.firstSeen === null || event.ts < row.firstSeen) row.firstSeen = event.ts;
      if (row.lastSeen === null || event.ts > row.lastSeen) row.lastSeen = event.ts;
    }
    return [...byName.values()]
      .map(({ sessionIds, ...row }) => ({ ...row, sessions: sessionIds.size }))
      .sort((a, b) => b.events - a.events || a.name.localeCompare(b.name));
  }
}

/** Human table for `opengate agent`; every free-text cell is redacted. */
export function renderAgents(agents: SeenAgent[]): string {
  const withId = agents.some((agent) => agent.id !== undefined);
  const header = ["name", "harness", "events", "sessions", "last seen", "persona"];
  if (withId) header.splice(1, 0, "id");
  const rows = agents.map((agent) => [
    redact(agent.name),
    ...(withId ? [agent.id ?? "—"] : []),
    agent.registered ? redact(agent.harness ?? "other") : "(unregistered)",
    String(agent.events),
    String(agent.sessions),
    agent.lastSeen?.slice(0, 10) ?? "—",
    agent.persona === null ? "—" : redact(agent.persona),
  ]);
  const widths = header.map((label, index) => Math.max(label.length, ...rows.map((row) => row[index]!.length)));
  return [header, ...rows]
    .map((row) => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  "))
    .join("\n");
}
