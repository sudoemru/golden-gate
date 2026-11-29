/**
 * Adversarial battery for the runner's quota probe (src/runner.ts, the guard
 * around `evaluateQuotaProbe`/`guardCheck`). The cases come from how other
 * quota limiters fail: stale data, multi-account mixing, a 429 misread as a real number, a
 * broken last line. Every case that cannot be trusted must come back
 * `unknown` — never a guessed percent — and by default `unknown` BLOCKS a run
 * (see docs/plans/notes/quota.md for the behaviour-change note).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { ReportStore } from "./reports.ts";
import { WorkflowStore } from "./workflow.ts";
import type { Policy } from "./policy.ts";
import { evaluateQuotaProbe, runWorkflow, type RunDeps } from "./runner.ts";
import { fakeBin, rmTree } from "./fs.testkit.ts";
import { delimiter } from "node:path";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-quota-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return {
    dir, ledger,
    store: new WorkflowStore(ledger),
    reports: new ReportStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const basePolicy = (extra: Partial<Policy> = {}): Policy => ({ version: 1, default: "allow", rules: [], ...extra });

const NOW = Date.parse("2026-09-26T12:00:00Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

// ── evaluateQuotaProbe: unit-level adversarial cases ────────────────────────

test("quota: invalid JSON is unknown, not zero and not a crash", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: "not json at all" }, basePolicy());
  assert.equal(v.status, "unknown");
});

test("quota: 429/rate-limit text is unknown, never read as a real percent (full or empty)", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: "429 Too Many Requests\nRetry-After: 30\n" }, basePolicy());
  assert.equal(v.status, "unknown");
});

test("quota: a probe that exits non-zero (or times out) is unknown", () => {
  // `QuotaRunner` reports a timeout or non-zero exit as ok:false — the runner
  // never sees a distinction, and evaluateQuotaProbe must not guess either way.
  const v = evaluateQuotaProbe({ ok: false, stdout: "" }, basePolicy());
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /timed out or exited non-zero/);
});

test("quota: legacy percent still works — a plain number is trusted and range-checked", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ percent: 42 }) }, basePolicy());
  assert.deepEqual(v, { status: "ok", percent: 42, windowName: null, account: null, ageMs: null });
});

test("quota: legacy percent above 100 is unknown, not clamped", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ percent: 140 }) }, basePolicy());
  assert.equal(v.status, "unknown");
});

test("quota: legacy percent below zero is unknown", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ percent: -5 }) }, basePolicy());
  assert.equal(v.status, "unknown");
});

test("quota: a non-numeric percent (string, null, missing) is unknown", () => {
  assert.equal(evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ percent: "high" }) }, basePolicy()).status, "unknown");
  assert.equal(evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ percent: null }) }, basePolicy()).status, "unknown");
  assert.equal(evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({}) }, basePolicy()).status, "unknown");
});

test("quota: richer windows shape — the binding value is the fullest VALID window", () => {
  const stdout = JSON.stringify({
    account: "work",
    windows: [
      { name: "5h", usedPercent: 40, measuredAt: iso(-60_000) },
      { name: "week", usedPercent: 91, measuredAt: iso(-120_000) },
    ],
  });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.deepEqual(v, { status: "ok", percent: 91, windowName: "week", account: "work", ageMs: null });
});

test("quota: an empty windows array is unknown", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: JSON.stringify({ windows: [] }) }, basePolicy(), { now: NOW });
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /empty/);
});

test("quota: a window's measuredAt in the future is dropped, not trusted", () => {
  const stdout = JSON.stringify({ windows: [{ name: "5h", usedPercent: 95, measuredAt: iso(+60_000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /future/);
});

test("quota: stale data — measuredAt older than the default 6h ceiling is dropped", () => {
  const stdout = JSON.stringify({ windows: [{ name: "5h", usedPercent: 95, measuredAt: iso(-7 * 60 * 60 * 1000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /old/);
});

test("quota: measuredAt old even though the probe just ran (stale reading, fresh invocation) is still dropped", () => {
  // The probe ran THIS SECOND (no timeout, ok:true, output freshly produced) —
  // but the reading it reports inside the JSON is 10 hours old. Recency of the
  // invocation is not evidence of recency of the DATA; only measuredAt counts.
  const staleMeasuredAt = iso(-10 * 60 * 60 * 1000);
  const v = evaluateQuotaProbe(
    { ok: true, stdout: JSON.stringify({ windows: [{ name: "5h", usedPercent: 99, measuredAt: staleMeasuredAt }] }) },
    basePolicy(),
    { now: NOW },
  );
  assert.equal(v.status, "unknown");
});

test("quota: a configurable max age changes the ceiling", () => {
  const stdout = JSON.stringify({ windows: [{ name: "5h", usedPercent: 50, measuredAt: iso(-2 * 60 * 60 * 1000) }] });
  const strict = evaluateQuotaProbe({ ok: true, stdout }, basePolicy({ quotaMaxAgeMs: 60 * 60 * 1000 }), { now: NOW });
  assert.equal(strict.status, "unknown", "2h old is stale under a 1h max age");
  const lenient = evaluateQuotaProbe({ ok: true, stdout }, basePolicy({ quotaMaxAgeMs: 3 * 60 * 60 * 1000 }), { now: NOW });
  assert.equal(lenient.status, "ok", "2h old is fine under a 3h max age");
});

test("quota: a window whose resetsAt already passed is dropped — the period is over, the number is meaningless", () => {
  const stdout = JSON.stringify({ windows: [{ name: "5h", usedPercent: 95, measuredAt: iso(-60_000), resetsAt: iso(-1000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /resetsAt already passed/);
});

test("quota: a window with a future resetsAt is fine", () => {
  const stdout = JSON.stringify({ windows: [{ name: "5h", usedPercent: 60, measuredAt: iso(-60_000), resetsAt: iso(+60 * 60 * 1000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.equal(v.status, "ok");
});

test("quota: an invalid window is dropped but a valid sibling still binds", () => {
  const stdout = JSON.stringify({
    windows: [
      { name: "bad-percent", usedPercent: 500, measuredAt: iso(-60_000) },
      { name: "bad-age", usedPercent: 99, measuredAt: iso(-7 * 60 * 60 * 1000) },
      { name: "good", usedPercent: 33, measuredAt: iso(-60_000) },
    ],
  });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.deepEqual(v, { status: "ok", percent: 33, windowName: "good", account: null, ageMs: null });
});

test("quota: multi-account mixing — the wrong account's window must never be read", () => {
  // Two accounts' windows landed in one response (a probe bug, or a script
  // that queries several accounts at once). The configured account is
  // 'work'; 'personal' shows 99% but must never bind, even though it is the
  // higher/scarier number — binding to it would be reading someone else's quota.
  const stdout = JSON.stringify({
    windows: [
      { name: "5h", usedPercent: 20, measuredAt: iso(-60_000), account: "work" },
      { name: "5h", usedPercent: 99, measuredAt: iso(-60_000), account: "personal" },
    ],
  });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy({ quotaAccount: "work" }), { now: NOW });
  assert.deepEqual(v, { status: "ok", percent: 20, windowName: "5h", account: "work", ageMs: null });
});

test("quota: multi-account mixing at the top level — a mismatched account is unknown outright", () => {
  const stdout = JSON.stringify({ account: "personal", windows: [{ name: "5h", usedPercent: 10, measuredAt: iso(-60_000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy({ quotaAccount: "work" }), { now: NOW });
  assert.equal(v.status, "unknown");
  if (v.status === "unknown") assert.match(v.reason, /wrong account/);
});

test("quota: legacy shape also refuses a mismatched account", () => {
  const v = evaluateQuotaProbe(
    { ok: true, stdout: JSON.stringify({ percent: 10, account: "personal" }) },
    basePolicy({ quotaAccount: "work" }),
    { now: NOW },
  );
  assert.equal(v.status, "unknown");
});

test("quota: no quotaAccount configured — the first/only account reported is used as before", () => {
  const stdout = JSON.stringify({ account: "personal", windows: [{ name: "5h", usedPercent: 77, measuredAt: iso(-60_000) }] });
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.deepEqual(v, { status: "ok", percent: 77, windowName: "5h", account: "personal", ageMs: null });
});

test("quota: a broken last line does not crash — the last COMPLETE line is used", () => {
  const good = JSON.stringify({ windows: [{ name: "5h", usedPercent: 55, measuredAt: iso(-60_000) }] });
  const stdout = `${good}\n{"windows":[{"name":"week","usedPer`; // truncated mid-write
  const v = evaluateQuotaProbe({ ok: true, stdout }, basePolicy(), { now: NOW });
  assert.deepEqual(v, { status: "ok", percent: 55, windowName: "5h", account: null, ageMs: null });
});

test("quota: a completely broken probe output (only a torn line) is unknown, not a throw", () => {
  const v = evaluateQuotaProbe({ ok: true, stdout: '{"windows":[{"name":"week","usedPer' }, basePolicy(), { now: NOW });
  assert.equal(v.status, "unknown");
});

// ── quotaUnknown policy: block (new default) vs allow (old behaviour) ──────

test("quota: unknown BLOCKS a run by default — this is the documented behaviour change", async () => {
  const f = fixture();
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const policy = basePolicy({ lanes: { codex: ["codex"] }, quotaCommand: ["quota-probe"] });
  const deps: RunDeps = {
    ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir,
    quotaRunner: () => ({ ok: true, stdout: "garbage, not json" }),
  };
  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, false);
  assert.match(result.summary, /quota unknown/);
  f.cleanup();
});

test("quota: quotaUnknown:'allow' opts back into the old fail-open behaviour, explicitly", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-quota-bin-"));
  const { mkdirSync, writeFileSync, chmodSync } = await import("node:fs");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "codex");
  fakeBin(binDir, "codex", "process.stdout.write('done');\n");

  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const policy = basePolicy({ lanes: { codex: ["codex"] }, quotaCommand: ["quota-probe"], quotaUnknown: "allow" });
  const deps: RunDeps = {
    ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir,
    env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` }, cwd: f.dir,
    quotaRunner: () => ({ ok: true, stdout: "garbage, not json" }),
  };
  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, true, result.summary);
  rmTree(binDir);
  f.cleanup();
});

// ── QuotaChecked receipt: safe metadata only, never the raw probe output ───

test("quota: a QuotaChecked receipt is written with only safe metadata, never the raw probe stdout", async () => {
  const f = fixture();
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const canary = "canary-4f7c1e9b-marker";
  const brokenOutput = `probe crashed mid-write, partial dump follows: ${canary}`;
  const policy = basePolicy({ lanes: { codex: ["codex"] }, quotaCommand: ["quota-probe"] });
  const deps: RunDeps = {
    ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir,
    quotaRunner: () => ({ ok: true, stdout: brokenOutput }),
  };
  await runWorkflow(deps, wf.id);

  const events = f.ledger.scanAll().filter((e) => e.eventType === "QuotaChecked");
  assert.equal(events.length, 1);
  const raw = events[0]!.payload ?? "";
  assert.ok(!raw.includes(canary), "the raw probe stdout must never reach the ledger");
  const payload = JSON.parse(raw) as Record<string, unknown>;
  assert.equal(payload.verdict, "unknown");
  assert.equal(payload.blocked, true);
  assert.ok(typeof payload.reason === "string");
  f.cleanup();
});

test("quota: a QuotaChecked receipt on a trusted reading records the binding window, percent and ceiling", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-quota-bin2-"));
  const { mkdirSync, writeFileSync, chmodSync } = await import("node:fs");
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, "codex");
  fakeBin(binDir, "codex", "process.stdout.write('done');\n");

  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const policy = basePolicy({ lanes: { codex: ["codex"] }, quotaCommand: ["quota-probe"] });
  const stdout = JSON.stringify({ account: "work", windows: [{ name: "5h", usedPercent: 12, measuredAt: new Date().toISOString() }] });
  const deps: RunDeps = {
    ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir,
    env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` }, cwd: f.dir,
    quotaRunner: () => ({ ok: true, stdout }),
  };
  await runWorkflow(deps, wf.id);

  // Guarded twice — once before the run starts, once again before the (only)
  // step, both with the same trusted reading (constraint 2: "before a run
  // starts and again between every step").
  const events = f.ledger.scanAll().filter((e) => e.eventType === "QuotaChecked");
  assert.equal(events.length, 2);
  for (const e of events) {
    const payload = JSON.parse(e.payload ?? "{}") as Record<string, unknown>;
    assert.equal(payload.verdict, "ok");
    assert.equal(payload.window, "5h");
    assert.equal(payload.account, "work");
    assert.equal(payload.percent, 12);
    assert.equal(payload.ceiling, 80);
    assert.equal(payload.blocked, false);
  }

  rmTree(binDir);
  f.cleanup();
});
