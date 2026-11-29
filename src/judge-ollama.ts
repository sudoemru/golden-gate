import { deadline } from "./deadline.ts";
import { validateAnswers, type Judge, type Question } from "./judge.ts";

const DEFAULT_HOST = "http://127.0.0.1:11434";

type OllamaJudgeOptions = {
  host?: string;
  model?: string;
  fetchImpl?: typeof fetch;
};

function answerSchema(questions: Question[]): Record<string, unknown> {
  return {
    type: "array",
    minItems: questions.length,
    maxItems: questions.length,
    items: {
      oneOf: questions.map((q) => q.type === "bool"
        ? { type: "object", additionalProperties: false, required: ["id", "type", "p"], properties: { id: { const: q.id }, type: { const: "bool" }, p: { type: "number", minimum: 0, maximum: 1 } } }
        : q.type === "choice"
          ? { type: "object", additionalProperties: false, required: ["id", "type", "value", "p"], properties: { id: { const: q.id }, type: { const: "choice" }, value: { enum: q.options }, p: { type: "number", minimum: 0, maximum: 1 } } }
          : { type: "object", additionalProperties: false, required: ["id", "type", "value", "confidence"], properties: { id: { const: q.id }, type: { const: "score" }, value: { type: "number", minimum: q.min, maximum: q.max }, confidence: { type: "number", minimum: 0, maximum: 1 } } }),
    },
  };
}

export function ollamaJudge(opts: OllamaJudgeOptions = {}): Judge {
  const host = (opts.host ?? process.env.OPENGATE_OLLAMA_HOST ?? DEFAULT_HOST).replace(/\/$/, "");
  const model = opts.model ?? process.env.OPENGATE_MODEL;
  const fetchImpl = opts.fetchImpl ?? fetch;
  return {
    name: `ollama:${model ?? "unavailable"}`,
    local: true,
    available: () => Boolean(model),
    ask: async (state, questions, timeoutMs) => {
      if (!model) return { ok: false, why: "unavailable", ms: 0 };
      const start = Date.now();
      let signal: AbortSignal | undefined;
      let stop: (() => void) | undefined;
      try {
        // No ceiling here: the 5 s cap belongs to the gate's live path and is
        // enforced where that config is read (sanitizeJudge). An offline replay
        // against a local 14B model legitimately waits much longer.
        ({ signal, done: stop } = deadline(timeoutMs));
        const response = await fetchImpl(`${host}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal,
          body: JSON.stringify({
            model,
            stream: false,
            // Measured on qwen3:14b: without this the model reasons for ~14 s and,
            // on longer inputs, leaks that reasoning into `content`, which the
            // schema then cannot hold — every real receipt came back malformed.
            // "/no_think" in the prompt did not stop it; the API switch does.
            think: false,
            format: answerSchema(questions),
            options: { temperature: 0 },
            messages: [
              { role: "system", content: "Answer every supplied risk question. Return only the JSON array matching the schema. /no_think" },
              { role: "user", content: JSON.stringify({ state, questions }) },
            ],
          }),
        });
        if (!response.ok) return { ok: false, why: "error", ms: Date.now() - start };
        const envelope = await response.json() as { message?: { content?: unknown } };
        if (typeof envelope.message?.content !== "string") return { ok: false, why: "malformed", ms: Date.now() - start };
        let raw: unknown;
        try { raw = JSON.parse(envelope.message.content); } catch { return { ok: false, why: "malformed", ms: Date.now() - start }; }
        const answers = validateAnswers(questions, raw);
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
