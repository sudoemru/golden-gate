// The latency fixes the phase clock led to (measurement.md §5.97): each test pins one of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { runGate } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import type { Policy } from "./policy.ts";

const CLI = join(import.meta.dirname, "cli.ts");

test("the gate's entry does not statically load the team hub, sync, the phone approvers or the model code", () => {
  // Each of these is loaded on demand (gate-cmd.ts): a static import anywhere in the gate's graph makes EVERY tool call pay for it.
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+"\.\/([^"]+)";|^import\s+"\.\/([^"]+)";/gm)) walk(join(import.meta.dirname, (m[1] ?? m[2])!));
  };
  walk(join(import.meta.dirname, "gate-cmd.ts"));
  const names = [...seen].map((f) => f.slice(import.meta.dirname.length + 1));
  for (const heavy of ["team-gate.ts", "team-hub.ts", "team-bridge.ts", "sync-members.ts", "bundle.ts", "approver-telegram.ts", "approver-smtp.ts", "approver-panel.ts", "approval-notify.ts", "telegram-inbox.ts", "cli-main.ts", "memory.ts", "recall.ts"]) {
    assert.ok(!names.includes(heavy), `${heavy} is statically imported by the gate's entry`);
  }
  assert.ok(names.length <= 85, `the gate's static graph is ${names.length} modules (was 77 when this was written; 104 before team-gate.ts was cut out)`);
});

test("Hermes: the phone notifier is prepared only for a call that asks, and before the link decision is read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-hermes-lazy-"));
  try {
    const ledger = new Ledger(join(dir, "ledger.db"));
    const policy: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^make deploy$" }, action: "ask", reason: "custom" }] };
    const raw = (command: string) => JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Bash", tool_input: { command } });
    const order: string[] = [];
    const notify = {
      _link: false,
      get wantLink() { order.push("wantLink"); return this._link; },
      prepare: async () => { order.push("prepare"); notify._link = true; },
      send: async () => { order.push("send"); return { sent: true, detail: "test" }; },
    };
    const { DeferredApprovals } = await import("./deferred-approval.ts");
    const { buildHermesOutput, parsePreToolUse } = await import("./gate-io.ts");
    const deps = { policy, ledger, harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, deferredApprovals: new DeferredApprovals(ledger), deferredNotify: notify };
    assert.equal((await runGate(raw("ls"), deps)).exitCode, 0);
    assert.equal(order.length, 0, "an allowed call loads nothing");
    assert.equal((await runGate(raw("make deploy"), deps)).exitCode, 2);
    assert.equal(order[0], "prepare");
    assert.ok(order.indexOf("wantLink") > 0 && order.includes("send"), order.join(","));
    // A notifier that cannot be prepared never lets the ask through.
    const broken = { wantLink: false, prepare: async () => { throw new Error("cannot load approver-telegram"); }, send: async () => ({ sent: false, detail: "" }) };
    let out: { exitCode: number } | undefined;
    try { out = await runGate(raw("make deploy"), { ...deps, deferredNotify: broken }); } catch { out = undefined; /* a throw out of runGate is a deny in gate-cmd.ts */ }
    if (out) assert.equal(out.exitCode, 2);
    ledger.close();
  } finally { rmTree(dir); }
});

test("the worker hint: a decision that needed the deadline worker tells the next process to start it early, and it is adopted", () => {
  const home = mkdtempSync(join(tmpdir(), "og-prestart-cli-"));
  try {
    const trace = join(home, "trace.jsonl");
    const call = (command: string) => spawnSync(process.execPath, [CLI, "gate"], {
      input: JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: home, tool_name: "Bash", tool_input: { command } }),
      encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, { OPENGATE_GATE_TRACE: trace }),
    });
    const tail = () => JSON.parse(readFileSync(join(home, "gate-tail.json"), "utf8")) as { worker?: boolean; write?: number };
    // Built-in policy only: decided inline, no hint.
    assert.equal(call("ls").status, 0);
    assert.equal(tail().worker, undefined);
    // A rule of the operator's own: the worker is needed, and the hint is left for the next process.
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "^make deploy$" }, action: "deny", reason: "own rule" }] }));
    assert.equal(call("ls").status, 0);
    assert.equal(tail().worker, true);
    // The next process starts the worker before the gate's modules load; the decision is the same, deny included.
    const denied = call("make deploy");
    assert.equal(denied.status, 2, denied.stdout + denied.stderr);
    assert.match(denied.stdout, /own rule/);
    assert.equal(call("ls").status, 0);
    // A hint file that is garbage is ignored (no early worker), never an error.
    writeFileSync(join(home, "gate-tail.json"), "{not json");
    assert.equal(call("ls").status, 0);
    assert.equal(call("make deploy").status, 2);
    // Back to no rule of one's own: the hint is withdrawn.
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [] }));
    assert.equal(call("ls").status, 0);
    assert.equal(tail().worker, undefined);
  } finally { rmTree(home); }
});

test("K11: the prompt hook drops a hint that is out of budget, silently, with a HintBudgetExceeded receipt", () => {
  const home = mkdtempSync(join(tmpdir(), "og-hint-budget-"));
  try {
    const ledger = new Ledger(join(home, "ledger.db"));
    const e = ledger.append({ agent: "t", sessionId: "seed", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "npm test" } }, cwd: home });
    const store = new MemoryStore(ledger);
    store.add({ kind: "fact", content: "The zephyrgate quokkaflow bridge is configured in bridge.yaml", scope: home, confidence: 0.8, sourceEventIds: [e.id] });
    ledger.close();
    const prompt = (env: Record<string, string>) => spawnSync(process.execPath, [CLI, "hook", "--hint"], {
      input: JSON.stringify({ session_id: "s1", cwd: home, hook_event_name: "UserPromptSubmit", prompt: "how is the zephyrgate quokkaflow bridge configured here?" }),
      encoding: "utf8", timeout: 60_000, env: hermeticEnv(home, env),
    });
    // Inside the budget the hint speaks. (The budget is counted from process start; this harness runs TypeScript from
    // source, which alone can take longer than 800 ms on a loaded host, so "inside" is shown with the clock not yet due.)
    const types = () => { const l = new Ledger(join(home, "ledger.db")); const t = l.recent(20).map((x) => x.eventType); l.close(); return t; };
    // 1 ms: the process has been running longer than that before the hint is even considered.
    const late = prompt({ OPENGATE_HINT_BUDGET_MS: "1" });
    assert.equal(late.status, 0, late.stderr);
    assert.equal(late.stdout, "", "out of budget: nothing is printed");
    assert.ok(types().includes("HintBudgetExceeded"));
    assert.ok(!types().includes("PromptHint"));
    const l = new Ledger(join(home, "ledger.db"));
    const receipt = JSON.parse(l.recent(20).find((x) => x.eventType === "HintBudgetExceeded")!.payload!) as { budget_ms: number; elapsed_ms: number; stage: string; prompt: number };
    l.close();
    assert.equal(receipt.budget_ms, 1);
    assert.ok(receipt.elapsed_ms >= 1 && typeof receipt.stage === "string" && receipt.prompt > 0);
    assert.doesNotMatch(JSON.stringify(receipt), /zephyrgate/, "the receipt names the stage, never the prompt");
    // The environment can only shorten the budget: a huge value is capped at the default.
    const capped = prompt({ OPENGATE_HINT_BUDGET_MS: "999999" });
    assert.equal(capped.status, 0);
    const after = new Ledger(join(home, "ledger.db"));
    const budgets = after.recent(40).filter((x) => x.eventType === "HintBudgetExceeded").map((x) => (JSON.parse(x.payload!) as { budget_ms: number }).budget_ms);
    after.close();
    assert.ok(budgets.every((b) => b <= 800), `budgets ${budgets.join(",")}`);
    assert.ok(capped.stdout.includes("zephyrgate") || budgets.includes(800), "either the hint spoke, or it was dropped at the capped default");
  } finally { rmTree(home); }
});
