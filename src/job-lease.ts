/**
 * Job lease (iş kirası): one worker owns one job at a time.
 *
 * A leased job is a row in `job_leases` (a side table of the ledger database, created on first use — the ledger's
 * schema version is unchanged and an older build never sees it): the job, its owner, a worker nonce, a TTL, the
 * last heartbeat, and a generation that grows by one with every claim. The rules:
 *
 *   claim      succeeds when the job has no lease, the lease was released, or it EXPIRED (no heartbeat within the
 *              TTL). A live lease is never taken over, not even by the same owner name: the nonce is the worker.
 *   heartbeat  extends the lease by its TTL — only for the holder (nonce + generation) and only while it is live.
 *              A worker whose heartbeat returns `lost` must stop: someone else may own the job now.
 *   release    ends the lease — only for the holder. A late release from a worker that was taken over changes nothing.
 *
 * Every step is ONE SQLite write transaction (`BEGIN IMMEDIATE`), so two processes racing for a job cannot both get
 * it, and a claim, takeover or release writes its receipt (`JobLeaseClaimed` / `JobLeaseReleased`,
 * `JobLeaseRefused` for a refused claim) in that same transaction. A heartbeat writes no receipt: it is a row update.
 *
 * Delivery is at-least-once, not exactly-once: after an expiry the old worker may still be running until its next
 * heartbeat tells it otherwise. The `generation` is the fencing token — work that writes somewhere should carry it.
 *
 * Separation of duties (duties.ts): a lease records requested_by / approved_by / executed_by, and a claim that
 * breaks the home policy's `approvals.separateDuties` rule is refused with a receipt.
 *
 * What this is NOT: authority. The gate does not read this table; a job lease lets nothing through. It is not the
 * scoped, MAC'd capability of the plan (§6.6) and not `opengate lease` (lease.ts, the timed authority level).
 * Tamper-evident, not tamper-proof: the same user can edit the row.
 */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { dutyRecord, dutyViolation, type DutyRecord, type Separation } from "./duties.ts";

export const JOB_TTL_MIN_MS = 1_000;
export const JOB_TTL_MAX_MS = 24 * 3_600_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,95}$/;

export type JobLeaseState = "held" | "expired" | "released";

export type JobLease = {
  job: string; owner: string;
  /** The worker's secret for heartbeat and release. Shown to the claimer only; `list` leaves it out. */
  nonce: string;
  /** Fencing token: +1 at every claim of this job. */
  generation: number;
  ttlMs: number; acquiredAt: number; heartbeatAt: number; expiresAt: number; releasedAt: number | null;
  duties: DutyRecord;
  /** The `JobLeaseClaimed` receipt. */
  event: number | null;
  state: JobLeaseState;
};

export type ClaimResult =
  | { ok: true; lease: JobLease; /** The expired lease this claim replaced, or null. */ tookOver: { owner: string; generation: number; expiredAt: number } | null }
  | { ok: false; why: "held" | "duties" | "bad-input"; message: string; holder?: { owner: string; generation: number; expiresAt: number } };

export type HolderResult = { ok: true; lease: JobLease } | { ok: false; why: "lost" | "unknown-job"; message: string };

type Row = {
  job: string; owner: string; nonce: string; generation: number; ttl_ms: number; acquired_at: number; heartbeat_at: number; expires_at: number;
  released_at: number | null; requested_by: string | null; approved_by: string | null; executed_by: string | null; claim_event: number | null;
};

const stateOf = (r: Row, now: number): JobLeaseState => (r.released_at !== null ? "released" : r.expires_at <= now ? "expired" : "held");
const view = (r: Row, now: number): JobLease => ({
  job: r.job, owner: r.owner, nonce: r.nonce, generation: Number(r.generation), ttlMs: Number(r.ttl_ms), acquiredAt: Number(r.acquired_at), heartbeatAt: Number(r.heartbeat_at),
  expiresAt: Number(r.expires_at), releasedAt: r.released_at === null ? null : Number(r.released_at),
  duties: dutyRecord({ requested_by: r.requested_by, approved_by: r.approved_by, executed_by: r.executed_by }), event: r.claim_event === null ? null : Number(r.claim_event), state: stateOf(r, now),
});

export class JobLeases {
  private readonly ledger: Ledger;
  constructor(ledger: Ledger) {
    this.ledger = ledger;
    ledger.database.exec(`CREATE TABLE IF NOT EXISTS job_leases (
      job TEXT PRIMARY KEY, owner TEXT NOT NULL, nonce TEXT NOT NULL, generation INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
      acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, released_at INTEGER,
      requested_by TEXT, approved_by TEXT, executed_by TEXT, claim_event INTEGER)`);
  }

  private row(db: DatabaseSync, job: string): Row | undefined {
    return db.prepare("SELECT * FROM job_leases WHERE job = ?").get(job) as Row | undefined;
  }

  /**
   * Claim `job` for `owner`. `executedBy` defaults to the owner. `separation` is the home policy's rule
   * (duties.ts `separation(policy)`); with "off" the three names are recorded and nothing is refused for them.
   */
  claim(a: { job: string; owner: string; ttlMs: number; requestedBy?: string | null; approvedBy?: string | null; executedBy?: string | null; separation?: Separation; now?: number; sessionId?: string }): ClaimResult {
    const now = a.now ?? Date.now();
    const base = { agent: "opengate", sessionId: a.sessionId ?? "job-lease" };
    const refuse = (why: "held" | "duties" | "bad-input", message: string, extra: Record<string, unknown> = {}): ClaimResult => {
      try { this.ledger.append({ ...base, eventType: "JobLeaseRefused", payload: { job: String(a.job).slice(0, 96), owner: String(a.owner).slice(0, 96), why, ...extra } }); } catch { /* the refusal stands without its receipt */ }
      return { ok: false, why, message };
    };
    if (typeof a.job !== "string" || !NAME.test(a.job)) return refuse("bad-input", "a job name is 1–96 characters of letters, digits and _ . : @ / -");
    if (typeof a.owner !== "string" || !NAME.test(a.owner)) return refuse("bad-input", "an owner name is 1–96 characters of letters, digits and _ . : @ / -");
    if (!Number.isInteger(a.ttlMs) || a.ttlMs < JOB_TTL_MIN_MS || a.ttlMs > JOB_TTL_MAX_MS) return refuse("bad-input", "a lease TTL is between 1 second and 24 hours");
    const duties = dutyRecord({ requested_by: a.requestedBy, approved_by: a.approvedBy, executed_by: a.executedBy ?? a.owner });
    const broken = dutyViolation(duties, a.separation ?? "off");
    if (broken) return refuse("duties", `separation of duties (approvals.separateDuties: ${a.separation}): ${broken} — no lease`, { ...duties, rule: a.separation });

    const nonce = randomBytes(16).toString("hex");
    const outcome = this.ledger.transact((tx): ClaimResult => {
      const cur = this.row(tx.db, a.job);
      if (cur && stateOf(cur, now) === "held") {
        return { ok: false, why: "held", message: `job ${a.job} is leased to ${cur.owner} until ${new Date(Number(cur.expires_at)).toISOString()} (generation ${cur.generation}) — it can be taken over only after that`, holder: { owner: cur.owner, generation: Number(cur.generation), expiresAt: Number(cur.expires_at) } };
      }
      const generation = cur ? Number(cur.generation) + 1 : 1;
      const tookOver = cur && cur.released_at === null ? { owner: cur.owner, generation: Number(cur.generation), expiredAt: Number(cur.expires_at) } : null;
      const receipt = tx.append({
        ...base, eventType: "JobLeaseClaimed",
        payload: { job: a.job, owner: a.owner, generation, ttlMs: a.ttlMs, expiresAt: now + a.ttlMs, ...duties, ...(tookOver ? { takeover: true, previous: { ...tookOver, lastHeartbeat: Number(cur!.heartbeat_at) } } : {}) },
      }, new Date(now));
      tx.db.prepare(`INSERT INTO job_leases (job, owner, nonce, generation, ttl_ms, acquired_at, heartbeat_at, expires_at, released_at, requested_by, approved_by, executed_by, claim_event)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
        ON CONFLICT(job) DO UPDATE SET owner = excluded.owner, nonce = excluded.nonce, generation = excluded.generation, ttl_ms = excluded.ttl_ms, acquired_at = excluded.acquired_at,
          heartbeat_at = excluded.heartbeat_at, expires_at = excluded.expires_at, released_at = NULL, requested_by = excluded.requested_by, approved_by = excluded.approved_by,
          executed_by = excluded.executed_by, claim_event = excluded.claim_event`)
        .run(a.job, a.owner, nonce, generation, a.ttlMs, now, now, now + a.ttlMs, duties.requested_by, duties.approved_by, duties.executed_by, receipt.id);
      return { ok: true, lease: view(this.row(tx.db, a.job)!, now), tookOver };
    });
    // A refusal because the job is held is receipted too, outside the transaction that found it.
    if (!outcome.ok && outcome.why === "held") { refuse("held", outcome.message, { holder: outcome.holder?.owner, generation: outcome.holder?.generation }); }
    return outcome;
  }

  /** Extend the lease by its TTL. `lost` = this worker no longer holds the job (expired, taken over, or released): stop. */
  heartbeat(a: { job: string; nonce: string; generation: number; now?: number }): HolderResult {
    const now = a.now ?? Date.now();
    return this.ledger.transact((tx): HolderResult => {
      const cur = this.row(tx.db, a.job);
      if (!cur) return { ok: false, why: "unknown-job", message: `no lease on record for job ${a.job}` };
      if (cur.nonce !== a.nonce || Number(cur.generation) !== a.generation || stateOf(cur, now) !== "held") {
        return { ok: false, why: "lost", message: `the lease on ${a.job} is no longer this worker's (${stateOf(cur, now)}${cur.nonce !== a.nonce ? `, now generation ${cur.generation} of ${cur.owner}` : ""}) — stop working on it` };
      }
      tx.db.prepare("UPDATE job_leases SET heartbeat_at = ?, expires_at = ? WHERE job = ?").run(now, now + Number(cur.ttl_ms), a.job);
      return { ok: true, lease: view(this.row(tx.db, a.job)!, now) };
    });
  }

  /** End the lease. Only the holder can; an expired holder that was not taken over may still release (it says the job ended). */
  release(a: { job: string; nonce: string; generation: number; outcome?: string | null; now?: number; sessionId?: string }): HolderResult {
    const now = a.now ?? Date.now();
    return this.ledger.transact((tx): HolderResult => {
      const cur = this.row(tx.db, a.job);
      if (!cur) return { ok: false, why: "unknown-job", message: `no lease on record for job ${a.job}` };
      if (cur.nonce !== a.nonce || Number(cur.generation) !== a.generation || cur.released_at !== null) {
        return { ok: false, why: "lost", message: `the lease on ${a.job} is no longer this worker's — nothing was released` };
      }
      tx.db.prepare("UPDATE job_leases SET released_at = ? WHERE job = ?").run(now, a.job);
      tx.append({
        agent: "opengate", sessionId: a.sessionId ?? "job-lease", eventType: "JobLeaseReleased",
        payload: { job: a.job, owner: cur.owner, generation: Number(cur.generation), heldMs: now - Number(cur.acquired_at), afterExpiry: Number(cur.expires_at) <= now, ...(a.outcome ? { outcome: String(a.outcome).slice(0, 120) } : {}) },
      }, new Date(now));
      return { ok: true, lease: view(this.row(tx.db, a.job)!, now) };
    });
  }

  get(job: string, now: number = Date.now()): JobLease | null {
    const r = this.row(this.ledger.database, job);
    return r ? view(r, now) : null;
  }

  /** Every lease on record, newest claim first. */
  list(now: number = Date.now()): JobLease[] {
    return (this.ledger.database.prepare("SELECT * FROM job_leases ORDER BY acquired_at DESC, job ASC").all() as Row[]).map((r) => view(r, now));
  }
}

/** `list` output: no nonce. */
export function renderJobLeases(leases: JobLease[], now: number = Date.now()): string {
  if (!leases.length) return "No job lease on record.";
  const left = (ms: number): string => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(0, Math.round(ms / 1000))} s`);
  return leases.map((l) => {
    const when = l.state === "held" ? `expires in ${left(l.expiresAt - now)}` : l.state === "expired" ? `EXPIRED ${left(now - l.expiresAt)} ago — can be taken over` : `released ${new Date(l.releasedAt!).toISOString().slice(0, 16).replace("T", " ")}Z`;
    const d = l.duties;
    return `${l.state.padEnd(8)} ${l.job}   owner ${l.owner} · generation ${l.generation} · ${when}\n         requested_by ${d.requested_by ?? "—"} · approved_by ${d.approved_by ?? "—"} · executed_by ${d.executed_by ?? "—"}${d.self ? " · SELF-APPROVED" : ""}${l.event ? ` · why event ${l.event}` : ""}`;
  }).join("\n");
}
