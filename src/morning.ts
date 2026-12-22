/**
 * `opengate morning` — last night on one screen, counted from the ledger.
 *
 * What it answers before the first coffee: what was asked and who answered (a person, a standing grant, a blanket),
 * what the gate refused without asking anyone, which jobs failed, what was spent per lane and per model, which
 * questions were needless this week, how many doctor lines are failing, and how old the newest ledger backup is.
 *
 * Every number is counted from receipts in the window (default: the last 12 hours); nothing is estimated. A dollar
 * amount is what the lanes and the model layer themselves recorded — a lane on a subscription reports tokens and no
 * dollars, and a model call whose cost is unknown is listed as unknown, never as 0. Every string passes redact().
 *
 * Read-only. Sending the text to Telegram is the caller's explicit choice (`--send`), never this module's.
 */
import type { Ledger, LedgerEvent } from "./ledger.ts";
import type { Check } from "./doctor.ts";
import { BACKUP_STALE_DAYS, listBackups } from "./backup.ts";
import { laneSpend, type LaneSpend } from "./lane-spend.ts";
import { needlessAsks } from "./needless-asks.ts";
import { redact } from "./redact.ts";

export const MORNING_HOURS = 12;
const NEEDLESS_DAYS = 7;

export type Morning = {
  hours: number; from: string; at: string;
  approvals: {
    /** Questions put to a person in the window, and how they ended. */
    asked: number; approved: number; denied: number; unanswered: number;
    /** Calls that passed with no question: a standing grant for that exact call, or a blanket ("trust all") grant. */
    auto: { exact: number; blanket: number };
    /** Gate denials in the window; `unasked` of them were asks that could not be put to anyone. */
    gateDenied: number; unasked: number;
    /** The newest gate denial in the window (`opengate why <id>`), or null. */
    newestDenied: number | null;
  };
  /** Failed jobs by kind, most first; `last` is the newest failure's own words and `event` its receipt (`opengate why <id>`). */
  jobs: Array<{ kind: string; n: number; last: string; event: number }>;
  spend: {
    lanes: LaneSpend[];
    models: Array<{ model: string; calls: number; failed: number; costUsd: number | null; /** Calls whose cost is not known; their reservations stay charged. */ unknownCost: number }>;
    /** Sum of the dollar amounts that are known; null when none is. */
    knownUsd: number | null;
  };
  needless: { days: number; total: number; answered: number; top: Array<{ call: string; needless: number; suggestion: string | null; /** The newest question of this call (`opengate why <id>`). */ event: number }> };
  /** null when doctor was not run. */
  doctor: { failing: number; names: string[] } | null;
  /** null when no backup directory was given. */
  backup: { at: string | null; ageHours: number | null; stale: boolean } | null;
  /** Limit-aware pacing in one line, as handed in (pace-cmd.ts); null when pace is off or was not asked for. */
  pace: string | null;
};

const json = (e: LedgerEvent): Record<string, unknown> => { try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; } };
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const words = (v: unknown, fallback: string): string => redact(typeof v === "string" && v ? v : fallback).replace(/\s+/g, " ").slice(0, 100);

export function morning(ledger: Ledger, opts: { hours?: number; now?: number; checks?: Check[] | null; backupDir?: string | null; pace?: string | null } = {}): Morning {
  const hours = Math.max(1, Math.min(72, Math.floor(opts.hours ?? MORNING_HOURS)));
  const now = opts.now ?? Date.now();
  const from = now - hours * 3_600_000;
  const inWindow = (type: string): LedgerEvent[] => ledger.ofTypeAfter(type, 0).filter((e) => { const t = Date.parse(e.ts); return t >= from && t <= now; });

  const asks = needlessAsks(ledger, { since: from, now, limit: 1 }).asks;
  const auto = { exact: 0, blanket: 0 };
  for (const e of inWindow("StandingGrantUsed")) { if (json(e).kind === "blanket") auto.blanket++; else auto.exact++; }
  let gateDenied = 0, unasked = 0, newestDenied: number | null = null;
  for (const e of inWindow("GateDecision")) {
    const p = json(e);
    if (p.decision !== "deny") continue;
    gateDenied++;
    newestDenied = e.id;
    if (p.policy_action === "ask") unasked++;
  }

  const jobs = new Map<string, { kind: string; n: number; last: string; event: number }>();
  const failed = (kind: string, last: string, event: number): void => { const j = jobs.get(kind) ?? { kind, n: 0, last, event }; j.n++; j.last = last; j.event = event; jobs.set(kind, j); };
  const distill = inWindow("DistillRun"), steps = inWindow("WorkflowStepRan");
  for (const e of distill) { const p = json(e); if ((num(p.failed) ?? 0) > 0 && !((num(p.accepted) ?? 0) > 0)) failed("distill", words(p.error ?? p.reason, `${num(p.failed)} batch(es) failed`), e.id); }
  for (const e of steps) { const p = json(e); const code = num(p.exit_code); if (code !== null && code !== 0) failed(`workflow step (${words(p.lane, "no lane")})`, words(p.failure ?? p.summary, `exit ${code}`), e.id); }
  for (const e of inWindow("FleetStepAttempt")) { const p = json(e); if (p.outcome === "failed" || p.outcome === "timeout") failed(`fleet step (${words(p.lane, "no lane")})`, words(p.failure, String(p.outcome)), e.id); }
  for (const e of inWindow("BackupFailed")) failed("backup", words(json(e).reason, "failed"), e.id);

  const models = new Map<string, Morning["spend"]["models"][number]>();
  for (const e of inWindow("ModelCall")) {
    const p = json(e);
    const name = `${words(p.provider, "?")}/${words(p.model, "?")}`;
    const m = models.get(name) ?? { model: name, calls: 0, failed: 0, costUsd: null, unknownCost: 0 };
    m.calls++;
    if (p.status === "failed") { m.failed++; failed(`model call (${name})`, words(p.code, "failed"), e.id); }
    const cost = num(p.costUsd);
    if (cost !== null) m.costUsd = (m.costUsd ?? 0) + cost;
    else if (p.costBasis !== "not-sent") m.unknownCost++;
    models.set(name, m);
  }
  const lanes = laneSpend([...distill, ...steps], { days: hours / 24, now });
  const amounts = [...lanes.map((l) => l.costUsd), ...[...models.values()].map((m) => m.costUsd)].filter((x): x is number => x !== null);

  const week = needlessAsks(ledger, { days: NEEDLESS_DAYS, now, limit: 5 });
  let backup: Morning["backup"] = null;
  if (opts.backupDir) {
    let at: string | null = null;
    try { at = listBackups(opts.backupDir).find((b) => b.sidecar)?.sidecar?.at ?? null; } catch { at = null; }
    const age = at ? (now - Date.parse(at)) / 3_600_000 : null;
    backup = { at, ageHours: age !== null && Number.isFinite(age) ? Math.max(0, Math.round(age * 10) / 10) : null, stale: age === null || !Number.isFinite(age) || age > BACKUP_STALE_DAYS * 24 };
  }
  const failing = opts.checks ? opts.checks.filter((c) => !c.ok) : null;
  return {
    hours, from: new Date(from).toISOString(), at: new Date(now).toISOString(),
    approvals: { asked: asks.total, approved: asks.approved, denied: asks.denied, unanswered: asks.unanswered, auto, gateDenied, unasked, newestDenied },
    jobs: [...jobs.values()].sort((a, b) => b.n - a.n || a.kind.localeCompare(b.kind)),
    spend: { lanes, models: [...models.values()].sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.calls - a.calls), knownUsd: amounts.length ? Math.round(amounts.reduce((a, b) => a + b, 0) * 10_000) / 10_000 : null },
    needless: { days: NEEDLESS_DAYS, total: week.needless.total, answered: week.asks.approved + week.asks.denied, top: week.groups.filter((g) => g.needless > 0).slice(0, 5).map((g) => ({ call: (g.example || `${g.tool} (in-session code)`).slice(0, 90), needless: g.needless, suggestion: g.suggestion, event: g.lastEvent })) },
    doctor: failing ? { failing: failing.length, names: failing.slice(0, 5).map((c) => redact(c.name).slice(0, 40)) } : null,
    backup,
    pace: opts.pace ? redact(opts.pace).replace(/\s+/g, " ").slice(0, 200) : null,
  };
}

const usd = (n: number): string => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const age = (h: number): string => (h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`);

/** One screen: at most 24 lines whatever the ledger holds. */
export function renderMorning(m: Morning): string {
  const a = m.approvals;
  const lines = [
    `Morning — last ${m.hours} h (since ${m.from.slice(0, 16).replace("T", " ")} UTC)`,
    `Asked: ${a.asked} — ${a.approved} approved, ${a.denied} denied, ${a.unanswered} unanswered.`,
    `Passed without asking: ${a.auto.exact} by a standing grant, ${a.auto.blanket} by a blanket (trust-all) grant.`,
    `Gate denied ${a.gateDenied}${a.unasked ? ` — ${a.unasked} of them were asks nobody could be asked` : ""}.${a.newestDenied !== null ? ` Newest: opengate why ${a.newestDenied}` : ""}`,
  ];
  if (!m.jobs.length) lines.push("Failed jobs: none.");
  else {
    lines.push(`Failed jobs: ${m.jobs.reduce((n, j) => n + j.n, 0)}`);
    for (const j of m.jobs.slice(0, 4)) lines.push(`  ${j.n}× ${j.kind} — ${j.last} (opengate why ${j.event})`);
    if (m.jobs.length > 4) lines.push(`  … and ${m.jobs.length - 4} more kind(s) (opengate morning --json)`);
  }
  const rows = [
    ...m.spend.lanes.map((l) => `${l.lane} ${l.runs} run(s)${l.costUsd !== null ? ` ${usd(l.costUsd)}` : l.tokens !== null ? ` ${l.tokens} tokens, no dollar figure` : ""}`),
    ...m.spend.models.map((x) => `${x.model} ${x.calls} call(s)${x.costUsd !== null ? ` ${usd(x.costUsd)}` : ""}${x.unknownCost ? ` (${x.unknownCost} of unknown cost)` : ""}`),
  ];
  lines.push(rows.length ? `Spend: ${m.spend.knownUsd !== null ? `${usd(m.spend.knownUsd)} known` : "no dollar figure recorded"} — ${rows.slice(0, 5).join("; ")}${rows.length > 5 ? `; +${rows.length - 5} more` : ""}` : "Spend: no lane or model call ran.");
  if (!m.needless.top.length) lines.push(`Needless asks (${m.needless.days} d): none of ${m.needless.answered} answered.`);
  else {
    lines.push(`Needless asks (${m.needless.days} d): ${m.needless.total} of ${m.needless.answered} answered — opengate asks --needless`);
    for (const g of m.needless.top) lines.push(`  ${g.needless}× ${g.call}${g.suggestion ? "  [a rule is suggested]" : ""} (opengate why ${g.event})`);
  }
  lines.push(m.doctor === null ? "Doctor: not run." : m.doctor.failing ? `Doctor: ${m.doctor.failing} !! — ${m.doctor.names.join(", ")}${m.doctor.failing > m.doctor.names.length ? ", …" : ""} (opengate doctor)` : "Doctor: 0 !!");
  if (m.backup) lines.push(m.backup.ageHours === null ? "Backup: none found !! (opengate backup)" : `Backup: newest is ${age(m.backup.ageHours)} old${m.backup.stale ? ` !! (older than ${BACKUP_STALE_DAYS} d — opengate backup)` : ""}.`);
  if (m.pace) lines.push(`Pace: ${m.pace} (opengate pace)`);
  return redact(lines.join("\n"));
}
