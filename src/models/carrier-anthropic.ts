/**
 * Anthropic Messages API carrier (ADR-036): built-in fetch, no SDK, one request, no streaming, no tools.
 *
 * Remote only. The key travels as the `x-api-key` header and nowhere else; the request names a model, a `max_tokens`
 * ceiling (always sent — it is what bounds the worst-case cost) and one user message. No `tools`, no `system` taken from
 * anywhere but nothing: whatever comes back is text (K11). Everything goes through `guardedRemoteFetch` (carrier.ts →
 * endpoint.ts): egress map, public addresses only, no redirects.
 */
import type { GuardedDeps } from "./endpoint.ts";
import { count, exchange, type CarrierTarget, type ChatRequest, type ChatResult } from "./carrier.ts";
import { listModels, type ListResult } from "./carrier-openai.ts";

/** The API version this carrier speaks. A date string in a header, not a secret. */
export const ANTHROPIC_VERSION = "2023-06-01";

/** `<base>/v1/messages`, whether the operator wrote the base with or without `/v1`. */
const apiPath = (basePath: string, leaf: string): string => (/\/v1$/.test(basePath) ? leaf : `/v1${leaf}`);

export const anthropicBody = (req: ChatRequest): string => JSON.stringify({ model: req.model, max_tokens: req.maxTokens, messages: [{ role: "user", content: req.prompt }] });

export async function anthropicMessages(target: CarrierTarget, req: ChatRequest, deps: GuardedDeps = {}): Promise<ChatResult> {
  if (!target.remote) throw new Error("the Anthropic carrier is remote only");
  return exchange(target, apiPath(target.endpoint.basePath, "/messages"), { "x-api-key": target.key, "anthropic-version": ANTHROPIC_VERSION }, anthropicBody(req), req, (json) => {
    const o = (json ?? {}) as { content?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; model?: unknown; stop_reason?: unknown; type?: unknown };
    if (!Array.isArray(o.content)) return { problem: "the provider's answer has no content list" };
    // Text blocks only. A `tool_use` block cannot be asked for (no tools were declared); if one arrives anyway it is not text and is dropped.
    const texts = (o.content as Array<{ type?: unknown; text?: unknown }>).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text as string);
    if (!texts.length) return { problem: "the provider's answer has no text block" };
    return {
      text: texts.join(""), finishReason: typeof o.stop_reason === "string" ? o.stop_reason.slice(0, 32) : null,
      inputTokens: count(o.usage?.input_tokens), outputTokens: count(o.usage?.output_tokens),
      servedModel: typeof o.model === "string" ? o.model.slice(0, 128) : null,
    };
  }, deps);
}

/** `GET <base>/v1/models` with the key header — a probe that sends no prompt and costs nothing. */
export async function anthropicListModels(target: CarrierTarget, timeoutMs: number, deps: GuardedDeps = {}): Promise<ListResult> {
  if (!target.remote) throw new Error("the Anthropic carrier is remote only");
  // The same GET and the same reading as the OpenAI-compatible list; only the path prefix and the auth header differ.
  const prefixed: CarrierTarget = { ...target, endpoint: { ...target.endpoint, basePath: /\/v1$/.test(target.endpoint.basePath) ? target.endpoint.basePath : `${target.endpoint.basePath}/v1` }, key: "" };
  return listModels(prefixed, timeoutMs, deps, { "x-api-key": target.key, "anthropic-version": ANTHROPIC_VERSION });
}
