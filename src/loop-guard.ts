/**
 * Loop guard (döngü bekçisi) — SHADOW: it records, it never blocks.
 *
 * After the gate has decided a call and written its `GateDecision`, the guard looks at the tail of the ledger for
 * the same call (same session, same tool, same input — `loop_key`, a digest; no input text) inside a window:
 *
 *   denied-repeat   the identical call was denied or asked `denied` times (default 3) — an agent retrying a refusal
 *   call-repeat     the identical call was decided `calls` times (default 12), whatever the answers — a tool loop
 *
 * When a threshold is reached it writes ONE `LoopSuspected` receipt per call and window (kind, count, threshold,
 * window, first and last decision ids). Nothing else happens: the decision was already made and is not changed, the
 * agent is told nothing, and a failure here is swallowed (fail-open — this is the recorder's contract, not the gate's).
 *
 * Bounded cost: it reads only decisions among the newest LOOKBACK_IDS events, so a loop slower than that tail is
 * not seen (under-report rather than slow the gate). Two different calls never share a key; the same call sent with
 * its arguments in another order has another key (also under-report).
 *
 * Home policy: `"loopGuard": { "mode": "off" }` switches it off; `window` ("10m"), `denied` and `calls` move the
 * thresholds. There is no blocking mode yet — any other `mode` value is shadow. Thresholds are a first guess: the
 * point of the shadow period is to count false alarms before anything is enforced.
 */
import { createHash } from "node:crypto";
import type { Ledger, LedgerEvent } from "./ledger.ts";

export const LOOP_WINDOW_MS = 10 * 60_000;
export const LOOP_DENIED = 3;
export const LOOP_CALLS = 12;
/** How far back (in event ids) the guard reads. */
export const LOOKBACK_IDS = 400;

export type LoopConfig = { on: boolean; windowMs: number; denied: number; calls: number };
export type LoopKind = "denied-repeat" | "call-repeat";
export type LoopPolicy = { loopGuard?: { mode?: unknown; window?: unknown; denied?: unknown; calls?: unknown } };

const spanMs = (v: unknown): number | null => {
  const m = typeof v === "string" ? /^(\d+)\s*(s|m|h)$/i.exec(v.trim()) : null;
  if (!m) return null;
  const ms = Number(m[1]) * (m[2]!.toLowerCase() === "s" ? 1000 : m[2]!.toLowerCase() === "m" ? 60_000 : 3_600_000);
  return ms >= 10_000 && ms <= 24 * 3_600_000 ? ms : null;
};
const count = (v: unknown, fallback: number): number => (Number.isInteger(v) && (v as number) >= 2 && (v as number) <= 10_000 ? (v as number) : fallback);

/** The guard's settings from the HOME policy. A value out of range keeps the default. */
export function loopConfig(policy: LoopPolicy | undefined): LoopConfig {
  const g = policy?.loopGuard;
  return { on: g?.mode !== "off", windowMs: spanMs(g?.window) ?? LOOP_WINDOW_MS, denied: count(g?.denied, LOOP_DENIED), calls: count(g?.calls, LOOP_CALLS) };
}

/** A digest of the call: tool + input. 16 hex characters; the input itself is never stored. */
export function loopKey(toolName: string, toolInput: unknown): string {
  let text: string;
  try { text = JSON.stringify(toolInput) ?? "null"; } catch { text = "unserializable"; }
  return createHash("sha256").update(toolName).update("\u0000").update(text).digest("hex").slice(0, 16);
}

const parse = (e: LedgerEvent): Record<string, unknown> => { try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; } };
const refused = (p: Record<string, unknown>): boolean => p.decision === "deny" || p.decision === "ask" || p.policy_action === "ask";

export type LoopObservation = { sessionId: string; agent: string; toolName: string; key: string; /** The `GateDecision` just written. */ eventId: number; now?: number };

/**
 * Look for a loop that the decision just written completes. Returns the `LoopSuspected` receipt's payload when one
 * was written, else null. Never throws.
 */
export function observeLoop(ledger: Ledger, cfg: LoopConfig, o: LoopObservation): { kind: LoopKind; count: number } | null {
  if (!cfg.on) return null;
  try {
    const now = o.now ?? Date.now();
    const from = now - cfg.windowMs;
    const after = Math.max(0, o.eventId - LOOKBACK_IDS);
    // The key is searched in the stored text first: only decisions of this very call are parsed.
    const same = ledger.ofTypeAfter("GateDecision", after).filter((e) => e.id <= o.eventId && e.sessionId === o.sessionId && e.payload !== null && e.payload.includes(o.key) && Date.parse(e.ts) >= from).map((e) => ({ e, p: parse(e) })).filter((x) => x.p.loop_key === o.key);
    if (same.length < Math.min(cfg.denied, cfg.calls)) return null;
    const denied = same.filter((x) => refused(x.p));
    // The refusal loop is the sharper finding: it is looked at first when both thresholds are met.
    const found: Array<{ kind: LoopKind; hits: typeof same; threshold: number }> = [];
    if (denied.length >= cfg.denied && refused(same.at(-1)!.p)) found.push({ kind: "denied-repeat", hits: denied, threshold: cfg.denied });
    if (same.length >= cfg.calls) found.push({ kind: "call-repeat", hits: same, threshold: cfg.calls });
    if (!found.length) return null;
    // One receipt per call, kind and window.
    const recorded = new Set(ledger.ofTypeAfter("LoopSuspected", after).filter((e) => e.sessionId === o.sessionId && Date.parse(e.ts) >= from).map(parse).filter((p) => p.key === o.key).map((p) => p.kind));
    const next = found.find((f) => !recorded.has(f.kind));
    if (!next) return null;
    ledger.append({
      agent: o.agent, sessionId: o.sessionId, eventType: "LoopSuspected", toolName: o.toolName,
      payload: { kind: next.kind, key: o.key, count: next.hits.length, threshold: next.threshold, windowS: Math.round(cfg.windowMs / 1000), first: next.hits[0]!.e.id, last: o.eventId, shadow: true },
    }, o.now !== undefined ? { ts: new Date(o.now).toISOString() } : {});
    return { kind: next.kind, count: next.hits.length };
  } catch {
    return null;
  }
}

/** The seam gate-cmd.ts hands the gate: a key for the receipt and an observer for after it is written. */
export function loopGuardFor(ledger: Ledger, policy: LoopPolicy | undefined): { key: (toolName: string, toolInput: unknown) => string; observe: (o: LoopObservation) => void } | null {
  const cfg = loopConfig(policy);
  if (!cfg.on) return null;
  return { key: loopKey, observe: (o) => { observeLoop(ledger, cfg, o); } };
}

export type LoopSummary = { days: number; total: number; denied: number; calls: number; sessions: number; top: { kind: LoopKind; tool: string; count: number; event: number } | null };

/** What the guard recorded in the last `days` (doctor's line). */
export function loopSummary(ledger: Ledger, opts: { days?: number; now?: number } = {}): LoopSummary {
  const days = opts.days ?? 7, now = opts.now ?? Date.now();
  const from = now - days * 86_400_000;
  const rows = ledger.ofTypeAfter("LoopSuspected", 0).filter((e) => { const t = Date.parse(e.ts); return t >= from && t <= now; }).map((e) => ({ e, p: parse(e) }));
  const top = rows.reduce<LoopSummary["top"]>((best, x) => {
    const n = typeof x.p.count === "number" ? x.p.count : 0;
    return !best || n > best.count ? { kind: x.p.kind === "denied-repeat" ? "denied-repeat" : "call-repeat", tool: (x.e.toolName ?? "?").slice(0, 64), count: n, event: x.e.id } : best;
  }, null);
  return { days, total: rows.length, denied: rows.filter((x) => x.p.kind === "denied-repeat").length, calls: rows.filter((x) => x.p.kind === "call-repeat").length, sessions: new Set(rows.map((x) => x.e.sessionId)).size, top };
}

export function loopDoctorLine(cfg: LoopConfig, s: LoopSummary | null): string {
  if (!cfg.on) return "off (loopGuard.mode: \"off\") — repeated identical calls are not recorded";
  const rule = `shadow — records, never blocks: the same call denied/asked ${cfg.denied}× or decided ${cfg.calls}× within ${Math.round(cfg.windowMs / 60_000)} min`;
  if (!s) return rule;
  if (!s.total) return `${rule}; 0 suspected in the last ${s.days} d`;
  return `${rule}; ${s.total} suspected in the last ${s.days} d (${s.denied} refusal loop(s), ${s.calls} call loop(s), ${s.sessions} session(s))${s.top ? ` — largest: ${s.top.tool} ×${s.top.count}, opengate why event ${s.top.event}` : ""}`;
}
