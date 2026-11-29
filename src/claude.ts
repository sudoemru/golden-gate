/**
 * Distillation through the Anthropic API.
 *
 * The local Ollama path stays the default and the fallback: it costs nothing and
 * needs no account. But a 14B model measurably fabricates — in the first real run
 * it attached invented sentences to real event ids, which is the one failure our
 * citation rule cannot catch, because the citation is genuine and only the claim
 * is not. A stronger model is the fix, and this is the path to one.
 *
 * Two things matter here and are easy to get wrong:
 *
 * 1. This is billed to an API key, NOT to a Claude Code subscription. The brain
 *    does not eat the quota it exists to save. But it does cost real money, so
 *    the report has to say so in dollars.
 * 2. It is raw fetch, not the SDK. Zero runtime dependencies is an ADR-level
 *    decision (ADR-007 rests on `npx` install with no native compile); one POST
 *    does not justify a dependency tree. The wire format below is copied from
 *    the documented examples, not written from memory.
 */
import type { Distiller } from "./distill.ts";

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export const MODEL = "claude-sonnet-5";

/**
 * Published rates, USD per million tokens. A model that is not in this table is
 * not priced — we report the token counts and no dollar figure, rather than
 * inventing a rate. Under-report before over-report.
 */
export const PRICING: Record<string, { inputUsdPerMTok: number; outputUsdPerMTok: number }> = {
  "claude-sonnet-5": { inputUsdPerMTok: 2, outputUsdPerMTok: 10 },
  "claude-haiku-4-5-20251001": { inputUsdPerMTok: 1, outputUsdPerMTok: 5 },
};

export function priceUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const rate = PRICING[model];
  if (!rate) return null;
  return (inputTokens / 1e6) * rate.inputUsdPerMTok + (outputTokens / 1e6) * rate.outputUsdPerMTok;
}

/** A distiller that also reports what the API said it actually billed. */
export type MeteredDistiller = Distiller & {
  readonly model: string;
  usage: { inputTokens: number; outputTokens: number };
};

/**
 * Returns null when there is no API key, so the caller can fall back to Ollama
 * without catching an exception. Absence of a key is a configuration state, not
 * a failure.
 */
export function claudeDistiller(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): MeteredDistiller | null {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return null;

  const model = env.OPENGATE_MODEL?.trim() || MODEL;
  const usage = { inputTokens: 0, outputTokens: 0 };

  const call = async (system: string, user: string): Promise<string | null> => {
    const res = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": API_VERSION,
      },
      body: JSON.stringify({
        model,
        max_tokens: 4096,
        system,
        messages: [{ role: "user", content: user }],
        // Extraction from a fixed list of events is not a reasoning problem.
        // Low effort keeps the output tokens — the expensive half — down.
        output_config: { effort: "low" },
      }),
    });

    if (!res.ok) {
      // Throwing lets distill() count the batch as failed and carry on with the
      // rest, which is what it already does for a dead Ollama.
      const body = await res.text().catch(() => "");
      throw new Error(`Anthropic API ${res.status} ${res.statusText}: ${body.slice(0, 200)}`);
    }

    const json = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    usage.inputTokens += json.usage?.input_tokens ?? 0;
    usage.outputTokens += json.usage?.output_tokens ?? 0;

    const text = json.content?.find((b) => b.type === "text")?.text;
    return text ?? null;
  };

  return Object.assign(call, { model, usage }) as MeteredDistiller;
}
