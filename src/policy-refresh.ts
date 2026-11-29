/**
 * `opengate policy diff --stale` and `opengate policy refresh`: make the stale
 * built-in copies in the HOME policy file visible and removable, without ever
 * editing the file behind the operator's back.
 *
 * Why this exists: a copy of a built-in rule in `~/.opengate/policy.json` decides
 * BEFORE the built-ins appended beneath it, so once the built-in is fixed the
 * copy keeps the old behaviour and the fix never reaches the gate (live finding
 * 15.11.2026: 11 stale copies, `doctor` said so, nothing showed what they were).
 *
 * - `staleCopies` is read-only: each copy, the exact text it has now and the exact
 *   current built-in text it differs from.
 * - `refreshPolicy` is `prunePolicyFile` with "older" copies included, plus a
 *   proposal file (`out`) that never replaces the real one. Writing the real file
 *   is `write: true` only; the CLI lets only the operator (a terminal, no agent
 *   variables) ask for it, and leaves a `PolicyRefreshed` receipt.
 *
 * "Older" is matched on tool + action + reason, so a rule of the operator's own
 * that reuses a built-in's reason is listed too — which is why the diff prints both
 * texts. Rules a looser rule of the operator's follows stay (`removable: false`).
 */
import { existsSync, readFileSync } from "node:fs";
import { DEFAULT_POLICY, builtinCopies, policyPath, prunePolicyFile, readPolicyFile, type PruneResult, type Rule } from "./policy.ts";
import { writeFileAtomic } from "./sync-policy.ts";

export type StaleRule = {
  /** Position in the raw `rules` array (0-based). */
  index: number;
  kind: "current" | "older";
  /** Removing it cannot loosen a verdict (see `builtinCopies`). */
  removable: boolean;
  reason: string;
  /** The rule as the file holds it. */
  fileRule: Rule;
  /** The built-in(s) it stands for today (same tool + action + reason; byte-identical for a current copy). */
  current: Rule[];
  /** Fields (and `argMatches` keys) where the file's text differs from the closest current built-in. Empty for a current copy. */
  differs: string[];
};

export type StaleReport = {
  path: string;
  skipped?: "no-file" | "extends-none" | "unreadable";
  rules: number;
  stale: StaleRule[];
};

const sig = (r: Rule) => JSON.stringify([r.tool, r.action, r.reason]);

function differing(file: Rule, cur: Rule): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(file), ...Object.keys(cur)]);
  for (const k of keys) {
    const a = (file as Record<string, unknown>)[k];
    const b = (cur as Record<string, unknown>)[k];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if ((k === "argMatches" || k === "fileMatches") && a && b && typeof a === "object" && typeof b === "object") {
      const ak = a as Record<string, unknown>;
      const bk = b as Record<string, unknown>;
      for (const f of new Set([...Object.keys(ak), ...Object.keys(bk)])) if (JSON.stringify(ak[f]) !== JSON.stringify(bk[f])) out.push(`${k}.${f || "*"}`);
    } else out.push(k);
  }
  return out;
}

/** Read-only. Never touches the file. */
export function staleCopies(opts: { home?: string } = {}): StaleReport {
  const path = policyPath(opts.home);
  const none: StaleReport = { path, rules: 0, stale: [] };
  if (!existsSync(path)) return { ...none, skipped: "no-file" };
  const file = readPolicyFile(path);
  if (!file) return { ...none, skipped: "unreadable" };
  if (file.extends === "none") return { ...none, rules: file.rules.length, skipped: "extends-none" };
  const raw = JSON.parse(readFileSync(path, "utf8")) as { rules: Rule[] };
  const stale: StaleRule[] = builtinCopies(raw.rules, { includeOlder: true }).map((c) => {
    const fileRule = raw.rules[c.index]!;
    const current = DEFAULT_POLICY.rules.filter((b) => (c.kind === "current" ? JSON.stringify(b) === JSON.stringify(fileRule) : b.reason !== undefined && sig(b) === sig(fileRule)));
    const closest = c.kind === "older" ? current.map((b) => ({ b, d: differing(fileRule, b) })).sort((x, y) => x.d.length - y.d.length)[0] : undefined;
    return { index: c.index, kind: c.kind, removable: c.removable, reason: c.reason, fileRule, current, differs: closest?.d ?? [] };
  });
  return { path, rules: raw.rules.length, stale };
}

export type RefreshResult = {
  path: string;
  skipped?: PruneResult["skipped"];
  rules: number;
  /** Copies that go (current + older) / copies that stay because a looser rule of the operator's follows. */
  removing: StaleRule[];
  staying: StaleRule[];
  plan?: string;
  /** `write`: how many rules were removed and where the old file went. */
  removed: number;
  backup: string | null;
  /** With `out`: the proposal file written (never the policy file). */
  proposal?: string;
  refused?: PruneResult["refused"];
};

/**
 * Dry run (default): the plan, and with `out` a proposed file beside the real one.
 * `write`: the real file, after a backup, atomically, only if `expectPlan` (when
 * given) still matches. The real file is replaced by nothing else.
 */
export function refreshPolicy(opts: { home?: string; write?: boolean; out?: string; expectPlan?: string; now?: Date } = {}): RefreshResult {
  const report = staleCopies({ home: opts.home });
  const base: RefreshResult = { path: report.path, rules: report.rules, removing: [], staying: [], removed: 0, backup: null };
  if (report.skipped) return { ...base, skipped: report.skipped };
  const removing = report.stale.filter((s) => s.removable);
  const staying = report.stale.filter((s) => !s.removable);
  // Same plan as `policy prune --include-older`, so the two commands agree on what a hash means.
  const dry = prunePolicyFile({ home: opts.home, includeOlder: true, now: opts.now });
  const common = { ...base, removing, staying, plan: dry.plan };
  if (opts.out !== undefined) {
    if (opts.out === report.path) throw new Error("--out must not be the policy file itself (use --write)");
    if (existsSync(opts.out)) throw new Error(`${opts.out} already exists; refusing to overwrite it`);
    const raw = JSON.parse(readFileSync(report.path, "utf8")) as { rules: Rule[] };
    const drop = new Set(removing.map((s) => s.index));
    raw.rules = raw.rules.filter((_, i) => !drop.has(i));
    writeFileAtomic(opts.out, JSON.stringify(raw, null, 2) + "\n");
    Object.assign(common, { proposal: opts.out });
  }
  if (!opts.write || removing.length === 0) return common;
  const r = prunePolicyFile({ home: opts.home, includeOlder: true, apply: true, expectPlan: opts.expectPlan, now: opts.now });
  if (r.refused) return { ...common, refused: r.refused };
  return { ...common, removed: r.removed, backup: r.backup };
}
