/**
 * Stable agent identity (ADR-024), pure parts: format, parse, device label, and the policy matcher.
 * Kept free of imports from the rest of the product so policy.ts and the decide worker can load it cheaply.
 *
 * The ledger's `agent` column stays the NAME (no migration, old rows keep their meaning); the identity adds
 * what a name alone cannot say: which harness speaks and on which device. Format: `<harness>@<device>` when
 * the name is the harness itself, else `<harness>/<name>@<device>`.
 */
import { hostname } from "node:os";

export type AgentIdentity = { name: string; harness: string; device: string; id: string };
type Env = Record<string, string | undefined>;

const DEVICE_LABEL = /^[a-z0-9][a-z0-9-]{0,23}$/;
const AGENT_ID = /^([a-z0-9][a-z0-9._-]{0,39})(?:\/([a-z0-9][a-z0-9._-]{0,39}))?@([a-z0-9][a-z0-9-]{0,23})$/;

/** This device's label: OPENGATE_DEVICE if valid, else the hostname squeezed into [a-z0-9-]. */
export function deviceLabel(env: Env = process.env): string {
  const set = env.OPENGATE_DEVICE;
  if (set && DEVICE_LABEL.test(set)) return set;
  let host = "device";
  try { host = hostname(); } catch { /* keep default */ }
  const squeezed = host.toLowerCase().split(".")[0]!.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  return DEVICE_LABEL.test(squeezed) ? squeezed : "device";
}

export const formatAgentId = (harness: string, name: string, device: string): string =>
  name === harness ? `${harness}@${device}` : `${harness}/${name}@${device}`;

/** Split an identity string; null for a plain name (a legacy caller passing only the name). */
export function parseAgentId(id: string): AgentIdentity | null {
  const m = AGENT_ID.exec(id);
  if (!m) return null;
  const harness = m[1]!;
  return { name: m[2] ?? harness, harness, device: m[3]!, id };
}

/**
 * Does a policy `agent` spec match the acting agent? `subject` is an identity string (gate) or a bare name
 * (older callers). Spec forms: `reviewer` (name — the original meaning), `claude-code@laptop` or
 * `claude-code/reviewer@laptop` (exact identity), `harness:codex`, `@laptop` (any agent on that device).
 */
export function agentSpecMatches(spec: string, subject: string | undefined): boolean {
  if (subject === undefined) return false;
  const who = parseAgentId(subject);
  if (spec.startsWith("harness:")) return who !== null && who.harness === spec.slice(8);
  if (spec.startsWith("@")) return who !== null && who.device === spec.slice(1);
  if (spec.includes("@")) return who !== null && who.id === spec;
  return (who?.name ?? subject) === spec;
}
