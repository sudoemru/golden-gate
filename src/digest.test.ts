import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { digest, renderDigest } from "./digest.ts";

test("the digest counts the window from the ledger and renders a bounded summary", () => {
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), "og-digest-")), "ledger.db"));
  const a = l.append({ agent: "claude-code", sessionId: "s1", eventType: "UserPromptSubmit", payload: { prompt: "ship it" } });
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" } } });
  l.append({ agent: "codex", sessionId: "s2", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" } } });
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", reason: "Recursive force delete" } });
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow" } });
  l.append({ agent: "opengate", sessionId: "cli", eventType: "DistillRun", payload: { accepted: 3, failed: 0, costUsd: 0.02 } });
  l.append({ agent: "opengate", sessionId: "p", eventType: "ApprovalRequested", payload: { via: "panel", nonce: "abc123", expiresAt: Date.now() + 60_000 } });
  new MemoryStore(l).add({ kind: "fact", content: "tests run with node --test", scope: "/p", confidence: 0.8, sourceEventIds: [a.id] });
  const d = digest(l, { hours: 24 });
  assert.equal(d.sessions, 2);
  assert.deepEqual(d.agents.map((x) => x.agent).sort(), ["claude-code", "codex"]);
  assert.deepEqual([d.gate.deny, d.gate.allow], [1, 1]);
  assert.equal(d.gate.topReasons[0]!.reason, "Recursive force delete");
  assert.equal(d.approvals.pending, 1);
  assert.equal(d.brain.learned, 1);
  assert.deepEqual([d.distill.runs, d.distill.costUsd], [1, 0.02]);
  const text = renderDigest(d);
  assert.match(text, /Gate: 1 denied/);
  assert.ok(text.split("\n").length <= 9 && text.length < 1500);
  l.close();
});

test("an empty ledger digests to zeros, not an error", () => {
  const l = new Ledger(join(mkdtempSync(join(tmpdir(), "og-digest-")), "ledger.db"));
  const d = digest(l, { hours: 24 });
  assert.equal(d.sessions, 0);
  assert.match(renderDigest(d), /0 session/);
  l.close();
});
