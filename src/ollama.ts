/**
 * The default distiller: a local model, over plain HTTP, with no dependency.
 *
 * Local by default is a product decision, not a convenience. The brain exists
 * to stop agents burning quota on work they already did; a brain that spends
 * quota to think would be arguing with itself. Ollama runs on the operator's
 * own machine and costs nothing from any subscription. A remote model is one
 * environment variable away, and `distill` reports its byte cost either way.
 *
 * THE MODEL IS DISCOVERED, NOT ASSUMED. Hardcoding a name means the first
 * `opengate distill` fails for everyone who happens to have pulled something
 * else — which is most people. Whatever is installed is what gets used.
 */
import type { Distiller } from "./distill.ts";

const DEFAULT_HOST = "http://127.0.0.1:11434";

export class NoModelError extends Error {}

/** Families known to follow instructions and return JSON on request. Used only
 * to break a tie when several models are installed. */
const PREFERRED = [/qwen/i, /llama/i, /mistral/i, /gemma/i, /phi/i, /deepseek/i, /granite/i];

/** Embedding models answer a chat endpoint with nonsense, and the failure
 * looks like a bad prompt rather than a bad model. Never chosen. */
const EMBEDDING = [/embed/i, /minilm/i, /bge-/i, /gte-/i];

export function pickModel(env: NodeJS.ProcessEnv, installed: Array<{ name: string }>): string {
  if (env.OPENGATE_MODEL) return env.OPENGATE_MODEL;

  const usable = installed.map((m) => m.name).filter((n) => !EMBEDDING.some((re) => re.test(n)));
  if (!usable.length) {
    throw new NoModelError(
      installed.length
        ? "Ollama has no model that can hold a conversation — only embedding models.\n" +
          "Pull one, for example:  ollama pull qwen3:8b"
        : "No local model found. Start Ollama and pull one, for example:\n" +
          "  ollama pull qwen3:8b\n" +
          "Or point Opengate elsewhere with OPENGATE_MODEL and OPENGATE_OLLAMA_HOST.",
    );
  }
  if (usable.length === 1) return usable[0]!;
  return usable.find((n) => PREFERRED.some((re) => re.test(n))) ?? usable[0]!;
}

async function installedModels(host: string, fetchImpl: typeof fetch): Promise<Array<{ name: string }>> {
  try {
    const res = await fetchImpl(`${host}/api/tags`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return [];
    return ((await res.json()) as { models?: Array<{ name: string }> }).models ?? [];
  } catch {
    return []; // not running, or not Ollama — pickModel turns this into advice
  }
}

/** The model this run will use, resolved the same way the distiller resolves
 * it, so `distill` can name it in its report. */
export async function resolveModel(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<string> {
  const host = (env.OPENGATE_OLLAMA_HOST ?? DEFAULT_HOST).replace(/\/$/, "");
  return pickModel(env, await installedModels(host, fetchImpl));
}

export function ollamaDistiller(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Distiller {
  const host = (env.OPENGATE_OLLAMA_HOST ?? DEFAULT_HOST).replace(/\/$/, "");
  let model: string | null = null;

  return async (system, user) => {
    model ??= pickModel(env, await installedModels(host, fetchImpl));
    const res = await fetchImpl(`${host}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: "json",
        options: { temperature: 0.1 },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      // A nightly batch job, not an interactive path: a slow local model is
      // fine, a hung one is not.
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`ollama replied ${res.status} ${res.statusText}`);
    return ((await res.json()) as { message?: { content?: string } }).message?.content ?? null;
  };
}
