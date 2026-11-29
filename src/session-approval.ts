/**
 * One-time approval in a Claude Code session.
 *
 * The code is a rendezvous label, not a secret. Authority comes from the
 * UserPromptSubmit receipt in the same session, and capability comes from the
 * fingerprint of the exact denied call. All state is reconstructed from the
 * hash-chained ledger; there is no mutable approval file to forge or lose.
 */
import { createHash, randomInt } from "node:crypto";
import type { Ledger, LedgerEvent, EventInput } from "./ledger.ts";

export const APPROVAL_TTL_MS = 10 * 60 * 1000;
/**
 * S-032: once approved, the call must run within this window (and never past the code's own expiry).
 * Waiting for a human and using the answer are different lifetimes: measured 15.10 on the real ledger,
 * an approved call was used within 5 s (p50 4 s) while the approval stayed live for the rest of the
 * 10-minute TTL. Two minutes is ~24x the longest observed use; a lapsed approval is receipted.
 */
export const APPROVAL_USE_MS = 2 * 60 * 1000;
// Keep one expired TTL as a bounded tombstone window so a just-late human
// prompt remains "expired", not a wrong-code guess. Live authority is still
// capped by APPROVAL_TTL_MS in stateOf.
const APPROVAL_STATE_WINDOW_MS = APPROVAL_TTL_MS * 2;
// How far back a code this session was given is still recognized as "yours, expired"
// rather than a wrong guess (03.10: an answer after 59 minutes counted as a miss, and
// three of those would have voided every pending code). Wrong guesses still count
// only inside the state window.
const APPROVAL_LATE_LOOKUP_MS = 24 * 60 * 60 * 1000;
const APPROVAL_PROMPT = /^\s*(onay|approve)\s+(\d{4})\b/i;
const APPROVAL_EVENT_TYPES = [
  "ApprovalPending",
  "ApprovalApproved",
  "ApprovalConsumed",
  "ApprovalExpired",
  "ApprovalCodeMissed",
  "ApprovalsVoided",
] as const;

export type ApprovalCall = {
  agent: string;
  sessionId: string;
  cwd: string | null;
  toolName: string;
  toolInput: unknown;
};

export type ApprovalPrompt = {
  agent: string;
  sessionId: string;
  cwd: string | null;
  prompt: string;
  agentId?: string;
};

export type PromptApprovalResult = { status: "ignored" | "approved" | "expired" | "missed" | "voided"; code?: string };

type Pending = {
  id: number;
  code: string;
  call: string;
  /** Session-free fingerprint of the same call (`handoffFingerprint`); null on a receipt written before hand-off existed. */
  xcall: string | null;
  agent: string;
  expiresAt: number;
  approvedId: number | null;
  /** When an approved call must have run by: the approval's `use_by`, or the code's expiry for an older receipt. */
  useBy: number;
  consumed: boolean;
  expired: boolean;
  voided: boolean;
};

type State = { pending: Pending[]; misses: number };

export function canonical(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((x) => canonical(x));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      // Defined, not assigned: `out["__proto__"] = …` would set the prototype and drop the key, so two calls
      // differing only there shared one fingerprint (and one single-use approval).
      if (item !== undefined && typeof item !== "function" && typeof item !== "symbol") Object.defineProperty(out, key, { value: canonical(item), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return null;
}

/**
 * Tool parameters that change HOW a call runs, never WHAT it runs: a retry that only differs in them is the same call (beta.17: an
 * approval did not apply when the identical command came back with another `timeout`). Everything else stays bound — `command`,
 * `workdir`, `env`, `stdin`, `pty`, and every field this list does not know. The approval is still spent once.
 */
export const NON_SEMANTIC_PARAMS: ReadonlySet<string> = new Set(["timeout", "background", "run_in_background", "notify", "heartbeat", "persist_on_release", "description"]);

/** The tool input without its non-semantic parameters (what an approval binds to). */
export function boundInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    // Defined, not assigned: an own `__proto__` key is part of the call (see canonical).
    if (!NON_SEMANTIC_PARAMS.has(k)) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** SHA-256 of the exact call boundary; no input text is retained in approval receipts. */
export function callFingerprint(call: ApprovalCall): string {
  return createHash("sha256").update(JSON.stringify([
    call.toolName,
    canonical(boundInput(call.toolInput)),
    call.sessionId,
    call.cwd,
  ])).digest("hex");
}

/**
 * The call WITHOUT its session: tool + exact bound input + cwd. Two sessions of one agent family that ask for the same text in the same
 * directory share it. Used only by `consumeHandoff` (policy `approvals.handoff`, off by default).
 */
export function handoffFingerprint(call: ApprovalCall): string {
  return createHash("sha256").update(JSON.stringify(["handoff", call.toolName, canonical(boundInput(call.toolInput)), call.cwd])).digest("hex");
}

function payload(e: LedgerEvent): Record<string, unknown> {
  try { return e.payload ? JSON.parse(e.payload) as Record<string, unknown> : {}; } catch { return {}; }
}

function stateOf(events: LedgerEvent[], sessionId: string): State {
  const pending: Pending[] = [];
  let misses = 0;
  for (const e of events) {
    if (e.sessionId !== sessionId) continue;
    const p = payload(e);
    if (e.eventType === "ApprovalPending") {
      if (typeof p.code !== "string" || typeof p.call !== "string" || typeof p.expires_at !== "string") continue;
      const expiresAt = Date.parse(p.expires_at);
      if (!Number.isFinite(expiresAt)) continue;
      pending.push({ id: e.id, code: p.code, call: p.call, xcall: typeof p.xcall === "string" ? p.xcall : null, agent: e.agent, expiresAt, approvedId: null, useBy: expiresAt, consumed: false, expired: false, voided: false });
    } else if (e.eventType === "ApprovalApproved") {
      const x = pending.find((v) => v.id === Number(p.pending));
      if (x && !x.voided && !x.expired && !x.consumed) {
        x.approvedId = e.id;
        const useBy = typeof p.use_by === "string" ? Date.parse(p.use_by) : NaN;
        if (Number.isFinite(useBy)) x.useBy = Math.min(x.expiresAt, useBy);
      }
      misses = 0;
    } else if (e.eventType === "ApprovalConsumed") {
      const x = pending.find((v) => v.id === Number(p.pending));
      if (x) x.consumed = true;
    } else if (e.eventType === "ApprovalExpired") {
      const x = pending.find((v) => v.id === Number(p.pending));
      if (x) x.expired = true;
    } else if (e.eventType === "ApprovalCodeMissed") {
      misses++;
    } else if (e.eventType === "ApprovalsVoided") {
      for (const x of pending) {
        if (!x.approvedId && !x.consumed && !x.expired) x.voided = true;
      }
      misses = 0;
    }
  }
  return { pending, misses };
}

const receipt = (
  call: Pick<ApprovalCall, "agent" | "sessionId" | "cwd">,
  eventType: string,
  body: Record<string, unknown>,
  toolName: string | null = null,
): EventInput => ({ agent: call.agent, sessionId: call.sessionId, eventType, toolName, cwd: call.cwd, payload: body });

const transactionOpts = (sessionId: string | null, now: number, windowMs: number = APPROVAL_STATE_WINDOW_MS) => ({
  ts: new Date(now).toISOString(),
  window: {
    sessionId,
    since: new Date(now - windowMs).toISOString(),
    eventTypes: APPROVAL_EVENT_TYPES,
  },
});

export class SessionApprovalStore {
  private readonly ledger: Ledger;
  private readonly now: () => number;
  private readonly choose: (min: number, max: number) => number;

  constructor(
    ledger: Ledger,
    deps: { now?: () => number; randomInt?: (min: number, max: number) => number } = {},
  ) {
    this.ledger = ledger;
    this.now = deps.now ?? Date.now;
    this.choose = deps.randomInt ?? randomInt;
  }

  /** Create a pending ask, or return the live ask already bound to this call. */
  pending(call: ApprovalCall): { code: string } {
    const hash = callFingerprint(call);
    for (let tries = 0; tries < 100; tries++) {
      const now = this.now();
      const code = String(this.choose(1000, 10_000)).padStart(4, "0");
      const result = this.ledger.transactEvent<{ kind: "ready" | "collision"; code: string }>((events) => {
        const state = stateOf(events, call.sessionId);
        const exact = state.pending.find((x) => x.call === hash && !x.approvedId && !x.consumed && !x.expired && !x.voided && x.expiresAt > now);
        if (exact) return { event: null, value: { kind: "ready" as const, code: exact.code } };
        const collision = state.pending.some((x) => x.code === code && !x.consumed && !x.expired && !x.voided && x.expiresAt > now);
        if (collision) return { event: null, value: { kind: "collision" as const, code } };
        const expiresAt = new Date(now + APPROVAL_TTL_MS).toISOString();
        return {
          event: receipt(call, "ApprovalPending", { code, call: hash, xcall: handoffFingerprint(call), expires_at: expiresAt }, call.toolName),
          value: { kind: "ready" as const, code },
        };
      }, transactionOpts(call.sessionId, now));
      if (result.value.kind === "ready") return { code: result.value.code };
    }
    throw new Error("could not allocate a unique session approval code");
  }

  /** A human prompt can approve only a live code in its own main-thread session. */
  approvePrompt(input: ApprovalPrompt): PromptApprovalResult {
    if (input.agentId) return { status: "ignored" };
    const match = input.prompt.match(APPROVAL_PROMPT);
    if (!match) return { status: "ignored" };
    const code = match[2]!;
    const now = this.now();
    return this.ledger.transactEvent<PromptApprovalResult>((all) => {
      const recentSince = now - APPROVAL_STATE_WINDOW_MS;
      const events = all.filter((e) => Date.parse(e.ts) >= recentSince);
      const state = stateOf(events, input.sessionId);
      const found = [...state.pending].reverse().find((x) => x.code === code && !x.consumed && !x.expired && !x.voided);
      if (found?.approvedId) return { event: null, value: { status: "approved" as const, code } };
      if (found && found.expiresAt <= now) {
        return { event: receipt(input, "ApprovalExpired", { pending: found.id }), value: { status: "expired" as const, code } };
      }
      if (found) {
        const useBy = new Date(Math.min(found.expiresAt, now + APPROVAL_USE_MS)).toISOString();
        return { event: receipt(input, "ApprovalApproved", { pending: found.id, use_by: useBy }), value: { status: "approved" as const, code } };
      }
      // Not live: a code this session was given earlier and let expire is not a guess.
      const late = [...stateOf(all, input.sessionId).pending].reverse().find((x) => x.code === code && !x.consumed && !x.voided && !x.approvedId);
      if (late && late.expiresAt <= now) {
        return {
          event: late.expired ? null : receipt(input, "ApprovalExpired", { pending: late.id, late_ms: now - late.expiresAt }),
          value: { status: "expired" as const, code },
        };
      }
      const attempt = state.misses + 1;
      if (attempt >= 3) {
        const live = state.pending.filter((x) => !x.approvedId && !x.consumed && !x.expired && !x.voided && x.expiresAt > now).length;
        return {
          event: receipt(input, "ApprovalsVoided", { pending: live, reason: "three_wrong_codes" }),
          value: { status: "voided" as const, code },
        };
      }
      return {
        event: receipt(input, "ApprovalCodeMissed", { attempt }),
        value: { status: "missed" as const, code },
      };
    }, transactionOpts(input.sessionId, now, APPROVAL_LATE_LOOKUP_MS)).value;
  }

  /**
   * Approval hand-off (policy `approvals.handoff`, OFF by default; the gate calls this only when it is on): spend an approval that the
   * operator gave to ANOTHER session of the same agent for the same tool, the same exact input and the same cwd. Everything else is
   * the ordinary rule: the approval was typed by a human in its own main-thread session (`approvePrompt` ignores sub-agent prompts),
   * it is live, inside its use window, never consumed, and it is spent once, atomically — the origin session's own retry then finds
   * it consumed. The spending receipt is an `ApprovalConsumed` filed under the ORIGIN session (so its state sees the spend) that
   * names the receiving session. Returns the origin session or null.
   */
  consumeHandoff(call: ApprovalCall): { from: string } | null {
    const xcall = handoffFingerprint(call);
    const now = this.now();
    return this.ledger.transactEvent<{ from: string } | null>((all) => {
      const bySession = new Map<string, LedgerEvent[]>();
      for (const e of all) {
        if (!e.sessionId || e.sessionId === call.sessionId) continue;
        const list = bySession.get(e.sessionId);
        if (list) list.push(e); else bySession.set(e.sessionId, [e]);
      }
      let best: { session: string; p: Pending } | null = null;
      for (const [session, evs] of bySession) {
        for (const x of stateOf(evs, session).pending) {
          if (x.xcall !== xcall || x.agent !== call.agent || !x.approvedId || x.consumed || x.expired || x.voided) continue;
          if (x.expiresAt <= now || x.useBy <= now) continue;
          if (!best || x.approvedId > best.p.approvedId!) best = { session, p: x };
        }
      }
      if (!best) return { event: null, value: null };
      return {
        event: receipt({ agent: call.agent, sessionId: best.session, cwd: call.cwd }, "ApprovalConsumed", { pending: best.p.id, approved: best.p.approvedId, handoff: { to_session: call.sessionId, agent: call.agent } }, call.toolName),
        value: { from: best.session },
      };
    }, transactionOpts(null, now)).value;
  }

  /** Spend one matching approved receipt atomically. */
  consume(call: ApprovalCall): boolean {
    const hash = callFingerprint(call);
    const now = this.now();
    return this.ledger.transactEvent((events) => {
      const state = stateOf(events, call.sessionId);
      const found = [...state.pending].reverse().find((x) => x.call === hash && x.approvedId && !x.consumed && !x.expired && !x.voided);
      if (!found) return { event: null, value: false };
      if (found.expiresAt <= now) {
        return { event: receipt(call, "ApprovalExpired", { pending: found.id }), value: false };
      }
      if (found.useBy <= now) {
        return { event: receipt(call, "ApprovalExpired", { pending: found.id, reason: "approved but not used within the use window" }), value: false };
      }
      return {
        event: receipt(call, "ApprovalConsumed", { pending: found.id, approved: found.approvedId }, call.toolName),
        value: true,
      };
    }, transactionOpts(call.sessionId, now)).value;
  }
}
