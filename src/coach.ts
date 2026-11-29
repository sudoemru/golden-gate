/** Read-only suggestions derived from measurements already present in the ledger. */
import { isToolResult, type LedgerEvent } from "./ledger.ts";
import type { NoteStore } from "./notes.ts";
import type { RuleStore } from "./rules.ts";
import { continuity } from "./continuity.ts";
import { fingerprint } from "./fingerprint.ts";
import { friction } from "./friction.ts";
import { redact } from "./redact.ts";
import { skillValue, windowsFor } from "./skill-value.ts";
import { analyze } from "./waste.ts";

export type SuggestionKind = "friction" | "skill" | "rule" | "note" | "continuity" | "waste";

export type Suggestion = {
  kind: SuggestionKind;
  text: string;
  sessions: number;
  n: number;
  eventIds: number[];
  memoryId?: number;
  action?: string;
};

export type CoachTrend = {
  previousCalls: number;
  failuresPct: number | null;
  retriedPct: number | null;
  redundancyPt: number | null;
  rediscoveries: number;
};

export type CoachReport = { days: number | null; calls: number; suggestions: Suggestion[]; trend: CoachTrend | null };

export const THRESHOLDS = {
  frictionSessions: 2,
  frictionFailures: 3,
  skillMinAnalysable: 10,
  skillRepeatDelta: 0.10,
  skillReloads: 2,
  noteSameArea: 2,
  continuitySessions: 2,
  continuityRediscoveries: 3,
  wasteRedundancyRate: 0.25,
} as const;

export const COACH_LIMIT = 10;

/**
 * Shell keys too coarse to coach on.
 *
 * Friction keys a Bash call by its first program. Measured on the real ledger
 * (30 days, 17.5k calls): five of the six friction suggestions were
 * `Bash:echo`, `Bash:python3`, `Bash:for`, `Bash:cat` — compound scripts that
 * happen to start with a builtin or an interpreter, and whose "resolved by"
 * example was the next such script's first line. That is a grouping artefact,
 * not a suggestion. `Bash:ssh` and `mcp…:screenshot` in the same run were real.
 * The friction report keeps these rows; the coach declines to speak about them.
 */
export const GENERIC_PROGRAMS = new Set([
  "echo", "printf", "cat", "cd", "ls", "for", "while", "if", "set", "export", "test", "[", "true",
  "python", "python3", "node", "bash", "sh", "zsh", "env", "time", "eval",
]);

export function isGenericProgram(key: string): boolean {
  const program = key.startsWith("Bash:") ? key.slice("Bash:".length) : null;
  return program !== null && GENERIC_PROGRAMS.has(program);
}

export type CoachDeps = { events: LedgerEvent[]; ruleStore: RuleStore; noteStore: NoteStore };
export type CoachOptions = { days?: number; scope?: string; now?: Date };

const KIND_ORDER: Record<SuggestionKind, number> = {
  friction: 0,
  skill: 1,
  rule: 2,
  note: 3,
  continuity: 4,
  waste: 5,
};

const oneLine = (value: string): string => redact(value).replace(/[\r\n]+/g, " ");
const unique = (ids: number[]): number[] => [...new Set(ids)].slice(0, 6);
const pct = (value: number): number => Math.round(value * 100);

function inScope(event: LedgerEvent, scope: string | undefined): boolean {
  if (!scope) return true;
  const root = scope.replace(/\/+$/, "");
  return event.cwd === root || event.cwd?.startsWith(`${root}/`) === true;
}

function tokens(value: number): string {
  if (value < 1000) return String(value);
  return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
}

export function coach(deps: CoachDeps, opts: CoachOptions = {}): CoachReport {
  const now = opts.now ?? new Date();
  const cutoff = opts.days == null ? null : now.getTime() - opts.days * 86_400_000;
  const events = deps.events.filter((event) =>
    inScope(event, opts.scope) && (cutoff == null || Date.parse(event.ts) >= cutoff)
  );
  const byId = new Map(events.map((event) => [event.id, event]));
  const suggestions: Suggestion[] = [];

  const frictionReport = friction(events);
  for (const item of frictionReport.items) {
    if (item.sessions < THRESHOLDS.frictionSessions || item.failures < THRESHOLDS.frictionFailures) continue;
    if (isGenericProgram(item.key)) continue;
    const resolved = item.resolvedBy;
    const eventIds = resolved
      ? unique([...item.eventIds.slice(0, 5), resolved.eventId])
      : unique(item.eventIds);
    suggestions.push({
      kind: "friction",
      text: oneLine(
        `\`${item.key}\` failed ${item.failures}× in ${item.sessions} sessions` +
          (resolved ? ` — resolved once by: ${resolved.example}` : ""),
      ),
      sessions: item.sessions,
      n: item.failures,
      eventIds,
    });
  }

  const skillReport = skillValue(events);
  const skillWindows = windowsFor(events);
  for (const item of skillReport.skills) {
    const windows = skillWindows.get(item.skill) ?? [];
    const eventIds = unique(windows.map((window) => window.eventId));
    const baseline = skillReport.baselineRepeatRate;
    if (
      item.analysable >= THRESHOLDS.skillMinAnalysable && item.repeatRate != null && baseline != null &&
      item.repeatRate - baseline + Number.EPSILON >= THRESHOLDS.skillRepeatDelta
    ) {
      suggestions.push({
        kind: "skill",
        text: oneLine(
          `\`${item.skill}\`: repeats after load ~${pct(item.repeatRate)}% vs baseline ~${pct(baseline)}% ` +
            `(n=${item.analysable}) — misled?`,
        ),
        sessions: item.sessions,
        n: item.analysable,
        eventIds,
      });
    }

    if (item.reloads >= THRESHOLDS.skillReloads) {
      const perSession = new Map<string, number>();
      for (const window of windows) {
        perSession.set(window.sessionId, (perSession.get(window.sessionId) ?? 0) + 1);
      }
      const repeatedSessions = [...perSession.values()].filter((count) => count > 1);
      const maxLoads = Math.max(0, ...repeatedSessions);
      suggestions.push({
        kind: "skill",
        text: oneLine(`\`${item.skill}\`: loaded ${maxLoads}× in one session — did it fail to stick?`),
        sessions: repeatedSessions.length,
        n: item.reloads,
        eventIds,
      });
    }
  }

  for (const candidate of deps.ruleStore.candidates(opts.scope)) {
    const id = candidate.memory.id;
    suggestions.push({
      kind: "rule",
      text: oneLine(`fact m#${id} seen in ${candidate.sessions} sessions — promote? \`opengate rule promote ${id}\``),
      sessions: candidate.sessions,
      n: candidate.sessions,
      eventIds: [],
      memoryId: id,
      action: `opengate rule promote ${id}`,
    });
  }

  const noteGroups = new Map<string, ReturnType<NoteStore["all"]>>();
  for (const note of deps.noteStore.surfaced(10_000)) {
    if (note.kind !== "friction" || !note.area) continue;
    if (cutoff != null && Date.parse(note.createdAt) < cutoff) continue;
    if (opts.scope && !note.sourceEventIds.some((id) => {
      const event = byId.get(id);
      return event ? inScope(event, opts.scope) : false;
    })) continue;
    (noteGroups.get(note.area) ?? noteGroups.set(note.area, []).get(note.area)!).push(note);
  }
  for (const [area, notes] of noteGroups) {
    if (notes.length < THRESHOLDS.noteSameArea) continue;
    suggestions.push({
      kind: "note",
      text: oneLine(`${notes.length} friction notes in area \`${area}\` — read: \`opengate notes friction\``),
      sessions: new Set(notes.map((note) => note.sessionId)).size,
      n: notes.length,
      eventIds: unique(notes.flatMap((note) => note.sourceEventIds)),
      action: "opengate notes friction",
    });
  }

  const continuityReport = continuity(events);
  for (const item of continuityReport.items) {
    if (
      item.sessions < THRESHOLDS.continuitySessions ||
      item.rediscoveries < THRESHOLDS.continuityRediscoveries
    ) continue;
    const eventIds = unique(events.filter((event) => {
      const fp = fingerprint(event.toolName, event.payload);
      return fp?.kind === "read" && (fp.target ?? fp.key) === item.target;
    }).map((event) => event.id));
    suggestions.push({
      kind: "continuity",
      text: oneLine(
        `\`${item.target}\` re-read in ${item.sessions} sessions (~${tokens(item.estTokens)} tokens) — ` +
          "`opengate context` / recall first",
      ),
      sessions: item.sessions,
      n: item.rediscoveries,
      eventIds,
      action: "opengate context",
    });
  }

  const wasteReport = analyze(events);
  if (wasteReport.redundancyRate >= THRESHOLDS.wasteRedundancyRate) {
    const keys = new Set(wasteReport.items.map((item) => item.key));
    const evidence = events.filter((event) => {
      const fp = fingerprint(event.toolName, event.payload);
      return fp != null && keys.has(fp.key);
    });
    suggestions.push({
      kind: "waste",
      text: oneLine(
        `repeat rate ~${pct(wasteReport.redundancyRate)}% across ${wasteReport.analysable} analysable calls ` +
          `(${wasteReport.redundantCalls} repeats) — \`opengate waste\``,
      ),
      sessions: new Set(evidence.map((event) => event.sessionId)).size,
      n: wasteReport.redundantCalls,
      eventIds: unique(evidence.map((event) => event.id)),
      action: "opengate waste",
    });
  }

  const receipted = suggestions.filter((suggestion) =>
    suggestion.eventIds.length > 0 || suggestion.memoryId != null
  );
  receipted.sort((a, b) =>
    b.sessions - a.sessions || b.n - a.n || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    a.text.localeCompare(b.text)
  );

  let trend: CoachTrend | null = null;
  if (opts.days != null && opts.days > 0 && cutoff != null) {
    const previousStart = cutoff - opts.days * 86_400_000;
    const previous = deps.events.filter((event) => {
      const at = Date.parse(event.ts);
      return inScope(event, opts.scope) && at >= previousStart && at < cutoff;
    });
    const previousCalls = previous.filter(isToolResult).length;
    if (previousCalls >= 100) {
      const currentFriction = friction(events);
      const previousFriction = friction(previous);
      const currentWaste = analyze(events);
      const previousWaste = analyze(previous);
      const currentRediscoveries = continuityReport.items.reduce((sum, item) => sum + item.rediscoveries, 0);
      const previousRediscoveries = continuity(previous).items.reduce((sum, item) => sum + item.rediscoveries, 0);
      trend = {
        previousCalls,
        failuresPct: previousFriction.failures > 0
          ? Math.round(((currentFriction.failures - previousFriction.failures) / previousFriction.failures) * 100)
          : null,
        retriedPct: previousFriction.retried > 0
          ? Math.round(((currentFriction.retried - previousFriction.retried) / previousFriction.retried) * 100)
          : null,
        redundancyPt: currentWaste.analysable > 0 && previousWaste.analysable > 0
          ? Math.round((currentWaste.redundancyRate - previousWaste.redundancyRate) * 100)
          : null,
        rediscoveries: currentRediscoveries - previousRediscoveries,
      };
    }
  }

  return {
    days: opts.days ?? null,
    calls: events.filter(isToolResult).length,
    suggestions: receipted.slice(0, COACH_LIMIT),
    trend,
  };
}

const count = (value: number): string => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

function receipts(suggestion: Suggestion): string {
  if (!suggestion.eventIds.length) return "";
  if (suggestion.kind === "friction" && suggestion.text.includes("resolved once by:")) {
    const failures = suggestion.eventIds.slice(0, -1).map((id) => `#${id}`).join(" ");
    return ` [${failures} → #${suggestion.eventIds.at(-1)}]`;
  }
  return ` [${suggestion.eventIds.map((id) => `#${id}`).join(" ")}]`;
}

export function renderCoach(report: CoachReport): string {
  const period = report.days == null ? "all time" : `last ${report.days} days`;
  const lines = [
    oneLine(`# opengate coach — ${period} · ${count(report.calls)} calls · ${report.suggestions.length} suggestions`),
  ];
  if (report.trend && report.days != null) {
    const signed = (value: number): string => value < 0 ? `−${Math.abs(value)}` : `+${value}`;
    const parts = [
      report.trend.failuresPct == null ? null : `failures ${signed(report.trend.failuresPct)}%`,
      report.trend.retriedPct == null ? null : `retried ${signed(report.trend.retriedPct)}%`,
      report.trend.redundancyPt == null ? null : `redundancy ${signed(report.trend.redundancyPt)}pt`,
      `rediscoveries ${signed(report.trend.rediscoveries)}`,
    ].filter((part): part is string => part !== null);
    lines.push(oneLine(`vs previous ${report.days}d: ${parts.join(" · ")}`));
  }
  if (!report.suggestions.length) {
    lines.push("nothing above threshold — that is a finding, not an error");
    return lines.map(oneLine).join("\n");
  }
  report.suggestions.forEach((suggestion, index) => {
    lines.push(oneLine(`${index + 1}. [${suggestion.kind}] ${suggestion.text}${receipts(suggestion)}`));
  });
  lines.push("Every line above has receipts; nothing here is inferred without one.");
  return lines.join("\n");
}
