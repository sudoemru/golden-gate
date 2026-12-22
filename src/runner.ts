/**
 * The runner: `opengate todo --run` actually executes a workflow's pending
 * steps, one lane subprocess per step. Design is fixed by
 * docs/plans/2026-09-16-p3-runner-brief.md — four constraints, none
 * negotiable:
 *
 *   1. Writes are refused by default. A `kind:"change"` step needs
 *      `--allow-writes`, and even then only runs on a lane whose harness is
 *      actually hook-wired (checked the way `doctor.ts` checks it) — an
 *      "ungated lane" refuses the step regardless of the flag.
 *   2. A quota guard runs before the workflow starts and again between every
 *      step: budget rules from `policy.ts` (the same `when` machinery
 *      `decide()` uses) plus an optional external `quotaCommand`. Either one
 *      tripping stops the workflow — `resume` picks it back up later.
 *   3. Every step's output lands on disk under
 *      `<OPENGATE_HOME>/reports/workflow-<id>/step-<idx>.md` (0600, redacted),
 *      registered with `reports.ts` by reference. The ledger only ever gets
 *      the path and a 200-character summary — never the full body.
 *   4. `--dry-run` is the honest default posture: it renders the plan and the
 *      lane assignment with zero side effects. `--run` is a separate,
 *      deliberate act.
 *
 * No lane ships a bundled binary (`policy.json`'s `lanes` names one already on
 * the operator's PATH), and a workflow this runner did not start can still be
 * `resume()`d and continued — the state machine is `workflow.ts`'s.
 *
 * K1.4 (conductor depth) adds, without loosening any of the four:
 *   - a worker pool (`--max-parallel N`) that honours declared `depends`;
 *     every writing step runs in its own git worktree + branch, never merged;
 *   - two-state close: a step the runner finishes is `done` with evidence or
 *     `abandoned` with a reason — both on the receipt, both in `workflow why`;
 *   - crash-safe resume: a step left `running` by a dead runner reruns, a
 *     closed one never does;
 *   - a provider lock (`policy.laneProviders`) checked against `laneUsage()`.
 * K2.4 adds the `ssh` lane: a remote command judged by the LOCAL gate first.
 */
import { execFileSync, spawn } from "node:child_process";
import { launchArgv } from "./win-launch.ts";
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, dirname, join } from "node:path";
import type { Counters, Ledger } from "./ledger.ts";
import { opengateHome } from "./ledger.ts";
import { critical, findings, redact, redactValue } from "./redact.ts";
import { budgetBreach, decideLayered, unavailableCounters, type Decision, type Policy } from "./policy.ts";
import { relaxByLeaseSync, softenBuiltinDeny } from "./lease.ts";
import { summarize } from "./gate.ts";
import { classifyFailure, type FailureKind } from "./lane-failure.ts";
import { harnessByName } from "./adapters.ts";
import { ReportStore } from "./reports.ts";
import { claimStepLease, stepJobName, type StepLease } from "./step-lease.ts";
import { WorkflowStore, renderWorkflow, type Lane, type StepKind, type Workflow, type WorkflowStep, isLane } from "./workflow.ts";

// ── lane resolution ──────────────────────────────────────────────────────────

export type LaneResolution = { ok: true; argv: string[] } | { ok: false; reason: string };

/** Is `bin` runnable? Absolute/relative paths are checked directly; a bare
 * name is searched across `PATH` — the same lookup a shell would do, done by
 * hand because there is no dependency to do it for us. */
/** The file a lane's binary name starts, or null. Windows: the `.exe`, or the script an npm `.cmd` shim runs. */
function binaryPath(bin: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string | null {
  // Windows: the same rule that will start it (.exe, or an npm .cmd shim), so "found" means "startable".
  if (platform === "win32") {
    const l = launchArgv([bin], env, platform);
    return "refused" in l ? null : (l.argv[1] ?? l.argv[0] ?? null);
  }
  const candidates = bin.includes("/") ? [bin] : (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, bin));
  for (const c of candidates) {
    try {
      accessSync(c, fsConstants.X_OK);
      return c;
    } catch { /* keep looking */ }
  }
  return null;
}

const binaryOnPath = (bin: string, env: Record<string, string | undefined>): boolean => binaryPath(bin, env) !== null;

/**
 * S-019: why a lane's binary does not match its `laneExecutableSha256` pin, or null when it does.
 * The REAL file is hashed (an npm-installed lane is a symlink into node_modules). A pin that is not
 * a sha256 refuses too: a typo must not quietly turn the lane back into an unpinned one.
 */
function pinMismatch(lane: Lane, bin: string, pin: unknown, env: Record<string, string | undefined>): string | null {
  if (typeof pin !== "string" || !/^[0-9a-f]{64}$/i.test(pin)) return `lane '${lane}' pin is not a sha256 (laneExecutableSha256) — refusing rather than running unpinned`;
  const found = binaryPath(bin, env);
  if (!found) return `lane '${lane}' binary '${bin}' not found on PATH`;
  let real: string;
  let sha: string;
  try {
    real = realpathSync(found);
    sha = createHash("sha256").update(readFileSync(real)).digest("hex");
  } catch (e) {
    return `lane '${lane}' binary ${found} could not be read to check its pin (${String((e as Error).message).slice(0, 80)}) — refusing`;
  }
  return sha === pin.toLowerCase() ? null : `lane '${lane}' binary ${real} has sha256 ${sha.slice(0, 12)}…, pinned ${pin.slice(0, 12).toLowerCase()}… — refusing (laneExecutableSha256)`;
}

/**
 * `policy.lanes[lane]` → an executable argv, or the reason it cannot run.
 *
 * No default ships here, deliberately — the same "no default" stance
 * `DEFAULT_POLICY` takes on `route` and budget rules. An unconfigured lane and
 * a lane whose binary is not on PATH fail identically: the step is skipped,
 * never silently substituted.
 */
export function resolveLane(policy: Policy, lane: Lane, env: Record<string, string | undefined> = process.env): LaneResolution {
  if (lane === "manual") return { ok: false, reason: "manual lane: not run automatically" };
  const configured = policy.lanes?.[lane];
  if (configured === undefined) return { ok: false, reason: `lane '${lane}' not configured in policy.json` };
  if (configured === null || !configured.length) return { ok: false, reason: `lane '${lane}' has no command (manual by policy)` };
  if (!binaryOnPath(configured[0]!, env)) return { ok: false, reason: `lane '${lane}' binary '${configured[0]}' not found on PATH` };
  const pins = policy.laneExecutableSha256;
  if (pins && Object.prototype.hasOwnProperty.call(pins, lane)) {
    const why = pinMismatch(lane, configured[0]!, (pins as Record<string, unknown>)[lane], env);
    if (why) return { ok: false, reason: why };
  }
  return { ok: true, argv: configured };
}

// ── role lock: a planning/review lane must not be able to write ──────────────

/**
 * Constraint 1 has a second half the argv never carried. `kind:"change"` is the
 * only writing step; `research`/`diagnose`/`prepare` are read-only by intent —
 * the "architect/review may not write" role. But nothing stopped a lane binary
 * from writing during a research step, because its argv was passed as configured.
 *
 * For a non-`change` step we rewrite the lane's argv so the process is read-only
 * at the sandbox level, not on the honour system. Only `codex` has a flag whose
 * semantics we've verified (`--sandbox read-only`, mutually exclusive with the
 * write-enabling flags — see the codex-fleet notes); we strip any write-enabling
 * flag first, then append read-only once. Other lanes are returned unchanged: we
 * do not guess a flag we haven't verified (CLAUDE.md §0 — no unmeasured claim).
 * `change` steps are never touched; the worker must write.
 */
const CODEX_WRITE_FLAGS = new Set(["--approve-for-me", "--full-auto", "--dangerously-bypass-approvals-and-sandbox"]);

export function readOnlyArgv(lane: Lane, kind: StepKind, argv: string[]): string[] {
  if (kind === "change") return argv;
  if (lane !== "codex") return argv;
  if (argv.includes("--sandbox") && argv[argv.indexOf("--sandbox") + 1] === "read-only") return argv;
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--sandbox" || a === "-s") { i++; continue; } // drop flag + its value
    if (CODEX_WRITE_FLAGS.has(a)) continue;
    out.push(a);
  }
  out.push("--sandbox", "read-only");
  return out;
}

// ── gate wiring check ────────────────────────────────────────────────────────

/** Only lanes with a known harness adapter can be checked at all. `omp` has
 * none in `adapters.ts` today, so its `change` steps are always ungated. */
const LANE_HARNESS: Partial<Record<Lane, string>> = { codex: "codex", claude: "claude-code" };

export type GateCheck = { gated: boolean; detail: string };

/**
 * Is this lane's harness actually wired to our gate — not just installed?
 * Mirrors `doctor.ts`'s own "config mentions us AND names the gate tail"
 * check, narrowed to one harness instead of scanning every one we know.
 */
export function laneIsGated(lane: Lane, home?: string): GateCheck {
  const harnessName = LANE_HARNESS[lane];
  if (!harnessName) return { gated: false, detail: `no gate adapter is known for lane '${lane}'` };
  const harness = harnessByName(harnessName);
  if (!harness) return { gated: false, detail: `no gate adapter is known for lane '${lane}'` };
  const path = harness.configPath(home);
  if (!existsSync(path)) return { gated: false, detail: `${path} does not exist` };
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { gated: false, detail: `${path} is not valid JSON` };
  }
  const hooks = (config as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> })?.hooks ?? {};
  const commands: string[] = [];
  for (const entries of Object.values(hooks)) for (const e of entries ?? []) for (const h of e.hooks ?? []) if (typeof h.command === "string") commands.push(h.command);
  const wired = commands.some((c) => /opengate|open-gate/i.test(c) && /\bgate\b/.test(c));
  return { gated: wired, detail: wired ? `${path} wires the gate` : `${path} does not wire opengate's gate hook` };
}

// ── quota guard ──────────────────────────────────────────────────────────────

export type QuotaRunner = (argv: string[]) => { ok: boolean; stdout: string };

const defaultQuotaRunner: QuotaRunner = (argv) => {
  try {
    const launch = launchArgv(argv, process.env);
    if ("refused" in launch) throw new Error(launch.refused);
    const stdout = execFileSync(launch.argv[0]!, launch.argv.slice(1), { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
};

/** How long a `measuredAt` may trail behind "now" before it is stale. */
const DEFAULT_QUOTA_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** A trusted reading, bound to one window (or the legacy bare `percent`, in
 * which case there is no window name, account or age to report). */
export type QuotaVerdict =
  | { status: "ok"; percent: number; windowName: string | null; account: string | null; ageMs: number | null }
  | { status: "unknown"; reason: string };

/**
 * `stdout` → one JSON object, tolerating a probe that printed more than one
 * line. The whole trimmed string is tried first (the common case: one JSON
 * object, one line). If that fails — a broken/truncated last line, or
 * several JSON objects printed one per line — fall back to the last line
 * that parses cleanly as an object, scanning backwards so a torn trailing
 * write (the probe died mid-line) does not hide the last complete reading
 * before it. Anything that never parses returns null: no candidate, ever.
 */
function parseProbeOutput(stdout: string): Record<string, unknown> | null {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const v = JSON.parse(trimmed);
    if (isObj(v)) return v;
  } catch { /* fall through to a line scan */ }
  const lines = trimmed.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const v = JSON.parse(line);
      if (isObj(v)) return v;
    } catch { /* a torn or otherwise broken line: keep scanning backwards */ }
  }
  return null;
}

/** One `windows[]` entry, validated. `expectedAccount` (from `policy.quotaAccount`)
 * is checked against the window's own `account` if it has one, else the
 * probe's top-level `account` — a window that belongs to a different account
 * is never a candidate, not even when it is the only one left. */
function validateWindow(
  raw: unknown, expectedAccount: string | undefined, topAccount: string | null, now: number, maxAgeMs: number,
): { ok: true; percent: number; name: string; account: string | null } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "a window is not an object" };
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === "string" && o.name ? o.name : "?";
  const account = typeof o.account === "string" ? o.account : topAccount;
  if (expectedAccount && account && account !== expectedAccount) {
    return { ok: false, reason: `window '${name}' belongs to account '${account}', not the configured '${expectedAccount}' — refusing to read the wrong account's quota` };
  }
  const percent = o.usedPercent;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    return { ok: false, reason: `window '${name}': usedPercent is invalid (${JSON.stringify(percent)})` };
  }
  if (typeof o.measuredAt !== "string") return { ok: false, reason: `window '${name}': measuredAt is missing` };
  const measuredAt = Date.parse(o.measuredAt);
  if (!Number.isFinite(measuredAt)) return { ok: false, reason: `window '${name}': measuredAt is not a valid date` };
  const ageMs = now - measuredAt;
  if (ageMs < 0) return { ok: false, reason: `window '${name}': measuredAt is in the future` };
  if (ageMs > maxAgeMs) return { ok: false, reason: `window '${name}': measuredAt is ${Math.round(ageMs / 60000)}m old, older than the ${Math.round(maxAgeMs / 60000)}m ceiling` };
  if (typeof o.resetsAt === "string") {
    const resetsAt = Date.parse(o.resetsAt);
    if (Number.isFinite(resetsAt) && resetsAt <= now) return { ok: false, reason: `window '${name}': resetsAt already passed` };
  }
  return { ok: true, percent, name, account };
}

/**
 * A probe's raw `{ ok, stdout }` (from `QuotaRunner`) → a verdict that is
 * either a trusted number bound to one window, or `unknown` with the reason
 * — never a guess. Backward compatible: the plain `{"percent": N}` shape
 * still works (range-checked only, no `measuredAt` to judge, no account).
 * The richer shape's binding value is the fullest (highest `usedPercent`)
 * VALID window; an invalid one is dropped, not counted, and never silently
 * treated as low usage.
 */
export function evaluateQuotaProbe(result: { ok: boolean; stdout: string }, policy: Policy, opts: { now?: number } = {}): QuotaVerdict {
  if (!result.ok) return { status: "unknown", reason: "quota probe timed out or exited non-zero" };
  const obj = parseProbeOutput(result.stdout);
  if (!obj) return { status: "unknown", reason: "quota probe output is not valid JSON" };
  const now = opts.now ?? Date.now();
  const maxAgeMs = policy.quotaMaxAgeMs ?? DEFAULT_QUOTA_MAX_AGE_MS;
  const expectedAccount = policy.quotaAccount;
  const topAccount = typeof obj.account === "string" ? obj.account : null;

  if (Array.isArray(obj.windows)) {
    if (!obj.windows.length) return { status: "unknown", reason: "quota probe returned an empty windows array" };
    if (expectedAccount && topAccount && topAccount !== expectedAccount) {
      return { status: "unknown", reason: `quota probe reported account '${topAccount}', configured account is '${expectedAccount}' — refusing to read the wrong account's quota` };
    }
    let best: { percent: number; name: string; account: string | null } | null = null;
    const problems: string[] = [];
    for (const raw of obj.windows) {
      const v = validateWindow(raw, expectedAccount, topAccount, now, maxAgeMs);
      if (!v.ok) { problems.push(v.reason); continue; }
      if (!best || v.percent > best.percent) best = v;
    }
    if (!best) return { status: "unknown", reason: problems.length ? problems.join("; ") : "no valid window" };
    return { status: "ok", percent: best.percent, windowName: best.name, account: best.account, ageMs: null };
  }

  // Legacy shape: {"percent": N}, no measuredAt to judge, range-checked only.
  if (expectedAccount && topAccount && topAccount !== expectedAccount) {
    return { status: "unknown", reason: `quota probe reported account '${topAccount}', configured account is '${expectedAccount}' — refusing to read the wrong account's quota` };
  }
  const percent = obj.percent;
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    return { status: "unknown", reason: `percent field missing or out of range (${JSON.stringify(percent)})` };
  }
  return { status: "ok", percent, windowName: null, account: topAccount, ageMs: null };
}

type Guard = { blocked: boolean; reason: string };

/** `QuotaChecked` receipt: only safe metadata ever lands here — the binding
 * window's name/account, its percent, its age, the verdict and (for
 * `unknown`) the reason. The raw probe stdout is never appended; every
 * string that does land here still goes through `redactValue()` as a second
 * line of defense, since a window's `name`/`account` came from the probe. */
function quotaCheckedReceipt(deps: RunDeps, wf: Workflow, verdict: QuotaVerdict, ceiling: number, blocked: boolean): void {
  const safe = {
    workflow_id: wf.id,
    verdict: verdict.status,
    window: verdict.status === "ok" ? verdict.windowName : null,
    account: verdict.status === "ok" ? verdict.account : null,
    percent: verdict.status === "ok" ? verdict.percent : null,
    age_ms: verdict.status === "ok" ? verdict.ageMs : null,
    ceiling,
    reason: verdict.status === "unknown" ? verdict.reason : null,
    blocked,
  };
  try {
    deps.ledger.append({ agent: "opengate", sessionId: wf.sessionId, eventType: "QuotaChecked", cwd: null, payload: redactValue(safe) });
  } catch { /* fail open on the receipt itself: it never overrides the verdict already decided */ }
}

/**
 * Budget rules + optional `quotaCommand`, checked before a run starts and
 * between every step. The budget half fails OPEN on its own trouble (no
 * ledger counters for this session/cwd) — there is simply nothing to check.
 * The quota-probe half is different on purpose: a reading that cannot be
 * trusted (`unknown` — see `evaluateQuotaProbe`) is governed by
 * `policy.quotaUnknown`, default `"block"`. THIS IS A BEHAVIOUR CHANGE from
 * the runner's old stance, which silently ignored a broken/unparsable probe
 * and let the run proceed with no signal at all (fail open on everything).
 * New lanes must not be dispatched on a signal we cannot verify — an
 * operator who wants the old fail-open stance sets `quotaUnknown: "allow"`
 * explicitly (docs/plans/notes/quota.md). Either way, CLAUDE.md's
 * fail-closed rule (§1) still belongs to `gate.ts` alone; this is a
 * runner-level circuit breaker, not the approval gate.
 */
function guardCheck(deps: RunDeps, wf: Workflow): Guard {
  const cwd = deps.cwd ?? process.cwd();
  try {
    const counters = deps.ledger.counters(wf.sessionId, cwd);
    const breach = budgetBreach(deps.policy, counters);
    if (breach) return { blocked: true, reason: `budget: ${breach.reason}` };
  } catch { /* no counters: the budget guard simply has nothing to check */ }

  if (deps.policy.quotaCommand?.length) {
    const runner = deps.quotaRunner ?? defaultQuotaRunner;
    const r = runner(deps.policy.quotaCommand);
    const verdict = evaluateQuotaProbe(r, deps.policy);
    const ceiling = deps.policy.quotaCeiling ?? 80;

    if (verdict.status === "unknown") {
      const onUnknown = deps.policy.quotaUnknown ?? "block";
      const blocked = onUnknown === "block";
      quotaCheckedReceipt(deps, wf, verdict, ceiling, blocked);
      if (blocked) return { blocked: true, reason: `quota unknown: ${verdict.reason} (quotaUnknown="block")` };
    } else {
      const overCeiling = verdict.percent >= ceiling;
      quotaCheckedReceipt(deps, wf, verdict, ceiling, overCeiling);
      if (overCeiling) {
        return { blocked: true, reason: `quota at ${verdict.percent}% (ceiling ${ceiling}%)${verdict.windowName ? ` [${verdict.windowName}]` : ""}` };
      }
    }
  }
  return { blocked: false, reason: "" };
}

// ── step execution ───────────────────────────────────────────────────────────

export type SpawnStepFn = (
  argv: string[], input: string, env: Record<string, string | undefined>, workflowId: number, idx: number, cwd?: string, timeoutMs?: number,
) => Promise<{ exitCode: number; output: string; timedOut?: boolean }>;

/**
 * Wall-clock limit for one step (NA-004): a lane that hangs — a CLI waiting on stdin, a stuck network call —
 * held the whole run forever. Policy `stepTimeoutSec` (1 s – 24 h); anything else, absent or malformed,
 * is the default: a step is never unbounded. A timed-out step closes `abandoned`, never `done`.
 */
export const DEFAULT_STEP_TIMEOUT_SEC = 7200;
const MAX_STEP_TIMEOUT_SEC = 86_400;
const KILL_GRACE_MS = 5000;

export function stepTimeoutSec(policy: Policy): number {
  const s = policy.stepTimeoutSec;
  return typeof s === "number" && Number.isFinite(s) && s >= 1 && s <= MAX_STEP_TIMEOUT_SEC ? Math.floor(s) : DEFAULT_STEP_TIMEOUT_SEC;
}

/**
 * The real spawn. Past `timeoutMs` the child gets SIGTERM, then SIGKILL after `graceMs`; the step resolves
 * `graceMs` after that even if a grandchild still holds the pipes, so a run can never wait forever. The
 * child stays in our process group on purpose: Ctrl-C at the terminal still reaches it.
 */
export function spawnStepProcess(
  argv: string[], input: string, env: Record<string, string | undefined>, workflowId: number, idx: number,
  cwd?: string, timeoutMs?: number, graceMs = KILL_GRACE_MS,
): Promise<{ exitCode: number; output: string; timedOut?: boolean }> {
  return new Promise((resolve) => {
    // Windows: an npm .cmd shim becomes node + its script, never a shell (win-launch.ts).
    const launch = launchArgv(argv, env);
    if ("refused" in launch) { resolve({ exitCode: 1, output: `spawn refused: ${launch.refused}` }); return; }
    const child = spawn(launch.argv[0]!, launch.argv.slice(1), {
      env: { ...env, OPENGATE_WORKFLOW: String(workflowId), OPENGATE_STEP: String(idx) },
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (r: { exitCode: number; output: string }) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      resolve(timedOut ? { exitCode: r.exitCode === 0 ? 124 : r.exitCode, output: r.output, timedOut } : r);
    };
    const signal = (sig: NodeJS.Signals) => { try { child.kill(sig); } catch { /* already gone */ } };
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timers.push(setTimeout(() => {
        timedOut = true;
        signal("SIGTERM");
        timers.push(setTimeout(() => {
          signal("SIGKILL");
          timers.push(setTimeout(() => {
            child.stdout?.destroy(); child.stderr?.destroy();
            finish({ exitCode: 137, output: out });
          }, graceMs));
        }, graceMs));
      }, timeoutMs));
    }
    child.stdout?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { out += d.toString("utf8"); });
    child.on("error", (err) => finish({ exitCode: 1, output: `spawn error: ${err.message}` }));
    child.on("close", (code) => finish({ exitCode: code ?? 1, output: out }));
    child.stdin?.on("error", () => { /* the child exited before reading its input */ });
    child.stdin?.write(input);
    child.stdin?.end();
  });
}

const defaultSpawnStep: SpawnStepFn = (argv, input, env, workflowId, idx, cwd, timeoutMs) =>
  spawnStepProcess(argv, input, env, workflowId, idx, cwd, timeoutMs);

function reportPathFor(home: string, workflowId: number, idx: number): string {
  return join(home, "reports", `workflow-${workflowId}`, `step-${idx}.md`);
}

function writeStepReport(home: string, workflowId: number, idx: number, title: string, output: string): string {
  const path = reportPathFor(home, workflowId, idx);
  mkdirSync(dirname(path), { recursive: true });
  const body = `# workflow ${workflowId} · step ${idx}\n\n${title}\n\n\`\`\`\n${redact(output)}\n\`\`\`\n`;
  writeFileSync(path, body, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on filesystems without POSIX perms */ }
  return path;
}

// ── lane usage: what the run actually cost, read from the lane's own output ──

/** What a lane reported about its own run. Every field but `provider` may be
 * null: a number that was not in the output is not invented here. */
export type LaneUsage = {
  provider: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
};

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const n = Number(s.replace(/[^\d]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** Every JSON object printed on its own line, in order. */
function jsonLines(output: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { out.push(JSON.parse(t) as Record<string, unknown>); } catch { /* not JSON */ }
  }
  return out;
}

/**
 * The provider, model and spend a lane reported, parsed from its output — the
 * second lock of "provider and spend, both verified after every unattended
 * run". Formats were measured, not assumed:
 *   codex exec  — header `model: …` / `provider: …`, footer `tokens used` + a
 *                 number on the next line (locale separators, no cost: it runs
 *                 on a subscription)
 *   omp --mode json — one JSON object per line; `message_end` carries
 *                 `provider`, `model` and `usage.{input,output,cost}`
 *   claude -p --output-format json — a JSON object with `total_cost_usd` and
 *                 `usage.{input_tokens,output_tokens}`
 * Anything else, or a lane that printed no usage, is `null`: a receipt without
 * a number beats a receipt with a guessed one.
 */
export function laneUsage(lane: Lane, output: string): LaneUsage | null {
  if (lane === "codex") {
    const total = num(/^tokens used\s*\r?\n\s*([\d.,\s]+?)\s*$/m.exec(output)?.[1]);
    const model = /^model:\s*(\S+)/m.exec(output)?.[1] ?? null;
    if (total === null && !model) return null;
    return { provider: /^provider:\s*(\S+)/m.exec(output)?.[1] ?? "codex", model, inputTokens: null, outputTokens: null, totalTokens: total, costUsd: null };
  }
  if (lane === "omp") {
    const ends = jsonLines(output).filter((o) => o.type === "message_end");
    const last = ends[ends.length - 1];
    if (!last) return null;
    const u = (last.usage ?? {}) as Record<string, unknown>;
    const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const inp = n(u.input), out = n(u.output);
    return {
      provider: typeof last.provider === "string" ? last.provider : "omp",
      model: typeof last.model === "string" ? last.model : null,
      inputTokens: inp, outputTokens: out,
      totalTokens: inp !== null && out !== null ? inp + out : null,
      costUsd: n(u.cost),
    };
  }
  if (lane === "claude") {
    const objs = jsonLines(output).filter((o) => "total_cost_usd" in o || "usage" in o);
    const last = objs[objs.length - 1];
    if (!last) return null;
    const u = (last.usage ?? {}) as Record<string, unknown>;
    const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const inp = n(u.input_tokens), out = n(u.output_tokens);
    return {
      provider: "anthropic",
      model: typeof last.model === "string" ? last.model : null,
      inputTokens: inp, outputTokens: out,
      totalTokens: inp !== null && out !== null ? inp + out : null,
      costUsd: n(last.total_cost_usd),
    };
  }
  return null;
}


// ── git worktree isolation for writing steps (K1.4) ──────────────────────────

export type GitFn = (args: string[], cwd: string) => { ok: boolean; out: string };

const defaultGit: GitFn = (args, cwd) => {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out: out.trim() };
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    return { ok: false, out: String(e.stderr ?? e.message ?? "").trim() };
  }
};

export type Worktree = { path: string; branch: string; base: string };

/**
 * A writing step runs in its own `git worktree` on its own branch, so parallel
 * workers cannot trample each other or the operator's checkout. It is NEVER
 * merged — the branch is left for a human, and the step's evidence says where.
 * An existing worktree for the same step is reused (resume after a crash keeps
 * the interrupted worker's partial work rather than discarding it).
 */
export function prepareWorktree(git: GitFn, repoCwd: string, runsRoot: string, workflowId: number, idx: number): { ok: true; wt: Worktree } | { ok: false; reason: string } {
  const top = git(["rev-parse", "--show-toplevel"], repoCwd);
  if (!top.ok || !top.out) return { ok: false, reason: `${repoCwd} is not a git repository` };
  const head = git(["rev-parse", "HEAD"], top.out);
  if (!head.ok || !head.out) return { ok: false, reason: `git rev-parse HEAD failed in ${top.out}` };
  const path = join(runsRoot, `workflow-${workflowId}`, `step-${idx}`);
  const branch = `opengate/w${workflowId}-s${idx}`;
  if (existsSync(join(path, ".git"))) return { ok: true, wt: { path, branch, base: head.out } };
  mkdirSync(dirname(path), { recursive: true });
  const exists = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], top.out).ok;
  const add = exists ? git(["worktree", "add", path, branch], top.out) : git(["worktree", "add", "-b", branch, path, head.out], top.out);
  if (!add.ok) return { ok: false, reason: `git worktree add failed: ${redact(add.out).slice(0, 200)}` };
  return { ok: true, wt: { path, branch, base: head.out } };
}

/** What a writing step left behind: diff stat against where it branched, a
 * commit id if the worker committed, untracked file count. Read-only git. */
export function worktreeEvidence(git: GitFn, wt: Worktree): Record<string, unknown> {
  const head = git(["rev-parse", "HEAD"], wt.path);
  const mb = git(["merge-base", wt.base, "HEAD"], wt.path);
  const base = mb.ok && mb.out ? mb.out : wt.base;
  const stat = git(["diff", "--shortstat", base], wt.path);
  const untracked = git(["ls-files", "--others", "--exclude-standard"], wt.path);
  return {
    worktree: wt.path,
    branch: wt.branch,
    base,
    commit: head.ok && head.out && head.out !== base ? head.out : null,
    diff_stat: stat.ok ? stat.out : "unavailable",
    untracked: untracked.ok ? untracked.out.split("\n").filter(Boolean).length : null,
  };
}

// ── ssh lane: a remote command that passes the LOCAL gate first (K2.4) ──────

/** A bare `~/.ssh/config` alias. No `user@`, no path, no leading `-` (an ssh
 * option smuggled in as a host), no spaces: user, port and key belong in the
 * operator's ssh config, never in policy.json. */
const SSH_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Fixed flags, not configurable: `BatchMode=yes` never prompts (so never a
 * password), `-a` no agent forwarding (the remote cannot borrow local keys),
 * `-x` no X11, `ClearAllForwardings` drops any port forward the config sets,
 * `-T` no tty. Nothing is copied to or installed on the remote.
 */
export const SSH_FLAGS: readonly string[] = ["-T", "-a", "-x", "-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes"];

export type SshPlan = { host: string; remote: string; argv: string[] };

export function sshPlan(policy: Policy, title: string, env: Record<string, string | undefined>): { ok: true; plan: SshPlan } | { ok: false; reason: string } {
  const cfg = policy.ssh;
  if (!cfg || typeof cfg !== "object" || typeof cfg.host !== "string") return { ok: false, reason: "lane 'ssh' not configured in policy.json (ssh.host)" };
  if (!SSH_HOST.test(cfg.host)) return { ok: false, reason: `ssh.host '${redact(cfg.host).slice(0, 60)}' is not a bare ~/.ssh/config alias (no user@, no path, no option)` };
  const template = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command : "{step}";
  const remote = template.split("{step}").join(title).trim();
  if (!remote) return { ok: false, reason: "ssh: the remote command is empty" };
  if (!binaryOnPath("ssh", env)) return { ok: false, reason: "lane 'ssh' binary 'ssh' not found on PATH" };
  return { ok: true, plan: { host: cfg.host, remote, argv: ["ssh", ...SSH_FLAGS, cfg.host, remote] } };
}

/** POSIX single-quote join — only so the local invocation can be judged as the
 * text a shell would have seen; the runner itself never goes through a shell. */
function shellJoin(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_./=:@,+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

const RANK: Record<string, number> = { allow: 0, route: 1, ask: 2, deny: 3 };

export type SshVerdict = { allowed: boolean; reason: string; eventId: number | null };

/**
 * The exact remote command is judged by the same `decide()` the gate uses
 * (home policy first, project may only tighten), as tool `Bash` with cwd set
 * to `ssh:<alias>`. The local invocation is judged too, so the built-in "a
 * secret file piped into / copied by ssh" rules see it; a command whose text
 * carries a credential is refused outright (it would leave this machine).
 * A runner is non-interactive: `ask` is `deny`, and `route` has nowhere to put
 * a rewrite, so it is `deny` too — the same table `gate.ts` applies to a mode
 * outside ASK_WORKS_IN. Every verdict is a `GateDecision` receipt.
 */
export function judgeSsh(deps: RunDeps, wf: Workflow, step: WorkflowStep, plan: SshPlan): SshVerdict {
  const cwd = `ssh:${plan.host}`;
  let counters: Counters | undefined;
  try { counters = deps.ledger.counters(wf.sessionId, cwd); } catch { counters = unavailableCounters(); /* ADR-013: when-rules ask (a runner denies ask) */ }
  const nowMs = Date.now(); // one reading for both verdicts
  const judge = (cmd: string): Decision => {
    const raw = decideLayered(deps.policy, deps.projectPolicy ?? null, "Bash", { command: cmd }, counters, "opengate", undefined, nowMs);
    // The shared overlay (lease.ts), synchronous here: a live lease releases a built-in ask. A built-in deny becomes an ask — and a
    // runner cannot show an approval id, so an ask stays a deny below (said in the reason).
    const soft = softenBuiltinDeny(raw, deps.policy);
    const r = relaxByLeaseSync({ decision: soft, policy: deps.policy, nowMs, agent: "opengate", judgeFloor: (floor) => decideLayered(floor, deps.projectPolicy ?? null, "Bash", { command: cmd }, counters, "opengate", undefined, nowMs).action === "allow" });
    return r ? r.decision : raw;
  };
  const remote = judge(plan.remote);
  const local = judge(shellJoin(plan.argv));
  let worst: { action: string; reason: string; rule: string | null } = RANK[local.action]! > RANK[remote.action]!
    ? { action: local.action, reason: `${local.reason} (local invocation)`, rule: local.rule?.reason ?? null }
    : { action: remote.action, reason: remote.reason, rule: remote.rule?.reason ?? null };
  if (critical(findings(plan.remote))) worst = { action: "deny", reason: "the remote command text carries a credential — it would leave this machine", rule: null };

  const final = worst.action === "allow" ? "allow" : "deny";
  const how = worst.action === "allow" ? worst.reason
    : worst.action === "deny" ? worst.reason
      : `${worst.reason} — refused: a runner is non-interactive, so '${worst.action}' is deny`;
  let eventId: number | null = null;
  try {
    const e = deps.ledger.append({
      agent: "opengate", sessionId: wf.sessionId, eventType: "GateDecision", toolName: "Bash", cwd,
      payload: {
        decision: final, policy_action: worst.action, reason: redact(how), rule: worst.rule, permission_mode: null,
        summary: summarize("Bash", { command: plan.remote }), workflow_id: wf.id, step: step.idx, lane: "ssh", host: plan.host,
      },
    });
    eventId = e.id;
  } catch { /* fail open on the record; the verdict below still stands */ }
  return { allowed: final === "allow", reason: redact(how), eventId };
}

// ── step execution ───────────────────────────────────────────────────────────

type Outcome = { state: "done" | "abandoned"; spawned: boolean; failure: boolean; line: string; /** Another runner holds this step's job lease: nothing was started or closed. */ held?: boolean };

/** Two-state close, abandoned half: a reason, receipted, then the step is closed. */
function abandonStep(deps: RunDeps, wf: Workflow, step: WorkflowStep, reason: string, extra: Record<string, unknown> = {}): void {
  const why = redact(reason);
  let eventId: number | null = null;
  try {
    eventId = deps.ledger.append({
      agent: "opengate", sessionId: wf.sessionId, eventType: "WorkflowStepAbandoned", cwd: null,
      payload: { workflow_id: wf.id, step: step.idx, reason: why, ...extra, close: { state: "abandoned", reason: why } },
    }).id;
  } catch { /* fail open: still close the step even without a receipt */ }
  deps.store.closeStep(wf.id, step.idx, "abandoned", eventId);
}

/** Does the provider a lane reported match the one policy expects of it? */
function providerLock(policy: Policy, lane: Lane, usage: LaneUsage | null): { expected: string; reported: string | null; ok: boolean } | null {
  const expected = policy.laneProviders?.[lane];
  if (typeof expected !== "string" || !expected) return null;
  const reported = usage?.provider ?? null;
  return { expected, reported, ok: reported !== null && reported.toLowerCase() === expected.toLowerCase() };
}

/**
 * Constraint 3 + K1.4: run one step's lane process, save its output by
 * reference, and close it — `done` with evidence (exit 0, report path, the
 * lane's provider, and for a writing step its branch/diff/commit), or
 * `abandoned` with the reason (non-zero exit, provider lock, ssh gate).
 */
async function executeStep(deps: RunDeps, wf: Workflow, step: WorkflowStep, argv: string[], ssh: SshPlan | null, parallel: boolean): Promise<Outcome> {
  // One worker per step (job-lease.ts): a second runner on the same workflow leaves a step alone that another one is running.
  const claim = await claimStepLease(deps.ledger, { workflowId: wf.id, step: step.idx, sessionId: wf.sessionId });
  if (!claim.ok) return { state: "abandoned", spawned: false, failure: false, held: true, line: `  ${step.idx}. left alone — ${redact(claim.message)}` };
  let outcome = "error";
  try {
    const o = await executeStepLeased(deps, wf, step, argv, ssh, parallel, claim.lease);
    outcome = o.state === "done" ? "done" : o.failure ? "failed" : "abandoned";
    return o;
  } finally {
    claim.lease.release(outcome);
  }
}

async function executeStepLeased(deps: RunDeps, wf: Workflow, step: WorkflowStep, argv: string[], ssh: SshPlan | null, parallel: boolean, lease: StepLease): Promise<Outcome> {
  const lane = step.lane as Lane;
  const tag = `  ${step.idx}.`;

  if (ssh) {
    const v = judgeSsh(deps, wf, step, ssh);
    if (!v.allowed) {
      const reason = `gate: ${v.reason}${v.eventId !== null ? ` (GateDecision #${v.eventId})` : ""}`;
      abandonStep(deps, wf, step, reason, { lane: "ssh", host: ssh.host, gate_event: v.eventId });
      return { state: "abandoned", spawned: false, failure: false, line: `${tag} abandoned — ${reason}` };
    }
  }

  const git = deps.git ?? defaultGit;
  const reportsHome = deps.reportsHome ?? opengateHome();
  let cwd = deps.cwd;
  let wt: Worktree | null = null;
  if (step.kind === "change" && !ssh) {
    const prep = prepareWorktree(git, deps.cwd ?? process.cwd(), join(reportsHome, "runs"), wf.id, step.idx);
    if (prep.ok) {
      wt = prep.wt;
      cwd = wt.path;
    } else if (parallel) {
      const reason = `a parallel writing step needs its own git worktree: ${prep.reason}`;
      abandonStep(deps, wf, step, reason, { lane });
      return { state: "abandoned", spawned: false, failure: false, line: `${tag} abandoned — ${reason}` };
    }
    // Sequential, outside a repository: writes in place, exactly as before K1.4.
  }

  deps.store.stepStart(wf.id, step.idx);
  try {
    deps.ledger.append({
      agent: "opengate", sessionId: wf.sessionId, eventType: "WorkflowStepStarted", cwd: cwd ?? null,
      payload: { workflow_id: wf.id, step: step.idx, lane, ...(wt ? { worktree: wt.path, branch: wt.branch } : {}), ...(ssh ? { host: ssh.host } : {}) },
    });
  } catch { /* fail open */ }

  const spawnFn = deps.spawnStep ?? defaultSpawnStep;
  // The ssh lane gets nothing on stdin: the command line is the whole request,
  // and no local content crosses to the remote.
  const timeoutSec = stepTimeoutSec(deps.policy);
  const t0 = Date.now();
  const { exitCode, output, timedOut } = await spawnFn(argv, ssh ? "" : step.title, deps.env ?? process.env, wf.id, step.idx, cwd, timeoutSec * 1000);

  const reportPath = writeStepReport(reportsHome, wf.id, step.idx, step.title, output);
  try {
    deps.reports.add({ path: reportPath, title: `w#${wf.id} step ${step.idx} — ${step.title}`, scope: `workflow-${wf.id}`, sessionId: wf.sessionId });
  } catch { /* the file on disk is what matters; registration is best-effort */ }
  deps.store.setStepReport(wf.id, step.idx, reportPath);

  const usage = isLane(lane) ? laneUsage(lane, output) : null;
  const lock = providerLock(deps.policy, lane, usage);
  const evidence: Record<string, unknown> = {
    exit_code: exitCode, report_path: reportPath, provider: usage?.provider ?? null,
    ...(timedOut ? { timed_out: true, timeout_sec: timeoutSec } : {}),
    ...(wt ? worktreeEvidence(git, wt) : {}),
    ...(ssh ? { host: ssh.host } : {}),
    // The fencing token of the step's job lease (`lease_lost`: a heartbeat was refused — another worker may own the step now).
    ...(lease.generation !== null ? { lease: { job: stepJobName(wf.id, step.idx), generation: lease.generation, ...(lease.lost() ? { lost: true } : {}) } } : {}),
  };
  let failure: FailureKind | null = null;
  let close: { state: "done"; evidence: Record<string, unknown> } | { state: "abandoned"; reason: string };
  if (timedOut) {
    close = { state: "abandoned", reason: redact(`timed out after ${timeoutSec} s (stepTimeoutSec) — report ${reportPath}${wt ? `; partial work on branch ${wt.branch} at ${wt.path}` : ""}`) };
  } else if (exitCode !== 0) {
    failure = classifyFailure(output);
    close = { state: "abandoned", reason: redact(`exit ${exitCode}${failure === "unknown" ? "" : ` [${failure}]`} — report ${reportPath}${wt ? `; partial work on branch ${wt.branch} at ${wt.path}` : ""}`) };
  } else if (lock && !lock.ok) {
    close = { state: "abandoned", reason: `provider lock: lane '${lane}' must run on '${lock.expected}', it reported ${lock.reported === null ? "no provider" : `'${redact(lock.reported)}'`}` };
  } else {
    close = { state: "done", evidence };
  }

  let eventId: number | null = null;
  try {
    eventId = deps.ledger.append({
      agent: "opengate", sessionId: wf.sessionId, eventType: "WorkflowStepRan", cwd: cwd ?? null,
      payload: {
        workflow_id: wf.id, step: step.idx, exit_code: exitCode, report_path: reportPath, summary: redact(output).slice(0, 200),
        // Constraint 4's second lock: the provider and spend the lane itself reported, or null.
        lane: step.lane ?? null, usage, ...(failure ? { failure } : {}), duration_ms: Date.now() - t0,
        ...(lock ? { provider_lock: lock } : {}),
        ...(ssh ? { host: ssh.host } : {}),
        evidence,
        close,
      },
    }).id;
  } catch { /* fail open: the report on disk still stands even without a receipt */ }
  deps.store.closeStep(wf.id, step.idx, close.state, eventId);

  if (close.state === "done") {
    const where = wt ? ` · branch ${wt.branch} at ${wt.path} (not merged)` : "";
    return { state: "done", spawned: true, failure: false, line: `${tag} done — exit 0, report ${reportPath}${where}` };
  }
  return { state: "abandoned", spawned: true, failure: true, line: `${tag} abandoned — ${close.reason}` };
}

// ── dry run ──────────────────────────────────────────────────────────────────

type Classification =
  | { verdict: "run"; argv: string[]; ssh: SshPlan | null }
  | { verdict: "skip"; reason: string }
  | { verdict: "manual"; reason: string };

function classify(deps: RunDeps, wf: Workflow, step: WorkflowStep, opts: RunOpts): Classification {
  if (!step.lane || step.lane === "manual") return { verdict: "manual", reason: "manual lane: pending, yours" };
  const lane = step.lane as Lane;
  if (opts.lanes && !opts.lanes.includes(lane)) return { verdict: "skip", reason: `lane '${lane}' not enabled for this run (--lanes ${opts.lanes.join(",")})` };
  if (lane === "ssh") {
    const p = sshPlan(deps.policy, step.title, deps.env ?? process.env);
    if (!p.ok) return { verdict: "skip", reason: p.reason };
    // Constraint 1 still holds: a writing step needs --allow-writes. The lane
    // counts as gated because every command is judged by the local gate first.
    if (step.kind === "change" && !opts.allowWrites) return { verdict: "skip", reason: "writes not allowed (pass --allow-writes)" };
    return { verdict: "run", argv: p.plan.argv, ssh: p.plan };
  }
  const resolved = resolveLane(deps.policy, lane, deps.env ?? process.env);
  if (!resolved.ok) return { verdict: "skip", reason: resolved.reason };
  if (step.kind === "change") {
    if (!opts.allowWrites) return { verdict: "skip", reason: "writes not allowed (pass --allow-writes)" };
    const gating = laneIsGated(lane, deps.home);
    if (!gating.gated) return { verdict: "skip", reason: `ungated lane: ${gating.detail}` };
  }
  return { verdict: "run", argv: readOnlyArgv(lane, step.kind, resolved.argv), ssh: null };
}

function renderDryRun(deps: RunDeps, wf: Workflow, opts: RunOpts): string {
  const lines = [renderWorkflow(wf), "", "dry run — nothing executed:"];
  for (const step of wf.steps) {
    if (step.status !== "pending") {
      lines.push(`  ${step.idx}. ${step.status} (already resolved)`);
      continue;
    }
    const c = classify(deps, wf, step, opts);
    const after = step.depends?.length ? ` after ${step.depends.join(",")}` : "";
    if (c.verdict === "run") {
      const note = c.ssh
        ? ` — the local gate judges '${redact(c.ssh.remote)}' first`
        : step.kind === "change" ? " — writes in its own git worktree, never merged" : "";
      lines.push(redact(`  ${step.idx}. would run on ${step.lane}${after}: ${shellJoin(c.argv)}${note}`));
    } else {
      lines.push(`  ${step.idx}. would ${c.verdict === "manual" ? "stay pending" : "be abandoned"} — ${c.reason}`);
    }
  }
  return lines.join("\n");
}

// ── the runner ───────────────────────────────────────────────────────────────

export type RunDeps = {
  ledger: Ledger;
  store: WorkflowStore;
  reports: ReportStore;
  policy: Policy;
  /** The project layer for the ssh lane's gate check (may only tighten, ADR-005). */
  projectPolicy?: Policy | null;
  /**
   * The operator's home directory, for `laneIsGated`'s harness config lookup
   * (`~/.codex/hooks.json`, `~/.claude/settings.json`) — same meaning as
   * `home` in `adapters.ts`/`doctor.ts`. Default: `os.homedir()`.
   */
  home?: string;
  /** `OPENGATE_HOME` override for the reports directory (and `runs/` worktrees)
   * — a different root from `home` above. Default: `opengateHome()`. */
  reportsHome?: string;
  /** Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Default: `process.cwd()`. */
  cwd?: string;
  quotaRunner?: QuotaRunner;
  spawnStep?: SpawnStepFn;
  /** Default: the `git` on PATH. Injected by tests that assert worktree calls. */
  git?: GitFn;
};

export type RunOpts = {
  dryRun?: boolean;
  allowWrites?: boolean;
  /** `--lanes codex,omp`: restrict this run to these lanes only. */
  lanes?: Lane[];
  /**
   * Default 1 — fully sequential. Above 1, a worker pool: up to N lane
   * processes in flight, the next ready step starts the moment one finishes.
   * A step with declared `depends` waits for them (and is abandoned if one of
   * them did not end `done`); a step with none is independent. Every writing
   * step gets its own git worktree when parallel.
   */
  maxParallel?: number;
};

export type RunResult = { ok: boolean; workflow: Workflow | null; summary: string; ran: number; skipped: number };

const CLOSED_OK = "done";
const OPEN: ReadonlySet<string> = new Set(["pending", "running"]);

export async function runWorkflow(deps: RunDeps, id: number, opts: RunOpts = {}): Promise<RunResult> {
  let wf = deps.store.get(id);
  if (!wf) return { ok: false, workflow: null, summary: `workflow #${id} does not exist`, ran: 0, skipped: 0 };

  if (opts.dryRun) return { ok: true, workflow: wf, summary: renderDryRun(deps, wf, opts), ran: 0, skipped: 0 };

  if (wf.status === "done") return { ok: true, workflow: wf, summary: `${renderWorkflow(wf)}\n(already done)`, ran: 0, skipped: 0 };

  // Constraint 2, before a single step runs.
  const guard0 = guardCheck(deps, wf);
  if (guard0.blocked) return { ok: false, workflow: wf, summary: `not starting w#${id}: ${guard0.reason}`, ran: 0, skipped: 0 };

  const lines: string[] = [];
  // Crash-safe resume: a step left `running` by a runner that died never
  // closed — it runs again. Closed steps are never rerun.
  for (const idx of deps.store.resetInterrupted(id)) {
    try {
      deps.ledger.append({ agent: "opengate", sessionId: wf.sessionId, eventType: "WorkflowStepInterrupted", cwd: null, payload: { workflow_id: id, step: idx } });
    } catch { /* fail open */ }
    lines.push(`  ${idx}. was in flight when a previous run died — running it again`);
  }

  if (wf.status === "stopped" || wf.status === "pending") wf = deps.store.resume(id, deps.ledger.scanAll()) ?? wf;

  const maxParallel = Math.max(1, opts.maxParallel ?? 1);
  const parallel = maxParallel > 1;
  const inFlight = new Map<number, Promise<{ idx: number; outcome: Outcome }>>();
  const noted = new Set<number>();
  let ran = 0;
  let skipped = 0;
  let haltedByGuard = false;
  let haltedByFailure = false;

  for (;;) {
    let progressed = false;
    if (!haltedByGuard && !haltedByFailure) {
      const current = deps.store.get(id)!;
      const byIdx = new Map(current.steps.map((s) => [s.idx, s]));
      for (const step of current.steps) {
        if (inFlight.size >= maxParallel) break;
        if (step.status !== "pending" || inFlight.has(step.idx) || noted.has(step.idx)) continue;

        if (step.depends?.length) {
          const dead = step.depends.filter((d) => { const s = byIdx.get(d); return !s || (s.status !== CLOSED_OK && !OPEN.has(s.status)); });
          if (dead.length) {
            const reason = `dependency ${dead.map((d) => `${d} (${byIdx.get(d)?.status ?? "missing"})`).join(", ")} did not end done`;
            abandonStep(deps, current, step, reason, { lane: step.lane });
            lines.push(`  ${step.idx}. abandoned — ${reason}`);
            skipped++;
            progressed = true;
            continue;
          }
          if (step.depends.some((d) => byIdx.get(d)!.status !== CLOSED_OK)) continue; // waits
        }

        const c = classify(deps, current, step, opts);
        if (c.verdict === "manual") { lines.push(`  ${step.idx}. manual — ${c.reason}`); noted.add(step.idx); continue; }
        if (c.verdict === "skip") {
          abandonStep(deps, current, step, c.reason, { lane: step.lane });
          lines.push(`  ${step.idx}. abandoned — ${c.reason}`);
          skipped++;
          progressed = true;
          continue;
        }

        // Constraint 2, again — between steps, so it can stop an in-progress run.
        const guard = guardCheck(deps, current);
        if (guard.blocked) {
          lines.push(`stopped: ${guard.reason}`);
          haltedByGuard = true;
          break;
        }
        inFlight.set(step.idx, executeStep(deps, current, step, c.argv, c.ssh, parallel).then((outcome) => ({ idx: step.idx, outcome })));
        byIdx.set(step.idx, { ...step, status: "running" });
      }
    }

    if (!inFlight.size) {
      if (progressed && !haltedByGuard && !haltedByFailure) continue;
      break;
    }
    const { idx, outcome } = await Promise.race(inFlight.values());
    inFlight.delete(idx);
    if (outcome.held) noted.add(idx); // not ours to run now; do not pick it up again in this run
    if (outcome.spawned) ran++;
    else skipped++;
    lines.push(outcome.line);
    if (outcome.failure && !haltedByFailure) {
      haltedByFailure = true;
      lines.push(`stopped: step ${idx} failed — no new step starts; in-flight ones finish. \`opengate workflow step retry ${id} ${idx}\` reopens it`);
    }
  }

  // In-flight closes may have flipped the status back to running/done; a halted run is stopped.
  if (haltedByGuard || haltedByFailure) deps.store.stop(id, true);

  const finalWf = deps.store.get(id)!;
  const summary = [renderWorkflow(finalWf), ...lines].join("\n");
  return { ok: !haltedByGuard && !haltedByFailure, workflow: finalWf, summary, ran, skipped };
}
