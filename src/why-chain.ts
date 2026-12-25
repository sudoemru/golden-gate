/**
 * `opengate why <event id>` — the receipt chain around one event.
 *
 * Receipts name each other: an approval request, its answers, the grant made from it and the uses of that grant share
 * a nonce or a grant id; a gate decision names the grant that let it through, the untrusted-content receipt behind an
 * ask and the loop it was part of; the tool call that ran carries the decision's tool_use_id; a model call names its
 * reservation and the files it sent. This module follows those names from one event, a few hops out, and prints the
 * events in ledger order — request → answer → grant → rule/decision → run → file — each with its id.
 *
 * Reads only the ledger; no model; every string passes redact(). What it does NOT do: guess. Two receipts are linked
 * only by a value both carry (or by a direct id). A link that the receipts do not record is not shown — for example a
 * one-time approval is tied to its gate decision by the call fingerprint and position, and a decision made before
 * `tool_use_id` existed has no "ran" line.
 *
 * Bounded: at most MAX_NODES events, HOPS hops, and only a short id range around an event is read for neighbours.
 */
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { redact } from "./redact.ts";
import { fmtBytes } from "./format.ts";

const MAX_NODES = 40;
const HOPS = 3;
/** How many ids after a decision the tool run is looked for, and before a run the decision. */
const NEAR = 80;
/** Uses of one grant shown (first and newest); the rest are counted. */
const USES_SHOWN = 3;

export type ChainNode = {
  id: number; ts: string; type: string; agent: string; session: string;
  /** One line: what this receipt says. */
  text: string;
  /** Indented detail lines (files of a model call, the file a tool wrote). */
  detail: string[];
  /** How it was reached from the event asked about ("start" for that event). */
  via: string;
};
export type Chain = { start: number; found: boolean; nodes: ChainNode[]; /** Linked events left out by the size limit. */ omitted: number };

type P = Record<string, unknown>;
const parse = (e: LedgerEvent): P => { try { return e.payload ? JSON.parse(e.payload) as P : {}; } catch { return {}; } };
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): P => (v && typeof v === "object" && !Array.isArray(v) ? v as P : {});
const clip = (v: unknown, max: number): string => redact(str(v)).replace(/\s+/g, " ").slice(0, max);
const usd = (n: number): string => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

const NONCE_TYPES = ["ApprovalRequested", "ApprovalDecision", "ApprovalNotified", "ApprovalReasked", "ApprovalDeferredConsumed", "ApprovalRunNoticed", "StandingGrantCreated", "StandingGrantRefused"];
const GRANT_TYPES = ["StandingGrantCreated", "StandingGrantUsed", "StandingGrantRevoked", "BlanketScopeNarrowed"];
/** Every receipt type `receiptChain` looks up by value. */
const CHAIN_TYPES = new Set([...NONCE_TYPES, ...GRANT_TYPES, "ApprovalRequested", "ModelCall", "LoopSuspected"]);

/** One line per receipt type; an unknown type is its name. */
function describe(e: LedgerEvent, p: P): { text: string; detail: string[] } {
  const detail: string[] = [];
  const duties = p.approved_by !== undefined ? ` · requested_by ${str(p.requested_by) || "—"} · approved_by ${str(p.approved_by) || "—"}${p.self === true ? " · SELF" : ""}` : "";
  switch (e.eventType) {
    case "GateDecision": {
      const grant = obj(p.standing_grant), approver = obj(p.approver);
      const rule = str(p.rule) ? `rule "${clip(p.rule, 100)}"` : "no rule matched";
      const policy = str(p.policy_action) && p.policy_action !== p.decision ? ` (the policy said ${str(p.policy_action)})` : "";
      detail.push(`${rule}${policy}`);
      if (str(grant.id)) detail.push(`passed by ${str(grant.kind) || "standing"} grant ${str(grant.id)} (use ${num(grant.use) ?? "?"})`);
      else if (str(approver.via)) detail.push(`answered through ${clip(approver.via, 40)}`);
      if (str(p.reason)) detail.push(`reason: ${clip(p.reason, 200)}`);
      return { text: `${str(p.decision).toUpperCase() || "?"} ${clip(p.summary, 140) || (e.toolName ?? "")}`, detail };
    }
    case "ApprovalRequested": return { text: `asked through ${clip(p.via, 24) || "?"}: ${clip(p.summary, 120)}${str(p.reason) ? ` — ${clip(p.reason, 100)}` : ""}`, detail };
    case "ApprovalDecision": return { text: `answered ${str(p.decision) || "?"} through ${clip(p.via, 24) || "?"}${str(p.for) ? ` for ${clip(p.for, 16)}` : ""}${duties}`, detail };
    case "ApprovalNotified": return { text: `the operator was notified (${clip(p.via ?? p.channel, 24) || "phone"})`, detail };
    case "ApprovalReasked": return { text: "the question was asked again", detail };
    case "ApprovalDeferredConsumed": return { text: `the approval was spent (${clip(p.via, 32) || "by the retried call"})`, detail };
    case "ApprovalRunNoticed": return { text: "the call was run from the phone", detail };
    case "StandingGrantCreated": return { text: `${str(p.kind) || "exact"} grant ${str(p.grant)} made through ${clip(p.via, 24) || "?"} for ${clip(p.agent, 40) || "?"}, ${clip(p.span, 16) || "?"}: ${clip(p.summary, 100)}`, detail };
    case "StandingGrantRefused": return { text: `a ${str(p.kind) || "standing"} grant was refused (${clip(p.why, 24)})`, detail };
    case "StandingGrantUsed": return { text: `grant ${str(p.grant)} used (use ${num(p.use) ?? "?"}) by ${e.agent} for ${e.toolName ?? "?"}`, detail };
    case "StandingGrantRevoked": return { text: `grant ${str(p.grant)} ended by ${clip(p.by, 24) || "?"}${str(p.why) ? ` — ${clip(p.why, 80)}` : ""}`, detail };
    case "BlanketScopeNarrowed": return { text: `blanket ${str(p.grant)} no longer passes class ${clip(p.klass, 24)}`, detail };
    case "UntrustedContentSeen": return { text: `untrusted content seen in ${clip(p.source, 100)} (${Array.isArray(p.kinds) ? p.kinds.map((k) => clip(k, 20)).join(", ") : "?"})`, detail };
    case "LoopSuspected": return { text: `loop suspected (${str(p.kind)}): the same call ${num(p.count) ?? "?"}× within ${num(p.windowS) ?? "?"} s — shadow, nothing was blocked`, detail };
    case "ModelCallStarted": return { text: `model call reserved: ${clip(p.provider, 32)}/${clip(p.model, 48)}${num(p.reservedUsd) !== null ? `, up to ${usd(num(p.reservedUsd)!)}` : ""}`, detail };
    case "ModelCall": {
      const cost = num(p.costUsd);
      for (const f of Array.isArray(p.files) ? p.files : []) {
        const file = obj(f);
        detail.push(`file ${clip(file.path, 160)} · ${fmtBytes(num(file.bytes) ?? 0)} · sha256:${str(file.sha256).slice(0, 12)}${num(file.redactions) ? ` · ${num(file.redactions)} value(s) masked` : ""}`);
      }
      return { text: `model call ${str(p.status) || "?"}: ${clip(p.provider, 32)}/${clip(p.model, 48)} at ${clip(p.origin, 80)} · out ${fmtBytes(num(p.requestBytes) ?? num(p.promptBytes) ?? 0)}${num(p.responseBytes) !== null ? ` · in ${fmtBytes(num(p.responseBytes)!)}` : ""} · ${cost !== null ? usd(cost) : `cost ${str(p.costBasis) || "unknown"}`}${str(p.code) ? ` · ${clip(p.code, 24)}` : ""}`, detail };
    }
    case "ModelCallRefused": return { text: `model call refused before anything was sent: ${clip(p.code, 32)}`, detail };
    case "ModeChanged": return { text: `mode ${str(p.from)} → ${str(p.to)} by ${clip(p.by, 40)} through ${clip(p.via, 24)}${str(p.reason) ? ` — ${clip(p.reason, 100)}` : ""}`, detail };
    case "JobLeaseClaimed": return { text: `job ${clip(p.job, 60)} leased to ${clip(p.owner, 40)} (generation ${num(p.generation) ?? "?"}${p.takeover === true ? ", takeover" : ""})${duties}`, detail };
    case "JobLeaseReleased": return { text: `job ${clip(p.job, 60)} released by ${clip(p.owner, 40)} (generation ${num(p.generation) ?? "?"})`, detail };
    case "PostToolUse": case "PostToolUseFailure": {
      const input = obj(p.tool_input);
      const file = str(input.file_path) || str(input.notebook_path);
      if (file) detail.push(`file ${clip(file, 200)}`);
      return { text: `${e.eventType === "PostToolUse" ? "ran" : "FAILED"}: ${e.toolName ?? "?"}${str(input.command) ? ` ${clip(input.command, 120)}` : ""}`, detail };
    }
    default: return { text: e.toolName ? `${e.toolName}` : "", detail };
  }
}

/** The values an event shares with others, and the events it names directly. */
function names(e: LedgerEvent, p: P): { nonce: string; grant: string; fp: string; toolUse: string; ids: Array<{ id: number; via: string }> } {
  const ids: Array<{ id: number; via: string }> = [];
  const ref = (v: unknown, via: string): void => { const n = num(v); if (n !== null && Number.isInteger(n) && n > 0) ids.push({ id: n, via }); };
  let grant = str(p.grant);
  if (e.eventType === "GateDecision") {
    grant = str(obj(p.standing_grant).id);
    ref(obj(p.injection_taint).receipt, "the untrusted content behind the ask");
  }
  if (e.eventType === "UntrustedContentSeen") ref(p.event, "the output it was seen in");
  if (e.eventType === "LoopSuspected") { ref(p.first, "first decision of the loop"); ref(p.last, "the decision that completed the loop"); }
  if (e.eventType === "ModelCall") ref(p.reservation, "its reservation");
  if (e.eventType === "ModeNoticeSent") ref(p.change, "the change it announced");
  return { nonce: str(p.nonce), grant, fp: e.eventType === "GateDecision" ? str(p.call_fp) : str(p.fingerprint), toolUse: str(p.tool_use_id), ids };
}

export function receiptChain(ledger: Ledger, startId: number): Chain {
  attachCold(ledger); // ADR-037: a tiered payload reads from its cold segment, not as null
  const [start] = ledger.getMany([startId]);
  if (!start) return { start: startId, found: false, nodes: [], omitted: 0 };

  const seen = new Map<number, { e: LedgerEvent; p: P; via: string; hop: number }>();
  let omitted = 0;
  const add = (e: LedgerEvent, via: string, hop: number): boolean => {
    if (seen.has(e.id)) return false;
    if (seen.size >= MAX_NODES) { omitted++; return false; }
    seen.set(e.id, { e, p: parse(e), via, hop });
    return true;
  };
  add(start, "start", 0);

  // One pass over the ledger for every type a chain can need, on the first lookup (an isolated receipt scans nothing), then
  // per-type rows from memory. Before: one full pass per type, each parsing every payload — on a ledger of hundreds of
  // thousands of events that was ~15 passes per `why`. Payloads parse lazily and only after a cheap text test on the value
  // the chain is looking for (`has`), so a blanket's 100k StandingGrantUsed rows are not parsed for one nonce.
  type Row = { e: LedgerEvent; p: P };
  let byType: Map<string, Row[]> | null = null;
  const ofType = (type: string): Row[] => {
    if (!byType) {
      byType = new Map();
      for (const e of ledger.ofTypesAfter([...CHAIN_TYPES], 0)) {
        let parsed: P | null = null;
        const row = { e, get p(): P { return parsed ??= parse(e); } };
        const rows = byType.get(e.eventType);
        if (rows) rows.push(row); else byType.set(e.eventType, [row]);
      }
    }
    return byType.get(type) ?? [];
  };
  /** The rows of `type` whose payload text mentions `value` at all: a superset of the rows whose field equals it (JSON escapes aside), parsed only afterwards. */
  const has = (type: string, value: string): Row[] => {
    if (!value) return [];
    const needle = JSON.stringify(value).slice(1, -1);
    return ofType(type).filter((x) => x.e.payload?.includes(needle));
  };
  const near = (from: number, to: number): LedgerEvent[] => {
    const ids: number[] = [];
    for (let i = Math.max(1, from); i <= to; i++) ids.push(i);
    return ids.length ? ledger.getMany(ids) : [];
  };

  for (let hop = 1; hop <= HOPS; hop++) {
    const frontier = [...seen.values()].filter((n) => n.hop === hop - 1);
    if (!frontier.length) break;
    for (const n of frontier) {
      const k = names(n.e, n.p);
      for (const r of k.ids) { const [e] = ledger.getMany([r.id]); if (e) add(e, r.via, hop); }
      if (k.nonce) for (const type of NONCE_TYPES) for (const x of has(type, k.nonce)) if (x.p.nonce === k.nonce) add(x.e, "same approval request", hop);
      if (k.grant) {
        for (const type of GRANT_TYPES) {
          const hits = has(type, k.grant).filter((x) => x.p.grant === k.grant);
          if (type !== "StandingGrantUsed") { for (const x of hits) add(x.e, "same grant", hop); continue; }
          // A blanket can have hundreds of uses: the first, the newest, and the one this chain is about.
          const shown = hits.length > USES_SHOWN ? [hits[0]!, ...hits.slice(-(USES_SHOWN - 1))] : hits;
          for (const x of shown) add(x.e, `same grant (${hits.length} use(s) in all)`, hop);
        }
      }
      if (k.fp) {
        if (n.e.eventType === "GateDecision") { for (const x of has("ApprovalRequested", k.fp)) if (x.p.fingerprint === k.fp) add(x.e, "a request for this exact call", hop); }
        // A spent one-time approval: the decision it paid for is written right after it, in the same gate call.
        else if (n.e.eventType === "ApprovalDeferredConsumed") { for (const e of near(n.e.id + 1, n.e.id + 6)) if (e.eventType === "GateDecision" && parse(e).call_fp === k.fp) add(e, "the decision this approval paid for", hop); }
      }
      if (k.toolUse) {
        if (n.e.eventType === "GateDecision") { for (const e of near(n.e.id + 1, n.e.id + NEAR)) if ((e.eventType === "PostToolUse" || e.eventType === "PostToolUseFailure") && e.sessionId === n.e.sessionId && parse(e).tool_use_id === k.toolUse) add(e, "the call that ran", hop); }
        else if (n.e.eventType === "PostToolUse" || n.e.eventType === "PostToolUseFailure") { for (const e of near(n.e.id - NEAR, n.e.id - 1)) if (e.eventType === "GateDecision" && e.sessionId === n.e.sessionId && parse(e).tool_use_id === k.toolUse) add(e, "the gate's decision for this call", hop); }
      }
      if (n.e.eventType === "ModelCallStarted") for (const x of ofType("ModelCall")) if (x.p.reservation === n.e.id) add(x.e, "the call this reservation was for", hop);
      // A grant's use is written just before the decision it let through, in the same gate call.
      if (n.e.eventType === "StandingGrantUsed") for (const e of near(n.e.id + 1, n.e.id + 6)) { const g = obj(parse(e).standing_grant); if (e.eventType === "GateDecision" && g.id === n.p.grant && g.use === n.p.use) add(e, "the decision this use let through", hop); }
      if (n.e.eventType === "GateDecision" && str(n.p.loop_key)) for (const x of ofType("LoopSuspected")) { const first = num(x.p.first), last = num(x.p.last); if (x.p.key === n.p.loop_key && x.e.sessionId === n.e.sessionId && first !== null && last !== null && first <= n.e.id && n.e.id <= last) add(x.e, "the loop this decision was part of", hop); }
    }
  }

  const nodes = [...seen.values()].sort((a, b) => a.e.id - b.e.id).map(({ e, p, via }): ChainNode => {
    const d = describe(e, p);
    return { id: e.id, ts: e.ts, type: e.eventType, agent: redact(e.agent).slice(0, 64), session: redact(e.sessionId).slice(0, 64), text: redact(d.text), detail: d.detail.map((x) => redact(x)), via };
  });
  return { start: startId, found: true, nodes, omitted };
}

export function renderChain(c: Chain): string {
  if (!c.found) return `No event #${c.start}.`;
  const lines = [c.nodes.length > 1 ? `Receipt chain around #${c.start} (${c.nodes.length} receipts, oldest first):` : `Receipt #${c.start} — no other receipt names it or is named by it:`];
  for (const n of c.nodes) {
    const mark = n.id === c.start ? "▶" : " ";
    lines.push(`${mark} #${n.id}  ${n.ts.slice(0, 19).replace("T", " ")}Z  ${n.type}${n.text ? ` — ${n.text}` : ""}`);
    for (const d of n.detail) lines.push(`      ${d}`);
    if (n.id !== c.start) lines.push(`      ↳ ${n.via}`);
  }
  if (c.omitted) lines.push(`  … ${c.omitted} more linked receipt(s) not shown (limit ${MAX_NODES}).`);
  if (c.nodes.length > 1) lines.push("", "Each id: opengate why <id>");
  return lines.join("\n");
}
