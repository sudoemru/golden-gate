import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { gateReport, renderGateReport } from "./gate-report.ts";
import { rmTree } from "./fs.testkit.ts";

const SECRET = "sk-ant-api03-" + "R".repeat(40);

/** A decision exactly as gate.ts records one. */
function decision(ledger: Ledger, mode: string, policy: string, final: string, extra: { rule?: string | null; tool?: string; summary?: string; judge?: Record<string, unknown> } = {}) {
  return ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: extra.tool ?? "Bash", cwd: "/p",
    payload: {
      decision: final, policy_action: policy, reason: "…", rule: extra.rule ?? null,
      permission_mode: mode, tool_use_id: "t", summary: extra.summary ?? `${extra.tool ?? "Bash"}: something`,
      ...(extra.judge ? { judge: extra.judge } : {}),
    },
  });
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-gr-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  // The live shape, in miniature: mostly allows in auto, a few asks that auto
  // turned into silent denies, one genuine deny, and one ask that reached a human.
  for (let i = 0; i < 5; i++) decision(ledger, "auto", "allow", "allow");
  decision(ledger, "auto", "ask", "deny", { rule: "Recursive force delete" });
  decision(ledger, "auto", "ask", "deny", { rule: "Recursive force delete" });
  decision(ledger, "bypassPermissions", "ask", "deny", { rule: "Force push", tool: "Bash" });
  decision(ledger, "default", "ask", "ask", { rule: "Recursive force delete" });
  decision(ledger, "default", "deny", "deny", { rule: "Writes the gate's own configuration", tool: "Write" });
  // Not a decision — must be ignored.
  ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "ls" } } });
  return { ledger, events: () => ledger.scanAll(), cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("decisions are counted by mode, what the policy said, and what actually happened", () => {
  // "deny" alone is not a story. The row that matters is policy=ask in a mode
  // that cannot ask, which the harness turns into a deny nobody saw.
  const f = fixture();
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.total, 10, "the PostToolUse event must not be counted");
  const row = (mode: string, policy: string, final: string) => r.byOutcome.find((x) => x.mode === mode && x.policy === policy && x.decision === final)?.n ?? 0;
  assert.equal(row("auto", "allow", "allow"), 5);
  assert.equal(row("auto", "ask", "deny"), 2);
  assert.equal(row("bypassPermissions", "ask", "deny"), 1);
  assert.equal(row("default", "ask", "ask"), 1);
  assert.equal(r.byOutcome[0]!.n, 5, "commonest first");
  f.cleanup();
});

test("silent denies are the asks that never reached a human", () => {
  // auto and bypassPermissions cannot show a dialog, so ask becomes deny by
  // design (see gate.ts). The report exists to make that count visible.
  const f = fixture();
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.silentDenies, 3);
  f.cleanup();
});

test("an ask that was denied in a mode that CAN ask is an anomaly, not a silent deny", () => {
  // Seen on the live ledger: 3 × default/ask→deny. In default mode an ask
  // reaches the human; a deny there means the approver path failed or an old
  // build was running. That is worth a line of its own.
  const f = fixture();
  decision(f.ledger, "default", "ask", "deny", { rule: "Recursive force delete" });
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.silentDenies, 3, "the default-mode deny is not counted as silent");
  assert.equal(r.anomalies.length, 1);
  assert.equal(r.anomalies[0]!.n, 1);
  f.cleanup();
});

test("rules are ranked by how often they fired, and plain allows have no rule", () => {
  const f = fixture();
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.byRule[0]!.rule, "Recursive force delete");
  assert.equal(r.byRule[0]!.n, 3);
  assert.ok(!r.byRule.some((x) => x.rule === "" || x.rule === "null"));
  f.cleanup();
});

test("the window is honoured", () => {
  const f = fixture();
  const future = new Date(Date.now() + 30 * 86_400_000);
  assert.equal(gateReport(f.events(), { days: 7, now: future }).total, 0);
  assert.equal(gateReport(f.events(), { days: 60, now: future }).total, 10);
  f.cleanup();
});

test("the report prints aggregates, never a summary — so a secret in one cannot leak", () => {
  const f = fixture();
  decision(f.ledger, "auto", "ask", "deny", { rule: "Secret leaves the machine", summary: `curl -H 'Authorization: ${SECRET}'` });
  const out = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.doesNotMatch(out, /sk-ant-api03-R/);
  assert.doesNotMatch(out, /curl/, "summaries are not part of a report");
  f.cleanup();
});

test("the rendering names the total, the silent denies, and each anomaly", () => {
  const f = fixture();
  decision(f.ledger, "default", "ask", "deny", { rule: "Recursive force delete" });
  const out = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.match(out, /11 decision/);
  assert.match(out, /3 .*never reached/i);
  assert.match(out, /anomal/i);
  assert.match(out, /default .*ask.*deny/i);
  assert.match(out, /Recursive force delete/);
  f.cleanup();
});

test("judge receipts are counted with p95 latency and judge-free ledgers report zeroes", () => {
  const f = fixture();
  assert.deepEqual(gateReport(f.events(), { days: 7 }).byJudge, { asked: 0, escalated: 0, failed: 0, skipped: 0, p95Ms: 0 });
  decision(f.ledger, "default", "allow", "allow", { judge: { name: "fake", risk: 0.2, escalated: false, ms: 5 } });
  decision(f.ledger, "default", "ask", "ask", { judge: { name: "fake", risk: 0.93, escalated: true, ms: 20 } });
  decision(f.ledger, "default", "allow", "allow", { judge: { name: "fake", failed: "timeout", ms: 50 } });
  decision(f.ledger, "default", "allow", "allow", { judge: { skipped: "critical-finding" } });
  assert.deepEqual(gateReport(f.events(), { days: 7 }).byJudge, { asked: 3, escalated: 1, failed: 1, skipped: 1, p95Ms: 50 });
  f.cleanup();
});

// ── route (2.3) ────────────────────────────────────────────────────────────

function routeDecision(ledger: Ledger, applied: boolean) {
  return ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: {
      decision: applied ? "allow" : "deny", policy_action: "route", reason: "…",
      rule: "rm -rf routed to trash", permission_mode: applied ? "default" : "default", tool_use_id: "t",
      summary: "Bash: something", route: { field: "command", from: "rm -rf x", to: "trash x", applied },
    },
  });
}

test("routed decisions are counted by whether the harness could apply them", () => {
  const f = fixture();
  routeDecision(f.ledger, true);
  routeDecision(f.ledger, false);
  routeDecision(f.ledger, false);
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.routed.applied, 1);
  assert.equal(r.routed.notApplicable, 2);
  f.cleanup();
});

test("the rendering names the routed count only when there is one to name", () => {
  const f = fixture();
  const before = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.doesNotMatch(before, /Routed:/);

  routeDecision(f.ledger, true);
  routeDecision(f.ledger, false);
  const after = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.match(after, /Routed: 1 applied.*1 not applicable/);
  f.cleanup();
});

// ── budget (2.21) ────────────────────────────────────────────────────────

function budgetDecision(ledger: Ledger) {
  return ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: {
      decision: "deny", policy_action: "deny", reason: "calls_this_session 3 > 2",
      rule: "too many calls this session", permission_mode: "default", tool_use_id: "t",
      summary: "Bash: something", budget: true,
    },
  });
}

test("budget-triggered decisions are counted separately from ordinary ones", () => {
  const f = fixture();
  budgetDecision(f.ledger);
  budgetDecision(f.ledger);
  const r = gateReport(f.events(), { days: 7 });
  assert.equal(r.budgetTriggered, 2);
  assert.equal(r.total, 12, "budget decisions are still ordinary GateDecision rows for the total");
  f.cleanup();
});

test("the rendering names the budget-triggered count only when there is one to name", () => {
  const f = fixture();
  const before = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.doesNotMatch(before, /Budget-triggered/);

  budgetDecision(f.ledger);
  const after = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.match(after, /Budget-triggered: 1 decision/);
  f.cleanup();
});

test("no decisions is a sentence, not an empty table", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-gr0-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const out = renderGateReport(gateReport(ledger.scanAll(), { days: 7 }));
  ledger.close(); rmTree(dir);
  assert.match(out, /no gate decisions/i);
});

// ── per-approver counts (2.43) ───────────────────────────────────────────────

function approverDecision(ledger: Ledger, scope: string, via: string, final: "allow" | "deny") {
  return ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: {
      decision: final, policy_action: "ask", reason: "…", rule: "Recursive force delete",
      permission_mode: "default", tool_use_id: "t", summary: "Bash: something",
      approver: { scope, via, to: via === "none" ? null : "OPENGATE_TG_CHAT_WORK" },
    },
  });
}

test("decisions are counted per approver (scope + channel), commonest first", () => {
  const f = fixture();
  approverDecision(f.ledger, "/p/work", "telegram", "allow");
  approverDecision(f.ledger, "/p/work", "telegram", "deny");
  approverDecision(f.ledger, "/p/quiet", "none", "deny");
  const r = gateReport(f.events(), { days: 7 });
  assert.deepEqual(r.byApprover[0], { scope: "/p/work", via: "telegram", n: 2 });
  assert.deepEqual(r.byApprover[1], { scope: "/p/quiet", via: "none", n: 1 });
  f.cleanup();
});

test("a decision with no approver receipt (allow/deny that never asked) is not counted here", () => {
  const f = fixture(); // fixture's own rows carry no `approver` field
  const r = gateReport(f.events(), { days: 7 });
  assert.deepEqual(r.byApprover, []);
  f.cleanup();
});

test("the rendering names the approver breakdown only when there is one to name", () => {
  const f = fixture();
  const before = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.doesNotMatch(before, /By approver/);

  approverDecision(f.ledger, "/p/work", "telegram", "allow");
  const after = renderGateReport(gateReport(f.events(), { days: 7 }));
  assert.match(after, /By approver.*\n\s+1\s+\/p\/work · telegram/s);
  f.cleanup();
});
