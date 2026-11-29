/** The `factGrade` policy block: a leaf module so policy parsing does not load the distiller. */
import { KEY_REF } from "./key-ref.ts";

/**
 * Standing consent for write-time grading, in the HOME policy only and separate
 * from `judge` (commands) and `rerank` (recalled facts): here a new fact and the
 * events it cites go to the provider on every distillation.
 */
export type FactGradeConfig = { provider: "ollama" | "jev"; model?: string; keyEnv?: string; timeoutMs: number };
export const FACT_GRADE_TIMEOUT_MS = 60_000;
export const FACT_GRADE_TIMEOUT_MAX_MS = 300_000;

/** A broken config means no grading. It never throws and never half-applies. */
export function sanitizeFactGrade(raw: unknown): FactGradeConfig | undefined {
  try {
    if (!raw || typeof raw !== "object") return undefined;
    const o = raw as Record<string, unknown>;
    if (o.provider !== "ollama" && o.provider !== "jev") return undefined;
    const t = typeof o.timeoutMs === "number" && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0
      ? Math.min(FACT_GRADE_TIMEOUT_MAX_MS, Math.round(o.timeoutMs)) : FACT_GRADE_TIMEOUT_MS;
    const out: FactGradeConfig = { provider: o.provider, timeoutMs: t };
    if (typeof o.model === "string" && o.model) out.model = o.model;
    if (typeof o.keyEnv === "string" && KEY_REF.test(o.keyEnv)) out.keyEnv = o.keyEnv;
    return out;
  } catch {
    return undefined;
  }
}
