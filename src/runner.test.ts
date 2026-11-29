import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { ReportStore } from "./reports.ts";
import { WorkflowStore, renderWorkflowWhy, closeAudit } from "./workflow.ts";
import type { Policy } from "./policy.ts";
import { laneIsGated, laneUsage, readOnlyArgv, resolveLane, runWorkflow, type RunDeps } from "./runner.ts";
import { fakeBin, rmTree } from "./fs.testkit.ts";
import { delimiter } from "node:path";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  return {
    dir, ledger,
    store: new WorkflowStore(ledger),
    reports: new ReportStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

/** A node "lane" script: echoes env + stdin into a marker file, then exits
 * with $OG_TEST_EXIT (default 0). Placed on its own PATH directory. */
function fakeLane(binDir: string, name: string, markerDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const marker = path.join(${JSON.stringify(markerDir)}, \`\${process.env.OPENGATE_WORKFLOW}-\${process.env.OPENGATE_STEP}.json\`);
  fs.writeFileSync(marker, JSON.stringify({ wf: process.env.OPENGATE_WORKFLOW, step: process.env.OPENGATE_STEP, input }));
  process.stdout.write("ran step " + process.env.OPENGATE_STEP + ": " + input);
  process.exit(process.env.OG_TEST_EXIT ? Number(process.env.OG_TEST_EXIT) : 0);
});
`;
  fakeBin(binDir, name, script);
}

function envWithPath(binDir: string, extra: Record<string, string> = {}): Record<string, string | undefined> {
  return { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`, ...extra };
}

// ── resolveLane ──────────────────────────────────────────────────────────────

test("resolveLane refuses an unconfigured lane, and manual always refuses", () => {
  const policy: Policy = { version: 1, default: "allow", rules: [] };
  assert.equal(resolveLane(policy, "codex", { PATH: "" }).ok, false);
  assert.equal(resolveLane(policy, "manual", { PATH: "" }).ok, false);
});

test("resolveLane refuses a lane whose binary is not on PATH, and accepts one that is", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-lane-"));
  fakeLane(dir, "codex", dir);
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex", "exec"] } };
  const missing = resolveLane(policy, "codex", { PATH: "/nonexistent-og-dir" });
  assert.equal(missing.ok, false);
  const found = resolveLane(policy, "codex", envWithPath(dir));
  assert.equal(found.ok, true);
  if (found.ok) assert.deepEqual(found.argv, ["codex", "exec"]);
  rmTree(dir);
});

test("a lane explicitly set to null in policy.lanes never runs", () => {
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { omp: null } };
  assert.equal(resolveLane(policy, "omp", process.env).ok, false);
});

// ── laneIsGated ──────────────────────────────────────────────────────────────

test("codex/claude are ungated when their config is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-gate-"));
  assert.equal(laneIsGated("codex", dir).gated, false);
  assert.equal(laneIsGated("claude", dir).gated, false);
  rmTree(dir);
});

test("omp has no known harness adapter, so it is always ungated", () => {
  assert.equal(laneIsGated("omp").gated, false);
});

test("codex is gated once its hooks.json wires our gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-gate-"));
  mkdirSync(join(dir, ".codex"), { recursive: true });
  writeFileSync(
    join(dir, ".codex", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "/usr/bin/node /x/opengate/cli.js gate" }] }] } }),
  );
  assert.equal(laneIsGated("codex", dir).gated, true);
  rmTree(dir);
});

// ── runWorkflow: a real run ──────────────────────────────────────────────────

test("three steps run through a fake lane, each report lands on disk and the workflow finishes done", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({
    name: "three", sessionId: "s1",
    steps: [
      { kind: "research", title: "look around", lane: "codex" },
      { kind: "diagnose", title: "find the bug", lane: "codex" },
      { kind: "prepare", title: "write the fix plan", lane: "codex" },
    ],
  });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir), cwd: f.dir };

  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, true);
  assert.equal(result.ran, 3);
  assert.equal(result.workflow!.status, "done");

  for (let idx = 1; idx <= 3; idx++) {
    const reportPath = join(f.dir, "reports", `workflow-${wf.id}`, `step-${idx}.md`);
    assert.ok(existsSync(reportPath), `missing report for step ${idx}`);
    const body = readFileSync(reportPath, "utf8");
    assert.match(body, new RegExp(`ran step ${idx}`));
    const step = f.store.get(wf.id)!.steps[idx - 1]!;
    assert.equal(step.status, "done");
    assert.equal(step.reportPath, reportPath);
  }

  const ranEvents = f.ledger.scanAll().filter((e) => e.eventType === "WorkflowStepRan");
  assert.equal(ranEvents.length, 3);
  for (const e of ranEvents) {
    const p = JSON.parse(e.payload!) as { summary: string; report_path: string; lane: string | null; usage: unknown };
    assert.ok(p.summary.length <= 200);
    assert.ok(p.report_path.endsWith(".md"));
    // The fake lane printed no usage: the receipt says so with null, it does not invent a number.
    assert.ok("lane" in p && "usage" in p);
    assert.equal(p.usage, null);
  }

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

test("a change step is skipped without --allow-writes, and the run continues past it", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({
    name: "w", sessionId: "s1",
    steps: [
      { kind: "change", title: "edit a file", lane: "codex" },
      { kind: "research", title: "look", lane: "codex" },
    ],
  });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir), cwd: f.dir };

  const result = await runWorkflow(deps, wf.id);
  const got = f.store.get(wf.id)!;
  assert.equal(got.steps[0]!.status, "abandoned");
  assert.equal(got.steps[1]!.status, "done", "the run must not stop just because one step was skipped");
  assert.equal(result.skipped, 1);
  assert.match(result.summary, /writes not allowed/);

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

test("--allow-writes still refuses a change step whose lane is not gated", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "change", title: "edit", lane: "codex" }] });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  // f.dir has no .codex/hooks.json at all: codex is not gated here.
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir), cwd: f.dir };

  const result = await runWorkflow(deps, wf.id, { allowWrites: true });
  assert.equal(f.store.get(wf.id)!.steps[0]!.status, "abandoned");
  assert.match(result.summary, /ungated lane/);

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

test("a manual step (or one with no lane) stays pending, and later steps still run", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({
    name: "w", sessionId: "s1",
    steps: [{ kind: "prepare", title: "human call", lane: "manual" }, { kind: "research", title: "look", lane: "codex" }],
  });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir), cwd: f.dir };

  const result = await runWorkflow(deps, wf.id);
  const got = f.store.get(wf.id)!;
  assert.equal(got.steps[0]!.status, "pending");
  assert.equal(got.steps[1]!.status, "done");
  assert.equal(got.status, "running", "a workflow with a manual step still open cannot be done");
  assert.match(result.summary, /manual.*yours/);

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

// ── quota guard ──────────────────────────────────────────────────────────────

test("a budget rule from the ledger's own counters stops the run before it starts", async () => {
  const f = fixture();
  f.ledger.append({ agent: "test", sessionId: "s1", eventType: "PostToolUse", cwd: null });
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const policy: Policy = {
    version: 1, default: "allow", rules: [{ tool: "*", when: { calls_today: ">0" }, action: "deny", reason: "too much today" }],
    lanes: { codex: ["codex"] },
  };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir };
  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, false);
  assert.match(result.summary, /budget/);
  assert.equal(f.store.get(wf.id)!.status, "running", "never started: the pre-existing pending/running state is untouched");
  f.cleanup();
});

test("an over-ceiling quotaCommand stops the run before it starts", async () => {
  const f = fixture();
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] }, quotaCommand: ["kota", "--json"] };
  const deps: RunDeps = {
    ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir,
    quotaRunner: () => ({ ok: true, stdout: JSON.stringify({ percent: 85 }) }),
  };
  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, false);
  assert.match(result.summary, /quota/);
  f.cleanup();
});

test("the quota guard trips mid-run: the workflow stops, resumable, and finishes on the next call", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({
    name: "w", sessionId: "s1",
    steps: [{ kind: "research", title: "one", lane: "codex" }, { kind: "research", title: "two", lane: "codex" }],
  });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] }, quotaCommand: ["kota"] };
  // Checked before the run starts AND before every batch (including the
  // first) — so step one sees two low readings before step two's check goes
  // over the ceiling.
  let calls = 0;
  const quotaRunner = () => { calls++; return { ok: true, stdout: JSON.stringify({ percent: calls <= 2 ? 10 : 90 }) }; };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir), cwd: f.dir, quotaRunner };

  const first = await runWorkflow(deps, wf.id);
  assert.equal(first.ok, false);
  assert.equal(f.store.get(wf.id)!.status, "stopped");
  assert.equal(f.store.get(wf.id)!.steps[0]!.status, "done", "the first step still completed before the guard tripped");
  assert.equal(f.store.get(wf.id)!.steps[1]!.status, "pending");

  const second = await runWorkflow({ ...deps, quotaRunner: () => ({ ok: true, stdout: JSON.stringify({ percent: 10 }) }) }, wf.id);
  assert.equal(second.ok, true);
  assert.equal(f.store.get(wf.id)!.status, "done");

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

// ── nonzero exit ─────────────────────────────────────────────────────────────

test("a step whose lane exits non-zero is abandoned with its reason and stops the workflow; retry reopens it", async () => {
  const f = fixture();
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-marker-"));
  fakeLane(binDir, "codex", markerDir);
  const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "boom", lane: "codex" }] });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir, env: envWithPath(binDir, { OG_TEST_EXIT: "1" }), cwd: f.dir };

  const result = await runWorkflow(deps, wf.id);
  assert.equal(result.ok, false);
  assert.equal(f.store.get(wf.id)!.status, "stopped", "a failed last step leaves the workflow stopped, not done");
  const step = f.store.get(wf.id)!.steps[0]!;
  assert.equal(step.status, "abandoned");
  const why = renderWorkflowWhy(f.store.get(wf.id)!, f.ledger.scanAll());
  assert.match(why, /reason: exit 1 — report /);
  assert.match(why, /1\/1 closed step\(s\) carry evidence or a reason/);

  // The operator fixes the cause and retries: the step reopens and runs again.
  assert.equal(f.store.reopen(wf.id, 1), true);
  const again = await runWorkflow({ ...deps, env: envWithPath(binDir) }, wf.id);
  assert.equal(again.ok, true);
  assert.equal(f.store.get(wf.id)!.steps[0]!.status, "done");
  assert.equal(f.store.get(wf.id)!.status, "done");

  f.cleanup();
  rmTree(binDir);
  rmTree(markerDir);
});

// ── --dry-run ────────────────────────────────────────────────────────────────

test("--dry-run prints the plan and touches nothing", async () => {
  const f = fixture();
  const wf = f.store.start({
    name: "w", sessionId: "s1",
    steps: [{ kind: "change", title: "edit", lane: "codex" }, { kind: "prepare", title: "human", lane: "manual" }],
  });
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: {} };
  const deps: RunDeps = { ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir };

  const before = f.ledger.scanAll().length;
  const result = await runWorkflow(deps, wf.id, { dryRun: true });
  assert.equal(f.ledger.scanAll().length, before, "dry-run must not write to the ledger");
  assert.equal(f.store.get(wf.id)!.status, "running");
  assert.equal(f.store.get(wf.id)!.steps.every((s) => s.status === "pending"), true);
  assert.match(result.summary, /would be abandoned/);
  assert.match(result.summary, /would stay pending/);

  f.cleanup();
});

// ── CLI ──────────────────────────────────────────────────────────────────────

// `workflow start`'s CLI syntax (`--step "<kind>:<title>"`) has no way to name
// a lane, so these two build the workflow directly through WorkflowStore —
// at the same ledger.db path the CLI would open (OPENGATE_HOME/ledger.db) —
// and only invoke the CLI for `todo --run` itself.

test("todo --run --dry-run prints the plan and never touches the workflow (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-cli-"));
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } }));
  const seed = new Ledger(join(dir, "ledger.db"));
  new WorkflowStore(seed).start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look", lane: "codex" }] });
  seed.close();

  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "todo", "--run", "1", "--dry-run"], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir, PATH: "/nonexistent-og-dir" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /would be abandoned|would run/);

  const status = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "workflow", "status", "1"], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir },
  });
  assert.match(status.stdout, /pending/);
  rmTree(dir);
});

test("todo --run --allow-writes actually runs a step through a fake lane on PATH (CLI)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-runner-cli-"));
  const binDir = mkdtempSync(join(tmpdir(), "og-runner-cli-bin-"));
  const markerDir = mkdtempSync(join(tmpdir(), "og-runner-cli-marker-"));
  fakeLane(binDir, "codex", markerDir);
  writeFileSync(join(dir, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } }));
  const seed = new Ledger(join(dir, "ledger.db"));
  new WorkflowStore(seed).start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "look around", lane: "codex" }] });
  seed.close();

  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "todo", "--run", "1"], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir, HOME: dir, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /done/);
  assert.ok(existsSync(join(dir, "reports", "workflow-1", "step-1.md")));

  rmTree(dir);
  rmTree(binDir);
  rmTree(markerDir);
});

test("runWorkflow on an unknown id reports that, not a throw", async () => {
  const f = fixture();
  const policy: Policy = { version: 1, default: "allow", rules: [] };
  const result = await runWorkflow({ ledger: f.ledger, store: f.store, reports: f.reports, policy, home: f.dir, reportsHome: f.dir }, 999999);
  assert.equal(result.ok, false);
  assert.match(result.summary, /does not exist/);
  f.cleanup();
});

// ── role lock: non-change steps run the lane read-only ───────────────────────

test("readOnlyArgv: a codex research step is forced to a read-only sandbox", () => {
  const argv = ["codex", "exec", "--skip-git-repo-check"];
  assert.deepEqual(readOnlyArgv("codex", "research", argv), ["codex", "exec", "--skip-git-repo-check", "--sandbox", "read-only"]);
});

test("readOnlyArgv: a change step is left exactly as configured — the worker writes", () => {
  const argv = ["codex", "exec", "--sandbox", "workspace-write"];
  assert.deepEqual(readOnlyArgv("codex", "change", argv), argv);
});

test("readOnlyArgv: write-enabling flags are stripped from a read-only step, no double --sandbox", () => {
  const argv = ["codex", "exec", "--sandbox", "workspace-write", "--approve-for-me"];
  const out = readOnlyArgv("codex", "prepare", argv);
  assert.deepEqual(out, ["codex", "exec", "--sandbox", "read-only"]);
  assert.equal(out.filter((a) => a === "--sandbox").length, 1);
});

test("readOnlyArgv: an already-read-only codex argv is untouched", () => {
  const argv = ["codex", "exec", "--sandbox", "read-only"];
  assert.deepEqual(readOnlyArgv("codex", "diagnose", argv), argv);
});

test("readOnlyArgv: a lane whose read-only flag we have not verified is left unchanged", () => {
  const argv = ["claude", "-p"];
  assert.deepEqual(readOnlyArgv("claude", "research", argv), argv);
  assert.deepEqual(readOnlyArgv("omp", "research", ["omp", "-p"]), ["omp", "-p"]);
});

// ── lane usage: parsed from the formats each lane really prints (measured 24.09) ──

test("codex exec: model/provider from the header, total tokens from the 'tokens used' footer, no cost", () => {
  const out = "OpenAI Codex v0.147.0\n--------\nworkdir: /w\nmodel: gpt-5.6-sol\nprovider: openai\napproval: never\n\ndid the thing\n\ntokens used\n18.225\n";
  assert.deepEqual(laneUsage("codex", out), { provider: "openai", model: "gpt-5.6-sol", inputTokens: null, outputTokens: null, totalTokens: 18225, costUsd: null });
});

test("omp --mode json: the last message_end carries provider, model and usage", () => {
  const out = [
    JSON.stringify({ type: "session", id: "x" }),
    JSON.stringify({ type: "message_end", provider: "openai", model: "gpt-5.6-luna", usage: { input: 30120, output: 410, cacheRead: 0, cost: 0.0123 } }),
    "plain text after",
  ].join("\n");
  assert.deepEqual(laneUsage("omp", out), { provider: "openai", model: "gpt-5.6-luna", inputTokens: 30120, outputTokens: 410, totalTokens: 30530, costUsd: 0.0123 });
});

test("claude -p --output-format json: total_cost_usd and usage", () => {
  const out = JSON.stringify({ type: "result", total_cost_usd: 0.021, usage: { input_tokens: 1200, output_tokens: 80 } });
  assert.deepEqual(laneUsage("claude", out), { provider: "anthropic", model: null, inputTokens: 1200, outputTokens: 80, totalTokens: 1280, costUsd: 0.021 });
});

test("a lane that printed no usage, or an unknown lane, yields null — never a guessed number", () => {
  assert.equal(laneUsage("codex", "just some output"), null);
  assert.equal(laneUsage("omp", "not json at all"), null);
  assert.equal(laneUsage("claude", "{not json"), null);
  assert.equal(laneUsage("manual", "tokens used\n5"), null);
});

test("fake lanes stay CommonJS even when TMPDIR sits under a type:module package (regression)", () => {
  const esmRoot = mkdtempSync(join(tmpdir(), "og-esm-root-"));
  writeFileSync(join(esmRoot, "package.json"), '{"type":"module"}');
  const binDir = join(esmRoot, "bin");
  fakeLane(binDir, "codex", esmRoot);
  if (process.platform === "win32") return;
  const r = spawnSync(join(binDir, "codex"), [], { input: "hi", encoding: "utf8", env: { ...process.env, OPENGATE_WORKFLOW: "w", OPENGATE_STEP: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ran step 1: hi/);
  rmTree(esmRoot);
});
