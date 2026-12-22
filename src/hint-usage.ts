/**
 * Did the prompt hint help? Handed but unused, and asked for but never handed.
 *
 * The hint (prompt-hint.ts) leaves a `PromptHint` receipt with the facts it
 * handed; every explicit recall leaves a `Recall` receipt (recall.ts). This
 * reads both against what the agent then typed into its tool calls, in the
 * same turn — from the prompt the hint answered to the session's next prompt.
 * Model-free, read-only, nothing recorded.
 *
 * COUNTED CONSERVATIVELY — the other direction of "doubt is not waste": a
 * fact counts as used only on a visible trace. Pulled: the agent asked for it
 * again (a recall that returned it, or `why` on its id). Echoed: a term from
 * the fact that an agent only types on purpose (a path, a file name, a code
 * identifier, a flag, a backticked span — `anchors`) shows up in a later tool
 * INPUT, and that term was neither in the session's prompts nor in its tool
 * inputs before the hint, so the hint is the likely cause. What a tool
 * returned never counts (a file read echoes its own content), and neither
 * does the agent's prose answer, which the ledger does not hold. "Cannot
 * tell" stays out of every rate: a fact with no such term left, a turn with
 * no tool call at all (a prose answer, or a probe — measured 04.10: three of
 * the first ten facts-mode hints), and a prompt the ledger kept only the
 * truncation head of (a long paste: the operator may have typed the term).
 * Known edge: an earlier tool input kept only as a head can hide a term from
 * the "already in the session" check.
 *
 * Missed: an explicit recall (CLI or MCP, in a prompt turn) returned a fact no
 * hint in that session had handed. A pointer-mode hint asks the agent to
 * recall, so what that recall returns is the hint working, not a miss.
 */
import type { LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";

/** Shorter terms are too likely to appear in any tool call by chance. */
export const ANCHOR_MIN_CHARS = 6;
const TOP_MISSED = 5;

export type HintUsage = {
  /** Prompts in the window (readable `UserPromptSubmit` events): what the hint could have spoken on. */
  prompts: number;
  hints: { pointer: number; facts: number; sessions: number };
  /** Pointer-mode turns, and how many of them the agent recalled in. */
  pointer: { turns: number; recalled: number };
  /** Facts-mode handings, one per fact per hint. */
  facts: { handed: number; pulled: number; echoed: number; noTrace: number; cannotTell: number };
  missed: {
    /** Explicit recalls that returned at least one fact no hint in the session had handed. */
    pulls: number;
    /** (recall, fact) pairs among those. */
    facts: number;
    /** Of `pulls`: the turn had a facts hint (with other facts) / had no hint at all. */
    hintSpoke: number;
    hintSilent: number;
    /** Explicit recalls with no prompt turn to stand in (a shell outside a session). */
    outsideTurn: number;
    top: Array<{ id: number; times: number }>;
  };
  /** Events whose payload could not be read (sealed without a key, or not JSON). */
  unreadable: number;
};

const CODE_SPAN = /`([^`\n]{4,120})`/g;
const SPLIT = /[\s,;()"'`\[\]{}<>|=]+/;
const PATH_LIKE = /^~?\/?[\w.@-]+(\/[\w.@-]*)+$/;
const DOTTED = /^[\w-]+(\.[\w-]+)+$/;
const CAMEL = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;
const SNAKE = /^\w*[A-Za-z0-9]_[A-Za-z0-9]\w*$/;
const FLAG = /^--[a-z][\w-]{2,}$/;

/** Terms in a fact that an agent would only type on purpose. Ordinary words, brand names and prose slashes are not. */
export function anchors(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(CODE_SPAN)) {
    const span = m[1]!.trim();
    if (span.length >= ANCHOR_MIN_CHARS) out.add(span);
  }
  for (const raw of text.replace(CODE_SPAN, " ").split(SPLIT)) {
    const t = raw.replace(/^[^\w~./-]+/, "").replace(/[.,:;!?]+$/, "");
    if (t.length < ANCHOR_MIN_CHARS) continue;
    const path = PATH_LIKE.test(t) && (t.includes(".") || t.split("/").length > 2 || t.startsWith("/") || t.startsWith("~/"));
    const dotted = DOTTED.test(t) && /[A-Za-z]/.test(t) && !/^\d/.test(t.split(".").pop()!);
    if (path || dotted || CAMEL.test(t) || SNAKE.test(t) || FLAG.test(t)) out.add(t);
  }
  return [...out];
}

type Handed = { id: number; anchors: string[]; status: "pending" | "pulled" | "echoed" };
type Turn = { hint: "none" | "pointer" | "facts"; pointerRecalled: boolean; handed: Handed[]; tools: number };
type Session = { turn: Turn | null; prior: string; handedIds: Set<number> };

const AGENT_PULLS = new Set(["cli", "mcp"]);
const WHY_TOOL = /(?:^|__|\.)opengate(?:__|\.)why$/;

function parse(e: LedgerEvent): Record<string, unknown> | null {
  if (e.payload === null) return null;
  try {
    const v = JSON.parse(e.payload) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const ids = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : []);

function whyNames(toolName: string | null, input: unknown, id: number): boolean {
  if (toolName && WHY_TOOL.test(toolName)) {
    const q = (input as { query?: unknown } | null)?.query;
    return typeof q === "string" && new RegExp(`^#?${id}$`).test(q.trim());
  }
  const cmd = (input as { command?: unknown } | null)?.command;
  return typeof cmd === "string" && new RegExp(`(?:^|[;&|(]\\s*|\\n\\s*)opengate\\s+why\\s+#?${id}\\b`).test(cmd);
}

/** Events in id order. `factText` answers for retired facts too (`MemoryStore.get`). */
export function hintUsage(events: LedgerEvent[], factText: (id: number) => string | null): HintUsage {
  const u: HintUsage = {
    prompts: 0,
    hints: { pointer: 0, facts: 0, sessions: 0 },
    pointer: { turns: 0, recalled: 0 },
    facts: { handed: 0, pulled: 0, echoed: 0, noTrace: 0, cannotTell: 0 },
    missed: { pulls: 0, facts: 0, hintSpoke: 0, hintSilent: 0, outsideTurn: 0, top: [] },
    unreadable: 0,
  };
  const sessions = new Map<string, Session>();
  const hinted = new Set<string>();
  const missedTimes = new Map<number, number>();
  const promptWhole = new Map<string, boolean>();
  const session = (id: string): Session => {
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { turn: null, prior: "", handedIds: new Set() }));
    return s;
  };
  const close = (t: Turn | null): void => {
    if (!t) return;
    if (t.hint === "pointer") { u.pointer.turns++; if (t.pointerRecalled) u.pointer.recalled++; }
    for (const h of t.handed) {
      if (h.status === "pulled") u.facts.pulled++;
      else if (h.status === "echoed") u.facts.echoed++;
      // No tool call at all: a prose answer (or a probe) shows nothing either way.
      else if (h.anchors.length && t.tools) u.facts.noTrace++;
      else u.facts.cannotTell++;
    }
  };

  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    const relevant = e.eventType === "UserPromptSubmit" || e.eventType === "PromptHint" || e.eventType === "Recall"
      || ((e.eventType === "PostToolUse" || e.eventType === "PostToolUseFailure") && e.agent !== "opengate");
    if (!relevant) continue;
    const p = parse(e);
    if (!p) { u.unreadable++; continue; }
    const s = session(e.sessionId);

    if (e.eventType === "UserPromptSubmit") {
      close(s.turn);
      u.prompts++;
      // A prompt kept only as a truncation head cannot rule out that the operator typed a term.
      promptWhole.set(e.sessionId, typeof p.prompt === "string");
      s.turn = { hint: "none", pointerRecalled: false, handed: [], tools: 0 };
      s.prior += `\n${JSON.stringify(p.prompt ?? "").toLowerCase()}`;
      continue;
    }

    if (e.eventType === "PromptHint") {
      const t = s.turn;
      const returned = ids(p.returned);
      if (p.mode === "facts") u.hints.facts++; else u.hints.pointer++;
      hinted.add(e.sessionId);
      if (!t) continue;
      if (p.mode !== "facts") { t.hint = "pointer"; continue; }
      t.hint = "facts";
      for (const id of returned) {
        u.facts.handed++;
        s.handedIds.add(id);
        // A term the operator typed, or the agent already used, is not the hint's doing.
        const own = promptWhole.get(e.sessionId) ? anchors(factText(id) ?? "").filter((a) => !s.prior.includes(a.toLowerCase())) : [];
        t.handed.push({ id, anchors: own, status: "pending" });
      }
      continue;
    }

    if (e.eventType === "Recall") {
      if (!AGENT_PULLS.has(String(p.via))) continue; // the hint's own receipt, the phone
      const t = s.turn;
      if (!t) { u.missed.outsideTurn++; continue; }
      if (t.hint === "pointer") t.pointerRecalled = true;
      let missed = 0;
      for (const id of ids(p.returned)) {
        for (const h of t.handed) if (h.id === id) h.status = "pulled";
        if (t.hint === "pointer" || s.handedIds.has(id)) continue;
        missed++;
        missedTimes.set(id, (missedTimes.get(id) ?? 0) + 1);
      }
      if (missed) {
        u.missed.pulls++;
        u.missed.facts += missed;
        if (t.hint === "facts") u.missed.hintSpoke++; else u.missed.hintSilent++;
      }
      continue;
    }

    // A tool call: only what the agent typed, never what came back.
    const input = p.tool_input;
    const typed = input === undefined ? "" : JSON.stringify(input);
    const t = s.turn;
    if (t) {
      t.tools++;
      for (const h of t.handed) {
        if (h.status === "pulled") continue;
        if (whyNames(e.toolName, input, h.id)) h.status = "pulled";
        else if (h.status === "pending" && h.anchors.some((a) => typed.includes(a))) h.status = "echoed";
      }
    }
    s.prior += `\n${typed.toLowerCase()}`;
  }
  for (const s of sessions.values()) close(s.turn);

  u.hints.sessions = hinted.size;
  u.missed.top = [...missedTimes.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, TOP_MISSED)
    .map(([id, times]) => ({ id, times }));
  return u;
}

const pct = (n: number, d: number): string => (d ? `~${Math.round((100 * n) / d)}%` : "—");

export function renderHintUsage(u: HintUsage, days: number, factText: (id: number) => string | null = () => null): string {
  const f = u.facts;
  const measurable = f.pulled + f.echoed + f.noTrace;
  const out = [
    `Prompt hint usage — last ${days} days (model-free, from receipts)`,
    `  hints          ${u.hints.facts + u.hints.pointer} in ${u.hints.sessions} session(s): facts ${u.hints.facts} · pointer ${u.hints.pointer}`,
  ];
  if (u.pointer.turns) out.push(`  pointer        recalled after ${u.pointer.recalled} of ${u.pointer.turns} pointer turn(s) (${pct(u.pointer.recalled, u.pointer.turns)})`);
  out.push(
    `  facts handed   ${f.handed}: asked for again ${f.pulled} · echoed in a later tool call ${f.echoed} · no trace ${f.noTrace} · cannot tell ${f.cannotTell}`,
    `                 visibly used ${pct(f.pulled + f.echoed, measurable)} of the ${measurable} that could show it`,
    `  never handed   ${u.missed.pulls} recall(s) by the agent found facts no hint in the session had handed (${u.missed.facts} between them):`,
    `                 the hint was silent on that turn ${u.missed.hintSilent} · it spoke with other facts ${u.missed.hintSpoke}`,
  );
  if (u.missed.outsideTurn) out.push(`                 ${u.missed.outsideTurn} recall(s) outside any prompt turn, not counted`);
  if (u.missed.top.length) {
    out.push("  most often found that way:");
    for (const m of u.missed.top) {
      const text = factText(m.id);
      out.push(`    #${m.id} ×${m.times}${text ? `  ${redact(text).replace(/\s+/g, " ").slice(0, 90)}` : ""}`);
    }
  }
  if (u.unreadable) out.push(`  ${u.unreadable} event(s) could not be read (sealed or not JSON) and were skipped`);
  out.push(
    "",
    "'Used' counts only what the agent typed into a tool call in the hinted turn — a later recall, a why on the id,",
    "or a path/identifier from the fact that was not already in the session. The agent's prose answer is not in the",
    "ledger, so the true rate is at least this. Read-only; nothing was recorded.",
  );
  return out.join("\n");
}
