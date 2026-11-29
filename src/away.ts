/**
 * Away mode — Claude Code's own permission dialog, answered from your phone.
 *
 * In the default permission mode a gated call stops at a dialog on the
 * screen, and an operator who has walked away leaves the agent parked there
 * for as long as they are gone. Claude Code's `PermissionRequest` hook fires
 * exactly when that dialog would appear and may answer it (allow / deny).
 * Other control planes intercept this prompt for Codex only; this is it for
 * Claude Code.
 *
 * THE RULES.
 *
 * Only when the operator said they are away (`opengate away on`). At the desk,
 * the hook exits at once with no output and the dialog behaves as it always
 * has — this file never steals a question from someone looking at the screen.
 *
 * Silence is NOT an allow, and it is not a deny either: no answer before the
 * deadline means no output, so the dialog is still there when the operator
 * returns. The gate's decision is never loosened by this path — PermissionRequest
 * fires only for calls the gate already let through to the dialog.
 *
 * The question goes through the same approver chain the gate uses (a matched
 * `policy.approvers` scope, else Telegram, else SMTP), every string redacted;
 * the request and the answer are ledger events.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { opengateHome, type Ledger } from "./ledger.ts";
import { forHuman } from "./approval-text.ts";
import { redact } from "./redact.ts";
import type { Approver } from "./approver.ts";

/** Under the harness's 600 s default for command hooks, with room to answer. */
export const AWAY_DEADLINE_MS = 480_000;

export type AwayState = { on: boolean; since?: number; until?: number | null };

const awayPath = (home = opengateHome()) => join(home, "away.json");

export function awayState(home?: string, now = Date.now()): AwayState {
  try {
    const s = JSON.parse(readFileSync(awayPath(home), "utf8")) as { since?: unknown; until?: unknown };
    const until = typeof s.until === "number" ? s.until : null;
    if (until !== null && now >= until) return { on: false };
    return { on: true, since: typeof s.since === "number" ? s.since : undefined, until };
  } catch {
    return { on: false };
  }
}

export function setAway(on: boolean, opts: { home?: string; forMs?: number; now?: number } = {}): AwayState {
  const now = opts.now ?? Date.now();
  const path = awayPath(opts.home);
  if (!on) {
    rmSync(path, { force: true });
    return { on: false };
  }
  mkdirSync(join(path, ".."), { recursive: true });
  const until = opts.forMs ? now + opts.forMs : null;
  writeFileSync(path, JSON.stringify({ since: now, until }), { mode: 0o600 });
  return { on: true, since: now, until };
}

/** "2h", "90m", "45s" → ms; anything else → null. */
export function parseDuration(s: string | undefined): number | null {
  const m = s?.trim().match(/^(\d+)\s*(s|m|h)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n * (m[2]!.toLowerCase() === "h" ? 3_600_000 : m[2]!.toLowerCase() === "m" ? 60_000 : 1_000);
}

/**
 * What the operator approves: the command itself, never only the agent's own
 * description of it — a description saying "list files" in front of a delete
 * is exactly the case an approval exists for.
 */
export function whatItDoes(toolName: string, toolInput: unknown): string {
  const i = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  const main = typeof i.command === "string" ? i.command
    : typeof i.file_path === "string" ? `${toolName} ${i.file_path}`
      : typeof i.url === "string" ? `${toolName} ${i.url}`
        : toolName;
  const said = typeof i.description === "string" && i.description.trim() ? ` (agent says: ${i.description.trim()})` : "";
  return `${main.replace(/\s+/g, " ").trim()}${said}`;
}

export type PermissionInput = { session_id?: string; cwd?: string; tool_name?: string; tool_input?: unknown; permission_mode?: string };

/**
 * The hook's stdout for one PermissionRequest: an allow/deny decision, or ""
 * to leave the dialog as it is. Never throws; a failure is "".
 */
export async function answerPermission(
  input: PermissionInput,
  deps: { approver: Approver; ledger?: Ledger; agent?: string; home?: string; now?: () => number },
): Promise<string> {
  try {
    if (!awayState(deps.home, deps.now?.() ?? Date.now()).on) return "";
    if (!deps.approver.available()) return "";
    const toolName = typeof input.tool_name === "string" ? input.tool_name : "tool";
    const summary = redact(whatItDoes(toolName, input.tool_input)).slice(0, 400);
    const sessionId = input.session_id ?? "unknown";
    const cwd = input.cwd ?? null;
    const agent = deps.agent ?? "claude-code";
    const started = Date.now();
    deps.ledger?.append({ agent, sessionId, eventType: "PermissionRouted", toolName, cwd, payload: { summary, mode: input.permission_mode ?? null } });
    const answer = await deps.approver.ask({
      toolName,
      // What the human reads: bidi/invisible characters escaped, a cut says so. The receipt above keeps `summary`.
      summary: redact(forHuman(whatItDoes(toolName, input.tool_input), 400)),
      reason: `Claude Code is asking permission while you are away${cwd ? ` (${redact(cwd)})` : ""}. No answer keeps the dialog open on the screen.`,
    });
    const ms = Date.now() - started;
    // Only a real answer from a person decides. A timeout or a broken channel
    // leaves the dialog for the operator's return — never a silent deny of work
    // they may want, never a silent allow.
    const decided = answer.via !== "timeout" && answer.via !== "error" && answer.via !== "none";
    deps.ledger?.append({ agent, sessionId, eventType: "PermissionAnswered", toolName, cwd, payload: { decided, approved: decided ? answer.approved : null, via: answer.via, ms } });
    if (!decided) return "";
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: answer.approved
          ? { behavior: "allow" }
          : { behavior: "deny", message: `Denied by the operator via ${answer.via} while away.` },
      },
    });
  } catch {
    return "";
  }
}
