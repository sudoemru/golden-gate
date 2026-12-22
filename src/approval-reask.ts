/**
 * "Yeniden iste" — re-issue an expired request, identical, from the phone (H2).
 *
 * A deferred ask (Hermes; a parked Claude Code / Codex ask) that nobody answered inside `approvals.pending` is dead:
 * the agent was told to "retry the identical call", but what the ledger and the chat hold is a redacted 400-character
 * summary, and an agent that moved on (or a subagent that ended) cannot reproduce the call from that. Measured over 30
 * days: 47 of 325 requests (14.5%) ran out this way.
 *
 * So the expired message keeps ONE button. A tap re-issues the very same question under a new id and a fresh window:
 *
 *  - the new `ApprovalRequested` copies the old one's fingerprint, tool, (already redacted) summary, reason, command
 *    hash, use window and standing record — nothing comes from the tap, everything from the ledger;
 *  - the exact call itself never entered the ledger or the chat: it sits encrypted in `<home>/resume/<id>.seal`
 *    (sealed-resume.ts) and is re-sealed under the new id, so "Onayla ve çalıştır" / `opengate sealed run` and the
 *    agent's own identical retry all still mean the one call that was asked;
 *  - it approves NOTHING. The operator still has to answer the new message; the approval is still single-use and
 *    bound to the exact call. A re-ask can only put a question back, never take one away.
 *
 * Limits: only a deferred request with a recorded fingerprint, never a team ask; only one that expired UNANSWERED (a
 * denied or superseded request is not re-askable); at most once per request (`ApprovalReasked`, earliest receipt wins a
 * double tap); only within an hour of the expiry (the seal is kept two hours from the ask, and the longest request
 * window is one hour, so the exact call is still on disk). If the same call is already waiting again
 * (the agent retried by itself), no second request is made.
 */
import { randomBytes } from "node:crypto";
import type { Ledger } from "./ledger.ts";
import { commandHash, signReask } from "./approval-sign.ts";

/**
 * How long after its expiry a request can still be re-asked. One hour: with the longest request window (60m) that is
 * two hours after the ask — the lifetime of its seal (sealed-resume.ts SEAL_KEEP_MS). The re-sealed call starts a new one.
 */
export const REASK_WINDOW_MS = 3600_000;
/** Longest request window (60m) on top of the re-ask window, plus slack. */
const LOOKBACK_MS = REASK_WINDOW_MS + 61 * 60_000;

type Row = { id: number; ts: string; event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

export type StoredRequest = {
  nonce: string; harness: string; fingerprint: string; toolName: string; summary: string; reason: string; cmdHash: string;
  expiresAt: number; useMs: number | undefined; standing: Record<string, unknown> | undefined;
};

/**
 * May this request payload ever get a re-ask button? Deferred, fingerprinted, with a command hash, and not a team ask —
 * neither a teammate's mirrored ask nor a local one that only the team's verdict releases (the hub knows the original id only).
 */
export function reaskable(p: Record<string, unknown>): boolean {
  return p.deferred === true && typeof p.fingerprint === "string" && typeof p.harness === "string" && p.harness !== "team" && p.team !== true && p.teamOnly !== true
    && typeof p.cmdHash === "string" && typeof p.nonce === "string" && typeof p.expiresAt === "number";
}

/** The signed button data for an expired request's message, or null when this request is not re-askable. */
export function reaskButton(secret: Buffer, p: Record<string, unknown>): string | null {
  return reaskable(p) ? signReask(secret, { nonce: p.nonce as string, cmdHash: p.cmdHash as string, expiresAt: p.expiresAt as number }) : null;
}

function load(ledger: Ledger, now: number): Row[] {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  return ledger.database
    .prepare("SELECT id, ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalReasked') ORDER BY id")
    .all(since) as Row[];
}

/** The stored request for a nonce, live or not — what `verifyReask` checks the signature against. */
export function storedRequest(ledger: Ledger, nonce: string, now = Date.now()): StoredRequest | null {
  for (const r of load(ledger, now)) {
    if (r.event_type !== "ApprovalRequested") continue;
    const p = parse(r.payload);
    if (p.nonce !== nonce || !reaskable(p)) continue;
    return {
      nonce, harness: p.harness as string, fingerprint: p.fingerprint as string, toolName: String(p.toolName ?? ""), summary: String(p.summary ?? ""),
      reason: String(p.reason ?? ""), cmdHash: p.cmdHash as string, expiresAt: p.expiresAt as number,
      useMs: typeof p.useMs === "number" ? p.useMs : undefined, standing: p.standing && typeof p.standing === "object" ? p.standing as Record<string, unknown> : undefined,
    };
  }
  return null;
}

export type Reissued =
  | { ok: true; created: true; nonce: string; request: StoredRequest }
  /** The identical call is already waiting again (the agent retried, or an earlier tap): nothing new was made. */
  | { ok: true; created: false; nonce: string }
  | { ok: false; reason: "unknown" | "tampered" | "still-waiting" | "answered" | "too-old" | "already-reasked"; message: string };

const no = (reason: Extract<Reissued, { ok: false }>["reason"], message: string): Reissued => ({ ok: false, reason, message });

/**
 * Re-issue request `nonce`. `pendingMs` is the window a NEW request gets today (`approvals.pending`); `reseal` moves the
 * sealed call to the new id (best effort — without it the agent's identical retry still passes after the approval).
 */
export function reissue(ledger: Ledger, nonce: string, a: { pendingMs: number; via: string; now?: number; reseal?: (oldNonce: string, newNonce: string, harness: string) => boolean }): Reissued {
  const now = a.now ?? Date.now();
  const req = storedRequest(ledger, nonce, now);
  if (!req) return no("unknown", "no such request, it is too old, or it cannot be re-asked (not a deferred ask)");
  if (commandHash(req.toolName, req.summary) !== req.cmdHash) return no("tampered", "the stored request no longer matches its hash");
  const rows = load(ledger, now);
  const decided = new Set<string>();
  let reasked = false;
  const sameCall: Array<{ nonce: string; expiresAt: number }> = [];
  for (const r of rows) {
    const p = parse(r.payload);
    if (typeof p.nonce !== "string") continue;
    if (r.event_type === "ApprovalDecision") decided.add(p.nonce);
    else if (r.event_type === "ApprovalReasked") { if (p.nonce === nonce) reasked = true; }
    else if (p.harness === req.harness && p.fingerprint === req.fingerprint && typeof p.expiresAt === "number") sameCall.push({ nonce: p.nonce, expiresAt: p.expiresAt });
  }
  if (decided.has(nonce)) return no("answered", "this request was answered; only one that ran out unanswered can be asked again");
  if (req.expiresAt > now) return no("still-waiting", "this request is still waiting for an answer");
  const waiting = sameCall.find((s) => s.nonce !== nonce && s.expiresAt > now && !decided.has(s.nonce));
  if (waiting) return { ok: true, created: false, nonce: waiting.nonce };
  if (reasked) return no("already-reasked", "this request was already asked again");
  if (now - req.expiresAt > REASK_WINDOW_MS) return no("too-old", "this request ran out more than an hour ago; the agent has to ask again itself");

  const next = randomBytes(12).toString("hex");
  // Claim first: two taps (two chats, a double press) race for one receipt, the earliest wins, and only the winner asks.
  const mark = ledger.append({ agent: "opengate", sessionId: `${a.via}-approval`, eventType: "ApprovalReasked", payload: { nonce, by: next, via: a.via } });
  const first = load(ledger, now).find((r) => r.event_type === "ApprovalReasked" && parse(r.payload).nonce === nonce);
  if (!first || first.id !== mark.id) return no("already-reasked", "this request was already asked again");
  const expiresAt = now + a.pendingMs;
  ledger.append({
    agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalRequested", toolName: req.toolName, cwd: null,
    payload: {
      via: "panel", harness: req.harness, deferred: true, nonce: next, fingerprint: req.fingerprint, expiresAt, ...(req.useMs !== undefined ? { useMs: req.useMs } : {}),
      toolName: req.toolName, summary: req.summary, reason: req.reason, cmdHash: req.cmdHash, ...(req.standing ? { standing: req.standing } : {}), reaskOf: nonce,
    },
  });
  try { a.reseal?.(nonce, next, req.harness); } catch { /* the seal is a convenience; the question is already back */ }
  return { ok: true, created: true, nonce: next, request: { ...req, nonce: next, expiresAt } };
}
