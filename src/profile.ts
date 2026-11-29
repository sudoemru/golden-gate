/**
 * Install profiles (ADR-023). `full` is what `init` always did. `lite` is the gate and the ledger and nothing
 * else: the PreToolUse gate plus the PostToolUse recorder. No session hint, no closeout, no prompt recorder,
 * no permission hook, no skill, no MCP registration — every omitted piece is a process spawn or a file the
 * operator did not ask for. The manifest says exactly what a profile wires and is hashed, and that hash is
 * receipted in the ledger, so "what was installed" is a comparison, not a recollection.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";

export const PROFILES = ["full", "lite"] as const;
export type Profile = (typeof PROFILES)[number];
export const isProfile = (v: string): v is Profile => (PROFILES as readonly string[]).includes(v);

export type ManifestHook = { event: string; matcher: string | null; tail: string };
export type ProfileManifest = { profile: "lite"; hooks: ManifestHook[]; files: string[]; mcp: false; skill: false };

/** The lite profile's wiring. `tail` is the subcommand, never a path — the manifest must not depend on the machine. */
export function liteManifest(harness?: string): ProfileManifest {
  const as = harness ? ` --harness ${harness}` : "";
  return {
    profile: "lite",
    hooks: [
      { event: "PostToolUse", matcher: null, tail: `hook${as}` },
      { event: "PreToolUse", matcher: "*", tail: `gate${as}` },
    ],
    files: [],
    mcp: false,
    skill: false,
  };
}

export const manifestHash = (m: ProfileManifest): string => createHash("sha256").update(canonicalJson(m)).digest("hex");
