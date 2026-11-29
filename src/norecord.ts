/**
 * A project the operator does not want in the ledger.
 *
 * A project is either recorded or opted out, and only the second is a
 * choice: a `.opengate-norecord` file
 * at the project root (the git root; a worktree belongs to its main repo) and
 * the recorder keeps no content from that project — no prompt text, no tool
 * input, no tool output. It still writes a contentless row per event, so a
 * count of calls stays honest and the gap is visible as a gap.
 *
 * The gate is NOT switched off by it. A gate that a file in the agent's own
 * working tree could disable would be a gate the agent could disable; the
 * decisions and their receipts stay exactly as they were.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { projectRoot } from "./fact-ops.ts";
import type { EventInput } from "./ledger.ts";

export const NORECORD_FILE = ".opengate-norecord";

/** The marker's path for the project holding `cwd`. */
export const norecordPath = (cwd: string): string => join(projectRoot(cwd), NORECORD_FILE);

export function recordingOff(cwd: string | null | undefined): boolean {
  if (!cwd) return false;
  try {
    return existsSync(norecordPath(cwd));
  } catch {
    return false;
  }
}

/** The row kept for an event in an opted-out project: what kind, when, where — no content. */
export function contentless(e: EventInput): EventInput {
  return { agent: e.agent, sessionId: e.sessionId, eventType: e.eventType, toolName: e.toolName ?? null, cwd: e.cwd ?? null, payload: { norecord: true } };
}
