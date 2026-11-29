/**
 * Fleet conductor: `opengate fleet run <plan.json>` runs a multi-step plan across lanes — local agent CLIs
 * (codex, omp, claude -p, or any command the plan names) and remote hosts over ssh — with a worktree per step,
 * a timeout, an optional memory cap (systemd-run when present), a run budget, and a receipt for every
 * transition. `fleet status` / `fleet logs` read the same state the panel's Fleet page streams.
 *
 * This is the thin layer. The runner (runner.ts, `todo --run`) is the workflow-bound conductor; this one takes a
 * plain JSON plan so a person can fan work out without first modelling it as a workflow.
 *
 * PLAN
 *   { "name": "nightly", "maxParallel": 2, "budget": { "maxSteps": 8, "maxSeconds": 1800 },
 *     "lanes": { "fake": { "command": ["/path/tool", "--flag"] }, "web1": { "ssh": "web1" } },
 *     "steps": [ { "id": "a", "lane": "codex", "prompt": "fix the flaky test", "worktree": "/repo",
 *                  "timeoutSec": 900, "memoryMax": "2G", "depends": [] } ] }
 *   `depends` only orders steps. To build on a predecessor's work, give the dependent step `"from": "<stepId>"`
 *   (it must be in depends, and both steps need a worktree): the predecessor's worktree changes are committed on its
 *   fleet branch and the dependent worktree starts from that commit instead of HEAD.
 *   Built-in lanes: codex = `codex exec <prompt>`, claude = `claude -p <prompt>`, omp = `omp -p <prompt>`.
 *   A lane with "command" runs that argv with the prompt as the last argument. A lane with "ssh": "<alias>"
 *   (a bare ~/.ssh/config alias) runs `ssh -n -o BatchMode=yes <alias> '<prompt>'`: the prompt is the remote command.
 *
 * GATES. Local lanes are agent CLIs that carry their own hooks, so each of their tool calls is judged by the gate
 * of the project they run in. An ssh step's remote command is judged here by the LOCAL policy first (anything but
 * `allow` abandons the step: the conductor never answers an ask), and on the remote host it is judged AGAIN by that
 * host's gate if opengate is installed there (docs/guides/fleet.md). The remote gate is not something this code can
 * verify; the receipt says which side judged.
 *
 * RECEIPTS (ledger): FleetRunStarted, FleetStepStarted, FleetStepFinished (done|failed|timeout|abandoned|skipped),
 * FleetRunFinished. Prompts are stored as sha256 + a redacted 120-character preview, logs as a path + sha256; the ledger
 * never carries a full prompt or full output. Logs are redacted line by line and 0600.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { opengateHome } from "./ledger.ts";
import { decideLayered, loadPolicy, type Policy } from "./policy.ts";
import { redact } from "./redact.ts";
import { classifyFailure, PERMANENT_FAILURES, type FailureKind } from "./lane-failure.ts";
export { classifyFailure, PERMANENT_FAILURES, type FailureKind };

export type LaneDef = { command?: string[]; ssh?: string; /** ssh login name (`-l`); validated, never part of the host string. */ user?: string; /** ssh port (`-p`). */ port?: number };
export type PlanStep = { id: string; lane: string; /** Lane to run this step on when `lane` cannot serve it (usage limit, logged out, unknown model, unavailable). One hop. Default: the plan's `fallbacks[lane]`. */ fallback?: string; /** Crew role (e.g. reviewer, coder, runner); with the plan's `roles` it picks the lane when `lane` is omitted. */ role?: string; prompt: string; depends?: string[]; /** Start this step's worktree from the result commit of this predecessor (must be in depends; both need a worktree). */ from?: string; timeoutSec?: number; memoryMax?: string; worktree?: string | boolean; cwd?: string; /** Extra attempts after a failed or timed-out one (0..5; default: the plan's, else 0). */ retries?: number; /** First backoff in seconds; doubles per retry, capped at 60 s (default: the plan's, else 2). */ backoffSec?: number };
export type Plan = { name?: string; maxParallel?: number; budget?: { maxSteps?: number; maxSeconds?: number }; lanes?: Record<string, LaneDef>; /** role -> lane name. A step with a `role` and no `lane` runs on roles[role]. */ roles?: Record<string, string>; /** lane -> fallback lane, used by steps that name no `fallback` of their own. */ fallbacks?: Record<string, string>; /** Defaults for every step. */ retries?: number; backoffSec?: number; steps: PlanStep[] };

/** Tokens/cost a lane REPORTED (claude `--output-format json`); never estimated. costUsd is the CLI's own figure (null when it gave none). */
export type Usage = { input: number; output: number; cacheRead: number; cacheCreate: number; costUsd: number | null; turns?: number };

export type AttemptOutcome = "done" | "failed" | "timeout" | "error";
export type Attempt = { n: number; outcome: AttemptOutcome; failure?: FailureKind; exit: number | null; signal?: string; durationMs: number; backoffMs?: number; log?: string; usage?: Usage };
export type StepStatus = "pending" | "running" | "done" | "failed" | "timeout" | "abandoned" | "skipped";
export type StepState = {
  id: string; lane: string; role?: string; status: StepStatus; host?: string; startedAt?: string; endedAt?: string; durationMs?: number;
  exit?: number | null; timedOut?: boolean; log?: string; logSha256?: string; bytes?: number;
  worktree?: string; branch?: string; changedFiles?: number; fromStep?: string; resultCommit?: string;
  memoryCap?: "systemd-run" | "unavailable"; judged?: "local-gate"; reason?: string; summary?: string;
  attempts?: number; attemptLog?: Attempt[]; signal?: string;
  /** The lane the plan asked for, when the step ended up on its fallback (`lane` is then the one that ran it). */ requestedLane?: string; fallbackReason?: string;
  /** Sum over the attempts that reported usage; `unmetered` counts attempts that ran but reported none (killed, timed out, non-JSON lane). */
  usage?: Usage; unmetered?: number;
};
export type RunState = {
  runId: string; name: string; status: "running" | "done" | "failed" | "budget-exceeded"; startedAt: string; endedAt?: string; planSha256: string;
  budget: { maxSteps?: number; maxSeconds?: number }; steps: StepState[]; rev: number;
};

export const BUILTIN_LANES: Record<string, string[]> = { codex: ["codex", "exec"], claude: ["claude", "-p"], omp: ["omp", "-p"] };
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;
const MEM_RE =/^[1-9][0-9]{0,5}[KMGT]?$/;
export const DEFAULT_TIMEOUT_SEC = 900;
export const MAX_RETRIES = 5;
export const DEFAULT_BACKOFF_SEC = 2;
const MAX_BACKOFF_MS = 60_000;
/** Backoff before attempt n+1 (n is the attempt that just failed): base * 2^(n-1), capped. No jitter: the lanes are ours, not a shared service. */
export function backoffMs(baseSec: number, n: number): number { return Math.min(MAX_BACKOFF_MS, Math.round(baseSec * 1000 * 2 ** (n - 1))); }

/** Last 6 KB of an attempt log (already redacted when written), for the classifier. */
function tailOf(path: string | undefined): string {
  if (!path) return "";
  try { const b = readFileSync(path); return b.subarray(Math.max(0, b.length - 6000)).toString("utf8"); } catch { return ""; }
}

const LOG_CAP = 4 * 1024 * 1024;
const USAGE_SCAN_CAP = 2 * 1024 * 1024;

export const fleetDir = (home: string): string => join(home, "fleet");
const runDir = (home: string, runId: string): string => join(fleetDir(home), runId);
const sha = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");

/** Validates a plan: returns the first problem in plain words, never throws. */
export function validatePlan(raw: unknown): { ok: true; plan: Plan } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") return { ok: false, error: "plan must be a JSON object" };
  const p = raw as Plan;
  if (!Array.isArray(p.steps) || !p.steps.length) return { ok: false, error: "plan.steps must be a non-empty array" };
  if (p.steps.length > 200) return { ok: false, error: "plan.steps: at most 200 steps" };
  const lanes = p.lanes ?? {};
  for (const [name, l] of Object.entries(lanes)) {
    if (!ID_RE.test(name)) return { ok: false, error: `lane name '${redact(name).slice(0, 40)}' is not a plain identifier` };
    if (!l || typeof l !== "object" || (l.command === undefined) === (l.ssh === undefined)) return { ok: false, error: `lane '${name}' needs exactly one of "command" (argv array) or "ssh" (host alias)` };
    if (l.command !== undefined && (!Array.isArray(l.command) || !l.command.length || l.command.some((x) => typeof x !== "string" || x === ""))) return { ok: false, error: `lane '${name}': command must be a non-empty array of strings` };
    if (l.ssh !== undefined && (typeof l.ssh !== "string" || !HOST_RE.test(l.ssh))) return { ok: false, error: `lane '${name}': ssh must be a bare ~/.ssh/config alias or host (no user@ — use "user": "<login>" —, no path, no leading '-')` };
    if (l.user !== undefined && (l.ssh === undefined || typeof l.user !== "string" || !USER_RE.test(l.user))) return { ok: false, error: `lane '${name}': user is an ssh login name ([A-Za-z_][A-Za-z0-9_-]*) and needs an ssh lane` };
    if (l.port !== undefined && (l.ssh === undefined || !Number.isInteger(l.port) || l.port < 1 || l.port > 65535)) return { ok: false, error: `lane '${name}': port is an integer 1..65535 and needs an ssh lane` };
  }
  const roles = p.roles ?? {};
  if (typeof roles !== "object" || Array.isArray(roles)) return { ok: false, error: "plan.roles must be an object { role: lane }" };
  for (const [role, lane] of Object.entries(roles)) {
    if (!ID_RE.test(role)) return { ok: false, error: `role name '${redact(role).slice(0, 40)}' is not a plain identifier` };
    if (typeof lane !== "string" || !(lane in lanes || lane in BUILTIN_LANES)) return { ok: false, error: `role '${role}': lane '${redact(String(lane)).slice(0, 40)}' is not built-in and not defined in plan.lanes` };
  }
  // role -> lane: a step may name only a role; if it names both they must agree (no silent override).
  for (const s of p.steps) {
    if (!s || typeof s !== "object") continue;
    if (s.role === undefined) continue;
    if (typeof s.role !== "string" || !(s.role in roles)) return { ok: false, error: `step '${String(s.id)}': role '${redact(String(s.role)).slice(0, 40)}' is not in plan.roles` };
    if (s.lane === undefined) s.lane = roles[s.role]!;
    else if (s.lane !== roles[s.role]) return { ok: false, error: `step '${String(s.id)}': role '${s.role}' maps to lane '${roles[s.role]}' but the step names lane '${redact(String(s.lane)).slice(0, 40)}'` };
  }
  const fbs = p.fallbacks ?? {};
  if (typeof fbs !== "object" || Array.isArray(fbs)) return { ok: false, error: "plan.fallbacks must be an object { lane: fallbackLane }" };
  const known = (l: unknown): boolean => typeof l === "string" && (l in lanes || l in BUILTIN_LANES);
  for (const [from, to] of Object.entries(fbs)) {
    if (!known(from) || !known(to)) return { ok: false, error: `fallbacks: '${redact(from).slice(0, 40)}' -> '${redact(String(to)).slice(0, 40)}': both must be built-in or defined in plan.lanes` };
    if (from === to) return { ok: false, error: `fallbacks: lane '${from}' cannot fall back to itself` };
  }
  for (const s of p.steps) if (s && typeof s === "object" && s.fallback !== undefined) {
    if (!known(s.fallback)) return { ok: false, error: `step '${String(s.id)}': fallback '${redact(String(s.fallback)).slice(0, 40)}' is not built-in and not defined in plan.lanes` };
    if (s.fallback === s.lane) return { ok: false, error: `step '${String(s.id)}': fallback is the same lane` };
  }
  if (p.maxParallel !== undefined && (!Number.isInteger(p.maxParallel) || p.maxParallel < 1 || p.maxParallel > 16)) return { ok: false, error: "maxParallel must be an integer 1..16" };
  for (const [what, v] of [["plan", p], ...p.steps.map((x) => [`step '${String(x?.id)}'`, x] as const)] as const) {
    const r = (v as { retries?: unknown }).retries, bo = (v as { backoffSec?: unknown }).backoffSec;
    if (r !== undefined && !(Number.isInteger(r) && (r as number) >= 0 && (r as number) <= MAX_RETRIES)) return { ok: false, error: `${what}: retries must be an integer 0..${MAX_RETRIES}` };
    if (bo !== undefined && !(typeof bo === "number" && Number.isFinite(bo) && bo >= 0 && bo <= 300)) return { ok: false, error: `${what}: backoffSec must be a number 0..300` };
  }
  const b = p.budget;
  if (b !== undefined && (typeof b !== "object" || (b.maxSteps !== undefined && !(Number.isInteger(b.maxSteps) && b.maxSteps >= 0)) || (b.maxSeconds !== undefined && !(Number.isFinite(b.maxSeconds) && b.maxSeconds > 0)))) return { ok: false, error: "budget: maxSteps is an integer >= 0, maxSeconds a number > 0" };
  const ids = new Set<string>();
  for (const s of p.steps) {
    if (!s || typeof s !== "object" || typeof s.id !== "string" || !ID_RE.test(s.id)) return { ok: false, error: "every step needs an id matching [A-Za-z0-9][A-Za-z0-9._-]*" };
    if (ids.has(s.id)) return { ok: false, error: `duplicate step id '${s.id}'` };
    ids.add(s.id);
    if (typeof s.lane !== "string" || !(s.lane in lanes || s.lane in BUILTIN_LANES)) return { ok: false, error: `step '${s.id}': lane '${redact(String(s.lane)).slice(0, 40)}' is not built-in (${Object.keys(BUILTIN_LANES).join(", ")}) and not defined in plan.lanes` };
    if (typeof s.prompt !== "string" || !s.prompt.trim()) return { ok: false, error: `step '${s.id}': prompt is empty` };
    if (s.timeoutSec !== undefined && !(Number.isFinite(s.timeoutSec) && s.timeoutSec > 0 && s.timeoutSec <= 86_400)) return { ok: false, error: `step '${s.id}': timeoutSec must be 1..86400` };
    if (s.memoryMax !== undefined && !MEM_RE.test(s.memoryMax)) return { ok: false, error: `step '${s.id}': memoryMax like 512M or 2G` };
    if (s.worktree !== undefined && typeof s.worktree !== "boolean" && typeof s.worktree !== "string") return { ok: false, error: `step '${s.id}': worktree is true or a repo path` };
    if (s.worktree && lanes[s.lane]?.ssh !== undefined) return { ok: false, error: `step '${s.id}': a worktree is local; it cannot go with an ssh lane` };
  }
  for (const s of p.steps) for (const d of s.depends ?? []) if (!ids.has(d)) return { ok: false, error: `step '${s.id}' depends on unknown step '${d}'` };
  for (const s of p.steps) {
    if (s.from === undefined) continue;
    if (typeof s.from !== "string" || !(s.depends ?? []).includes(s.from)) return { ok: false, error: `step '${s.id}': from '${redact(String(s.from)).slice(0, 40)}' must be one of its depends` };
    if (!s.worktree) return { ok: false, error: `step '${s.id}': from needs a worktree on this step` };
    if (!p.steps.find((x) => x.id === s.from)?.worktree) return { ok: false, error: `step '${s.id}': from '${s.from}' has no worktree, so it has no result commit` };
  }
  // cycles
  const dep = new Map(p.steps.map((s) => [s.id, s.depends ?? []]));
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => { if (state.get(id) === 2) return false; if (state.get(id) === 1) return true; state.set(id, 1); for (const d of dep.get(id)!) if (visit(d)) return true; state.set(id, 2); return false; };
  for (const s of p.steps) if (visit(s.id)) return { ok: false, error: "plan.steps depend on each other in a cycle" };
  return { ok: true, plan: p };
}

/** A step that names only a role runs on the lane the plan maps that role to (validatePlan has already refused unknown or disagreeing ones). */
export function resolveRoles(plan: Plan): void {
  for (const s of plan.steps) if (s.role !== undefined && s.lane === undefined && plan.roles?.[s.role]) s.lane = plan.roles[s.role]!;
}

export type SystemdProbe =() => boolean;
let systemdCache: boolean | undefined;
/** `systemd-run --user --scope` works here (cached: the probe starts a real scope). */
export function systemdRunAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env && systemdCache !== undefined) return systemdCache;
  const r = spawnSync("systemd-run", ["--user", "--scope", "-q", "true"], { env, timeout: 5000, stdio: "ignore" });
  const ok = r.status === 0;
  if (env === process.env) systemdCache = ok;
  return ok;
}

export type StepPlan =
  | { ok: true; argv: string[]; host?: string; remote?: string }
  | { ok: false; reason: string };

export function argvFor(plan: Plan, s: PlanStep): StepPlan {
  const lane = plan.lanes?.[s.lane];
  if (lane?.ssh !== undefined) return { ok: true, argv: ["ssh", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...(lane.user ? ["-l", lane.user] : []), ...(lane.port ? ["-p", String(lane.port)] : []), lane.ssh, s.prompt], host: hostLabel(lane), remote: s.prompt };
  const base = lane?.command ?? BUILTIN_LANES[s.lane];
  if (!base) return { ok: false, reason: `no command for lane '${s.lane}'` };
  // A claude lane reports its tokens and cost only as JSON; ask for it unless the lane already chose an output format.
  if (baseName(base[0]!) === "claude" && !base.some((a) => a === "--output-format" || a.startsWith("--output-format="))) return { ok: true, argv: [base[0]!, "--output-format", "json", ...base.slice(1), s.prompt] };
  return { ok: true, argv: [...base, s.prompt] };
}

/** `user@host[:port]` as shown in state and receipts. */
export const hostLabel = (l: LaneDef): string => `${l.user ? `${l.user}@` : ""}${l.ssh}${l.port ? `:${l.port}` : ""}`;

// ── usage reported by a lane ─────────────────────────────────────────────────

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const ZERO: Usage = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, costUsd: null };
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b; if (!b) return a;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheCreate: a.cacheCreate + b.cacheCreate, costUsd: a.costUsd === null && b.costUsd === null ? null : Math.round(((a.costUsd ?? 0) + (b.costUsd ?? 0)) * 1e9) / 1e9, ...(a.turns !== undefined || b.turns !== undefined ? { turns: (a.turns ?? 0) + (b.turns ?? 0) } : {}) };
}

/** Parses claude's `--output-format json` result (one object, or an event array, possibly followed by noise): the answer text and what the CLI reported. Anything else is null — nothing is guessed. */
export function parseClaudeResult(text: string): { result: string; usage: Usage; isError: boolean } | null {
  const candidates: unknown[] = [];
  const t = text.trim();
  if (!t) return null;
  try { candidates.push(JSON.parse(t)); } catch {
    const lines = t.split("\n");
    for (let i = lines.length - 1; i >= 0 && candidates.length < 3; i--) { const l = lines[i]!.trim(); if (l.startsWith("{")) { try { candidates.push(JSON.parse(l)); } catch { /* not json */ } } }
  }
  for (const c of candidates) {
    const objs = Array.isArray(c) ? [...c].reverse() : [c];
    for (const o of objs) {
      if (!o || typeof o !== "object" || (o as { type?: unknown }).type !== "result") continue;
      const r = o as { result?: unknown; usage?: Record<string, unknown>; total_cost_usd?: unknown; num_turns?: unknown; is_error?: unknown };
      if (!r.usage || typeof r.usage !== "object") continue;
      const cost = typeof r.total_cost_usd === "number" && Number.isFinite(r.total_cost_usd) && r.total_cost_usd >= 0 ? r.total_cost_usd : null;
      return { result: typeof r.result === "string" ? r.result : "", isError: r.is_error === true, usage: { ...ZERO, input: num(r.usage.input_tokens), output: num(r.usage.output_tokens), cacheRead: num(r.usage.cache_read_input_tokens), cacheCreate: num(r.usage.cache_creation_input_tokens), costUsd: cost, ...(typeof r.num_turns === "number" ? { turns: r.num_turns } : {}) } };
    }
  }
  return null;
}

// ── lane availability, launch env, launch gate ───────────────────────────────

export type LaneProbe = { lane: string; available: boolean; detail: string };
const NESTED_CLAUDE_VARS = ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_PID"];
const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);
const shq = (a: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

/** The environment a lane's process gets: the parent session's own variables never leak into a child `claude` (it must not attach to, or reuse the socket of, the session that launched it). Credentials are untouched. */
export function laneEnv(binary: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (baseName(binary) !== "claude") return env;
  const out = { ...env };
  for (const k of NESTED_CLAUDE_VARS) delete out[k];
  return out;
}

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  if (bin.includes("/")) { try { accessSync(bin, constants.X_OK); return true; } catch { return false; } }
  for (const d of (env.PATH ?? "").split(":")) { if (!d) continue; try { accessSync(join(d, bin), constants.X_OK); return true; } catch { /* next */ } }
  return false;
}

/** Can this lane run at all right now? Never fakes a yes: a missing binary or a logged-out codex/claude is `unavailable`, and ssh is reported as not probed (probing would open a connection). */
export function probeLane(plan: Plan, lane: string, env: NodeJS.ProcessEnv = process.env, opts: { ssh?: boolean } = {}): LaneProbe {
  const def = plan.lanes?.[lane];
  if (def?.ssh !== undefined) {
    if (!opts.ssh) return { lane, available: true, detail: `ssh ${hostLabel(def)}: not probed (no connection opened; --probe-ssh opens one)` };
    // Opt-in: one BatchMode connection running `true`. A host that needs a password or an unknown host key is unavailable, not guessed.
    const r = spawnSync("ssh", ["-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", ...(def.user ? ["-l", def.user] : []), ...(def.port ? ["-p", String(def.port)] : []), def.ssh, "true"], { env, encoding: "utf8", timeout: 15_000 });
    return r.status === 0 ? { lane, available: true, detail: `ssh ${hostLabel(def)}: reachable (key auth)` } : { lane, available: false, detail: `ssh ${hostLabel(def)}: not reachable (${redact(`${r.stderr ?? ""}`.trim().split("\n").slice(-1)[0] ?? "no answer").slice(0, 100)})` };
  }
  const base = def?.command ?? BUILTIN_LANES[lane];
  if (!base) return { lane, available: false, detail: "no command defined" };
  const bin = base[0]!;
  if (!onPath(bin, env)) return { lane, available: false, detail: `'${redact(bin).slice(0, 60)}' not found on PATH` };
  const kind = baseName(bin);
  if (kind === "codex") {
    const r = spawnSync(bin, ["login", "status"], { env, encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? { lane, available: true, detail: "codex logged in" } : { lane, available: false, detail: `codex not logged in (${redact(`${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").find((l) => /not logged in/i.test(l)) ?? "login status failed").trim().slice(0, 80)})` };
  }
  if (kind === "claude") {
    const r = spawnSync(bin, ["auth", "status", "--json"], { env: laneEnv(bin, env), encoding: "utf8", timeout: 15_000 });
    let logged = false;
    try { logged = (JSON.parse(r.stdout ?? "{}") as { loggedIn?: boolean }).loggedIn === true; } catch { /* not json */ }
    return logged ? { lane, available: true, detail: "claude logged in" } : { lane, available: false, detail: "claude not logged in (run /login, or set CLAUDE_CODE_OAUTH_TOKEN)" };
  }
  return { lane, available: true, detail: `${kind} found on PATH` };
}

export type RunDeps = {
  ledger: Ledger; home?: string; env?: NodeJS.ProcessEnv; policy?: Policy; now?: () => Date; sessionId?: string; cwd?: string;
  /** Tests: force/deny the systemd-run wrapper instead of probing. */
  systemd?: boolean;
  /** Tests: stand in for the real availability probe. */
  probe?: (lane: string) => LaneProbe;
  /** Tests: shrink the retry wait. */
  sleep?: (ms: number) => Promise<void>;
  onUpdate?: (s: RunState) => void;
};

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

const newRunId = (now: Date): string => `fr-${now.getTime().toString(36)}-${randomBytes(2).toString("hex")}`;

type Git = { ok: boolean; out: string };
const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv): Git => {
  const r = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", timeout: 30_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};

/** Runs the plan to completion (or budget). Resolves with the final state; every transition is persisted and receipted first. */
export async function runPlan(plan: Plan, deps: RunDeps): Promise<RunState> {
  resolveRoles(plan);
  const home = deps.home ?? opengateHome();
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const sessionId = deps.sessionId ?? "fleet-run";
  const policy = deps.policy ?? loadPolicy({ home });
  const planText = JSON.stringify(plan);
  const runId = newRunId(now());
  const dir = runDir(home, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "plan.json"), JSON.stringify(plan, null, 2), { mode: 0o600 });
  const st: RunState = {
    runId, name: redact(plan.name ?? "plan").slice(0, 80), status: "running", startedAt: now().toISOString(), planSha256: sha(planText),
    budget: { ...(plan.budget?.maxSteps !== undefined ? { maxSteps: plan.budget.maxSteps } : {}), ...(plan.budget?.maxSeconds !== undefined ? { maxSeconds: plan.budget.maxSeconds } : {}) },
    steps: plan.steps.map((s) => ({ id: s.id, lane: s.lane, ...(s.role ? { role: s.role } : {}), status: "pending" as StepStatus, ...(plan.lanes?.[s.lane]?.ssh ? { host: hostLabel(plan.lanes[s.lane]!) } : {}) })),
    rev: 0,
  };
  const persist = (): void => { st.rev++; writeAtomic(join(dir, "state.json"), JSON.stringify(st)); deps.onUpdate?.(st); };
  const receipt = (eventType: string, payload: Record<string, unknown>): void => { deps.ledger.append({ agent: "opengate", sessionId, eventType, ...(deps.cwd ? { cwd: deps.cwd } : {}), payload: { runId, ...payload } }); };
  const stateOf = (id: string): StepState => st.steps.find((x) => x.id === id)!;
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const probes = new Map<string, LaneProbe>();

  receipt("FleetRunStarted", { name: st.name, planSha256: st.planSha256, steps: plan.steps.length, lanes: [...new Set(plan.steps.map((s) => s.lane))], budget: st.budget, maxParallel: plan.maxParallel ?? 1 });
  persist();

  const startedMs = now().getTime();
  const maxParallel = plan.maxParallel ?? 1;
  let launched = 0;
  let overBudget = false;
  const running = new Map<string, Promise<void>>();
  const kills = new Set<() => void>();
  const deadline = st.budget.maxSeconds !== undefined ? setTimeout(() => { overBudget = true; for (const k of kills) k(); for (const w of [...wakers]) w(); }, st.budget.maxSeconds * 1000) : null;

  const wakers = new Set<() => void>();
  const sleepUnlessOverBudget = (ms: number): Promise<void> => new Promise((resolve) => { const w = (): void => { clearTimeout(t); wakers.delete(w); resolve(); }; const t = setTimeout(w, ms); wakers.add(w); });
  const finish = (s: StepState, status: StepStatus, extra: Partial<StepState> = {}): void => {
    Object.assign(s, extra, { status, endedAt: now().toISOString() });
    receipt("FleetStepFinished", {
      step: s.id, lane: s.lane, ...(s.role ? { role: s.role } : {}), status, ...(s.host ? { host: s.host } : {}), ...(s.usage ? { usage: s.usage } : {}), ...(s.unmetered ? { unmetered: s.unmetered } : {}), attempts: s.attempts ?? 0, exit: s.exit ?? null, ...(s.signal ? { signal: s.signal } : {}), timedOut: s.timedOut === true, durationMs: s.durationMs ?? 0,
      ...(s.log ? { log: s.log, logSha256: s.logSha256, bytes: s.bytes } : {}), ...(s.worktree ? { worktree: s.worktree, branch: s.branch, changedFiles: s.changedFiles, ...(s.fromStep ? { from: s.fromStep } : {}), ...(s.resultCommit ? { resultCommit: s.resultCommit } : {}) } : {}),
      ...(s.memoryCap ? { memoryCap: s.memoryCap } : {}), ...(s.judged ? { judged: s.judged } : {}), ...(s.reason ? { reason: s.reason } : {}),
    });
    persist();
  };

  /** Run `step` on `fb.lane` after the lane it asked for could not serve it: one hop, same worktree, every gate/probe check repeated for the new lane. */
  type Fallback = { from: string; kind: string; detail: string };
  const fallbackFor = (step: PlanStep): string | undefined => step.fallback ?? plan.fallbacks?.[step.lane];
  const execute = async (step: PlanStep, fb?: Fallback): Promise<void> => {
    const s = stateOf(step.id);
    /** Hand the step to its fallback lane, if it has one and this is not already the fallback. */
    const fallBack = async (kind: string, detail: string): Promise<boolean> => {
      const to = fb ? undefined : fallbackFor(step);
      if (!to || overBudget) return false;
      receipt("FleetStepFallback", { step: step.id, from: step.lane, to, kind, reason: redact(detail).slice(0, 200), attempts: s.attempts ?? 0 });
      s.requestedLane ??= step.lane;
      s.fallbackReason = redact(`${kind}: ${detail}`).slice(0, 200);
      s.lane = to;
      persist();
      await execute({ ...step, lane: to, fallback: undefined }, { from: step.lane, kind, detail });
      return true;
    };
    const ap = argvFor(plan, step);
    if (!ap.ok) { finish(s, "abandoned", { reason: ap.reason }); return; }
    // ssh: the LOCAL gate judges the remote command, and the ssh line, before anything leaves this machine.
    if (ap.host) {
      s.judged = "local-gate";
      for (const [label, command] of [["remote command", ap.remote!], ["ssh line", `${ap.argv.slice(0, -1).map(shq).join(" ")} ${ap.remote}`]] as const) {
        const d = decideLayered(policy, null, "Bash", { command }, undefined, "fleet");
        if (d.action !== "allow") { finish(s, "abandoned", { reason: redact(`local gate ${d.action}s the ${label}: ${d.reason}`).slice(0, 300) }); return; }
      }
    }
    else {
      // Local lanes are judged too: the launch command (binary + flags; the prompt is an argument for the agent, not shell text).
      const launch = ap.argv.slice(0, -1).map(shq).join(" ");
      const d = decideLayered(policy, null, "Bash", { command: launch }, undefined, "fleet");
      s.judged = "local-gate";
      if (d.action !== "allow") { finish(s, "abandoned", { reason: redact(`local gate ${d.action}s the lane command: ${d.reason}`).slice(0, 300) }); return; }
    }
    let probe = probes.get(step.lane);
    if (!probe) { probe = (deps.probe ?? ((l: string) => probeLane(plan, l, env)))(step.lane); probes.set(step.lane, probe); }
    if (!probe.available) {
      if (await fallBack("unavailable", probe.detail)) return;
      finish(s, "abandoned", { reason: redact(`lane unavailable: ${probe.detail}`).slice(0, 300) }); return;
    }
    let cwd = step.cwd ?? deps.cwd ?? process.cwd();
    if (fb && s.worktree) cwd = s.worktree;
    else if (step.worktree) {
      const repo = typeof step.worktree === "string" ? step.worktree : cwd;
      const top = git(repo, ["rev-parse", "--show-toplevel"], env);
      if (!top.ok) { finish(s, "abandoned", { reason: `worktree: ${redact(top.out).slice(0, 160)}` }); return; }
      const path = join(dir, `wt-${step.id}`);
      const branch = `fleet/${runId}-${step.id}`;
      let base = "HEAD";
      if (step.from) {
        const rc = stateOf(step.from).resultCommit;
        if (!rc) { finish(s, "abandoned", { reason: `from '${step.from}': predecessor left no result commit` }); return; }
        base = rc; s.fromStep = step.from;
      }
      const add = git(top.out, ["worktree", "add", "-b", branch, path, base], env);
      if (!add.ok) { finish(s, "abandoned", { reason: `git worktree add failed: ${redact(add.out).slice(0, 160)}` }); return; }
      s.worktree = path; s.branch = branch; cwd = path;
    }
    let argv = ap.argv;
    if (step.memoryMax) {
      const sd = deps.systemd ?? systemdRunAvailable(env);
      s.memoryCap = sd ? "systemd-run" : "unavailable";
      if (sd) argv = ["systemd-run", "--user", "--scope", "-q", "-p", `MemoryMax=${step.memoryMax}`, "--", ...argv];
    }
    const attemptsBefore = s.attempts ?? 0;
    const maxAttempts = attemptsBefore + 1 + (step.retries ?? plan.retries ?? 0);
    const baseBackoff = step.backoffSec ?? plan.backoffSec ?? DEFAULT_BACKOFF_SEC;
    const timeoutSec = step.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    const first = !fb || s.startedAt === undefined; // a fallback from the probe stage is the step's first launch
    if (first) { s.startedAt = now().toISOString(); s.attempts = 0; s.attemptLog = []; launched++; }
    s.status = "running";
    if (first) receipt("FleetStepStarted", { step: step.id, lane: step.lane, ...(step.role ? { role: step.role } : {}), ...(ap.host ? { host: ap.host, judged: "local-gate" } : {}), promptSha256: sha(step.prompt), promptPreview: redact(step.prompt).slice(0, 120), ...(s.worktree ? { worktree: s.worktree, branch: s.branch } : {}), ...(s.memoryCap ? { memoryCap: s.memoryCap } : {}), timeoutSec, maxAttempts, ...(fallbackFor(step) ? { fallback: fallbackFor(step) } : {}) });
    persist();

    type Res = { code: number | null; signal: string | null; timedOut: boolean; err?: string };
    const attempt = async (n: number): Promise<Res> => {
      const logPath = join(dir, n === 1 ? `${step.id}.log` : `${step.id}.a${n}.log`);
      s.log = logPath;
      const fd = openSync(logPath, "w", 0o600);
      let bytes = 0;
      const logHash = createHash("sha256");
      const writeLog = (text: string): void => { if (bytes >= LOG_CAP) return; const b = Buffer.from(text); const room = LOG_CAP - bytes; const slice = b.length > room ? b.subarray(0, room) : b; writeSync(fd, slice); logHash.update(slice); bytes += slice.length; };
      const t0 = Date.now();
      let rawOut = "";
      const result = await new Promise<Res>((resolve) => {
        let timedOut = false;
        let child;
        try {
          child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...laneEnv(ap.argv[0]!, env), OPENGATE_FLEET_RUN: runId, OPENGATE_FLEET_STEP: step.id, OPENGATE_FLEET_LANE: step.lane, OPENGATE_FLEET_ATTEMPT: String(n) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        } catch (err) { resolve({ code: null, signal: null, timedOut: false, err: String((err as Error).message) }); return; }
        const bufs = new Map<string, string>();
        const feed = (tag: string) => (chunk: Buffer): void => {
          if (tag === "o" && rawOut.length < USAGE_SCAN_CAP) rawOut += chunk.toString("utf8");
          const text = (bufs.get(tag) ?? "") + chunk.toString("utf8");
          const cut = text.lastIndexOf("\n");
          if (cut < 0) { bufs.set(tag, text.length > 65_536 ? (writeLog(`${redact(text)}\n`), "") : text); return; }
          bufs.set(tag, text.slice(cut + 1));
          writeLog(`${redact(text.slice(0, cut + 1))}`);
        };
        child.stdout!.on("data", feed("o"));
        child.stderr!.on("data", feed("e"));
        const kill = (): void => {
          timedOut = true;
          try { process.kill(-child.pid!, "SIGTERM"); } catch { /* already gone */ }
          setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 2000).unref();
        };
        kills.add(kill);
        const timer = setTimeout(kill, timeoutSec * 1000);
        let settled = false;
        const done = (code: number | null, signal: string | null, err?: string): void => {
          if (settled) return; settled = true;
          clearTimeout(timer); kills.delete(kill);
          for (const v of bufs.values()) if (v) writeLog(`${redact(v)}\n`);
          resolve({ code, signal, timedOut, ...(err ? { err } : {}) });
        };
        child.on("error", (e) => done(null, null, e.message));
        child.on("close", (code, signal) => done(code, signal));
      });
      closeSync(fd);
      s.durationMs = Date.now() - t0;
      s.bytes = bytes;
      s.logSha256 = logHash.digest("hex");
      try { s.summary = redact(readFileSync(logPath, "utf8").trim().split("\n").slice(-1)[0] ?? "").slice(0, 200); } catch { /* no log */ }
      const reported = rawOut ? parseClaudeResult(rawOut) : null;
      if (reported) s.summary = redact(reported.result.trim().split("\n").slice(-1)[0] ?? "").slice(0, 200);
      lastUsage = reported?.usage;
      return result;
    };
    let lastUsage: Usage | undefined;

    let result: Res = { code: null, signal: null, timedOut: false };
    let failure: FailureKind | undefined;
    for (let n = attemptsBefore + 1; n <= maxAttempts; n++) {
      result = await attempt(n);
      const outcome: AttemptOutcome = result.err ? "error" : result.timedOut ? "timeout" : result.code === 0 ? "done" : "failed";
      // Only a lane that ran and failed (or hung) is worth another go. A start error is deterministic, the gate said no, the run budget is spent: none of those is retried.
      // A failure the lane itself calls permanent (usage limit, logged out, unknown model) is not retried on that lane: the same call cannot succeed.
      failure = outcome === "failed" ? classifyFailure(tailOf(s.log)) : undefined;
      const retry = (outcome === "failed" || outcome === "timeout") && n < maxAttempts && !overBudget && !(failure && PERMANENT_FAILURES.has(failure));
      const wait = retry ? backoffMs(baseBackoff, n) : undefined;
      const rec: Attempt = { n, outcome, ...(failure ? { failure } : {}), exit: result.code, ...(result.signal ? { signal: result.signal } : {}), durationMs: s.durationMs ?? 0, ...(wait !== undefined ? { backoffMs: wait } : {}), ...(s.log ? { log: s.log } : {}), ...(lastUsage ? { usage: lastUsage } : {}) };
      if (lastUsage) s.usage = addUsage(s.usage, lastUsage);
      s.attempts = n;
      s.attemptLog!.push(rec);
      receipt("FleetStepAttempt", { step: step.id, lane: step.lane, ...(step.role ? { role: step.role } : {}), attempt: n, of: maxAttempts, outcome, ...(failure ? { failure } : {}), ...(lastUsage ? { usage: lastUsage } : {}), exit: result.code, ...(result.signal ? { signal: result.signal } : {}), durationMs: rec.durationMs, ...(s.log ? { log: s.log, logSha256: s.logSha256, bytes: s.bytes } : {}), ...(wait !== undefined ? { backoffMs: wait } : {}), willRetry: retry });
      persist();
      if (!retry) break;
      await (deps.sleep ?? sleepUnlessOverBudget)(wait!);
      if (overBudget) break;
    }
    if (failure && PERMANENT_FAILURES.has(failure) && !result.timedOut && !result.err && await fallBack(failure, `${step.lane} ${failure}`)) return;
    if (s.worktree) {
      const sts = git(s.worktree, ["status", "--porcelain"], env);
      s.changedFiles = sts.ok && sts.out ? sts.out.split("\n").length : 0;
      // A successor starts from this commit: seal the step's work on its own branch (only when someone asked for it).
      if (!result.err && !result.timedOut && result.code === 0 && plan.steps.some((x) => x.from === step.id)) {
        if (sts.ok && sts.out) {
          git(s.worktree, ["add", "-A"], env);
          git(s.worktree, ["-c", "user.name=opengate-fleet", "-c", "user.email=fleet@opengate.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `fleet ${runId} step ${step.id}`], env);
        }
        const head = git(s.worktree, ["rev-parse", "HEAD"], env);
        if (head.ok) s.resultCommit = head.out;
      }
    }
    // Attempts that ran but reported nothing (killed, timed out) are said, not priced; only for a lane that reports at all.
    if (s.usage) { const u = s.attemptLog!.filter((a) => !a.usage).length; if (u) s.unmetered = u; }
    const reasonSuffix = failure && result.code !== 0 ? ` [${failure}]` : "";
    const tries = (s.attempts! > 1 ? ` (after ${s.attempts} attempts)` : "") + reasonSuffix;
    const sig = result.signal ? { signal: result.signal } : {};
    if (result.err) finish(s, "abandoned", { exit: null, reason: redact(`could not start: ${result.err}`).slice(0, 200) });
    else if (result.timedOut) finish(s, "timeout", { exit: result.code, ...sig, timedOut: true, reason: (overBudget ? "run budget (maxSeconds) reached" : `timed out after ${timeoutSec}s`) + tries });
    else finish(s, result.code === 0 ? "done" : "failed", { exit: result.code, ...sig, ...(result.code === 0 ? {} : { reason: (result.signal ? `killed by ${result.signal}` : `exit ${result.code}`) + tries }) });
  };

  const skip = (s: StepState, reason: string): void => { finish(s, "skipped", { reason }); };

  while (true) {
    // settle what can no longer run
    for (const step of plan.steps) {
      const s = stateOf(step.id);
      if (s.status !== "pending") continue;
      const deps2 = (step.depends ?? []).map(stateOf);
      const bad = deps2.find((d) => ["failed", "timeout", "abandoned", "skipped"].includes(d.status));
      if (bad) { skip(s, `dependency '${bad.id}' ${bad.status}`); continue; }
      if (overBudget) { skip(s, "run budget (maxSeconds) reached"); continue; }
      if (st.budget.maxSteps !== undefined && launched >= st.budget.maxSteps && !running.has(step.id)) { overBudget = true; skip(s, `run budget (maxSteps ${st.budget.maxSteps}) reached`); continue; }
    }
    // launch what is ready
    for (const step of plan.steps) {
      if (running.size >= maxParallel) break;
      const s = stateOf(step.id);
      if (s.status !== "pending" || overBudget) continue;
      if (!(step.depends ?? []).every((d) => stateOf(d).status === "done")) continue;
      if (st.budget.maxSteps !== undefined && launched >= st.budget.maxSteps) continue;
      s.status = "running"; // claimed
      const p = execute(byId.get(step.id)!).catch((err) => { finish(s, "abandoned", { reason: redact(String((err as Error).message)).slice(0, 200) }); }).finally(() => { running.delete(step.id); });
      running.set(step.id, p);
    }
    if (!running.size) {
      if (st.steps.some((x) => x.status === "pending")) { for (const s of st.steps) if (s.status === "pending") skip(s, "run budget reached"); }
      break;
    }
    await Promise.race(running.values());
  }
  if (deadline) clearTimeout(deadline);
  const counts: Record<string, number> = {};
  for (const s of st.steps) counts[s.status] = (counts[s.status] ?? 0) + 1;
  st.status = overBudget ? "budget-exceeded" : st.steps.every((s) => s.status === "done") ? "done" : "failed";
  st.endedAt = now().toISOString();
  const totalAttempts = st.steps.reduce((n, x) => n + (x.attempts ?? 0), 0);
  const retried = st.steps.filter((x) => (x.attempts ?? 0) > 1).length;
  const recovered = st.steps.filter((x) => (x.attempts ?? 0) > 1 && x.status === "done").length;
  const usage = st.steps.reduce<Usage | undefined>((a, x) => addUsage(a, x.usage), undefined);
  receipt("FleetRunFinished", { status: st.status, counts, durationMs: Date.now() - startedMs, attempts: totalAttempts, retried, recovered, ...(usage ? { usage } : {}) });
  try { writeAtomic(join(dir, "results.json"), JSON.stringify(collectResults(st), null, 2)); } catch { /* results are a convenience; the state file is the record */ }
  persist();
  return st;
}

// ── status / logs ────────────────────────────────────────────────────────────

export function readRun(home: string, runId: string): RunState | null {
  if (!/^fr-[a-z0-9]+-[0-9a-f]{4}$/.test(runId)) return null;
  try { return JSON.parse(readFileSync(join(runDir(home, runId), "state.json"), "utf8")) as RunState; } catch { return null; }
}

export function listRuns(home: string, limit = 20): RunState[] {
  let names: string[];
  try { names = readdirSync(fleetDir(home)).filter((n) => n.startsWith("fr-")).sort().reverse(); } catch { return []; }
  const out: RunState[] = [];
  for (const n of names) { const r = readRun(home, n); if (r) out.push(r); if (out.length >= limit) break; }
  return out;
}

/** Latest run id, or the one the caller named (a unique prefix is enough). */
export function resolveRun(home: string, ref: string | undefined): RunState | { error: string } {
  const all = listRuns(home, 200);
  if (!all.length) return { error: "no fleet runs yet (opengate fleet run <plan.json>)" };
  if (!ref) return all[0]!;
  const hits = all.filter((r) => r.runId === ref || r.runId.startsWith(ref));
  return hits.length === 1 ? hits[0]! : { error: hits.length ? `ambiguous run '${redact(ref)}'` : `no run '${redact(ref)}'` };
}

export function renderRun(r: RunState): string {
  const head = `${r.runId}  ${r.name}  ${r.status}  started ${r.startedAt.slice(0, 19)}Z${r.endedAt ? `  ended ${r.endedAt.slice(11, 19)}Z` : ""}`;
  const rows = r.steps.map((s) => `  ${s.status.padEnd(9)} ${s.id.padEnd(14)} ${(s.requestedLane ? `${s.requestedLane}->${s.lane}` : s.lane).padEnd(8)}${s.role ? ` <${s.role}>` : ""}${s.host ? ` @${s.host}` : ""}${s.durationMs !== undefined ? `  ${(s.durationMs / 1000).toFixed(1)}s` : ""}${(s.attempts ?? 0) > 1 ? `  x${s.attempts}` : ""}${s.reason ? `  — ${s.reason}` : ""}${s.branch ? `  [${s.branch}${s.changedFiles ? `, ${s.changedFiles} changed` : s.status === "done" && s.changedFiles === 0 ? ", no changes" : ""}]` : ""}`);
  const crew = renderCrew(r);
  return [head, ...rows, ...(crew ? ["", crew] : [])].join("\n");
}

// ── crew + results ───────────────────────────────────────────────────────────

export type CrewRow = { lane: string; steps: number; done: number; failed: number; timeout: number; abandoned: number; skipped: number; attempts: number; retries: number; recovered: number; avgMs: number | null; /** What the lanes reported for this row (sum of metered attempts); absent when none reported. */ usage?: Usage; /** Attempts that ran but reported nothing (killed/timed out) in steps that otherwise reported. */ unmetered?: number; /** Role rows only: the lanes that role ran on. */ lanes?: string[] };

/** Per-lane roll-up of a run: who did what, who needed retries, how long a finished attempt took. */
export function crewSummary(r: RunState): CrewRow[] { return rollup(r, (s) => s.lane); }

/** Same roll-up keyed by role (`lane` holds the role name; steps without a role are grouped as "(none)"). Empty when no step has a role. */
export function roleCrewSummary(r: RunState): CrewRow[] {
  if (!r.steps.some((s) => s.role)) return [];
  return rollup(r, (s) => s.role ?? "(none)", true);
}

/** Totals for the whole run, by lane-agnostic sum of what lanes reported. */
export function runUsage(r: RunState): { usage: Usage | undefined; unmetered: number; meteredSteps: number } {
  let usage: Usage | undefined; let unmetered = 0; let meteredSteps = 0;
  for (const s of r.steps) { if (s.usage) { usage = addUsage(usage, s.usage); meteredSteps++; } unmetered += s.unmetered ?? 0; }
  return { usage, unmetered, meteredSteps };
}

function rollup(r: RunState, keyOf: (s: StepState) => string, withLanes = false): CrewRow[] {
  const by = new Map<string, CrewRow & { ms: number[] }>();
  for (const s of r.steps) {
    const key = keyOf(s);
    const row = by.get(key) ?? { lane: key, steps: 0, done: 0, failed: 0, timeout: 0, abandoned: 0, skipped: 0, attempts: 0, retries: 0, recovered: 0, avgMs: null, ms: [], ...(withLanes ? { lanes: [] as string[] } : {}) };
    by.set(key, row);
    if (withLanes && !row.lanes!.includes(s.lane)) row.lanes!.push(s.lane);
    if (s.usage) { row.usage = addUsage(row.usage, s.usage); if (s.unmetered) row.unmetered = (row.unmetered ?? 0) + s.unmetered; }
    row.steps++;
    if (s.status === "done") row.done++; else if (s.status === "failed") row.failed++; else if (s.status === "timeout") row.timeout++; else if (s.status === "abandoned") row.abandoned++; else if (s.status === "skipped") row.skipped++;
    const a = s.attempts ?? 0;
    row.attempts += a;
    if (a > 1) { row.retries += a - 1; if (s.status === "done") row.recovered++; }
    for (const at of s.attemptLog ?? []) if (at.outcome === "done") row.ms.push(at.durationMs);
  }
  return [...by.values()].map(({ ms, ...row }) => ({ ...row, avgMs: ms.length ? Math.round(ms.reduce((x, y) => x + y, 0) / ms.length) : null }));
}

/** "in 1,234 out 56 (cache r 100/w 20), $0.0123" — what the lane reported; "—" when nothing did. */
export function fmtUsage(u: Usage | undefined, unmetered = 0): string {
  if (!u) return "usage —";
  const n = (x: number): string => x.toLocaleString("en-US");
  return `in ${n(u.input)} out ${n(u.output)}${u.cacheRead || u.cacheCreate ? ` (cache r ${n(u.cacheRead)}/w ${n(u.cacheCreate)})` : ""}${u.costUsd === null ? "" : `, $${u.costUsd.toFixed(4)}`}${unmetered ? `, ${unmetered} attempt(s) unmetered` : ""}`;
}

export function renderCrew(r: RunState): string {
  const rows = crewSummary(r);
  if (!rows.length || rows.every((x) => x.attempts === 0 && x.abandoned === 0)) return "";
  const line = (x: CrewRow, label: string): string => `  ${label.padEnd(10)} ${x.done}/${x.steps} done  attempts ${x.attempts}  retries ${x.retries} (recovered ${x.recovered})  failed ${x.failed} timeout ${x.timeout} abandoned ${x.abandoned} skipped ${x.skipped}  avg ${x.avgMs === null ? "-" : `${(x.avgMs / 1000).toFixed(1)}s`}${x.usage ? `  ${fmtUsage(x.usage, x.unmetered)}` : ""}`;
  const roles = roleCrewSummary(r);
  const total = runUsage(r);
  return [
    ...(roles.length ? ["crew by role:", ...roles.map((x) => line(x, x.lane) + `  [${x.lanes!.join(",")}]`), ""] : []),
    "crew:", ...rows.map((x) => line(x, x.lane)),
    ...(total.usage ? [`usage (as reported by the lanes, ${total.meteredSteps}/${r.steps.length} steps metered): ${fmtUsage(total.usage, total.unmetered)}`] : []),
  ].join("\n");
}

export type StepResult = { id: string; lane: string; role?: string; status: StepStatus; attempts: number; exit: number | null | undefined; durationMs: number | undefined; logSha256: string | undefined; reason: string | undefined; output: string; usage?: Usage; unmetered?: number };

/** What each step produced: for a claude JSON lane the answer text, otherwise the tail of its last attempt's log (already redacted when written; redacted again here). */
export function collectResults(r: RunState, tail = 40): StepResult[] {
  return r.steps.map((s) => {
    let output = "";
    if (s.log) {
      try {
        const text = readFileSync(s.log, "utf8");
        const rep = s.usage ? parseClaudeResult(text) : null;
        output = redact((rep ? rep.result : text).trimEnd().split("\n").slice(-tail).join("\n"));
      } catch { /* log gone */ }
    }
    return { id: s.id, lane: s.lane, ...(s.role ? { role: s.role } : {}), status: s.status, attempts: s.attempts ?? 0, exit: s.exit, durationMs: s.durationMs, logSha256: s.logSha256, reason: s.reason, output, ...(s.usage ? { usage: s.usage } : {}), ...(s.unmetered ? { unmetered: s.unmetered } : {}) };
  });
}

export function renderRuns(rs: RunState[]): string {
  return rs.length ? rs.map((r) => `${r.runId}  ${r.status.padEnd(15)} ${r.name}  ${r.steps.filter((s) => s.status === "done").length}/${r.steps.length} done  ${r.startedAt.slice(0, 19)}Z`).join("\n") : "no fleet runs yet (opengate fleet run <plan.json>)";
}

export function readLog(home: string, r: RunState, stepId: string, tail?: number): string | null {
  const s = r.steps.find((x) => x.id === stepId);
  if (!s?.log) return null;
  try {
    const t = readFileSync(s.log, "utf8");
    return tail ? t.split("\n").slice(-tail).join("\n") : t;
  } catch { return null; }
}

/** Panel payload: recent runs, newest first, no prompts. */
export function fleetRunsView(home: string): { runs: RunState[]; rev: number } {
  const runs = listRuns(home, 10);
  return { runs, rev: runs.reduce((n, r) => n + r.rev, 0) + runs.length * 1000 };
}
