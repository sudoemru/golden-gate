/**
 * `opengate history file <path> --restore <eventId>` — undo one recorded Edit.
 *
 * Not new storage: `history.ts` already turns a recorded Edit into an
 * `old`/`new` pair, so reversing it is just swapping the two. The reverse is
 * judged through the SAME path a live PreToolUse Edit call goes through —
 * `decideLayered()` in policy.ts — so this module never reimplements a rule.
 * A CLI has no dialog to put an `ask` in front of a human the way Claude
 * Code's own gate does, so `ask` only proceeds with `--yes`; `deny` never
 * proceeds, `--yes` or not.
 *
 * Every attempt — applied or refused — leaves a `restore` receipt in the
 * ledger, so "did we roll back?" and "were we allowed to?" both have an
 * answer, and `history.ts` renders that receipt back into the same file
 * history it came from.
 *
 * Out of scope, on purpose: multi-step rewind (a restore event cannot itself
 * be restored — fileHistory() never turns a "restore" kind Edit-shaped),
 * reversing a Write (no old content was ever recorded), and reversing a
 * whole directory.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { fileHistory } from "./history.ts";
import { decideLayered, type Policy } from "./policy.ts";
import { redact } from "./redact.ts";

export type RestoreReport =
  | { status: "not-found"; message: string }
  | { status: "not-restorable"; message: string }
  | { status: "not-unique"; occurrences: number; message: string }
  | { status: "denied"; decision: string; message: string }
  | { status: "applied"; decision: string; bytesBefore: number; bytesAfter: number; message: string };

export type RestoreRequest = {
  ledger: Ledger;
  /** Usually `ledger.scanAll()` — passed in so a caller that already has it
   * (the CLI, a test) does not pay for a second scan. */
  events: LedgerEvent[];
  policy: Policy;
  projectPolicy: Policy | null;
  path: string;
  eventId: number;
  /** Lets an `ask` decision through. Never lets a `deny` through. */
  yes: boolean;
  sessionId: string;
  cwd?: string | null;
};

/** How many non-overlapping times `needle` occurs in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

/**
 * Plan and apply the reverse of one recorded Edit, gated the same way a live
 * Edit call would be. Returns plain, unredacted data — callers that print to
 * a terminal go through `renderRestoreReport()`; tests can assert directly.
 */
export function restoreFile(req: RestoreRequest): RestoreReport {
  const changes = fileHistory(req.events, req.path);
  const change = changes.find((c) => c.event.id === req.eventId);
  if (!change) {
    return { status: "not-found", message: `#${req.eventId} is not a recorded change to ${req.path}` };
  }
  if (change.kind === "write") {
    return { status: "not-restorable", message: "not restorable: content was not recorded — a full Write carries no old content to go back to" };
  }
  if (change.kind === "truncated") {
    return { status: "not-restorable", message: "not restorable: content was not recorded — the payload was truncated at ingest" };
  }
  if (change.kind === "restore") {
    return { status: "not-restorable", message: "not restorable: that event is itself a restore receipt, not an Edit — multi-step rewind is out of scope" };
  }

  const oldString = change.old ?? "";
  const newString = change.new ?? "";

  let content: string;
  try {
    content = readFileSync(req.path, "utf8");
  } catch (err) {
    return { status: "not-restorable", message: `cannot read ${req.path}: ${err instanceof Error ? err.message : String(err)}` };
  }

  const occurrences = countOccurrences(content, newString);
  if (occurrences !== 1) {
    return {
      status: "not-unique",
      occurrences,
      message: occurrences === 0
        ? "not restorable: the edited text is no longer in the file — it has changed since that Edit"
        : `not restorable: the edited text appears ${occurrences} times in the file — not unique enough to reverse safely`,
    };
  }

  // The reverse edit, judged exactly as a live PreToolUse Edit call would be
  // — reusing decide()'s path rather than a second copy of the rules.
  const syntheticInput = { file_path: req.path, old_string: newString, new_string: oldString };
  const decision = decideLayered(req.policy, req.projectPolicy, "Edit", syntheticInput);

  const bytesBefore = Buffer.byteLength(content, "utf8");
  let applied = false;
  let refusal: string | null = null;

  if (decision.action === "allow") {
    applied = true;
  } else if (decision.action === "ask") {
    if (req.yes) {
      applied = true;
    } else {
      refusal = `${decision.reason} — refused: restore has no dialog to ask through; rerun with --yes to approve`;
    }
  } else if (decision.action === "route") {
    // decide() only returns "route" when a rewrite rule matched. A restore
    // has no harness to hand a rewritten call to (gate.ts makes the same
    // choice for every harness but Cursor), so it degrades to a refusal.
    refusal = `${decision.reason} — refused: a routed rewrite has nowhere to go here`;
  } else {
    refusal = decision.reason;
  }

  let bytesAfter = bytesBefore;
  if (applied) {
    // occurrences === 1 was just proven, so a plain (non-global) replace hits
    // exactly the one span it was checked against.
    const next = content.replace(newString, oldString);
    writeFileSync(req.path, next, "utf8");
    bytesAfter = Buffer.byteLength(next, "utf8");
  }

  // The recorder stays fail-open even here: a receipt failure must not undo
  // a write that already happened, or fabricate one that did not.
  try {
    req.ledger.append({
      agent: "opengate",
      sessionId: req.sessionId,
      eventType: "restore",
      toolName: "restore",
      cwd: req.cwd ?? null,
      payload: { file: req.path, sourceEventId: change.event.id, decision: decision.action, applied, bytesBefore, bytesAfter },
    });
  } catch {
    /* the restore (or its refusal) already happened; a failed receipt must not undo it */
  }

  if (!applied) {
    return { status: "denied", decision: decision.action, message: refusal ?? decision.reason };
  }
  return {
    status: "applied",
    decision: decision.action,
    bytesBefore,
    bytesAfter,
    message: `restored ${req.path} — reversed #${change.event.id}, ${bytesBefore} → ${bytesAfter} bytes`,
  };
}

/** The only place this module's text touches a terminal — `restoreFile()`
 * itself returns plain data so tests can assert on it without redaction in
 * the way, the same split `history.ts` makes between data and rendering. */
export function renderRestoreReport(report: RestoreReport): string {
  return redact(report.message);
}
