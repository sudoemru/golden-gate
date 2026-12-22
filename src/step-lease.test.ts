/**
 * #356(2): a workflow step takes a job lease while its lane process runs. Lanes are injected (no real model, no real ssh).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { Ledger } from "./ledger.ts";
import { ReportStore } from "./reports.ts";
import { WorkflowStore } from "./workflow.ts";
import type { Policy } from "./policy.ts";
import { runWorkflow, type RunDeps, type SpawnStepFn } from "./runner.ts";
import { JobLeases } from "./job-lease.ts";
import { claimStepLease, stepJobName } from "./step-lease.ts";
import { fakeBin, rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-steplease-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const bin = mkdtempSync(join(tmpdir(), "og-steplease-bin-"));
  fakeBin(bin, "codex", "process.exit(0);\n");
  const policy: Policy = { version: 1, default: "allow", rules: [], lanes: { codex: ["codex"] } };
  return {
    dir, ledger, bin, policy, store: new WorkflowStore(ledger), reports: new ReportStore(ledger),
    deps(spawnStep: SpawnStepFn): RunDeps {
      return { ledger, store: this.store, reports: this.reports, policy, home: dir, reportsHome: dir, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` }, cwd: dir, spawnStep };
    },
    cleanup: () => { ledger.close(); rmTree(dir); rmTree(bin); },
  };
}
const ok: SpawnStepFn = async () => ({ exitCode: 0, output: "fine" });
const types = (l: Ledger, type: string) => l.scanAll().filter((e) => e.eventType === type);

test("a step claims its job lease for the run and releases it with the outcome; the step receipt carries the fence", async () => {
  const f = fixture();
  try {
    const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "a", lane: "codex" }, { kind: "research", title: "b", lane: "codex" }] });
    const during: Array<string | null> = [];
    const r = await runWorkflow(f.deps(async (_argv, _input, _env, wfId, idx) => { during.push(new JobLeases(f.ledger).list().find((l) => l.job === stepJobName(wfId, idx))?.state ?? null); return { exitCode: 0, output: "fine" }; }), wf.id);
    assert.equal(r.ok, true);
    assert.equal(r.ran, 2);
    assert.deepEqual(during, ["held", "held"], "the lease is held while each lane process runs");
    const claims = types(f.ledger, "JobLeaseClaimed"), releases = types(f.ledger, "JobLeaseReleased");
    assert.equal(claims.length, 2);
    assert.equal(releases.length, 2);
    assert.ok(releases.every((e) => JSON.parse(e.payload!).outcome === "done"));
    const ran = types(f.ledger, "WorkflowStepRan").map((e) => JSON.parse(e.payload!).evidence.lease);
    assert.deepEqual(ran.map((l: { generation: number }) => l.generation), [1, 1]);
    assert.ok(new JobLeases(f.ledger).list().every((l) => l.state === "released"));
  } finally { f.cleanup(); }
});

test("a step another worker holds is left alone: not started, not closed, not abandoned; the rest of the run goes on", async () => {
  const f = fixture();
  try {
    const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "a", lane: "codex" }, { kind: "research", title: "b", lane: "codex" }] });
    const other = new JobLeases(f.ledger).claim({ job: stepJobName(wf.id, 1), owner: "runner:other", ttlMs: 60_000 });
    assert.equal(other.ok, true);
    let calls = 0;
    const r = await runWorkflow(f.deps(async () => { calls++; return { exitCode: 0, output: "fine" }; }), wf.id);
    assert.equal(calls, 1, "only the free step ran");
    assert.equal(r.ran, 1);
    assert.match(r.summary, /1\. left alone — .*runner:other/);
    const after = f.store.get(wf.id)!;
    assert.equal(after.steps.find((s) => s.idx === 1)!.status, "pending");
    assert.equal(after.steps.find((s) => s.idx === 2)!.status, "done");
    assert.equal(types(f.ledger, "WorkflowStepAbandoned").length, 0);
    assert.equal(types(f.ledger, "JobLeaseRefused").length, 1);
  } finally { f.cleanup(); }
});

test("two runners racing for one step: exactly one starts it", async () => {
  const f = fixture();
  try {
    const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "a", lane: "codex" }] });
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const slow: SpawnStepFn = async () => { calls++; await gate; return { exitCode: 0, output: "fine" }; };
    const first = runWorkflow(f.deps(slow), wf.id);
    await new Promise((r) => setTimeout(r, 100));
    const second = await runWorkflow(f.deps(ok), wf.id);
    assert.equal(second.ran, 0, "the second runner did not start the step");
    release();
    const a = await first;
    assert.equal(a.ran, 1);
    assert.equal(calls, 1);
  } finally { f.cleanup(); }
});

test("a failed step releases with 'failed'; a throwing lane still releases", async () => {
  const f = fixture();
  try {
    const wf = f.store.start({ name: "w", sessionId: "s1", steps: [{ kind: "research", title: "a", lane: "codex" }] });
    await runWorkflow(f.deps(async () => ({ exitCode: 1, output: "boom" })), wf.id);
    assert.equal(JSON.parse(types(f.ledger, "JobLeaseReleased")[0]!.payload!).outcome, "failed");
    const wf2 = f.store.start({ name: "w2", sessionId: "s1", steps: [{ kind: "research", title: "a", lane: "codex" }] });
    await assert.rejects(runWorkflow(f.deps(async () => { throw new Error("spawn exploded"); }), wf2.id));
    assert.ok(new JobLeases(f.ledger).list().every((l) => l.state === "released"), "no lease is left held");
  } finally { f.cleanup(); }
});

test("claimStepLease: the heartbeat extends the lease, a lease table that cannot be used never stops a step", async () => {
  const f = fixture();
  try {
    const c = await claimStepLease(f.ledger, { workflowId: 9, step: 1, sessionId: "s", beatMs: 20, ttlMs: 1_000 });
    assert.equal(c.ok, true);
    if (!c.ok) return;
    const before = new JobLeases(f.ledger).list()[0]!.expiresAt;
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(new JobLeases(f.ledger).list()[0]!.expiresAt > before, "heartbeat moved the expiry");
    c.lease.release("done");
    assert.equal(new JobLeases(f.ledger).list()[0]!.state, "released");
    // fail-open: a ledger whose lease table cannot be opened
    const broken = { database: { exec() { throw new Error("no table"); } } } as unknown as Ledger;
    const open = await claimStepLease(broken, { workflowId: 9, step: 2, sessionId: "s" });
    assert.equal(open.ok, true);
    if (open.ok) { assert.equal(open.lease.generation, null); open.lease.release("done"); }
  } finally { f.cleanup(); }
});

test("a holder that was a runner on this machine and is dead is waited out (one TTL), a live one is not", async () => {
  const f = fixture();
  try {
    const host = hostname().replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60);
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!; // exited: its pid is gone
    const leases = new JobLeases(f.ledger);
    assert.equal(leases.claim({ job: stepJobName(5, 1), owner: `runner:${host}:${dead}`, ttlMs: 1_200 }).ok, true);
    const t0 = Date.now();
    const c = await claimStepLease(f.ledger, { workflowId: 5, step: 1, sessionId: "s", ttlMs: 1_200 });
    assert.equal(c.ok, true, "claimed once the dead holder's lease expired");
    assert.ok(Date.now() - t0 >= 900, `waited for the expiry (${Date.now() - t0} ms)`);
    if (c.ok) c.lease.release("done");

    assert.equal(leases.claim({ job: stepJobName(5, 2), owner: `runner:${host}:${process.pid}`, ttlMs: 60_000 }).ok, true);
    const t1 = Date.now();
    const live = await claimStepLease(f.ledger, { workflowId: 5, step: 2, sessionId: "s", ttlMs: 1_200 });
    assert.equal(live.ok, false, "a live holder keeps the step");
    assert.ok(Date.now() - t1 < 500, "and the refusal is immediate");

    assert.equal(leases.claim({ job: stepJobName(5, 3), owner: `runner:other-host:${dead}`, ttlMs: 60_000 }).ok, true);
    assert.equal((await claimStepLease(f.ledger, { workflowId: 5, step: 3, sessionId: "s", ttlMs: 1_200 })).ok, false, "another machine's pid says nothing");
  } finally { f.cleanup(); }
});
