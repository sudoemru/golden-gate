/**
 * S-016: a shadow rule is a candidate rule measured on live traffic before it is enforced.
 * `policy.shadow` (home policy only) holds ask/deny rules the gate judges on every call AFTER the
 * real decision; a match never changes the decision, it only leaves `would_have` on the
 * `GateDecision` receipt, and `gate --report` counts them. `gate replay` measures a rule against
 * history; this measures it going forward.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadPolicyFile } from "./policy.ts";
import { Ledger } from "./ledger.ts";
import { gateReport, renderGateReport } from "./gate-report.ts";
import { rmTree } from "./fs.testkit.ts";

const curlAsk = { tool: "Bash", argMatches: { command: "^curl " }, action: "ask", reason: "candidate: outbound fetch" };

test("the policy file keeps ask/deny shadow rules and drops anything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-shadow-"));
  try {
    const path = join(dir, "policy.json");
    writeFileSync(path, JSON.stringify({
      version: 1, default: "allow", rules: [],
      shadow: [curlAsk, { tool: "Bash", argMatches: { command: "x" }, action: "allow" }, { action: "deny" }, "nope", { tool: "Write", action: "deny", reason: "candidate: no writes" }],
    }));
    const p = loadPolicyFile(path)!;
    assert.deepEqual(p.shadow?.map((r) => r.reason), ["candidate: outbound fetch", "candidate: no writes"]);
    writeFileSync(path, JSON.stringify({ version: 1, default: "allow", rules: [], shadow: "x" }));
    assert.equal(loadPolicyFile(path)!.shadow, undefined);
  } finally { rmTree(dir); }
});

function gateRun(home: string, command: string) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "gate"], {
    input: JSON.stringify({ session_id: "shadow", hook_event_name: "PreToolUse", cwd: home, permission_mode: "default", tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8", timeout: 60_000,
    env: { ...process.env, HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" },
  });
}
const verdict = (r: ReturnType<typeof gateRun>) =>
  (JSON.parse(r.stdout || "{}") as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? (r.status === 2 ? "deny" : "allow");

test("a matching shadow rule never changes the decision; it leaves would_have and the report counts it", () => {
  const home = mkdtempSync(join(tmpdir(), "og-shadow-gate-"));
  try {
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], shadow: [curlAsk] }));
    assert.equal(verdict(gateRun(home, "curl http://127.0.0.1:8080")), "allow");
    assert.equal(verdict(gateRun(home, "ls")), "allow");
    const ledger = new Ledger(join(home, "ledger.db"));
    try {
      const receipts = ledger.ofTypeAfter("GateDecision", 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
      assert.equal(receipts.length, 2);
      assert.deepEqual(receipts[0]!.would_have, { action: "ask", reason: "candidate: outbound fetch" });
      assert.equal(receipts[0]!.decision, "allow");
      assert.equal(receipts[1]!.would_have, undefined);
      const report = gateReport(ledger.scanAll(), { days: 1 });
      assert.deepEqual(report.shadow, { matched: 1, wouldAsk: 1, wouldDeny: 0, byRule: [{ rule: "candidate: outbound fetch", n: 1 }] });
      assert.match(renderGateReport(report), /Shadow rules: 1 call/);
    } finally { ledger.close(); }
  } finally { rmTree(home); }
});

test("a call the real policy already stops gets the same verdict with or without a shadow rule", () => {
  const rm = "r" + "m";
  const command = `${rm} -rf /`;
  const run = (shadow: unknown[] | undefined) => {
    const home = mkdtempSync(join(tmpdir(), "og-shadow-same-"));
    try {
      writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], ...(shadow ? { shadow } : {}) }));
      const v = verdict(gateRun(home, command));
      const ledger = new Ledger(join(home, "ledger.db"));
      try {
        return { v, p: JSON.parse(ledger.ofTypeAfter("GateDecision", 0)[0]!.payload ?? "{}") as Record<string, unknown> };
      } finally { ledger.close(); }
    } finally { rmTree(home); }
  };
  const plain = run(undefined);
  const shadowed = run([{ tool: "Bash", argMatches: { command: `^${rm} ` }, action: "deny", reason: "candidate: no deletes" }]);
  assert.notEqual(plain.v, "allow"); // the built-ins already stop it
  assert.equal(shadowed.v, plain.v);
  assert.equal(shadowed.p.decision, plain.p.decision);
  assert.equal(plain.p.would_have, undefined);
  assert.deepEqual(shadowed.p.would_have, { action: "deny", reason: "candidate: no deletes" });
});
