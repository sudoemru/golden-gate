import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { AgentStore } from "./agents.ts";
import { WorkflowStore } from "./workflow.ts";
import { buildFleet, followFleet, renderFleet } from "./fleet.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-fleet-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  return {
    dir, ledger,
    store: new WorkflowStore(ledger),
    agents: new AgentStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("renderFleet on an empty table says so plainly", () => {
  assert.equal(renderFleet([]), "No workflow-tagged activity.");
});

test("buildFleet takes the latest event per (workflow, step), across every agent", () => {
  const f = fixture();
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  f.ledger.append({ agent: "codex", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { workflow_id: wf.id, step: 1 } });
  f.ledger.append({ agent: "codex", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { workflow_id: wf.id, step: 1 } });

  const rows = buildFleet(f.ledger.scanAll(), f.store, f.agents);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.workflowId, wf.id);
  assert.equal(rows[0]!.step, 1);
  assert.equal(rows[0]!.lane, "codex");
  assert.match(rows[0]!.lastEvent, /Read/, "the LATEST of the two events, not the first");
  assert.equal(rows[0]!.status, "pending");
  f.cleanup();
});

test("an unmanaged workflow_id (no local WorkflowStore record) still gets a row, marked unmanaged", () => {
  const f = fixture();
  f.ledger.append({ agent: "some-other-orchestrator", sessionId: "s9", eventType: "GateDecision", cwd: "/p", payload: { workflow_id: 999, step: 3, decision: "deny" } });
  const rows = buildFleet(f.ledger.scanAll(), f.store, f.agents);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.workflowId, 999);
  assert.equal(rows[0]!.lane, null);
  assert.match(rows[0]!.status, /unmanaged/);
  assert.match(rows[0]!.status, /deny/);
  f.cleanup();
});

test("an event with no workflow linkage at all is never a row", () => {
  const f = fixture();
  f.ledger.append({ agent: "x", sessionId: "s1", eventType: "PostToolUse", cwd: "/p" });
  assert.equal(buildFleet(f.ledger.scanAll(), f.store, f.agents).length, 0);
  f.cleanup();
});

test("a registered agent's persona shows up on an unmanaged row", () => {
  const f = fixture();
  f.agents.register("codex-1", { harness: "codex", persona: "reviewer", sessionId: "s1" });
  f.ledger.append({ agent: "codex-1", sessionId: "s1", eventType: "PostToolUse", cwd: "/p", payload: { workflow_id: 42, step: 1 } });
  const rows = buildFleet(f.ledger.scanAll(), f.store, f.agents);
  assert.equal(rows[0]!.persona, "reviewer");
  assert.match(renderFleet(rows), /reviewer/);
  f.cleanup();
});

test("renderFleet redacts secrets in whatever leaked into an event's fields", () => {
  const f = fixture();
  f.ledger.append({
    agent: "x", sessionId: "s1", eventType: "GateDecision", cwd: "/p",
    payload: { workflow_id: 1, step: 1, decision: "deny — key sk-ant-api03-" + "K".repeat(40) },
  });
  const out = renderFleet(buildFleet(f.ledger.scanAll(), f.store, f.agents));
  assert.doesNotMatch(out, /sk-ant-api03-K{40}/);
  f.cleanup();
});

// ── --follow ─────────────────────────────────────────────────────────────────

test("followFleet prints once per tick and returns after maxTicks, with an injected sleep", async () => {
  const f = fixture();
  const prints: string[] = [];
  const sleeps: number[] = [];
  await followFleet(
    { events: () => f.ledger.scanAll(), store: f.store, agents: f.agents },
    { print: (s) => prints.push(s), maxTicks: 3, intervalMs: 5, sleep: async (ms) => { sleeps.push(ms); } },
  );
  assert.equal(prints.length, 3);
  assert.equal(sleeps.length, 2, "no sleep after the last tick");
  assert.deepEqual(sleeps, [5, 5]);
  f.cleanup();
});

// ── CLI ──────────────────────────────────────────────────────────────────────

test("fleet on an empty ledger prints the empty message (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-fleet-cli-"));
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "fleet"], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /No workflow-tagged activity/);
  rmTree(dir);
});
