/**
 * The team policy as the gate sees it (ADR-028). Deliberately tiny and free of
 * policy.ts imports: policy.ts calls it from `loadPolicy`, so it must not call back.
 *
 * `team-hub.ts` writes `$HOME/team-hub/policy.signed.json` only after it verified the owner's
 * signature on a hub record. `loadPolicy` re-verifies the file on EVERY load against the owner key
 * pinned in `config.json` at invite time, so an edited file is not a loosening:
 *   - no team-hub directory / no config  → null (a machine that never joined a team is unaffected);
 *   - config but no policy file           → null (the owner has not pushed one yet);
 *   - file present and signature valid    → the policy text, as a layer ABOVE home and project;
 *   - file present and signature invalid  → TAMPERED: the caller applies a fail-closed layer (ask).
 */
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "./canonical-json.ts";

export const teamHubDir = (home: string): string => join(home, "team-hub");
export const teamPolicyFile = (home: string): string => join(teamHubDir(home), "policy.signed.json");
export const teamConfigFile = (home: string): string => join(teamHubDir(home), "config.json");

/**
 * Which `ask` decisions the owner sends to team approvers (signed with the policy, so it only moves with the owner):
 *   all / rules / tools   what is routed (`all`, or a rule id in `rules`, or a tool name in `tools`);
 *   local                 true: the local approver may also answer (first answer wins); false (default): team only;
 *   unreachable           hub unreachable / not a member: "deny" (default, fail-closed) or "local" (use the local path).
 */
export type TeamRoute = { all?: boolean; rules?: string[]; tools?: string[]; local?: boolean; unreachable?: "deny" | "local" };
export type TeamPolicyBody = {
  teamId: string;
  version: number;
  policy: Record<string, unknown>;
  quorum?: { default?: number; rules?: Record<string, number> };
  route?: TeamRoute;
  ts: string;
};

/** `ruleKeys`: every name the matched rule goes by (its reason text, the 12-hex id); empty when no rule matched. */
export function routeMatches(route: TeamRoute | undefined, ruleKeys: readonly string[], toolName: string): boolean {
  if (!route) return false;
  return route.all === true || ruleKeys.some((k) => k !== "" && (route.rules ?? []).includes(k)) || (route.tools ?? []).includes(toolName);
}
export type SignedTeamPolicy = { body: TeamPolicyBody; sig: string };

export function verifyOwnerSig(ownerPub: string, body: unknown, sig: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(ownerPub, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonicalJson(body), "utf8"), key, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

export type TeamPolicyRead =
  | { state: "none" }
  | { state: "ok"; version: number; text: string; quorum: TeamPolicyBody["quorum"]; route: TeamRoute | undefined }
  | { state: "tampered"; why: string };

export function readTeamPolicy(home: string): TeamPolicyRead {
  const file = teamPolicyFile(home);
  if (!existsSync(teamConfigFile(home)) || !existsSync(file)) return { state: "none" };
  try {
    const cfg = JSON.parse(readFileSync(teamConfigFile(home), "utf8")) as { teamId?: string; ownerPub?: string; ownerHistory?: string[] };
    const signed = JSON.parse(readFileSync(file, "utf8")) as SignedTeamPolicy;
    if (!cfg.ownerPub || !cfg.teamId) return { state: "tampered", why: "team config has no pinned owner key" };
    if (signed.body?.teamId !== cfg.teamId) return { state: "tampered", why: "policy belongs to another team" };
    // After an owner transfer the previous owner's signed copy stays valid until the new owner's next version replaces it.
    if (![cfg.ownerPub, ...(Array.isArray(cfg.ownerHistory) ? cfg.ownerHistory : [])].some((k) => typeof k === "string" && verifyOwnerSig(k, signed.body, signed.sig))) return { state: "tampered", why: "owner signature does not verify" };
    return { state: "ok", version: signed.body.version, text: JSON.stringify(signed.body.policy), quorum: signed.body.quorum, route: signed.body.route };
  } catch {
    return { state: "tampered", why: "policy file unreadable" };
  }
}
