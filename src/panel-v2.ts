/**
 * Panel v2 views: Status (mirrors the MCP `status` tool), superseded brain
 * history, and policy replay. Everything here is read-only; every string that
 * leaves passes redact(). Replay never touches the home policy — the
 * candidate lives only in the request.
 */
import { createHash } from "node:crypto";
import type { Ledger } from "./ledger.ts";
import { opengateHome } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { statusRows } from "./mcp-tools.ts";
import { redact, redactValue } from "./redact.ts";
import { loadPolicy, parsePolicyText, policyFileProblems } from "./policy.ts";
import { replayInputs, replayPolicies } from "./policy-replay.ts";
import { pendingApprovals, panelWatched } from "./approver-panel.ts";

export type Payload = { status: number; body: unknown };

/** The `status` MCP rows, as data (+ whether a panel watcher is registered). */
export function statusView(ledger: Ledger, scope?: string): Payload {
  const home = opengateHome();
  const rows = statusRows(ledger, new MemoryStore(ledger), home, scope ?? process.cwd());
  return { status: 200, body: { scope: redact(scope ?? process.cwd()), rows: rows.map(([label, value]) => ({ label, value: redact(value) })), pending: pendingApprovals(ledger).length, watched: panelWatched() } };
}

/** Facts that no longer stand, with what replaced them — the other half of "why". */
export function supersededView(ledger: Ledger, q: string | null, limit = 80): Payload {
  const store = new MemoryStore(ledger);
  const words = (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const all = store.all();
  const byId = new Map(all.map((m) => [m.id, m]));
  const rows = all
    .filter((m) => m.supersededBy !== null || m.invalidatedByEvent !== null)
    .filter((m) => { const hay = m.content.toLowerCase(); return words.every((w) => hay.includes(w)); })
    .sort((a, b) => b.id - a.id);
  const stamps = new Map(ledger.getMany([...new Set(rows.flatMap((m) => (m.invalidatedByEvent === null ? [] : [m.invalidatedByEvent])))]).map((e) => [e.id, e.ts]));
  return {
    status: 200,
    body: {
      total: rows.length,
      facts: rows.slice(0, Math.min(300, Math.max(1, limit))).map((m) => ({
        id: m.id, kind: m.kind, content: redact(m.content), createdAt: m.createdAt, sources: m.sourceEventIds.length,
        supersededBy: m.supersededBy === null ? null : { id: m.supersededBy, content: redact(byId.get(m.supersededBy)?.content ?? "").slice(0, 300) },
        invalidatedAt: m.invalidatedByEvent === null ? null : stamps.get(m.invalidatedByEvent) ?? null,
      })),
    },
  };
}

export const MAX_POLICY_BYTES = 262_144;

/** Replay a pasted candidate policy over the real gated calls; nothing is saved or adopted. */
export function replayView(ledger: Ledger, body: unknown): Payload {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const text = typeof b.policy === "string" ? b.policy : "";
  if (!text.trim()) return { status: 400, body: { ok: false, message: "paste or upload a candidate policy (JSON)" } };
  if (text.length > MAX_POLICY_BYTES) return { status: 413, body: { ok: false, message: `the policy is over ${MAX_POLICY_BYTES} bytes` } };
  const d = Number(b.days ?? 30);
  const days = Number.isFinite(d) ? Math.min(365, Math.max(1, Math.floor(d))) : 30;
  const candidate = parsePolicyText(text);
  if (!candidate) return { status: 422, body: { ok: false, message: "that is not a readable policy file", problems: policyFileProblems(text).map((p) => redact(p)).slice(0, 20) } };
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const ids = (ledger.database.prepare("SELECT id FROM events WHERE ts >= ? AND event_type IN ('GateDecision', 'PostToolUse', 'PostToolUseFailure')").all(since) as Array<{ id: number }>).map((r) => r.id);
  const { inputs, skipped } = replayInputs(ledger.getMany(ids));
  const report = replayPolicies(inputs, loadPolicy(), candidate, skipped);
  // Per-call rows: only those whose verdict moved (the report keeps just 3 examples per transition).
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  try {
    ledger.append({
      agent: "panel", sessionId: "panel", eventType: "PolicySimulated", cwd: process.cwd(),
      payload: { file: hash, days, calls: report.calls, changed: report.changed, loosened: report.loosened, via: "panel", transitions: Object.fromEntries(report.transitions.map((t) => [`${t.from}>${t.to}`, t.n])) },
    });
  } catch { /* the answer stands without its receipt */ }
  return { status: 200, body: { ok: true, days, hash, problems: policyFileProblems(text).map((p) => redact(p)).slice(0, 20), report: redactValue(report) } };
}
