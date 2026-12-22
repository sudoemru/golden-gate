/**
 * Failure immunity: signatures, the table, the gate's advisory in shadow and advise mode, and the report.
 * Every command string here is test DATA, judged or hashed, never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adviceText, buildImmunityTable, callSignature, immunityFile, immunityHit, immunityReport, readImmunityTable,
  renderImmunityReport, sanitizeImmunity, writeImmunityTable,
} from "./immunity.ts";
import { runGate } from "./gate.ts";
import { parsePolicyText, type Policy } from "./policy.ts";
import type { LedgerEvent } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

const NOW = new Date("2026-12-20T12:00:00Z");
let nextId = 1;
const at = (minutesAgo: number): string => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

function result(opts: { cmd: string; ok: boolean; minutesAgo: number; cwd?: string; toolUseId?: string; tool?: string; input?: Record<string, unknown> }): LedgerEvent {
  const input = opts.input ?? { command: opts.cmd, description: "d" + nextId };
  const payload = JSON.stringify({ tool_input: input, tool_response: opts.ok ? { stdout: "fine" } : "Error: exit code 1", ...(opts.toolUseId ? { tool_use_id: opts.toolUseId } : {}) });
  return {
    id: nextId++, ts: at(opts.minutesAgo), agent: "claude-code", sessionId: "s1", eventType: opts.ok ? "PostToolUse" : "PostToolUseFailure",
    toolName: opts.tool ?? "Bash", payload, payloadBytes: payload.length, cwd: opts.cwd ?? "/p", prevHash: "", hash: "",
  } as unknown as LedgerEvent;
}
const receipt = (toolUseId: string, mode: "shadow" | "advise", minutesAgo: number): LedgerEvent => {
  const payload = JSON.stringify({ decision: "allow", tool_use_id: toolUseId, immunity: { mode, sig: "x", failures: 3, advised: mode === "advise" } });
  return { id: nextId++, ts: at(minutesAgo), agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload, payloadBytes: payload.length, cwd: "/p", prevHash: "", hash: "" } as unknown as LedgerEvent;
};
const fails = (cmd: string, n: number, start = 100): LedgerEvent[] => Array.from({ length: n }, (_, i) => result({ cmd, ok: false, minutesAgo: start - i }));

test("sanitizeImmunity: only shadow and advise turn it on; numbers are clamped to their range", () => {
  assert.deepEqual(sanitizeImmunity({ mode: "shadow" }), { mode: "shadow", minFailures: 3, days: 30 });
  assert.deepEqual(sanitizeImmunity({ mode: "advise", minFailures: 5, days: 7 }), { mode: "advise", minFailures: 5, days: 7 });
  assert.equal(sanitizeImmunity({ mode: "enforce" }), null);
  assert.equal(sanitizeImmunity({ mode: "block" }), null);
  assert.equal(sanitizeImmunity("shadow"), null);
  assert.equal(sanitizeImmunity(null), null);
  assert.equal(sanitizeImmunity({ mode: "shadow", minFailures: 1 })!.minFailures, 3);
  assert.equal(sanitizeImmunity({ mode: "shadow", minFailures: 999 })!.minFailures, 3);
  assert.equal(sanitizeImmunity({ mode: "shadow", days: 0 })!.days, 30);
});

test("parsePolicyText keeps a valid immunity key and drops an invalid one", () => {
  assert.deepEqual(parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], immunity: { mode: "advise" } }))?.immunity, { mode: "advise", minFailures: 3, days: 30 });
  assert.equal(parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], immunity: { mode: "deny" } }))?.immunity, undefined);
});

test("callSignature: whitespace, description and timeout do not matter; command and cwd do", () => {
  const base = callSignature("Bash", { command: "npm   test  --silent" }, "/p");
  assert.ok(base && /^[0-9a-f]{16}$/.test(base));
  assert.equal(callSignature("Bash", { command: "npm test --silent", description: "run it", timeout: 5000 }, "/p"), base);
  assert.notEqual(callSignature("Bash", { command: "npm test" }, "/p"), base);
  assert.notEqual(callSignature("Bash", { command: "npm test --silent" }, "/q"), base);
  assert.notEqual(callSignature("Read", { file_path: "/a" }, "/p"), callSignature("Read", { file_path: "/b" }, "/p"));
  assert.equal(callSignature("Bash", {}, "/p"), null);
  assert.equal(callSignature("Bash", null, "/p"), null);
  assert.equal(callSignature(null, { command: "x" }, "/p"), null);
});

test("buildImmunityTable: three identical failures in a row make an entry; two do not; a success clears it", () => {
  const cfg = { minFailures: 3, days: 30 };
  assert.deepEqual(Object.keys(buildImmunityTable(fails("make build", 2), cfg, NOW).entries), []);
  const three = buildImmunityTable(fails("make build", 3), cfg, NOW);
  assert.equal(Object.keys(three.entries).length, 1);
  assert.equal(Object.values(three.entries)[0]!.n, 3);
  const cleared = buildImmunityTable([...fails("make build", 3), result({ cmd: "make build", ok: true, minutesAgo: 50 })], cfg, NOW);
  assert.deepEqual(Object.keys(cleared.entries), []);
  const again = buildImmunityTable([...fails("make build", 3), result({ cmd: "make build", ok: true, minutesAgo: 50 }), ...fails("make build", 3, 40)], cfg, NOW);
  assert.equal(Object.values(again.entries)[0]!.n, 3);
  // another command or another cwd does not interrupt the run
  const mixed = buildImmunityTable([...fails("make build", 2), result({ cmd: "ls", ok: true, minutesAgo: 60 }), ...fails("make build", 1, 20)], cfg, NOW);
  assert.equal(Object.keys(mixed.entries).length, 1);
});

test("buildImmunityTable: failures older than the window are ignored; the example is redacted", () => {
  const old = Array.from({ length: 3 }, (_, i) => result({ cmd: "make old", ok: false, minutesAgo: 60 * 24 * 40 + i }));
  assert.deepEqual(Object.keys(buildImmunityTable(old, { minFailures: 3, days: 30 }, NOW).entries), []);
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const t = buildImmunityTable(fails(`curl -H "Authorization: token ${token}" https://x.invalid/a`, 3), { minFailures: 3, days: 30 }, NOW);
  assert.ok(!JSON.stringify(t).includes(token), "the table must not hold the secret");
});

test("the table round-trips through a 0600 file; junk and oversize files read as no table", () => {
  const home = mkdtempSync(join(tmpdir(), "imm-"));
  try {
    assert.equal(readImmunityTable(home), null);
    const table = buildImmunityTable(fails("make build", 3), { minFailures: 3, days: 30 }, NOW);
    const file = writeImmunityTable(table, home);
    assert.equal(file, immunityFile(home));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readImmunityTable(home), table);
    writeFileSync(file, "{not json");
    assert.equal(readImmunityTable(home), null);
    writeFileSync(file, JSON.stringify({ version: 2, entries: {} }));
    assert.equal(readImmunityTable(home), null);
    writeFileSync(file, " ".repeat(600 * 1024));
    assert.equal(readImmunityTable(home), null);
  } finally { rmTree(home); }
});

test("immunityHit finds the identical call only, and the advice carries no command text", () => {
  const table = buildImmunityTable(fails("make build --secret-flag", 3), { minFailures: 3, days: 30 }, NOW);
  const hit = immunityHit(table, "Bash", { command: "make  build --secret-flag", description: "again" }, "/p");
  assert.ok(hit);
  assert.equal(hit.failures, 3);
  assert.equal(immunityHit(table, "Bash", { command: "make build" }, "/p"), null);
  assert.equal(immunityHit(table, "Bash", { command: "make build --secret-flag" }, "/other"), null);
  assert.equal(immunityHit(null, "Bash", { command: "make build --secret-flag" }, "/p"), null);
  const text = adviceText(hit);
  assert.match(text, /failed 3 times in a row/);
  assert.ok(!text.includes("secret-flag"));
});

// ── the gate ────────────────────────────────────────────────────────────────────────────────────────────────

const rawCall = (command: string, id: string, cwd = "/p"): string =>
  JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command }, tool_use_id: id });
const recorder = () => {
  const seen: Array<Record<string, unknown>> = [];
  return { seen, ledger: { append: (e: Record<string, unknown>) => { seen.push(e); return 1; } } as never };
};
async function withHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "imm-gate-"));
  const prev = process.env.OPENGATE_HOME;
  process.env.OPENGATE_HOME = home;
  try { return await fn(home); } finally { if (prev === undefined) delete process.env.OPENGATE_HOME; else process.env.OPENGATE_HOME = prev; rmTree(home); }
}
const policyWith = (immunity?: Policy["immunity"], extra: Partial<Policy> = {}): Policy => ({ version: 1, default: "allow", rules: [], ...(immunity ? { immunity } : {}), ...extra });
const out = (o: { stdout: string }) => JSON.parse(o.stdout).hookSpecificOutput as Record<string, unknown>;

test("gate: with no immunity key nothing is read, said or recorded", async () => {
  await withHome(async (home) => {
    writeImmunityTable(buildImmunityTable(fails("make build", 3), { minFailures: 3, days: 30 }, NOW), home);
    const { seen, ledger } = recorder();
    const o = await runGate(rawCall("make build", "t1"), { policy: policyWith(), ledger });
    assert.equal(out(o).additionalContext, undefined);
    assert.equal((seen[0]!.payload as Record<string, unknown>).immunity, undefined);
  });
});

test("gate: shadow records the hit on the receipt and tells the agent nothing", async () => {
  await withHome(async (home) => {
    writeImmunityTable(buildImmunityTable(fails("make build", 3, 100), { minFailures: 3, days: 30 }, NOW), home);
    const { seen, ledger } = recorder();
    const o = await runGate(rawCall("make build", "t1"), { policy: policyWith({ mode: "shadow", minFailures: 3, days: 30 }), ledger });
    assert.equal(out(o).permissionDecision, "allow");
    assert.equal(out(o).additionalContext, undefined);
    const im = (seen[0]!.payload as Record<string, unknown>).immunity as Record<string, unknown>;
    assert.equal(im.mode, "shadow");
    assert.equal(im.advised, false);
    assert.equal(im.failures, 3);
  });
});

test("gate: advise adds one line of additionalContext to an allow, and the decision is unchanged", async () => {
  await withHome(async (home) => {
    writeImmunityTable(buildImmunityTable(fails("make build", 3, 100), { minFailures: 3, days: 30 }, NOW), home);
    const { seen, ledger } = recorder();
    const o = await runGate(rawCall("make build", "t1"), { policy: policyWith({ mode: "advise", minFailures: 3, days: 30 }), ledger });
    assert.equal(out(o).permissionDecision, "allow");
    assert.match(String(out(o).additionalContext), /failed 3 times in a row/);
    assert.equal(((seen[0]!.payload as Record<string, unknown>).immunity as Record<string, unknown>).advised, true);
    // a different call, and the same call elsewhere, hear nothing
    assert.equal(out(await runGate(rawCall("make test", "t2"), { policy: policyWith({ mode: "advise", minFailures: 3, days: 30 }), ledger })).additionalContext, undefined);
    assert.equal(out(await runGate(rawCall("make build", "t3", "/elsewhere"), { policy: policyWith({ mode: "advise", minFailures: 3, days: 30 }), ledger })).additionalContext, undefined);
  });
});

test("gate: advice never softens a deny and never turns an allow into an ask", async () => {
  await withHome(async (home) => {
    writeImmunityTable(buildImmunityTable(fails("make build", 3, 100), { minFailures: 3, days: 30 }, NOW), home);
    const { seen, ledger } = recorder();
    const deny = policyWith({ mode: "advise", minFailures: 3, days: 30 }, { rules: [{ tool: "Bash", argMatches: { command: "make build" }, action: "deny", reason: "no" }] });
    const o = await runGate(rawCall("make build", "t1"), { policy: deny, ledger });
    assert.equal(out(o).permissionDecision, "deny");
    assert.equal(out(o).additionalContext, undefined);
    assert.equal((seen[0]!.payload as Record<string, unknown>).immunity, undefined);
  });
});

test("gate: a missing, broken or oversize table is a missed advice, never an error or a block", async () => {
  await withHome(async (home) => {
    const { ledger } = recorder();
    const p = policyWith({ mode: "advise", minFailures: 3, days: 30 });
    assert.equal(out(await runGate(rawCall("make build", "t1"), { policy: p, ledger })).permissionDecision, "allow");
    writeFileSync(immunityFile(home), "{broken");
    assert.equal(out(await runGate(rawCall("make build", "t2"), { policy: p, ledger })).permissionDecision, "allow");
  });
});

// ── the report ──────────────────────────────────────────────────────────────────────────────────────────────

/** `n` at-risk calls (three failures first, then n more attempts), each judged with the given group's receipt; time runs forward from `startMin` minutes ago. */
function groupRun(cmd: string, group: "none" | "shadow" | "advise", n: number, failAgain: number, startMin: number): LedgerEvent[] {
  let t = startMin;
  const evs: LedgerEvent[] = [];
  const failOnce = (): void => { evs.push(result({ cmd, ok: false, minutesAgo: t-- })); };
  for (let i = 0; i < 3; i++) failOnce();
  for (let i = 0; i < n; i++) {
    const id = `${cmd}-${group}-${i}`;
    if (group !== "none") evs.push(receipt(id, group, t));
    const ok = i >= failAgain;
    evs.push(result({ cmd, ok, minutesAgo: t--, toolUseId: id }));
    if (ok) for (let k = 0; k < 3; k++) failOnce(); // back to three in a row, so the next attempt is at risk again
  }
  return evs;
}

test("immunityReport: counts at-risk calls by what the gate did before them, and says when it is not comparable", () => {
  const events = [...groupRun("job a", "none", 4, 4, 5000), ...groupRun("job b", "shadow", 4, 2, 4000), ...groupRun("job c", "advise", 4, 1, 3000)];
  const r = immunityReport(events, { minFailures: 3, days: 30 }, NOW);
  assert.equal(r.groups.none.calls, 4);
  assert.equal(r.groups.none.failedAgain, 4);
  assert.equal(r.groups.shadow.calls, 4);
  assert.equal(r.groups.shadow.failedAgain, 2);
  assert.equal(r.groups.advise.calls, 4);
  assert.equal(r.groups.advise.failedAgain, 1);
  assert.equal(r.groups.advise.ratePct, 25);
  assert.equal(r.comparable, false);
  assert.match(r.note, /Not comparable yet/);
  assert.match(renderImmunityReport(r), /advise\s+4 calls\s+1 failed again/);
});

test("immunityReport: comparable once both groups have 20 at-risk calls", () => {
  const events = [...groupRun("job b", "shadow", 20, 15, 9000), ...groupRun("job c", "advise", 20, 5, 6000)];
  const r = immunityReport(events, { minFailures: 3, days: 30 }, NOW);
  assert.equal(r.comparable, true);
  assert.equal(r.groups.shadow.ratePct, 75);
  assert.equal(r.groups.advise.ratePct, 25);
  assert.match(r.note, /association, not proof/);
});

test("immunityReport: an empty ledger reports zeros and no rate", () => {
  const r = immunityReport([], { minFailures: 3, days: 30 }, NOW);
  assert.equal(r.atRiskCalls, 0);
  assert.equal(r.groups.none.ratePct, null);
  assert.equal(r.hot, 0);
});
