/**
 * Separation of duties: who asked, who approved, who ran.
 *
 * Three names on a record — `requested_by`, `approved_by`, `executed_by` — plus `self`: true when the approver is
 * also the requester or the executor. Approval receipts (`ApprovalDecision`) and job leases (job-lease.ts) carry
 * them. Recording is unconditional; ENFORCING is the home policy's choice:
 *
 *   "approvals": { "separateDuties": "approver" }   the approver must be named and differ from requester and executor
 *   "approvals": { "separateDuties": "all" }        all three must be named and pairwise different
 *   (absent, false, anything else)                  recorded only
 *
 * `true` reads as "approver". Names are compared case-insensitively with an `agent:` prefix removed, so
 * `agent:codex` and `Codex` are the same party. This module decides nothing about who MAY approve — the approval
 * surfaces do (actor.ts, chat ids); it records the parties and, for a lease, refuses a claim that breaks the rule.
 */
import type { Ledger } from "./ledger.ts";

export type Duties = { requested_by: string | null; approved_by: string | null; executed_by: string | null };
export type DutyRecord = Duties & { self: boolean };
export type Separation = "off" | "approver" | "all";

const clean = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64);
  return s || null;
};
/** The party a name stands for: lower case, without an `agent:` prefix. */
export const party = (name: string | null): string | null => (name ? name.toLowerCase().replace(/^agent:/, "") : null);
const same = (a: string | null, b: string | null): boolean => a !== null && b !== null && party(a) === party(b);

export function dutyRecord(d: { requested_by?: unknown; approved_by?: unknown; executed_by?: unknown }): DutyRecord {
  const requested_by = clean(d.requested_by), approved_by = clean(d.approved_by), executed_by = clean(d.executed_by);
  return { requested_by, approved_by, executed_by, self: same(approved_by, requested_by) || same(approved_by, executed_by) };
}

/** What the home policy asks for. Only the home policy is read: a project file cannot switch the rule off. */
export function separation(policy: { approvals?: { separateDuties?: unknown } } | undefined): Separation {
  const v = policy?.approvals?.separateDuties;
  return v === "all" ? "all" : v === "approver" || v === true ? "approver" : "off";
}

/** Why this record breaks the rule, or null. A missing name breaks it: an unnamed approver is not a different one. */
export function dutyViolation(d: Duties, rule: Separation): string | null {
  if (rule === "off") return null;
  if (!d.approved_by) return "no approver is named (approved_by)";
  if (same(d.approved_by, d.requested_by)) return `approved_by and requested_by are the same party (${party(d.approved_by)})`;
  if (same(d.approved_by, d.executed_by)) return `approved_by and executed_by are the same party (${party(d.approved_by)})`;
  if (rule === "all") {
    if (!d.requested_by) return "no requester is named (requested_by)";
    if (!d.executed_by) return "no executor is named (executed_by)";
    if (same(d.requested_by, d.executed_by)) return `requested_by and executed_by are the same party (${party(d.requested_by)})`;
  }
  return null;
}

/**
 * The fields an `ApprovalDecision` receipt carries: who asked (the agent the request recorded, when it recorded one),
 * who answered (`approvedBy`: the surface's own name for the person — "operator", "telegram:<chat>", "panel"), and
 * `self`. Never throws: an unreadable request leaves `requested_by` null.
 */
export function approvalDuties(ledger: Ledger, nonce: string, approvedBy: string): { requested_by: string | null; approved_by: string | null; self: boolean } {
  let requested: unknown = null;
  try {
    for (const e of ledger.ofTypeAfter("ApprovalRequested", 0).reverse()) {
      let p: Record<string, unknown>;
      try { p = e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { continue; }
      if (p.nonce !== nonce) continue;
      const standing = p.standing && typeof p.standing === "object" ? p.standing as Record<string, unknown> : {};
      requested = p.agent ?? standing.agent ?? null;
      break;
    }
  } catch { requested = null; }
  const r = dutyRecord({ requested_by: requested, approved_by: approvedBy });
  return { requested_by: r.requested_by, approved_by: r.approved_by, self: r.self };
}
