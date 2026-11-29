/**
 * Datasets — the honest counterpart of fine-tuning (K2.3).
 *
 * WE DO NOT TRAIN ANYTHING HERE. This turns the ledger into receipted,
 * redacted JSONL that whoever fine-tunes a model can point at — the thing a
 * normal export loses. Every row carries `sources`: the ledger event ids it
 * was built from, so "where did this training example come from" has an
 * answer that is a row number, same rule as memory.ts for facts.
 *
 * Four kinds, four different shapes of ground truth already sitting in the
 * ledger:
 *
 *   sft    a prompt and what the agent actually did about it — paired
 *          model-free: the events between one UserPromptSubmit and the next
 *          in the same session (hook.ts's own `summarize`, not a model).
 *   pref   an operator's correction as a rejected/chosen pair — FactCorrected
 *          events (fact-ops.ts `correctFact`) and plain superseded facts.
 *   gate   a command and the gate's own decision — allow/ask/deny + reason,
 *          straight off GateDecision (gate.ts), a labelled safety set for
 *          free.
 *   facts  a standing fact and the summarised events that ground it — what
 *          `opengate why` shows a human, shaped for a table instead.
 *
 * REDACTED, THEN CHECKED. Every string field is run through `redact()`
 * before it is considered for export (rule 4), and the row is then re-run
 * through `findings()`/`critical()` as a hard backstop: if anything critical
 * still reads, the row is DROPPED and counted in `dropped`, never written.
 * `--safe` additionally folds home-directory paths through the same
 * `anonymise()` mapping `waste --safe` uses, so a shared dataset does not
 * hand out the operator's own directory layout for free.
 */
import { homedir } from "node:os";
import { isToolResult, type Ledger, type LedgerEvent } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { summarize as summarizeEvent } from "./hook.ts";
import { critical, findings, redact } from "./redact.ts";
import { anonymise } from "./safe.ts";
import { MACHINE_PROMPT } from "./prompt-hint.ts";

export const DATASET_KINDS = ["sft", "pref", "gate", "facts"] as const;
export type DatasetKind = (typeof DATASET_KINDS)[number];

export function isDatasetKind(s: string | undefined): s is DatasetKind {
  return !!s && (DATASET_KINDS as readonly string[]).includes(s);
}

/** One candidate/exported row. `kind`/`sources` are common; the rest is kind-shaped text. */
export type DatasetRow = { kind: DatasetKind; sources: number[] } & Record<string, unknown>;

export type DatasetFilter = {
  /** Exact `cwd`/`scope` match, same convention as bundle.ts's export scope. Omit for every scope. */
  scope?: string;
  /** Millisecond epoch floor on the row's own timestamp. Omit for no floor. */
  sinceMs?: number;
};

function withinWindow(ts: string, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return true;
  const t = Date.parse(ts);
  return !Number.isNaN(t) && t >= sinceMs;
}

function inScope(cwd: string | null, scope: string | undefined): boolean {
  return scope === undefined || cwd === scope;
}

function parseJson(payload: string | null): Record<string, unknown> | null {
  if (payload === null) return null;
  try {
    const v = JSON.parse(payload) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── sft: prompt → what actually happened ────────────────────────────────────

/**
 * `UserPromptSubmit` paired with the `PostToolUse` events that follow it in
 * the SAME session, up to (not including) the next `UserPromptSubmit`.
 * Model-free: a session is already ordered by ledger id, so "what came next"
 * needs no timestamps or inference. A prompt the harness itself wrote (a task
 * notification, a system reminder — see prompt-hint.ts MACHINE_PROMPT) is not
 * the operator asking anything, and is skipped the same way the prompt hint
 * skips it.
 */
function sftCandidates(events: LedgerEvent[], filter: DatasetFilter): DatasetRow[] {
  const bySession = new Map<string, LedgerEvent[]>();
  for (const e of events) {
    if (!inScope(e.cwd, filter.scope)) continue;
    (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);
  }

  const rows: DatasetRow[] = [];
  for (const session of bySession.values()) {
    for (let i = 0; i < session.length; i++) {
      const e = session[i]!;
      if (e.eventType !== "UserPromptSubmit") continue;
      const prompt = parseJson(e.payload)?.prompt;
      if (typeof prompt !== "string" || !prompt.trim() || MACHINE_PROMPT.test(prompt)) continue;
      if (!withinWindow(e.ts, filter.sinceMs)) continue;

      const actions: string[] = [];
      const sources = [e.id];
      for (let j = i + 1; j < session.length; j++) {
        const next = session[j]!;
        if (next.eventType === "UserPromptSubmit") break;
        if (!isToolResult(next)) continue;
        actions.push(summarizeEvent(next.eventType, next.toolName, next.payload));
        sources.push(next.id);
      }
      if (!actions.length) continue; // a prompt with nothing after it teaches no action

      rows.push({ kind: "sft", prompt, actions: actions.join("\n"), sources });
    }
  }
  return rows;
}

// ── pref: operator corrections as preference pairs ──────────────────────────

/**
 * Two sources of "the operator chose one statement over another":
 *
 *  1. `FactCorrected` events (fact-ops.ts `correctFact`) — explicit, has a
 *     receipt event naming the reason. `rejected` is the old fact's content,
 *     `chosen` is the fact that superseded it.
 *  2. Any other standing supersession (fact-duplicates retirement, distill's
 *     own relearn) not already covered by (1) — same shape, no dedicated
 *     receipt event, so `sources` cites only the two facts' own citations.
 *
 * A pair whose two sides read identically (a duplicate retired by wording,
 * not content) is not a preference and is skipped.
 */
function prefCandidates(ledger: Ledger, filter: DatasetFilter): DatasetRow[] {
  const store = new MemoryStore(ledger);
  const rows: DatasetRow[] = [];
  const covered = new Set<number>();

  for (const e of ledger.scanAll()) {
    if (e.eventType !== "FactCorrected") continue;
    const oldId = parseJson(e.payload)?.old;
    if (typeof oldId !== "number") continue;
    const oldFact = store.get(oldId);
    if (!oldFact || oldFact.supersededBy === null) continue;
    const newFact = store.get(oldFact.supersededBy);
    if (!newFact || newFact.content === oldFact.content) continue;
    if (!inScope(oldFact.scope, filter.scope) && !inScope(newFact.scope, filter.scope)) continue;
    if (!withinWindow(e.ts, filter.sinceMs)) continue;

    covered.add(oldId);
    const sources = [...new Set([...oldFact.sourceEventIds, e.id, ...newFact.sourceEventIds])];
    rows.push({ kind: "pref", rejected: oldFact.content, chosen: newFact.content, via: "correction", sources });
  }

  for (const m of store.all()) {
    if (m.supersededBy === null || covered.has(m.id)) continue;
    const newFact = store.get(m.supersededBy);
    if (!newFact || newFact.content === m.content) continue;
    if (!inScope(m.scope, filter.scope) && !inScope(newFact.scope, filter.scope)) continue;
    if (!withinWindow(newFact.createdAt, filter.sinceMs)) continue;

    const sources = [...new Set([...m.sourceEventIds, ...newFact.sourceEventIds])];
    rows.push({ kind: "pref", rejected: m.content, chosen: newFact.content, via: "supersession", sources });
  }
  return rows;
}

// ── gate: command → gate decision ────────────────────────────────────────────

/** Straight off `GateDecision` (gate.ts): `summary` is already the redacted
 * one-line command, `decision`/`reason` are the labelled outcome. */
function gateCandidates(events: LedgerEvent[], filter: DatasetFilter): DatasetRow[] {
  const rows: DatasetRow[] = [];
  for (const e of events) {
    if (e.eventType !== "GateDecision") continue;
    if (!inScope(e.cwd, filter.scope) || !withinWindow(e.ts, filter.sinceMs)) continue;
    const p = parseJson(e.payload);
    const decision = p?.decision;
    const summary = p?.summary;
    if (typeof decision !== "string" || typeof summary !== "string") continue;
    const reason = typeof p?.reason === "string" ? p.reason : "";
    rows.push({ kind: "gate", command: summary, decision, reason, sources: [e.id] });
  }
  return rows;
}

// ── facts: fact → grounding events ───────────────────────────────────────────

/** A standing fact plus a one-line summary of every event it cites — the
 * table form of what `opengate why` already prints. */
function factCandidates(ledger: Ledger, filter: DatasetFilter): DatasetRow[] {
  const store = new MemoryStore(ledger);
  const byId = new Map(ledger.scanAll().map((e) => [e.id, e]));
  const rows: DatasetRow[] = [];
  for (const m of store.current(filter.scope)) {
    if (!withinWindow(m.createdAt, filter.sinceMs)) continue;
    const grounding = m.sourceEventIds
      .map((id) => byId.get(id))
      .filter((e): e is LedgerEvent => !!e)
      .map((e) => summarizeEvent(e.eventType, e.toolName, e.payload));
    if (!grounding.length) continue; // an uncited fact cannot exist (memory.ts) but a receipt outside the read window can
    rows.push({ kind: "facts", fact: m.content, grounding: grounding.join("\n"), sources: m.sourceEventIds });
  }
  return rows;
}

/** Every candidate row for one kind, unredacted, unfiltered by `--limit` — what `stats` counts. */
export function candidateRows(ledger: Ledger, kind: DatasetKind, filter: DatasetFilter = {}): DatasetRow[] {
  switch (kind) {
    case "sft": return sftCandidates(ledger.scanAll(), filter);
    case "pref": return prefCandidates(ledger, filter);
    case "gate": return gateCandidates(ledger.scanAll(), filter);
    case "facts": return factCandidates(ledger, filter);
  }
}

/** Candidate row counts per kind — the answer to `opengate dataset stats`. */
export function datasetStats(ledger: Ledger, filter: DatasetFilter = {}): Record<DatasetKind, number> {
  const out = {} as Record<DatasetKind, number>;
  for (const kind of DATASET_KINDS) out[kind] = candidateRows(ledger, kind, filter).length;
  return out;
}

// ── redact + anonymise + export ─────────────────────────────────────────────

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Fold every occurrence of a home-directory path inside free text through the
 * same `anonymise()` mapping `waste --safe` uses (safe.ts) — the identifying
 * directory segment becomes `project-a`/`project-b`/…, the filename (the
 * actual finding) survives. Unlike `anonymiseReport`, which anonymises a
 * report's own `target` field, this hunts paths embedded inside prose (a
 * prompt, an action summary) rather than a field that IS a path.
 */
function anonymiseText(text: string): string {
  const home = homedir().replace(/[\\/]$/, "");
  // Either separator after each segment, and case-blind for a Windows home: the "/"-only
  // pattern never matched C:\\Users\\…, so --safe exported Windows paths as they were (04.10).
  const homeRe = home.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
  const re = new RegExp(`${homeRe}[\\\\/][^\\s"'\`]*`, /^[A-Za-z]:/.test(home) ? "gi" : "g");
  const matches = text.match(re);
  if (!matches?.length) return text;
  const map = anonymise(matches, { home });
  let out = text;
  for (const m of new Set(matches)) out = out.split(m).join(map.get(m) ?? m);
  return out;
}

/** Every string field passed through `--safe` (optional) then `redact()`; `kind`/`sources` untouched. */
function sanitiseRow(row: DatasetRow, safe: boolean): DatasetRow {
  const out: DatasetRow = { kind: row.kind, sources: row.sources };
  for (const [k, v] of Object.entries(row)) {
    if (k === "kind" || k === "sources") continue;
    out[k] = typeof v === "string" ? redact(safe ? anonymiseText(v) : v) : v;
  }
  return out;
}

export type ExportOptions = DatasetFilter & {
  kind: DatasetKind;
  /** Most recent N candidates (by highest source event id), after filtering. Omit for all. */
  limit?: number;
  /** Anonymise home-directory paths embedded in row text (see anonymiseText). */
  safe?: boolean;
};

export type ExportResult = {
  rows: DatasetRow[];
  /** Candidates that matched the filter, before `--limit` — same number `stats` would report. */
  candidates: number;
  /** Rows still carrying a critical finding after redact() — dropped, never exported. */
  dropped: number;
};

/**
 * Redacted, receipted rows for one kind — never written to disk by this
 * function; the caller decides where the JSONL goes (CLI: a file; a future
 * caller: a stream). NOTHING HERE TRAINS A MODEL — this only shapes data for
 * whoever does.
 */
export function exportDataset(ledger: Ledger, opts: ExportOptions): ExportResult {
  const filter: DatasetFilter = { scope: opts.scope, sinceMs: opts.sinceMs };
  const candidates = candidateRows(ledger, opts.kind, filter);
  // Most recent first: a fixed --limit should mean "the latest N", not an
  // arbitrary prefix of however scanAll() happened to order the ledger.
  const ordered = [...candidates].sort((a, b) => Math.max(...b.sources) - Math.max(...a.sources));
  const considered = opts.limit && opts.limit > 0 ? ordered.slice(0, opts.limit) : ordered;

  const rows: DatasetRow[] = [];
  let dropped = 0;
  for (const c of considered) {
    const sanitised = sanitiseRow(c, !!opts.safe);
    if (critical(findings(JSON.stringify(sanitised)))) {
      dropped++;
      continue;
    }
    rows.push(sanitised);
  }
  return { rows, candidates: candidates.length, dropped };
}

/** One JSONL row per line, LF-terminated, empty string for zero rows. */
export function toJsonl(rows: DatasetRow[]): string {
  return rows.length ? rows.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
}

/** The receipt: kind, counts, and the file's sha256 — never its content (rule 4). */
export function recordDatasetExport(
  ledger: Ledger,
  sessionId: string,
  opts: { kind: DatasetKind; scope: string | null; days: number | null; safe: boolean },
  result: { rows: number; dropped: number },
  outPath: string,
  sha256: string,
): void {
  try {
    ledger.append({
      agent: "opengate",
      sessionId,
      eventType: "DatasetExported",
      cwd: opts.scope,
      payload: {
        kind: opts.kind,
        rows: result.rows,
        dropped: result.dropped,
        sha256,
        scope: opts.scope,
        days: opts.days,
        safe: opts.safe,
        out: outPath,
        note: "data only — opengate does not train models",
      },
    });
  } catch {
    /* the export already happened; a failed receipt must not undo it */
  }
}
