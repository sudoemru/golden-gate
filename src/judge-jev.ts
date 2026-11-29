/**
 * Jev (TypeSafe's System One model) as a judge, reached through OpenRouter.
 *
 * Jev is not a chat model and is not served by chat/completions: OpenRouter
 * exposes it at a separate decisions endpoint. The wire format below was
 * confirmed with a live call on 19.09.2026 before a line of this was written —
 * `{ model, state, questions: { <id>: { type: "noul", instructions } } }` in,
 * `{ answers: { <id>: { type: "noul", noul: <0..1> } } }` out.
 *
 * ONLY that primitive is sent. Jev also has `choice` and `score`, but their
 * request fields were not verified against the live service, and a guessed
 * field name fails at runtime against someone else's API. A question of
 * another type is refused without a network call.
 *
 * `local` is false: the state leaves this machine. Callers must have been told
 * so — `opengate judge eval` makes no call to a non-local judge without --send.
 */
import { deadline } from "./deadline.ts";
import { validateAnswers, type Judge, type Question } from "./judge.ts";

export const JEV_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
export const JEV_DEFAULT_MODEL = "typesafe/jev-1.13";

type JevJudgeOptions = {
  /**
   * The key VALUE, read by the caller — or a function that reads it, called
   * once and only when the judge is first consulted (a `vault:` key spawns
   * the OS keychain; the gate builds this judge on every call). Never logged,
   * never returned.
   */
  key: string | undefined | (() => string | undefined);
  model?: string;
  /** Test-only override, the same shape as OPENGATE_TG_API_BASE. */
  url?: string;
  fetchImpl?: typeof fetch;
};

export function jevJudge(opts: JevJudgeOptions): Judge {
  let resolved: { key: string | undefined } | undefined;
  const keyOf = (): string | undefined => (resolved ??= { key: (typeof opts.key === "function" ? opts.key() : opts.key)?.trim() || undefined }).key;
  const model = opts.model ?? JEV_DEFAULT_MODEL;
  const url = opts.url ?? JEV_DECISIONS_URL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    name: `jev:${model}`,
    local: false,
    available: () => Boolean(keyOf()),
    ask: async (state, questions, timeoutMs) => {
      const key = keyOf();
      if (!key) return { ok: false, why: "unavailable", ms: 0 };
      if (!questions.length || questions.some((q) => q.type !== "bool")) return { ok: false, why: "unavailable", ms: 0 };
      const start = Date.now();
      let signal: AbortSignal | undefined;
      let stop: (() => void) | undefined;
      try {
        ({ signal, done: stop } = deadline(timeoutMs));
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "open-gate" },
          signal,
          body: JSON.stringify({
            model,
            state,
            questions: Object.fromEntries(questions.map((q) => [q.id, { type: "noul", instructions: q.text }])),
          }),
        });
        // The body of a refusal is never read into a result: a provider may echo the key.
        if (!response.ok) return { ok: false, why: "error", ms: Date.now() - start };
        let body: unknown;
        try { body = JSON.parse(await response.text()); } catch { return { ok: false, why: "malformed", ms: Date.now() - start }; }
        const answers = validateAnswers(questions, toAnswers(questions, body));
        if (!answers) return { ok: false, why: "malformed", ms: Date.now() - start };
        return { ok: true, answers, ms: Date.now() - start, inputChars: state.length };
      } catch (err) {
        const timeout = signal?.aborted === true || (err instanceof DOMException && err.name === "AbortError");
        return { ok: false, why: timeout ? "timeout" : "error", ms: Date.now() - start };
      } finally {
        stop?.();
      }
    },
  };
}

/** Jev's keyed nouls → the contract's answer list. Anything unexpected becomes a shape validateAnswers rejects. */
function toAnswers(questions: Question[], body: unknown): unknown {
  const got = body && typeof body === "object" ? (body as Record<string, unknown>).answers : undefined;
  if (!got || typeof got !== "object") return null;
  return questions.map((q) => {
    const a = (got as Record<string, unknown>)[q.id];
    if (!a || typeof a !== "object" || (a as Record<string, unknown>).type !== "noul") return null;
    return { id: q.id, type: "bool", p: (a as Record<string, unknown>).noul };
  });
}
