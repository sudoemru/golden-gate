/**
 * `opengate morning` (morning.ts): every number counted from receipts in the window, one screen whatever the ledger
 * holds, and nothing sent anywhere unless asked — in a test run not even then.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { makeBackup } from "./backup.ts";
import { morning, renderMorning } from "./morning.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const NOW = Date.parse("2026-12-18T06:00:00Z");
const ago = (hours: number, base: number = NOW): { ts: string } => ({ ts: new Date(base - hours * 3_600_000).toISOString() });

function fresh(): { home: string; ledger: Ledger } {
  const home = mkdtempSync(join(tmpdir(), "og-morning-"));
  return { home, ledger: new Ledger(join(home, "ledger.db")) };
}
let n = 0;
function ask(l: Ledger, hoursAgo: number, summary: string, decision?: "approve" | "deny", base: number = NOW): void {
  const nonce = `m-${++n}`;
  l.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalRequested", payload: { via: "telegram", nonce, toolName: "Bash", summary, reason: "Pushes to a remote", expiresAt: NOW } }, ago(hoursAgo, base));
  if (decision) l.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalDecision", payload: { nonce, decision, via: "telegram" } }, { ts: new Date(base - hoursAgo * 3_600_000 + 3000).toISOString() });
}

/** A night's worth of receipts; `base` moves it in time. */
function night(l: Ledger, base: number = NOW): void {
  ask(l, 9, "Bash: git push origin main", "approve", base);
  ask(l, 8, "Bash: git push origin main", "approve", base);
  ask(l, 7, "Bash: rm -r dist", "deny", base);
  ask(l, 6, "Bash: npm publish", undefined, base);
  ask(l, 30, "Bash: git push origin main", "approve", base); // before the window, inside the needless week
  for (const kind of ["blanket", "blanket", "exact"]) l.append({ agent: "claude-code", sessionId: "s1", eventType: "StandingGrantUsed", toolName: "Bash", payload: { grant: "g1", use: 1, kind } }, ago(5, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "StandingGrantUsed", toolName: "Bash", payload: { grant: "g0", use: 1, kind: "blanket" } }, ago(40, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", policy_action: "deny", reason: "Recursive force delete" } }, ago(4, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "deny", policy_action: "ask", permission_mode: "auto" } }, ago(4, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", policy_action: "allow" } }, ago(4, base));
  l.append({ agent: "opengate", sessionId: "cli", eventType: "DistillRun", payload: { accepted: 0, failed: 2, costUsd: 0.01, model: "claude-x", error: "the claude CLI timed out" } }, ago(3, base));
  l.append({ agent: "opengate", sessionId: "cli", eventType: "DistillRun", payload: { accepted: 4, failed: 0, costUsd: 0.02, model: "claude-x" } }, ago(2, base));
  l.append({ agent: "opengate", sessionId: "wf", eventType: "WorkflowStepRan", payload: { workflow_id: 1, step: 1, exit_code: 1, lane: "codex", failure: "usage limit", usage: { totalTokens: 1200, costUsd: null, provider: "openai", model: "gpt-x" } } }, ago(3, base));
  l.append({ agent: "opengate", sessionId: "wf", eventType: "WorkflowStepRan", payload: { workflow_id: 1, step: 2, exit_code: 0, lane: "codex", usage: { totalTokens: 800, costUsd: null } } }, ago(2, base));
  l.append({ agent: "opengate", sessionId: "fleet", eventType: "FleetStepAttempt", payload: { step: "a", lane: "claude", attempt: 1, of: 2, outcome: "timeout" } }, ago(2, base));
  l.append({ agent: "opengate", sessionId: "fleet", eventType: "FleetStepAttempt", payload: { step: "a", lane: "claude", attempt: 2, of: 2, outcome: "done" } }, ago(2, base));
  l.append({ agent: "opengate", sessionId: "cli", eventType: "BackupFailed", payload: { reason: "not enough free space" } }, ago(1, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCall", toolName: "ask", payload: { provider: "claude", model: "fake-claude", status: "done", costUsd: 0.004, costBasis: "table" } }, ago(2, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCall", toolName: "ask", payload: { provider: "claude", model: "fake-claude", status: "done", costUsd: null, costBasis: "unknown", reservedUsd: 0.05 } }, ago(2, base));
  l.append({ agent: "claude-code", sessionId: "s1", eventType: "ModelCall", toolName: "ask", payload: { provider: "ollama", model: "qwen", status: "failed", code: "network", costUsd: 0, costBasis: "local" } }, ago(2, base));
}

test("morning counts the window: asks and answers, auto-approvals by kind, gate denials, failed jobs, spend, needless asks", () => {
  const { ledger: l } = fresh();
  night(l);
  const m = morning(l, { hours: 12, now: NOW });
  const { newestDenied, ...counts } = m.approvals;
  assert.deepEqual(counts, { asked: 4, approved: 2, denied: 1, unanswered: 1, auto: { exact: 1, blanket: 2 }, gateDenied: 2, unasked: 1 });
  // Every line a person may want to open carries its receipt id for `opengate why <id>`.
  const typeOf = (id: number | null): string | undefined => (id === null ? undefined : l.getMany([id])[0]?.eventType);
  assert.equal(typeOf(newestDenied), "GateDecision");
  assert.deepEqual(m.jobs.map((j) => [j.kind, typeOf(j.event)]).sort(), [["backup", "BackupFailed"], ["distill", "DistillRun"], ["fleet step (claude)", "FleetStepAttempt"], ["model call (ollama/qwen)", "ModelCall"], ["workflow step (codex)", "WorkflowStepRan"]]);
  const text = renderMorning(m);
  assert.ok(text.includes(`Newest: opengate why ${newestDenied}`));
  assert.ok(text.includes(`1× backup — not enough free space (opengate why ${m.jobs.find((j) => j.kind === "backup")!.event})`));
  assert.deepEqual(m.jobs.map((j) => [j.kind, j.n, j.last]).sort(), [
    ["backup", 1, "not enough free space"],
    ["distill", 1, "the claude CLI timed out"],
    ["fleet step (claude)", 1, "timeout"],
    ["model call (ollama/qwen)", 1, "network"],
    ["workflow step (codex)", 1, "usage limit"],
  ]);
  assert.deepEqual(m.spend.lanes.map((x) => [x.lane, x.runs, x.failed, x.tokens, x.costUsd]), [["distill", 2, 1, null, 0.03], ["codex", 2, 1, 2000, null]]);
  assert.deepEqual(m.spend.models, [
    { model: "claude/fake-claude", calls: 2, failed: 0, costUsd: 0.004, unknownCost: 1 },
    { model: "ollama/qwen", calls: 1, failed: 1, costUsd: 0, unknownCost: 0 },
  ]);
  assert.equal(m.spend.knownUsd, 0.034);
  // the needless list looks a week back: three approved pushes, each within seconds
  assert.deepEqual([m.needless.days, m.needless.total, m.needless.answered], [7, 3, 4]);
  assert.deepEqual(m.needless.top.map(({ event, ...rest }) => rest), [{ call: "Bash: git push origin main", needless: 3, suggestion: "opengate policy allow 'git push origin main' --for 7d" }]);
  assert.equal(typeOf(m.needless.top[0]!.event), "ApprovalRequested");
  assert.ok(text.includes(`[a rule is suggested] (opengate why ${m.needless.top[0]!.event})`));
  assert.deepEqual([m.doctor, m.backup], [null, null], "not run / not looked at unless given");
  assert.equal(morning(l, { hours: 1, now: NOW }).approvals.asked, 0, "the window is honoured");
  l.close();
});

test("doctor !! count and backup age come from what is handed in; no backup and an old backup are both flagged", () => {
  const { home, ledger: l } = fresh();
  l.append({ agent: "x", sessionId: "s", eventType: "UserPromptSubmit", payload: {} });
  const dir = join(home, "backups");
  mkdirSync(dir);
  const none = morning(l, { now: Date.now(), backupDir: dir, checks: [{ name: "hooks wired", ok: true, detail: "" }, { name: "ledger backup", ok: false, detail: "none" }, { name: "policy file readable", ok: false, detail: "bad" }] });
  assert.deepEqual(none.doctor, { failing: 2, names: ["ledger backup", "policy file readable"] });
  assert.deepEqual(none.backup, { at: null, ageHours: null, stale: true });
  assert.match(renderMorning(none), /Doctor: 2 !! — ledger backup, policy file readable/);
  assert.match(renderMorning(none), /Backup: none found !!/);
  const made = makeBackup(join(home, "ledger.db"), dir, { env: {} });
  assert.equal(made.ok, true, made.ok ? "" : made.reason);
  const freshOne = morning(l, { now: Date.now() + 3 * 3_600_000, backupDir: dir, checks: [] });
  assert.deepEqual([freshOne.backup?.stale, Math.round(freshOne.backup?.ageHours ?? -1), freshOne.doctor?.failing], [false, 3, 0]);
  assert.match(renderMorning(freshOne), /Backup: newest is 3 h old\.\nDoctor|Doctor: 0 !!\nBackup: newest is 3 h old\./);
  const old = morning(l, { now: Date.now() + 9 * 86_400_000, backupDir: dir });
  assert.equal(old.backup?.stale, true);
  assert.match(renderMorning(old), /Backup: newest is 9 d old !! \(older than 7 d/);
  l.close();
});

test("one screen: at most 24 lines and under 2500 characters on a busy night; an empty ledger still renders; every string is redacted", () => {
  const { ledger: l } = fresh();
  assert.match(renderMorning(morning(l, { now: NOW })), /Asked: 0 — 0 approved, 0 denied, 0 unanswered\.[\s\S]*Failed jobs: none\.[\s\S]*Spend: no lane or model call ran\./);
  night(l);
  const value = ["s", "k", "-", "a", "n", "t", "-"].join("") + Buffer.from(`morning-${process.pid}-0123456789abcdefgh`).toString("base64url");
  for (let i = 0; i < 12; i++) {
    l.append({ agent: "opengate", sessionId: "wf", eventType: "WorkflowStepRan", payload: { exit_code: 2, lane: `lane${i}`, failure: `died with ${value}`, usage: { totalTokens: 10, costUsd: 0.01 } } }, ago(1));
    ask(l, 2, `Bash: deploy step ${i}`, "approve");
    ask(l, 1.5, `Bash: deploy step ${i}`, "approve");
  }
  const m = morning(l, { now: NOW, checks: Array.from({ length: 9 }, (_, i) => ({ name: `check ${i}`, ok: false, detail: "" })) });
  const text = renderMorning(m);
  assert.ok(text.split("\n").length <= 24, `${text.split("\n").length} lines`);
  assert.ok(text.length < 2500, `${text.length} characters`);
  assert.equal((JSON.stringify(m) + text).includes(value), false);
  assert.match(text, /Doctor: 9 !! — check 0, check 1, check 2, check 3, check 4, …/);
  assert.match(text, /… and \d+ more kind\(s\)/);
  l.close();
});

test("CLI: opengate morning [--json] prints the screen and sends nothing; --send inside a test run is refused before any lookup", () => {
  const { home, ledger: l } = fresh();
  night(l, Date.now());
  const before = l.scanAll().length;
  l.close();
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX_)/i.test(k)) env[k] = v;
  // HOME is the temp dir as well: no real env file can be found from here.
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "morning", ...args], { env: { ...env, OPENGATE_HOME: home, HOME: home, USERPROFILE: home, OPENGATE_NO_UPDATE_CHECK: "1" }, encoding: "utf8" as const, timeout: 120_000 });
  const text = run("--no-doctor");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Morning — last 12 h/);
  assert.match(text.stdout, /Asked: 4 — 2 approved, 1 denied, 1 unanswered\./);
  assert.match(text.stdout, /Passed without asking: 1 by a standing grant, 2 by a blanket \(trust-all\) grant\./);
  assert.match(text.stdout, /Doctor: not run\./);
  assert.match(text.stdout, /Backup: none found !!/);
  const withDoctor = run("--json");
  assert.equal(withDoctor.status, 0, withDoctor.stderr);
  const j = JSON.parse(withDoctor.stdout) as { approvals: { asked: number }; doctor: { failing: number } | null; backup: { stale: boolean } };
  assert.equal(j.approvals.asked, 4);
  assert.ok(j.doctor !== null && j.doctor.failing >= 1, "doctor ran against the temp home, where at least the backup line fails");
  assert.equal(run("--hours", "x").status, 2);
  const send = run("--no-doctor", "--send");
  assert.equal(send.status, 2);
  assert.match(send.stderr, /refused inside a test run — nothing was sent/);
  assert.equal(send.stdout, "");
  const after = new Ledger(join(home, "ledger.db"));
  assert.equal(after.scanAll().filter((e) => e.eventType === "MorningSent").length, 0);
  assert.equal(after.scanAll().length, before, "reading the morning leaves no event");
  after.close();
});
