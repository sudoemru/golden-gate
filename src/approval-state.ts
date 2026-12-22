/**
 * Reading approval requests back out of the ledger, whatever channel asked.
 *
 * `approver-panel.ts` lists panel-routed requests; Telegram-routed ones carry
 * `via:"telegram"`, deferred (Hermes) ones `via:"panel"`. The phone paths
 * (signed Telegram callback, one-time web link) must answer any of them, so
 * they read through here. The ledger is the only state: a request is live if
 * it has no `ApprovalDecision` and has not expired.
 */
import type { Ledger } from "./ledger.ts";
import { approvalDuties } from "./duties.ts";
import { redact } from "./redact.ts";
import { commandHash, eqHash, linkHash } from "./approval-sign.ts";

/** Longest window any request can have (deferred pending is capped at 1 h). */
const LOOKBACK_MS = 61 * 60_000;
export const MAX_WEB_FAILURES = 5;

export type ApprovalRecord = {
  nonce: string; requestId: number; via: string; askedAt: string; expiresAt: number;
  toolName: string; summary: string; reason: string; risk?: string; harness?: string;
  cmdHash: string; linkHash?: string;
  /** A teammate's ask mirrored into this ledger (team-bridge.ts): answering it signs a team approval with this device's key. */
  team?: boolean;
  /** The named team hub a mirrored team ask came from (absent: the default hub, or not a team ask). */
  hub?: string;
  /** The gate-recorded fingerprint of the call (standing.ts): present when 1 gün / 7 gün can be offered for this ask. */
  standing?: boolean;
};

export type Row = { id: number; ts: string; event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

export function liveApprovals(ledger: Ledger, now = Date.now()): ApprovalRecord[] {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const rows = ledger.database
    // `id >= (first id inside the window)` lets SQLite start the primary-key walk there instead of scanning the whole
    // table (measured 95 ms -> ~1 ms on a 95k-event ledger; the panel polls this every few seconds). The ts index finds the
    // window's first row; 1000 ids of slack cover rows whose ts is not monotonic in id (sync imports).
    .prepare("SELECT id, ts, event_type, payload FROM events WHERE id >= COALESCE((SELECT id FROM events WHERE ts >= ? ORDER BY ts LIMIT 1), 9223372036854775000) - 1000 AND ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id")
    .all(since, since) as Row[];
  return foldApprovals(rows, now);
}

/** The pure half: ask/answer rows (oldest first, already inside the window) to the asks still open at `now`. The web panel feeds it rows it keeps in memory. */
export function foldApprovals(rows: readonly Row[], now: number): ApprovalRecord[] {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const decided = new Set<string>();
  const asked: ApprovalRecord[] = [];
  for (const r of rows) {
    if (r.ts < since) continue;
    const p = parse(r.payload);
    if (typeof p.nonce !== "string") continue;
    if (r.event_type === "ApprovalDecision") { decided.add(p.nonce); continue; }
    if (typeof p.expiresAt !== "number") continue;
    const toolName = String(p.toolName ?? ""), summary = String(p.summary ?? "");
    asked.push({
      nonce: p.nonce, requestId: r.id, via: String(p.via ?? "?"), askedAt: r.ts, expiresAt: p.expiresAt,
      toolName, summary, reason: String(p.reason ?? ""),
      ...(typeof p.risk === "string" ? { risk: p.risk } : {}),
      ...(typeof p.harness === "string" ? { harness: p.harness } : {}),
      cmdHash: typeof p.cmdHash === "string" ? p.cmdHash : commandHash(toolName, summary),
      ...(typeof p.linkHash === "string" ? { linkHash: p.linkHash } : {}),
      ...(p.team === true ? { team: true } : {}),
      ...(typeof p.hub === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(p.hub) ? { hub: p.hub } : {}),
      ...(p.standing && typeof p.standing === "object" ? { standing: true } : {}),
    });
  }
  return asked.filter((a) => !decided.has(a.nonce) && a.expiresAt > now);
}

export const findLive = (ledger: Ledger, nonce: string, now = Date.now()): ApprovalRecord | null =>
  liveApprovals(ledger, now).find((a) => a.nonce === nonce) ?? null;

/** The live request this one-time link token belongs to. Compares hashes, never the token. */
export function findByLink(ledger: Ledger, token: string, now = Date.now()): ApprovalRecord | null {
  const h = linkHash(token);
  return liveApprovals(ledger, now).find((a) => a.linkHash !== undefined && eqHash(a.linkHash, h)) ?? null;
}

export function webFailures(ledger: Ledger, nonce: string, now = Date.now()): number {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const rows = ledger.database.prepare("SELECT payload FROM events WHERE ts >= ? AND event_type = 'ApprovalWebRefused'").all(since) as Array<{ payload: string | null }>;
  return rows.filter((r) => parse(r.payload).nonce === nonce).length;
}

export function noteWebRefused(ledger: Ledger, nonce: string, why: string): void {
  ledger.append({ agent: "opengate", sessionId: "web-approval", eventType: "ApprovalWebRefused", payload: { nonce, why } });
}

export type Decided = { ok: true } | { ok: false; message: string };

/** Append the decision, once: refused unless the request is still live. */
export function recordDecision(ledger: Ledger, nonce: string, decision: "approve" | "deny", via: string, now = Date.now()): Decided {
  const rec = findLive(ledger, nonce, now);
  if (!rec) return { ok: false, message: "no longer waiting" };
  ledger.append({ agent: "opengate", sessionId: `${via}-approval`, eventType: "ApprovalDecision", payload: { nonce, decision, via, ...approvalDuties(ledger, nonce, via) } });
  return { ok: true };
}

/** What a channel may show about a request: redacted and clipped. */
export const shown = (a: ApprovalRecord) => ({
  toolName: redact(a.toolName), summary: redact(a.summary).slice(0, 400), reason: redact(a.reason).slice(0, 300),
  ...(a.risk ? { risk: redact(a.risk) } : {}), harness: a.harness ?? "claude-code",
});
