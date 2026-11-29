/**
 * The dispatch-denial matrix (ADR-025): which agent may hand work to which. Pure, so policy.ts can sanitize it
 * on read and handoff.ts can evaluate it without loading anything else.
 *
 * `policy.json`:  "handoff": { "default": "deny", "rules": [
 *     { "from": "claude-code", "to": "codex", "action": "allow" },
 *     { "from": "harness:codex", "to": "*", "action": "deny", "reason": "codex only receives" } ] }
 *
 * First matching rule wins; no match falls to `default`. `from` is any agent spec the policy already knows
 * (agent-id.ts: name, harness:x, @device, full identity) or `*`; `to` is an agent NAME or `*` — a target's
 * device is not known when work is addressed to it. Absent matrix = `default: deny` for agents: an agent
 * passing text to another agent is a prompt-injection channel, so it is closed until the operator opens it.
 * The operator (a human at a terminal) is not subject to the matrix. Home policy only; a project file cannot
 * open it (handoff.ts reads the home policy).
 */
const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/; // agents.ts has the same pattern; not imported to keep policy.ts free of a cycle
import { agentSpecMatches } from "./agent-id.ts";

export type HandoffRule = { from: string; to: string; action: "allow" | "deny"; reason?: string };
export type HandoffMatrix = { default: "allow" | "deny"; rules: HandoffRule[] };
export type HandoffVerdict = { action: "allow" | "deny"; rule: number | null; reason: string };

const MAX_RULES = 100;
const SPEC = /^(\*|harness:[a-z0-9][a-z0-9._-]{0,39}|@[a-z0-9][a-z0-9-]{0,23}|[a-z0-9][a-z0-9._-]{0,39}(\/[a-z0-9][a-z0-9._-]{0,39})?(@[a-z0-9][a-z0-9-]{0,23})?)$/;

export function sanitizeHandoff(raw: unknown): HandoffMatrix | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const rules: HandoffRule[] = [];
  if (Array.isArray(o.rules)) {
    for (const item of o.rules.slice(0, MAX_RULES)) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      if (typeof r.from !== "string" || !SPEC.test(r.from)) continue;
      if (typeof r.to !== "string" || !(r.to === "*" || AGENT_NAME.test(r.to))) continue;
      if (r.action !== "allow" && r.action !== "deny") continue;
      rules.push({ from: r.from, to: r.to, action: r.action, ...(typeof r.reason === "string" ? { reason: r.reason.slice(0, 200) } : {}) });
    }
  }
  // Anything but an explicit "allow" default is the closed one.
  return { default: o.default === "allow" ? "allow" : "deny", rules };
}

export function evaluateHandoff(matrix: HandoffMatrix | undefined, fromId: string, toName: string): HandoffVerdict {
  const m = matrix ?? { default: "deny" as const, rules: [] };
  for (let i = 0; i < m.rules.length; i++) {
    const rule = m.rules[i]!;
    if ((rule.from === "*" || agentSpecMatches(rule.from, fromId)) && (rule.to === "*" || rule.to === toName)) {
      return { action: rule.action, rule: i, reason: rule.reason ?? `handoff rule #${i + 1}: ${rule.from} → ${rule.to} = ${rule.action}` };
    }
  }
  return { action: m.default, rule: null, reason: matrix ? `no handoff rule matches; matrix default is ${m.default}` : "no handoff matrix in policy.json; agents may not hand work to other agents by default" };
}
