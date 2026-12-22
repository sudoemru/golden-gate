/**
 * `opengate pace` and the SessionStart tick (docs/pace.md). The planner is pace.ts (pure), the numbers come from pace-data.ts,
 * the places a recommendation is written to are in pace-apply.ts. This file reads the policy's `pace` block, runs the plan,
 * leaves the receipts (`PaceChanged`, `PaceSet`, `PaceReverted`) and prints.
 *
 * Off by default: with `pace.enabled` not `true`, the tick returns before touching anything, and `opengate pace` only shows
 * what it WOULD recommend.
 */
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { policyPath, readPolicyFile } from "./policy.ts";
import { addSnapshots, codexHome, manualSnapshot, readCodexLogs, readSnapshots, recordFromStdin } from "./pace-data.ts";
import { applyEnv, applyProject, envFileText, envPath, readState, recommendation, revertAll, toolArgs, writeState, type PaceState, type ProjectResult, type Recommendation } from "./pace-apply.ts";
import { DAY_LABELS, PROVIDERS, hoursText, localParts, nextReset, paceConfig, parseSchedule, plan, planSummary, zonedToUtc, type PaceConfig, type Plan, type Provider, type WindowUse } from "./pace.ts";

export type PaceCtx = {
  home: string;
  now?: number;
  actor?: string;
  session?: string | null;
  cwd?: string | null;
  /** Where Codex keeps its logs; tests point this at a fixture. */
  codexRoot?: string;
  /** The receipts go here when given (the SessionStart hook already holds a ledger). */
  ledger?: Ledger;
  out?: (line: string) => void;
  err?: (line: string) => void;
};

function systemTz(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

export function loadPaceConfig(home: string): PaceConfig {
  return paceConfig(readPolicyFile(policyPath(home)), systemTz());
}

export type Computed = { config: PaceConfig; plans: Plan[]; state: PaceState };

/** Config + snapshots + last recommendation → one plan per provider. `ingest` also reads Codex's logs into the snapshot file. */
export function computePace(ctx: PaceCtx, opts: { ingest: boolean; config?: PaceConfig }): Computed {
  const now = ctx.now ?? Date.now();
  const config = opts.config ?? loadPaceConfig(ctx.home);
  if (opts.ingest) {
    try { addSnapshots(readCodexLogs(ctx.codexRoot ?? codexHome()), ctx.home); } catch { /* Codex's logs are a courtesy source */ }
  }
  const snapshots = readSnapshots(ctx.home);
  const state = readState(ctx.home);
  const plans = PROVIDERS.map((provider) => {
    const last = state.last[provider];
    const since = last?.effortSince ? Date.parse(last.effortSince) : NaN;
    const prev = last ? { mode: last.mode, effort: last.effort, ...(Number.isFinite(since) ? { since } : {}), ...(typeof last.unitBurn === "number" ? { unitBurn: last.unitBurn } : {}) } : null;
    return plan({ provider, config: config.providers[provider], now, snapshots, prev, tz: config.tz });
  });
  return { config, plans, state };
}

function receipt(ctx: PaceCtx, eventType: string, payload: Record<string, unknown>): void {
  let own: Ledger | undefined;
  try {
    const ledger = ctx.ledger ?? (own = new Ledger(join(ctx.home, "ledger.db")));
    ledger.append({ agent: "opengate", sessionId: ctx.session ?? "manual", eventType, cwd: ctx.cwd ?? null, payload });
  } catch { /* what pace did stands; a receipt that could not be written must not undo or block it */ } finally { try { own?.close(); } catch { /* */ } }
}

function round(v: number | null, digits = 1): number | null {
  return v === null ? null : Number(v.toFixed(digits));
}

export type TickResult = Computed & {
  changed: Array<{ provider: Provider; from: Recommendation | null; to: Recommendation | null }>;
  applied: { env: boolean; project: ProjectResult | null };
  /** The one line a session start carries; null when there is nothing to recommend. */
  line: string | null;
};

/**
 * One pass: plan, receipt what changed, write the recommendation where new sessions pick it up. Returns null when pace is
 * off. Called at every session start (startup/clear) and by `pace set` / `pace apply`.
 */
export function paceTick(ctx: PaceCtx, opts: { clearHold?: boolean } = {}): TickResult | null {
  const config = loadPaceConfig(ctx.home);
  if (!config.enabled) return null;
  const now = ctx.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const computed = computePace(ctx, { ingest: true, config });
  const { plans, state } = computed;
  const before = JSON.stringify(state);
  if (opts.clearHold) state.hold = false;
  const changed: TickResult["changed"] = [];
  const recs: Partial<Record<Provider, Recommendation | null>> = {};
  for (const p of plans) {
    const to = recommendation(p);
    const last = state.last[p.provider];
    const from: Recommendation | null = last ? { mode: last.mode, effort: last.effort, model: last.model } : null;
    if ((from?.mode ?? null) !== (to?.mode ?? null) || (from?.effort ?? null) !== (to?.effort ?? null)) {
      changed.push({ provider: p.provider, from, to });
      receipt(ctx, "PaceChanged", {
        provider: p.provider, from: from ? { mode: from.mode, effort: from.effort } : null, to, status: p.status, source: p.source,
        used_pct: round(p.usedPct), hours_left: round(p.hoursLeft), target_pct: p.targetPct, basis: p.basis, ratio: round(p.ratio, 2),
        applies: config.providers[p.provider].apply && !state.hold, actor: ctx.actor ?? "opengate",
      });
    }
    if (to) {
      const sameRec = !!last && from?.mode === to.mode && from.effort === to.effort;
      const unitBurn = p.basis === "burn" && p.unitBurn !== null ? p.unitBurn : last?.unitBurn;
      state.last[p.provider] = {
        ...to, at: sameRec ? last!.at : nowIso, effortSince: last && last.effort === to.effort ? last.effortSince ?? last.at : nowIso,
        ...(typeof unitBurn === "number" ? { unitBurn } : {}),
      };
    } else delete state.last[p.provider];
    if (config.providers[p.provider].apply) recs[p.provider] = to;
  }
  const applied: TickResult["applied"] = { env: false, project: null };
  if (!state.hold) {
    try { applied.env = applyEnv(recs, state, ctx.home); } catch { /* an unwritable env.sh costs the automation, not the session */ }
    if (ctx.cwd && config.providers.claude.apply) {
      try { applied.project = applyProject(ctx.cwd, recs.claude?.effort ?? null, state, nowIso); } catch { /* same */ }
    }
  }
  if (JSON.stringify(state) !== before) { try { writeState(state, ctx.home); } catch { /* next tick repeats it */ } }
  const ok = plans.filter((p) => p.status === "ok");
  const line = ok.length ? `Pace: ${ok.map(planSummary).join(" · ")}${state.hold ? " — advice only (reverted; `opengate pace apply` resumes)" : ""}` : null;
  return { ...computed, changed, applied, line };
}

/** One line for `opengate status` / `opengate morning`. Reads only; never plans from Codex's logs or writes. */
export function paceStatusLine(home: string, now: number = Date.now()): string {
  const { config, plans, state } = computePace({ home, now }, { ingest: false });
  if (!config.enabled) return "pace: off";
  return `pace: ${plans.map(planSummary).join(" · ")}${state.hold ? " (advice only)" : ""}`;
}

// ───────────────────────────── printing ─────────────────────────────

function stamp(t: number, tz: string): string {
  const p = localParts(t, tz);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${DAY_LABELS[p.weekday]} ${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)} ${tz}`;
}

function pctText(v: number): string {
  return `${Math.round(v)}%`;
}

const SOURCE_TEXT = { "codex-log": "Codex's own session log (measured)", "claude-statusline": "Claude Code's status line data (measured)", manual: "typed in with `pace set`" } as const;

function ago(now: number, at: number): string {
  return now - at < 60_000 ? "just now" : `${hoursText((now - at) / 3_600_000)} ago`;
}

function describe(p: Plan, config: PaceConfig, now: number): string[] {
  const c = config.providers[p.provider];
  const lines: string[] = [];
  if (p.status !== "ok") {
    lines.push(`${p.provider}: no recommendation — ${p.reason}`);
    if (p.usedPct !== null && p.measuredAt !== null) lines.push(`  last reading: ${pctText(p.usedPct)} used, ${ago(now, p.measuredAt)}, ${SOURCE_TEXT[p.source!]}`);
    if (p.status === "no-data") lines.push(p.provider === "claude"
      ? "  feed it: pipe your status line's JSON to `opengate pace record`, or `opengate pace set claude --used <n> --resets \"tue 03:00\"`"
      : "  feed it: run Codex once (its session log carries the limits), or `opengate pace set codex --used <n> --resets \"tue 03:00\"`");
    return lines;
  }
  lines.push(`${p.provider}: ${p.mode} → effort ${p.effort}${p.model ? `, model ${p.model} (advice)` : ""}`);
  lines.push(`  ${pctText(p.usedPct!)} used · ${ago(now, p.measuredAt!)} · ${SOURCE_TEXT[p.source!]}`);
  lines.push(`  resets ${stamp(p.resetAt!, config.tz)} (${p.resetFrom === "data" ? "from the reading" : `pace.${p.provider}.reset`}) · ${hoursText(p.hoursLeft!)} left${c.work ? ` = ${p.weightedHoursLeft!.toFixed(1)} weighted hours` : ""}`);
  lines.push(`  why: ${p.reason}`);
  const pr = p.projection!;
  lines.push(`  at the reset: ${pctText(pr.planned)} if the planned rate is held (target ${pctText(p.targetPct)}, ceiling ${pctText(p.ceilingPct)}) · ~${pctText(pr.atRecommended)} at ${p.effort} · ~${pctText(pr.atCurrent)} unchanged`);
  if (pr.exhaustsAt) lines.push(`  ~ceiling reached ${stamp(pr.exhaustsAt, config.tz)} at ${p.effort} — ${p.warning}`);
  if (p.fiveHour) lines.push(`  5-hour window: ${pctText(p.fiveHour.usedPct)} used${p.fiveHour.resetAt ? `, resets ${stamp(p.fiveHour.resetAt, config.tz)}` : ""}${p.fiveHour.exhausted ? " — used up" : p.fiveHour.capped ? " — caps the effort" : ""}`);
  lines.push(`  basis: ${p.basis === "burn" ? `measured burn ${p.burnRate!.toFixed(2)} points/h since the effort last changed (at most the last ${c.lookbackHours}h)` : p.basis === "carried" ? "the last measured burn, carried until the burn at the current effort can be measured" : "no usable burn between readings yet: assumes your usual effort spends the window evenly"}`);
  return lines;
}

function mechanisms(config: PaceConfig, state: PaceState, home: string): string[] {
  const lines: string[] = [];
  if (!config.enabled) return ["Nothing is applied: pace is off (set \"pace\": {\"enabled\": true} in policy.json to turn it on)."];
  if (state.hold) return ["Nothing is applied: reverted by `opengate pace revert`. `opengate pace apply` resumes."];
  lines.push(`Applied for new sessions (\`opengate pace revert\` undoes all of it):`);
  lines.push(`  ${envPath(home)}${state.applied.env ? "" : " (written at the next session start)"} — sets CLAUDE_CODE_EFFORT_LEVEL in shells that source it`);
  const projects = Object.entries(state.applied.projects);
  for (const [path, e] of projects) lines.push(`  ${path} — env.CLAUDE_CODE_EFFORT_LEVEL = ${e.set}`);
  if (!projects.length) lines.push("  no project file yet: a project's existing .claude/settings.local.json gets the level when a session starts there");
  lines.push("  Codex: advice only unless launched as `codex $(opengate pace args codex) …` (no documented variable or file pace may write)");
  lines.push("  Model tier: advice only.");
  return lines;
}

const USAGE = `usage:
  opengate pace [--json]                      usage, projection and the recommended effort per provider, with the reasons
  opengate pace set <claude|codex> --used <0-100> [--resets "tue 03:00"|<ISO time>] [--five-hour-used <n> [--five-hour-resets "14:00"|<ISO time>]]
  opengate pace record [--provider claude]    read a Claude Code status line's JSON on stdin and keep its rate limits (silent)
  opengate pace env                           the export lines for the current recommendation: eval "$(opengate pace env)"
  opengate pace args <claude|codex>           the tool's own flags for it: codex $(opengate pace args codex) exec …
  opengate pace apply | revert                apply now (and resume after a revert) | undo everything pace wrote and stop applying
Off unless policy.json has "pace": {"enabled": true}. docs/pace.md says what is measured, what is estimated and what is written where.`;

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

function parseInstant(text: string, tz: string, now: number, weekly: boolean): number | null {
  if (weekly) {
    const s = parseSchedule(text, tz);
    if (s) return nextReset(now, s);
  } else {
    const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(text);
    if (m && Number(m[1]) < 24 && Number(m[2]) < 60) {
      const p = localParts(now, tz);
      const today = zonedToUtc(p.year, p.month, p.day, Number(m[1]), Number(m[2]), tz);
      return today > now ? today : zonedToUtc(p.year, p.month, p.day + 1, Number(m[1]), Number(m[2]), tz);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(text.trim())) return null;
  const t = Date.parse(text.trim());
  return Number.isFinite(t) && t > now ? t : null;
}

function percent(text: string | undefined): number | null {
  if (text === undefined || !/^\d+(\.\d+)?$/.test(text)) return null;
  const v = Number(text);
  return v >= 0 && v <= 100 ? v : null;
}

export async function cmdPace(args: string[], ctx: PaceCtx): Promise<number> {
  const out = ctx.out ?? ((l: string) => console.log(l));
  const err = ctx.err ?? ((l: string) => console.error(l));
  const fail = (msg: string): number => { err(`opengate: ${msg}`); return 2; };
  const now = ctx.now ?? Date.now();
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "status";

  if (sub === "record") { await recordFromStdin(args.slice(1), now); return 0; }

  if (sub === "set") {
    const provider = args[1];
    if (provider !== "claude" && provider !== "codex") return fail(`pace set takes a provider: claude or codex\n${USAGE}`);
    const config = loadPaceConfig(ctx.home);
    const used = percent(opt(args, "used"));
    const used5 = opt(args, "five-hour-used") === undefined ? undefined : percent(opt(args, "five-hour-used"));
    if (used === null && used5 === undefined) return fail("--used takes a number from 0 to 100");
    if (opt(args, "used") !== undefined && used === null) return fail("--used takes a number from 0 to 100");
    if (used5 === null) return fail("--five-hour-used takes a number from 0 to 100");
    let weekly: WindowUse | null = null;
    if (used !== null) {
      let resetAt: number | null = null;
      const resets = opt(args, "resets");
      if (resets !== undefined) {
        resetAt = parseInstant(resets, config.tz, now, true);
        if (resetAt === null) return fail(`--resets takes a weekday and time ("tue 03:00", in ${config.tz}) or a future ISO time`);
      } else if (!config.providers[provider].reset) {
        return fail(`--resets is needed: pace.${provider}.reset is not set, so the reset time has to come with the number`);
      }
      weekly = { usedPct: used, resetAt };
    }
    let fiveHour: WindowUse | null = null;
    if (used5 !== undefined) {
      let resetAt: number | null = null;
      const resets = opt(args, "five-hour-resets");
      if (resets !== undefined) {
        resetAt = parseInstant(resets, config.tz, now, false);
        if (resetAt === null) return fail(`--five-hour-resets takes a time ("14:00", in ${config.tz}) or a future ISO time`);
      }
      fiveHour = { usedPct: used5, resetAt };
    }
    addSnapshots([manualSnapshot(provider, now, weekly, fiveHour)], ctx.home);
    receipt(ctx, "PaceSet", { provider, used_pct: weekly?.usedPct ?? null, resets_at: weekly?.resetAt ? new Date(weekly.resetAt).toISOString() : null, five_hour_used_pct: fiveHour?.usedPct ?? null, actor: ctx.actor ?? "unknown" });
    const ticked = paceTick(ctx);
    const plans = ticked?.plans ?? computePace(ctx, { ingest: false, config }).plans;
    const mine = plans.find((p) => p.provider === provider)!;
    out(`Recorded for ${provider}: ${weekly ? `${pctText(weekly.usedPct)} used${weekly.resetAt ? `, resets ${stamp(weekly.resetAt, config.tz)}` : ""}` : ""}${weekly && fiveHour ? "; " : ""}${fiveHour ? `5-hour ${pctText(fiveHour.usedPct)} used` : ""}.`);
    for (const l of describe(mine, config, now)) out(l);
    if (!config.enabled) out("pace is off: this is what it would recommend; nothing is applied.");
    return 0;
  }

  if (sub === "revert") {
    const state = readState(ctx.home);
    const done = revertAll(state, ctx.home);
    state.hold = true;
    writeState(state, ctx.home);
    const cleared = done.projects.filter((p) => p.action === "cleared");
    receipt(ctx, "PaceReverted", { env: done.env, projects: cleared.map((p) => p.path), left: done.projects.filter((p) => p.action === "skipped").map((p) => p.path), actor: ctx.actor ?? "unknown" });
    out(`Reverted: ${done.env ? `removed ${envPath(ctx.home)}` : "no env.sh to remove"}; ${cleared.length} project file(s) restored.`);
    for (const p of done.projects) if (p.action === "skipped") out(`  left as it is: ${p.path} (${p.why})`);
    out("pace keeps recommending but applies nothing until `opengate pace apply`. A shell that already sourced env.sh keeps its variable until it exits.");
    return 0;
  }

  if (sub === "apply") {
    const ticked = paceTick(ctx, { clearHold: true });
    if (!ticked) return fail("pace is off: set \"pace\": {\"enabled\": true} in policy.json first");
    for (const p of ticked.plans) for (const l of describe(p, ticked.config, now)) out(l);
    for (const l of mechanisms(ticked.config, ticked.state, ctx.home)) out(l);
    if (ticked.applied.project?.action === "skipped") out(`  this directory: ${ticked.applied.project.why}`);
    return 0;
  }

  if (sub === "env" || sub === "args") {
    const { config, plans, state } = computePace(ctx, { ingest: false });
    const live = config.enabled && !state.hold;
    const recs: Partial<Record<Provider, Recommendation | null>> = {};
    for (const p of plans) if (live && config.providers[p.provider].apply) recs[p.provider] = recommendation(p);
    if (sub === "env") { out(envFileText(recs).trimEnd()); return 0; }
    const provider = args[1];
    if (provider !== "claude" && provider !== "codex") return fail("pace args takes a tool: claude or codex");
    const flags = toolArgs(provider, recs[provider] ?? null);
    if (flags.length) out(flags.join(" "));
    return 0;
  }

  if (sub !== "status") return fail(`unknown pace command "${sub}"\n${USAGE}`);
  if (args.includes("--help") || args.includes("-h")) { out(USAGE); return 0; }
  const { config, plans, state } = computePace(ctx, { ingest: true });
  if (args.includes("--json")) {
    out(JSON.stringify({
      enabled: config.enabled, hold: state.hold, timezone: config.tz, now: new Date(now).toISOString(), plans,
      applied: { envFile: state.applied.env ? envPath(ctx.home) : null, projects: state.applied.projects },
      estimated: ["projection.atCurrent", "projection.atRecommended", "projection.exhaustsAt", "affordable", "ratio"],
      problems: config.problems,
    }, null, 2));
    return 0;
  }
  out(`pace: ${config.enabled ? "on" : "off"}${config.enabled ? "" : " — showing what it would recommend"} · times in ${config.tz}`);
  for (const p of plans) for (const l of describe(p, config, now)) out(l);
  out("~ marks an estimate (it rests on what an effort level is assumed to cost); used% and reset times are the tools' own numbers.");
  for (const l of mechanisms(config, state, ctx.home)) out(l);
  for (const p of config.problems) out(`config: ${p}`);
  return 0;
}
