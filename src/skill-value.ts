/**
 * Did the skill actually help?
 *
 * Others ask the agent: rate this `helped | neutral | misled | stale`. That is
 * a self-report, collected from the same context that just used the thing, at
 * the moment it is least able to judge. It is better than nothing — which is
 * what everyone else has — but it is not a measurement.
 *
 * We have the ledger. What happened after a skill loaded is written down: how
 * much work followed, whether the same files got read again anyway, whether the
 * context blew up, whether the agent had to load the same skill a second time
 * because the first load did not stick.
 *
 * IMPORTANT — what this is not. These are associations, not causes. A skill
 * loaded on hard days will look worse than one loaded on easy days, and nothing
 * here controls for that. So the report presents evidence and refuses to emit a
 * verdict; calling a correlation a verdict is exactly the inflation this project
 * treats as its biggest reputational risk (R-15). The operator draws the
 * conclusion, with the numbers in front of them.
 */
import { analyze } from "./waste.ts";
import type { LedgerEvent } from "./ledger.ts";

export const SKILL_TOOL = "Skill";

export type SkillWindow = {
  /** The invocation this window follows. */
  eventId: number;
  sessionId: string;
  /** Events in the same session after the load, up to the next load or the end. */
  events: LedgerEvent[];
};

export type SkillValue = {
  skill: string;
  invocations: number;
  sessions: number;
  /** Tool calls that followed a load, across all windows. */
  workAfter: number;
  /** Repeated reads/searches after loading, as a share of analysable calls. */
  repeatRate: number | null;
  /** Analysable calls the repeat rate was computed from. Small n is not a signal. */
  analysable: number;
  /** Contexts re-summarised after a load — pure loss, and expensive. */
  compactions: number;
  /** Loaded again in the same session: the first load did not stick. */
  reloads: number;
};

export type SkillValueReport = {
  days: number | null;
  /** The operator's own repeat rate over the same period — the only fair baseline. */
  baselineRepeatRate: number | null;
  baselineAnalysable: number;
  skills: SkillValue[];
};

const skillOf = (e: LedgerEvent): string | null => {
  if (e.toolName !== SKILL_TOOL || !e.payload) return null;
  try {
    const p = JSON.parse(e.payload) as { tool_input?: { skill?: unknown } };
    const s = p.tool_input?.skill;
    return typeof s === "string" && s ? s : null;
  } catch {
    return null;
  }
};

/**
 * Repeat rate over a set of events.
 *
 * Delegates to the waste engine rather than reimplementing its rules. That is
 * not tidiness — the entire claim of this report is "this skill's window versus
 * YOUR baseline", and if the two sides were computed by different rules the
 * delta would compare apples to oranges. A second copy of the rules drifts from
 * the first the day either is edited; this cannot.
 *
 * A test asserted the two agreed. They did not — the hand-written copy was
 * wrong, and the fix is to have only one of them.
 */
export function repeatRateOf(events: LedgerEvent[]): { rate: number | null; analysable: number } {
  const r = analyze(events);
  return { rate: r.analysable > 0 ? r.redundancyRate : null, analysable: r.analysable };
}

/**
 * The events that followed each skill load.
 *
 * A window ends at the next skill load in the same session, so two skills used
 * back to back are not both credited with the same work. It does not cross
 * sessions: what happened tomorrow is not this load's doing.
 */
export function windowsFor(events: LedgerEvent[]): Map<string, SkillWindow[]> {
  const bySession = new Map<string, LedgerEvent[]>();
  for (const e of events) {
    (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);
  }

  const out = new Map<string, SkillWindow[]>();
  for (const list of bySession.values()) {
    const loads: Array<{ index: number; skill: string }> = [];
    list.forEach((e, i) => {
      const s = skillOf(e);
      if (s) loads.push({ index: i, skill: s });
    });
    loads.forEach((load, n) => {
      const end = loads[n + 1]?.index ?? list.length;
      const window: SkillWindow = {
        eventId: list[load.index]!.id,
        sessionId: list[load.index]!.sessionId,
        events: list.slice(load.index + 1, end),
      };
      (out.get(load.skill) ?? out.set(load.skill, []).get(load.skill)!).push(window);
    });
  }
  return out;
}

export function skillValue(events: LedgerEvent[], opts: { days?: number; now?: Date } = {}): SkillValueReport {
  const now = opts.now ?? new Date();
  const cutoff = opts.days != null ? now.getTime() - opts.days * 86_400_000 : null;
  const inWindow = cutoff == null ? events : events.filter((e) => Date.parse(e.ts) >= cutoff);

  const base = repeatRateOf(inWindow);
  const windows = windowsFor(inWindow);

  const skills: SkillValue[] = [];
  for (const [skill, list] of windows) {
    const after = list.flatMap((w) => w.events);
    const { rate, analysable } = repeatRateOf(after);
    const sessions = new Set(list.map((w) => w.sessionId));
    // Loaded more than once in a session means the first load did not stick.
    const perSession = new Map<string, number>();
    for (const w of list) perSession.set(w.sessionId, (perSession.get(w.sessionId) ?? 0) + 1);
    skills.push({
      skill,
      invocations: list.length,
      sessions: sessions.size,
      workAfter: after.length,
      repeatRate: rate,
      analysable,
      compactions: after.filter((e) => e.eventType === "PreCompact").length,
      reloads: [...perSession.values()].reduce((n, c) => n + Math.max(0, c - 1), 0),
    });
  }

  skills.sort((a, b) => b.invocations - a.invocations || a.skill.localeCompare(b.skill));
  return {
    days: opts.days ?? null,
    baselineRepeatRate: base.rate,
    baselineAnalysable: base.analysable,
    skills,
  };
}

/** Enough calls after a load for the repeat rate to mean anything. */
export const MIN_ANALYSABLE = 10;

export function renderSkillValue(r: SkillValueReport): string {
  const pct = (v: number | null) => (v == null ? "  —" : `${Math.round(v * 100)}%`);
  const lines: string[] = [];
  lines.push(
    `Skill value · ${r.days ? `last ${r.days} days` : "all time"} · ` +
      `your baseline repeat rate ${pct(r.baselineRepeatRate)} (${r.baselineAnalysable} calls)`,
  );
  lines.push("");
  if (!r.skills.length) {
    lines.push("  No skills invoked in this window.");
    return lines.join("\n");
  }

  for (const s of r.skills) {
    // A delta computed from four calls is noise wearing a number's clothes.
    const thin = s.analysable < MIN_ANALYSABLE;
    let delta = "";
    if (!thin && s.repeatRate != null && r.baselineRepeatRate != null) {
      const pts = Math.round((s.repeatRate - r.baselineRepeatRate) * 100);
      delta = pts === 0 ? "  same" : `  ${pts > 0 ? "↑" : "↓"}${Math.abs(pts)}pt`;
    }
    const flags = [
      s.compactions ? `${s.compactions} compaction${s.compactions > 1 ? "s" : ""}` : "",
      s.reloads ? `${s.reloads} re-load${s.reloads > 1 ? "s" : ""}` : "",
    ].filter(Boolean).join(" · ");
    lines.push(
      `  ${s.skill.padEnd(26)} ${String(s.sessions).padStart(3)} session(s) · ` +
        `${String(s.workAfter).padStart(4)} calls after · repeat ${thin ? "  —" : pct(s.repeatRate)}${delta.padEnd(8)}` +
        (flags ? `  ${flags}` : ""),
    );
    if (thin) lines.push(`  ${" ".repeat(26)}   too few analysable calls (${s.analysable}) to rate`);
  }

  lines.push("");
  lines.push("Association, not causation: this is what happened after each skill loaded,");
  lines.push("against your own baseline. A skill loaded on hard days looks worse, and");
  lines.push("nothing here controls for that. The numbers are evidence, not a verdict.");
  return lines.join("\n");
}
