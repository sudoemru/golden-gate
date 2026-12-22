/**
 * The policy key `immunity` (see immunity.ts). Kept apart from it because policy.ts, which every gate call loads, needs
 * only this much; the rest of failure immunity is imported when the key is present.
 */
export type ImmunityMode = "shadow" | "advise";
export type ImmunityConfig = { mode: ImmunityMode; minFailures: number; days: number };

export const IMMUNITY_DEFAULTS = Object.freeze({ minFailures: 3, days: 30 });

/** `{ "mode": "shadow" | "advise", "minFailures"?: 2..50, "days"?: 1..365 }`; anything else is off. */
export function sanitizeImmunity(v: unknown): ImmunityConfig | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.mode !== "shadow" && o.mode !== "advise") return null;
  const int = (x: unknown, lo: number, hi: number, d: number): number =>
    typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi ? x : d;
  return { mode: o.mode, minFailures: int(o.minFailures, 2, 50, IMMUNITY_DEFAULTS.minFailures), days: int(o.days, 1, 365, IMMUNITY_DEFAULTS.days) };
}
