/**
 * Evidence collection for `opengate compliance export` (ADR-026).
 *
 * Reads the ledger and the home directory and counts what is actually there for a period. It never
 * infers: a thing the ledger has no receipt for is reported as absent ("not evidenced"), not as zero
 * incidents. Everything that leaves this module has passed `redactValue`; raw prompts, tool inputs and
 * tool outputs are never read here (only the event envelope and the gate's own receipt fields), and the
 * gate's free-text `reason`/`summary` only travel with `content: true`.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { chainHead, checkAnchor, parseAnchor, verifyAnchorSig, type Anchor } from "./anchor.ts";
import { redact, redactValue } from "./redact.ts";

export type Range = { from: string | null; to: string | null };

export type Counted = Array<{ key: string; n: number }>;

export type ApprovalRow = {
  requestId: number | null;
  decisionId: number | null;
  ts: string;
  channel: string;
  tool: string | null;
  decision: "approved" | "denied" | "pending";
  latencyMs: number | null;
};

export type EventRow = { id: number; ts: string; type: string; agent: string; tool: string | null; detail: string };

export type Evidence = {
  period: { from: string | null; to: string | null; events: number; firstTs: string | null; lastTs: string | null; spanDays: number | null };
  chain: {
    ok: boolean; events: number; brokenAtId: number | null; unverifiable: number;
    headId: number | null; head: string | null; encryption: string; unopenablePayloads: number;
  };
  anchors: {
    homeCopies: number;
    latest: null | { lastId: number; ts: string; ageDays: number | null; keyId: string; signatureValid: boolean; headInChain: boolean; problems: string[] };
    receipts: Array<{ id: number; ts: string; lastId: number | null; keyId: string | null; external: boolean }>;
    externalCopies: number;
  };
  agents: Array<{ agent: string; events: number; toolResults: number }>;
  sessions: number;
  gate: {
    total: number; byDecision: Counted; byTool: Counted; byAgent: Counted; byAgentDecision: Array<{ agent: string; decision: string; n: number }>;
    byToolDecision: Array<{ tool: string; decision: string; n: number }>;
    asks: number; asksApproved: number; asksDenied: number; asksPending: number;
    halted: number; secretLockdown: number; rateLimited: number; judged: number; checkpointed: number; failClosed: number;
    byRule: Counted;
    unreadable: number;
    /** Only with `content`: the gate's own reason text for each denial (redacted, clipped, newest 200). */
    denials?: Array<{ id: number; ts: string; agent: string; tool: string | null; reason: string }>;
  };
  approvals: {
    requested: number; decided: number; approved: number; denied: number; unmatchedRequests: number; unmatchedDecisions: number;
    byChannel: Counted; latency: { n: number; p50: number | null; p95: number | null; max: number | null };
    approverIdentity: string; rows: ApprovalRow[];
  };
  policy: {
    changes: Array<{ id: number; ts: string; scope: string; path: string; from: string | null; to: string; first: boolean; loosened: number; tightened: number; actor: string; via: string }>;
    loosened: number; tightened: number; outOfBand: number;
  };
  halt: { sets: EventRow[]; clears: EventRow[] };
  mcp: {
    pinned: EventRow[]; changed: EventRow[]; accepted: EventRow[]; descriptionFlags: EventRow[]; outputFlags: number; taintRedacted: number;
  };
  sync: { runs: number; runsWithProblems: number; lastRunTs: string | null; paired: number; teamEvents: number };
  backup: { made: number; verified: number; verifiedFailed: number; failed: number; uploaded: number; restored: number; lastMadeTs: string | null; lastVerifiedTs: string | null };
  handoffs: { sent: number; denied: number; acked: number };
  memory: { distillRuns: number; factsSuperseded: number; factsCorrected: number };
  retention: { oldestTs: string | null; newestTs: string | null; spanDays: number | null; atLeast183Days: boolean };
};

const DAY = 86_400_000;
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** `2026-10-01` → start of that UTC day; `2026-10-01T…` as given. Throws on nonsense, so a typo is not "all time". */
export function parseBound(raw: string, end: boolean): string {
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    const ms = Date.parse(`${t}T00:00:00.000Z`);
    if (!Number.isFinite(ms)) throw new Error(`not a date: ${raw}`);
    // --to <day> is inclusive of that day.
    return new Date(end ? ms + DAY - 1 : ms).toISOString();
  }
  const ms = Date.parse(t);
  if (!Number.isFinite(ms)) throw new Error(`not a date: ${raw} (use YYYY-MM-DD or an ISO timestamp)`);
  return new Date(ms).toISOString();
}

const inRange = (ts: string, r: Range): boolean => (r.from === null || ts >= r.from) && (r.to === null || ts <= r.to);

function pj(e: LedgerEvent): Record<string, unknown> | null {
  if (e.payload === null) return null;
  try {
    const v = JSON.parse(e.payload) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function counted(m: Map<string, number>, top = 40): Counted {
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([key, n]) => ({ key, n }));
}
const bump = (m: Map<string, number>, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1); };

function pct(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function ofType(ledger: Ledger, type: string, r: Range): LedgerEvent[] {
  return ledger.ofTypeAfter(type, 0).filter((e) => inRange(e.ts, r));
}

function row(e: LedgerEvent, detail: string): EventRow {
  return { id: e.id, ts: e.ts, type: e.eventType, agent: e.agent, tool: e.toolName, detail: redact(detail).slice(0, 300) };
}

export type CollectOpts = {
  now?: number; content?: boolean };

export function collectEvidence(ledger: Ledger, home: string, range: Range, opts: CollectOpts = {}): Evidence {
  attachCold(ledger, home); // ADR-037: tiered payloads read through payloadOf
  const db = ledger.database;
  const where = ["1=1"]; const args: string[] = [];
  if (range.from) { where.push("ts >= ?"); args.push(range.from); }
  if (range.to) { where.push("ts <= ?"); args.push(range.to); }
  const W = where.join(" AND ");
  const one = <T>(sql: string, ...a: string[]): T => db.prepare(sql).get(...a) as T;
  const total = one<{ n: number; lo: string | null; hi: string | null }>(`SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM events WHERE ${W}`, ...args);
  const all = one<{ n: number; lo: string | null; hi: string | null }>("SELECT COUNT(*) AS n, MIN(ts) AS lo, MAX(ts) AS hi FROM events");
  const span = (lo: string | null, hi: string | null): number | null => (lo && hi ? Math.round(((Date.parse(hi) - Date.parse(lo)) / DAY) * 10) / 10 : null);

  // --- chain -------------------------------------------------------------------------------------------
  const v = ledger.verify();
  const head = chainHead(ledger);
  let unopenable = 0;
  for (const e of ledger.ofTypeAfter("GateDecision", 0)) if (e.encrypted) unopenable++;
  const chain: Evidence["chain"] = {
    ok: v.ok, events: v.count, brokenAtId: v.brokenAtId, unverifiable: v.unverifiable,
    headId: head?.lastId ?? null, head: head?.hash ?? null, encryption: ledger.keyStatus === "ok" ? "payloads sealed at rest (AES-256-GCM)" : ledger.keyStatus === "malformed" ? "key malformed" : "payloads stored in the clear on disk (no OPENGATE_KEY)",
    unopenablePayloads: unopenable,
  };

  // --- anchors -----------------------------------------------------------------------------------------
  const anchorDir = join(home, "anchor", "heads");
  const files = existsSync(anchorDir) ? readdirSync(anchorDir).map((n) => /^anchor-(\d+)\.json$/.exec(n)).filter((m): m is RegExpExecArray => !!m).sort((a, b) => Number(b[1]) - Number(a[1])) : [];
  let latest: Evidence["anchors"]["latest"] = null;
  if (files[0]) {
    try {
      const a: Anchor = parseAnchor(readFileSync(join(anchorDir, files[0][0]), "utf8"));
      const check = checkAnchor(ledger, a, { home });
      const row2 = db.prepare("SELECT hash FROM events WHERE id = ?").get(a.lastId) as { hash: string } | undefined;
      const ageMs = (opts.now ?? Date.now()) - Date.parse(a.ts);
      latest = { lastId: a.lastId, ts: a.ts, ageDays: Number.isFinite(ageMs) ? Math.round((ageMs / DAY) * 10) / 10 : null, keyId: a.keyId, signatureValid: verifyAnchorSig(a), headInChain: row2?.hash === a.head, problems: check.problems.map((p) => redact(p)) };
    } catch { latest = null; }
  }
  const anchorReceipts = ofType(ledger, "ChainAnchored", range).map((e) => {
    const p = pj(e) ?? {};
    return { id: e.id, ts: e.ts, lastId: typeof p.lastId === "number" ? p.lastId : null, keyId: str(p.keyId), external: strs(p.targets).length > 1 };
  });

  // --- agents ------------------------------------------------------------------------------------------
  const agentRows = db.prepare(`SELECT agent, COUNT(*) AS events, SUM(CASE WHEN event_type IN ('PostToolUse','PostToolUseFailure') THEN 1 ELSE 0 END) AS tr FROM events WHERE ${W} GROUP BY agent ORDER BY events DESC`).all(...args) as Array<{ agent: string; events: number; tr: number }>;
  const sessions = one<{ n: number }>(`SELECT COUNT(DISTINCT session_id) AS n FROM events WHERE ${W}`, ...args).n;

  // --- gate --------------------------------------------------------------------------------------------
  const byDecision = new Map<string, number>(); const byTool = new Map<string, number>(); const byAgent = new Map<string, number>();
  const byAgentDecision = new Map<string, number>(); const byToolDecision = new Map<string, number>(); const byRule = new Map<string, number>();
  let asks = 0, halted = 0, lockdown = 0, rateLimited = 0, judged = 0, checkpointed = 0, failClosed = 0, unreadable = 0;
  const gateEvents = ofType(ledger, "GateDecision", range);
  const denials: NonNullable<Evidence["gate"]["denials"]> = [];
  for (const e of gateEvents) {
    const p = pj(e);
    if (!p) { unreadable++; continue; }
    const decision = str(p.decision) ?? "unknown";
    const tool = e.toolName ?? "(none)";
    bump(byDecision, decision); bump(byTool, tool); bump(byAgent, e.agent);
    bump(byAgentDecision, `${e.agent}\u0000${decision}`); bump(byToolDecision, `${tool}\u0000${decision}`);
    if (str(p.policy_action) === "ask") asks++;
    if (p.halted === true) halted++;
    const reason = str(p.reason) ?? "";
    if (opts.content && decision === "deny") denials.push({ id: e.id, ts: e.ts, agent: e.agent, tool: e.toolName, reason: redact(reason).slice(0, 300) });
    if (/^Secret lockdown/i.test(reason) || /Secret lockdown:/i.test(str(p.rule) ?? "")) lockdown++;
    if (p.rate && typeof p.rate === "object") rateLimited++;
    if (p.judge) judged++;
    if (p.checkpoint && typeof p.checkpoint === "object" && "id" in (p.checkpoint as object)) checkpointed++;
    if (p.guard || p.timeout) failClosed++;
    const rule = str(p.rule);
    if (rule) bump(byRule, redact(rule).slice(0, 120));
  }
  const split = (m: Map<string, number>, a: string, b: string) => [...m.entries()].map(([k, n]) => { const [x, y] = k.split("\u0000"); return { [a]: x!, [b]: y!, n }; }).sort((p, q) => (q.n as number) - (p.n as number));

  // --- approvals ---------------------------------------------------------------------------------------
  const reqs = ofType(ledger, "ApprovalRequested", range);
  // A decision can land after --to; look it up across the ledger by nonce, but only count requests in range.
  const decs = ledger.ofTypeAfter("ApprovalDecision", 0);
  const decByNonce = new Map<string, LedgerEvent>();
  for (const d of decs) { const n = str(pj(d)?.nonce); if (n && !decByNonce.has(n)) decByNonce.set(n, d); }
  const usedNonces = new Set<string>();
  const rows: ApprovalRow[] = []; const lat: number[] = []; const byChannel = new Map<string, number>();
  let approved = 0, denied = 0, unmatched = 0;
  for (const r of reqs) {
    const p = pj(r) ?? {};
    const nonce = str(p.nonce); const d = nonce ? decByNonce.get(nonce) : undefined;
    const channel = str(p.via) ?? (r.sessionId.replace(/-approval$/, "") || "unknown");
    if (d && nonce) {
      usedNonces.add(nonce);
      const dp = pj(d) ?? {};
      const yes = /^approv/i.test(str(dp.decision) ?? "");
      const ms = Math.max(0, Date.parse(d.ts) - Date.parse(r.ts));
      lat.push(ms); if (yes) approved++; else denied++;
      bump(byChannel, str(dp.via) ?? channel);
      rows.push({ requestId: r.id, decisionId: d.id, ts: r.ts, channel: str(dp.via) ?? channel, tool: r.toolName ?? str(p.toolName), decision: yes ? "approved" : "denied", latencyMs: ms });
    } else {
      unmatched++; bump(byChannel, channel);
      rows.push({ requestId: r.id, decisionId: null, ts: r.ts, channel, tool: r.toolName ?? str(p.toolName), decision: "pending", latencyMs: null });
    }
  }
  const decInRange = decs.filter((d) => inRange(d.ts, range));
  const unmatchedDecisions = decInRange.filter((d) => { const n = str(pj(d)?.nonce); return !n || !reqs.some((r) => str(pj(r)?.nonce) === n); }).length;
  lat.sort((a, b) => a - b);
  // Terminal / session approvals have no request row: count what the gate itself recorded.
  let asksApproved = 0, asksDenied = 0, asksPending = 0;
  for (const e of gateEvents) {
    const p = pj(e); if (!p || str(p.policy_action) !== "ask") continue;
    const via = str((p.approver as Record<string, unknown> | undefined)?.via) ?? "";
    if (/pending/.test(via)) asksPending++;
    else if (str(p.decision) === "allow") asksApproved++;
    else asksDenied++;
  }

  // --- policy ------------------------------------------------------------------------------------------
  const changes = ofType(ledger, "PolicyChanged", range).map((e) => {
    const p = pj(e) ?? {};
    return {
      id: e.id, ts: e.ts, scope: str(p.scope) ?? "?", path: redact(str(p.path) ?? "?"), from: str(p.from), to: str(p.to) ?? "?", first: p.first === true,
      loosened: strs(p.loosened).length, tightened: strs(p.tightened).length, actor: redact(str(p.actor) ?? "unknown"), via: redact(str(p.via) ?? "out-of-band"),
    };
  });

  // --- halt / mcp --------------------------------------------------------------------------------------
  const sets = ofType(ledger, "HaltSet", range).map((e) => { const p = pj(e) ?? {}; return row(e, `by ${str(p.by) ?? "?"}${p.until ? ` until ${String(p.until)}` : ""}${opts.content && p.reason ? ` — ${String(p.reason)}` : ""}`); });
  const clears = ofType(ledger, "HaltCleared", range).map((e) => { const p = pj(e) ?? {}; return row(e, `by ${str(p.by) ?? "?"}`); });
  const pinned = ofType(ledger, "McpToolPinned", range).map((e) => { const p = pj(e) ?? {}; return row(e, `server ${str(p.server) ?? "?"}: ${String(p.count ?? "?")} tool(s) pinned`); });
  const changed = ofType(ledger, "McpToolManifestChanged", range).map((e) => {
    const p = pj(e) ?? {}; const n = (k: string): number => (Array.isArray(p[k]) ? (p[k] as unknown[]).length : 0);
    return row(e, `server ${str(p.server) ?? "?"}: +${n("added")} ~${n("changed")} -${n("missing")} (action ${str(p.action) ?? "?"})`);
  });
  const accepted = ofType(ledger, "McpToolPinAccepted", range).map((e) => { const p = pj(e) ?? {}; return row(e, `server ${str(p.server) ?? "?"}: ${String(p.accepted ?? "?")} accepted`); });
  const flags = ofType(ledger, "ToolDescriptionFlagged", range).map((e) => { const p = pj(e) ?? {}; return row(e, `${str(p.server) ?? "?"}.${str(p.tool) ?? "?"}: ${strs(p.kinds).join(", ")}`); });

  // --- sync / backup ----------------------------------------------------------------------------------
  const syncRuns = ofType(ledger, "SyncRan", range);
  const withProblems = syncRuns.filter((e) => { const p = pj(e); return !!p && ((Array.isArray(p.problems) && p.problems.length > 0) || p.failed != null); }).length;
  const made = ofType(ledger, "BackupMade", range); const ver = ofType(ledger, "BackupVerified", range);
  const last = (xs: LedgerEvent[]): string | null => xs.length ? xs[xs.length - 1]!.ts : null;

  const ev: Evidence = {
    period: { from: range.from, to: range.to, events: total.n, firstTs: total.lo, lastTs: total.hi, spanDays: span(total.lo, total.hi) },
    chain,
    anchors: { homeCopies: files.length, latest, receipts: anchorReceipts, externalCopies: anchorReceipts.filter((a) => a.external).length },
    agents: agentRows.map((a) => ({ agent: redact(a.agent), events: a.events, toolResults: a.tr ?? 0 })),
    sessions,
    gate: {
      total: gateEvents.length, byDecision: counted(byDecision), byTool: counted(byTool), byAgent: counted(byAgent),
      byAgentDecision: split(byAgentDecision, "agent", "decision") as Evidence["gate"]["byAgentDecision"],
      byToolDecision: split(byToolDecision, "tool", "decision") as Evidence["gate"]["byToolDecision"],
      asks, asksApproved, asksDenied, asksPending, halted, secretLockdown: lockdown, rateLimited, judged, checkpointed, failClosed, byRule: counted(byRule, 25), unreadable, ...(opts.content ? { denials: denials.slice(-200) } : {}),
    },
    approvals: {
      requested: reqs.length, decided: approved + denied, approved, denied, unmatchedRequests: unmatched, unmatchedDecisions,
      byChannel: counted(byChannel),
      latency: { n: lat.length, p50: pct(lat, 50), p95: pct(lat, 95), max: lat.length ? lat[lat.length - 1]! : null },
      approverIdentity: "channel only (terminal, panel, telegram, email, phone); the ledger does not record which individual answered",
      rows,
    },
    policy: { changes, loosened: changes.reduce((s, c) => s + c.loosened, 0), tightened: changes.reduce((s, c) => s + c.tightened, 0), outOfBand: changes.filter((c) => c.via === "out-of-band").length },
    halt: { sets, clears },
    mcp: { pinned, changed, accepted, descriptionFlags: flags, outputFlags: ofType(ledger, "OutputFlagged", range).length, taintRedacted: ofType(ledger, "TaintRedacted", range).length },
    sync: {
      runs: syncRuns.length, runsWithProblems: withProblems, lastRunTs: last(syncRuns), paired: ofType(ledger, "DevicePaired", range).length,
      teamEvents: ["TeamMemberAdded", "TeamMemberRemoved", "TeamRoleChanged", "TeamIdentityCreated"].reduce((s, t) => s + ofType(ledger, t, range).length, 0),
    },
    backup: {
      made: made.length, verified: ver.length, verifiedFailed: ver.filter((e) => pj(e)?.ok === false).length, failed: ofType(ledger, "BackupFailed", range).length,
      uploaded: ofType(ledger, "BackupUploaded", range).length, restored: ofType(ledger, "BackupRestored", range).length, lastMadeTs: last(made), lastVerifiedTs: last(ver),
    },
    handoffs: { sent: ofType(ledger, "Handoff", range).length, denied: ofType(ledger, "HandoffDenied", range).length, acked: ofType(ledger, "HandoffAck", range).length },
    memory: { distillRuns: ofType(ledger, "DistillRun", range).length, factsSuperseded: ofType(ledger, "FactSuperseded", range).length, factsCorrected: ofType(ledger, "FactCorrected", range).length },
    retention: { oldestTs: all.lo, newestTs: all.hi, spanDays: span(all.lo, all.hi), atLeast183Days: (span(all.lo, all.hi) ?? 0) >= 183 },
  };
  return redactValue(ev) as Evidence;
}

export { sha as sha256Hex };
