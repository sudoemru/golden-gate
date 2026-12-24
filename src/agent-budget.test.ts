/**
 * ADR-038: per-agent budgets. Opt-in (policy key `agentBudgets`), a limit reached ASKS and never denies, receipts in the ledger.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { loadPolicy, type Policy } from "./policy.ts";
import { sanitizeAgentBudgets } from "./policy.ts";
import { budgetHits, budgetsFor, judgeAgentBudget, renderBudgetShow } from "./agent-budget.ts";
import { hookUsage, parseClaudeHook } from "./hook.ts";
import { cmdHook } from "./hook-cmd.ts";
import { statefulPolicy } from "./gated.ts";
import { rmTree } from "./fs.testkit.ts";

const NOW = new Date("2026-12-24T12:00:00.000Z");
const raw = (session = "s1") => JSON.stringify({ session_id: session, hook_event_name: "PreToolUse", cwd: "/p", tool_name: "Bash", tool_input: { command: "ls" }, permission_mode: "default" });
const decisionOf = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput.permissionDecision as string;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-agent-budget-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const results = (agent: string, n: number, session = "s1", ts = NOW) => { for (let i = 0; i < n; i++) ledger.append({ agent, sessionId: session, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: {} }, { ts: ts.toISOString() }); };
  return { dir, ledger, results, cleanup: () => { ledger.close(); rmTree(dir); } };
}
const pol = (budgets: unknown): Policy => ({ version: 1, default: "allow", rules: [], agentBudgets: sanitizeAgentBudgets(budgets) ?? undefined });
const gate = (p: Policy, f: ReturnType<typeof fixture>, agent: string, session = "s1") =>
  runGate(raw(session), { policy: p, ledger: f.ledger, now: () => NOW, env: { OPENGATE_AGENT: agent } });

test("config: malformed entries are dropped, valid ones kept, nothing set = off", () => {
  assert.equal(sanitizeAgentBudgets(undefined), null);
  assert.equal(sanitizeAgentBudgets([]), null);
  assert.equal(sanitizeAgentBudgets("x"), null);
  assert.equal(sanitizeAgentBudgets([{ agent: "codex" }]), null, "an entry with no limit is no budget");
  assert.equal(sanitizeAgentBudgets([{ agent: "codex", perDayCalls: -1 }]), null);
  assert.equal(sanitizeAgentBudgets([{ agent: "codex", perDayCalls: 1.5 }]), null);
  assert.equal(sanitizeAgentBudgets([{ agent: "Bad Name!", perDayCalls: 5 }]), null);
  assert.deepEqual(sanitizeAgentBudgets([{ agent: "codex", perDayCalls: 5, perDayUsd: 1.5, bogus: 1 }, null, { agent: "*", perDayTokens: 100 }]),
    [{ agent: "codex", perDayCalls: 5, perDayUsd: 1.5 }, { agent: "*", perDayTokens: 100 }]);
});

test("default off: no agentBudgets key → no budget code runs, nothing changes", async () => {
  const f = fixture();
  try {
    f.results("codex", 500);
    const o = await gate({ version: 1, default: "allow", rules: [] }, f, "codex");
    assert.equal(decisionOf(o), "allow");
    assert.equal(f.ledger.recent(50).some((e) => e.eventType === "AgentBudgetAsk"), false);
    assert.equal(statefulPolicy({ version: 1, default: "allow", rules: [] }), null);
  } finally { f.cleanup(); }
});

test("calls: under the limit allows, at the limit ASKS (not deny), and only that agent is counted", async () => {
  const f = fixture();
  try {
    const p = pol([{ agent: "codex", perDayCalls: 3, note: "codex is capped" }]);
    f.results("codex", 2);
    f.results("other", 50);
    assert.equal(decisionOf(await gate(p, f, "codex")), "allow");
    f.results("codex", 1);
    const o = await gate(p, f, "codex");
    assert.equal(decisionOf(o), "ask");
    assert.match(JSON.parse(o.stdout).hookSpecificOutput.permissionDecisionReason, /agent budget: codex reached perDayCalls 3 >= 3 — codex is capped/);
    assert.equal(decisionOf(await gate(p, f, "other")), "allow", "an agent no entry names is not limited");
  } finally { f.cleanup(); }
});

test("the receipt: GateDecision carries agent_budget and an AgentBudgetAsk event is written", async () => {
  const f = fixture();
  try {
    const p = pol([{ agent: "codex", perDayCalls: 1 }]);
    f.results("codex", 1);
    await gate(p, f, "codex");
    const ev = f.ledger.scanAll();
    const ask = ev.find((e) => e.eventType === "AgentBudgetAsk");
    assert.ok(ask, "AgentBudgetAsk receipt");
    assert.deepEqual((JSON.parse(ask!.payload!) as { hits: unknown[] }).hits, [{ entry: "codex", metric: "perDayCalls", used: 1, limit: 1 }]);
    const gd = JSON.parse(ev.filter((e) => e.eventType === "GateDecision").at(-1)!.payload!) as { decision: string; agent_budget: { hits: unknown[] } };
    assert.equal(gd.decision, "ask");
    assert.equal(gd.agent_budget.hits.length, 1);
  } finally { f.cleanup(); }
});

test("session limit counts the session of the call only; yesterday's calls do not count toward a day limit", async () => {
  const f = fixture();
  try {
    const p = pol([{ agent: "codex", perSessionCalls: 2, perDayCalls: 5 }]);
    f.results("codex", 2, "other-session");
    assert.equal(decisionOf(await gate(p, f, "codex", "s1")), "allow");
    f.results("codex", 2, "s1");
    assert.equal(decisionOf(await gate(p, f, "codex", "s1")), "ask");
    const g = fixture();
    try { g.results("codex", 9, "s9", new Date("2026-12-23T12:00:00.000Z")); assert.equal(decisionOf(await gate(pol([{ agent: "codex", perDayCalls: 5 }]), g, "codex")), "allow"); } finally { g.cleanup(); }
  } finally { f.cleanup(); }
});

test("cost and tokens: summed from AgentUsage receipts; no report never trips a cost limit", async () => {
  const f = fixture();
  try {
    const p = pol([{ agent: "codex", perDayUsd: 1, perDayTokens: 1000 }]);
    assert.equal(decisionOf(await gate(p, f, "codex")), "allow", "no cost reported: nothing to compare");
    f.ledger.append({ agent: "codex", sessionId: "s1", eventType: "AgentUsage", toolName: "Bash", cwd: "/p", payload: { costUsd: 0.6, tokens: 400 } }, { ts: NOW.toISOString() });
    assert.equal(decisionOf(await gate(p, f, "codex")), "allow");
    f.ledger.append({ agent: "codex", sessionId: "s1", eventType: "AgentUsage", toolName: "Bash", cwd: "/p", payload: { costUsd: 0.5, tokens: 700 } }, { ts: NOW.toISOString() });
    const o = await gate(p, f, "codex");
    assert.equal(decisionOf(o), "ask");
    assert.match(JSON.parse(o.stdout).hookSpecificOutput.permissionDecisionReason, /perDayUsd \$1\.10 >= \$1\.00 and perDayTokens 1100 >= 1000/);
    const u = f.ledger.agentUsage("claude-code", "s1", NOW);
    assert.equal(u.usdKnown, false);
    assert.equal(u.usdToday, 0);
  } finally { f.cleanup(); }
});

test("agent specs: harness:, device and full-id specs select; * limits each agent separately", () => {
  const b = sanitizeAgentBudgets([{ agent: "harness:codex", perDayCalls: 1 }, { agent: "@box", perDayCalls: 2 }, { agent: "claude-code/reviewer@box", perDayCalls: 3 }, { agent: "*", perDayCalls: 4 }])!;
  assert.deepEqual(budgetsFor(b, "codex@laptop").map((x) => x.perDayCalls), [1, 4]);
  assert.deepEqual(budgetsFor(b, "codex@box").map((x) => x.perDayCalls), [1, 2, 4]);
  assert.deepEqual(budgetsFor(b, "claude-code/reviewer@box").map((x) => x.perDayCalls), [2, 3, 4]);
  const u = { callsToday: 4, callsThisSession: 0, usdToday: 0, usdKnown: false, tokensToday: 0, tokensKnown: false };
  assert.deepEqual(budgetHits(b, u).map((h) => h.entry), ["harness:codex", "@box", "claude-code/reviewer@box", "*"]);
  assert.deepEqual(budgetHits(b, { ...u, callsToday: 1 }).map((h) => h.entry), ["harness:codex"]);
});

test("an unreadable ledger asks (fail-closed), a policy it only tightens: an already denied call stays denied", async () => {
  const f = fixture();
  try {
    const v = judgeAgentBudget({ budgets: sanitizeAgentBudgets([{ agent: "codex", perDayCalls: 5 }])!, id: "codex@x", name: "codex", sessionId: "s", ledger: { agentUsage: () => { throw new Error("busy"); } } });
    assert.ok(v && "unreadable" in v);
    const p: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", reason: "no bash" }], agentBudgets: sanitizeAgentBudgets([{ agent: "codex", perDayCalls: 0 }])! };
    assert.equal(decisionOf(await gate(p, f, "codex")), "deny", "the budget never turns a deny into an ask");
  } finally { f.cleanup(); }
});

test("hook payloads: cost/token figures are taken only when numeric and non-negative", () => {
  assert.deepEqual(hookUsage({ cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 5 } }), { costUsd: 0.25, tokens: 15 });
  assert.deepEqual(hookUsage({ total_cost_usd: 1, total_tokens: 7 }), { costUsd: 1, tokens: 7 });
  assert.deepEqual(hookUsage({ cost_usd: "1", usage: { input_tokens: -1 }, total_tokens: NaN }), {});
  assert.deepEqual(hookUsage({}), {});
  const e = parseClaudeHook(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cost_usd: 0.5 }));
  assert.equal((e!.payload as { cost_usd?: number }).cost_usd, 0.5);
});

test("recorder: a PostToolUse with a figure leaves an AgentUsage receipt, one without leaves none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-agent-budget-hook-"));
  const saved = { home: process.env.OPENGATE_HOME, agent: process.env.OPENGATE_AGENT };
  process.env.OPENGATE_HOME = dir; process.env.OPENGATE_AGENT = "codex";
  try {
    const post = (extra: object) => JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1", cwd: "/p", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "x" }, ...extra });
    await cmdHook([], post({ cost_usd: 0.4, usage: { input_tokens: 3, output_tokens: 4 } }));
    await cmdHook([], post({}));
    const ledger = new Ledger(join(dir, "ledger.db"));
    try {
      const usage = ledger.scanAll().filter((e) => e.eventType === "AgentUsage");
      assert.equal(usage.length, 1);
      assert.equal(usage[0]!.agent, "codex");
      assert.deepEqual(ledger.agentUsage("codex", "s1").usdToday, 0.4);
      assert.equal(ledger.agentUsage("codex", "s1").tokensToday, 7);
      assert.equal(ledger.agentUsage("codex", "s1").callsToday, 2);
    } finally { ledger.close(); }
  } finally {
    if (saved.home === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = saved.home;
    if (saved.agent === undefined) delete process.env.OPENGATE_AGENT; else process.env.OPENGATE_AGENT = saved.agent;
    rmTree(dir);
  }
});

test("budget show: says what is limited and never prints 0 for an unreported cost", () => {
  const b = sanitizeAgentBudgets([{ agent: "codex", perDayCalls: 10, perDayUsd: 2 }])!;
  const out = renderBudgetShow(b, [{ name: "codex", id: "codex@x", usage: { callsToday: 10, callsThisSession: 0, usdToday: 0, usdKnown: false, tokensToday: 0, tokensKnown: false } }]);
  assert.match(out, /perDayCalls\s+REACHED \(next call asks\)/);
  assert.match(out, /perDayUsd\s+not reported/);
  assert.match(out, /cost no cost reported/);
  assert.match(renderBudgetShow([], []), /No agent budget is set/);
});

test("policy file: agentBudgets survives loading, the daemon hands it to the cold path", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-agent-budget-pol-"));
  try {
    const path = join(dir, "policy.json");
    writeFileSync(path, JSON.stringify({ version: 1, default: "allow", rules: [], agentBudgets: [{ agent: "codex", perDayCalls: 3 }, { agent: "!!", perDayCalls: 3 }] }));
    const p = loadPolicy({ home: dir });
    assert.deepEqual(p.agentBudgets, [{ agent: "codex", perDayCalls: 3 }]);
    assert.equal(statefulPolicy(p), "agent-budgets");
  } finally { rmTree(dir); }
});
