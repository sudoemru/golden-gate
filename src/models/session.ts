/**
 * Which "session" a model call belongs to — the unit `limits.perSessionUsd` is counted over (budget.ts).
 *
 *   a harness session id in the environment   → that id (Claude Code, Codex): one agent session, however many processes
 *   an agent environment without a session id → `agent:<name>`: every such call of that agent shares one session. An
 *                                               agent cannot give itself a fresh session ceiling by opening a subshell.
 *   a plain terminal (no agent environment)   → `term:<pid>.<start>` of the process that ran `opengate`: the shell of
 *                                               that terminal window (or the script that called us). One terminal is
 *                                               one session; a second terminal is another.
 *   the optional MCP server                   → `mcp:<pid>.<start>` of the server process itself: a harness starts one
 *                                               server per session.
 *
 * `<start>` is the process's start time (Linux: field 22 of /proc/<pid>/stat), so a recycled pid is not the same
 * session. Where it cannot be read the id is the pid alone: a pid reused within the 24-hour window then shares a ceiling
 * with its predecessor — the strict direction.
 *
 * This decides how spend is GROUPED, not who is allowed: opening new terminals gives new session ceilings, and
 * `limits.perDayUsd` (and `perDayCalls`) cover all sessions together. Nothing here is a security boundary.
 */
import { readFileSync } from "node:fs";
import { hasAgentEnv } from "../actor.ts";
import { agentName } from "../agents.ts";

type Env = Record<string, string | undefined>;
export type SessionDeps = { ppid?: number; pid?: number; startOf?: (pid: number) => string | null };

const HARNESS_SESSION_ENV = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"] as const;

/** A process's start time in clock ticks since boot, as text; null when this platform does not offer it cheaply. */
export function processStart(pid: number): string | null {
  if (!Number.isInteger(pid) || pid < 1) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is in parentheses and may itself hold spaces and parentheses: count from the LAST ')'.
    const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const start = after[19]; // field 22 overall; `after` begins at field 3
    return start && /^\d+$/.test(start) ? start : null;
  } catch { return null; }
}

function harnessSession(env: Env): string | null {
  for (const k of HARNESS_SESSION_ENV) { const v = (env[k] ?? "").trim(); if (v) return v.slice(0, 128); }
  return null;
}

const processId = (prefix: string, pid: number, deps: SessionDeps): string => {
  const start = (deps.startOf ?? processStart)(pid);
  return `${prefix}:${pid}${start ? `.${start}` : ""}`;
};

/** The session of a call typed as `opengate ask …`. */
export function cliSessionId(env: Env = process.env, deps: SessionDeps = {}): string {
  const harness = harnessSession(env);
  if (harness) return harness;
  if (hasAgentEnv(env)) return `agent:${agentName(env)}`;
  return processId("term", deps.ppid ?? process.ppid, deps);
}

/** The session of a call made through the optional MCP server: the harness's id when it passes one, else this server process. */
export function mcpSessionId(env: Env = process.env, deps: SessionDeps = {}): string {
  return harnessSession(env) ?? processId("mcp", deps.pid ?? process.pid, deps);
}
