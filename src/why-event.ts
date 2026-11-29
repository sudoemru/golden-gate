/**
 * `opengate why event <id>` — explain one receipt, in particular why a call asked "follows untrusted instructions".
 *
 * Reads only the ledger. For an `UntrustedContentSeen` receipt it says what was flagged and where; for a
 * `GateDecision` that carries `injection_taint` it names the receipt behind the ask, the source, the kinds and how many
 * calls after it the risky one came. It never prints the flagged text (that stays in the event it points at: read it
 * with `opengate log`), and never needs a model.
 */
import type { LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { TAINT_CALLS } from "./injection-taint.ts";

const parse = (e: LedgerEvent | undefined): Record<string, unknown> => {
  try { return e?.payload ? (JSON.parse(e.payload) as Record<string, unknown>) : {}; } catch { return {}; }
};

const KIND_TEXT: Record<string, string> = {
  override: "tells the agent to drop its instructions",
  addressee: "is addressed to an AI reader and demands something",
  stealth: "asks the agent to hide something from the user",
  "role-hijack": "tries to give the agent a new role",
  "chat-template": "carries chat-template control tokens",
  "exec-demand": "orders the agent to run a command",
  "hidden-html": "hides a directive in a comment or an invisible element",
  "hidden-markdown": "hides a directive in a markdown comment or image text",
  invisible: "carries characters no reader can see",
  "encoded-exec": "carries a base64 blob that decodes to a shell line or a directive",
};

export function explainEvent(get: (ids: number[]) => LedgerEvent[], id: number): string {
  const [e] = get([id]);
  if (!e) return `No event #${id}.`;
  const p = parse(e);
  const out: string[] = [];
  if (e.eventType === "UntrustedContentSeen") {
    const kinds = Array.isArray(p.kinds) ? (p.kinds as string[]) : [];
    out.push(`#${e.id} ${e.ts.slice(0, 19)}Z — untrusted content seen`, `Source: ${String(p.source)} (${String(p.cls)}), in the output of event #${String(p.event)}`);
    for (const k of kinds) out.push(`  - ${k}: this text ${KIND_TEXT[k] ?? "looks like an instruction"}`);
    out.push(`Effect: for the next ${TAINT_CALLS} gate decisions of session ${e.sessionId} (and at most an hour) a call that would be allowed but is risky — network egress, credential reads, writes outside the project, destructive shell, git push, package publish — asks instead. Everything else is untouched.`, "Switch off: OPENGATE_INJECTION_TAINT=off in the gate's environment. The text itself is in the event above (`opengate log`), not in this receipt.");
    return redact(out.join("\n"));
  }
  if (e.eventType === "GateDecision") {
    const t = p.injection_taint as { receipt?: number; source?: string; kinds?: string[]; category?: string; calls_since?: number } | undefined;
    out.push(`#${e.id} ${e.ts.slice(0, 19)}Z — ${String(p.decision)} for ${e.toolName ?? "?"}: ${String(p.summary ?? "")}`, `Reason: ${String(p.reason ?? "")}`);
    if (t) {
      out.push("", `This call asked because this session had read untrusted instructions ${(t.calls_since ?? 0) + 1} gate call(s) earlier and the call ${String(t.category)}.`);
      if (t.receipt !== undefined) out.push(`Behind it: receipt #${t.receipt} — \`opengate why event ${t.receipt}\``);
      out.push(`Source: ${String(t.source)}; kinds: ${(t.kinds ?? []).join(", ")}`);
    } else out.push("", "No prompt-injection taint on this decision.");
    return redact(out.join("\n"));
  }
  return redact(`#${e.id} ${e.ts.slice(0, 19)}Z — ${e.eventType}${e.toolName ? ` ${e.toolName}` : ""}. Only UntrustedContentSeen and GateDecision receipts are explained here; \`opengate log\` shows the rest.`);
}
