import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { _resetCaches, computeFriction, frictionView } from "./panel-web-data.ts";
import { rmTree } from "./fs.testkit.ts";

const NOW = Date.parse("2026-11-12T12:00:00Z");

function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "og-friction-"));
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  // Two windows' worth of failing-then-retried calls, plus one old event outside both windows.
  const at = (daysAgo: number, n: number) => new Date(NOW - daysAgo * 86_400_000 + n * 1000).toISOString();
  ledger.append({ agent: "a", sessionId: "old", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "echo old" }, tool_response: { stdout: "ok" } } }, { ts: at(90, 0) });
  for (let d = 1; d <= 20; d++) {
    for (const s of ["s1", "s2", "s3"]) {
      ledger.append({ agent: "a", sessionId: `${s}-${d}`, eventType: "PostToolUseFailure", toolName: "Bash", payload: { tool_input: { command: "npm test" }, tool_response: "Error: boom" } }, { ts: at(d, 1) });
      ledger.append({ agent: "a", sessionId: `${s}-${d}`, eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "npm test" }, tool_response: { stdout: "ok" } } }, { ts: at(d, 2) });
    }
  }
  return { dir, dbPath, ledger };
}

test("friction page: a large ledger answers pending at once, then serves the worker's result, identical to the inline computation", async () => {
  _resetCaches();
  const s = seeded();
  try {
    const first = frictionView(s.ledger, NOW, 14, s.dbPath, 0) as { pending?: boolean };
    assert.equal(first.pending, true, "no result yet: never blocks");
    let got: Record<string, unknown> | null = null;
    for (let i = 0; i < 100 && !got; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const v = frictionView(s.ledger, NOW, 14, s.dbPath, 0) as Record<string, unknown>;
      if (!v.pending) got = v;
    }
    assert.ok(got, "worker finished");
    assert.ok(typeof got!.computedAt === "string");
    const inline = computeFriction(s.ledger, s.ledger.scanAll(), NOW, 14);
    assert.deepEqual(got!.friction, inline.friction, "windowed worker read == full read");
    assert.deepEqual(got!.suggestions, inline.suggestions);
    assert.ok((got!.friction as { failures: number }).failures > 0);
  } finally {
    _resetCaches();
    s.ledger.close();
    rmTree(s.dir);
  }
});

test("friction page: a small ledger is computed inline (no pending state)", () => {
  _resetCaches();
  const s = seeded();
  try {
    const v = frictionView(s.ledger, NOW, 14, s.dbPath) as { pending?: boolean; friction?: { calls: number } };
    assert.equal(v.pending, undefined);
    assert.ok((v.friction?.calls ?? 0) > 0);
  } finally {
    _resetCaches();
    s.ledger.close();
    rmTree(s.dir);
  }
});
