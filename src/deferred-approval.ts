/**
 * Deferred approval — an `ask` that never blocks (Hermes).
 *
 * Hermes runs the gate inside its `pre_tool_call` hook and sends no
 * permission_mode. Waiting there for a Telegram / SMTP / panel answer freezes
 * EVERY tool of the agent and its subagents until the gate's own deadline
 * (120 s), and the wait cannot succeed anyway when the Hermes gateway polls the
 * same bot token. So for this harness the gate answers at once with a block
 * that carries the exact `opengate approve <id>` command, and remembers the
 * request in the ledger. After the operator approves (terminal, panel or
 * Telegram chat loop — all write the same `ApprovalDecision`), the IDENTICAL
 * call passes once, within a short window. Mirrors the Claude Code session
 * approval (session-approval.ts, S-032): wait and use are different lifetimes.
 *
 * State is the hash-chained ledger only. The request is the ordinary panel
 * handoff event (`ApprovalRequested {via:"panel", nonce, expiresAt, …}` plus
 * `harness` and the call `fingerprint`), so `opengate approvals` lists it
 * without `--watch` and `decideApproval` answers it unchanged.
 */
import { createHash, randomBytes } from "node:crypto";
import { HERMES_TOOLS } from "./adapters.ts";
import { commandHash, newLinkToken } from "./approval-sign.ts";
import { APPROVAL_PENDING_DEFAULT_MS, approvalPendingMs, approvalTtlMs } from "./approval-ttl.ts";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { canonical, boundInput, type ApprovalCall } from "./session-approval.ts";
import { standingRecord, type StandingOffer } from "./standing.ts";

/** How long a deferred request stays answerable (30 minutes by default; `approvals.pending`, approval-ttl.ts). */
export const DEFERRED_PENDING_MS = APPROVAL_PENDING_DEFAULT_MS;
/** Once approved, the identical call must run within this window (same as APPROVAL_USE_MS). */
export const DEFERRED_USE_MS = 2 * 60 * 1000;

/** How long after a phone run ("Onayla ve çalıştır") the agent's identical retry is told about it instead of asked again. */
export const PHONE_RUN_NOTICE_MS = 30 * 60 * 1000;

/** Operator-tunable windows (ADR-021). Clamped: a request cannot be made immortal, nor too short to answer. */
export const PENDING_BOUNDS_S = [30, 3600] as const;
export const USE_BOUNDS_S = [30, 1800] as const;
export type DeferredWindows = { pendingMs: number; useMs: number };
export function deferredWindows(env: NodeJS.ProcessEnv = process.env): DeferredWindows {
  const pick = (name: string, dflt: number, [lo, hi]: readonly [number, number]): number => {
    const raw = env[name]?.trim();
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) * 1000 : dflt;
  };
  return { pendingMs: pick("OPENGATE_DEFERRED_PENDING_S", DEFERRED_PENDING_MS, PENDING_BOUNDS_S), useMs: pick("OPENGATE_DEFERRED_USE_S", DEFERRED_USE_MS, USE_BOUNDS_S) };
}
/**
 * The windows the gate runs with: environment tunables, then the HOME policy's `approvals.ttl` for the use window
 * (an explicit file setting beats the environment). Never the project policy — it can only tighten (ADR-005).
 */
export function deferredWindowsFor(homePolicy: { approvals?: { ttl?: string; pending?: string } }, env: NodeJS.ProcessEnv = process.env): DeferredWindows {
  const w = deferredWindows(env);
  return {
    ...w,
    ...(homePolicy.approvals?.ttl ? { useMs: approvalTtlMs(homePolicy) } : {}),
    // `approvals.pending` is the request's answerable window (beta.13); `ttl` only starts once it is approved.
    ...(homePolicy.approvals?.pending ? { pendingMs: approvalPendingMs(homePolicy) } : {}),
  };
}
/** How long a blocked Hermes call may wait in-hook for a phone answer (default 0 = never wait). Capped under the hook deadline. */
export function deferredWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env["OPENGATE_DEFERRED_WAIT_S"]?.trim());
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), 60) * 1000 : 0;
}

/**
 * The identity of a deferred ask: harness + normalised tool + exact args + cwd. NOT the session / task id: Hermes
 * hands the plugin a different `task_id` per turn (and no `session_id` on some paths), so a key containing it made
 * every identical retry a "new" call with a new id — the operator's Telegram button then pointed at an ask the retry
 * no longer used. The approval still names one exact command in one directory and is spent once.
 */
export function deferredFingerprint(call: ApprovalCall, harness = "hermes"): string {
  const tool = harness === "hermes" ? HERMES_TOOLS[call.toolName] ?? call.toolName : call.toolName;
  return createHash("sha256").update(JSON.stringify([harness, tool, canonical(boundInput(call.toolInput)), call.cwd])).digest("hex");
}

/** Longest pending window (60m) + longest use window (30m) + slack: an approval given at the end of either is still found. */
const LOOKBACK_MS = 3600_000 + 30 * 60_000 + 60_000;

type Row = { id: number; ts: string; event_type: string; payload: string | null };

function parse(p: string | null): Record<string, unknown> {
  try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; }
}

/**
 * The use window of one request: the one it was ASKED with (recorded in the receipt), never longer than what
 * the policy allows today. Raising `approvals.ttl` therefore reaches new asks only; lowering it reaches every
 * pending one at once — a window can shrink under an ask but never grow.
 */
export function effectiveUseMs(recorded: unknown, configured: number): number {
  return typeof recorded === "number" && Number.isFinite(recorded) && recorded >= USE_BOUNDS_S[0] * 1000 && recorded <= USE_BOUNDS_S[1] * 1000
    ? Math.min(recorded, configured)
    : configured;
}

export type DeferredQuestion = { summary: string; reason: string; /** Standing approvals (standing.ts): recorded in the request so a 1d/7d answer can become a grant. */ standing?: StandingOffer };
export type DeferredRequest = { nonce: string; created: boolean; cmdHash?: string; expiresAt?: number; summary?: string; reason?: string; linkToken?: string };

export class DeferredApprovals {
  private readonly ledger: Ledger;
  private readonly now: () => number;
  readonly pendingMs: number;
  readonly useMs: number;
  /** Whose asks these are. Hermes by default (receipts and fingerprints byte-identical to before); the MCP proxy uses its own label so the two never spend each other's approvals. */
  private readonly harness: string;
  /** Sealed resume (sealed-resume.ts): called once per newly recorded ask with the exact call. Never throws into the gate. */
  private readonly seal: ((nonce: string, call: ApprovalCall) => void) | undefined;

  constructor(ledger: Ledger, deps: { now?: () => number; pendingMs?: number; useMs?: number; seal?: (nonce: string, call: ApprovalCall) => void; harness?: string } = {}) {
    this.seal = deps.seal;
    this.harness = deps.harness ?? "hermes";
    this.ledger = ledger;
    this.now = deps.now ?? Date.now;
    this.pendingMs = deps.pendingMs ?? DEFERRED_PENDING_MS;
    this.useMs = deps.useMs ?? DEFERRED_USE_MS;
  }

  private rows(now: number): Row[] {
    const since = new Date(now - LOOKBACK_MS).toISOString();
    return this.ledger.database
      .prepare("SELECT id, ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalRequested','ApprovalDecision','ApprovalDeferredConsumed') ORDER BY id")
      .all(since) as Row[];
  }

  /**
   * Ask for the operator's approval without waiting. The SAME id comes back for the identical call while its
   * ask is still pending, or approved and not yet spent inside its use window; only a different call, a
   * denial, a spent approval or a lapsed window mints a new id.
   */
  request(call: ApprovalCall, q: DeferredQuestion, opts: { link?: boolean; teamOnly?: boolean } = {}): DeferredRequest {
    const now = this.now();
    const fingerprint = deferredFingerprint(call, this.harness);
    const asked: Array<{ nonce: string; expiresAt: number; useMs: number }> = [];
    const open: Array<{ nonce: string; cmdHash: unknown; expiresAt: number }> = [];
    const first = new Map<string, { approve: boolean; at: number }>();
    const spent = new Set<string>();
    for (const r of this.rows(now)) {
      const p = parse(r.payload);
      if (typeof p.nonce !== "string") continue;
      if (r.event_type === "ApprovalDecision") {
        if (opts.teamOnly && p.decision === "approve" && p.via !== "team") continue; // a team-routed ask: only the team's verdict approves
        if (!first.has(p.nonce)) first.set(p.nonce, { approve: p.decision === "approve", at: Date.parse(r.ts) });
      } else if (r.event_type === "ApprovalDeferredConsumed") {
        spent.add(p.nonce);
      } else if (p.harness === this.harness && typeof p.expiresAt === "number") {
        open.push({ nonce: p.nonce, cmdHash: p.cmdHash, expiresAt: p.expiresAt });
        if (p.fingerprint === fingerprint) asked.push({ nonce: p.nonce, expiresAt: p.expiresAt, useMs: effectiveUseMs(p.useMs, this.useMs) });
      }
    }
    for (const a of asked.reverse()) {
      const d = first.get(a.nonce);
      if (!d && a.expiresAt > now) return { nonce: a.nonce, created: false };
      if (d?.approve && !spent.has(a.nonce) && Number.isFinite(d.at) && d.at + a.useMs > now) return { nonce: a.nonce, created: false };
    }
    const nonce = randomBytes(12).toString("hex");
    const summary = redact(q.summary).slice(0, 400);
    const cmdHash = commandHash(call.toolName, summary);
    // The same command asked again from somewhere else (another cwd): the older, still-pending ask is replaced.
    // Closing it with a deny receipt takes it out of every pending list and lets the Telegram reconciler edit the
    // message to "superseded" instead of leaving a button that answers nothing.
    for (const o of open) {
      if (o.cmdHash === cmdHash && o.expiresAt > now && !first.has(o.nonce)) {
        this.ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDecision", payload: { nonce: o.nonce, decision: "deny", via: "superseded", by: nonce } });
      }
    }
    const link = opts.link ? newLinkToken() : null;
    const expiresAt = now + this.pendingMs;
    this.ledger.append({
      agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalRequested", toolName: call.toolName, cwd: null,
      payload: {
        via: "panel", harness: this.harness, deferred: true, nonce, fingerprint, expiresAt, useMs: this.useMs, toolName: call.toolName,
        summary, reason: redact(q.reason).slice(0, 300), cmdHash, ...(q.standing ? { standing: standingRecord(q.standing) } : {}), ...(link ? { linkHash: link.hash } : {}),
        // A team-routed ask that only the team's verdict releases: recorded so no other surface (phone run, re-ask) treats a local approve as enough.
        ...(opts.teamOnly ? { teamOnly: true } : {}),
      },
    });
    try { this.seal?.(nonce, call); } catch { /* sealing is a convenience; the ask is already recorded */ }
    return { nonce, created: true, cmdHash, expiresAt, summary, reason: redact(q.reason).slice(0, 300), ...(link ? { linkToken: link.token } : {}) };
  }

  /** Poll for an approval of this exact call for up to `ms` (the in-hook wait; 0 = never wait). Spends it on success. */
  async wait(call: ApprovalCall, ms: number, pollMs = 500, opts: { teamOnly?: boolean } = {}): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, until - Date.now()))));
      if (this.consume(call, opts)) return true;
    }
    return false;
  }

  /** Spend one approval of this exact call, once, inside the use window. */
  consume(call: ApprovalCall, opts: { teamOnly?: boolean } = {}): boolean {
    return this.consumeNonce(call, opts) !== null;
  }

  /**
   * Another way of the same call was approved and run (the Claude Code session code): the parked request of this exact call
   * must not stay answerable, or a later tap on the phone would let the call run a second time. An unanswered request is
   * denied (`via:"spent-elsewhere"`), an approved-but-unspent one is marked spent. Returns the nonces it closed.
   */
  closeOpen(call: ApprovalCall): string[] {
    const now = this.now();
    const fingerprint = deferredFingerprint(call, this.harness);
    const asked: Array<{ nonce: string; expiresAt: number; useMs: number }> = [];
    const answered = new Set<string>();
    const approved = new Set<string>();
    const spent = new Set<string>();
    for (const r of this.rows(now)) {
      const p = parse(r.payload);
      if (typeof p.nonce !== "string") continue;
      if (r.event_type === "ApprovalRequested") {
        if (p.harness === this.harness && p.fingerprint === fingerprint && typeof p.expiresAt === "number") asked.push({ nonce: p.nonce, expiresAt: p.expiresAt, useMs: effectiveUseMs(p.useMs, this.useMs) });
      } else if (r.event_type === "ApprovalDecision") {
        if (!answered.has(p.nonce)) { answered.add(p.nonce); if (p.decision === "approve") approved.add(p.nonce); }
      } else if (r.event_type === "ApprovalDeferredConsumed") spent.add(p.nonce);
    }
    const closed: string[] = [];
    for (const a of asked) {
      if (spent.has(a.nonce)) continue;
      if (!answered.has(a.nonce)) {
        if (a.expiresAt <= now) continue;
        this.ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDecision", payload: { nonce: a.nonce, decision: "deny", via: "spent-elsewhere" } });
        closed.push(a.nonce);
      } else if (approved.has(a.nonce)) {
        this.ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDeferredConsumed", toolName: call.toolName, cwd: null, payload: { nonce: a.nonce, fingerprint, via: "spent-elsewhere" } });
        closed.push(a.nonce);
      }
    }
    return closed;
  }

  /**
   * "Onayla ve çalıştır" (phone-run.ts): was this exact call already RUN from the operator's phone a moment ago? Then the
   * agent's identical retry must not silently become a second ask for a command that already ran. Returns the run ONCE
   * (an `ApprovalRunNoticed` receipt marks it told, earliest wins); after that the call is an ordinary ask again.
   */
  phoneRun(call: ApprovalCall): { nonce: string; at: number; exit: number | null; finished: boolean; timedOut: boolean } | null {
    const now = this.now();
    const fingerprint = deferredFingerprint(call, this.harness);
    const since = new Date(now - PHONE_RUN_NOTICE_MS).toISOString();
    const rows = this.ledger.database
      .prepare("SELECT id, ts, event_type, payload FROM events WHERE ts >= ? AND event_type IN ('ApprovalDeferredConsumed','ApprovalRunFinished','ApprovalRunRefused','ApprovalRunNoticed') ORDER BY id")
      .all(since) as Row[];
    let run: { nonce: string; at: number } | null = null;
    const finished = new Map<string, { exit: number | null; timedOut: boolean }>();
    const refused = new Set<string>(), noticed = new Set<string>();
    for (const r of rows) {
      const p = parse(r.payload);
      if (typeof p.nonce !== "string") continue;
      if (r.event_type === "ApprovalDeferredConsumed") { if (p.via === "phone-run" && p.fingerprint === fingerprint) run = { nonce: p.nonce, at: Date.parse(r.ts) }; }
      else if (r.event_type === "ApprovalRunFinished") finished.set(p.nonce, { exit: typeof p.exit === "number" ? p.exit : null, timedOut: p.timedOut === true });
      else if (r.event_type === "ApprovalRunRefused") refused.add(p.nonce);
      else noticed.add(p.nonce);
    }
    // A run that was refused after the approval was spent (policy now denies, not a shell command) never ran: nothing to tell.
    if (!run || noticed.has(run.nonce) || refused.has(run.nonce)) return null;
    const nonce = run.nonce;
    const mark = this.ledger.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalRunNoticed", toolName: call.toolName, cwd: null, payload: { nonce, fingerprint } });
    const first = this.ledger.database.prepare("SELECT id FROM events WHERE ts >= ? AND event_type = 'ApprovalRunNoticed' AND payload LIKE ? ORDER BY id LIMIT 1").get(since, `%${nonce}%`) as { id: number } | undefined;
    if (!first || first.id !== mark.id) return null;
    const f = finished.get(nonce);
    return { nonce, at: run.at, exit: f?.exit ?? null, finished: f !== undefined, timedOut: f?.timedOut === true };
  }

  /** Like `consume`, but says WHICH request was spent (the sealed input is stored under that id). */
  consumeNonce(call: ApprovalCall, opts: { teamOnly?: boolean } = {}): string | null {
    const now = this.now();
    const fingerprint = deferredFingerprint(call, this.harness);
    const mine = new Map<string, number>();
    const approvedAt = new Map<string, number>();
    const spent = new Set<string>();
    const answered = new Set<string>();
    for (const r of this.rows(now)) {
      const p = parse(r.payload);
      if (typeof p.nonce !== "string") continue;
      if (r.event_type === "ApprovalRequested") {
        if (p.harness === this.harness && p.fingerprint === fingerprint) mine.set(p.nonce, effectiveUseMs(p.useMs, this.useMs));
      } else if (r.event_type === "ApprovalDecision") {
        // The FIRST answer is the answer (as pollAnswer reads it): a later approve racing a deny from another channel
        // (panel + web link + chat, no cross-process lock) must not turn a refusal into a release.
        if (opts.teamOnly && p.decision === "approve" && p.via !== "team") continue; // team-routed: a local approve does not count
        if (answered.has(p.nonce)) continue;
        answered.add(p.nonce);
        if (p.decision === "approve") approvedAt.set(p.nonce, Date.parse(r.ts));
      } else if (r.event_type === "ApprovalDeferredConsumed") {
        spent.add(p.nonce);
      }
    }
    const nonce = [...mine.keys()].reverse().find((n) => {
      const at = approvedAt.get(n);
      return at !== undefined && Number.isFinite(at) && !spent.has(n) && at + mine.get(n)! > now;
    });
    if (!nonce) return null;
    const mark = this.ledger.append({
      agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalDeferredConsumed", toolName: call.toolName, cwd: null,
      payload: { nonce, fingerprint },
    });
    // Two hooks racing for one approval: the earliest consumed receipt wins, the other is refused.
    const first = this.rows(now).find((r) => r.event_type === "ApprovalDeferredConsumed" && parse(r.payload).nonce === nonce);
    return first !== undefined && first.id === mark.id ? nonce : null;
  }
}
