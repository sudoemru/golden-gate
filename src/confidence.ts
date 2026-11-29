/**
 * How much to trust a distilled fact — computed, not asked for.
 *
 * Measured against a real ledger: a local model returned confidence 1.0 for
 * every one of the nineteen facts it produced. A model certain of everything
 * is certain of nothing, and a field that never varies is not a signal — it is
 * decoration that makes ranking look principled while doing nothing.
 *
 * So the number comes from what we can count instead: how many distinct events
 * a claim rests on, and whether those events came from more than one session.
 * Two observations inside a single command prove less than the same thing seen
 * on two different days.
 */
export type SourceRef = { id: number; sessionId: string };

/** Nothing derived by summarising a log is ever certain. */
export const MAX_CONFIDENCE = 0.9;

const BASE = 0.5;
const PER_EXTRA_EVENT = 0.08;
const CROSS_SESSION_BONUS = 0.15;

export function deriveConfidence(sources: SourceRef[]): number {
  if (!sources.length) return 0;
  const events = new Set(sources.map((s) => s.id)).size;
  const sessions = new Set(sources.map((s) => s.sessionId)).size;
  const score = BASE + (events - 1) * PER_EXTRA_EVENT + (sessions > 1 ? CROSS_SESSION_BONUS : 0);
  return Math.min(MAX_CONFIDENCE, Math.round(score * 100) / 100);
}
