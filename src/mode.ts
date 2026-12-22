/**
 * Operating mode (`opengate mode`): normal or incident.
 *
 * INCIDENT is the switch for "something is wrong, stop trusting in bulk". While it is on:
 *   - blanket and trust-all approvals are SUSPENDED: they pass nothing, and a new one cannot be opened
 *     (standing.ts). They are not revoked: back in normal mode, a grant that has not expired works again.
 *     A standing grant for one exact call still passes — the operator approved that call by name.
 *   - a REMOTE model call is refused before any socket (models/ask.ts); a local model still answers.
 *   - the approval Telegram chats get one notice per change (mode-cmd.ts).
 * It is weaker than `opengate halt` on purpose: agents keep working, every ask goes to a person again.
 *
 * The state is the ledger: the newest `ModeChanged` receipt decides, so there is no state file to edit and
 * every change is in the hash chain. Turning incident ON only tightens and is open to every actor and the
 * phone. Turning it OFF is a person's decision: only the operator's own terminal (actor.ts: no agent
 * variable, a real TTY). A refused change leaves a `ModeChangeRefused` receipt.
 *
 * Tamper-evident, not tamper-proof (CLAUDE.md rule 3): a process that can append to the ledger can append a
 * `ModeChanged`. This module imports nothing from src/models: the gate path loads it.
 */
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";

export type OperatingMode = "normal" | "incident";
export const MODES: readonly OperatingMode[] = ["normal", "incident"];

export type ModeView = {
  mode: OperatingMode;
  /** ISO time of the change that set it; null when the mode was never changed (normal from the start). */
  since: string | null;
  by: string | null; via: string | null; reason: string | null;
  /** The `ModeChanged` receipt, or null. */
  event: number | null;
};

export type ModeChange =
  | { ok: true; changed: boolean; from: OperatingMode; view: ModeView }
  | { ok: false; code: "human-only" | "bad-mode" | "ledger"; message: string; receipt: number | null };

const parse = (e: LedgerEvent): Record<string, unknown> => { try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; } };
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v ? redact(v).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null);
const isMode = (v: unknown): v is OperatingMode => v === "normal" || v === "incident";

/** The mode in force. A `ModeChanged` receipt whose target cannot be read counts as incident (fail-closed). One indexed lookup. */
export function currentMode(ledger: Ledger): ModeView {
  const last = ledger.lastModeChange();
  if (!last) return { mode: "normal", since: null, by: null, via: null, reason: null, event: null };
  const p = parse(last);
  return { mode: isMode(p.to) ? p.to : "incident", since: last.ts, by: text(p.by, 64), via: text(p.via, 32), reason: text(p.reason, 300), event: last.id };
}

/** True while incident mode is on. Throws when the ledger cannot be read: callers treat that as "do not trust in bulk". */
export const incidentOn = (ledger: Ledger): boolean => currentMode(ledger).mode === "incident";

/**
 * Change the mode. `actor` is who asks (actor.ts) and `via` the surface ("cli", "telegram").
 * To incident: anyone. To normal: only `actor === "operator"` through the CLI.
 */
export function changeMode(ledger: Ledger, a: { to: string; actor: string; via: string; reason?: string | null; sessionId?: string; cwd?: string | null }): ModeChange {
  const base = { agent: "opengate", sessionId: a.sessionId ?? `${a.via}-mode`, ...(a.cwd ? { cwd: a.cwd } : {}) };
  const refuse = (code: "human-only" | "bad-mode", message: string, from: OperatingMode | null): ModeChange => {
    let receipt: number | null = null;
    try { receipt = ledger.append({ ...base, eventType: "ModeChangeRefused", payload: { to: String(a.to).slice(0, 32), from, by: a.actor.slice(0, 64), via: a.via.slice(0, 32), why: code } }).id; } catch { /* the refusal stands without its receipt */ }
    return { ok: false, code, message, receipt };
  };
  if (!isMode(a.to)) return refuse("bad-mode", `"${String(a.to).slice(0, 32)}" is not a mode — say normal or incident`, null);
  let before: ModeView;
  try { before = currentMode(ledger); } catch { return { ok: false, code: "ledger", message: "the ledger cannot be read, so the mode cannot be changed", receipt: null }; }
  if (before.mode === a.to) return { ok: true, changed: false, from: before.mode, view: before };
  if (a.to === "normal" && !(a.actor === "operator" && a.via === "cli")) {
    return refuse("human-only", "incident mode is ended by a person: run `opengate mode normal` in your own terminal (not through an agent, not from the phone)", before.mode);
  }
  try {
    ledger.append({ ...base, eventType: "ModeChanged", payload: { from: before.mode, to: a.to, by: a.actor.slice(0, 64), via: a.via.slice(0, 32), reason: text(a.reason, 300) } });
  } catch {
    return { ok: false, code: "ledger", message: "the mode change could not be written to the ledger — nothing changed", receipt: null };
  }
  return { ok: true, changed: true, from: before.mode, view: currentMode(ledger) };
}

const hm = (iso: string | null): string => (iso ? `${iso.slice(0, 16).replace("T", " ")}Z` : "?");

/** One line for status surfaces (doctor, status, `mode`). Null in normal mode. */
export function modeLine(v: ModeView): string | null {
  if (v.mode !== "incident") return null;
  return `INCIDENT mode since ${hm(v.since)} (by ${v.by ?? "?"} via ${v.via ?? "?"}${v.reason ? ` — ${v.reason}` : ""}): blanket and trust-all approvals are suspended, remote model calls are refused`;
}

/** The notice the approval chats get, once per change. */
export function modeNotice(v: ModeView, from: OperatingMode): string {
  if (v.mode === "incident") {
    return `Golden Gate: INCIDENT mode is ON (by ${v.by ?? "?"} via ${v.via ?? "?"}${v.reason ? ` — ${v.reason}` : ""}). Blanket and trust-all approvals are suspended, remote model calls are refused; every ask comes to you. End it in your own terminal: opengate mode normal`;
  }
  return `Golden Gate: back to NORMAL mode (was ${from}; by ${v.by ?? "?"}). Blanket and trust-all approvals that have not expired work again.`;
}
