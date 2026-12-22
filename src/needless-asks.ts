/**
 * `opengate asks --needless` — which questions the gate asked that the operator answered without thinking.
 *
 * Counted from approval receipts only. An ask is NEEDLESS when it was approved and either
 *   quick:  the approval came within `quickSeconds` of the question, or
 *   repeat: the identical call (same tool, same text) had already been approved earlier in the window —
 * and the identical call was never denied in the window (one denial means the question was worth asking).
 * An approval surface cannot edit a call, so an approval is always of the call as it was asked.
 *
 * Two flows are read: remote approvals (`ApprovalRequested` → `ApprovalDecision`, joined on the nonce: Telegram,
 * panel, mail, web, terminal) and in-session codes (`ApprovalPending` → `ApprovalApproved`). The second carries no
 * command text and no rule, only a fingerprint of the call, so it is counted and never gets a suggestion.
 *
 * The report SUGGESTS a narrow, timed allow for a repeated Bash command; it writes nothing. What it does not know:
 * whether the operator read the question (a quick tap is evidence, not proof), and asks that never reached a person
 * (denied without asking in a mode that cannot ask — `opengate gate --report` counts those).
 *
 * Every string shown passes redact(). Model-free, read-only, no receipt.
 */
import { createHash } from "node:crypto";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";

export const QUICK_SECONDS = 10;

export type NeedlessGroup = {
  /** Fingerprint of the identical call. */
  key: string;
  tool: string;
  /** The rule's reason as the question showed it; "" when the receipt holds none. */
  reason: string;
  /** The call as asked (redacted, clipped); "" for in-session codes. */
  example: string;
  flow: "remote" | "session-code";
  asks: number; approved: number; denied: number; unanswered: number;
  quick: number; repeat: number;
  /** Asks counted as needless (quick or repeat, each ask once). 0 when the call was denied even once. */
  needless: number;
  /** Median time from question to approval, in ms; null with no approval. */
  medianApproveMs: number | null;
  /** A command to run in your own terminal, or null when no narrow rule can be derived. Never applied by us. */
  suggestion: string | null;
  /** The newest question's event id (`opengate why event <id>`). */
  lastEvent: number;
};

export type NeedlessReport = {
  days: number; quickSeconds: number; from: string;
  asks: { total: number; approved: number; denied: number; unanswered: number };
  needless: { total: number; quick: number; repeat: number; /** Of the answered asks; null when none was answered. */ share: number | null };
  /** Per rule reason, most needless first. */
  byReason: Array<{ reason: string; asks: number; approved: number; denied: number; needless: number }>;
  /** Identical calls, most needless first. */
  groups: NeedlessGroup[];
};

type Ask = { id: number; at: number; key: string; tool: string; reason: string; example: string; flow: NeedlessGroup["flow"]; outcome: "approved" | "denied" | "unanswered"; ms: number | null };

const json = (e: LedgerEvent): Record<string, unknown> => { try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; } };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : Math.round((s[s.length / 2 - 1]! + s[s.length / 2]!) / 2);
};

/** Single-quote a string for a POSIX shell. */
const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A timed allow for exactly this Bash command, as a command line — or null. Only for a command the receipt holds
 * whole: not clipped, nothing masked, one line. `policy allow` anchors the pattern to one simple command itself.
 */
export function suggestRule(tool: string, example: string, days: number): string | null {
  if (tool !== "Bash") return null;
  const cmd = example.startsWith("Bash: ") ? example.slice(6) : example;
  if (!cmd.trim() || cmd.length > 200 || cmd.endsWith("…") || cmd.includes("[redacted") || /[\r\n]/.test(cmd)) return null;
  const pattern = cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `opengate policy allow ${shq(pattern)} --for ${Math.max(1, Math.min(30, days))}d`;
}

export function needlessAsks(ledger: Ledger, opts: { days?: number; quickSeconds?: number; now?: number; limit?: number; /** Start of the window in epoch ms, instead of `days` back from now (the morning summary's hours). */ since?: number } = {}): NeedlessReport {
  const days = Math.max(1, Math.min(90, Math.floor(opts.days ?? 7)));
  const quickSeconds = Math.max(1, Math.min(600, opts.quickSeconds ?? QUICK_SECONDS));
  const now = opts.now ?? Date.now();
  const from = opts.since !== undefined && Number.isFinite(opts.since) ? opts.since : now - days * 86_400_000;
  const inWindow = (e: LedgerEvent): boolean => { const t = Date.parse(e.ts); return t >= from && t <= now; };
  const asks: Ask[] = [];

  // Remote approvals: question and answer share a nonce. The first answer decides.
  const answers = new Map<string, { at: number; approve: boolean }>();
  for (const e of ledger.ofTypeAfter("ApprovalDecision", 0)) {
    const p = json(e), nonce = str(p.nonce);
    if (!nonce || answers.has(nonce)) continue;
    answers.set(nonce, { at: Date.parse(e.ts), approve: p.decision === "approve" || p.decision === "allow" });
  }
  const seen = new Set<string>();
  for (const e of ledger.ofTypeAfter("ApprovalRequested", 0)) {
    if (!inWindow(e)) continue;
    const p = json(e), nonce = str(p.nonce);
    if (!nonce || seen.has(nonce)) continue;
    seen.add(nonce);
    const summary = redact(str(p.summary));
    const tool = str(p.toolName) || (/^([A-Za-z][\w.-]{0,63}): /.exec(summary)?.[1] ?? "?");
    const at = Date.parse(e.ts);
    const a = answers.get(nonce);
    asks.push({
      id: e.id, at, tool, reason: redact(str(p.reason)).slice(0, 120), example: summary.slice(0, 300), flow: "remote",
      key: str(p.cmdHash) || createHash("sha256").update(`${tool}\u0000${summary}`).digest("hex").slice(0, 16),
      outcome: !a ? "unanswered" : a.approve ? "approved" : "denied", ms: a && a.at >= at ? a.at - at : null,
    });
  }

  // In-session codes: the approval names the pending event's id.
  const approvedAt = new Map<number, number>();
  for (const e of ledger.ofTypeAfter("ApprovalApproved", 0)) {
    const id = Number(json(e).pending);
    if (Number.isInteger(id) && !approvedAt.has(id)) approvedAt.set(id, Date.parse(e.ts));
  }
  for (const e of ledger.ofTypeAfter("ApprovalPending", 0)) {
    if (!inWindow(e)) continue;
    const call = str(json(e).call);
    if (!call) continue;
    const at = Date.parse(e.ts), ok = approvedAt.get(e.id);
    asks.push({ id: e.id, at, tool: e.toolName ?? "?", reason: "", example: "", flow: "session-code", key: `code:${call.slice(0, 16)}`, outcome: ok !== undefined ? "approved" : "unanswered", ms: ok !== undefined && ok >= at ? ok - at : null });
  }

  asks.sort((a, b) => a.at - b.at || a.id - b.id);
  const groups = new Map<string, NeedlessGroup & { times: number[] }>();
  for (const a of asks) {
    const g = groups.get(a.key) ?? { key: a.key, tool: a.tool, reason: a.reason, example: a.example, flow: a.flow, asks: 0, approved: 0, denied: 0, unanswered: 0, quick: 0, repeat: 0, needless: 0, medianApproveMs: null, suggestion: null, lastEvent: a.id, times: [] };
    g.asks++;
    g.lastEvent = Math.max(g.lastEvent, a.id);
    if (a.outcome === "denied") g.denied++;
    else if (a.outcome === "unanswered") g.unanswered++;
    else {
      const isQuick = a.ms !== null && a.ms <= quickSeconds * 1000;
      const isRepeat = g.approved > 0;
      g.approved++;
      if (a.ms !== null) g.times.push(a.ms);
      if (isQuick) g.quick++;
      if (isRepeat) g.repeat++;
      if (isQuick || isRepeat) g.needless++;
    }
    groups.set(a.key, g);
  }
  const out: NeedlessGroup[] = [];
  for (const { times, ...g } of groups.values()) {
    if (g.denied > 0) g.needless = 0; // a call that was denied once was worth asking about
    g.medianApproveMs = median(times);
    if (g.needless >= 2 && g.flow === "remote") g.suggestion = suggestRule(g.tool, g.example, days);
    out.push(g);
  }
  out.sort((a, b) => b.needless - a.needless || b.asks - a.asks || b.lastEvent - a.lastEvent);

  const reasons = new Map<string, { reason: string; asks: number; approved: number; denied: number; needless: number }>();
  for (const g of out) {
    const reason = g.reason || (g.flow === "session-code" ? "(in-session code — the receipt holds no rule)" : "(no reason on the receipt)");
    const r = reasons.get(reason) ?? { reason, asks: 0, approved: 0, denied: 0, needless: 0 };
    r.asks += g.asks; r.approved += g.approved; r.denied += g.denied; r.needless += g.needless;
    reasons.set(reason, r);
  }
  const sum = (f: (g: NeedlessGroup) => number): number => out.reduce((n, g) => n + f(g), 0);
  const approved = sum((g) => g.approved), denied = sum((g) => g.denied);
  const needless = sum((g) => g.needless);
  const counted = out.filter((g) => g.denied === 0);
  return {
    days, quickSeconds, from: new Date(from).toISOString(),
    asks: { total: asks.length, approved, denied, unanswered: sum((g) => g.unanswered) },
    needless: { total: needless, quick: counted.reduce((n, g) => n + g.quick, 0), repeat: counted.reduce((n, g) => n + g.repeat, 0), share: approved + denied > 0 ? needless / (approved + denied) : null },
    byReason: [...reasons.values()].sort((a, b) => b.needless - a.needless || b.asks - a.asks),
    groups: out.slice(0, Math.max(1, Math.min(100, opts.limit ?? 10))),
  };
}

const secs = (ms: number | null): string => (ms === null ? "?" : ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

export function renderNeedless(r: NeedlessReport): string {
  const a = r.asks;
  const lines = [
    `Asks, last ${r.days} day(s): ${a.total} put to a person — ${a.approved} approved, ${a.denied} denied, ${a.unanswered} unanswered.`,
    a.approved + a.denied === 0
      ? "Needless: nothing to measure — no ask was answered in this window."
      : `Needless: ${r.needless.total} of ${a.approved + a.denied} answered (${Math.round((r.needless.share ?? 0) * 100)}%) — approved within ${r.quickSeconds} s (${r.needless.quick}) or a repeat of a call already approved (${r.needless.repeat}); a call denied even once is not counted.`,
  ];
  const reasons = r.byReason.filter((x) => x.needless > 0).slice(0, 5);
  if (reasons.length) {
    lines.push("By rule:");
    for (const x of reasons) lines.push(`  ${String(x.needless).padStart(3)} of ${x.asks} asks  ${x.reason}`);
  }
  const top = r.groups.filter((g) => g.needless > 0);
  if (top.length) {
    lines.push("Identical calls:");
    for (const g of top) {
      lines.push(`  ${String(g.needless).padStart(3)}×  ${g.example || `${g.tool} (in-session code; no command text on the receipt)`}`.slice(0, 200));
      lines.push(`        asked ${g.asks}×, approved ${g.approved}×, median ${secs(g.medianApproveMs)} to approve${g.reason ? ` · ${g.reason}` : ""} · receipt #${g.lastEvent}`);
      if (g.suggestion) lines.push(`        suggestion (your terminal; nothing was written): ${g.suggestion}`);
    }
    if (top.some((g) => g.suggestion)) lines.push("A suggestion is a timed allow for that exact command. Read it before running it: it stops the question for every agent until it expires.");
  }
  lines.push("Not counted here: asks that never reached a person (opengate gate --report).");
  return redact(lines.join("\n"));
}
