/**
 * Offline transcript replay: how many context tokens does the brain put in front of an agent, and how often does it
 * put the fact the agent went on to need?
 *
 * Input is a RECORDED transcript fixture (JSON, no live calls, no model): the facts the brain holds plus the agent's
 * turns, where a `recall` turn is a point at which the agent would ask the brain and `needs` names the fact keys the
 * answer had to contain. A `tool` turn with `finds` is exploration (reading files, grepping) that found a fact the
 * brain already held; its size is what a hit would have saved. Everything runs against a throw-away ledger in a
 * scratch directory with the shipped `recall()` and `compileContext()`; nothing touches a real home.
 *
 * Numbers: tokens are bytes ÷ 4 (estTokens, as everywhere) and the "avoided exploration" figure is an ESTIMATE from the
 * fixture's own recorded tool output, not a measurement of a live agent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore, type MemoryKind } from "./memory.ts";
import { TaskStore } from "./tasks.ts";
import { ReportStore } from "./reports.ts";
import { compileContext, CONTEXT_TOKEN_BUDGET } from "./context.ts";
import { recall, estTokens } from "./recall.ts";

export const TRANSCRIPT_SCHEMA = "opengate-transcript-v1";

export type ReplayFact = { key: string; kind?: MemoryKind; content: string; confidence?: number };
export type ReplayTurn =
  | { role: "user" | "agent"; text: string }
  | { role: "tool"; text: string; name?: string; /** Fact key this exploration found. */ finds?: string }
  | { role: "agent"; text?: string; recall: string; needs: string[] };
export type Transcript = {
  schema: typeof TRANSCRIPT_SCHEMA;
  id: string;
  scope: string;
  facts: ReplayFact[];
  /** Session-start `context` pull. Omit `budget` for the default. */
  context?: { budget?: number; query?: string };
  turns: ReplayTurn[];
};

export type RecallPoint = { turn: number; query: string; needs: string[]; found: string[]; missed: string[]; tokens: number; returned: number };
export type TranscriptReport = {
  id: string;
  turns: number;
  transcriptTokens: number;
  contextTokens: number;
  contextHit: { found: number; needed: number };
  recall: { points: number; tokens: number; found: number; needed: number; fullHits: number; detail: RecallPoint[] };
  /** Tool-output tokens of exploration whose fact an earlier recall or the start context already delivered. */
  avoidableExplorationTokens: number;
  /** avoidable − (context + recall tokens injected). Estimate; negative means the brain cost more than it saved here. */
  netTokens: number;
  missed: string[];
};
export type ReplayReport = {
  transcripts: TranscriptReport[];
  total: {
    transcripts: number; contextTokens: number; recallTokens: number;
    needed: number; found: number; hitRate: number; fullHitRate: number; contextHitRate: number;
    avoidableExplorationTokens: number; netTokens: number;
  };
};

const rate = (n: number, d: number): number => (d === 0 ? 1 : Math.round((n / d) * 1000) / 1000);

export function parseTranscript(raw: unknown): Transcript {
  const t = raw as Partial<Transcript> | null;
  if (!t || t.schema !== TRANSCRIPT_SCHEMA) throw new Error(`transcript: schema must be ${TRANSCRIPT_SCHEMA}`);
  if (typeof t.id !== "string" || typeof t.scope !== "string") throw new Error("transcript: id and scope are required");
  if (!Array.isArray(t.facts) || !Array.isArray(t.turns)) throw new Error(`transcript ${t.id}: facts and turns must be arrays`);
  const keys = new Set<string>();
  for (const f of t.facts) {
    if (typeof f?.key !== "string" || typeof f.content !== "string") throw new Error(`transcript ${t.id}: every fact needs key and content`);
    if (keys.has(f.key)) throw new Error(`transcript ${t.id}: duplicate fact key ${f.key}`);
    keys.add(f.key);
  }
  t.turns.forEach((turn, i) => {
    const x = turn as { role?: string; text?: unknown; recall?: unknown; needs?: unknown; finds?: unknown };
    if (!["user", "agent", "tool"].includes(x.role ?? "")) throw new Error(`transcript ${t.id}: turn ${i} has no valid role`);
    if (x.recall !== undefined) {
      if (typeof x.recall !== "string" || !Array.isArray(x.needs)) throw new Error(`transcript ${t.id}: turn ${i} recall needs a string and a needs array`);
      for (const k of x.needs as unknown[]) if (typeof k !== "string" || !keys.has(k)) throw new Error(`transcript ${t.id}: turn ${i} needs unknown fact ${String(k)}`);
    } else if (typeof x.text !== "string") throw new Error(`transcript ${t.id}: turn ${i} has no text`);
    if (x.finds !== undefined && (typeof x.finds !== "string" || !keys.has(x.finds))) throw new Error(`transcript ${t.id}: turn ${i} finds unknown fact`);
  });
  return t as Transcript;
}

/** Replay one transcript in a scratch ledger. Deterministic: same fixture, same numbers. */
export function replayTranscript(t: Transcript): TranscriptReport {
  const dir = mkdtempSync(join(tmpdir(), "og-replay-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const store = new MemoryStore(ledger);
    const idOf = new Map<string, number>();
    const keyOf = new Map<number, string>();
    t.facts.forEach((f, i) => {
      const source = ledger.append({
        agent: "replay", sessionId: t.id, eventType: "PostToolUse", toolName: "Read", cwd: t.scope,
        payload: { tool_input: { file_path: `${t.scope}/fixture-${i}.txt` } },
      });
      const m = store.add({ kind: f.kind ?? "fact", content: f.content, scope: t.scope, confidence: f.confidence ?? 0.8, sourceEventIds: [source.id] });
      idOf.set(f.key, m.id);
      keyOf.set(m.id, f.key);
    });
    const events = ledger.scanAll();

    const ctx = compileContext(
      { store, tasks: new TaskStore(ledger), reports: new ReportStore(ledger), events, db: ledger.database },
      { scope: t.scope, budget: t.context?.budget ?? CONTEXT_TOKEN_BUDGET, ...(t.context?.query ? { query: t.context.query } : {}) },
    );
    const inContext = new Set([...ctx.text.matchAll(/^- \[m#(\d+)\]/gm)].map((m) => keyOf.get(Number(m[1]))).filter((k): k is string => !!k));

    const needed = new Set(t.turns.flatMap((x) => ("recall" in x && x.recall !== undefined ? x.needs : [])));
    const delivered = new Set(inContext);
    const points: RecallPoint[] = [];
    let avoidable = 0;
    t.turns.forEach((turn, i) => {
      if ("recall" in turn && turn.recall !== undefined) {
        const got = recall(store, events, turn.recall, { scope: t.scope, cwd: t.scope });
        const text = got.map((r) => `- [m#${r.id}] ${r.content}`).join("\n");
        const found = turn.needs.filter((k) => got.some((r) => r.id === idOf.get(k)));
        for (const k of found) delivered.add(k);
        points.push({
          turn: i, query: turn.recall, needs: turn.needs, found, missed: turn.needs.filter((k) => !found.includes(k)),
          tokens: estTokens(text), returned: got.length,
        });
      } else if (turn.role === "tool" && turn.finds && delivered.has(turn.finds)) {
        avoidable += estTokens(turn.text);
      }
    });

    const transcriptTokens = t.turns.reduce((s, x) => s + estTokens(("text" in x ? x.text : "") ?? "") + ("recall" in x && x.recall ? estTokens(x.recall) : 0), 0);
    const recallTokens = points.reduce((s, p) => s + p.tokens, 0);
    const neededN = points.reduce((s, p) => s + p.needs.length, 0);
    const foundN = points.reduce((s, p) => s + p.found.length, 0);
    return {
      id: t.id,
      turns: t.turns.length,
      transcriptTokens,
      contextTokens: ctx.report.tokens,
      contextHit: { found: [...needed].filter((k) => inContext.has(k)).length, needed: needed.size },
      recall: { points: points.length, tokens: recallTokens, found: foundN, needed: neededN, fullHits: points.filter((p) => p.missed.length === 0).length, detail: points },
      avoidableExplorationTokens: avoidable,
      netTokens: avoidable - ctx.report.tokens - recallTokens,
      missed: points.flatMap((p) => p.missed.map((k) => `${t.id}#${p.turn}:${k}`)),
    };
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function replayAll(transcripts: Transcript[]): ReplayReport {
  const reports = transcripts.map(replayTranscript);
  const sum = (f: (r: TranscriptReport) => number): number => reports.reduce((s, r) => s + f(r), 0);
  const needed = sum((r) => r.recall.needed);
  const found = sum((r) => r.recall.found);
  const points = sum((r) => r.recall.points);
  const ctxFound = sum((r) => r.contextHit.found);
  const ctxNeeded = sum((r) => r.contextHit.needed);
  return {
    transcripts: reports,
    total: {
      transcripts: reports.length,
      contextTokens: sum((r) => r.contextTokens),
      recallTokens: sum((r) => r.recall.tokens),
      needed, found,
      hitRate: rate(found, needed),
      contextHitRate: rate(ctxFound, ctxNeeded),
      fullHitRate: rate(sum((r) => r.recall.fullHits), points),
      avoidableExplorationTokens: sum((r) => r.avoidableExplorationTokens),
      netTokens: sum((r) => r.netTokens),
    },
  };
}

/** The small human-readable report. Numbers only; no fixture text beyond ids and fact keys. */
export function renderReplay(r: ReplayReport): string {
  const L: string[] = ["# transcript replay (offline, fixtures only; tokens = bytes/4, savings are an estimate)", ""];
  L.push("| transcript | turns | context tok | recall tok | hit (recall) | start-context hit | avoidable exploration tok | net tok |");
  L.push("|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const t of r.transcripts) {
    L.push(`| ${t.id} | ${t.turns} | ${t.contextTokens} | ${t.recall.tokens} | ${t.recall.found}/${t.recall.needed} | ${t.contextHit.found}/${t.contextHit.needed} | ${t.avoidableExplorationTokens} | ${t.netTokens} |`);
  }
  const x = r.total;
  L.push("", `total: ${x.transcripts} transcripts · context ${x.contextTokens} tok · recall ${x.recallTokens} tok · recall hit rate ${x.found}/${x.needed} = ${x.hitRate} · full-hit points ${x.fullHitRate} · start-context hit rate ${x.contextHitRate} · avoidable exploration ${x.avoidableExplorationTokens} tok · net ${x.netTokens} tok`);
  const missed = r.transcripts.flatMap((t) => t.missed);
  L.push(missed.length ? `missed: ${missed.join(", ")}` : "missed: none");
  return L.join("\n");
}
