/**
 * What the hooks cost the agent, from records that already exist.
 *
 * Claude Code writes a transcript attachment per hook run with the hook's
 * command and `durationMs`: the wall time the agent waited, process start
 * included — the number that matters, and one this process cannot see from
 * inside. Measured 04.10: it does so only for runs that PRINT something. The
 * gate always prints its decision, so its sample is whole; the recorder
 * prints nothing and is never timed; the prompt hook is timed only when the
 * hint spoke. Every row therefore carries its coverage — timed runs against
 * the runs the ledger saw — and a silent row says so instead of vanishing.
 *
 * Other harnesses keep no such record (Codex rollouts carry no hook runs),
 * so the gate also writes its own share — process start to receipt — on
 * every `GateDecision` (`ms`, gate.ts); `gateInProcess` reads that.
 *
 * What the numbers may be used for (plan v3 PR-1): every report carries a stamp (version, window, sample
 * counts), every row a verdict. Under `TAIL.minSamples` (256) a row is INSUFFICIENT — its percentiles are
 * printed, and are not a basis for a claim. A decision the warm daemon served (`warm` on its receipt) is a
 * separate row from one a fresh process made: the two are different distributions.
 *
 * Read-only. Transcripts are read newest first, bounded by bytes and files.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fmtBytes } from "./format.ts";
import { summarizeTail, TAIL } from "./tail-stats.ts";

/** A week here is ~342 MiB in 426 files (04.10); the cap guards against gigabytes, not a busy week. */
export const LATENCY_MAX_BYTES = 768 * 1024 * 1024;
export const LATENCY_MAX_FILES = 600;
/** Below this share of the ledger's runs a row is marked partial. */
const FULL_COVERAGE = 0.9;
/** Hook events the recorder (`opengate hook`) is wired to; it prints nothing, so the host never times it. */
const RECORDER_EVENTS = ["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "PermissionDenied", "Stop", "SubagentStop", "PreCompact", "PostCompact"];

export type HookRun = { event: string; sub: string; ms: number | null; ts: string };
/**
 * WITHIN_BUDGET / OVER_BUDGET only when the p95's whole confidence interval (tail-stats.ts) lies on one side of
 * the budget; UNCERTAIN when it straddles it; NO_BUDGET when the efficiency charter sets none for the row;
 * INSUFFICIENT under 256 samples or with an unbounded interval — never a verdict on a handful of runs.
 */
export type LatencyVerdict = "WITHIN_BUDGET" | "OVER_BUDGET" | "UNCERTAIN" | "NO_BUDGET" | "INSUFFICIENT";
export type LatencyRow = { event: string; sub: string; timed: number; runs: number | null; p50: number | null; p95: number | null; max: number | null; budgetMs: number | null; verdict: LatencyVerdict };
export type GateShare = { agent: string; start: "cold" | "warm"; n: number; p50: number; p95: number; interval: { lo: number | null; hi: number | null }; budgetMs: number; verdict: LatencyVerdict };
/** What a reader needs to know before quoting a number from this report. */
export type LatencyStamp = {
  version: string;
  generatedAt: string;
  window: { days: number; since: string; until: string };
  n: { decisions: number; hookRuns: number; transcripts: number };
  minSamples: number;
  quantile: number;
  node: string;
};

/** p95 budgets from the efficiency charter (plan v3 §5: E1 the gate's own share, E3–E5 the host's wall time per hook). */
export const GATE_P95_BUDGET_MS = 300;
export const HOOK_P95_BUDGET_MS: Readonly<Record<string, number>> = { "PreToolUse gate": 400, "UserPromptSubmit hook": 800, "SessionStart session-hint": 700 };

export function latencyVerdict(samples: readonly number[], budgetMs: number | null): LatencyVerdict {
  const s = summarizeTail(samples);
  if (!s.sufficient) return "INSUFFICIENT";
  if (budgetMs === null) return "NO_BUDGET";
  if (s.interval.hi! <= budgetMs) return "WITHIN_BUDGET";
  if (s.interval.lo! > budgetMs) return "OVER_BUDGET";
  return "UNCERTAIN";
}

export function latencyStamp(o: { version: string; days: number; sinceMs: number; nowMs: number; decisions: number; hookRuns: number; transcripts: number }): LatencyStamp {
  return {
    version: o.version, generatedAt: new Date(o.nowMs).toISOString(),
    window: { days: o.days, since: new Date(o.sinceMs).toISOString(), until: new Date(o.nowMs).toISOString() },
    n: { decisions: o.decisions, hookRuns: o.hookRuns, transcripts: o.transcripts },
    minSamples: TAIL.minSamples, quantile: TAIL.quantile, node: process.version,
  };
}
export type LatencyScan = { runs: HookRun[]; files: number; bytes: number; capped: boolean };

// The opengate CLI by any launcher: `opengate`, `opengate.cmd`, or node + …/opengate|open-gate/…/cli.js.
const OURS = /open-?gate/i;
const SUB = /(?:cli\.[cm]?[jt]s|opengate(?:\.cmd|\.exe)?)["']?\s+([a-z][a-z-]*)/i;

/** One transcript line → one of our hook runs, or null. A cheap substring test runs before any JSON.parse. */
export function hookRunOf(line: string): HookRun | null {
  if (!line.includes('"hook_') || !OURS.test(line)) return null;
  let o: { timestamp?: unknown; attachment?: { type?: unknown; hookEvent?: unknown; command?: unknown; durationMs?: unknown } };
  try { o = JSON.parse(line) as typeof o; } catch { return null; }
  const a = o.attachment;
  if (!a || typeof a.type !== "string" || !a.type.startsWith("hook_") || typeof a.hookEvent !== "string") return null;
  if (typeof a.command !== "string" || !OURS.test(a.command)) return null;
  const sub = SUB.exec(a.command)?.[1];
  if (!sub) return null;
  return { event: a.hookEvent, sub, ms: typeof a.durationMs === "number" && Number.isFinite(a.durationMs) ? a.durationMs : null, ts: typeof o.timestamp === "string" ? o.timestamp : "" };
}

/**
 * Transcripts changed since `sinceMs`, newest first, records kept by their own
 * timestamp: `dir/<project>/*.jsonl`, and each subagent's under its session,
 * `dir/<project>/<session>/subagents/*.jsonl` — 165 of 428 files on this
 * machine (04.10), without which most gate runs looked untimed.
 */
export function scanTranscripts(dir: string, opts: { sinceMs: number; maxBytes?: number; maxFiles?: number }): LatencyScan {
  const maxBytes = opts.maxBytes ?? LATENCY_MAX_BYTES;
  const maxFiles = opts.maxFiles ?? LATENCY_MAX_FILES;
  const files: Array<{ path: string; mtime: number; size: number }> = [];
  let projects: string[];
  try { projects = readdirSync(dir); } catch { return { runs: [], files: 0, bytes: 0, capped: false }; }
  const take = (folder: string, nested: boolean): void => {
    let names: string[];
    try { names = readdirSync(folder); } catch { return; }
    for (const n of names) {
      const path = join(folder, n);
      try {
        const s = statSync(path);
        if (s.isFile() && n.endsWith(".jsonl") && s.mtimeMs >= opts.sinceMs) files.push({ path, mtime: s.mtimeMs, size: s.size });
        else if (nested && s.isDirectory()) take(join(path, "subagents"), false);
      } catch { /* vanished mid-scan */ }
    }
  };
  for (const p of projects) take(join(dir, p), true);
  files.sort((a, b) => b.mtime - a.mtime);
  const runs: HookRun[] = [];
  let bytes = 0, read = 0, capped = false;
  for (const f of files) {
    if (read >= maxFiles || bytes + f.size > maxBytes) { capped = true; break; }
    let text: string;
    try { text = readFileSync(f.path, "utf8"); } catch { continue; }
    read++;
    bytes += f.size;
    for (const l of text.split("\n")) {
      const r = hookRunOf(l);
      if (r && (!r.ts || Date.parse(r.ts) >= opts.sinceMs)) runs.push(r);
    }
  }
  return { runs, files: read, bytes, capped };
}

/** Nearest rank: the value at or below which `p` of the sample lies. */
function pct(sorted: number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/**
 * One row per (hook event, subcommand). `ledgerRuns` holds how many runs the
 * ledger saw per hook event (GateDecision for PreToolUse) — the denominator
 * that shows how much of the truth the host's sample is.
 */
export function latencyRows(runs: HookRun[], ledgerRuns: Map<string, number>): LatencyRow[] {
  const groups = new Map<string, { event: string; sub: string; ms: number[] }>();
  for (const r of runs) {
    const k = `${r.event}\u0000${r.sub}`;
    const g = groups.get(k) ?? { event: r.event, sub: r.sub, ms: [] };
    if (r.ms !== null) g.ms.push(r.ms);
    groups.set(k, g);
  }
  for (const event of RECORDER_EVENTS) {
    if ((ledgerRuns.get(event) ?? 0) > 0 && !groups.has(`${event}\u0000hook`)) groups.set(`${event}\u0000hook`, { event, sub: "hook", ms: [] });
  }
  return [...groups.values()]
    .map(({ event, sub, ms }) => {
      const s = [...ms].sort((a, b) => a - b);
      const budgetMs = HOOK_P95_BUDGET_MS[`${event} ${sub}`] ?? null;
      return { event, sub, timed: s.length, runs: ledgerRuns.get(event) ?? null, p50: s.length ? pct(s, 0.5) : null, p95: s.length ? pct(s, 0.95) : null, max: s.length ? s[s.length - 1]! : null, budgetMs, verdict: latencyVerdict(s, budgetMs) };
    })
    .sort((a, b) => (b.runs ?? b.timed) - (a.runs ?? a.timed) || a.event.localeCompare(b.event));
}

/**
 * The gate's own share per harness, from `GateDecision.ms` (decisions no human waited on): one row for the
 * decisions a fresh process made (cold) and one for those the warm daemon served (`warm` on the receipt).
 */
export function gateInProcess(samples: Array<{ agent: string; ms: number; warm?: boolean }>): GateShare[] {
  const by = new Map<string, { agent: string; start: "cold" | "warm"; ms: number[] }>();
  for (const s of samples) {
    const start = s.warm ? "warm" : "cold";
    const k = `${s.agent}\u0000${start}`;
    const g = by.get(k) ?? { agent: s.agent, start, ms: [] };
    g.ms.push(s.ms);
    by.set(k, g);
  }
  return [...by.values()]
    .map(({ agent, start, ms }) => {
      const s = ms.sort((a, b) => a - b);
      const tail = summarizeTail(s);
      return { agent, start, n: s.length, p50: pct(s, 0.5), p95: pct(s, 0.95), interval: { lo: tail.interval.lo, hi: tail.interval.hi }, budgetMs: GATE_P95_BUDGET_MS, verdict: latencyVerdict(s, GATE_P95_BUDGET_MS) };
    })
    .sort((a, b) => b.n - a.n || a.agent.localeCompare(b.agent) || a.start.localeCompare(b.start));
}

const fmtMs = (ms: number | null): string => (ms === null ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

const verdictNote = (v: LatencyVerdict, n: number, budgetMs: number | null): string =>
  v === "INSUFFICIENT" ? `INSUFFICIENT (n=${n} < ${TAIL.minSamples}: not a basis for a claim)`
    : v === "NO_BUDGET" ? "" : `${v} (p95 budget ${fmtMs(budgetMs)})`;

export function renderLatency(r: { days: number; stamp?: LatencyStamp; rows: LatencyRow[]; scan: Omit<LatencyScan, "runs">; gate: GateShare[] }): string {
  const out = [
    `Hook latency — last ${r.days} days`,
    ...(r.stamp ? [`opengate ${r.stamp.version} · ${r.stamp.window.since} → ${r.stamp.window.until} · ${r.stamp.n.decisions} gate decision(s), ${r.stamp.n.hookRuns} timed hook run(s) · a verdict needs ${r.stamp.minSamples}+ samples`] : []),
    "Wall time the agent waited, as Claude Code recorded it (process start included):",
    `  ${"event".padEnd(18)} ${"command".padEnd(13)} ${"timed / runs".padStart(14)}  ${"p50".padStart(7)}  ${"p95".padStart(7)}  ${"max".padStart(7)}`,
  ];
  for (const row of r.rows) {
    const cover = `${row.timed} / ${row.runs ?? "?"}`;
    const note = row.timed === 0
      ? "not timed: Claude Code records a duration only for a hook that prints, and this one prints nothing"
      : [row.runs && row.timed < FULL_COVERAGE * row.runs ? "partial: only runs that printed" : "", verdictNote(row.verdict, row.timed, row.budgetMs)].filter(Boolean).join(" · ");
    out.push(`  ${row.event.padEnd(18)} ${row.sub.padEnd(13)} ${cover.padStart(14)}  ${fmtMs(row.p50).padStart(7)}  ${fmtMs(row.p95).padStart(7)}  ${fmtMs(row.max).padStart(7)}${note ? `  ${note}` : ""}`);
  }
  if (!r.rows.length) out.push("  (no hook runs of ours in the transcripts)");
  out.push("", "Inside the gate (process start to receipt, from each decision's own receipt; every harness):");
  if (r.gate.length) for (const g of r.gate) {
    const ci = g.interval.lo !== null && g.interval.hi !== null ? ` [${fmtMs(g.interval.lo)}, ${fmtMs(g.interval.hi)}]` : "";
    out.push(`  ${g.agent.padEnd(14)} ${g.start.padEnd(4)} p50 ${fmtMs(g.p50)} · p95 ${fmtMs(g.p95)}${ci} · ${g.n} decision(s) · ${verdictNote(g.verdict, g.n, g.budgetMs)}`);
  }
  else out.push("  (no decision in the window carries its own time yet)");
  out.push("", `Scanned ${r.scan.files} transcript(s), ${fmtBytes(r.scan.bytes)}${r.scan.capped ? " — stopped at the read cap; older runs are not counted" : ""}. Read-only.`);
  return out.join("\n");
}
