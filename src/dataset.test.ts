import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { correctFact } from "./fact-ops.ts";
import { findings, critical } from "./redact.ts";
import {
  DATASET_KINDS,
  candidateRows,
  datasetStats,
  exportDataset,
  isDatasetKind,
  recordDatasetExport,
  toJsonl,
} from "./dataset.ts";
import { rmTree } from "./fs.testkit.ts";

const SECRET = "sk-" + "ant-api03-" + "R".repeat(40);

function fixture(prefix = "og-dataset-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return { dir, ledger, store: new MemoryStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("isDatasetKind / DATASET_KINDS agree", () => {
  for (const k of DATASET_KINDS) assert.equal(isDatasetKind(k), true);
  assert.equal(isDatasetKind("nope"), false);
  assert.equal(isDatasetKind(undefined), false);
});

// ── sft ──────────────────────────────────────────────────────────────────

test("sft pairs a prompt with the PostToolUse events that follow it, same session", () => {
  const f = fixture();
  const sid = "s1";
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "add a health check endpoint" } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Write", cwd: "/p", payload: { tool_input: { file_path: "/p/src/health.ts" } } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "npm test" } } });
  // A second prompt closes off the first prompt's action window.
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "now add tests" } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Write", cwd: "/p", payload: { tool_input: { file_path: "/p/src/health.test.ts" } } });

  const rows = candidateRows(f.ledger, "sft", {});
  assert.equal(rows.length, 2);
  const first = rows.find((r) => r.prompt === "add a health check endpoint")!;
  assert.ok(first);
  assert.match(first.actions as string, /health\.ts/);
  assert.match(first.actions as string, /npm test/);
  assert.ok(!(first.actions as string).includes("health.test.ts"), "must not bleed into the next prompt's window");
  assert.deepEqual(first.sources.length, 3); // the prompt + its two actions
  f.cleanup();
});

test("sft skips machine prompts and prompts with no following action", () => {
  const f = fixture();
  const sid = "s2";
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "<task-notification>build finished</task-notification>" } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "echo hi" } } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "just chatting, no action follows" } });

  const rows = candidateRows(f.ledger, "sft", {});
  assert.equal(rows.length, 0);
  f.cleanup();
});

test("sft respects --scope", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "s3", eventType: "UserPromptSubmit", cwd: "/other", payload: { prompt: "do something over there" } });
  f.ledger.append({ agent: "claude-code", sessionId: "s3", eventType: "PostToolUse", toolName: "Bash", cwd: "/other", payload: { tool_input: { command: "ls" } } });
  assert.equal(candidateRows(f.ledger, "sft", { scope: "/p" }).length, 0);
  assert.equal(candidateRows(f.ledger, "sft", { scope: "/other" }).length, 1);
  f.cleanup();
});

// ── pref ─────────────────────────────────────────────────────────────────

test("pref pairs a FactCorrected old/new as rejected/chosen, with a source on every side", () => {
  const f = fixture();
  const src = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "npm test" } } });
  const old = f.store.add({ kind: "fact", content: "1138 tests pass", scope: "/p", confidence: 0.8, sourceEventIds: [src.id] });
  const r = correctFact(f.ledger, f.store, old.id, "1128 tests pass", { agent: "claude-code", sessionId: "s", cwd: "/p" });
  assert.equal(r.ok, true);

  const rows = candidateRows(f.ledger, "pref", {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.rejected, "1138 tests pass");
  assert.equal(rows[0]!.chosen, "1128 tests pass");
  assert.equal(rows[0]!.via, "correction");
  assert.ok(rows[0]!.sources.length >= 2);
  f.cleanup();
});

test("pref also covers a plain supersede not routed through correctFact", () => {
  const f = fixture();
  const src = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "ls" } } });
  const old = f.store.add({ kind: "fact", content: "old reading", scope: "/p", confidence: 0.6, sourceEventIds: [src.id] });
  const fresh = f.store.add({ kind: "fact", content: "corrected reading", scope: "/p", confidence: 0.9, sourceEventIds: [src.id] });
  const receipt = f.ledger.append({ agent: "opengate", sessionId: "distill", eventType: "FactsSuperseded", payload: { pairs: [{ old: old.id, by: fresh.id }], via: "relearn" } });
  f.store.supersede(old.id, fresh.id, receipt.id);

  const rows = candidateRows(f.ledger, "pref", {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.via, "supersession");
  assert.equal(rows[0]!.rejected, "old reading");
  assert.equal(rows[0]!.chosen, "corrected reading");
  f.cleanup();
});

test("pref skips a supersession whose content did not actually change", () => {
  const f = fixture();
  const src = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: {} });
  const old = f.store.add({ kind: "fact", content: "same words", scope: "/p", confidence: 0.6, sourceEventIds: [src.id] });
  const fresh = f.store.add({ kind: "fact", content: "same words", scope: "/p", confidence: 0.9, sourceEventIds: [src.id] });
  const receipt = f.ledger.append({ agent: "opengate", sessionId: "distill", eventType: "FactsSuperseded", payload: { pairs: [{ old: old.id, by: fresh.id }], via: "relearn" } });
  f.store.supersede(old.id, fresh.id, receipt.id);
  assert.equal(candidateRows(f.ledger, "pref", {}).length, 0);
  f.cleanup();
});

// ── gate ─────────────────────────────────────────────────────────────────

test("gate reads command/decision/reason straight off GateDecision", () => {
  const f = fixture();
  f.ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: { decision: "deny", policy_action: "deny", reason: "opengate: a destructive command — refused", rule: "a destructive-command rule", permission_mode: "auto", tool_use_id: "t1", summary: "Bash: a destructive delete" },
  });
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "ls" } } });

  const rows = candidateRows(f.ledger, "gate", {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.decision, "deny");
  assert.equal(rows[0]!.command, "Bash: a destructive delete");
  assert.match(rows[0]!.reason as string, /destructive command/);
  f.cleanup();
});

// ── facts ────────────────────────────────────────────────────────────────

test("facts pairs a standing fact with its grounding events' summaries", () => {
  const f = fixture();
  const e1 = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "cat package.json" } } });
  f.store.add({ kind: "fact", content: "the package is named opengate", scope: "/p", confidence: 1, sourceEventIds: [e1.id] });

  const rows = candidateRows(f.ledger, "facts", {});
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.fact, "the package is named opengate");
  assert.match(rows[0]!.grounding as string, /cat package\.json/);
  assert.deepEqual(rows[0]!.sources, [e1.id]);
  f.cleanup();
});

test("facts excludes a superseded fact — only what still stands", () => {
  const f = fixture();
  const e1 = f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: {} });
  const old = f.store.add({ kind: "fact", content: "retired", scope: "/p", confidence: 1, sourceEventIds: [e1.id] });
  f.store.add({ kind: "fact", content: "current", scope: "/p", confidence: 1, sourceEventIds: [e1.id] });
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: old.id + 1 } });
  f.store.supersede(old.id, old.id + 1, receipt.id);
  const rows = candidateRows(f.ledger, "facts", {});
  assert.equal(rows.some((r) => r.fact === "retired"), false);
  f.cleanup();
});

// ── redaction / dropping / --safe ───────────────────────────────────────────

test("a provider key embedded in an action's tool input is masked before export, never shipped raw", () => {
  const f = fixture();
  const sid = "s";
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "clean prompt" } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: `curl -H "Authorization: Bearer ${SECRET}" https://api` } } });

  const result = exportDataset(f.ledger, { kind: "sft" });
  for (const row of result.rows) assert.equal(critical(findings(JSON.stringify(row))), false);
  assert.ok(!JSON.stringify(result.rows).includes(SECRET));
  f.cleanup();
});

test("an unmasked secret assignment inside a gate reason is redacted, never shipped raw", () => {
  const f = fixture();
  f.ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", cwd: "/p",
    payload: { decision: "ask", policy_action: "ask", reason: `blocked: reading a file that held api_key=${SECRET}`, rule: null, permission_mode: "default", tool_use_id: "t", summary: "Bash: something" },
  });
  const before = candidateRows(f.ledger, "gate", {}).length;
  const result = exportDataset(f.ledger, { kind: "gate" });
  assert.equal(result.candidates, before);
  assert.equal(result.rows.length + result.dropped, before);
  assert.ok(!JSON.stringify(result.rows).includes(SECRET));
  f.cleanup();
});

test("--safe folds a home-directory path embedded in prose into a stable alias", () => {
  const f = fixture();
  const home = homedir();
  const sid = "s";
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: `fix the bug in ${home}/acme-crm/src/lib/pseo.ts please` } });
  f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Read", cwd: "/p", payload: { tool_input: { file_path: `${home}/acme-crm/src/lib/pseo.ts` } } });

  const safeResult = exportDataset(f.ledger, { kind: "sft", safe: true });
  const unsafeResult = exportDataset(f.ledger, { kind: "sft", safe: false });
  assert.equal(safeResult.rows.length, 1);
  assert.ok(!JSON.stringify(safeResult.rows).includes("acme-crm"));
  assert.match(safeResult.rows[0]!.prompt as string, /project-a/);
  assert.ok(JSON.stringify(unsafeResult.rows).includes("acme-crm"));
  f.cleanup();
});

// ── limit, ordering, stats ──────────────────────────────────────────────────

test("--limit keeps the most recent candidates by source id", () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) {
    const sid = `s${i}`;
    f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: `prompt number ${i}` } });
    f.ledger.append({ agent: "claude-code", sessionId: sid, eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: `echo ${i}` } } });
  }
  const result = exportDataset(f.ledger, { kind: "sft", limit: 2 });
  assert.equal(result.rows.length, 2);
  assert.equal(result.candidates, 5);
  const prompts = result.rows.map((r) => r.prompt);
  assert.ok(prompts.includes("prompt number 4"));
  assert.ok(prompts.includes("prompt number 3"));
  f.cleanup();
});

test("datasetStats counts candidates per kind without exporting anything", () => {
  const f = fixture();
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "UserPromptSubmit", cwd: "/p", payload: { prompt: "do a thing" } });
  f.ledger.append({ agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: { tool_input: { command: "echo hi" } } });
  const stats = datasetStats(f.ledger, {});
  assert.equal(stats.sft, 1);
  assert.equal(stats.pref, 0);
  assert.equal(stats.gate, 0);
  assert.equal(stats.facts, 0);
  f.cleanup();
});

test("toJsonl renders one JSON object per line, LF-terminated", () => {
  assert.equal(toJsonl([]), "");
  const out = toJsonl([{ kind: "gate", sources: [1], command: "Bash: ls", decision: "allow", reason: "" }]);
  assert.equal(out.endsWith("\n"), true);
  assert.equal(out.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(out.trim()), { kind: "gate", sources: [1], command: "Bash: ls", decision: "allow", reason: "" });
});

test("recordDatasetExport leaves a DatasetExported receipt naming kind/rows/dropped/sha256, never row content", () => {
  const f = fixture();
  recordDatasetExport(f.ledger, "manual", { kind: "gate", scope: "/p", days: 7, safe: false }, { rows: 3, dropped: 1 }, "/tmp/out.jsonl", "deadbeef");
  const events = f.ledger.scanAll().filter((e) => e.eventType === "DatasetExported");
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0]!.payload!) as Record<string, unknown>;
  assert.equal(payload.kind, "gate");
  assert.equal(payload.rows, 3);
  assert.equal(payload.dropped, 1);
  assert.equal(payload.sha256, "deadbeef");
  f.cleanup();
});
