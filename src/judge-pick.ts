/**
 * Which judge answers, when the operator says "auto": Jev if its key exists
 * and sending item text out is consented, else the local model, else none —
 * the model-free order stands (operator, 04.10: "anahtar yoksa 1, varsa 2").
 * An explicit provider is that provider or nothing; a key never stands in for
 * a missing local model, nor the reverse.
 *
 * Consent to send text out is the home policy's `triage.judge` ("auto" or
 * "jev") or `--send` on the run — the rule `judge eval` already keeps.
 */
import type { Judge, JudgeConfig } from "./judge.ts";
import { jevJudge } from "./judge-jev.ts";
import { ollamaJudge } from "./judge-ollama.ts";
import type { Policy } from "./policy.ts";

/**
 * The gate's judge, built from the home policy's `judge` block. One builder for the two callers that may ask it: the
 * gate itself (loaded there by a dynamic import, only for a decision that asks the judge in line) and the shadow
 * drainer (judge-shadow.ts). `keyOf` reads a secret by NAME (vault.ts `knownSecretRef`: a vault key never stored is
 * absent without a keychain process), called once and only when the judge is first consulted.
 * OPENGATE_JUDGE_URL is test-only: it lets scripts/gate-e2e.py and gate-bench point the Jev wire adapter at a
 * disposable loopback server. No other command reads it, matching OPENGATE_TG_API_BASE's test seam.
 */
export function gateJudge(jc: JudgeConfig, keyOf: (name: string) => string | undefined, env: NodeJS.ProcessEnv = process.env): Judge {
  return jc.provider === "jev"
    ? jevJudge({ key: () => keyOf(jc.keyEnv ?? "OPENROUTER_API_KEY"), model: jc.model, ...(env.OPENGATE_JUDGE_URL ? { url: env.OPENGATE_JUDGE_URL } : {}) })
    : ollamaJudge({ model: jc.model });
}

export type JudgeWant = "auto" | "jev" | "ollama";
export type PickedJudge = { judge: Judge | null; provider: "jev" | "ollama" | null; why: string };
export type PickContext = {
  remoteConsent: boolean;
  /** The Jev key, or undefined — cheap to call when it does not exist (vault.ts `knownSecretRef`). */
  jevKey: () => string | undefined;
  /** A local chat model's name, or undefined. */
  ollamaModel: () => Promise<string | undefined>;
  jevModel?: string;
};

export function remoteConsent(policy: Policy, send: boolean): boolean {
  const j = (policy as { triage?: { judge?: unknown } }).triage?.judge;
  return send || j === "auto" || j === "jev";
}

export async function pickJudge(want: JudgeWant, ctx: PickContext): Promise<PickedJudge> {
  const notConsented = 'sending item text to Jev is not consented (home policy "triage": { "judge": "auto" }, or --send)';
  if (want === "jev" || want === "auto") {
    const key = ctx.jevKey();
    if (key && ctx.remoteConsent) return { judge: jevJudge({ key, model: ctx.jevModel }), provider: "jev", why: "Jev: key present, consented" };
    if (want === "jev") return { judge: null, provider: null, why: key ? notConsented : "no Jev key ('! opengate secret set OPENROUTER_API_KEY')" };
    const model = await ctx.ollamaModel();
    if (model) return { judge: ollamaJudge({ model }), provider: "ollama", why: key ? `local ${model} — ${notConsented}` : `local ${model} — no Jev key` };
    return { judge: null, provider: null, why: "no Jev key and no local chat model — the model-free order stands" };
  }
  const model = await ctx.ollamaModel();
  return model
    ? { judge: ollamaJudge({ model }), provider: "ollama", why: `local ${model}` }
    : { judge: null, provider: null, why: "no local chat model (Ollama is down or has only embedding models) — pull one, or name it with --model" };
}
