/**
 * Adapter: Claude Code hook JSON (stdin) → a ledger EventInput.
 *
 * Claude Code invokes hooks with a JSON object on stdin. The fields we care
 * about are stable across hook events: session_id, hook_event_name, cwd, and
 * per-event extras (tool_name/tool_input on PreToolUse, plus tool_response on
 * PostToolUse, prompt on UserPromptSubmit).
 *
 * Contract with the caller (cli.ts): NEVER throw into the agent's turn. A
 * recording failure is our problem, not the operator's session — parse errors
 * return null and the CLI logs them to ~/.opengate/error.log.
 */
import type { EventInput } from "./ledger.ts";
import { agentIdentity, agentName, claimedAgent } from "./agents.ts";
import { findings, redactValue, MAX_REDACT_DEPTH } from "./redact.ts";
import type { KnownValueScanner } from "./taint.ts";

/**
 * Output redaction (plan v3 PR-2, H6): what a tool PRINTED goes into the ledger masked.
 *
 * The recorder used to store `tool_response` as it came. The ledger is the agents' shared brain, it is synced, mirrored
 * and distilled, and on most machines it is not encrypted: a `cat .env`, a failing connection string or a `printenv`
 * left the secret in a place nothing rotates. So the fields a tool or a model wrote (`tool_response`, `error`,
 * `tool_use_error`, `last_assistant_message`) pass two scans before the event is stored:
 *
 *  - known values (`KnownValueScanner`): secrets this process can see in its own environment, found verbatim, whatever
 *    their shape;
 *  - shapes (`redactValue`): provider keys, JWTs, private-key blocks, auth schemes, `NAME=value` secrets, URL
 *    passwords, and any string under a key named like a secret.
 *
 * Structure-preserving: only strings change, never keys, numbers, booleans or the shape of the value, so everything
 * that reads a stored result by its structure (friction's `is_error`, doctor's blocked-call probe, the waste figures)
 * reads the same thing. A string that IS JSON (Hermes hands its results over that way) is parsed, redacted by its
 * structure and written back as JSON only when something in it changed: untouched results stay byte-identical.
 * `tool_input` is not touched: history and restore replay it exactly, and a credential in an input is the gate's
 * business before the call (policy.ts), not the recorder's after it.
 *
 * Cost: one pass over the text (measured 16.12.2026: ~0.2 ms per KiB). A string longer than OUTPUT_SCAN_HEAD is
 * scanned up to that point only: the ledger keeps at most MAX_PAYLOAD_BYTES of a payload (ledger.ts
 * `truncatePayload`), and no stored byte can come from further into a string than that.
 */
export const OUTPUT_FIELDS = ["tool_response", "error", "tool_use_error", "last_assistant_message"] as const;
/** Twice the ledger's payload cap (32,768 bytes): the part of any one string that can reach the ledger lies inside it. */
export const OUTPUT_SCAN_HEAD = 65_536;
const JSON_TEXT = /^\s*[{[]/;

export type OutputFindings = {
  /** What was masked, by class: redact.ts finding kinds, `named-field` (a value under a secret-like key), `known-value`. */
  classes: Record<string, number>;
  total: number;
};

/**
 * `payload` with its output fields redacted, and what was found. Returns the SAME payload object and `found: null` when
 * nothing changed. Pure: no I/O, the input is not mutated.
 */
export function redactOutput(payload: unknown, known?: KnownValueScanner): { payload: unknown; found: OutputFindings | null } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { payload, found: null };
  const classes: Record<string, number> = {};
  const count = (cls: string, n: number): void => { if (n > 0) classes[cls] = (classes[cls] ?? 0) + n; };

  const text = (s: string, key: string | undefined): string => {
    const head = s.length > OUTPUT_SCAN_HEAD ? s.slice(0, OUTPUT_SCAN_HEAD) : s;
    const k = known ? known.redactText(head) : { text: head, hits: 0 };
    const shaped = redactValue(k.text, key) as string;
    if (k.hits === 0 && shaped === head) return s;
    count("known-value", k.hits);
    if (shaped !== k.text) {
      const kinds = findings(k.text);
      if (kinds.length) for (const f of kinds) count(f.kind, f.n);
      else count("named-field", 1); // masked for the key it sits under, not for its shape
    }
    return head === s ? shaped : shaped + s.slice(OUTPUT_SCAN_HEAD);
  };

  const walk = (v: unknown, key: string | undefined, depth: number): unknown => {
    if (typeof v === "string") {
      // A JSON document carried as a string: redact it by its structure, keep the original bytes when nothing changed.
      if (v.length <= OUTPUT_SCAN_HEAD && JSON_TEXT.test(v)) {
        let parsed: unknown;
        try { parsed = JSON.parse(v); } catch { parsed = undefined; }
        if (parsed && typeof parsed === "object") {
          const next = walk(parsed, key, depth + 1);
          return next === parsed ? v : JSON.stringify(next);
        }
      }
      return text(v, key);
    }
    if (!v || typeof v !== "object") return v;
    if (depth >= MAX_REDACT_DEPTH) return redactValue(v, key); // its own "nested deeper than…" marker
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((x) => { const y = walk(x, key, depth + 1); if (y !== x) changed = true; return y; });
      return changed ? out : v;
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const y = walk(x, k, depth + 1);
      if (y !== x) changed = true;
      // Defined, not assigned: a parsed "__proto__" key is data.
      Object.defineProperty(out, k, { value: y, enumerable: true, writable: true, configurable: true });
    }
    return changed ? out : v;
  };

  const p = payload as Record<string, unknown>;
  let next: Record<string, unknown> | null = null;
  for (const field of OUTPUT_FIELDS) {
    if (p[field] === undefined) continue;
    // The field's own name is not a secret-like key; only keys INSIDE the value are.
    const y = walk(p[field], undefined, 0);
    if (y !== p[field]) (next ??= { ...p })[field] = y;
  }
  if (!next) return { payload, found: null };
  const total = Object.values(classes).reduce((a, b) => a + b, 0);
  return { payload: next, found: { classes, total } };
}

/** The payload stored when the scan itself failed: the output is left out rather than written unscanned. */
export function withoutOutput(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const out: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const field of OUTPUT_FIELDS) if (out[field] !== undefined) out[field] = "[output not recorded: the secret scan failed]";
  return out;
}

/**
 * Workflow linkage (P3): read `OPENGATE_WORKFLOW`/`OPENGATE_STEP` from the
 * environment a tool call ran in. Both are required together — a lone id with
 * no step (or vice versa) is not a link, it is a stray env var. Shared by
 * `parseClaudeHook` below (the recorder) and `gate.ts` (its own `GateDecision`
 * receipt) so the two writers of workflow-tagged events never diverge on what
 * counts as linked. New payload for NEW events only; it does not touch hash
 * material (see migrate.ts to16 and ADR-003).
 */
export function workflowLink(env: Record<string, string | undefined>): { workflow_id: number; step: number } | Record<string, never> {
  const workflowId = env.OPENGATE_WORKFLOW?.trim();
  const stepIdx = env.OPENGATE_STEP?.trim();
  if (workflowId && stepIdx && Number.isInteger(Number(workflowId)) && Number.isInteger(Number(stepIdx))) {
    return { workflow_id: Number(workflowId), step: Number(stepIdx) };
  }
  return {};
}

/**
 * A cost or token figure a hook payload carried (ADR-038), or nothing. Only a finite, non-negative number is taken, from
 * the fields a harness may use (`cost_usd`, `total_cost_usd`; `usage.input_tokens`+`output_tokens`, `total_tokens`).
 * Never estimated: no field, no figure.
 */
export function hookUsage(o: Record<string, unknown>): { costUsd?: number; tokens?: number } {
  const num = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined);
  const out: { costUsd?: number; tokens?: number } = {};
  const cost = num(o.cost_usd) ?? num(o.total_cost_usd);
  if (cost !== undefined) out.costUsd = cost;
  const u = o.usage && typeof o.usage === "object" && !Array.isArray(o.usage) ? o.usage as Record<string, unknown> : null;
  const parts = u ? [num(u.input_tokens), num(u.output_tokens)].filter((x): x is number => x !== undefined) : [];
  const tokens = num(o.total_tokens) ?? (parts.length ? parts.reduce((a, b) => a + b, 0) : undefined);
  if (tokens !== undefined) out.tokens = tokens;
  return out;
}

export function parseClaudeHook(raw: string, env: Record<string, string | undefined> = process.env): EventInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;

  const payload: Record<string, unknown> = {};
  if (o.tool_input !== undefined) payload.tool_input = o.tool_input;
  if (o.tool_response !== undefined) payload.tool_response = o.tool_response;
  // Links a post event to its GateDecision receipt (which carries the same id).
  if (typeof o.tool_use_id === "string") payload.tool_use_id = o.tool_use_id;
  if (o.prompt !== undefined) payload.prompt = o.prompt;
  if (o.message !== undefined) payload.message = o.message;
  if (o.source !== undefined) payload.source = o.source;
  // Stable identity (ADR-024): stamped once per session start, so log/stats/panel can show harness+device.
  if (o.hook_event_name === "SessionStart") payload.ident = agentIdentity(env).id;
  // PostToolUseFailure: the harness's error in place of a tool_response, and
  // whether the operator interrupted the call rather than the call failing.
  // Measured live 26.09 (Claude Code 2.1.283): `error` is a plain string. The
  // hooks page documents `tool_use_error: {type, message}`; both are kept.
  if (typeof o.error === "string") payload.error = o.error;
  if (o.tool_use_error !== undefined) payload.tool_use_error = o.tool_use_error;
  if (o.is_interrupt !== undefined) payload.is_interrupt = o.is_interrupt;
  // SubagentStop: which subagent, and the text it handed back.
  if (o.agent_type !== undefined) payload.agent_type = o.agent_type;
  if (o.agent_id !== undefined) payload.agent_id = o.agent_id;
  if (typeof o.last_assistant_message === "string") payload.last_assistant_message = o.last_assistant_message;
  // PermissionDenied: auto mode's reason, when it gives one.
  if (typeof o.reason === "string") payload.reason = o.reason;
  // Effort level ({level: "low" | … | "max"}). Kept because running a mechanical
  // read at high effort is a cost the operator can see and change — and because
  // this is a live signal: it cannot be recovered from a ledger that never
  // stored it.
  if (o.effort !== undefined) payload.effort = o.effort;
  // Cost/token figures the harness reported (ADR-038): kept so the recorder can file an AgentUsage receipt.
  const used = hookUsage(o);
  if (used.costUsd !== undefined) payload.cost_usd = used.costUsd;
  if (used.tokens !== undefined) payload.usage_tokens = used.tokens;

  // Workflow linkage (P3): when a step is in progress, the agent exports
  // OPENGATE_WORKFLOW/OPENGATE_STEP before running the tool.
  Object.assign(payload, workflowLink(env));
  // A label the delivering harness did not accept (OPENGATE_AGENT naming another harness): kept as evidence.
  if (claimedAgent(env)) payload.claimed_agent = claimedAgent(env);

  return {
    agent: agentName(env),
    sessionId: typeof o.session_id === "string" ? o.session_id : "unknown",
    eventType: typeof o.hook_event_name === "string" ? o.hook_event_name : "unknown",
    toolName: typeof o.tool_name === "string" ? o.tool_name : null,
    payload: Object.keys(payload).length ? payload : undefined,
    cwd: typeof o.cwd === "string" ? o.cwd : null,
  };
}

/**
 * Adapter: GitHub Copilot CLI hook JSON (stdin) → a ledger EventInput.
 *
 * Copilot's stdin is `{toolName, toolArgs}` — `toolArgs` is itself a JSON
 * *string*, not `{tool_name, tool_input}` like Claude Code's. The field names
 * differ enough that `parseClaudeHook` would silently record an empty, useless
 * event (toolName null, eventType "unknown") instead of failing loudly, so
 * this is its own mapper — the Claude Code path above is untouched. No
 * `session_id`/`cwd` field is documented in Copilot's payload at all; both
 * degrade the same way Claude Code's missing optional fields do.
 */
export function parseCopilotHook(raw: string, eventName: string, env: Record<string, string | undefined> = process.env): EventInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const toolName = typeof o.toolName === "string" ? o.toolName : null;

  let toolInput: unknown;
  if (typeof o.toolArgs === "string") {
    try {
      toolInput = JSON.parse(o.toolArgs);
    } catch {
      toolInput = o.toolArgs; // not JSON — keep the raw string rather than discard it
    }
  } else if (o.toolArgs !== undefined) {
    toolInput = o.toolArgs;
  }

  return {
    agent: agentName(env),
    sessionId: typeof o.sessionId === "string" ? o.sessionId : "unknown",
    eventType: eventName,
    toolName,
    payload: toolInput !== undefined ? { tool_input: toolInput } : undefined,
    cwd: typeof o.cwd === "string" ? o.cwd : null,
  };
}

/**
 * Adapter: Google Antigravity hook JSON (stdin) → a ledger EventInput.
 *
 * Antigravity's stdin is `{toolCall: {name, args}, stepIdx, ...}` — not
 * `{tool_name, tool_input}` like Claude Code's — so `parseClaudeHook` would
 * silently record an empty event (toolName null) the same way it would for
 * Copilot, hence its own mapper here (docs/plans/2026-09-17-p5-antigravity-contract.md
 * §2: PostToolUse carries `toolCall`, `stepIdx`, optional `error`). No
 * session/cwd field is enumerated among the docs' "common fields" either, so
 * both degrade the same way Copilot's undocumented ones do.
 */
export function parseAntigravityHook(raw: string, eventName: string, env: Record<string, string | undefined> = process.env): EventInput | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const toolCall = o.toolCall && typeof o.toolCall === "object" && !Array.isArray(o.toolCall) ? (o.toolCall as Record<string, unknown>) : null;
  const toolName = typeof toolCall?.name === "string" ? toolCall.name : null;

  const payload: Record<string, unknown> = {};
  if (toolCall?.args !== undefined) payload.tool_input = toolCall.args;
  if (o.error !== undefined) payload.error = o.error;
  if (typeof o.stepIdx === "number") payload.step_idx = o.stepIdx;

  return {
    agent: agentName(env),
    sessionId: typeof o.conversationId === "string" ? o.conversationId : typeof o.sessionId === "string" ? o.sessionId : "unknown",
    eventType: eventName,
    toolName,
    payload: Object.keys(payload).length ? payload : undefined,
    cwd: Array.isArray(o.workspacePaths) && typeof o.workspacePaths[0] === "string" ? o.workspacePaths[0] : typeof o.cwd === "string" ? o.cwd : null,
  };
}

/** One-line human summary of an event, for `opengate log`. */
export function summarize(eventType: string, toolName: string | null, payloadJson: string | null): string {
  if (!payloadJson) return toolName ?? eventType;
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return toolName ?? eventType;
  }
  if (typeof p.prompt === "string") return clip(p.prompt);
  if (eventType === "OutputFlagged") return p.via === "mcp-proxy" ? `output of ${String(p.tool)} addresses its reader (${String(p.kind)})` : `output of #${String(p.event)} addresses its reader (${String(p.kind)})`;
  if (eventType === "SecretInOutput") return `output of #${String(p.event)} carried ${String(p.total)} secret(s) (${Object.entries((p.classes ?? {}) as Record<string, unknown>).map(([k, n]) => `${k} ×${String(n)}`).join(", ")}) — masked in the ledger; rotate them`;
  if (eventType === "UntrustedContentSeen") return `untrusted instructions in the output of #${String(p.event)} from ${String(p.source)} (${(Array.isArray(p.kinds) ? p.kinds : []).join(", ")}) — risky calls ask for a while`;
  if (eventType === "ToolDescriptionFlagged") return `MCP tool ${String(p.server)}.${String(p.tool)}: description carries injection markers (${(Array.isArray(p.kinds) ? p.kinds : []).join(", ")})`;
  if (eventType === "McpToolDiff") return `MCP ${String(p.server)} manifest drift (${String(p.action)}): ${(Array.isArray(p.lines) ? p.lines : []).filter((l: unknown) => typeof l === "string" && /^[+~-] /.test(l)).length} tool(s)`;
  if (eventType === "DistillRun") return `distilled ${String(p.batches)} batch(es) with ${String(p.model).split(" ")[0]}: learned ${String(p.accepted)}, rejected ${String(p.rejected)}${p.costUsd != null ? ` · $${Number(p.costUsd).toFixed(3)}` : ""}`;
  if (eventType === "PromptHint") return `${String(p.facts)} fact(s) matched prompt #${String(p.prompt)} — pointed at recall("${String((p.terms as string[] | undefined)?.join(" ") ?? "")}")`;
  // K2.2: the payload is name + backend only, never the value — safe to show whole.
  if (eventType === "SecretSet") return `secret "${String(p.name)}" stored in ${String(p.backend)}`;
  if (eventType === "SecretRequested") return `secret "${String(p.name)}" requested (${String(p.kind)}): ${String(p.label)}`;
  if (eventType === "SecretRequestStored") return `secret "${String(p.name)}" stored from the phone page`;
  if (eventType === "SecretRequestCancelled" || eventType === "SecretRequestExpired" || eventType === "SecretRequestFailed") return `secret request "${String(p.name)}": ${eventType.slice("SecretRequest".length).toLowerCase()}`;
  if (eventType === "SecretUsed") return `secret ${Array.isArray(p.names) ? (p.names as unknown[]).map(String).join(",") : "?"} used by ${String(p.program)} (${String(p.how)})`;
  if (eventType === "SecretRemoved") return `secret "${String(p.name)}" removed from ${String(p.backend)}`;
  const input = p.tool_input as Record<string, unknown> | undefined;
  if (input) {
    if (typeof input.description === "string") return clip(input.description);
    if (typeof input.command === "string") return clip(input.command);
    if (typeof input.file_path === "string") return clip(String(input.file_path));
    if (typeof input.url === "string") return clip(String(input.url));
  }
  return toolName ?? eventType;
}

function clip(s: string, max = 72): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : one.slice(0, max - 1) + "…";
}

