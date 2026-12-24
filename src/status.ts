/**
 * `opengate status` — one screen, read-only: is the gate on, in which mode, is anything waiting on the operator, what is
 * the gate allowed to pass unasked right now, how big is the brain, how fast is the gate, when was the last backup.
 *
 * `doctor` answers "is the install working" by executing things; this answers "what state is it in" by reading. It walks
 * no chain (that is `opengate verify`), runs no hook, asks no network, writes no receipt. Every section is read on its
 * own and an unreadable one says so on its row instead of failing the screen.
 *
 * Numbers: the latency row is measured from `GateDecision.ms` receipts (decisions no human waited on) and carries its
 * sample size; below TAIL.minSamples it is INSUFFICIENT, not a verdict (plan v3 §1 #2).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { awayState } from "./away.ts";
import { BACKUP_STALE_DAYS, listBackups } from "./backup.ts";
import { fmtBytes } from "./format.ts";
import { pidPathOf, readToken, roundTrip, sockPathOf } from "./gated-proto.ts";
import { activeHalt, haltLine } from "./halt.ts";
import { currentMode, modeLine } from "./mode.ts";
import { Ledger } from "./ledger.ts";
import { debtLine, openDebtCount } from "./degraded-debt.ts";
import { activeLeases, describeLease } from "./lease.ts";
import { paceStatusLine } from "./pace-cmd.ts";
import { policyFileProblemsAt, policyPath, readPolicyFile, type Policy } from "./policy.ts";
import { activeGrants, type GrantView } from "./standing.ts";
import { TAIL } from "./tail-stats.ts";

/** The gate's in-process p95 target on a warm path (plan v3 §5 E1). */
export const GATE_P95_TARGET_MS = 300;
export const STATUS_LATENCY_DAYS = 7;

export type LatencyVerdict = "OK" | "SLOW" | "INSUFFICIENT";
export type LatencyRow = { agent: string; n: number; p50: number; p95: number; verdict: LatencyVerdict };

export type StatusReport = {
  version: string;
  home: string;
  gate: { profile: string; default: string; fileRules: number | null; policyProblems: number; halt: string | null; away: string | null; judge: string | null; /** Incident mode's line (mode.ts); null in normal mode or when the ledger cannot be read. */ mode: string | null; /** The `ModeChanged` receipt behind an incident (`opengate why <id>`). */ modeEvent?: number | null };
  daemon: { state: "running" | "stale" | "not running"; detail: string };
  trust: { grants: Array<{ kind: string; agent: string; id: string; until: string; uses: number; klass: string; /** The grant's receipt (`opengate why <id>`). */ event: number }>; leases: string[]; error?: string };
  asks: { waiting: number; oldestLeftS: number | null; /** The request that expires first (`opengate why <id>`). */ oldestEvent?: number | null; error?: string };
  brain: { events: number | null; facts: number | null; notes: number | null; openWork: number | null; ledgerBytes: number | null; error?: string };
  latency: { days: number; targetMs: number; rows: LatencyRow[]; error?: string };
  backup: { at: string | null; ageDays: number | null; stale: boolean; events: number | null };
  /** Limit-aware pacing in one line (pace-cmd.ts); null while `pace.enabled` is not true. */
  pace: string | null;
  /** Calls allowed while the gate ran degraded and not yet acknowledged (degraded-debt.ts); 0 = nothing to say. */
  debt: number;
};

export type StatusDeps = {
  now?: number;
  /** The warm daemon, probed by the caller (a socket round trip cannot happen in a sync function). Absent: read from the run/ files only. */
  daemon?: StatusReport["daemon"];
};

const pct = (sorted: number[], q: number): number => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;

/** Pure: per-agent p50/p95 and a verdict against the target; fewer than TAIL.minSamples is INSUFFICIENT whatever the numbers say. */
export function latencyVerdicts(samples: ReadonlyArray<{ agent: string; ms: number }>, targetMs = GATE_P95_TARGET_MS): LatencyRow[] {
  const by = new Map<string, number[]>();
  for (const s of samples) {
    if (!Number.isFinite(s.ms) || s.ms < 0) continue;
    if (!by.has(s.agent)) by.set(s.agent, []);
    by.get(s.agent)!.push(s.ms);
  }
  return [...by.entries()].map(([agent, ms]) => {
    const sorted = ms.sort((a, b) => a - b);
    const p95 = pct(sorted, 0.95);
    return { agent, n: sorted.length, p50: pct(sorted, 0.5), p95, verdict: (sorted.length < TAIL.minSamples ? "INSUFFICIENT" : p95 <= targetMs ? "OK" : "SLOW") as LatencyVerdict };
  }).sort((a, b) => b.n - a.n);
}

/** The daemon's state from its run/ files alone: a socket and a live pid. The CLI replaces this with an authenticated ping. */
export function daemonFromFiles(home: string): StatusReport["daemon"] {
  if (!existsSync(sockPathOf(home))) return { state: "not running", detail: "opt-in: opengate gated start" };
  let pid: number | null = null;
  try { const p = (JSON.parse(readFileSync(pidPathOf(home), "utf8")) as { pid?: unknown }).pid; pid = typeof p === "number" ? p : null; } catch { /* none */ }
  if (pid !== null) { try { process.kill(pid, 0); return { state: "running", detail: `pid ${pid} (not pinged)` }; } catch { /* gone */ } }
  return { state: "not running", detail: "a socket is left behind but no daemon answers — opengate gated stop clears it" };
}

/** The authenticated ping `opengate gated status` uses, folded to one row. Never throws, never outlives `ms`. */
export async function probeDaemon(home: string, ms = 400): Promise<StatusReport["daemon"]> {
  const token = readToken(home);
  if (!token || !existsSync(sockPathOf(home))) return daemonFromFiles(home);
  const r = await roundTrip(home, token, { kind: "ping" }, ms);
  if ("err" in r) return { state: "not running", detail: `no answer (${r.err})` };
  const x = r.reply;
  const served = (x.stats as { served?: { gate?: number; hook?: number } } | undefined)?.served;
  const detail = `pid ${String(x.pid)}, since ${String(x.started).slice(0, 16).replace("T", " ")}Z${served ? `, served gate ${served.gate ?? 0} / hook ${served.hook ?? 0}` : ""}`;
  return x.stale ? { state: "stale", detail: `${detail} — the code on disk changed; clients ignore it: opengate gated stop, then start` } : { state: "running", detail };
}

const isoShort = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

export function statusReport(home: string, version: string, deps: StatusDeps = {}): StatusReport {
  const now = deps.now ?? Date.now();
  const file: Policy | null = existsSync(policyPath(home)) ? readPolicyFile(policyPath(home)) : null;
  const halt = haltLine(activeHalt(home, now));
  const away = awayState(home, now);
  const report: StatusReport = {
    version, home,
    gate: {
      profile: file?.profile === "starter" ? "starter" : "standard",
      default: file?.default ?? "built-in",
      fileRules: file ? (file.rules?.length ?? 0) : null,
      policyProblems: (() => { try { return policyFileProblemsAt(policyPath(home)).length; } catch { return 0; } })(),
      halt, away: away.on ? (away.until ? `on until ${isoShort(away.until)}` : "on") : null,
      judge: file?.judge ? `${file.judge.provider} · ${file.judge.mode}` : null,
      mode: null,
    },
    daemon: deps.daemon ?? daemonFromFiles(home),
    trust: { grants: [], leases: [] },
    asks: { waiting: 0, oldestLeftS: null },
    brain: { events: null, facts: null, notes: null, openWork: null, ledgerBytes: null },
    latency: { days: STATUS_LATENCY_DAYS, targetMs: GATE_P95_TARGET_MS, rows: [] },
    backup: { at: null, ageDays: null, stale: false, events: null },
    pace: null,
    debt: 0,
  };
  // From the snapshots already on file: no log is read and nothing is written here (the session-start tick does that).
  try { const line = paceStatusLine(home, now); report.pace = line === "pace: off" ? null : line.replace(/^pace: /, ""); } catch { /* an unreadable pace state is no row */ }
  try { report.trust.leases = activeLeases(file?.leases, now, undefined).map((l) => describeLease(l, now)); } catch { /* unreadable policy: said on the gate row */ }
  try {
    const b = listBackups(join(home, "backups")).find((x) => x.sidecar)?.sidecar ?? null;
    if (b) {
      const age = Math.floor((now - Date.parse(b.at)) / 86_400_000);
      report.backup = { at: b.at, ageDays: age, stale: age >= BACKUP_STALE_DAYS, events: b.events };
    }
  } catch { /* no backup directory: "none" */ }

  const ledgerPath = join(home, "ledger.db");
  if (!existsSync(ledgerPath)) {
    report.debt = openDebtCount(home, null);
    const none = "no ledger yet — use your agent once";
    report.trust.error = report.asks.error = report.brain.error = report.latency.error = none;
    return report;
  }
  try { report.brain.ledgerBytes = statSync(ledgerPath).size; } catch { /* size unknown */ }
  let ledger: Ledger;
  try { ledger = new Ledger(ledgerPath); } catch (e) {
    const why = `ledger unreadable: ${e instanceof Error ? e.message : String(e)}`;
    report.trust.error = report.asks.error = report.brain.error = report.latency.error = why;
    report.debt = openDebtCount(home, null);
    return report;
  }
  try {
    const db = ledger.database;
    report.debt = openDebtCount(home, ledger);
    const one = (sql: string): number => Number((db.prepare(sql).get() as { n: number | bigint }).n);
    try {
      report.brain.events = ledger.lastId();
      report.brain.facts = one("SELECT COUNT(*) AS n FROM memories WHERE superseded_by IS NULL");
      report.brain.notes = one("SELECT COUNT(*) AS n FROM notes");
      report.brain.openWork = one("SELECT COUNT(*) AS n FROM tasks WHERE closed_at IS NULL");
    } catch (e) { report.brain.error = e instanceof Error ? e.message : String(e); }
    try {
      report.trust.grants = activeGrants(ledger, file ?? {}, now).map((g: GrantView) => ({ kind: String(g.kind), agent: g.agent, id: g.id.slice(0, 8), until: isoShort(g.expiresAt), uses: g.uses, klass: g.klass, event: g.eventId }));
    } catch (e) { report.trust.error = e instanceof Error ? e.message : String(e); }
    try { const mode = currentMode(ledger); report.gate.mode = modeLine(mode); report.gate.modeEvent = mode.mode === "incident" ? mode.event : null; } catch { report.gate.mode = "operating mode unreadable — treated as INCIDENT: blanket and trust-all approvals are suspended"; }
    try {
      // Requests can stay answerable for up to an hour (approvals.pending max 60m); a minute of slack for clocks.
      const rows = db.prepare("SELECT id, event_type AS t, payload AS p FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id")
        .all(new Date(now - 61 * 60_000).toISOString()) as Array<{ id: number | bigint; t: string; p: string | null }>;
      const decided = new Set<string>();
      const open = new Map<string, { at: number; id: number }>();
      for (const r of rows) {
        let p: Record<string, unknown>;
        try { p = JSON.parse(r.p ?? "{}") as Record<string, unknown>; } catch { continue; }
        if (typeof p.nonce !== "string") continue;
        if (r.t === "ApprovalDecision") decided.add(p.nonce);
        else if (typeof p.expiresAt === "number" && p.expiresAt > now) open.set(p.nonce, { at: p.expiresAt, id: Number(r.id) });
      }
      const left = [...open].filter(([n]) => !decided.has(n)).map(([, v]) => v).sort((a, b) => a.at - b.at);
      report.asks = { waiting: left.length, oldestLeftS: left.length ? Math.max(0, Math.round((left[0]!.at - now) / 1000)) : null, oldestEvent: left.length ? left[0]!.id : null };
    } catch (e) { report.asks.error = e instanceof Error ? e.message : String(e); }
    try {
      const samples = db.prepare(
        `SELECT agent, CAST(json_extract(payload, '$.ms') AS REAL) AS ms FROM events
          WHERE ts >= ? AND event_type = 'GateDecision' AND json_valid(payload)
            AND json_type(payload, '$.ms') IN ('integer', 'real') AND json_extract(payload, '$.approver') IS NULL`,
      ).all(new Date(now - STATUS_LATENCY_DAYS * 86_400_000).toISOString()) as Array<{ agent: string; ms: number }>;
      report.latency.rows = latencyVerdicts(samples);
    } catch (e) { report.latency.error = e instanceof Error ? e.message : String(e); }
  } finally { ledger.close(); }
  return report;
}

const fmtMs = (ms: number): string => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

export function renderStatus(r: StatusReport): string {
  const row = (label: string, value: string): string => `  ${label.padEnd(10)}${value}`;
  const more = (value: string): string => `  ${"".padEnd(10)}${value}`;
  const out: string[] = [`Golden Gate ${r.version} — ${r.home}`, ""];
  const g = r.gate;
  out.push(row("gate", g.halt ?? `on · profile ${g.profile} · default ${g.default}${g.fileRules === null ? " · no policy file (built-in rules)" : ` · ${g.fileRules} rule(s) in your file above the built-ins`}`));
  if (g.away) out.push(more(`away ${g.away} (permission dialogs go to the phone)`));
  if (g.mode) out.push(more(`!! ${g.mode} — end it in your own terminal: opengate mode normal${g.modeEvent ? ` · opengate why ${g.modeEvent}` : ""}`));
  if (g.judge) out.push(more(`judge ${g.judge}`));
  if (g.policyProblems) out.push(more(`!! ${g.policyProblems} problem(s) in policy.json — opengate doctor`));
  out.push(row("daemon", `${r.daemon.state}${r.daemon.detail ? ` — ${r.daemon.detail}` : ""}`));
  if (r.trust.error) out.push(row("trust", r.trust.error));
  else if (!r.trust.grants.length && !r.trust.leases.length) out.push(row("trust", "nothing standing — every ask is asked"));
  else {
    const lines = [
      ...r.trust.grants.filter((x) => x.kind !== "exact").map((x) => `${x.kind.toUpperCase()} approval: ${x.agent} until ${x.until}, ${x.uses} use(s), id ${x.id} — opengate revoke ${x.id} · opengate why ${x.event}`),
      ...(() => { const exact = r.trust.grants.filter((x) => x.kind === "exact"); return exact.length ? [`${exact.length} standing approval(s) for one exact call each — opengate grants`] : []; })(),
      ...r.trust.leases.map((l) => `lease: ${l}`),
    ];
    out.push(row("trust", lines[0]!));
    for (const l of lines.slice(1)) out.push(more(l));
  }
  out.push(row("asks", r.asks.error ?? (r.asks.waiting ? `${r.asks.waiting} waiting on you — the first expires in ${r.asks.oldestLeftS}s (opengate approvals${r.asks.oldestEvent ? ` · opengate why ${r.asks.oldestEvent}` : ""})` : "none waiting")));
  const b = r.brain;
  out.push(row("brain", b.error ?? `${b.facts ?? "?"} fact(s) · ${b.notes ?? "?"} note(s) · ${b.openWork ?? "?"} open work · ${b.events ?? "?"} event(s)${b.ledgerBytes === null ? "" : ` · ledger ${fmtBytes(b.ledgerBytes)}`}`));
  if (r.latency.error) out.push(row("latency", r.latency.error));
  else if (!r.latency.rows.length) out.push(row("latency", `no gate decision in the last ${r.latency.days} days`));
  else {
    const lines = r.latency.rows.map((x) => `${x.verdict.padEnd(12)} ${x.agent}: p50 ${fmtMs(x.p50)} · p95 ${fmtMs(x.p95)} · n=${x.n}${x.verdict === "INSUFFICIENT" ? ` (needs ${TAIL.minSamples})` : ""}`);
    out.push(row("latency", `${lines[0]!}   [gate's own time, ${r.latency.days} d, target p95 ≤ ${r.latency.targetMs} ms]`));
    for (const l of lines.slice(1)) out.push(more(l));
  }
  out.push(row("backup", r.backup.at === null ? "none — opengate backup" : `${r.backup.ageDays}d old (${r.backup.at.slice(0, 16).replace("T", " ")}Z${r.backup.events === null ? "" : `, ${r.backup.events} events`})${r.backup.stale ? " — STALE: opengate backup" : ""}`));
  if (r.debt) out.push(row("debt", debtLine(r.debt)!));
  if (r.pace) out.push(row("pace", `${r.pace} (opengate pace)`));
  out.push("", "Read-only. Is it working: opengate doctor · is the chain intact: opengate verify");
  return out.join("\n");
}
