/**
 * Job leases (job-lease.ts) and separation of duties (duties.ts): one owner at a time, takeover only after expiry,
 * races between real processes, and the three names on leases and approval receipts. Temp ledgers only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { JobLeases, renderJobLeases } from "./job-lease.ts";
import { cmdJob } from "./job-lease-cmd.ts";
import { approvalDuties, dutyRecord, dutyViolation, separation } from "./duties.ts";
import { recordDecision } from "./approval-state.ts";
import { rmTree } from "./fs.testkit.ts";

const WORKER = fileURLToPath(new URL("./job-lease-race.testkit.ts", import.meta.url));
const T0 = Date.parse("2026-12-18T09:00:00Z");
const MIN = 60_000;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-joblease-"));
  const dbPath = join(dir, "ledger.db");
  const ledger = new Ledger(dbPath);
  return { dir, dbPath, ledger, leases: new JobLeases(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}
const types = (l: Ledger, t: string) => l.scanAll().filter((e) => e.eventType === t);
const payloads = (l: Ledger, t: string) => types(l, t).map((e) => JSON.parse(e.payload!) as Record<string, any>);

test("one owner at a time: a live lease is not taken over, a heartbeat extends it, a release frees the job", () => {
  const f = fixture();
  try {
    const a = f.leases.claim({ job: "nightly/distill", owner: "worker-a", ttlMs: 10 * MIN, now: T0 });
    assert.ok(a.ok && a.tookOver === null);
    if (!a.ok) return;
    assert.deepEqual([a.lease.owner, a.lease.generation, a.lease.state, a.lease.expiresAt], ["worker-a", 1, "held", T0 + 10 * MIN]);
    assert.equal(a.lease.nonce.length, 32);

    const b = f.leases.claim({ job: "nightly/distill", owner: "worker-b", ttlMs: 10 * MIN, now: T0 + 9 * MIN });
    assert.ok(!b.ok && b.why === "held" && b.holder?.owner === "worker-a");
    const again = f.leases.claim({ job: "nightly/distill", owner: "worker-a", ttlMs: 10 * MIN, now: T0 + 9 * MIN });
    assert.ok(!again.ok && again.why === "held", "the same owner NAME is not the same worker: the nonce is");

    const hb = f.leases.heartbeat({ job: "nightly/distill", nonce: a.lease.nonce, generation: 1, now: T0 + 9 * MIN });
    assert.ok(hb.ok && hb.lease.expiresAt === T0 + 19 * MIN, "a heartbeat extends by the TTL from now");
    assert.equal(f.leases.claim({ job: "nightly/distill", owner: "worker-b", ttlMs: 10 * MIN, now: T0 + 15 * MIN }).ok, false, "still held past the first expiry");
    assert.equal(f.leases.heartbeat({ job: "nightly/distill", nonce: "0".repeat(32), generation: 1, now: T0 + 15 * MIN }).ok, false, "a wrong nonce is not the holder");
    assert.equal(f.leases.heartbeat({ job: "nope", nonce: a.lease.nonce, generation: 1 }).ok, false);

    const rel = f.leases.release({ job: "nightly/distill", nonce: a.lease.nonce, generation: 1, outcome: "done", now: T0 + 16 * MIN });
    assert.ok(rel.ok && rel.lease.state === "released");
    assert.equal(f.leases.release({ job: "nightly/distill", nonce: a.lease.nonce, generation: 1, now: T0 + 17 * MIN }).ok, false, "released once");
    const c = f.leases.claim({ job: "nightly/distill", owner: "worker-b", ttlMs: 5 * MIN, now: T0 + 17 * MIN });
    assert.ok(c.ok && c.lease.generation === 2 && c.tookOver === null, "a released job is free; that is not a takeover");

    assert.deepEqual(payloads(f.ledger, "JobLeaseClaimed").map((p) => [p.owner, p.generation, p.takeover ?? false]), [["worker-a", 1, false], ["worker-b", 2, false]]);
    assert.deepEqual(payloads(f.ledger, "JobLeaseReleased").map((p) => [p.owner, p.generation, p.heldMs, p.afterExpiry, p.outcome]), [["worker-a", 1, 16 * MIN, false, "done"]]);
    assert.deepEqual(payloads(f.ledger, "JobLeaseRefused").map((p) => [p.owner, p.why, p.holder]), [["worker-b", "held", "worker-a"], ["worker-a", "held", "worker-a"], ["worker-b", "held", "worker-a"]]);
    assert.equal(types(f.ledger, "JobLeaseHeartbeat").length, 0, "a heartbeat is a row update, not a receipt");
    assert.equal(f.ledger.verify().ok, true);
  } finally { f.cleanup(); }
});

test("expiry: takeover only after the TTL ran out without a heartbeat; the old worker's heartbeat and release are then refused (fencing)", () => {
  const f = fixture();
  try {
    const a = f.leases.claim({ job: "deploy", owner: "worker-a", ttlMs: 5 * MIN, now: T0 });
    assert.ok(a.ok);
    if (!a.ok) return;
    assert.equal(f.leases.claim({ job: "deploy", owner: "worker-b", ttlMs: 5 * MIN, now: T0 + 5 * MIN - 1 }).ok, false, "one millisecond before expiry: held");
    assert.equal(f.leases.get("deploy", T0 + 5 * MIN)!.state, "expired");
    assert.equal(f.leases.heartbeat({ job: "deploy", nonce: a.lease.nonce, generation: 1, now: T0 + 5 * MIN }).ok, false, "an expired lease cannot be revived by its heartbeat");

    const b = f.leases.claim({ job: "deploy", owner: "worker-b", ttlMs: 5 * MIN, now: T0 + 5 * MIN });
    assert.ok(b.ok);
    if (!b.ok) return;
    assert.deepEqual(b.tookOver, { owner: "worker-a", generation: 1, expiredAt: T0 + 5 * MIN });
    assert.equal(b.lease.generation, 2);

    const late = f.leases.heartbeat({ job: "deploy", nonce: a.lease.nonce, generation: 1, now: T0 + 6 * MIN });
    assert.ok(!late.ok && late.why === "lost");
    assert.match(late.ok ? "" : late.message, /now generation 2 of worker-b\) — stop working on it/);
    assert.equal(f.leases.release({ job: "deploy", nonce: a.lease.nonce, generation: 1, now: T0 + 6 * MIN }).ok, false, "a late release from the old worker frees nothing");
    assert.equal(f.leases.get("deploy", T0 + 6 * MIN)!.owner, "worker-b");
    assert.ok(f.leases.heartbeat({ job: "deploy", nonce: b.lease.nonce, generation: 2, now: T0 + 6 * MIN }).ok);

    const claimed = payloads(f.ledger, "JobLeaseClaimed");
    assert.deepEqual(claimed[1]!.previous, { owner: "worker-a", generation: 1, expiredAt: T0 + 5 * MIN, lastHeartbeat: T0 });
    assert.equal(claimed[1]!.takeover, true);

    // An expired holder nobody took over may still say its job ended.
    const c = f.leases.claim({ job: "report", owner: "worker-c", ttlMs: 1000, now: T0 });
    assert.ok(c.ok);
    if (!c.ok) return;
    const rel = f.leases.release({ job: "report", nonce: c.lease.nonce, generation: 1, now: T0 + 5000 });
    assert.ok(rel.ok);
    assert.equal(payloads(f.ledger, "JobLeaseReleased").at(-1)!.afterExpiry, true);
  } finally { f.cleanup(); }
});

test("bad input is refused with a receipt and writes no lease", () => {
  const f = fixture();
  try {
    for (const bad of [{ job: "", owner: "a", ttlMs: MIN }, { job: "x y", owner: "a", ttlMs: MIN }, { job: "x", owner: "a;rm", ttlMs: MIN }, { job: "x", owner: "a", ttlMs: 999 }, { job: "x", owner: "a", ttlMs: 25 * 60 * MIN }, { job: "x", owner: "a", ttlMs: 1.5 }]) {
      const r = f.leases.claim(bad);
      assert.ok(!r.ok && r.why === "bad-input", JSON.stringify(bad));
    }
    assert.equal(f.leases.list().length, 0);
    assert.equal(types(f.ledger, "JobLeaseRefused").length, 6);
  } finally { f.cleanup(); }
});

test("race: 8 processes claim the same job at the same instant — exactly one gets it, and again after it expires", async () => {
  const f = fixture();
  try {
    const round = async (label: string, leaseNow: number): Promise<Array<{ ok: boolean; owner: string; generation?: number; why?: string }>> => {
      const startAt = Date.now() + 4000;
      const runs = Array.from({ length: 8 }, (_, i) => new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [WORKER, f.dbPath, "race/job", `${label}-${i}`, String(startAt), String(MIN), String(leaseNow)], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "", err = "";
        child.stdout.on("data", (d) => { out += String(d); });
        child.stderr.on("data", (d) => { err += String(d); });
        child.on("close", (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`worker ${i} exited ${code}: ${err.slice(0, 400)}`))));
      }));
      return (await Promise.all(runs)).map((line) => JSON.parse(line) as { ok: boolean; owner: string; generation?: number; why?: string });
    };

    const first = await round("first", T0);
    assert.equal(first.filter((r) => r.ok).length, 1, JSON.stringify(first));
    assert.ok(first.filter((r) => !r.ok).every((r) => r.why === "held"));
    assert.equal(first.find((r) => r.ok)!.generation, 1);

    // One minute later on the lease clock the lease has run out (no heartbeat): eight workers race for the takeover.
    const second = await round("second", T0 + MIN);
    assert.equal(second.filter((r) => r.ok).length, 1, JSON.stringify(second));
    assert.equal(second.find((r) => r.ok)!.generation, 2, "the takeover is generation 2: one winner, not two");

    const claimed = payloads(f.ledger, "JobLeaseClaimed");
    assert.deepEqual(claimed.map((p) => [p.generation, p.takeover ?? false]), [[1, false], [2, true]]);
    assert.equal(types(f.ledger, "JobLeaseRefused").length, 14);
    assert.equal(f.leases.get("race/job")!.owner, second.find((r) => r.ok)!.owner);
    assert.equal(f.ledger.verify().ok, true, "sixteen racing writers left an intact chain");
  } finally { f.cleanup(); }
});

test("separation of duties: names are recorded always; the home policy decides whether a claim that breaks the rule is refused", () => {
  assert.equal(separation(undefined), "off");
  assert.equal(separation({ approvals: { separateDuties: true } }), "approver");
  assert.equal(separation({ approvals: { separateDuties: "all" } }), "all");
  assert.equal(separation({ approvals: { separateDuties: "sometimes" } }), "off");
  assert.deepEqual(dutyRecord({ requested_by: "agent:codex", approved_by: "Codex", executed_by: "worker-1" }), { requested_by: "agent:codex", approved_by: "Codex", executed_by: "worker-1", self: true });
  assert.equal(dutyRecord({ requested_by: "hermes", approved_by: "emre", executed_by: "hermes" }).self, false);
  const d = (requested_by: string | null, approved_by: string | null, executed_by: string | null) => ({ requested_by, approved_by, executed_by });
  assert.equal(dutyViolation(d("a", "a", "b"), "off"), null);
  assert.match(dutyViolation(d("a", null, "b"), "approver")!, /no approver is named/);
  assert.match(dutyViolation(d("a", "A", "b"), "approver")!, /approved_by and requested_by are the same party \(a\)/);
  assert.match(dutyViolation(d("a", "agent:b", "b"), "approver")!, /approved_by and executed_by are the same party \(b\)/);
  assert.equal(dutyViolation(d("a", "emre", "a"), "approver"), null, "requester = executor is fine under \"approver\"");
  assert.match(dutyViolation(d("a", "emre", "a"), "all")!, /requested_by and executed_by are the same party/);
  assert.match(dutyViolation(d(null, "emre", "a"), "all")!, /no requester is named/);
  assert.equal(dutyViolation(d("alice", "emre", "worker-1"), "all"), null);

  const f = fixture();
  try {
    // Off: a self-approved lease is recorded as such and granted.
    const loose = f.leases.claim({ job: "j1", owner: "worker-1", ttlMs: MIN, requestedBy: "emre", approvedBy: "emre", now: T0 });
    assert.ok(loose.ok && loose.lease.duties.self === true && loose.lease.duties.executed_by === "worker-1", "executed_by defaults to the owner");
    assert.match(renderJobLeases(f.leases.list(T0), T0), /requested_by emre · approved_by emre · executed_by worker-1 · SELF-APPROVED/);

    const self = f.leases.claim({ job: "j2", owner: "worker-1", ttlMs: MIN, requestedBy: "emre", approvedBy: "worker-1", separation: "approver", now: T0 });
    assert.ok(!self.ok && self.why === "duties");
    assert.match(self.ok ? "" : self.message, /approved_by and executed_by are the same party \(worker-1\) — no lease/);
    const unnamed = f.leases.claim({ job: "j2", owner: "worker-1", ttlMs: MIN, separation: "approver", now: T0 });
    assert.ok(!unnamed.ok && unnamed.why === "duties");
    assert.equal(f.leases.get("j2"), null, "a refused claim leaves no lease");

    const good = f.leases.claim({ job: "j2", owner: "worker-1", ttlMs: MIN, requestedBy: "hermes", approvedBy: "emre", separation: "all", now: T0 });
    assert.ok(good.ok && good.lease.duties.self === false);
    assert.deepEqual(payloads(f.ledger, "JobLeaseClaimed").at(-1), { job: "j2", owner: "worker-1", generation: 1, ttlMs: MIN, expiresAt: T0 + MIN, requested_by: "hermes", approved_by: "emre", executed_by: "worker-1", self: false });
    assert.deepEqual(payloads(f.ledger, "JobLeaseRefused").map((p) => [p.why, p.rule, p.approved_by]), [["duties", "approver", "worker-1"], ["duties", "approver", null]]);
  } finally { f.cleanup(); }
});

test("approval receipts name who asked and who answered", () => {
  const f = fixture();
  try {
    const ask = (nonce: string, agent: string | null) => f.ledger.append({
      agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested",
      payload: { via: "panel", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary: "Bash: make deploy", reason: "r", ...(agent ? { standing: { agent, tool: "Bash" } } : {}) },
    });
    ask("aa".repeat(12), "hermes");
    assert.deepEqual(approvalDuties(f.ledger, "aa".repeat(12), "telegram:primary"), { requested_by: "hermes", approved_by: "telegram:primary", self: false });
    assert.deepEqual(approvalDuties(f.ledger, "aa".repeat(12), "agent:Hermes"), { requested_by: "hermes", approved_by: "agent:Hermes", self: true });
    assert.deepEqual(approvalDuties(f.ledger, "ff".repeat(12), "operator"), { requested_by: null, approved_by: "operator", self: false }, "an unknown request: the requester is not guessed");

    assert.ok(recordDecision(f.ledger, "aa".repeat(12), "approve", "web").ok);
    const p = payloads(f.ledger, "ApprovalDecision").at(-1)!;
    assert.deepEqual([p.nonce, p.decision, p.via, p.requested_by, p.approved_by, p.self], ["aa".repeat(12), "approve", "web", "hermes", "web", false]);
    ask("bb".repeat(12), null);
    assert.ok(recordDecision(f.ledger, "bb".repeat(12), "deny", "web").ok);
    assert.equal(payloads(f.ledger, "ApprovalDecision").at(-1)!.requested_by, null);
  } finally { f.cleanup(); }
});

test("opengate job: claim prints what the worker needs, list hides the nonce, exit 1 means the lease is not yours, the policy's rule is applied", () => {
  const f = fixture();
  try {
    const out: string[] = [], err: string[] = [];
    const deps = (now: number, policy?: { approvals?: { separateDuties?: unknown } }) => ({ ledger: f.ledger, now, ...(policy ? { policy } : {}), out: (s: string) => out.push(s), err: (s: string) => err.push(s) });
    assert.equal(cmdJob(["claim", "nightly", "--owner", "w1", "--ttl", "10m", "--requested-by", "hermes", "--approved-by", "emre", "--json"], deps(T0)), 0);
    const lease = JSON.parse(out.at(-1)!) as { nonce: string; generation: number; duties: { approved_by: string } };
    assert.equal(lease.duties.approved_by, "emre");

    assert.equal(cmdJob(["claim", "nightly", "--owner", "w2", "--ttl", "10m"], deps(T0 + MIN)), 1, "held");
    assert.match(err.at(-1)!, /leased to w1 until/);
    assert.equal(cmdJob(["heartbeat", "nightly", "--nonce", lease.nonce, "--generation", "1"], deps(T0 + MIN)), 0);
    assert.equal(cmdJob(["heartbeat", "nightly", "--nonce", "wrong", "--generation", "1"], deps(T0 + MIN)), 1);

    assert.equal(cmdJob(["list", "--json"], deps(T0 + MIN)), 0);
    assert.equal(out.at(-1)!.includes(lease.nonce), false, "list never shows a nonce");
    assert.equal(cmdJob(["list"], deps(T0 + MIN)), 0);
    assert.match(out.at(-1)!, /^held {5}nightly {3}owner w1 · generation 1 · expires in 10 min/);

    assert.equal(cmdJob(["claim", "nightly", "--owner", "w2", "--ttl", "10m"], deps(T0 + 30 * MIN)), 0, "expired: taken over");
    assert.match(out.at(-3)!, /took over from w1, whose lease expired/);
    assert.equal(cmdJob(["release", "nightly", "--nonce", lease.nonce, "--generation", "1"], deps(T0 + 31 * MIN)), 1, "the old worker's release");

    assert.equal(cmdJob(["claim", "other", "--owner", "w1", "--ttl", "1m", "--approved-by", "w1"], deps(T0, { approvals: { separateDuties: true } })), 1);
    assert.match(err.at(-1)!, /separation of duties/);
    for (const bad of [[], ["claim", "x"], ["claim", "x", "--owner", "a", "--ttl", "soon"], ["heartbeat", "x", "--nonce", "n"], ["release"], ["nope"]]) assert.equal(cmdJob(bad, deps(T0)), 2, bad.join(" "));
  } finally { f.cleanup(); }
});
