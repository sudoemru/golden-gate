/**
 * Team asks <-> the LOCAL approval ledger (ADR-029).
 *
 * Every approval surface GG already has (panel cards, Telegram signed `og2:` buttons, `opengate approve <id>`,
 * the one-time web link) reads and answers `ApprovalRequested` / `ApprovalDecision` events in the local ledger,
 * with the CSRF/token/MAC protections those surfaces already carry. So a team ask that THIS device may answer is
 * mirrored into that ledger as an ordinary request (nonce derived from the team request id) and the local decision
 * is signed and forwarded to the hub. No second approval UI, no second set of protections:
 *
 *   approver side   mirrorAsks   pending team asks I may answer  -> ApprovalRequested {team:true, nonce}  (+ phone notice)
 *                   forwardDecisions   ApprovalDecision for such a nonce -> answerApproval() (signed, bound to the ask hash)
 *   requester side  settleOutgoing     a team ask filed for a deferred (Hermes) call, once the team has decided
 *                                      -> ApprovalDecision {nonce} for that call's own request
 *
 * The hub is never trusted for the verdict: forwarding goes through answerApproval, which re-checks the roster
 * role and the ask hash from the decrypted, signature-verified state.
 */
import { can } from "./team-roles.ts";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commandHash } from "./approval-sign.ts";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { answerApproval, loadState, pendingAsks, requestApproval, resolve, teamNonce, type Ctx, type PendingAsk, type TeamState } from "./team-hub.ts";
import { teamHubDir } from "./team-policy-layer.ts";
import { writeFileAtomic } from "./sync-policy.ts";

const bridgeFile = (home: string): string => join(teamHubDir(home), "bridge.json");
type Bridge = {
  /** Asks from others that I mirrored: nonce -> request. `fwd` once my local decision reached the hub (or was refused). */
  in: Record<string, { requestId: string; exp: number; fwd?: string }>;
  /** My own asks filed for deferred calls: local nonce -> team request. */
  out: Record<string, { requestId: string; exp: number }>;
};
function readBridge(home: string): Bridge {
  try { const b = JSON.parse(readFileSync(bridgeFile(home), "utf8")) as Partial<Bridge>; return { in: b.in ?? {}, out: b.out ?? {} }; } catch { return { in: {}, out: {} }; }
}
function writeBridge(home: string, b: Bridge, now: number): void {
  for (const m of [b.in, b.out]) for (const [k, v] of Object.entries(m)) if (v.exp + 3_600_000 < now) delete m[k];
  mkdirSync(dirname(bridgeFile(home)), { recursive: true, mode: 0o700 });
  writeFileAtomic(bridgeFile(home), JSON.stringify(b), 0o600);
}

export type MirrorNotice = { hub?: string; nonce: string; toolName: string; summary: string; reason: string; cmdHash: string; expiresAt: number; harness: string };

/** Records one team ask as a local approval request. Idempotent: the nonce is derived from the ask. */
export function mirrorOne(ledger: Ledger, c: Pick<Ctx, "cfg">, a: PendingAsk, hub?: string): MirrorNotice | null {
  const nonce = teamNonce(c.cfg.teamId, a.requestId);
  const expiresAt = Date.now() + Math.max(0, a.ttlSec - a.ageSec) * 1000; // remaining life, measured on the team's clock
  const summary = redact(a.summary).slice(0, 400);
  const reason = redact(`Team approval${hub ? ` [hub ${hub}]` : ""} for ${a.requester.name} (${a.have}/${a.needed} so far)`).slice(0, 300);
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const seen = (ledger.database.prepare("SELECT payload FROM events WHERE ts >= ? AND event_type = 'ApprovalRequested' AND payload LIKE ?").all(since, `%${nonce}%`) as Array<{ payload: string | null }>)
    .some((r) => { try { return (JSON.parse(r.payload ?? "{}") as { nonce?: string }).nonce === nonce; } catch { return false; } });
  if (seen) return null;
  const cmdHash = commandHash(a.toolName, summary);
  ledger.append({
    agent: "opengate", sessionId: "team-approval", eventType: "ApprovalRequested", toolName: a.toolName, cwd: null,
    payload: { via: "panel", team: true, ...(hub ? { hub } : {}), teamRequestId: a.requestId, requester: a.requester.name, nonce, expiresAt, toolName: a.toolName, summary, reason, cmdHash, harness: "team" },
  });
  return { ...(hub ? { hub } : {}), nonce, toolName: a.toolName, summary, reason, cmdHash, expiresAt, harness: "team" };
}

export type BridgeResult = { mirrored: number; forwarded: number; closed: number; settled: number; notified: number; errors: string[] };

export async function bridge(c: Ctx, opts: { st?: TeamState; /** Name of the named hub `c` is (labels what is mirrored); absent = the default hub. */ hub?: string; notify?: (n: MirrorNotice) => Promise<unknown> } = {}): Promise<BridgeResult> {
  const out: BridgeResult = { mirrored: 0, forwarded: 0, closed: 0, settled: 0, notified: 0, errors: [] };
  const nowMs = c.now().getTime();
  let st = opts.st ?? await loadState(c);
  const b = readBridge(c.home);
  const me = st.members.find((m) => m.fp === c.id.fingerprint);

  // 0. remember every ask I could answer (a panel click may have mirrored one before this process saw it).
  const mayAnswer = me !== undefined && can(me.role, "approve");
  if (mayAnswer) for (const a of pendingAsks(st, c.id.fingerprint, nowMs)) if (!a.mine && !a.answered) b.in[teamNonce(c.cfg.teamId, a.requestId)] ??= { requestId: a.requestId, exp: Date.now() + Math.max(0, a.ttlSec - a.ageSec) * 1000 };

  // 1. forward local decisions on mirrored asks (panel / Telegram / CLI all land here as ApprovalDecision).
  const since = new Date(nowMs - 25 * 3_600_000).toISOString();
  const decisions = (c.ledger.database.prepare("SELECT payload FROM events WHERE ts >= ? AND event_type = 'ApprovalDecision' ORDER BY id").all(since) as Array<{ payload: string | null }>)
    .flatMap((r) => { try { const p = JSON.parse(r.payload ?? "{}") as { nonce?: string; decision?: string; via?: string }; return p.nonce ? [p] : []; } catch { return []; } });
  for (const [nonce, rec] of Object.entries(b.in)) {
    if (rec.fwd) continue;
    const d = decisions.find((x) => x.nonce === nonce && (x.decision === "approve" || x.decision === "deny") && x.via !== "team-closed");
    if (!d) continue;
    try {
      const r = await answerApproval(c, rec.requestId, d.decision === "approve");
      rec.fwd = `${d.decision}:${r.state}`;
      out.forwarded++;
      st = opts.st ? st : await loadState(c);
    } catch (e) {
      rec.fwd = `refused:${(e as Error).message.slice(0, 80)}`;
      out.errors.push(`${rec.requestId.slice(0, 8)}: ${(e as Error).message}`);
    }
  }

  // 2. mirror what I may answer; close local requests whose team ask is no longer pending (answered by others / expired).
  const pending = pendingAsks(st, c.id.fingerprint, nowMs);
  if (mayAnswer) {
    for (const a of pending) {
      if (a.mine || a.answered) continue;
      const n = mirrorOne(c.ledger, c, a, opts.hub);
      b.in[teamNonce(c.cfg.teamId, a.requestId)] ??= { requestId: a.requestId, exp: Date.now() + Math.max(0, a.ttlSec - a.ageSec) * 1000 };
      if (!n) continue;
      out.mirrored++;
      if (opts.notify) { try { await opts.notify(n); out.notified++; } catch { /* a phone that cannot be told is not a reason to fail */ } }
    }
  }
  const livePending = new Set(pending.filter((a) => !a.mine && !a.answered).map((a) => teamNonce(c.cfg.teamId, a.requestId)));
  for (const [nonce, rec] of Object.entries(b.in)) {
    if (rec.fwd || livePending.has(nonce) || decisions.some((x) => x.nonce === nonce)) continue;
    if (st.asks.some((a) => a.requestId === rec.requestId)) {
      c.ledger.append({ agent: "opengate", sessionId: "team-approval", eventType: "ApprovalDecision", payload: { nonce, decision: "deny", via: "team-closed", detail: "the team ask was settled or expired" } });
      rec.fwd = "closed";
      out.closed++;
    }
  }

  // 3. my own team asks for deferred calls: the team's verdict becomes the call's local decision.
  for (const [nonce, rec] of Object.entries(b.out)) {
    const r = resolve(st, rec.requestId, nowMs);
    if (!r || r.state === "pending") { if (!r || nowMs > rec.exp) delete b.out[nonce]; continue; }
    if (r.state === "approved" || r.state === "denied") {
      c.ledger.append({ agent: "opengate", sessionId: "team-approval", eventType: "ApprovalDecision", payload: { nonce, decision: r.state === "approved" ? "approve" : "deny", via: "team", approvals: r.approvals, ...(r.deniedBy ? { deniedBy: r.deniedBy } : {}) } });
      out.settled++;
    }
    delete b.out[nonce];
  }
  writeBridge(c.home, b, nowMs);
  return out;
}

/** Gate side (deferred harnesses): file a team ask for a call that is already waiting as local request `nonce`. */
export async function fileDeferred(c: Ctx, input: { nonce: string; toolName: string; summary: string; ruleId: string; ttlSec: number }): Promise<string> {
  const { requestId } = await requestApproval(c, { toolName: input.toolName, summary: input.summary, ruleId: input.ruleId, ttlSec: input.ttlSec });
  const b = readBridge(c.home);
  b.out[input.nonce] = { requestId, exp: c.now().getTime() + input.ttlSec * 1000 };
  writeBridge(c.home, b, c.now().getTime());
  return requestId;
}
