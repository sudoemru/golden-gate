/**
 * OpenAI-compatible chat/completions carrier (ADR-036): built-in fetch, no SDK, one request, no streaming, no tools.
 *
 * Serves a LOCAL provider (Ollama, llama.cpp, LM Studio… on loopback, no key) and a REMOTE one of kind "openai" (the key
 * as `Authorization: Bearer`, in a header only). Every byte goes through the guarded fetch of its kind (carrier.ts →
 * endpoint.ts) — this file never opens a socket itself. The request never declares a tool, so there is nothing for a
 * model to "call"; whatever comes back is text (K11).
 */
import type { GuardedDeps } from "./endpoint.ts";
import { MAX_RESPONSE_BYTES, count, exchange, readCapped, send, type CarrierTarget, type ChatRequest, type ChatResult } from "./carrier.ts";

export { MAX_RESPONSE_BYTES } from "./carrier.ts";
export type { ChatRequest, ChatResult } from "./carrier.ts";

const auth = (target: CarrierTarget): Record<string, string> => (target.remote && target.key ? { authorization: `Bearer ${target.key}` } : {});

/** The JSON body of one chat request. Exported so the budget can size the request it is about to reserve for. */
export const openaiBody = (req: ChatRequest): string => JSON.stringify({ model: req.model, messages: [{ role: "user", content: req.prompt }], max_tokens: req.maxTokens, stream: false });

/** One prompt in, one text out. */
export async function chatCompletion(target: CarrierTarget, req: ChatRequest, deps: GuardedDeps = {}): Promise<ChatResult> {
  return exchange(target, "/chat/completions", auth(target), openaiBody(req), req, (json) => {
    const o = (json ?? {}) as { choices?: unknown; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }; model?: unknown };
    const first = Array.isArray(o.choices) ? (o.choices[0] as { message?: { content?: unknown }; finish_reason?: unknown } | undefined) : undefined;
    const text = first?.message?.content;
    if (typeof text !== "string") return { problem: "the provider's answer has no choices[0].message.content text" };
    return {
      text, finishReason: typeof first?.finish_reason === "string" ? first.finish_reason.slice(0, 32) : null,
      inputTokens: count(o.usage?.prompt_tokens), outputTokens: count(o.usage?.completion_tokens),
      servedModel: typeof o.model === "string" ? o.model.slice(0, 128) : null,
    };
  }, deps);
}

export type ListResult = { ok: true; models: string[]; origin: string; ms: number } | { ok: false; kind: string; message: string; status: number | null; origin: string; ms: number };

/** `GET <base>/models` — what `opengate model test` shows. Names only, at most 200, each clipped. Sends no prompt. */
export async function listModels(target: CarrierTarget, timeoutMs: number, deps: GuardedDeps = {}, extraHeaders: Record<string, string> = {}): Promise<ListResult> {
  const started = Date.now();
  const r = await send(target, "/models", { method: "GET", headers: { accept: "application/json", ...auth(target), ...extraHeaders }, signal: AbortSignal.timeout(timeoutMs) }, deps);
  const ms = (): number => Date.now() - started;
  if (!r.ok) return { ok: false, kind: r.kind, message: r.reason, status: null, origin: r.origin, ms: ms() };
  let raw: Buffer | null;
  try { raw = await readCapped(r.response, MAX_RESPONSE_BYTES); } catch { return { ok: false, kind: "network", message: "the provider's answer broke off", status: r.response.status, origin: r.origin, ms: ms() }; }
  if (raw === null) return { ok: false, kind: "too-large", message: "the provider's answer is too large — not read", status: r.response.status, origin: r.origin, ms: ms() };
  if (r.response.status !== 200) return { ok: false, kind: "http", message: r.response.status === 401 || r.response.status === 403 ? `the provider refused the key (HTTP ${r.response.status})` : `the provider answered HTTP ${r.response.status}`, status: r.response.status, origin: r.origin, ms: ms() };
  try {
    const data = (JSON.parse(raw.toString("utf8")) as { data?: unknown }).data;
    const models = (Array.isArray(data) ? data : []).map((m) => (m as { id?: unknown })?.id).filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 200).map((id) => id.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 128));
    return { ok: true, models, origin: r.origin, ms: ms() };
  } catch { return { ok: false, kind: "bad-response", message: "the provider's model list is not JSON", status: 200, origin: r.origin, ms: ms() }; }
}
