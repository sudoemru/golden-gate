/**
 * Who is acting, derived from the environment — never from a flag the actor
 * can set. The gate governs an agent that runs the same CLI the operator uses,
 * so an identity the caller supplies is an identity the agent can forge
 * (`--by operator`). The environment is what a harness exports to its tool
 * subprocesses and an operator's own terminal does not carry.
 *
 *  - any agent/harness variable present → `agent:<name>` (OPENGATE_AGENT, else the default harness name);
 *  - none, and an interactive terminal on stdin → `operator`;
 *  - none, no terminal (cron, a pipe, a bare subprocess) → `unknown`.
 *
 * Tamper-evident, not tamper-proof (CLAUDE.md rule 3): an agent that scrubs its
 * own environment lands in `unknown`, which the authority verbs refuse too.
 */
import { agentName } from "./agents.ts";

const AGENT_ENV = [
  "OPENGATE_AGENT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID",
  "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "GEMINI_CLI", "CURSOR_AGENT",
] as const;

export function hasAgentEnv(env: Record<string, string | undefined> = process.env): boolean {
  return AGENT_ENV.some((k) => (env[k] ?? "").trim() !== "");
}

export function actorFromEnv(env: Record<string, string | undefined> = process.env, tty: boolean = !!process.stdin.isTTY): string {
  if (hasAgentEnv(env)) return `agent:${agentName(env)}`;
  return tty ? "operator" : "unknown";
}

/**
 * Verbs that ARE the operator's authority (answering a pending ask, promoting a
 * golden rule) refuse anything but the operator outright instead of recording
 * it. The gate also asks for them (policy.ts, "Changes the gate's own
 * governance"); this is the second layer, for the case where the ask is
 * answered by the same session or the gate is not in the path.
 *
 * "operator" is the ONLY identity let through: no agent variable AND an
 * interactive terminal on stdin. `unknown` (no terminal: a pipe, cron, or an
 * agent that stripped its variables with `env -u …`) is refused too; treating
 * it as the operator is exactly the hole the first version had. Same limit as
 * everywhere here (tamper-evident, not tamper-proof): an agent can still
 * allocate a pseudo-terminal itself, which the policy layer asks about.
 * An operator who uses Claude Code's `!` shell carries the agent variables and
 * is refused as well; they run these verbs in a terminal outside Claude Code
 * (or answer a waiting call with `onay <code>`).
 */
export function agentRefusal(
  what: string,
  env: Record<string, string | undefined> = process.env,
  tty: boolean = !!process.stdin.isTTY,
): string | null {
  const actor = actorFromEnv(env, tty);
  if (actor === "operator") return null;
  const why = actor === "unknown" ? "no terminal, so it cannot be told from an agent" : "an agent session";
  return `opengate: ${what} is the operator's call — refused for ${actor} (${why}). Run it in a terminal outside Claude Code (a plain shell, not the \`!\` prefix).`;
}
