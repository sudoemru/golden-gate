/**
 * Ledger -> OpenTelemetry GenAI spans (ADR-019).
 *
 * Conventions: OpenTelemetry GenAI semantic conventions, which moved out of the core repo into
 * github.com/open-telemetry/semantic-conventions-genai (core semantic-conventions v1.44.0). Status of every
 * GenAI attribute used here: Development — names may still change. Read on 2026-11-02: span
 * `execute_tool {gen_ai.tool.name}` (kind INTERNAL), `gen_ai.operation.name` = `execute_tool` / `invoke_agent`,
 * `gen_ai.tool.{name,type,call.id,call.arguments,call.result}`, `gen_ai.agent.name`, `gen_ai.conversation.id`,
 * `error.type`.
 *
 * Mapping: session -> one trace; the session's span `invoke_agent {agent}` is the root; every gated tool call
 * (GateDecision, joined to its PostToolUse / PostToolUseFailure) -> a child `execute_tool {tool}` span. What the
 * conventions have no word for — the gate's decision, rule reason, the ledger event id — goes under `opengate.*`.
 * A denied call is a span with status ERROR and `error.type = opengate.denied`: the operation did not happen.
 * Receipts that flag something (OutputFlagged, ToolDescriptionFlagged, McpToolManifestChanged, PolicyChanged, Halt*)
 * ride on the root span as span events.
 *
 * Privacy: tool arguments and results are NOT exported unless `content` is set, and then only redacted and clipped
 * (the conventions themselves say "SHOULD NOT capture by default"). Ids are derived from the session and event id,
 * so the same ledger exports byte-identically.
 */
import { createHash } from "node:crypto";
import type { LedgerEvent } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import { summarize } from "./gate.ts";

export const SEMCONV = {
  source: "github.com/open-telemetry/semantic-conventions-genai (GenAI semantic conventions; core semantic-conventions v1.44.0)",
  core: "1.44.0",
  status: "Development",
  readOn: "2026-11-02",
} as const;

type AnyValue = { stringValue: string } | { intValue: string } | { boolValue: boolean };
export type KeyValue = { key: string; value: AnyValue };
export type OtlpSpan = {
  traceId: string; spanId: string; parentSpanId: string; name: string; kind: number;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: KeyValue[];
  events: Array<{ timeUnixNano: string; name: string; attributes: KeyValue[] }>;
  status: { code: number; message?: string };
};
export type OtlpDoc = {
  resourceSpans: Array<{
    resource: { attributes: KeyValue[] };
    scopeSpans: Array<{ scope: { name: string; version: string }; spans: OtlpSpan[] }>;
  }>;
};
export type OtelOptions = { version: string; content?: boolean };

const CONTENT_MAX = 4096;
const FLAG_EVENTS = new Set(["OutputFlagged", "UntrustedContentSeen", "ToolDescriptionFlagged", "McpToolManifestChanged", "McpToolDiff", "PolicyChanged", "HaltSet", "HaltCleared", "ChainAnchored"]);

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const nano = (iso: string): string => String(BigInt(Date.parse(iso) || 0) * 1_000_000n);
const str = (key: string, v: string): KeyValue => ({ key, value: { stringValue: v } });
const int = (key: string, v: number): KeyValue => ({ key, value: { intValue: String(v) } });

function parse(e: LedgerEvent): Record<string, unknown> {
  try { return e.payload ? (JSON.parse(e.payload) as Record<string, unknown>) : {}; } catch { return {}; }
}

function clipJson(v: unknown): string {
  const t = JSON.stringify(redactValue(v));
  return t.length > CONTENT_MAX ? `${t.slice(0, CONTENT_MAX)}…` : t;
}

type Call = { gate: LedgerEvent; gp: Record<string, unknown>; end: LedgerEvent | null; post: Record<string, unknown> | null; failed: boolean };

function callsOf(events: LedgerEvent[]): Call[] {
  const calls: Call[] = [];
  const open = new Map<string, Call[]>(); // toolName -> allowed gate decisions still waiting for their result
  for (const e of events) {
    if (!e.toolName) continue;
    if (e.eventType === "GateDecision") {
      const gp = parse(e);
      const call: Call = { gate: e, gp, end: null, post: null, failed: false };
      calls.push(call);
      if (gp.decision !== "deny") (open.get(e.toolName) ?? open.set(e.toolName, []).get(e.toolName)!).push(call);
    } else if (e.eventType === "PostToolUse" || e.eventType === "PostToolUseFailure") {
      const queue = open.get(e.toolName);
      const post = parse(e);
      if (!queue?.length) continue;
      const mine = summarize(e.toolName, post.tool_input);
      const at = queue.findIndex((c) => c.gp.summary === mine);
      const hit = at >= 0 ? at : 0;
      const call = queue[hit]!;
      queue.splice(0, hit + 1); // earlier ones never ran (refused at the dialog)
      call.end = e; call.post = post; call.failed = e.eventType === "PostToolUseFailure";
    }
  }
  return calls;
}

export function ledgerToOtlp(events: LedgerEvent[], opts: OtelOptions): OtlpDoc {
  const bySession = new Map<string, LedgerEvent[]>();
  for (const e of [...events].sort((a, b) => a.id - b.id)) (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);

  const spans: OtlpSpan[] = [];
  for (const [sessionId, list] of bySession) {
    const calls = callsOf(list);
    const flags = list.filter((e) => FLAG_EVENTS.has(e.eventType));
    if (!calls.length && !flags.length) continue;
    const traceId = sha(`opengate:${sessionId}`).slice(0, 32);
    const rootId = sha(`${sessionId}:root`).slice(0, 16);
    const agentCounts = new Map<string, number>();
    for (const e of list) agentCounts.set(e.agent, (agentCounts.get(e.agent) ?? 0) + 1);
    const agent = [...agentCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    const first = list[0]!, last = list[list.length - 1]!;
    spans.push({
      traceId, spanId: rootId, parentSpanId: "", name: `invoke_agent ${agent}`, kind: 1,
      startTimeUnixNano: nano(first.ts), endTimeUnixNano: nano(last.ts),
      attributes: [str("gen_ai.operation.name", "invoke_agent"), str("gen_ai.agent.name", agent), str("gen_ai.conversation.id", sessionId), int("opengate.events", list.length)],
      events: flags.map((e) => ({ timeUnixNano: nano(e.ts), name: e.eventType, attributes: [int("opengate.event_id", e.id)] })),
      status: { code: 0 },
    });
    for (const c of calls) {
      const tool = c.gate.toolName!;
      const denied = c.gp.decision === "deny";
      const attributes: KeyValue[] = [
        str("gen_ai.operation.name", "execute_tool"), str("gen_ai.tool.name", tool), str("gen_ai.tool.type", "function"),
        str("gen_ai.agent.name", c.gate.agent), str("gen_ai.conversation.id", sessionId),
        int("opengate.event_id", c.gate.id), str("opengate.chain_hash", c.gate.hash),
      ];
      if (typeof c.gp.tool_use_id === "string") attributes.push(str("gen_ai.tool.call.id", c.gp.tool_use_id));
      if (typeof c.gp.decision === "string") attributes.push(str("opengate.decision", c.gp.decision));
      if (typeof c.gp.policy_action === "string") attributes.push(str("opengate.policy_action", c.gp.policy_action));
      if (typeof c.gp.reason === "string") attributes.push(str("opengate.reason", redact(c.gp.reason).slice(0, 300)));
      if (opts.content && c.post) {
        if (c.post.tool_input !== undefined) attributes.push(str("gen_ai.tool.call.arguments", clipJson(c.post.tool_input)));
        const result = c.post.tool_response ?? c.post.error;
        if (result !== undefined && !c.failed) attributes.push(str("gen_ai.tool.call.result", clipJson(result)));
      }
      let status: OtlpSpan["status"] = { code: 0 };
      if (denied) { attributes.push(str("error.type", "opengate.denied")); status = { code: 2, message: "denied by the gate" }; }
      else if (c.failed) { attributes.push(str("error.type", "tool_error")); status = { code: 2, message: "tool reported an error" }; }
      spans.push({
        traceId, spanId: sha(`${sessionId}:${c.gate.id}`).slice(0, 16), parentSpanId: rootId, name: `execute_tool ${tool}`, kind: 1,
        startTimeUnixNano: nano(c.gate.ts), endTimeUnixNano: nano((c.end ?? c.gate).ts), attributes, events: [], status,
      });
    }
  }
  return {
    resourceSpans: [{
      resource: { attributes: [str("service.name", "opengate"), str("service.version", opts.version)] },
      scopeSpans: [{ scope: { name: "opengate.export", version: `${opts.version} (GenAI semconv ${SEMCONV.status}, core ${SEMCONV.core})` }, spans }],
    }],
  };
}

export const countSpans = (doc: OtlpDoc): number => doc.resourceSpans.reduce((n, r) => n + r.scopeSpans.reduce((m, s) => m + s.spans.length, 0), 0);

function parseHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (raw ?? "").split(",")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  return out;
}

/** POST the document as OTLP/HTTP JSON, `batch` spans at a time. Only ever called when the user named a URL. */
export async function postOtlp(url: string, doc: OtlpDoc, opts: { batch?: number; headers?: string; timeoutMs?: number }): Promise<{ posted: number }> {
  const endpoint = /\/v1\/traces\/?$/.test(url) ? url.replace(/\/$/, "") : `${url.replace(/\/$/, "")}/v1/traces`;
  const headers = { "content-type": "application/json", ...parseHeaders(opts.headers ?? process.env.OTEL_EXPORTER_OTLP_HEADERS) };
  const all = doc.resourceSpans[0]!.scopeSpans[0]!.spans;
  const size = Math.max(1, opts.batch ?? 500);
  let posted = 0;
  for (let i = 0; i < Math.max(all.length, 1); i += size) {
    const part: OtlpDoc = { resourceSpans: [{ resource: doc.resourceSpans[0]!.resource, scopeSpans: [{ scope: doc.resourceSpans[0]!.scopeSpans[0]!.scope, spans: all.slice(i, i + size) }] }] };
    const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(part), signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (!res.ok) throw new Error(`collector refused the export: HTTP ${res.status}`);
    posted++;
    if (!all.length) break;
  }
  return { posted };
}
