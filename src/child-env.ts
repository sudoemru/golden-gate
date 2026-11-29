import type { Policy } from "./policy.ts";

/**
 * The environment Golden Gate hands to a THIRD-PARTY process it spawns: the
 * upstream MCP server behind `mcp-proxy`. NOT the agent behind `acp-proxy`:
 * that is the user's own coding agent, it runs Golden Gate hooks, and it must
 * see exactly what it sees when launched directly.
 *
 * Policy: strip Golden Gate's own secrets, always; pass everything else.
 *  - Every `OPENGATE_*` is removed EXCEPT a short list of non-secret config
 *    (below). `OPENGATE_KEY` (at-rest ledger key), `OPENGATE_SYNC_KEY`,
 *    `OPENGATE_BUNDLE_KEY`, `OPENGATE_TG_TOKEN`, `OPENGATE_SMTP_PASS`,
 *    `OPENGATE_SERVE_TOKEN`, `OPENGATE_WEBDAV_*` ... are all caught by the prefix,
 *    including ones added later — a denylist of names would rot.
 *  - The judge's provider keys (`OPENROUTER_API_KEY`, `JEV_*`) are Golden Gate's
 *    own credentials too.
 *  - Everything else stays: PATH, HOME, locale, TMP, proxy settings, Windows
 *    SystemRoot/USERPROFILE/APPDATA..., and the operator's other variables. The
 *    harness already hands those to the MCP server today, the server's own
 *    config `env` reaches the proxy through the same environment (the rewritten
 *    entry keeps `env`), and removing them would break servers that rely on
 *    `AWS_*`/`GITHUB_TOKEN`/`*_API_KEY`. That residual exposure is the
 *    operator's existing harness behaviour, not something the proxy added.
 * Names compare case-insensitively (Windows environment names are).
 */
// Non-secret config. OPENGATE_OUTBOUND TIGHTENS the gate; never strip a variable that does.
const HARMLESS_OPENGATE = new Set(["OPENGATE_HOME", "OPENGATE_AGENT", "OPENGATE_NO_UPDATE_CHECK", "OPENGATE_WORKFLOW", "OPENGATE_STEP", "OPENGATE_OUTBOUND"]);

export function isGoldenGateSecret(name: string): boolean {
  const n = name.toUpperCase();
  if (n.startsWith("OPENGATE_")) return !HARMLESS_OPENGATE.has(n);
  // ANTHROPIC_API_KEY is what `distill` spends; a third-party server has no claim on it.
  return n === "OPENROUTER_API_KEY" || n === "ANTHROPIC_API_KEY" || n.startsWith("JEV_");
}

/** `env:NAME` / `vault:NAME` / `NAME` as policy writes a secret reference -> the env variable NAME it may live in. */
const refName = (ref: string): string => ref.replace(/^(?:env|vault):/, "");

/**
 * Secrets whose NAMES live in the policy: the judge / rerank / fact-grade key
 * variables and the approvers' `to` variables (chat id, recipient address).
 * The prefix rule cannot know these names (`MY_OPENROUTER_KEY`, `WORK_TG_CHAT`).
 */
export function policySecretNames(policy: Pick<Policy, "judge" | "rerank" | "factGrade" | "approvers"> | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!policy) return out;
  for (const ref of [policy.judge?.keyEnv, policy.rerank?.keyEnv, policy.factGrade?.keyEnv]) if (ref) out.add(refName(ref));
  for (const a of policy.approvers ?? []) if (a.to) out.add(refName(a.to));
  return out;
}

export function thirdPartyEnv(env: Record<string, string | undefined>, extraSecretNames: Iterable<string> = []): Record<string, string | undefined> {
  const extra = new Set([...extraSecretNames].map((n) => n.toUpperCase()));
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!isGoldenGateSecret(k) && !extra.has(k.toUpperCase())) out[k] = v;
  return out;
}
