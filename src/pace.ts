/**
 * Limit-aware pacing (`pace`, docs/pace.md): spread what is left of a plan's rate-limit window evenly until it resets.
 *
 * This file is the PURE half: config parsing, timezone arithmetic, the weighted-hours integral and the planner. Nothing here
 * reads a file, a clock or the environment; `now` and the snapshots are arguments. Data sources live in pace-data.ts, the
 * documented ways a recommendation reaches a new session in pace-apply.ts, the CLI and the SessionStart tick in pace-cmd.ts.
 *
 * What is measured and what is not:
 *   measured   used%, reset time (from a tool's own rate-limit snapshot or typed in by the operator), the burn between snapshots.
 *   estimated  what an effort level costs relative to another (`effortCost`), and therefore every projection "at effort X";
 *              the assumption that the recent burn was produced at the effort pace last recommended (or the baseline).
 * The planner is continuous in used% and in time left: its only thresholds are ratios the operator can change (`band`,
 * `hysteresis`), never a used% or a number of days.
 */

export const PROVIDERS = ["claude", "codex"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** The effort levels each tool documents. Codex has no `max`. */
export const PROVIDER_EFFORTS: Record<Provider, readonly Effort[]> = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
};

export type Mode = "conserve" | "balanced" | "push";
export type SnapshotSource = "codex-log" | "claude-statusline" | "manual";

export type WindowUse = { usedPct: number; resetAt: number | null };
/** One reading of a provider's limits. Times are epoch milliseconds. */
export type Snapshot = {
  ts: number;
  provider: Provider;
  source: SnapshotSource;
  weekly: WindowUse | null;
  fiveHour: WindowUse | null;
};

export type ResetSchedule = { weekday: number; hour: number; minute: number; tz: string };
/** Hours that count fully; everything else counts `offWeight`. `fromMin > toMin` wraps past midnight. */
export type WorkWeights = { days: number[]; fromMin: number; toMin: number; offWeight: number; tz: string };

export type ProviderConfig = {
  /** null = take the reset time from the data. */
  reset: ResetSchedule | null;
  windowHours: number;
  fiveHour: boolean;
  targetPct: number;
  reservePct: number;
  work: WorkWeights | null;
  /** Never recommended below this. Default `medium`; only the operator's own `minEffort` goes lower. */
  minEffort: Effort;
  /** Never recommended above this. Unset by the operator = the highest level the tool supports (`maxEffortSet` false). */
  maxEffort: Effort;
  /** true only when the operator wrote a valid `maxEffort`: then it is a hard cap. */
  maxEffortSet: boolean;
  /** The effort assumed to have produced the burn when pace has not recommended one yet. */
  baseline: Effort;
  /** Relative cost of a level (an ESTIMATE; `medium` = 1). */
  effortCost: Record<Effort, number>;
  models: Partial<Record<Mode, string>>;
  staleHours: number;
  manualStaleHours: number;
  lookbackHours: number;
  band: number;
  hysteresis: number;
  /** false = advise only for this provider. */
  apply: boolean;
};

export type PaceConfig = { enabled: boolean; tz: string; providers: Record<Provider, ProviderConfig>; problems: string[] };

export const DEFAULT_EFFORT_COST: Record<Effort, number> = { low: 0.5, medium: 1, high: 1.5, xhigh: 2.2, max: 3 };

const DAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  // Turkish, as the operator writes them.
  paz: 0, pzt: 1, sal: 2, car: 3, "çar": 3, per: 4, cum: 5, cmt: 6,
};
export const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function dayIndex(word: string): number | null {
  const w = word.toLowerCase();
  if (w in DAY_NAMES) return DAY_NAMES[w]!;
  // "tuesday", "pazartesi": the longest known prefix wins ("pazartesi" is pzt, not paz).
  if (w.startsWith("pazartesi")) return 1;
  if (w.startsWith("cumartesi")) return 6;
  const three = w.slice(0, 3);
  return three in DAY_NAMES ? DAY_NAMES[three]! : null;
}

export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

/** `"tue 03:00"` (English or Turkish day name) → a weekly schedule in `tz`. */
export function parseSchedule(text: string, tz: string): ResetSchedule | null {
  const m = /^\s*([\p{L}]+)\s+(\d{1,2})[:.](\d{2})\s*$/u.exec(text);
  if (!m) return null;
  const weekday = dayIndex(m[1]!);
  const hour = Number(m[2]);
  const minute = Number(m[3]);
  if (weekday === null || hour > 23 || minute > 59) return null;
  return { weekday, hour, minute, tz };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    formatters.set(tz, f);
  }
  return f;
}

export type LocalParts = { year: number; month: number; day: number; weekday: number; hour: number; minute: number };

/** The wall-clock reading of instant `t` in `tz`. */
export function localParts(t: number, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(t))) out[p.type] = p.value;
  return {
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    weekday: DAY_LABELS.indexOf(out.weekday ?? ""), hour: Number(out.hour) % 24, minute: Number(out.minute),
  };
}

function offsetMs(t: number, tz: string): number {
  const p = localParts(t, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(t / 60_000) * 60_000;
}

/** The instant at which the wall clock in `tz` reads the given local time (two-pass, so a DST change the same day is right). */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMs(guess, tz);
  const second = guess - offsetMs(first, tz);
  return second;
}

/** The first instant strictly after `now` at which the schedule's weekday and time occur. */
export function nextReset(now: number, s: ResetSchedule): number {
  const p = localParts(now, s.tz);
  for (let k = 0; k <= 8; k++) {
    const date = new Date(Date.UTC(p.year, p.month - 1, p.day + k));
    if (date.getUTCDay() !== s.weekday) continue;
    const t = zonedToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), s.hour, s.minute, s.tz);
    if (t > now) return t;
  }
  return now + 7 * 86_400_000; // unreachable for a valid schedule; never an answer in the past
}

const QUARTER = 900_000;
const HOUR = 3_600_000;

function weightAt(t: number, w: WorkWeights): number {
  const p = localParts(t, w.tz);
  const m = p.hour * 60 + p.minute;
  const inHours = w.fromMin === w.toMin ? true : w.fromMin < w.toMin ? m >= w.fromMin && m < w.toMin : m >= w.fromMin || m < w.toMin;
  return w.days.includes(p.weekday) && inHours ? 1 : w.offWeight;
}

/**
 * Hours between two instants, each counted by its weight (1 inside working hours, `offWeight` outside). Without weights this
 * is plain hours. Integrated in quarter-hour steps on epoch quarter boundaries, which every time-zone offset in use falls on.
 */
export function weightedHours(from: number, to: number, work: WorkWeights | null): number {
  if (!(to > from)) return 0;
  if (!work) return (to - from) / HOUR;
  let sum = 0;
  let t = from;
  while (t < to) {
    const next = Math.min(to, Math.floor(t / QUARTER) * QUARTER + QUARTER);
    sum += ((next - t) / HOUR) * weightAt(t, work);
    t = next;
  }
  return sum;
}

/** The instant by which `hours` weighted hours have passed after `from` (never later than `limit`). */
function afterWeightedHours(from: number, hours: number, limit: number, work: WorkWeights | null): number {
  if (!work) return Math.min(limit, from + hours * HOUR);
  let left = hours;
  let t = from;
  while (t < limit) {
    const next = Math.min(limit, Math.floor(t / QUARTER) * QUARTER + QUARTER);
    const w = weightAt(t, work);
    const got = ((next - t) / HOUR) * w;
    if (got >= left) return t + (left / w) * HOUR;
    left -= got;
    t = next;
  }
  return limit;
}

// ───────────────────────────── config ─────────────────────────────

/** The highest level the tool documents (Claude Code `max`, Codex `xhigh`). */
export function topEffort(provider: Provider): Effort {
  const levels = PROVIDER_EFFORTS[provider];
  return levels[levels.length - 1]!;
}

function defaults(provider: Provider, tz: string): ProviderConfig {
  return {
    reset: null, windowHours: 168, fiveHour: true, targetPct: 95, reservePct: 3, work: null,
    minEffort: "medium", maxEffort: topEffort(provider), maxEffortSet: false, baseline: provider === "claude" ? "high" : "medium",
    effortCost: { ...DEFAULT_EFFORT_COST },
    models: provider === "claude" ? { conserve: "sonnet", balanced: "opus", push: "opus" } : {},
    staleHours: 6, manualStaleHours: 24, lookbackHours: 24, band: 0.15, hysteresis: 0.05, apply: true,
  };
}

function num(v: unknown, lo: number, hi: number): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null;
}

function parseHours(text: unknown): { fromMin: number; toMin: number } | null {
  if (typeof text !== "string") return null;
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!m) return null;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  if (from > 1440 || to > 1440 || Number(m[2]) > 59 || Number(m[4]) > 59) return null;
  return { fromMin: from % 1440, toMin: to % 1440 };
}

function parseWork(raw: unknown, tz: string, where: string, problems: string[]): WorkWeights | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object") { problems.push(`${where}: not an object, ignored`); return null; }
  const r = raw as { days?: unknown; hours?: unknown; offWeight?: unknown };
  let days = [0, 1, 2, 3, 4, 5, 6];
  if (r.days !== undefined) {
    const got = Array.isArray(r.days) ? r.days.map((d) => (typeof d === "string" ? dayIndex(d) : null)) : [null];
    if (got.length && got.every((d) => d !== null)) days = got as number[];
    else problems.push(`${where}.days: expected day names like ["mon","tue"], every day counts`);
  }
  let hours = { fromMin: 0, toMin: 0 };
  if (r.hours !== undefined) {
    const got = parseHours(r.hours);
    if (got) hours = got; else problems.push(`${where}.hours: expected "09:00-24:00", the whole day counts`);
  }
  let offWeight = 0.25;
  if (r.offWeight !== undefined) {
    // Never 0: a window whose remaining hours all weigh nothing would have no rate at all.
    const got = num(r.offWeight, 0.05, 1);
    if (got !== null) offWeight = got; else problems.push(`${where}.offWeight: expected 0.05–1, using 0.25`);
  }
  return { days, ...hours, offWeight, tz };
}

function effortOf(v: unknown, provider: Provider): Effort | null {
  return typeof v === "string" && (PROVIDER_EFFORTS[provider] as readonly string[]).includes(v) ? (v as Effort) : null;
}

/** The home policy's `pace` block. Anything malformed keeps its default and is named in `problems`; nothing throws. */
export function paceConfig(policy: unknown, systemTz = "UTC"): PaceConfig {
  const problems: string[] = [];
  const raw = (policy && typeof policy === "object" ? (policy as { pace?: unknown }).pace : undefined) as Record<string, unknown> | undefined;
  const block = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  if (raw !== undefined && block !== raw) problems.push("pace: not an object, ignored");
  let tz = validTimeZone(systemTz) ? systemTz : "UTC";
  if (block.timezone !== undefined) {
    if (validTimeZone(block.timezone)) tz = block.timezone; else problems.push(`pace.timezone: unknown time zone, using ${tz}`);
  }
  const sharedWork = parseWork(block.work, tz, "pace.work", problems);
  const providers = {} as Record<Provider, ProviderConfig>;
  for (const provider of PROVIDERS) {
    const c = defaults(provider, tz);
    c.work = sharedWork;
    const p = block[provider];
    if (p !== undefined && (typeof p !== "object" || p === null || Array.isArray(p))) problems.push(`pace.${provider}: not an object, ignored`);
    const r = (p && typeof p === "object" && !Array.isArray(p) ? p : {}) as Record<string, unknown>;
    const at = `pace.${provider}`;
    if (r.reset !== undefined && r.reset !== "auto") {
      const s = typeof r.reset === "string" ? parseSchedule(r.reset, tz) : null;
      if (s) c.reset = s; else problems.push(`${at}.reset: expected "auto" or e.g. "tue 03:00", using auto`);
    }
    if (r.work !== undefined) c.work = parseWork(r.work, tz, `${at}.work`, problems);
    if (r.fiveHour !== undefined) { if (typeof r.fiveHour === "boolean") c.fiveHour = r.fiveHour; else problems.push(`${at}.fiveHour: expected true or false`); }
    if (r.apply !== undefined) { if (typeof r.apply === "boolean") c.apply = r.apply; else problems.push(`${at}.apply: expected true or false`); }
    const numeric: Array<[keyof ProviderConfig & string, string, number, number]> = [
      ["targetPct", "target", 1, 100], ["reservePct", "reserve", 0, 50], ["windowHours", "windowHours", 1, 24 * 62],
      ["staleHours", "staleHours", 0.1, 24 * 14], ["manualStaleHours", "manualStaleHours", 0.1, 24 * 14],
      ["lookbackHours", "lookbackHours", 1, 24 * 14], ["band", "band", 0.01, 0.9], ["hysteresis", "hysteresis", 0, 0.5],
    ];
    for (const [key, name, lo, hi] of numeric) {
      if (r[name] === undefined) continue;
      const got = num(r[name], lo, hi);
      if (got !== null) (c as unknown as Record<string, number>)[key] = got; else problems.push(`${at}.${name}: expected ${lo}–${hi}, using ${String(c[key])}`);
    }
    let minSet = false;
    for (const key of ["minEffort", "maxEffort", "baseline"] as const) {
      if (r[key] === undefined) continue;
      const got = effortOf(r[key], provider);
      if (got) { c[key] = got; if (key === "maxEffort") c.maxEffortSet = true; if (key === "minEffort") minSet = true; }
      else problems.push(`${at}.${key}: expected one of ${PROVIDER_EFFORTS[provider].join(", ")}, using ${c[key]}`);
    }
    const levels = PROVIDER_EFFORTS[provider];
    if (levels.indexOf(c.minEffort) > levels.indexOf(c.maxEffort)) {
      // The operator's maxEffort is a hard cap: it wins over the default minimum, and over a minimum they wrote themselves.
      if (minSet) problems.push(`${at}: minEffort is above maxEffort, using ${c.maxEffort} for both`);
      c.minEffort = c.maxEffort;
    }
    if (r.effortCost !== undefined) {
      const e = r.effortCost as Record<string, unknown>;
      const next = { ...c.effortCost };
      let ok = !!e && typeof e === "object";
      if (ok) for (const [k, v] of Object.entries(e)) { const got = num(v, 0.01, 100); if ((EFFORTS as readonly string[]).includes(k) && got !== null) next[k as Effort] = got; else ok = false; }
      // A higher level that costs less than a lower one would make "more budget → more effort" false.
      if (ok) for (let i = 1; i < EFFORTS.length; i++) if (next[EFFORTS[i]!] < next[EFFORTS[i - 1]!]) ok = false;
      if (ok) c.effortCost = next; else problems.push(`${at}.effortCost: expected rising numbers per level, using the defaults`);
    }
    if (r.models !== undefined) {
      const m = r.models as Record<string, unknown>;
      const next: Partial<Record<Mode, string>> = {};
      let ok = !!m && typeof m === "object";
      // A model name reaches a shell file and a command line: letters, digits and . _ : / [ ] - only.
      if (ok) for (const [k, v] of Object.entries(m)) { if ((k === "conserve" || k === "balanced" || k === "push") && typeof v === "string" && /^[A-Za-z0-9._:/[\]-]{1,80}$/.test(v)) next[k] = v; else ok = false; }
      if (ok) c.models = next; else problems.push(`${at}.models: expected {"conserve"|"balanced"|"push": "<model>"}, using the defaults`);
    }
    providers[provider] = c;
  }
  if (block.enabled !== undefined && typeof block.enabled !== "boolean") problems.push("pace.enabled: expected true or false, pace stays off");
  return { enabled: block.enabled === true, tz, providers, problems };
}

// ───────────────────────────── planner ─────────────────────────────

export type PlanStatus = "ok" | "no-data" | "stale" | "clock" | "reset-passed" | "no-reset";

export type Plan = {
  provider: Provider;
  status: PlanStatus;
  /** One sentence a person can act on. */
  reason: string;
  source: SnapshotSource | null;
  measuredAt: number | null;
  usedPct: number | null;
  resetAt: number | null;
  resetFrom: "data" | "schedule" | null;
  hoursLeft: number | null;
  weightedHoursLeft: number | null;
  targetPct: number;
  ceilingPct: number;
  /** Percentage points still to spend to land on the target. */
  remainingPct: number | null;
  /** Budget per remaining weighted hour (points/hour). */
  allowedRate: number | null;
  /** Points/hour that would use exactly the target over the whole window. */
  evenRate: number | null;
  /** Measured points per weighted hour over the lookback; null when the snapshots cannot say. */
  burnRate: number | null;
  /** burn = the rate measured since the effort last changed · carried = the last measured rate, kept while the new one is not measurable · schedule = no measurement, an even week assumed. */
  basis: "burn" | "carried" | "schedule" | null;
  /** Points per weighted hour that one unit of effort cost (`medium` = 1) is taken to burn (ESTIMATE). */
  unitBurn: number | null;
  /** How many times the cost of `medium` the remaining budget affords (ESTIMATE: rests on effortCost). */
  affordable: number | null;
  /** affordable ÷ cost(baseline): above 1 there is room to spend more than usual, below 1 less. */
  ratio: number | null;
  mode: Mode | null;
  effort: Effort | null;
  model: string | null;
  projection: {
    /** Where the window ends if the planned rate is held: the continuous plan, before rounding to an effort level. */
    planned: number;
    /** ESTIMATE: where it ends at the effort assumed to be in use now. */
    atCurrent: number;
    /** ESTIMATE: where it ends at the recommended effort. */
    atRecommended: number;
    /** ESTIMATE: when the ceiling is reached at the recommended effort, if that is before the reset. */
    exhaustsAt: number | null;
  } | null;
  fiveHour: { usedPct: number; resetAt: number | null; exhausted: boolean; capped: boolean } | null;
  /** Turkish, set when the budget cannot sustain even the lowest allowed effort: `tavana 21.12 14:00 varılır` (ESTIMATE). pace stays at that effort. */
  warning: string | null;
};

export type PlanInput = {
  provider: Provider;
  config: ProviderConfig;
  now: number;
  /** Time zone for the dates in `warning` (default UTC). */
  tz?: string;
  /** Any order, any provider; the planner takes its own. */
  snapshots: Snapshot[];
  /** What pace recommended last (hysteresis, and the effort the recent burn is attributed to). */
  prev?: {
    mode: Mode;
    effort: Effort;
    /** When that effort took over (epoch ms): only the burn since then is attributed to it. */
    since?: number;
    /** The last measured cost-normalised burn, used while the burn at the new effort is not measurable yet. */
    unitBurn?: number;
  } | null;
};

const CLOCK_SKEW_MS = 5 * 60_000;
const MIN_BURN_SPAN_MS = HOUR;
/** The tools report whole or near-whole percents: a smaller rise between two snapshots is not a rate. */
const MIN_BURN_POINTS = 1;
const SAME_WINDOW_MS = 2 * HOUR;

function empty(input: PlanInput, status: PlanStatus, reason: string, extra: Partial<Plan> = {}): Plan {
  const ceilingPct = 100 - input.config.reservePct;
  return {
    provider: input.provider, status, reason, source: null, measuredAt: null, usedPct: null, resetAt: null, resetFrom: null,
    hoursLeft: null, weightedHoursLeft: null, targetPct: Math.min(input.config.targetPct, ceilingPct), ceilingPct, remainingPct: null,
    allowedRate: null, evenRate: null, burnRate: null, basis: null, unitBurn: null, affordable: null, ratio: null, mode: null, effort: null, model: null,
    projection: null, fiveHour: null, warning: null, ...extra,
  };
}

function hoursText(h: number): string {
  if (h >= 48) return `${(h / 24).toFixed(1)}d`;
  if (h >= 1) return `${h.toFixed(1)}h`;
  return `${Math.max(1, Math.round(h * 60))}m`;
}

function levelsFor(input: PlanInput): Effort[] {
  const all = PROVIDER_EFFORTS[input.provider];
  return all.slice(all.indexOf(input.config.minEffort), all.indexOf(input.config.maxEffort) + 1);
}

function pickMode(ratio: number, prev: Mode | null | undefined, band: number, hysteresis: number): Mode {
  const lo = 1 - band;
  const hi = 1 + band;
  // Leaving a mode takes a little more than entering it did, so a ratio sitting on a boundary does not flap.
  if (prev === "conserve") return ratio < lo + hysteresis ? "conserve" : ratio > hi ? "push" : "balanced";
  if (prev === "push") return ratio > hi - hysteresis ? "push" : ratio < lo ? "conserve" : "balanced";
  return ratio < lo ? "conserve" : ratio > hi ? "push" : "balanced";
}

/**
 * The plan for one provider. Pure: same input, same plan.
 *
 * rate the window can still afford   allowedRate = (target − used) ÷ weighted hours to the reset
 * what a unit of effort costs        unitBurn    = measured burn ÷ cost(effort in use), or, with no usable burn,
 *                                                  evenRate ÷ cost(baseline) ("at your usual effort you use the window evenly")
 * affordable effort                  affordable  = allowedRate ÷ unitBurn
 * The recommended effort is the highest allowed level whose cost fits `affordable`; the mode says whether that is less than,
 * about, or more than the baseline. Allowed levels = minEffort (default medium) … maxEffort (the operator's cap, or, when they
 * set none, the tool's top level). When even the minimum does not fit, the effort stays at the minimum and `warning` says when
 * the ceiling is reached: pace never goes below minEffort on its own.
 */
export function plan(input: PlanInput): Plan {
  const { config: c, now, provider } = input;
  const mine = input.snapshots.filter((s) => s.provider === provider && s.weekly && Number.isFinite(s.weekly.usedPct) && Number.isFinite(s.ts));
  if (!mine.length) return empty(input, "no-data", `no ${provider} usage on record yet`);
  const latest = mine.reduce((a, b) => (b.ts > a.ts ? b : a));
  const known = { source: latest.source, measuredAt: latest.ts, usedPct: clampPct(latest.weekly!.usedPct) };
  if (latest.ts > now + CLOCK_SKEW_MS) return empty(input, "clock", "the newest reading is dated in the future — check this machine's clock", known);
  const ageH = (now - latest.ts) / HOUR;
  const staleAfter = latest.source === "manual" ? c.manualStaleHours : c.staleHours;
  if (ageH > staleAfter) return empty(input, "stale", `the newest reading is ${hoursText(ageH)} old (limit ${hoursText(staleAfter)}) — no recommendation from old numbers`, known);

  let resetAt: number | null = null;
  let resetFrom: "data" | "schedule" | null = null;
  if (latest.weekly!.resetAt !== null && Number.isFinite(latest.weekly!.resetAt)) { resetAt = latest.weekly!.resetAt; resetFrom = "data"; }
  else if (c.reset) { resetAt = nextReset(now, c.reset); resetFrom = "schedule"; }
  if (resetAt === null) return empty(input, "no-reset", `no reset time: the reading carries none and pace.${provider}.reset is "auto"`, known);
  const windowMs = c.windowHours * HOUR;
  const windowStart = resetAt - windowMs;
  if (resetAt <= now || latest.ts < windowStart) {
    return empty(input, "reset-passed", "the window has reset since the newest reading — usage in the new window is not known yet", { ...known, resetAt, resetFrom });
  }

  const used = known.usedPct;
  const ceiling = 100 - c.reservePct;
  const target = Math.min(c.targetPct, ceiling);
  const hoursLeft = (resetAt - now) / HOUR;
  const weightedLeft = weightedHours(now, resetAt, c.work);
  const weightedWindow = weightedHours(windowStart, resetAt, c.work);
  const evenRate = target / weightedWindow;
  const remaining = Math.max(0, target - used);
  const allowedRate = remaining / weightedLeft;

  // The burn between the oldest reading inside the lookback (same window) and the newest. Only readings taken since the
  // effort last changed count: a burn produced at another effort cannot be attributed to the one in use now.
  let burnRate: number | null = null;
  let burnPoints = 0;
  const since = Math.max(latest.ts - c.lookbackHours * HOUR, input.prev?.since ?? -Infinity);
  const sameWindow = mine.filter((s) => s.ts >= Math.max(since, windowStart) && s.ts < latest.ts
    && (s.weekly!.resetAt === null || resetFrom !== "data" || Math.abs(s.weekly!.resetAt - resetAt!) <= SAME_WINDOW_MS));
  if (sameWindow.length) {
    const oldest = sameWindow.reduce((a, b) => (b.ts < a.ts ? b : a));
    const points = used - clampPct(oldest.weekly!.usedPct);
    const span = weightedHours(oldest.ts, latest.ts, c.work);
    if (latest.ts - oldest.ts >= MIN_BURN_SPAN_MS && span > 0 && points >= 0) { burnRate = points / span; burnPoints = points; }
  }

  const cost = c.effortCost;
  const inUse = input.prev?.effort ?? c.baseline;
  const usable = burnRate !== null && burnPoints >= MIN_BURN_POINTS;
  const carried = !usable && typeof input.prev?.unitBurn === "number" && Number.isFinite(input.prev.unitBurn) && input.prev.unitBurn > 0;
  const basis: Plan["basis"] = usable ? "burn" : carried ? "carried" : "schedule";
  const unitBurn = usable ? burnRate! / cost[inUse] : carried ? input.prev!.unitBurn! : evenRate / cost[c.baseline];
  let affordable = allowedRate / unitBurn;

  // The short window caps the weekly answer: it can only lower it.
  let five: Plan["fiveHour"] = null;
  if (c.fiveHour) {
    const withFive = mine.filter((s) => s.fiveHour && Number.isFinite(s.fiveHour.usedPct) && s.ts <= now + CLOCK_SKEW_MS);
    const f = withFive.length ? withFive.reduce((a, b) => (b.ts > a.ts ? b : a)) : null;
    if (f && (now - f.ts) / HOUR <= staleAfter && (f.fiveHour!.resetAt === null || f.fiveHour!.resetAt > now)) {
      const used5 = clampPct(f.fiveHour!.usedPct);
      const reset5 = f.fiveHour!.resetAt;
      five = { usedPct: used5, resetAt: reset5, exhausted: used5 >= ceiling, capped: false };
      if (!five.exhausted && reset5 !== null) {
        const earlier = withFive.filter((s) => s.ts < f.ts && s.fiveHour!.resetAt !== null && Math.abs(s.fiveHour!.resetAt - reset5) <= 10 * 60_000);
        if (earlier.length) {
          const first = earlier.reduce((a, b) => (b.ts < a.ts ? b : a));
          const points = used5 - clampPct(first.fiveHour!.usedPct);
          const spanH = (f.ts - first.ts) / HOUR;
          if (spanH >= 1 / 6 && points >= MIN_BURN_POINTS) {
            const afford5 = ((ceiling - used5) / ((reset5 - now) / HOUR)) / ((points / spanH) / cost[inUse]);
            if (afford5 < affordable) { affordable = afford5; five.capped = true; }
          }
        }
      }
    }
  }

  const levels = levelsFor(input);
  const at = (e: Effort): number => Math.min(100, used + unitBurn * cost[e] * weightedLeft);
  let effort = levels[0]!;
  for (const e of levels) if (cost[e] <= affordable) effort = e;
  const prevEffort = input.prev?.effort;
  if (prevEffort && levels.includes(prevEffort) && prevEffort !== effort) {
    const i = levels.indexOf(prevEffort);
    const above = levels[i + 1];
    // Up only once the next level fits with room to spare; down at once when holding would cross the ceiling.
    if (levels.indexOf(effort) > i) { if (above && affordable < cost[above] * (1 + c.hysteresis)) effort = prevEffort; }
    else if (affordable >= cost[prevEffort] * (1 - c.hysteresis) && at(prevEffort) <= ceiling) effort = prevEffort;
  }
  const ratio = affordable / cost[c.baseline];
  let mode = pickMode(ratio, input.prev?.mode, c.band, c.hysteresis);
  if (five?.exhausted) { effort = levels[0]!; mode = "conserve"; }

  const atRecommended = at(effort);
  let exhaustsAt: number | null = null;
  if (atRecommended > ceiling && used < ceiling) exhaustsAt = afterWeightedHours(now, (ceiling - used) / (unitBurn * cost[effort]), resetAt, c.work);
  const projection = { planned: Math.min(100, used + allowedRate * weightedLeft), atCurrent: at(inUse), atRecommended, exhaustsAt };

  const left = `${hoursText(hoursLeft)} to the reset`;
  const warning = exhaustsAt ? ceilingWarning(exhaustsAt, input.tz ?? "UTC") : null;
  let reason: string;
  if (five?.exhausted) reason = `the 5-hour window is used up (${Math.round(five.usedPct)}%)${five.resetAt ? ` until ${new Date(five.resetAt).toISOString().slice(11, 16)} UTC` : ""}; new sessions start at the lowest allowed effort (${effort})`;
  else if (used >= ceiling) reason = `${Math.round(used)}% used: already past the ${Math.round(ceiling)}% ceiling, ${left} — lowest effort until it resets`;
  else if (remaining === 0) reason = `${Math.round(used)}% used: the ${Math.round(target)}% target is reached, ${left} — only the ${c.reservePct}% reserve is left`;
  else {
    const versus = basis === "burn" ? `the recent burn is ${fix(burnRate!)}/h` : basis === "carried" ? `the last measured burn was ${fix(unitBurn * cost[inUse])}/h at ${inUse}` : `an even week is ${fix(evenRate)}/h`;
    reason = `${Math.round(used)}% used, ${left}: ${fix(remaining)} points left for ${fix(allowedRate)}/h; ${versus}`
      + `${five?.capped ? "; capped by the 5-hour window" : ""}${exhaustsAt ? `; even the lowest allowed effort (${effort}) is projected to hit the ceiling before the reset — pace stays at ${effort}` : ""}`;
  }

  return {
    provider, status: "ok", reason, ...known, resetAt, resetFrom, hoursLeft, weightedHoursLeft: weightedLeft, targetPct: target, ceilingPct: ceiling,
    remainingPct: remaining, allowedRate, evenRate, burnRate, basis, unitBurn, affordable, ratio, mode, effort, model: c.models[mode] ?? null, projection, fiveHour: five, warning,
  };
}

/** `tavana 21.12 14:00 varılır`: when the ceiling is projected to be reached at the effort pace stays on. */
export function ceilingWarning(at: number, tz: string): string {
  const p = localParts(at, validTimeZone(tz) ? tz : "UTC");
  const two = (n: number): string => String(n).padStart(2, "0");
  return `tavana ${two(p.day)}.${two(p.month)} ${two(p.hour)}:${two(p.minute)} varılır`;
}

function clampPct(v: number): number {
  return Math.min(100, Math.max(0, v));
}

function fix(v: number): string {
  return v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2);
}

/** `claude conserve → effort medium (80% used, 2.0d left)`: the part of a plan that fits on a status line. */
export function planSummary(p: Plan): string {
  if (p.status !== "ok" || !p.mode || !p.effort) return `${p.provider} no recommendation (${p.status})`;
  return `${p.provider} ${p.mode} → effort ${p.effort} (${Math.round(p.usedPct!)}% used, ${hoursText(p.hoursLeft!)} left)${p.warning ? ` — ${p.warning}` : ""}`;
}

export { hoursText };
