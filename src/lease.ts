/**
 * Leases — a standing approval for a window of time ("the gate is too strict at night").
 *
 * `opengate lease grant --level <1|2|3> --for 6h` stores one entry under the HOME policy's top-level `leases` key. While it
 * is live, every decision entry point (the gate hook, the MCP and ACP proxies, the runner's ssh lane) runs the same
 * overlay on the policy's verdict (`overlayDecision`): first a built-in DENY becomes an ASK (no shipped rule refuses in
 * silence any more), then a live lease turns a built-in ASK into an `allow`, receipted as `lease <id> level <n> until <time>`.
 *
 * A built-in rule belongs to a level (LEVEL_TABLE below, the one place): 1 routine, 2 risky-but-recoverable, 3 everything
 * else a shipped rule stops. A level-n lease releases the rules of level ≤ n, and only after a re-check proves nothing else is
 * in the way: the call (and every alias view of it) is re-judged with every rule the lease does not release, and is relaxed
 * only if that comes out allow.
 *
 * NEVER loosened by any level ("never" rows): the gate's own configuration / package / governance state / ledger,
 * `policy allow`, `lease grant`, answering approvals, ssh login (authorized_keys, sshd) and shell/git/agent hooks, raw device
 * writes and filesystem formats. The operator's own rules (deny and ask), the project's, a team policy, the opt-in
 * `secrets: lockdown` and the kill switch are not shipped rules and are never touched either.
 *
 * Fail-closed: no clock, an unreadable `expires`, an unknown level, a missing id → no lease. A built-in nobody classified is
 * level 3. An older gate does not know the `leases` key and keeps asking. Tamper-evident like everything here (CLAUDE.md rule 3):
 * the grant is receipted with its actor, and an agent running `opengate lease grant` is turned into an `ask` by a built-in rule.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { BUILTIN_RULE_LIST, DEFAULT_POLICY, OUTBOUND_STRICT_RULES, parseExpires, policyPath, readPolicyFile, sanitizeLeases, type Action, type Decision, type Lease, type LeaseLevel, type Policy, type Rule } from "./policy.ts";
import { egressRules, sanitizeAllowHosts } from "./egress-rules.ts";
import { writeFileAtomic } from "./sync-policy.ts";
import { agentSpecMatches } from "./agent-id.ts";
import { starterReleases, type StarterCall } from "./starter.ts";

export type { Lease, LeaseLevel } from "./policy.ts";

export const LEASE_DEFAULT_MAX_MS = 24 * 3_600_000;
export const LEASE_HARD_MAX_MS = 7 * 86_400_000;
export const LEASE_MIN_MS = 60_000;

/**
 * THE table: which lease level releases which built-in rule, by the rule's reason (the text the receipt carries).
 * "never" = no lease touches it. A reason not in the table is level 3 (fail-closed). docs/reference/policy.md prints
 * the same table; src/lease.test.ts pins that every shipped built-in is listed.
 */
const LEVEL_TABLE: ReadonlyArray<readonly [LeaseLevel | "never", readonly string[]]> = [
  ["never", [
    "Writes the gate's own configuration",
    "Replaces or changes the gate's own package or binary",
    "Changes the ledger directly — the hash chain would break",
    "Removes or overwrites the ledger",
    "Loosens the gate's own policy",
    "Changes the gate's own governance",
    "Writes Golden Gate's own governance state",
    "Answers an approval through the serve route",
    "Changes who can log in to this machine, or what ssh runs",
    "Adds a program that runs at login, in every new terminal, or on every commit",
    "Changes the repository's own governance (CI workflow, code owners, approval or allow list)",
    "Raw write to a device",
    "Formats a filesystem",
  ]],
  [1, [
    "Pipes a download into a shell",
    "World-writable permissions",
    "Applies infrastructure changes",
    "Data piped into a network client (the host is not in the command to check)",
    "A /dev/tcp or /dev/udp socket to a host that is not on the allowlist",
    "Network client names a host-like token not on the allowlist (URL, data or headers)",
    "git/gh to a host that is not on the allowlist",
    "Inline script that names a host not on the allowlist",
    "Inline script that opens a network connection to a host that is not on the allowlist",
  ]],
  [2, [
    "Pushes commits to a remote",
    "Writes to a remote repository over the GitHub API",
    "Writes to a remote repository",
    "Sends data to an external server",
    "Sends an email",
    "Publishes a gist to a remote account",
    "Pushes a schema to a database",
    "UPDATE with no WHERE clause",
    "Hard reset discards local changes",
    "Discards every uncommitted change",
    "Sends a secret off this machine",
    "A credential in content about to be written",
    "A signed JWT in content about to be written",
    "A placeholder credential example in a test/fixture file",
    "A raw credential in a shell command",
    "A password inside a URL in a shell command",
    "A raw credential printed into a secret variable",
    "Writes a credential or secret file",
    "Writes a secret or credential file",
    "Reads a credential file (ssh private key, cloud/registry/forge token). Allow it for one project with an allow rule: see docs/security-model.md",
    "Reads the content of a dotenv file (secrets)",
    "Reads a dotenv/MCP file's content through git",
    "A find that hands a dotenv/MCP file to a reader",
    "An inline script that reads a dotenv file",
    "Reads an MCP config (may hold tokens)",
    "direnv trusts a dotenv/MCP file",
    "A resolver or ping whose name is built from a command or variable (data leaves in the DNS query)",
    "Reads a credential store directory (keys, cloud tokens) with a search or read tool",
    "Archives or copies a credential store directory (keys, cloud tokens)",
    "Filters the environment for secrets (printenv/env piped to a search)",
    "Prints a secret-named environment variable",
  ]],
  [3, [
    "Recursive force delete",
    "Recursive delete of a home, root or broad path",
    "rsync --delete removes files at the destination",
    "Force push rewrites published history",
    "git clean discards untracked work",
    "Drops or truncates a table",
    "DELETE with no WHERE clause",
    "Tears down infrastructure",
    "Deletes cluster-wide or namespace-wide resources",
    "Recursively deletes cloud storage",
    "Empties a Redis database",
    "Drops a MongoDB database or collection",
    "A find that deletes what it finds",
    "Overwrites files beyond recovery",
    "Empties a file in place",
    "Moves files into /dev/null",
    "Recursive delete from an inline script",
    "Inline script that deletes files outside the project (home, system paths, parent directories)",
    "perl code that deletes by glob or removes a whole tree",
    "Inline ruby that removes a tree outside the project",
    "Rewrites repository history",
    "Deletes a branch or tag on the remote",
    "Deletes a repository",
    "Publishes a package; a published version cannot be cleanly taken back",
    "Publishes a crate; a published version cannot be cleanly taken back",
    "Publishes to a package index; a published version cannot be cleanly taken back",
    "Publishes a gem; a published version cannot be cleanly taken back",
    "Publishes a release to a remote repository",
    "Deletes a deployed application",
    "Deletes container volumes",
    "Starts a container with host-level power (engine socket, privileged, host namespace, SYS_ADMIN or the host root)",
    "Deletes a docker object / volume",
    "Removes every scheduled job",
    "A credential in a file about to be published",
    "Adds a program that runs at login, at boot, or on a schedule",
    "Uploads and runs a script written in this session on another host",
    "Runs a script written earlier in this session that cannot be read, or that runs a command whose name is hidden behind a variable or substitution",
    "The command name comes from an unexpanded variable or substitution, so what runs is hidden",
    "A dotenv file is used in a command that also changes how commands resolve",
    "A URL or host with a backslash in it (tools parse it differently)",
    "A URL to a host that is not on the allowlist in a command that also changes how commands resolve",
  ]],
];
const LEVEL_OF = new Map<string, LeaseLevel | "never">(LEVEL_TABLE.flatMap(([lv, rs]) => rs.map((r) => [r, lv] as const)));

/** The level that releases a built-in with this reason; "never"; or 3 for a reason nobody classified (fail-closed). */
export function levelOfReason(reason: string | undefined): LeaseLevel | "never" {
  return (reason !== undefined ? LEVEL_OF.get(reason) : undefined) ?? 3;
}
/** For tests and docs. */
export const LEASE_LEVEL_TABLE = LEVEL_TABLE;

let builtinJson: Set<string> | undefined;
const egressJson = new Map<string, Set<string>>();
/**
 * Byte-identical to a shipped built-in (a frozen copy in the policy file counts: it IS that rule). With the policy's own
 * `allowHosts`, withBuiltins() swaps the shipped egress rules for the same rules rebuilt over the longer list: those are
 * built-ins too (same reasons, same code), so they are recognised by regenerating them from the policy's list.
 */
function isBuiltin(rule: Rule, policy?: Pick<Policy, "allowHosts">): boolean {
  builtinJson ??= new Set(BUILTIN_RULE_LIST.map((r) => JSON.stringify(r)));
  if (builtinJson.has(JSON.stringify(rule))) return true;
  const extra = sanitizeAllowHosts(policy?.allowHosts);
  if (!extra.length) return false;
  const key = JSON.stringify(extra);
  let set = egressJson.get(key);
  if (!set) { set = new Set(egressRules(extra).map((r) => JSON.stringify(r))); egressJson.set(key, set); }
  return set.has(JSON.stringify(rule));
}

/** The level of a built-in ask/deny rule; null for anything a lease may never touch (operator rule, rate rule, allow/route, "never"). */
export function leaseLevelOfRule(rule: Rule | null | undefined, policy?: Pick<Policy, "allowHosts">): LeaseLevel | null {
  if (!rule || rule.rate || (rule.action !== "ask" && rule.action !== "deny") || !isBuiltin(rule, policy)) return null;
  const lv = levelOfReason(rule.reason);
  return lv === "never" ? null : lv;
}

/** Like `leaseLevelOfRule`, but a "never" row says so (standing approvals warn on it); null = not a shipped ask/deny rule (operator's own, rate, none). */
export function builtinRuleLevel(rule: Rule | null | undefined, policy?: Pick<Policy, "allowHosts">): LeaseLevel | "never" | null {
  if (!rule || rule.rate || (rule.action !== "ask" && rule.action !== "deny") || !isBuiltin(rule, policy)) return null;
  return levelOfReason(rule.reason);
}

/**
 * Built-in DENY → ASK (operator decision): no shipped rule refuses in silence; the question goes to the operator's
 * phone/terminal like any ask, with an approval id. Left alone: the operator's own deny rules, the project's, the team's,
 * the opt-in secrets lockdown, the kill switch — anything that is not a shipped rule — and the "never" rows.
 */
export function softenBuiltinDeny(decision: Decision, policy?: Pick<Policy, "allowHosts">): Decision {
  if (decision.action !== "deny" || decision.reason.startsWith("team policy:")) return decision;
  const r = decision.rule;
  if (!r || r.action !== "deny" || r.rate || !isBuiltin(r, policy) || levelOfReason(r.reason) === "never") return decision;
  return { action: "ask", rule: r, reason: `${decision.reason} (a built-in refusal: asks the operator instead of denying in silence)` };
}

export type LeaseState = "active" | "expired" | "invalid";
export function leaseState(l: Lease, nowMs: number): { state: LeaseState; at?: number } {
  const at = parseExpires(l.expires);
  if (at === null) return { state: "invalid" };
  return { state: nowMs >= at ? "expired" : "active", at };
}

/** Live leases that apply to this agent. No clock → none. */
export function activeLeases(leases: readonly Lease[] | undefined, nowMs: number | undefined, agent?: string): Lease[] {
  if (!leases?.length || nowMs === undefined || !Number.isFinite(nowMs)) return [];
  return leases.filter((l) => leaseState(l, nowMs).state === "active" && (l.agent === undefined || agentSpecMatches(l.agent, agent)));
}

/** The home policy minus every built-in rule the lease level releases; judged with default allow, what is left is the floor. */
export function floorPolicy(policy: Policy, level: LeaseLevel): Policy {
  const keep = (r: Rule): boolean => { const lv = leaseLevelOfRule(r, policy); return !(lv !== null && lv <= level); };
  const strict = policy.outbound === "strict" ? OUTBOUND_STRICT_RULES.filter(keep) : [];
  const out: Policy = { ...policy, default: "allow", rules: [...policy.rules.filter(keep), ...strict] };
  if (policy.outbound === "strict") delete out.outbound; // its rules are inlined above, minus the released ones
  return out;
}

export type LeaseRelax = { decision: Decision; lease: Lease; was: { action: Action; reason: string } };
type LeasePlan = { owner: Lease; floor: Policy };

/** Does a live lease release this ask? Returns what to re-check, or null. */
function leasePlan(decision: Decision, policy: Policy, nowMs: number | undefined, agent: string | undefined): LeasePlan | null {
  if (decision.action !== "ask" || decision.reason.startsWith("team policy:")) return null;
  const live = activeLeases(policy.leases, nowMs, agent);
  if (!live.length) return null;
  // The default `ask` of an operator who asks about everything (no rule matched) is routine: level 1.
  const defaultAsk = decision.rule === null && decision.reason === "no rule matched; policy default is ask";
  const need: LeaseLevel | null = defaultAsk ? 1 : leaseLevelOfRule(decision.rule, policy);
  if (need === null) return null;
  const owner = live.filter((l) => l.level >= need).sort((a, b) => b.level - a.level)[0];
  if (!owner) return null;
  return { owner, floor: floorPolicy(policy, Math.max(...live.map((l) => l.level)) as LeaseLevel) };
}

const relaxed = (decision: Decision, plan: LeasePlan): LeaseRelax => ({
  decision: { action: "allow", rule: decision.rule, reason: `lease ${plan.owner.id} level ${plan.owner.level} until ${plan.owner.expires} (was ask: ${decision.reason})` },
  lease: plan.owner,
  was: { action: "ask", reason: decision.reason },
});

/** Turn one `ask` into an `allow` when a live lease's level releases it and `judgeFloor` (the call and all its alias views, judged with the floor) says allow. */
export async function relaxByLease(opts: { decision: Decision; policy: Policy; nowMs: number | undefined; agent?: string; judgeFloor: (floor: Policy) => Promise<boolean> }): Promise<LeaseRelax | null> {
  const plan = leasePlan(opts.decision, opts.policy, opts.nowMs, opts.agent);
  if (!plan || !(await opts.judgeFloor(plan.floor))) return null;
  return relaxed(opts.decision, plan);
}

/** Same, for callers that judge synchronously (the runner's ssh lane). */
export function relaxByLeaseSync(opts: { decision: Decision; policy: Policy; nowMs: number | undefined; agent?: string; judgeFloor: (floor: Policy) => boolean }): LeaseRelax | null {
  const plan = leasePlan(opts.decision, opts.policy, opts.nowMs, opts.agent);
  if (!plan || !opts.judgeFloor(plan.floor)) return null;
  return relaxed(opts.decision, plan);
}

/**
 * The `starter` profile (src/starter.ts): a standing release of a hand-picked set of built-in asks, no expiry. Same safety
 * as a lease: only a built-in ask whose reason the profile lists, never a "never" row, and only when the call (and every alias
 * view of it) re-judged WITHOUT the released rules still comes out allow.
 */
export async function relaxByStarter(opts: { decision: Decision; policy: Policy; call?: StarterCall; judgeFloor: (floor: Policy) => Promise<boolean> }): Promise<LeaseRelax | null> {
  const { decision, policy } = opts;
  if (policy.profile !== "starter" || decision.action !== "ask" || decision.reason.startsWith("team policy:")) return null;
  if (leaseLevelOfRule(decision.rule, policy) === null || !starterReleases(decision.rule?.reason, opts.call)) return null;
  const released = (r: Rule): boolean => leaseLevelOfRule(r, policy) !== null && starterReleases(r.reason, opts.call);
  const strict = policy.outbound === "strict" ? OUTBOUND_STRICT_RULES.filter((r) => !released(r)) : [];
  const floor: Policy = { ...policy, default: "allow", rules: [...policy.rules.filter((r) => !released(r)), ...strict] };
  if (policy.outbound === "strict") delete floor.outbound;
  if (!(await opts.judgeFloor(floor))) return null;
  const lease: Lease = { id: "starter", expires: "never", level: 2, actor: "profile starter", created: "" };
  return { decision: { action: "allow", rule: decision.rule, reason: `profile starter (was ask: ${decision.reason})` }, lease, was: { action: "ask", reason: decision.reason } };
}

/**
 * The ONE overlay every entry point applies to a policy verdict: soften built-in denies, then let the starter profile or a live
 * lease release a built-in ask. Any failure leaves the (softened) decision as it was.
 */
export async function overlayDecision(opts: { decision: Decision; policy: Policy; nowMs: number | undefined; agent?: string; call?: StarterCall; judgeFloor: (floor: Policy) => Promise<boolean> }): Promise<{ decision: Decision; lease: LeaseRelax | null; error?: string }> {
  const softened = softenBuiltinDeny(opts.decision, opts.policy);
  if (!opts.policy.leases?.length && opts.policy.profile !== "starter") return { decision: softened, lease: null };
  try {
    const s = await relaxByStarter({ decision: softened, policy: opts.policy, ...(opts.call ? { call: opts.call } : {}), judgeFloor: opts.judgeFloor });
    if (s) return { decision: s.decision, lease: s };
    const r = await relaxByLease({ ...opts, decision: softened });
    return r ? { decision: r.decision, lease: r } : { decision: softened, lease: null };
  } catch (e) {
    // Still fail-closed (the decision stays), but no longer silent: the caller records `error` on the receipt.
    return { decision: softened, lease: null, error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}

// ── duration, grant, revoke ──────────────────────────────────────────────────

/** "90m", "6h", "1d", "45s" → ms (null when unreadable). */
export function parseLeaseDuration(text: string | undefined): number | null {
  const m = /^(\d+)\s*(s|m|h|d)$/i.exec((text ?? "").trim());
  if (!m) return null;
  const unit = m[2]!.toLowerCase();
  return Number(m[1]) * (unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000);
}

export function formatRemaining(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${String(m).padStart(2, "0")}m` : m ? `${m}m` : `${s}s`;
}

export type LeaseGrantOpts = { home?: string; forMs: number; level: LeaseLevel; agent?: string; note?: string; actor: string; maxOk?: boolean; now?: Date };
export type LeaseGranted = { lease: Lease; path: string };

/** Throws (writes nothing) on a level or duration out of range, an unreadable policy file, or a malformed agent. */
export function addLease(o: LeaseGrantOpts): LeaseGranted {
  if (o.level !== 1 && o.level !== 2 && o.level !== 3) throw new Error("--level takes 1, 2 or 3");
  if (!Number.isFinite(o.forMs) || o.forMs < LEASE_MIN_MS) throw new Error("--for must be at least 1m (e.g. 30m, 6h, 1d)");
  if (o.forMs > LEASE_HARD_MAX_MS) throw new Error("refused: a lease longer than 7 days is a policy edit, not a lease");
  if (o.forMs > LEASE_DEFAULT_MAX_MS && !o.maxOk) throw new Error("a lease over 24h needs --max-ok (and is refused past 7d)");
  if (o.agent !== undefined && !/^[\w.:@/-]{1,64}$/.test(o.agent)) throw new Error("--agent must be an agent name (or name@device, harness:name)");
  const path = policyPath(o.home);
  let raw: Record<string, unknown>;
  if (existsSync(path)) {
    if (!readPolicyFile(path)) throw new Error(`${path} is not a policy the gate can read; fix or move it first (nothing was written)`);
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } else {
    raw = { version: 1, default: DEFAULT_POLICY.default, rules: [] };
  }
  const now = o.now ?? new Date();
  const lease: Lease = {
    id: randomBytes(4).toString("hex"),
    expires: new Date(now.getTime() + o.forMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    level: o.level,
    actor: o.actor,
    created: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...(o.agent ? { agent: o.agent } : {}),
    ...(o.note ? { note: o.note.slice(0, 200) } : {}),
  };
  raw.leases = [...(Array.isArray(raw.leases) ? raw.leases : []), lease];
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { lease, path };
}

/** Remove every live lease (or the one named). Revoking only tightens; expired ones are left for `policy prune --expired`. */
export function revokeLeases(o: { home?: string; id?: string; now?: Date }): { revoked: Lease[]; path: string; backup: string | null } {
  const path = policyPath(o.home);
  if (!existsSync(path)) return { revoked: [], path, backup: null };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const list = Array.isArray(raw.leases) ? raw.leases as unknown[] : [];
  const nowMs = (o.now ?? new Date()).getTime();
  const gone: Lease[] = [];
  const keep = list.filter((x) => {
    const l = sanitizeLeases([x])?.[0];
    const hit = l !== undefined && leaseState(l, nowMs).state === "active" && (o.id === undefined || l.id === o.id);
    if (hit) gone.push(l);
    return !hit;
  });
  if (!gone.length) return { revoked: [], path, backup: null };
  const backup = `${path}.bak-lease-${new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}`;
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  if (keep.length) raw.leases = keep; else delete raw.leases;
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { revoked: gone, path, backup };
}

export function describeLease(l: Lease, nowMs: number): string {
  const st = leaseState(l, nowMs);
  const left = st.state === "active" ? `${formatRemaining((st.at ?? nowMs) - nowMs)} left` : st.state;
  return `${l.id}  level ${l.level}${l.agent ? `  agent ${l.agent}` : ""}  until ${l.expires} (${left})  by ${l.actor}${l.note ? `  — ${l.note}` : ""}`;
}
