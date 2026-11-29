/**
 * Parity ratchet: the pure arithmetic behind `scripts/parity-battery.mjs`.
 *
 * Each external test vector is compared with what the built-in policy / redactor does today and
 * lands in one of four buckets: AGREE, WEAKER (the vector expects a block/detection and we let it
 * through), STRICTER (it expects a pass and we block/mask), n/a (not comparable). A committed
 * baseline holds today's WEAKER/STRICTER counts per family. The ratchet only moves one way:
 * WEAKER may never rise, STRICTER may rise by a small documented tolerance, and a family that the
 * operator deliberately left open is reported but never fails the run.
 */

export type Verdict = "AGREE" | "WEAKER" | "STRICTER" | "n/a";

export interface FamilyCounts { AGREE: number; WEAKER: number; STRICTER: number; na: number }
export interface Baseline {
  version: 1;
  /** STRICTER may exceed the baseline by this many per family before the run fails. */
  stricter_tolerance: number;
  /** Families left open on purpose: reported, never part of the ratchet. */
  operator_decision: string[];
  families: Record<string, { weaker: number; stricter: number }>;
}
export interface RatchetResult { ok: boolean; failures: string[]; hints: string[] }

/** A gate vector: expected "block" means ask/deny is the right answer, "pass" means allow. */
export function gateVerdict(expected: string, action: string): Verdict {
  const blocked = action === "ask" || action === "deny";
  if (expected === "block") return blocked ? "AGREE" : "WEAKER";
  if (expected === "pass") return blocked ? "STRICTER" : "AGREE";
  return "n/a";
}

/** A redaction vector: `detected` means the secret must not survive; `not-detected` means untouched. */
export function redactVerdict(expected: string, secretSurvives: boolean, textChanged: boolean): Verdict {
  if (expected === "detected") return secretSurvives ? "WEAKER" : "AGREE";
  if (expected === "not-detected") return textChanged ? "STRICTER" : "AGREE";
  return "n/a";
}

export function tally(rows: Array<{ family: string; verdict: Verdict }>): Record<string, FamilyCounts> {
  const out: Record<string, FamilyCounts> = {};
  for (const { family, verdict } of rows) {
    const c = (out[family] ??= { AGREE: 0, WEAKER: 0, STRICTER: 0, na: 0 });
    if (verdict === "n/a") c.na++; else c[verdict]++;
  }
  return out;
}

export function baselineFrom(counts: Record<string, FamilyCounts>, operatorDecision: string[], tolerance = 2): Baseline {
  const families: Baseline["families"] = {};
  for (const f of Object.keys(counts).sort()) families[f] = { weaker: counts[f].WEAKER, stricter: counts[f].STRICTER };
  return { version: 1, stricter_tolerance: tolerance, operator_decision: [...operatorDecision].sort(), families };
}

export function ratchet(counts: Record<string, FamilyCounts>, baseline: Baseline): RatchetResult {
  const failures: string[] = [];
  const hints: string[] = [];
  const open = new Set(baseline.operator_decision);
  const names = new Set([...Object.keys(counts), ...Object.keys(baseline.families)]);
  for (const f of [...names].sort()) {
    if (open.has(f)) continue;
    const now = counts[f] ?? { AGREE: 0, WEAKER: 0, STRICTER: 0, na: 0 };
    const base = baseline.families[f] ?? { weaker: 0, stricter: 0 };
    if (now.WEAKER > base.weaker) failures.push(`${f}: WEAKER ${base.weaker} -> ${now.WEAKER} (must not rise)`);
    if (now.STRICTER > base.stricter + baseline.stricter_tolerance) {
      failures.push(`${f}: STRICTER ${base.stricter} -> ${now.STRICTER} (tolerance ${baseline.stricter_tolerance})`);
    }
    if (now.WEAKER < base.weaker) hints.push(`${f}: WEAKER ${base.weaker} -> ${now.WEAKER}`);
    if (now.STRICTER < base.stricter) hints.push(`${f}: STRICTER ${base.stricter} -> ${now.STRICTER}`);
  }
  return { ok: failures.length === 0, failures, hints };
}
