/**
 * The panel approver — a gate "ask" answered from the local panel.
 *
 * It fills one gap and only that one. In `auto` and `bypassPermissions` the
 * harness shows no dialog, so an `ask` with no out-of-band approver has always
 * become a silent deny (measured 24.09: 39 denies in 7 days, most of them
 * "mode 'auto' does not put the question in front of you"). When the operator
 * has the panel open, that question can reach them there instead. In the modes
 * where the harness DOES ask, gate.ts never calls this — the harness's own
 * dialog stays the answer, so an open panel never steals a question.
 *
 * "Open" means watched, not merely running: the page polls /api/approvals every
 * couple of seconds and each poll stamps a presence file. An abandoned tab on a
 * sleeping laptop stops stamping, and within PRESENCE_MS the approver reports
 * itself unavailable — the gate then denies at once instead of stalling an
 * agent for a question nobody will see.
 *
 * The request and the answer travel through the ledger, the same handoff the
 * SMTP approver uses: `ApprovalRequested {via:"panel", nonce, summary, reason,
 * expiresAt}` out, `ApprovalDecision {nonce, decision, via:"panel"}` back.
 * Silence is a deny (fail-closed), reached at the deadline.
 */
import { explainNoRequest, requestViews, resultLine } from "./approval-lookup.ts";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Ledger, opengateHome } from "./ledger.ts";
import { approvalDuties } from "./duties.ts";
import { redact } from "./redact.ts";
import { pollAnswer } from "./approver-smtp.ts";
import type { Approval, Approver } from "./approver.ts";
import { DEFERRED_PENDING_MS } from "./deferred-approval.ts";
import { grantFromRequest, standingRecord, type StandingPolicy } from "./standing.ts";
import { standingSpanText } from "./approval-ttl.ts";

/** A panel that has not polled for this long is not being watched. */
export const PRESENCE_MS = 15_000;
/** How long the operator has to answer — under the gate's own ceiling. */
export const PANEL_DEADLINE_MS = 90_000;

const presencePath = (home = opengateHome()) => join(home, "panel-presence.json");

/** Called by the panel on every approvals poll: "someone is looking at me". */
export function markPresence(home?: string, now = Date.now()): void {
  try {
    const path = presencePath(home);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ pid: process.pid, seenAt: now }), { mode: 0o600 });
  } catch { /* presence is best-effort; without it the approver is simply unavailable */ }
}

export function panelWatched(home?: string, now = Date.now()): boolean {
  try {
    const p = JSON.parse(readFileSync(presencePath(home), "utf8")) as { pid?: number; seenAt?: number };
    if (typeof p.seenAt !== "number" || now - p.seenAt > PRESENCE_MS) return false;
    if (typeof p.pid === "number") process.kill(p.pid, 0); // throws when the panel process is gone
    return true;
  } catch {
    return false;
  }
}

export function panelApprover(deps: { dbPath?: string; home?: string; deadlineMs?: number; pollMs?: number } = {}): Approver {
  const deadlineMs = deps.deadlineMs ?? PANEL_DEADLINE_MS;
  return {
    available: () => panelWatched(deps.home),
    async ask(q): Promise<Approval> {
      if (!panelWatched(deps.home)) return { approved: false, via: "none", detail: "the panel is not open" };
      const started = Date.now();
      const nonce = randomBytes(12).toString("hex");
      const ledger = new Ledger(deps.dbPath);
      let requestId = 0;
      try {
        requestId = ledger.append({
          agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested",
          payload: {
            via: "panel", nonce, expiresAt: started + deadlineMs, toolName: q.toolName,
            summary: redact(q.summary).slice(0, 400), reason: redact(q.reason).slice(0, 300), ...(q.risk ? { risk: q.risk } : {}),
            ...(q.standing ? { standing: standingRecord(q.standing) } : {}),
          },
        }).id;
      } catch (err) {
        ledger.close();
        return { approved: false, via: "error", detail: `could not record the approval request: ${err instanceof Error ? err.message : String(err)}` };
      }
      const answer = await pollAnswer(ledger, nonce, started + deadlineMs, deps.pollMs ?? 700, requestId);
      ledger.close();
      const ms = Date.now() - started;
      if (!answer) return { approved: false, via: "timeout", detail: `nobody answered in the panel or terminal within ${Math.round(deadlineMs / 1000)}s` };
      const where = answer.via === "cli" ? "in the terminal" : "in the panel";
      return { approved: answer.decision === "approve", via: answer.via === "cli" ? "cli" : "panel", detail: `${answer.decision === "approve" ? "approved" : "denied"} ${where} in ${ms}ms` };
    },
  };
}

export type PendingPanelApproval = { nonce: string; ts: string; expiresAt: number; toolName: string; summary: string; reason: string; risk?: string; harness?: string; deferred?: boolean; /** The named team hub a mirrored team ask came from. */ hub?: string };

/** Requests the panel may still answer: panel-routed, not yet decided, not expired. */
export function pendingApprovals(ledger: Ledger, now = Date.now()): PendingPanelApproval[] {
  // Deferred (Hermes) requests stay answerable for 30 minutes by default, longer than a waiting approver's deadline.
  const since = new Date(now - Math.max(PANEL_DEADLINE_MS, DEFERRED_PENDING_MS) - 60_000).toISOString();
  const rows = ledger.database
    .prepare("SELECT ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id")
    .all(since) as Array<{ ts: string; event_type: string; payload: string | null }>;
  const decided = new Set<string>();
  const asked: PendingPanelApproval[] = [];
  for (const r of rows) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    if (r.event_type === "ApprovalDecision") { if (typeof p.nonce === "string") decided.add(p.nonce); continue; }
    if (p.via !== "panel" || typeof p.nonce !== "string" || typeof p.expiresAt !== "number") continue;
    asked.push({ nonce: p.nonce, ts: r.ts, expiresAt: p.expiresAt, toolName: String(p.toolName ?? ""), summary: String(p.summary ?? ""), reason: String(p.reason ?? ""), ...(typeof p.risk === "string" ? { risk: p.risk } : {}), ...(typeof p.harness === "string" ? { harness: p.harness } : {}), ...(p.deferred === true ? { deferred: true } : {}), ...(typeof p.hub === "string" && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(p.hub) ? { hub: p.hub } : {}) });
  }
  return asked.filter((a) => !decided.has(a.nonce) && a.expiresAt > now);
}

/**
 * The panel's answer. Refused unless the request is still pending. The message is the operator's feedback line:
 * what was approved and (deferred asks) until when the identical retry still passes — or why nothing happened.
 */
export type DecideOpts = {
  useMs?: number;
  /** Standing approval (standing.ts): approve for this long instead of once. Needs `policy` (the HOME policy) to be checked against its switch and cap. */
  forMs?: number;
  policy?: StandingPolicy;
};

export function decideApproval(ledger: Ledger, nonce: string, decision: "approve" | "deny", now = Date.now(), via: "panel" | "cli" = "panel", opts: DecideOpts = {}): { ok: boolean; message: string } {
  const p = pendingApprovals(ledger, now).find((a) => a.nonce === nonce);
  if (!p) return { ok: false, message: explainNoRequest(ledger, nonce, now) };
  const wantsGrant = decision === "approve" && opts.forMs !== undefined;
  ledger.append({ agent: via === "cli" ? "opengate" : "panel", sessionId: `${via}-approval`, eventType: "ApprovalDecision", payload: { nonce, decision, via, ...(wantsGrant ? { for: standingSpanText(opts.forMs!) } : {}), ...approvalDuties(ledger, nonce, via === "cli" ? "operator" : "panel") } });
  const v = requestViews(ledger, now).find((r) => r.nonce === nonce);
  let line = v ? resultLine(v, decision, now, opts.useMs) : `${decision === "approve" ? "approved" : "denied"} ${nonce.slice(0, 8)}: ${p.toolName}`;
  if (wantsGrant) {
    const g = grantFromRequest(ledger, nonce, opts.forMs!, { via, policy: opts.policy ?? {}, now });
    line += g.ok
      ? `\nstanding grant ${g.grant.id}: this exact call (same agent, tool, input and directory) runs without asking until ${new Date(g.grant.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC (${standingSpanText(g.grant.spanMs)})${g.grant.critical ? ` — ⚠ critical class: ${g.grant.klass}` : ""}. List: opengate grants · end it: opengate revoke ${g.grant.id}`
      : `\nno standing grant: ${g.message}`;
  }
  return { ok: true, message: line };
}

/**
 * `opengate approve|deny <id>`: resolve a (prefix of a) request id and answer it. One line comes back either
 * way — what was approved and until when, or exactly why nothing was (unknown, ambiguous, answered, expired).
 */
export function answerById(ledger: Ledger, id: string, decision: "approve" | "deny", now = Date.now(), opts: DecideOpts = {}): { ok: boolean; message: string } {
  const want = id.trim().toLowerCase();
  if (!/^[0-9a-f]{6,64}$/.test(want)) return { ok: false, message: `cannot ${decision} "${id.slice(0, 40)}": give the id shown by \`opengate approvals\` (at least 6 hex characters)` };
  const hits = pendingApprovals(ledger, now).filter((a) => a.nonce.startsWith(want));
  if (hits.length > 1) return { ok: false, message: `cannot ${decision} ${want}: that prefix matches more than one waiting request — give more of it` };
  if (hits.length === 0) return { ok: false, message: `cannot ${decision} ${want}: ${explainNoRequest(ledger, want, now)}` };
  return decideApproval(ledger, hits[0]!.nonce, decision, now, "cli", opts);
}

export type DecidedApproval = { nonce: string; toolName: string; summary: string; harness?: string; decision: string; via: string; askedAt: string; decidedAt: string };

/** The last few requests that were answered, newest first — so the page can show what it just did. */
export function recentDecisions(ledger: Ledger, limit = 10): DecidedApproval[] {
  const rows = ledger.database
    .prepare("SELECT ts, event_type, payload FROM events WHERE event_type IN ('ApprovalRequested','ApprovalDecision') ORDER BY id DESC LIMIT 400")
    .all() as Array<{ ts: string; event_type: string; payload: string | null }>;
  const asked = new Map<string, { ts: string; p: Record<string, unknown> }>();
  const answers: Array<{ ts: string; p: Record<string, unknown> }> = [];
  for (const r of rows) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    if (typeof p.nonce !== "string") continue;
    if (r.event_type === "ApprovalRequested") { if (p.via === "panel") asked.set(p.nonce, { ts: r.ts, p }); } else answers.push({ ts: r.ts, p });
  }
  const out: DecidedApproval[] = [];
  for (const a of answers) {
    const q = asked.get(String(a.p.nonce));
    if (!q) continue;
    out.push({ nonce: String(a.p.nonce), toolName: String(q.p.toolName ?? ""), summary: redact(String(q.p.summary ?? "")), ...(typeof q.p.harness === "string" ? { harness: q.p.harness } : {}), decision: String(a.p.decision ?? ""), via: String(a.p.via ?? ""), askedAt: q.ts, decidedAt: a.ts });
    if (out.length >= limit) break;
  }
  return out;
}
