/**
 * `opengate job claim <job> --owner <name> --ttl 10m [--requested-by a] [--approved-by b] [--executed-by c] [--json]`
 * `opengate job heartbeat <job> --nonce <n> --generation <g>` · `opengate job release <job> --nonce <n> --generation <g> [--outcome "…"]`
 * `opengate job list [--json]`
 *
 * The worker side of a job lease (job-lease.ts). A claim prints the nonce and generation the worker needs for its
 * heartbeats and its release. Exit codes: 0 done · 1 refused (held, lost, separation of duties) · 2 usage.
 * A job lease is an ownership record, not authority: the gate does not read it.
 */
import type { Ledger } from "./ledger.ts";
import { parseDuration } from "./away.ts";
import { separation } from "./duties.ts";
import { JobLeases, renderJobLeases, type JobLease } from "./job-lease.ts";

export const JOB_USAGE = [
  "Usage: opengate job claim <job> --owner <name> --ttl <30s|10m|2h> [--requested-by <name>] [--approved-by <name>] [--executed-by <name>] [--json]",
  "       opengate job heartbeat <job> --nonce <nonce> --generation <n>",
  "       opengate job release <job> --nonce <nonce> --generation <n> [--outcome \"…\"]",
  "       opengate job list [--json]",
].join("\n");

export type JobCmdDeps = {
  ledger: Ledger;
  /** The HOME policy: `approvals.separateDuties` decides whether a claim's three names must differ. */
  policy?: { approvals?: { separateDuties?: unknown } };
  sessionId?: string; now?: number;
  out: (line: string) => void; err: (line: string) => void;
};

const value = (args: string[], name: string): string | undefined => {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--") ? args[i + 1] : undefined;
};
const publicView = (l: JobLease): Omit<JobLease, "nonce"> => { const { nonce: _nonce, ...rest } = l; return rest; };

/** Returns the exit code. */
export function cmdJob(args: string[], d: JobCmdDeps): number {
  const sub = args[0];
  const job = args[1] !== undefined && !args[1].startsWith("--") ? args[1] : undefined;
  const now = d.now ?? Date.now();
  const leases = new JobLeases(d.ledger);
  const session = d.sessionId ? { sessionId: d.sessionId } : {};

  if (sub === "list") {
    const all = leases.list(now);
    d.out(args.includes("--json") ? JSON.stringify(all.map(publicView), null, 2) : renderJobLeases(all, now));
    return 0;
  }
  if (sub === "claim") {
    const owner = value(args, "owner"), ttlMs = parseDuration(value(args, "ttl"));
    if (!job || !owner || !ttlMs) { d.err(JOB_USAGE); return 2; }
    const r = leases.claim({ job, owner, ttlMs, requestedBy: value(args, "requested-by") ?? null, approvedBy: value(args, "approved-by") ?? null, executedBy: value(args, "executed-by") ?? null, separation: separation(d.policy), now, ...session });
    if (!r.ok) { d.err(`opengate: ${r.message}`); return r.why === "bad-input" ? 2 : 1; }
    if (args.includes("--json")) { d.out(JSON.stringify({ ...r.lease, tookOver: r.tookOver }, null, 2)); return 0; }
    d.out(`Leased ${r.lease.job} to ${r.lease.owner} until ${new Date(r.lease.expiresAt).toISOString()} (generation ${r.lease.generation}${r.tookOver ? `; took over from ${r.tookOver.owner}, whose lease expired ${new Date(r.tookOver.expiredAt).toISOString()}` : ""}).`);
    d.out(`Keep it alive:  opengate job heartbeat ${r.lease.job} --nonce ${r.lease.nonce} --generation ${r.lease.generation}`);
    d.out(`When done:      opengate job release ${r.lease.job} --nonce ${r.lease.nonce} --generation ${r.lease.generation}`);
    return 0;
  }
  if (sub === "heartbeat" || sub === "release") {
    const nonce = value(args, "nonce"), generation = Number(value(args, "generation"));
    if (!job || !nonce || !Number.isInteger(generation) || generation < 1) { d.err(JOB_USAGE); return 2; }
    const r = sub === "heartbeat" ? leases.heartbeat({ job, nonce, generation, now }) : leases.release({ job, nonce, generation, outcome: value(args, "outcome") ?? null, now, ...session });
    if (!r.ok) { d.err(`opengate: ${r.message}`); return 1; }
    d.out(sub === "heartbeat" ? `Lease on ${job} extended until ${new Date(r.lease.expiresAt).toISOString()}.` : `Lease on ${job} released.`);
    return 0;
  }
  d.err(JOB_USAGE);
  return 2;
}
