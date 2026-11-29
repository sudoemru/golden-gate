/**
 * Asking a judge which recalled facts actually answer the question.
 *
 * Recall matches on words. Words are shared across projects and topics, so a
 * question about one thing can surface a fact about another that merely shares
 * a term — measured on 19.09.2026: asked how this repo's publish script decides
 * what to block, recall returned a booking rule about "slot blocks" from a
 * different project. A classifier that reads the question and the fact can tell
 * those apart; a word count cannot.
 *
 * The contract is the judge's (src/judge.ts), so the provider is whatever the
 * operator chose — a hosted decision model or a local one. One call carries
 * every candidate: the question is the state, and each fact is its own yes/no
 * question. That is the shape such models are fast at.
 *
 * TWO RULES.
 *
 * It can never make recall worse than it is. Unavailable, slow, failing,
 * malformed, throwing, hanging — every one of them returns the lexical order
 * untouched. And a judge that rejects every candidate does not get to empty
 * the answer: the top lexical fact survives, because silence on one weak
 * signal's say-so is worse than the status quo.
 *
 * It is a separate consent from the gate's judge. There the redacted text of a
 * command leaves the machine; here it is the brain's own facts. Nothing in this
 * file decides whether to run — the caller does, from `policy.rerank`.
 */
import { critical, findings } from "./redact.ts";
import type { Judge, JudgeResult, Question } from "./judge.ts";
import type { Recalled } from "./recall.ts";
import { KEY_REF } from "./key-ref.ts";

/** How many lexical candidates are shown to the judge. One call, bounded input. */
export const RERANK_POOL = 12;

/** Below this probability a fact is dropped. The midpoint: "more likely than not". */
export const RERANK_MIN = 0.5;

/** A read path an agent is waiting on: two seconds, and never more than five. */
export const RERANK_TIMEOUT_MS = 2000;
const RERANK_TIMEOUT_MAX_MS = 5000;

/**
 * `policy.rerank`, home policy only. Its own key on purpose: consenting to a
 * judge in the gate sends redacted COMMAND text out; this sends the brain's
 * FACTS. One does not imply the other.
 */
export type RerankConfig = { provider: "ollama" | "jev"; model?: string; keyEnv?: string; timeoutMs: number };

/** A broken config means no reranker. It never throws and never half-applies. */
export function sanitizeRerank(raw: unknown): RerankConfig | undefined {
  try {
    if (!raw || typeof raw !== "object") return undefined;
    const o = raw as Record<string, unknown>;
    if (o.provider !== "ollama" && o.provider !== "jev") return undefined;
    const t = typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0
      ? Math.min(RERANK_TIMEOUT_MAX_MS, Math.round(o.timeoutMs)) : RERANK_TIMEOUT_MS;
    const out: RerankConfig = { provider: o.provider, timeoutMs: t };
    if (typeof o.model === "string" && o.model) out.model = o.model;
    if (typeof o.keyEnv === "string" && KEY_REF.test(o.keyEnv)) out.keyEnv = o.keyEnv;
    return out;
  } catch {
    return undefined;
  }
}

/** How long past its budget the judge is given before we stop waiting. */
const GRACE_MS = 250;

export type Reranked = {
  facts: Recalled[];
  /** True only when the judge's answer actually decided the order. */
  used: boolean;
  why?: Exclude<JudgeResult, { ok: true }>["why"] | "critical-finding";
  ms?: number;
};

export async function rerank(query: string, pool: Recalled[], judge: Judge, timeoutMs: number): Promise<Reranked> {
  const candidates = pool.slice(0, RERANK_POOL);
  if (candidates.length < 2) return { facts: pool, used: false };

  let available = false;
  try { available = judge.available(); } catch { /* unavailable is a result */ }
  if (!available) return { facts: pool, used: false, why: "unavailable" };

  // Recalled content is already redacted. A critical finding that survived is a
  // reason not to send anything, not a reason to send it carefully.
  const state = `Question: ${query}`;
  if (critical(findings([state, ...candidates.map((c) => c.content)].join("\n")))) {
    return { facts: pool, used: false, why: "critical-finding" };
  }

  const questions: Question[] = candidates.map((c) => ({
    id: `f${c.id}`,
    type: "bool",
    text: `This recorded fact directly helps answer the question. Fact: ${c.content}`,
  }));

  let timer: NodeJS.Timeout | undefined;
  let result: JudgeResult;
  try {
    result = await Promise.race([
      judge.ask(state, questions, timeoutMs),
      new Promise<JudgeResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, why: "timeout", ms: timeoutMs + GRACE_MS }), timeoutMs + GRACE_MS);
      }),
    ]);
  } catch {
    result = { ok: false, why: "error", ms: 0 };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!result.ok) return { facts: pool, used: false, why: result.why, ms: result.ms };

  const p = new Map(result.answers.map((a) => [a.id, a.type === "bool" ? a.p : 0]));
  const scored = candidates
    .map((c, i) => ({ c, i, p: p.get(`f${c.id}`) ?? 0 }))
    .sort((a, b) => b.p - a.p || a.i - b.i);
  const kept = scored.filter((s) => s.p >= RERANK_MIN).map((s) => s.c);
  return { facts: kept.length ? kept : [candidates[0]!], used: true, ms: result.ms };
}
