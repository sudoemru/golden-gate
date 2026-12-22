/**
 * `opengate gate --report` — what the gate has been deciding, in aggregate.
 *
 * 561 decisions sat in the live ledger with nobody reading them. "deny" alone
 * is not a story; the row that matters is policy=ask in a mode that cannot
 * ask, which the harness turns into a deny nobody saw. This report counts
 * those, and separately flags the case that should not exist: an ask denied
 * in a mode that CAN ask — the approver path failed, or an old build ran.
 *
 * Aggregates only. No summary or command text is printed, so nothing here
 * needs redacting and nothing can leak. Receipts are `opengate log`'s job.
 */

import type { LedgerEvent } from "./ledger.ts";
import { ASK_WORKS_IN } from "./gate.ts";

export type OutcomeRow = { mode: string; policy: string; decision: string; n: number };

export type GateReport = {
  days: number;
  total: number;
  /** Mode × what the policy said × what happened, commonest first. */
  byOutcome: OutcomeRow[];
  /** Named rules that fired, commonest first. Plain allows carry no rule. */
  byRule: Array<{ rule: string; n: number }>;
  byTool: Array<{ tool: string; allowed: number; asked: number; denied: number }>;
  /** policy=ask, decision=deny, in a mode that cannot show a dialog. By design; worth knowing the count. */
  silentDenies: number;
  /** policy=ask, decision=deny, in a mode that CAN ask. Should be zero. */
  anomalies: OutcomeRow[];
  /** policy_action="route": how many were actually applied (Cursor's
   * updated_input) vs turned into a deny because this harness has no way to
   * hand back a rewritten argument (2.3). */
  routed: { applied: number; notApplicable: number };
  /** policy_action carried a `when` clause (2.21) — a budget threshold, not
   * an ordinary rule. */
  budgetTriggered: number;
  /** Per-scope approver (2.43): which approver actually decided each `ask`,
   * commonest first. `scope` is "default" for the un-scoped chain. Only
   * present on rows that went through an approval flow — an allow/deny/route
   * that never asked carries no `approver` receipt to count here. */
  byApprover: Array<{ scope: string; via: string; n: number }>;
  /** Judge seam outcomes. `asked` counts successful answers; failed/skipped
   * stay separate so a broken provider cannot look like a low-risk answer.
   * Shadow verdicts recorded after the decision (`JudgeShadow` receipts) are counted here too; `deferred` is how many
   * decisions queued one, `dropped` how many queued entries were never asked (queue full, or the judge switched off). */
  byJudge: { asked: number; escalated: number; failed: number; skipped: number; p95Ms: number; deferred?: number; dropped?: number };
  /** S-016: calls a `policy.shadow` rule matched — what it would have done, by rule. Never enforced. */
  shadow: { matched: number; wouldAsk: number; wouldDeny: number; byRule: Array<{ rule: string; n: number }> };
};

type Payload = {
  decision?: unknown; policy_action?: unknown; rule?: unknown; permission_mode?: unknown;
  route?: { applied?: unknown }; budget?: unknown; approver?: { scope?: unknown; via?: unknown };
  would_have?: { action?: unknown; reason?: unknown };
  judge?: { risk?: unknown; escalated?: unknown; failed?: unknown; skipped?: unknown; ms?: unknown; deferred?: unknown };
  dropped?: unknown;
};

const str = (v: unknown, fallback = "?"): string => (typeof v === "string" && v ? v : fallback);

export function gateReport(events: LedgerEvent[], opts: { days?: number; now?: Date } = {}): GateReport {
  const days = opts.days ?? 7;
  const cutoff = (opts.now ?? new Date()).getTime() - days * 86_400_000;

  const outcomes = new Map<string, OutcomeRow>();
  const rules = new Map<string, number>();
  const tools = new Map<string, { allowed: number; asked: number; denied: number }>();
  let total = 0;
  let silent = 0;
  const anomalies = new Map<string, OutcomeRow>();
  let routedApplied = 0;
  let routedNotApplicable = 0;
  let budgetTriggered = 0;
  let shadowMatched = 0, shadowAsk = 0, shadowDeny = 0;
  const shadowRules = new Map<string, number>();
  const approvers = new Map<string, { scope: string; via: string; n: number }>();
  let judgeAsked = 0, judgeEscalated = 0, judgeFailed = 0, judgeSkipped = 0;
  const judgeLatencies: number[] = [];
  let judgeDeferred = 0, judgeDropped = 0;
  const countJudge = (j: NonNullable<Payload["judge"]>): void => {
    if (typeof j.risk === "number" || typeof j.failed === "string") judgeAsked++;
    if (j.escalated === true) judgeEscalated++;
    if (typeof j.failed === "string") judgeFailed++;
    if (typeof j.skipped === "string") judgeSkipped++;
    if (j.deferred === true) judgeDeferred++;
    if (typeof j.ms === "number" && Number.isFinite(j.ms) && j.ms >= 0) judgeLatencies.push(j.ms);
  };

  for (const e of events) {
    // A shadow judge answers after the decision (judge-shadow.ts): its verdict is a receipt of its own.
    if ((e.eventType === "JudgeShadow" || e.eventType === "JudgeShadowDropped") && e.payload && Date.parse(e.ts) >= cutoff) {
      try {
        const p = JSON.parse(e.payload) as Payload;
        if (e.eventType === "JudgeShadow") { if (p.judge) countJudge(p.judge); }
        else if (typeof p.dropped === "number" && p.dropped > 0) judgeDropped += p.dropped;
      } catch { /* an unreadable receipt counts nothing */ }
      continue;
    }
    if (e.eventType !== "GateDecision" || !e.payload) continue;
    if (Date.parse(e.ts) < cutoff) continue;
    let p: Payload;
    try { p = JSON.parse(e.payload) as Payload; } catch { continue; }

    const mode = str(p.permission_mode);
    const policy = str(p.policy_action);
    const decision = str(p.decision);
    total++;

    const key = `${mode}\u0000${policy}\u0000${decision}`;
    const row = outcomes.get(key) ?? { mode, policy, decision, n: 0 };
    row.n++;
    outcomes.set(key, row);

    if (typeof p.rule === "string" && p.rule) rules.set(p.rule, (rules.get(p.rule) ?? 0) + 1);

    const tool = e.toolName ?? "?";
    const t = tools.get(tool) ?? { allowed: 0, asked: 0, denied: 0 };
    if (decision === "allow") t.allowed++;
    else if (decision === "ask") t.asked++;
    else if (decision === "deny") t.denied++;
    tools.set(tool, t);

    if (policy === "ask" && decision === "deny") {
      if (ASK_WORKS_IN.has(mode)) {
        const a = anomalies.get(key) ?? { mode, policy, decision, n: 0 };
        a.n++;
        anomalies.set(key, a);
      } else {
        silent++;
      }
    }

    if (policy === "route") {
      if (p.route?.applied === true) routedApplied++;
      else routedNotApplicable++;
    }

    if (p.budget === true) budgetTriggered++;

    if (p.would_have && (p.would_have.action === "ask" || p.would_have.action === "deny")) {
      shadowMatched++;
      if (p.would_have.action === "ask") shadowAsk++; else shadowDeny++;
      const rule = str(p.would_have.reason);
      shadowRules.set(rule, (shadowRules.get(rule) ?? 0) + 1);
    }

    if (p.approver && typeof p.approver.scope === "string" && typeof p.approver.via === "string") {
      const scope = p.approver.scope, via = p.approver.via;
      const akey = `${scope}::${via}`;
      const a = approvers.get(akey) ?? { scope, via, n: 0 };
      a.n++;
      approvers.set(akey, a);
    }

    if (p.judge) countJudge(p.judge);
  }

  const desc = <T extends { n: number }>(xs: T[]): T[] => xs.sort((a, b) => b.n - a.n);
  judgeLatencies.sort((a, b) => a - b);
  const judgeP95 = judgeLatencies.length ? judgeLatencies[Math.max(0, Math.ceil(judgeLatencies.length * 0.95) - 1)]! : 0;
  return {
    days,
    total,
    byOutcome: desc([...outcomes.values()]),
    byRule: desc([...rules].map(([rule, n]) => ({ rule, n }))),
    byTool: [...tools].map(([tool, c]) => ({ tool, ...c })).sort((a, b) => (b.denied + b.asked) - (a.denied + a.asked) || b.allowed - a.allowed),
    silentDenies: silent,
    anomalies: desc([...anomalies.values()]),
    routed: { applied: routedApplied, notApplicable: routedNotApplicable },
    budgetTriggered,
    byApprover: desc([...approvers.values()]),
    byJudge: { asked: judgeAsked, escalated: judgeEscalated, failed: judgeFailed, skipped: judgeSkipped, p95Ms: judgeP95, ...(judgeDeferred || judgeDropped ? { deferred: judgeDeferred, dropped: judgeDropped } : {}) },
    shadow: { matched: shadowMatched, wouldAsk: shadowAsk, wouldDeny: shadowDeny, byRule: [...shadowRules].map(([rule, n]) => ({ rule, n })).sort((a, b) => b.n - a.n) },
  };
}

export function renderGateReport(r: GateReport): string {
  if (r.total === 0) {
    return `No gate decisions in the last ${r.days} day(s). Either the gate is not wired — run \`opengate doctor\` — or nothing risky was attempted.`;
  }
  const out: string[] = [];
  out.push(`Gate · last ${r.days} day(s) · ${r.total} decision${r.total === 1 ? "" : "s"}`, "");

  out.push("By mode — what the policy said → what happened:");
  for (const x of r.byOutcome) {
    out.push(`  ${x.mode.padEnd(18)} ${x.policy.padEnd(5)} → ${x.decision.padEnd(5)} ${String(x.n).padStart(5)}`);
  }
  out.push("");

  const cannot = [...new Set(r.byOutcome.filter((x) => x.policy === "ask" && x.decision === "deny" && !ASK_WORKS_IN.has(x.mode)).map((x) => x.mode))];
  out.push(
    r.silentDenies === 0
      ? "0 asks were turned into denies by a mode that cannot show a dialog."
      : `${r.silentDenies} ask${r.silentDenies === 1 ? "" : "s"} never reached a human — the mode could not show a dialog, so they were denied${cannot.length ? ` (${cannot.join(", ")})` : ""}. By design; see gate.ts.`,
  );

  if (r.anomalies.length) {
    out.push("");
    for (const a of r.anomalies) {
      out.push(`Anomaly: ${a.mode} · ${a.policy} → ${a.decision} × ${a.n} — in this mode an ask should reach you; a deny here means the approver path failed or an older build was running.`);
    }
  }

  const routedTotal = r.routed.applied + r.routed.notApplicable;
  if (routedTotal > 0) {
    out.push(
      "",
      `Routed: ${r.routed.applied} applied (Cursor's updated_input), ${r.routed.notApplicable} not applicable — the harness had no way to hand back a rewritten argument, so it was denied with "use ... instead" instead.`,
    );
  }

  if (r.shadow.matched > 0) {
    const top = r.shadow.byRule.slice(0, 5).map((x) => `${x.rule} (${x.n})`).join(", ");
    out.push("", `Shadow rules: ${r.shadow.matched} call${r.shadow.matched === 1 ? "" : "s"} matched — would have asked ${r.shadow.wouldAsk}, denied ${r.shadow.wouldDeny}; not enforced. ${top}`);
  }
  if (r.budgetTriggered > 0) {
    out.push("", `Budget-triggered: ${r.budgetTriggered} decision${r.budgetTriggered === 1 ? "" : "s"} — a \`when\` threshold (2.21), not an ordinary rule. See \`opengate budget\`.`);
  }

  if (r.byApprover.length) {
    out.push("", "By approver (2.43 — scope · channel):");
    for (const a of r.byApprover.slice(0, 8)) out.push(`  ${String(a.n).padStart(5)}  ${a.scope} · ${a.via}`);
  }

  const judged = r.byJudge.asked + r.byJudge.failed + r.byJudge.skipped + (r.byJudge.deferred ?? 0) + (r.byJudge.dropped ?? 0);
  if (judged) out.push("", `Judge: ${r.byJudge.asked} answered, ${r.byJudge.escalated} escalated, ${r.byJudge.failed} failed, ${r.byJudge.skipped} skipped; p95 ${r.byJudge.p95Ms} ms.`
    + (r.byJudge.deferred !== undefined ? ` Shadow, after the decision: ${r.byJudge.deferred} queued, ${r.byJudge.dropped ?? 0} never asked (queue full or judge off).` : ""));

  if (r.byRule.length) {
    out.push("", "Rules that fired:");
    for (const x of r.byRule.slice(0, 8)) out.push(`  ${String(x.n).padStart(5)}  ${x.rule}`);
  }

  if (r.byTool.length) {
    out.push("", "By tool (allowed / asked / denied):");
    // MCP tool names run to fifty characters; clip so the counts stay in a column.
    const name = (t: string): string => (t.length > 34 ? t.slice(0, 33) + "…" : t).padEnd(34);
    for (const t of r.byTool.slice(0, 8)) out.push(`  ${name(t.tool)} ${String(t.allowed).padStart(5)} / ${String(t.asked).padStart(3)} / ${String(t.denied).padStart(3)}`);
  }

  out.push("", "Aggregates only — no command text is printed here. For the receipts: opengate log --tool <name>.");
  return out.join("\n");
}
