/**
 * What happened to an approval id — for the operator who typed `opengate approve <id>` from a phone and
 * needs one clear line back: what was approved and until when, or exactly why nothing was.
 *
 * Reads the ledger only (ApprovalRequested / ApprovalDecision / ApprovalDeferredConsumed). It decides
 * nothing: the decision itself stays in approver-panel.ts (`decideApproval`).
 */
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { DEFERRED_USE_MS, effectiveUseMs } from "./deferred-approval.ts";

const LOOKBACK_MS = 24 * 3600_000;

export type RequestView = {
  nonce: string;
  toolName: string;
  summary: string;
  deferred: boolean;
  fingerprint?: string;
  askedAt: number;
  expiresAt: number;
  /** The use window this request was asked with (deferred only). */
  useMs: number;
  decision?: { approve: boolean; at: number; via: string };
  consumedAt?: number;
};

type Row = { ts: string; event_type: string; payload: string | null };
const parse = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };

/** Every approval request of the last 24 h, oldest first, with its first answer and whether it was spent. */
export function requestViews(ledger: Ledger, now = Date.now()): RequestView[] {
  const since = new Date(now - LOOKBACK_MS).toISOString();
  const rows = ledger.database
    .prepare("SELECT ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalDeferredConsumed') ORDER BY id")
    .all(since) as Row[];
  const byNonce = new Map<string, RequestView>();
  const order: RequestView[] = [];
  for (const r of rows) {
    const p = parse(r.payload);
    if (typeof p.nonce !== "string") continue;
    const at = Date.parse(r.ts);
    if (r.event_type === "ApprovalRequested") {
      if (typeof p.expiresAt !== "number") continue;
      const v: RequestView = {
        nonce: p.nonce, toolName: String(p.toolName ?? ""), summary: String(p.summary ?? ""), deferred: p.deferred === true,
        ...(typeof p.fingerprint === "string" ? { fingerprint: p.fingerprint } : {}),
        askedAt: at, expiresAt: p.expiresAt, useMs: effectiveUseMs(p.useMs, Number.POSITIVE_INFINITY) === Number.POSITIVE_INFINITY ? DEFERRED_USE_MS : (p.useMs as number),
      };
      byNonce.set(p.nonce, v);
      order.push(v);
    } else {
      const v = byNonce.get(p.nonce);
      if (!v) continue;
      if (r.event_type === "ApprovalDecision") {
        if (!v.decision) v.decision = { approve: p.decision === "approve", at, via: String(p.via ?? "") };
      } else if (v.consumedAt === undefined) v.consumedAt = at;
    }
  }
  return order;
}

/** HH:MM in the host's zone, with the zone named: a phone user in another zone must not misread it. */
export const clock = (ms: number): string => {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const zone = off === 0 ? "UTC" : `UTC${off > 0 ? "+" : "-"}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${String(Math.abs(off) % 60).padStart(2, "0")}` : ""}`;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")} ${zone}`;
};

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)} min`;
};

/** "Bash: make deploy" already names the tool; do not say it twice. */
const oneLine = (v: RequestView): string => {
  const summary = redact(v.summary).replace(/\s+/g, " ").trim().slice(0, 100);
  const tool = redact(v.toolName);
  return summary.startsWith(`${tool}:`) || summary === tool ? summary : `${tool} ${summary}`.trim();
};

/** Until when an approval given at `at` lets the identical call run (deferred requests only). */
export const validUntil = (v: Pick<RequestView, "useMs" | "expiresAt">, at: number, configuredUseMs?: number): number =>
  at + Math.min(v.useMs, configuredUseMs ?? v.useMs);

/** The one result line printed after a successful `opengate approve|deny`. */
export function resultLine(v: RequestView, decision: "approve" | "deny", at: number, configuredUseMs?: number): string {
  const id = v.nonce.slice(0, 8);
  if (decision === "deny") return `denied ${id}: ${oneLine(v)}`;
  if (!v.deferred) return `approved ${id}: ${oneLine(v)} — the waiting agent continues now`;
  const until = validUntil(v, at, configuredUseMs);
  return `approved ${id}: ${oneLine(v)}, valid until ${clock(until)} (${ago(until - at)}) — the agent's identical retry passes once`;
}

/**
 * Why no request can be answered under this id: unknown, ambiguous, already answered, spent, or expired
 * (and, when the agent has since asked again for the same call, the id that is waiting now).
 */
export function explainNoRequest(ledger: Ledger, id: string, now = Date.now()): string {
  const want = id.trim().toLowerCase();
  const all = requestViews(ledger, now);
  const hits = all.filter((v) => v.nonce.startsWith(want));
  if (hits.length > 1) return `id ${want} matches more than one request — give more of it (opengate approvals)`;
  const v = hits[0];
  if (!v) return `no request with id ${want} in the last 24 h — check the id (opengate approvals lists what is waiting)`;
  const newer = v.fingerprint ? all.filter((o) => o.nonce !== v.nonce && o.fingerprint === v.fingerprint && o.askedAt >= v.askedAt && !o.decision && o.expiresAt > now).at(-1) : undefined;
  const hint = newer ? ` The agent has asked again for the same call: answer ${newer.nonce.slice(0, 8)} instead.` : " Ask the agent to retry the identical call; it gets a fresh id.";
  const id8 = v.nonce.slice(0, 8);
  if (v.decision) {
    const what = v.decision.approve ? "approved" : "denied";
    const spent = v.consumedAt !== undefined ? " and already used" : v.decision.approve && v.deferred && validUntil(v, v.decision.at) <= now ? ` and it lapsed at ${clock(validUntil(v, v.decision.at))}` : "";
    if (v.decision.via === "superseded") {
      const live = all.filter((o) => o.nonce !== v.nonce && o.toolName === v.toolName && o.summary === v.summary && !o.decision && o.expiresAt > now).at(-1);
      return `${id8} was superseded at ${clock(v.decision.at)}: the agent asked again for the same command.${live ? ` Answer ${live.nonce.slice(0, 8)} instead.` : " Ask the agent to retry the identical call; it gets a fresh id."}`;
    }
    return `${id8} was already ${what} at ${clock(v.decision.at)} (${v.decision.via})${spent}.${hint}`;
  }
  return `${id8} expired ${ago(now - v.expiresAt)} ago (asked ${clock(v.askedAt)}: ${oneLine(v)}).${hint}`;
}
