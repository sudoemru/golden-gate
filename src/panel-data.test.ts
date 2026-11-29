/**
 * Panel readings: a decision name the gate never writes (here one that shadows an Object.prototype key)
 * is not counted and never reaches the panel JSON (temp OPENGATE_HOME, never the real ledger).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { overview } from "./panel-data.ts";

test("panel overview counts only the four gate decisions, not inherited object keys", () => {
  const home = mkdtempSync(join(tmpdir(), "og-panel-"));
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = home;
  const ledger = new Ledger(join(home, "ledger.db"));
  try {
    for (const decision of ["deny", "toString", "constructor", "hasOwnProperty", "__proto__"]) {
      ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision, reason: "r" } });
    }
    const g = overview(ledger).gate as Record<string, unknown>;
    assert.deepEqual(Object.keys(g).sort(), ["allow", "ask", "deny", "route", "topRules"]);
    assert.deepEqual([g.allow, g.ask, g.deny, g.route], [0, 0, 1, 0]);
    assert.doesNotMatch(JSON.stringify(g), /null|NaN/);
  } finally {
    ledger.close();
    if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev;
  }
});
