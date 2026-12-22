/**
 * Failure immunity (plan v3 row 23), SHADOW first and off by default.
 *
 * When the exact same call has failed `minFailures` times in a row (and nothing identical has succeeded since), the next
 * identical attempt is almost always a fourth failure. The gate can say so BEFORE the call: a one-line advisory, never a
 * block, never an ask. Two modes, both opt-in through the policy key `immunity`:
 *
 *   shadow  the gate only writes `immunity` on its receipt ("I would have said something"); the agent hears nothing.
 *   advise  the same, and the allow reply carries the advisory as `additionalContext` for the agent.
 *
 * Shadow is the control group: `immunityReport` compares what happened after an at-risk call in each mode (and with no
 * mode set), so the effect of the advisory is measured, not assumed.
 *
 * "Identical" is strict on purpose: a shell call is its whitespace-collapsed command plus its cwd; any other tool is its
 * whole input. A near miss is a different call and gets no advisory (a missed advisory costs nothing; a wrong one trains
 * the agent to ignore them). The gate never reads the ledger: `opengate immunity refresh` writes a small table of hashes
 * (`~/.opengate/immunity.json`, 0600), and the gate reads that file. A stale table is a missed advisory, never a block.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalJson } from "./canonical-json.ts";
import { type ImmunityConfig } from "./immunity-config.ts";
import { isToolResult, opengateHome, type LedgerEvent } from "./ledger.ts";
import { exampleOf, failed } from "./friction.ts";

export { IMMUNITY_DEFAULTS, sanitizeImmunity, type ImmunityConfig, type ImmunityMode } from "./immunity-config.ts";

const MAX_ENTRIES = 500;
const MAX_FILE_BYTES = 512 * 1024;

/** Fields of a shell call that do not change what it does. */
const BASH_NOISE = new Set(["description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]);

/**
 * The signature of one call: 16 hex of a SHA-256 over what makes it "the same call". null = not signable (no input,
 * or a truncated payload marker with no arguments).
 */
export function callSignature(toolName: string | null | undefined, input: unknown, cwd: string | null | undefined): string | null {
  if (!toolName || !input || typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  let body: unknown;
  if (toolName === "Bash") {
    const c = typeof o.command === "string" ? o.command.replace(/\s+/g, " ").trim() : "";
    if (!c) return null;
    body = { command: c, cwd: cwd ?? "" };
  } else {
    const rest: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(o)) if (!BASH_NOISE.has(k)) rest[k] = val;
    if (!Object.keys(rest).length) return null;
    body = { tool: toolName, input: rest };
  }
  let text: string;
  try { text = canonicalJson(body); } catch { return null; }
  return createHash("sha256").update(`${toolName}\0${text}`).digest("hex").slice(0, 16);
}

function inputOfEvent(e: LedgerEvent): unknown {
  if (!e.payload) return null;
  try { return (JSON.parse(e.payload) as { tool_input?: unknown }).tool_input ?? null; } catch { return null; }
}
function toolUseIdOf(e: LedgerEvent): string | null {
  if (!e.payload) return null;
  try { const t = (JSON.parse(e.payload) as { tool_use_id?: unknown }).tool_use_id; return typeof t === "string" ? t : null; } catch { return null; }
}

export type ImmunityEntry = { n: number; last: string; tool: string; example: string };
export type ImmunityTable = { version: 1; built: string; minFailures: number; days: number; entries: Record<string, ImmunityEntry> };

const byTime = (a: LedgerEvent, b: LedgerEvent): number => (a.ts === b.ts ? a.id - b.id : a.ts < b.ts ? -1 : 1);

/** Signatures whose most recent run of identical calls is `minFailures` or more failures in a row. */
export function buildImmunityTable(events: LedgerEvent[], cfg: Pick<ImmunityConfig, "minFailures" | "days">, now: Date = new Date()): ImmunityTable {
  const cutoff = now.getTime() - cfg.days * 86_400_000;
  const run = new Map<string, ImmunityEntry>();
  for (const e of events.filter(isToolResult).filter((x) => Date.parse(x.ts) >= cutoff).sort(byTime)) {
    const sig = callSignature(e.toolName, inputOfEvent(e), e.cwd);
    if (!sig) continue;
    if (!failed(e)) { run.delete(sig); continue; }
    const cur = run.get(sig);
    if (cur) { cur.n++; cur.last = e.ts; } else run.set(sig, { n: 1, last: e.ts, tool: e.toolName ?? "", example: exampleOf(e) });
  }
  const hot = [...run].filter(([, v]) => v.n >= cfg.minFailures).sort((a, b) => (a[1].last < b[1].last ? 1 : -1)).slice(0, MAX_ENTRIES);
  return { version: 1, built: now.toISOString(), minFailures: cfg.minFailures, days: cfg.days, entries: Object.fromEntries(hot) };
}

export const immunityFile = (home: string = opengateHome()): string => join(home, "immunity.json");

export function writeImmunityTable(table: ImmunityTable, home: string = opengateHome()): string {
  const file = immunityFile(home);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(table), { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
  return file;
}

/** The table on disk, or null (absent, too big, unreadable, wrong shape). Never throws: the gate calls this. */
export function readImmunityTable(home: string = opengateHome()): ImmunityTable | null {
  try {
    const file = immunityFile(home);
    if (!existsSync(file) || statSync(file).size > MAX_FILE_BYTES) return null;
    const t = JSON.parse(readFileSync(file, "utf8")) as ImmunityTable;
    if (t?.version !== 1 || !t.entries || typeof t.entries !== "object") return null;
    return t;
  } catch { return null; }
}

export type ImmunityHit = { sig: string; failures: number; last: string; example: string };

/** Gate side: is this call one the table says has failed in a row? Pure lookup; no ledger, no network. */
export function immunityHit(table: ImmunityTable | null, toolName: string, input: unknown, cwd: string | null | undefined): ImmunityHit | null {
  if (!table) return null;
  const sig = callSignature(toolName, input, cwd);
  const e = sig ? table.entries[sig] : undefined;
  if (!sig || !e || typeof e.n !== "number" || e.n < table.minFailures) return null;
  return { sig, failures: e.n, last: e.last, example: e.example };
}

/** The one line the agent reads. No command text: the agent knows what it is about to run. */
export function adviceText(hit: ImmunityHit): string {
  return `Golden Gate: this exact call has failed ${hit.failures} times in a row (last ${hit.last.slice(0, 16).replace("T", " ")} UTC) and nothing identical has worked since. A fourth try is unlikely to differ: change the approach, or ask the operator.`;
}

// ── report ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type Group = "none" | "shadow" | "advise";
export type GroupStats = { calls: number; failedAgain: number; ratePct: number | null };
export type ImmunityReport = {
  days: number;
  minFailures: number;
  /** Signatures at or over the threshold right now. */
  hot: number;
  /** Calls made while their exact signature already had `minFailures` failures in a row. */
  atRiskCalls: number;
  /** Of those, how often the call failed AGAIN, by what the gate did before it. */
  groups: Record<Group, GroupStats>;
  /** Enough at-risk calls in `shadow` and `advise` to compare at all. */
  comparable: boolean;
  note: string;
};

const MIN_PER_GROUP = 20;
const pct = (a: number, b: number): number | null => (b ? Math.round((a / b) * 1000) / 10 : null);

export function immunityReport(events: LedgerEvent[], cfg: Pick<ImmunityConfig, "minFailures" | "days">, now: Date = new Date()): ImmunityReport {
  const cutoff = now.getTime() - cfg.days * 86_400_000;
  // What the gate did before each call (shadow = control, advise = treatment), by tool_use_id.
  const before = new Map<string, Group>();
  for (const e of events) {
    if (e.eventType !== "GateDecision" || !e.payload) continue;
    try {
      const p = JSON.parse(e.payload) as { tool_use_id?: unknown; immunity?: { mode?: unknown } };
      if (typeof p.tool_use_id === "string" && (p.immunity?.mode === "shadow" || p.immunity?.mode === "advise")) before.set(p.tool_use_id, p.immunity.mode);
    } catch { /* an unreadable receipt is not evidence */ }
  }
  const run = new Map<string, number>();
  const acc: Record<Group, { calls: number; failedAgain: number }> = { none: { calls: 0, failedAgain: 0 }, shadow: { calls: 0, failedAgain: 0 }, advise: { calls: 0, failedAgain: 0 } };
  for (const e of events.filter(isToolResult).sort(byTime)) {
    const sig = callSignature(e.toolName, inputOfEvent(e), e.cwd);
    if (!sig) continue;
    const bad = failed(e);
    const prior = run.get(sig) ?? 0;
    if (prior >= cfg.minFailures && Date.parse(e.ts) >= cutoff) {
      const id = toolUseIdOf(e);
      const g = (id ? before.get(id) : undefined) ?? "none";
      acc[g].calls++;
      if (bad) acc[g].failedAgain++;
    }
    run.set(sig, bad ? prior + 1 : 0);
  }
  const groups = Object.fromEntries((Object.keys(acc) as Group[]).map((g) => [g, { ...acc[g], ratePct: pct(acc[g].failedAgain, acc[g].calls) }])) as Record<Group, GroupStats>;
  const table = buildImmunityTable(events, cfg, now);
  const comparable = groups.shadow.calls >= MIN_PER_GROUP && groups.advise.calls >= MIN_PER_GROUP;
  const atRiskCalls = groups.none.calls + groups.shadow.calls + groups.advise.calls;
  const note = comparable
    ? "shadow is the control: a lower failed-again rate in advise than in shadow is the effect of the advisory (association, not proof)."
    : `Not comparable yet: needs at least ${MIN_PER_GROUP} at-risk calls in each of shadow and advise. 'none' is every at-risk call made with immunity off.`;
  return { days: cfg.days, minFailures: cfg.minFailures, hot: Object.keys(table.entries).length, atRiskCalls, groups, comparable, note };
}

export function renderImmunityReport(r: ImmunityReport): string {
  const row = (name: string, g: GroupStats): string => `  ${name.padEnd(7)} ${String(g.calls).padStart(5)} calls   ${String(g.failedAgain).padStart(5)} failed again   ${g.ratePct === null ? "   -" : `${g.ratePct.toFixed(1).padStart(5)}%`}`;
  return [
    `Failure immunity, last ${r.days} days (threshold: ${r.minFailures} identical failures in a row)`,
    `  signatures at the threshold now: ${r.hot}`,
    `  calls made while at the threshold: ${r.atRiskCalls}`,
    row("none", r.groups.none),
    row("shadow", r.groups.shadow),
    row("advise", r.groups.advise),
    r.note,
  ].join("\n");
}
