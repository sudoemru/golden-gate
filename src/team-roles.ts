/**
 * Workspace roles on the team hub: owner / admin / member / viewer.
 *
 * The roster is the owner's signed, append-only op log (team-hub.ts): adding a member, changing a role and revoking
 * are ops only the owner's key can sign, and every one is replayed by every device — a role claimed any other way
 * is refused and counted, never believed. This file is the one place that says what each role may DO, so the
 * hub, the Telegram approver, the bridge and the Owner API cannot disagree.
 *
 *   owner   everything: members, policy, approvals, the Owner API
 *   admin   asks, ANSWERS asks (counts toward quorum), reads roster / policy / approvals
 *   member  asks, reads roster / policy
 *   viewer  reads only: it cannot ask, cannot answer, cannot be counted toward a quorum
 *
 * `approver` is the pre-r6 name for admin. It stays valid in the op log (old logs replay unchanged) and means the
 * same as admin; new invites and `team hub role` accept either spelling and write what was typed.
 */
export type Cap = "ask" | "approve" | "read-roster" | "read-policy" | "read-approvals" | "manage-members" | "publish-policy" | "owner-api";
export type EffectiveRole = "owner" | "admin" | "member" | "viewer";

const CAPS: Record<EffectiveRole, readonly Cap[]> = {
  owner: ["ask", "approve", "read-roster", "read-policy", "read-approvals", "manage-members", "publish-policy", "owner-api"],
  admin: ["ask", "approve", "read-roster", "read-policy", "read-approvals"],
  member: ["ask", "read-roster", "read-policy"],
  viewer: ["read-roster", "read-policy", "read-approvals"],
};

/** `approver` (legacy) is admin. Unknown strings get nothing. */
export function effectiveRole(role: string | undefined | null): EffectiveRole | null {
  if (role === "approver") return "admin";
  return role === "owner" || role === "admin" || role === "member" || role === "viewer" ? role : null;
}

export function can(role: string | undefined | null, cap: Cap): boolean {
  const r = effectiveRole(role);
  return r !== null && CAPS[r].includes(cap);
}

export const capsOf = (role: string | undefined | null): readonly Cap[] => { const r = effectiveRole(role); return r ? CAPS[r] : []; };

export const ROLE_SUMMARY: ReadonlyArray<{ role: string; can: string }> = [
  { role: "owner", can: "members, policy, approvals, Owner API" },
  { role: "admin", can: "ask, approve, read roster/policy/approvals (alias: approver)" },
  { role: "member", can: "ask, read roster/policy" },
  { role: "viewer", can: "read only: no asks, no approvals" },
];
