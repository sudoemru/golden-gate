/**
 * One racing worker for job-lease.test.ts: waits for a shared start time, then makes one claim on the given ledger
 * and prints the result as JSON. Run as a child process:
 * `node job-lease-race.testkit.ts <db> <job> <owner> <startAtMs> <ttlMs> <nowMs>` — `nowMs` is the lease clock the
 * claim uses, so the test does not depend on how long a process takes to start.
 */
import { Ledger } from "./ledger.ts";
import { JobLeases } from "./job-lease.ts";

const [db, job, owner, startAt, ttlMs, nowMs] = process.argv.slice(2);
const ledger = new Ledger(db!);
try {
  const leases = new JobLeases(ledger);
  while (Date.now() < Number(startAt)) { /* spin: every worker fires at the same millisecond */ }
  const r = leases.claim({ job: job!, owner: owner!, ttlMs: Number(ttlMs), now: Number(nowMs) });
  console.log(JSON.stringify(r.ok ? { ok: true, owner, generation: r.lease.generation, nonce: r.lease.nonce } : { ok: false, owner, why: r.why }));
} finally { ledger.close(); }
