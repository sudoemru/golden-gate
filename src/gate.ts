/**
 * The gate: decide before the tool runs.
 *
 * The one component in this product that is fail-CLOSED. Everything else — the
 * recorder, the session hint, the closeout — exits 0 on any trouble, because
 * their failure should cost the operator nothing. This one is the opposite: if
 * it cannot establish that a risky call is approved, the call does not happen.
 *
 * Tamper-EVIDENT, not tamper-proof. The agent runs as the same user and can
 * edit the settings that install this hook. The gate is an alarm, not a cage —
 * which is why the default policy surfaces writes to its own configuration
 * rather than pretending they are impossible.
 */
import { resolve } from "node:path";
import { redact } from "./redact.ts";
import { buildOutput, parsePreToolUse, type GateOutput, type PreToolUseInput } from "./gate-io.ts";
import { overlayDecision, leaseLevelOfRule, type LeaseRelax } from "./lease.ts";
import { callFp, plainAsk, rememberedApproval } from "./starter.ts";
import { BUILD_ARTEFACT_REASON, isProjectArtefactRm } from "./build-artefact.ts";
import { realPathAlias } from "./real-path.ts";
import { aliasViews, longestBody, longestCommand } from "./tool-alias.ts";
import type { DebtReason } from "./debt-spool.ts";
import { decide, decideLayered, builtinIndex, fileReader, matchingRateRules, normaliseInput, normalizedRuleId, RANK, readsCounters, unavailableCounters, type Decision, type FileReader, type Policy, type RateRule, type Rule } from "./policy.ts";
import { matchApproverScope, noApprover, scopedApprover, type Approver, type ScopedApproverBuilders } from "./approver.ts";
import { approvalSummary } from "./approval-text.ts";
import { haltDenial, type ActiveHalt } from "./halt.ts";
import { isMcpTool, judgeMcpScope, judgeScope, type ScopeRead, type ScopeReceipt } from "./engagement.ts";
import { GuardFailure, GuardTimeout, type DecideGuard, type GuardResult } from "./decide-guard.ts";
import { workflowLink } from "./hook.ts";
import { agentIdentity, agentName, claimedAgent } from "./agents.ts";
import type { Counters, EventInput, ToolRateReservation, ToolRateRule } from "./ledger.ts";
import { projectRoot } from "./fact-ops.ts";
import type { ShadowEntry } from "./judge-shadow-queue.ts";
import { GATE_QUESTIONS, GATE_QUESTIONS_VERSION, JUDGE_TIMEOUT_MAX_MS, JUDGE_TIMEOUT_MS, judgeState, verdictOf, type Judge, type JudgeResult } from "./judge.ts";
import type { Checkpoint } from "./checkpoint.ts";
import type { ApprovalCall } from "./session-approval.ts";
import type { StandingOffer, StandingUse } from "./standing.ts";
import type { TeamGate } from "./team-gate.ts";
import { raceTeamAndLocal, ruleKeysOf } from "./team-race.ts";
import { shellWriteTaint, writeTaint } from "./script-taint.ts";
import { BUILTIN_ALLOW_HOSTS } from "./egress-rules.ts";
import type { PhaseClock, PhaseMap } from "./phase-clock.ts";
import { riskyFollowUp, taintCalls, taintEnabled, TAINT_MAX_AGE_MS } from "./injection-taint.ts";

/** Thrown (only when `GateDeps.refuseAsk` is set) where an `ask` would start; the caller must run the cold path instead. */
export class AskRefused extends Error {
  constructor() { super("ask is not served here"); this.name = "AskRefused"; }
}

export type GateDeps = {
  /** Audit debt (degraded-debt.ts): where an allowed call is recorded when no ledger can hold its receipt. Absent in tests and proxies. */
  /** The ledger could not be opened (gate-cmd): with `debtSpool`, an allow is spooled instead of receipted. */
  ledgerMissing?: boolean;
  debtSpool?: (rec: { at: string; agent: string; sessionId: string; tool: string; summary: string; reasons: DebtReason[]; cwd: string | null }) => void | Promise<void>;
  /** The repo policy changed since the operator trusted it (repo-policy-pin.ts): it is not applied (gate-cmd drops it) and a call that changes things asks. */
  repoPolicyHeld?: { reason: string };
  /** Warm-daemon seam: an `ask` throws AskRefused instead of reaching any approver. Never set on the cold path. */
  refuseAsk?: boolean;
  /**
   * A halt in force (`opengate halt`, halt.ts). Checked before any policy: while it holds, only the home
   * policy's `haltAllow` tools (default Read/Glob/Grep) reading inside the project go on to the normal
   * decision; everything else is denied "halted by operator" whatever the mode or approver.
   */
  halt?: ActiveHalt | null;
  /**
   * The engagement scope (`scope.json`, engagement.ts): offensive tools ask without one, and ask (or deny) when aimed
   * outside it. Absent = not read (tests, proxies): nothing changes. Only ever tightens.
   */
  scope?: ScopeRead;
  /**
   * The wire format of the harness that called us. Claude Code's by default.
   * Cursor speaks `{permission}` and sends `{command, cwd}` for shell calls.
   * Named on the command line by the hook that init wired — never sniffed
   * from the payload, because a guess at the format is a guess at what "deny"
   * looks like.
   */
  io?: {
    parse: (raw: string) => PreToolUseInput | null;
    render: (decision: "allow" | "deny" | "ask", reason: string, route?: { field: string; to: string }, systemMessage?: string, updatedInput?: unknown, advice?: string) => GateOutput;
  };
  /**
   * Same name as `--harness` on the command line (undefined means Claude
   * Code's own dialect). The ONLY thing that decides whether a `route`
   * decision is actually applied (2.3): Cursor can rewrite a call via
   * `updated_input`, so it gets the route; every other harness — Claude Code,
   * Gemini, Copilot, Hermes, OpenClaw — has no such field in this version, so
   * it gets a deny with "use <rewritten> instead" instead of a silent no-op route.
   */
  harness?: string;
  /** Home policy. Decides first and cannot be talked down (ADR-005). */
  policy: Policy;
  /** Project policy. May only tighten. Its `approvers` field, if any, is
   * NEVER read here — only the home policy may choose who gets asked
   * (ADR-005; see Policy.approvers in policy.ts). */
  projectPolicy?: Policy | null;
  /** The default chain (2.47) — used only where no scope in
   * `policy.approvers` matches the event's cwd (2.43, `matchApproverScope`). */
  approver?: Approver;
  /**
   * Builders for a per-scope approver (2.43): only called when
   * `policy.approvers` has a matching scope naming that channel. Absent is
   * fine — an unmatched call falls back to `approver` above, and a matched
   * `telegram`/`smtp` scope with no builders simply denies rather than
   * throwing (see `scopedApprover`).
   */
  approverBuilders?: ScopedApproverBuilders;
  /**
   * The team hub (ADR-029). Present only on a device that joined a team. An `ask` that the owner-signed team policy
   * routes to team approval waits for teammates (or, if the policy allows, the local approver too); a team that cannot
   * be reached denies, unless the policy says to use the local path.
   */
  team?: TeamGate;
  /**
   * The local panel (approver-panel.ts). Consulted ONLY when no out-of-band
   * approver is configured AND the mode cannot show the harness's dialog —
   * the gap that used to be a silent deny. Never steals a question the
   * harness would have asked.
   */
  panelApprover?: Approver;
  /**
   * Awaited once, just before a remote approver (chain, scope or panel) would be consulted — the only place
   * their code is needed. Lets the CLI load Telegram/SMTP/panel modules on demand instead of on every call.
   * A rejection propagates: the ask path fails and the call is denied.
   */
  prepareApprovers?: () => Promise<void>;
  /** Ledger-only one-time approvals for Claude Code's at-desk auto/bypass gap. */
  sessionApprovals?: {
    pending(call: ApprovalCall): { code: string };
    consume(call: ApprovalCall): boolean;
    /** Approval hand-off (policy `approvals.handoff`, off by default): spend an identical call's approval given to another session of the same agent. */
    consumeHandoff?(call: ApprovalCall): { from: string } | null;
  };
  /**
   * Claude Code sealed resume (sealed-resume.ts): `seal` stores the exact asked call, `take` returns the approved input when
   * the retry's approval is spent. The gate then answers allow + `updatedInput` (the approved input replaces what the agent
   * re-sent), or denies when the seal does not match the approval.
   */
  sessionSeal?: {
    seal(call: ApprovalCall): void;
    take(call: ApprovalCall): { kind: "none" } | { kind: "input"; input: unknown } | { kind: "tampered" };
  };
  /**
   * Parked asks for Claude Code (hook) and Codex (sealed-resume.ts `parkedAsks`, only when `opengate sealed enable` is on):
   * the ask that would be denied is also filed as a deferred request the operator can answer from anywhere. It never
   * allows by itself — a call passes only once the operator's own approval exists, spent once (shared receipt with `sealed run`).
   */
  parked?: {
    request(call: ApprovalCall, q: { summary: string; reason: string; standing?: StandingOffer }, opts?: { link?: boolean }): { nonce: string; created?: boolean; cmdHash?: string; expiresAt?: number; summary?: string; reason?: string; linkToken?: string };
    consumeNonce(call: ApprovalCall): string | null;
    takeSeal(nonce: string, call: ApprovalCall): { kind: "none" } | { kind: "input"; input: unknown } | { kind: "tampered" };
    closeOpen(call: ApprovalCall): string[];
    useMs?: number;
    pendingMs?: number;
  };
  /**
   * Hermes only (deferred-approval.ts). Its pre_tool_call hook blocks every tool of the agent while
   * the gate waits, so an `ask` there never waits for an approver: it blocks at once with the
   * `opengate approve <id>` command, and the identical call passes once after the operator approves.
   */
  deferredApprovals?: {
    request(call: ApprovalCall, q: { summary: string; reason: string; standing?: StandingOffer }, opts?: { link?: boolean; teamOnly?: boolean }): { nonce: string; created?: boolean; cmdHash?: string; expiresAt?: number; summary?: string; reason?: string; linkToken?: string };
    consume(call: ApprovalCall, opts?: { teamOnly?: boolean }): boolean;
    /** Window the identical retry must land in (ms); only for the wording of the block message. */
    useMs?: number;
    /** In-hook wait for a phone answer, then spend it. Absent or ms=0: never waits. */
    wait?(call: ApprovalCall, ms: number, pollMs?: number, opts?: { teamOnly?: boolean }): Promise<boolean>;
    /** "Onayla ve çalıştır": this exact call was just run from the operator's phone (told once per run). Absent: never. */
    phoneRun?(call: ApprovalCall): { nonce: string; at: number; exit: number | null; finished: boolean; timedOut: boolean } | null;
  };
  /**
   * Standing approvals (standing.ts): `use` spends a live grant for exactly this call (agent + tool + bound input + cwd, any
   * session) BEFORE any approver is asked; `offer` is what a question carries so a phone/CLI answer can become a grant.
   * Never consulted for an ask the injection taint or the judge raised, a team-routed ask, or a scope with `via:"none"`.
   */
  standing?: {
    offer(call: ApprovalCall, rule: Rule | null): StandingOffer | undefined;
    use(call: ApprovalCall, now: number, rule?: Rule | null): StandingUse | null;
    /** An operator halt is in force: "Her şeye onay" (trust-all) ends on the spot and stays ended after `resume`. */
    incident?(now: number): void;
  };
  /**
   * Loop guard (loop-guard.ts), SHADOW: `key` puts a digest of the call on the decision's receipt, `observe` runs after the
   * receipt is written and may leave a `LoopSuspected` receipt. It never changes a decision; a failure is swallowed.
   */
  loopGuard?: { key(toolName: string, toolInput: unknown): string; observe(o: { sessionId: string; agent: string; toolName: string; key: string; eventId: number }): void } | null;
  /**
   * A freshly recorded deferred request: tell the operator's phone (Telegram message, one-time link). Best effort;
   * its outcome never changes the decision. `wantLink` is asked BEFORE the request is recorded, so the link's
   * hash can be written into it. `prepare` (optional) is awaited once a call is known to be an ask and before
   * `wantLink` is read: the notifier's modules and secrets are then loaded only for the calls that ask (PR-5:
   * loading them up front cost every Hermes decision ~225 ms). A `prepare` that throws denies the call (fail-closed).
   */
  deferredNotify?: {
    prepare?(): Promise<void>;
    wantLink: boolean;
    waitMs?: number;
    send(n: { nonce: string; toolName: string; summary: string; reason: string; cmdHash: string; expiresAt: number; linkToken?: string; standing?: StandingOffer }): Promise<{ sent: boolean; detail: string }>;
  };
  /** The operator explicitly routed questions to the phone with `away on`. */
  away?: boolean;
  /**
   * Takes a restore point before a destructive shell command the gate lets
   * through (checkpoint.ts). Its result rides on the GateDecision receipt; a
   * failure, a timeout or a throw never changes the decision.
   */
  checkpoint?: (command: string, cwd: string | null) => Checkpoint | null;
  /** With `guard`: where the restore point is taken, so it runs in the worker under a deadline instead of `checkpoint` on this thread. */
  checkpointHome?: string;
  /**
   * `counters` is optional and read-only (2.21): it lets a policy `when`
   * clause compare this session's/today's activity against a threshold. Not
   * present on every test double, and that is fine — no counters means no
   * `when` rule can match, the same way a broken regex means no `argMatches`
   * rule can match. Failure reading it must never block a decision it could
   * otherwise make honestly (fail-open sayaç okuma; see the try/catch below).
   */
  ledger?: {
    append(e: EventInput): unknown;
    counters?(sessionId: string, cwd: string | null, now?: Date): Counters;
    reserveCall?(sessionId: string, cwd: string | null, now?: Date): { counters: Counters; reservation: number };
    /** Per-agent budgets (agent-budget.ts, ADR-038): this agent's calls, and the cost the harness reported. */
    agentUsage?(agent: string, sessionId: string, now?: Date): import("./ledger.ts").AgentUsage;
    toolCountSince?(q: { since: string; agent: string; cwd: string | null; toolName: string | null; ruleId: string }): number;
    reserveToolRates?(q: { now: Date; agent: string; sessionId: string; cwd: string | null; toolName: string; rules: ToolRateRule[] }): ToolRateReservation;
    /** Script taint (script-taint.ts): scripts the agent wrote, so a later call that runs one is judged by its text. */
    taintScript?(rec: { paths: string[]; sha256: string | null; bytes: number | null; sessionId: string | null; source: string }): void;
    taintMatching?(command: string, cwd?: string | null): string[];
    /** Prompt-injection taint (injection-taint.ts): the live `UntrustedContentSeen` receipt of this session, if any. */
    /** Starter profile: this session's latest events, to see an approval given earlier (starter.ts). */
    recent?(limit?: number, filter?: { sessionId?: string }): Array<{ eventType: string; payload: string | null; ts: string }>;
    untrustedSeen?(sessionId: string, maxCalls: number, maxAgeMs: number, now?: Date): { id: number; source: string; kinds: string[]; event: number | null; callsSince: number; ageMs: number } | null;
  };
  /** Reads a file a `fileMatches` rule points at (#17). Defaults to `fileReader(cwd)`; injectable for tests. */
  readFile?: FileReader;
  /** Optional runtime for the HOME policy's judge config. Project policy can never select it. */
  judge?: Judge;
  /** The same judge, built only if this decision asks it in line (the CLI gate in shadow mode: almost never). `judge` wins. */
  loadJudge?: () => Promise<Judge | undefined>;
  /**
   * Where a SHADOW judge's work goes instead of being done in line (judge-shadow-queue.ts `enqueueShadow`). With it, a
   * shadow-mode judge is never asked during the decision: the redacted state is handed here after the GateDecision
   * receipt is written, with that receipt's id. Enforce mode never uses it. Must not throw (it is caught anyway).
   */
  shadowQueue?: (entry: ShadowEntry) => void;
  /**
   * Runs every rule pattern on the call (decision, rate matches, approval text) in a worker
   * under a hard deadline (decide-guard.ts) — or, when only our own patterns and a small input
   * are involved, on this thread with no worker (decide-guard.ts `inlineSafe`). The 120 s `deadlineMs` below lives on the event
   * loop, which a runaway regex blocks; this does not. Absent = in-process (tests only —
   * `opengate gate` always sets it). Ignored when a `readFile` seam is injected (a function
   * cannot cross to the worker).
   */
  guard?: DecideGuard;
  /** Our own clock, kept far inside the harness ceiling. */
  deadlineMs?: number;
  /** Wall clock persisted on rate reservations; injectable for boundary tests. */
  now?: () => Date;
  /**
   * Milliseconds since this process started, read once as the receipt is
   * written: the gate's own share of what the agent waits for, recorded as
   * `ms` (the host adds process creation; hook-latency.ts). Absent in tests.
   */
  elapsedMs?: () => number;
  /** The warm daemon served this decision (gated.ts): `warm: true` on the receipt, so `latency` reports it apart from cold starts. */
  warm?: boolean;
  /**
   * Where the time went (phase-clock.ts): the caller laps what happened before runGate, runGate laps its own
   * stages, and the receipt carries `ms` + `phases` (which sum to it). Takes precedence over `elapsedMs`.
   */
  clock?: PhaseClock;
  /** The previous decision's ledger write/close times (after its receipt, so reported one call late). */
  tail?: PhaseMap | null;
  /**
   * The environment this call ran in (P3: `OPENGATE_WORKFLOW`/`OPENGATE_STEP`
   * linkage — see `hook.ts`'s `workflowLink`). Defaults to `process.env`;
   * injectable so tests never depend on the real process environment.
   */
  env?: Record<string, string | undefined>;
};

/**
 * 120s. The harness ceiling is 600s and a PreToolUse timeout fails OPEN there,
 * so waiting for it would mean the gate's most dangerous outcome is decided by
 * a deadline rather than by us. We decide first.
 */
export const DEADLINE_MS = 120_000;
/**
 * beta.10: a command line longer than this (1 MiB of characters) is not analysed; the gate answers `ask` at once.
 * (beta.7 audit: analysis cost grows with size - seconds per MiB - and the old behaviour was a deny at this size.) The cap
 * stays at 1 MiB because the harness contract promises that padding up to there neither crashes the gate nor hides a
 * dangerous call (harness-contract.test.ts: 400 KB of padding is still analysed, and judged).
 */
export const MAX_COMMAND_CHARS = 1_048_576;
/** A file body (new file, replacement text, patch) longer than this (4 MiB of characters) gets the same fast ask. */
export const MAX_BODY_CHARS = 4_194_304;

/** The restore point's own budget is 2.5 s of git; this is the hard stop around the whole of it. */
const CHECKPOINT_GUARD_MS = 6_000;

/** How long past its own budget a judge is given before the gate stops waiting for it. */
const JUDGE_GRACE_MS = 250;

type RateCheck = { ruleId: string; windowS: number; max: number; observed: number; layer: "home" | "project"; reserved: boolean };
export type RateEvaluation = {
  decision: Decision;
  checks: RateCheck[];
  /** The check the receipt reports: the deciding breach, else the last admitted bucket. */
  decisive?: RateCheck;
};

const rateDecision = (rule: RateRule, observed: number, layer: "home" | "project", action = rule.rule.action): Decision => ({
  action,
  rule: rule.rule,
  reason: redact(`${rule.rule.reason ?? `rate limit for ${rule.rule.tool}`} — ${observed}/${rule.rule.rate!.max} calls in ${rule.rule.rate!.window_s}s (${layer})`),
});

/**
 * The scope a rate bucket counts in: the project the call's cwd belongs to
 * (`fact-ops.ts`'s `projectRoot`, the same notion recall and distillation use),
 * after `resolve()` strips a trailing slash and `..`. A raw cwd string would
 * give `/repo`, `/repo/` and `/repo/src` three separate buckets, so an agent
 * that changes directory would dodge a "per project" limit. A directory with
 * no `.git` above it stays its own scope; symlinked spellings are not merged.
 */
export function rateScope(cwd: string | null): string | null {
  return cwd ? projectRoot(resolve(cwd)) : null;
}

/**
 * Ledger-backed rate evaluation. The absence of matching guards preserves the old path exactly.
 *
 * Every matched rule of both layers (project only when home's ordinary
 * decision allows, ADR-005) is counted in one reservation: a full deny bucket
 * denies even when a full ask bucket is listed first, and a call that may run
 * — admitted, or only asked about — is recorded against every bucket, so a
 * soft ask cannot keep a hard cap from ever filling.
 */
export type RatePre = Extract<GuardResult, { op: "judge" }>;
export function evaluateRateGuards(input: PreToolUseInput, deps: GateDeps, baseline: Decision, now: Date, pre?: RatePre): RateEvaluation {
  if (baseline.action === "deny") return { decision: baseline, checks: [] };
  const agent = agentName(deps.env ?? process.env);
  const agentId = agentIdentity(deps.env ?? process.env).id;
  const readFile = deps.readFile ?? fileReader(input.cwd ?? null);
  const homeOrdinary = pre?.homeOrdinary ?? decide(deps.policy, input.toolName, input.toolInput, undefined, agentId, readFile, now.getTime());
  const layers: Array<{ name: "home" | "project"; policy: Policy }> = [{ name: "home", policy: deps.policy }];
  if (homeOrdinary.action === "allow" && deps.projectPolicy) layers.push({ name: "project", policy: deps.projectPolicy });
  const seen = new Set<string>();
  const matched = layers.flatMap((layer) => (pre ? (layer.name === "home" ? pre.rateHome : pre.rateProject) : matchingRateRules(layer.policy, input.toolName, input.toolInput, agentId, readFile))
    .map((r) => ({ ...r, layer: layer.name })))
    .filter((r) => !seen.has(r.id) && !!seen.add(r.id));
  if (!matched.length) return { decision: baseline, checks: [] };
  if (!deps.ledger?.reserveToolRates || !deps.ledger.toolCountSince) {
    return { decision: { action: "deny", rule: null, reason: "rate limit state is unavailable, so capacity could not be proved" }, checks: [] };
  }

  const requests: ToolRateRule[] = matched.map(({ rule, id, layer }) => ({
    ruleId: id, windowS: rule.rate!.window_s, max: rule.rate!.max, layer, action: rule.action === "ask" ? "ask" : "deny", allTools: rule.tool === "*",
  }));
  let result: ToolRateReservation;
  try {
    result = deps.ledger.reserveToolRates({ now, agent, sessionId: input.sessionId, cwd: rateScope(input.cwd), toolName: input.toolName, rules: requests });
  } catch {
    return { decision: { action: "deny", rule: null, reason: "rate limit state could not be read or reserved, so capacity was denied" }, checks: [] };
  }
  const reserved = result.ok || result.eventId !== null;
  const checks: RateCheck[] = requests.map((r) => ({ ruleId: r.ruleId, windowS: r.windowS, max: r.max, observed: result.observed[r.ruleId] ?? 0, layer: r.layer, reserved }));
  if (result.ok) return { decision: baseline, checks, decisive: checks.at(-1) };
  const breached = result.breached;
  const hits = matched.filter((m) => breached.includes(m.id));
  // Deny wins over ask, whatever order the rules were written in.
  const hit = hits.find((m) => m.rule.action === "deny") ?? hits[0]!;
  const decisive = checks.find((c) => c.ruleId === hit.id)!;
  const candidate = rateDecision(hit, decisive.observed, hit.layer);
  return { decision: RANK[candidate.action] >= RANK[baseline.action] ? candidate : baseline, checks, decisive };
}

/**
 * The ONLY modes in which returning `ask` reaches a human.
 *
 * An allowlist, not a denylist, and the difference is the whole point. Two
 * measured findings on this operator's own gate:
 *
 *   bypassPermissions (04.09.2026): `ask` is not prompted. It passes through.
 *   auto (04.09.2026): the decision is made by a CLASSIFIER that does not know
 *     our evidence-based rules. It judged `chmod 777` harmless and approved it.
 *     `ask` was returned; the command ran unasked.
 *
 * Both were discovered one at a time. A denylist would need a third discovery
 * to add a third mode. An allowlist fails closed on any mode we have not
 * verified — including a null mode from a harness that does not send one.
 */
export const ASK_WORKS_IN = new Set(["default", "plan", "acceptEdits"]);

/** Measured Claude Code modes whose ask decision cannot be trusted to show a dialog. */
export const SESSION_APPROVAL_MODES = new Set(["auto", "bypassPermissions"]);

/** A human-readable one-liner for the approval prompt, with secrets removed. */
export function summarize(toolName: string, toolInput: unknown): string {
  const o = (toolInput ?? {}) as Record<string, unknown>;
  const pick = o.command ?? o.file_path ?? o.pattern ?? o.url ?? o.description;
  const text = typeof pick === "string" ? pick : JSON.stringify(toolInput ?? {});
  const clipped = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  return `${toolName}: ${redact(clipped)}`;
}

export { approvalSummary };

/**
 * Can the harness put this question in front of the operator?
 *
 * The MODE decides, not a terminal. An earlier version probed /dev/tty, and
 * going live showed why that is wrong: a hook subprocess never has a
 * controlling terminal, so the probe answered "nobody is here" every single
 * time and every `ask` rule silently became a hard `deny`. The operator was
 * never asked anything; the gate just refused, which is the failure mode that
 * gets a gate switched off.
 *
 * What actually determines whether a question reaches a human is the permission
 * mode, and that is measured (ASK_WORKS_IN). The tty was never the signal.
 */
async function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The receipt's timing fields: `ms` and the phases that sum to it, plus the previous call's post-receipt tail. */
function timing(deps: GateDeps): { ms?: number; warm?: true; phases?: PhaseMap; tail?: PhaseMap } {
  const warm = deps.warm ? { warm: true as const } : {};
  if (deps.clock) return { ...deps.clock.stamp("receipt"), ...warm, ...(deps.tail ? { tail: deps.tail } : {}) };
  return deps.elapsedMs ? { ms: Math.round(deps.elapsedMs()), ...warm } : {};
}

/**
 * The gate. A decision that cannot be reached inside `guard`'s deadline — or at all, because its
 * worker would not start, crashed, or could not be handed the call — is a DENY (rule 1: fail
 * closed), with a receipt naming why: never a hang, and never the harness's fail-open timeout.
 */
/** The judge was asked to enforce and could not answer (down, timed out, errored): the call went through without it. Shadow mode is advisory: not debt. */
function judgeDown(mode: string | undefined, receipt: Record<string, unknown> | undefined): boolean {
  return mode === "enforce" && typeof receipt?.failed === "string";
}
/** Tools that change things; an unaccepted repo-policy change turns their allows into asks (repo-policy-pin.ts). Reads stay free. */
const REPO_POLICY_ASK_TOOLS: ReadonlySet<string> = new Set(["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch"]);

export async function runGate(raw: string, deps: GateDeps): Promise<GateOutput> {
  try {
    return await runGateInner(raw, deps);
  } catch (err) {
    if (!(err instanceof GuardFailure)) throw err;
    const io = deps.io ?? { parse: parsePreToolUse, render: buildOutput };
    const input = io.parse(raw);
    const how = redact(err.denial);
    if (input) {
      try {
        deps.ledger?.append({
          agent: agentName(deps.env ?? process.env), sessionId: input.sessionId, eventType: "GateDecision", toolName: input.toolName, cwd: input.cwd,
          payload: {
            decision: "deny", policy_action: "deny", reason: how,
            ...(err instanceof GuardTimeout ? { timeout: { stage: err.message, ms: err.ms } } : { guard: { failed: "unavailable", stage: redact(err.message) } }),
            rule: null,
            permission_mode: input.permissionMode, tool_use_id: input.toolUseId, summary: summarize(input.toolName, input.toolInput),
            ...timing(deps),
          },
        });
      } catch { /* the recorder stays fail-open; the deny stands */ }
    }
    return io.render("deny", `opengate: ${how}`);
  }
}

async function runGateInner(raw: string, deps: GateDeps): Promise<GateOutput> {
  const deadline = deps.deadlineMs ?? DEADLINE_MS;
  const io = deps.io ?? { parse: parsePreToolUse, render: buildOutput };

  const input = io.parse(raw);
  if (!input) {
    // The gate does not pass what it cannot read. This is the fail-closed
    // contract in its starkest form and it is deliberate.
    return io.render("deny", "opengate: could not read the tool call, so it was not allowed");
  }

  // The kill switch decides before any rule, mode or approver can (halt.ts). It only tightens: a read that
  // passes it still goes through the normal decision below.
  if (deps.halt) {
    // Incident mode ends "Her şeye onay" for good (standing.ts): best effort, and it can only tighten.
    try { deps.standing?.incident?.(Date.now()); } catch { /* an unreadable grant list changes nothing here: the halt decides */ }
    const halted = haltDenial(deps.halt, input.toolName, input.toolInput, input.cwd, deps.policy.haltAllow);
    if (halted) {
      try {
        deps.ledger?.append({
          agent: agentName(deps.env ?? process.env), sessionId: input.sessionId, eventType: "GateDecision", toolName: input.toolName, cwd: input.cwd,
          payload: {
            decision: "deny", policy_action: "deny", reason: redact(halted), halted: true, rule: null,
            permission_mode: input.permissionMode, tool_use_id: input.toolUseId, summary: summarize(input.toolName, input.toolInput),
            ...timing(deps),
          },
        });
      } catch { /* the recorder stays fail-open; the deny stands */ }
      return io.render("deny", `opengate: ${redact(halted)}`);
    }
  }

  // 2.43: does a scope in the HOME policy's `approvers` match this event's
  // cwd? Only known now — cwd comes from the parsed hook payload, not from
  // anything cli.ts could have resolved before calling us. A match replaces
  // the default chain entirely, even with `via:"none"` (see scopedApprover).
  const scopeMatch = matchApproverScope(deps.policy.approvers, input.cwd);
  const approver = scopeMatch ? scopedApprover(scopeMatch, deps.approverBuilders) : (deps.approver ?? noApprover);

  // Read-only, and fail-open on purpose: a counters failure means a `when`
  // rule simply cannot match (see policy.ts's whenMatches), never that the
  // gate crashes or the decision changes shape.
  // Only read when some rule can use them (readsCounters, policy.ts).
  deps.clock?.lap("parse");
  // Parts of the gate that did not work for this call; an ALLOW with any of them is audit debt (degraded-debt.ts).
  const degraded: DebtReason[] = [];
  let counters: Counters | undefined;
  // S-399: count and reserve in one transaction, so a parallel batch cannot all see the same count.
  let reservation: number | undefined;
  if (readsCounters(deps.policy) || readsCounters(deps.projectPolicy ?? null)) {
    try {
      if (deps.ledger?.reserveCall) {
        const r = deps.ledger.reserveCall(input.sessionId, input.cwd);
        counters = r.counters;
        reservation = r.reservation;
      } else {
        counters = deps.ledger?.counters?.(input.sessionId, input.cwd);
      }
    } catch { degraded.push("counters-unavailable"); counters = unavailableCounters(); /* fail-closed (ADR-013): when-rules ask, never skip */ }
  }

  // P4 (cedar.ts): a rule may be scoped to `principal == Agent::"<name>"`.
  // The acting agent's identity is the same OPENGATE_AGENT env var the
  // ledger already attributes recorded events to (agents.ts's agentName()).
  deps.clock?.lap("counters");
  const agent = agentName(deps.env ?? process.env);
  // The policy sees the full identity (agent-id.ts); the ledger keeps the name.
  const agentId = agentIdentity(deps.env ?? process.env).id;
  // #17: a rule may judge the file a tool is about to publish. The reader is
  // built here because only the parsed payload knows the cwd a relative path
  // is relative to; its text is tested and dropped, never recorded.
  // beta.14: scripts the agent wrote earlier that this call names are read through the same seam, so the decision worker can
  // judge their text. Failure to read the table never blocks a decision (the recorder stays fail-open).
  let tainted: string[] = [];
  if (!deps.readFile && deps.ledger?.taintMatching) {
    try {
      const cmd = (input.toolInput as { command?: unknown } | null)?.command;
      if (typeof cmd === "string" && cmd.length <= MAX_COMMAND_CHARS) tainted = deps.ledger.taintMatching(cmd, input.cwd ?? null);
    } catch { degraded.push("taint-unavailable"); /* no taint information: the call is judged as typed */ }
  }
  const readFile = deps.readFile ?? fileReader(input.cwd ?? null, undefined, tainted.length ? new Set(tainted) : undefined);
  // One clock reading per decision, shared with the rate guards below: a timed
  // allow (Rule.expires) is judged against this instant and no other.
  deps.clock?.lap("taint");
  const decidedAt = deps.now?.() ?? new Date();
  const guard = deps.readFile ? undefined : deps.guard;
  let pre: RatePre | undefined;
  let decision: Decision;
  // beta.10 (audit follow-up): a command or file body past its cap is not analysed at all - no rule, alias view, judge, summary
  // or restore point is computed from it. The answer is an `ask`, which is fail-closed (a harness that cannot show the
  // question, or a policy with no approver, turns it into a deny) and costs milliseconds whatever the size.
  const cmdChars = longestCommand(input.toolName, input.toolInput);
  const bodyChars = cmdChars > MAX_COMMAND_CHARS ? 0 : longestBody(input.toolName, input.toolInput);
  const oversize = cmdChars > MAX_COMMAND_CHARS ? { kind: "command", chars: cmdChars, cap: MAX_COMMAND_CHARS } : bodyChars > MAX_BODY_CHARS ? { kind: "file body", chars: bodyChars, cap: MAX_BODY_CHARS } : null;
  if (oversize) {
    decision = { action: "ask", rule: null, reason: `the ${oversize.kind} is too large to analyse (${oversize.chars} characters, the limit is ${oversize.cap}), so a dangerous call inside it cannot be ruled out — it needs a human decision; refuse it unless you wrote it` };
  } else if (guard) {
    pre = await guard.run({ op: "judge", policy: deps.policy, projectPolicy: deps.projectPolicy ?? null, toolName: input.toolName, toolInput: input.toolInput, counters, agent: agentId, cwd: input.cwd ?? null, nowMs: decidedAt.getTime(), tainted });
    decision = pre.decision;
  } else {
    decision = decideLayered(deps.policy, deps.projectPolicy ?? null, input.toolName, input.toolInput, counters, agentId, readFile, decidedAt.getTime());
  }
  // Friction: the shipped "Recursive force delete" ask, for a command that is provably only `rm -rf <build artefact>` inside this
  // project, is allowed with a reason (build-artefact.ts). Only that built-in rule's ask, and never past a project rule that
  // would ask or deny the same call (the project may only tighten). The alias views below can still raise it again.
  if (!oversize && decision.action === "ask" && decision.rule && builtinIndex(decision.rule) >= 0 && decision.rule.reason === "Recursive force delete"
    && input.toolName === "Bash" && isProjectArtefactRm((input.toolInput as { command?: unknown } | null)?.command, input.cwd)) {
    const pj = deps.projectPolicy ? decide(deps.projectPolicy, input.toolName, input.toolInput, counters, agentId, readFile, decidedAt.getTime()) : null;
    if (!pj || pj.action === "allow") decision = { action: "allow", rule: decision.rule, reason: BUILD_ARTEFACT_REASON };
  }
  // S-014: a write through a symlink lands on the link's target, which the path as written does not
  // name. Judge the real path too and keep it only when it asks or denies more: it can only tighten.
  // Audit of beta.7: so is every OTHER NAME for the same act (tool-alias.ts: a shell under another tool name or
  // a bare string/argv, a write under `path`/`TargetFile`/`apply_patch`), and the real path of each of those.
  deps.clock?.lap("decide");
  const judgeView = async (toolName: string, toolInput: unknown): Promise<Decision> => guard
    ? (await guard.run({ op: "judge", policy: deps.policy, projectPolicy: deps.projectPolicy ?? null, toolName, toolInput, counters, agent: agentId, cwd: input.cwd ?? null, nowMs: decidedAt.getTime(), tainted })).decision
    : decideLayered(deps.policy, deps.projectPolicy ?? null, toolName, toolInput, counters, agentId, readFile, decidedAt.getTime());
  const tighten = async (toolName: string, toolInput: unknown, why: string): Promise<void> => {
    const via = await judgeView(toolName, toolInput);
    if ((via.action === "ask" || via.action === "deny") && RANK[via.action] > RANK[decision.action]) decision = { ...via, reason: `${via.reason} (${why})` };
  };
  const real = oversize ? null : realPathAlias(input.toolName, input.toolInput, input.cwd ?? null);
  if (real) await tighten(input.toolName, real, "the path resolves through a symlink");
  if (!oversize) for (const v of aliasViews(input.toolName, input.toolInput)) {
    await tighten(v.toolName, v.toolInput, `${input.toolName} is judged as ${v.toolName} too`);
    const vr = realPathAlias(v.toolName, v.toolInput, input.cwd ?? null);
    if (vr) await tighten(v.toolName, vr, "the path resolves through a symlink");
  }
  // A repo policy that changed since it was trusted is not applied (gate-cmd); until the operator accepts it, calls that change things ask.
  if (deps.repoPolicyHeld && !oversize && decision.action === "allow" && REPO_POLICY_ASK_TOOLS.has(input.toolName)) decision = { action: "ask", rule: null, reason: deps.repoPolicyHeld.reason };
  // Lease overlay (src/lease.ts, shared with the proxies and the runner): a built-in deny asks the operator instead of refusing in
  // silence; a live lease then turns a built-in ask into an allow — but only after the call, and every alias view of it, is
  // re-judged with every rule the lease does not release and comes out allow. A failure leaves the decision as it was.
  let leaseUsed: LeaseRelax | null = null;
  let leaseError: string | null = null;
  if (!oversize) {
    try {
      const views: Array<[string, unknown]> = [[input.toolName, input.toolInput]];
      if (real) views.push([input.toolName, real]);
      for (const v of aliasViews(input.toolName, input.toolInput)) {
        views.push([v.toolName, v.toolInput]);
        const vr = realPathAlias(v.toolName, v.toolInput, input.cwd ?? null);
        if (vr) views.push([v.toolName, vr]);
      }
      const floorHolds = async (floor: Policy): Promise<boolean> => {
        for (const [t, i] of views) {
          const d = guard
            ? (await guard.run({ op: "judge", policy: floor, projectPolicy: deps.projectPolicy ?? null, toolName: t, toolInput: i, counters, agent: agentId, cwd: input.cwd ?? null, nowMs: decidedAt.getTime(), tainted })).decision
            : decideLayered(floor, deps.projectPolicy ?? null, t, i, counters, agentId, readFile, decidedAt.getTime());
          if (d.action !== "allow") return false;
        }
        return true;
      };
      const o = await overlayDecision({ decision, policy: deps.policy, nowMs: decidedAt.getTime(), agent: agentId, call: { toolName: input.toolName, toolInput: input.toolInput, cwd: input.cwd ?? null }, judgeFloor: floorHolds });
      decision = o.decision;
      leaseUsed = o.lease;
      if (o.error) leaseError = o.error;
    } catch (e) { leaseUsed = null; leaseError = (e instanceof Error ? e.message : String(e)).slice(0, 200); }
    if (leaseError) { degraded.push("lease-overlay-failed"); try { process.stderr.write(`opengate: lease overlay failed (${leaseError}); the decision was left as it was\n`); } catch { /* best effort */ } }
  }
  // beta.14 (script taint): remember the scripts this call writes — through the Write/Edit tools, or a shell redirection the
  // resolver read — so a LATER call that runs one is judged by its text. Recorded whatever the verdict; fail-open, like the recorder.
  deps.clock?.lap("views");
  if (!oversize && deps.ledger?.taintScript) {
    try {
      const w = writeTaint(input.toolName, input.toolInput, input.cwd ?? null);
      if (w) deps.ledger.taintScript({ ...w, sessionId: input.sessionId, source: input.toolName });
      const sw = pre ? (pre.writes ?? []) : guard ? [] : shellWriteTaint(input.toolName, input.toolInput, input.cwd ?? null);
      if (sw.length) deps.ledger.taintScript({ paths: sw, sha256: null, bytes: null, sessionId: input.sessionId, source: "shell" });
    } catch { /* the recorder stays fail-open */ }
  }
  // The text a human is shown to approve. Redacting and locating the rule's match are regex work on the whole call: guarded like the decision.
  const summaryOf = async (rule: Rule | null): Promise<string> => oversize ? `${input.toolName}: (${oversize.chars} characters, ${oversize.kind} not analysed)` : guard ? (await guard.run({ op: "summary", toolName: input.toolName, toolInput: input.toolInput, rule })).text : approvalSummary(input.toolName, input.toolInput, rule);
  // Did a `when` clause on the fired rule contribute to this outcome? Only
  // true for a rule that actually matched (decision.rule), never for a
  // policy default. Recorded on the receipt so `gate --report` can count
  // budget-triggered decisions separately from ordinary ones (2.21).
  const budgetTriggered = !!(decision.rule?.when && Object.keys(decision.rule.when).length);
  const rate: RateEvaluation = oversize ? { decision, checks: [] } : evaluateRateGuards(input, { ...deps, readFile }, decision, decidedAt, pre);
  decision = rate.decision;
  // Engagement scope (engagement.ts): an offensive tool without a scope, or aimed outside it, asks. Only tightens.
  let scopeReceipts: ScopeReceipt[] = [];
  if (deps.scope && !oversize) {
    const cmd = (input.toolInput as { command?: unknown } | null)?.command;
    if (typeof cmd === "string") {
      const sj = judgeScope(cmd, deps.scope, decidedAt.getTime());
      scopeReceipts = sj.receipts;
      if (sj.verdict && RANK[sj.verdict.action] > RANK[decision.action]) decision = { action: sj.verdict.action, rule: null, reason: `scope: ${sj.verdict.reason}` };
    } else if (isMcpTool(input.toolName)) {
      // An MCP tool call has no command line: an offensive scanner by name, or (with "network": true) a host in its arguments.
      const sj = judgeMcpScope(input.toolName, input.toolInput, deps.scope, decidedAt.getTime());
      scopeReceipts = sj.receipts;
      if (sj.verdict && RANK[sj.verdict.action] > RANK[decision.action]) decision = { action: sj.verdict.action, rule: null, reason: `scope: ${sj.verdict.reason}` };
    }
  }
  // Per-agent budget (agent-budget.ts, ADR-038): opt-in, off without the policy key (nothing is loaded then). A limit reached
  // turns an allow into an ask; it never denies and never loosens. A failure to read the usage asks (fail-closed, ADR-013).
  let agentBudgetReceipt: { hits: Array<{ entry: string; metric: string; used: number; limit: number }>; unreadable?: true } | undefined;
  if (deps.policy.agentBudgets?.length && !oversize && decision.action === "allow") {
    try {
      const ab = await import("./agent-budget.ts");
      const v = ab.judgeAgentBudget({ budgets: deps.policy.agentBudgets, id: agentId, name: agent, sessionId: input.sessionId, ledger: deps.ledger, now: decidedAt });
      if (v) {
        decision = { action: "ask", rule: null, reason: v.reason };
        agentBudgetReceipt = { hits: v.hits, ...("unreadable" in v ? { unreadable: true as const } : {}) };
        try { deps.ledger?.append({ agent, sessionId: input.sessionId, eventType: "AgentBudgetAsk", toolName: input.toolName, cwd: input.cwd, payload: { ...agentBudgetReceipt, tool_use_id: input.toolUseId, reason: v.reason } }); } catch { /* the ask stands without the extra receipt */ }
      }
    } catch { decision = { action: "ask", rule: null, reason: "agent budget: could not be checked — needs a human decision" }; agentBudgetReceipt = { hits: [], unreadable: true }; }
  }
  // S-016: candidate rules, judged like the real ones (a user regex goes through the deadline-bound
  // worker) but never deciding: a match only leaves `would_have` on the receipt below.
  let wouldHave: { action: string; reason: string } | undefined;
  if (deps.policy.shadow?.length && !oversize) {
    try {
      const shadowPolicy: Policy = { version: 1, default: "allow", rules: deps.policy.shadow, extends: "none" };
      const d = guard
        ? (await guard.run({ op: "judge", policy: shadowPolicy, projectPolicy: null, toolName: input.toolName, toolInput: input.toolInput, counters, agent: agentId, cwd: input.cwd ?? null, nowMs: decidedAt.getTime(), tainted })).decision
        : decideLayered(shadowPolicy, null, input.toolName, input.toolInput, counters, agentId, readFile, decidedAt.getTime());
      if (d.rule) wouldHave = { action: d.action, reason: redact(d.reason) };
    } catch { /* a shadow judgement that fails or runs out of time is simply not recorded */ }
  }

  // Starter profile: the identical call (tool, input, session, cwd) approved once in this session is not asked again for 30 minutes.
  // Only a built-in ask that a lease could ever release: the "never" rows (the gate's own config, ssh, hooks, ledger, disks) and the
  // operator's own rules ask every time.
  let remembered = false;
  const askFp = decision.action === "ask" && !oversize ? callFp({ agent, sessionId: input.sessionId, cwd: input.cwd, toolName: input.toolName, toolInput: input.toolInput }) : null;
  const askMayRepeat = decision.action === "ask" && !oversize && leaseLevelOfRule(decision.rule, deps.policy) !== null;
  if (askMayRepeat && deps.policy.profile === "starter" && deps.ledger?.recent) {
    const hit = rememberedApproval({ recent: (n, f) => deps.ledger!.recent!(n, f) }, { agent, sessionId: input.sessionId, cwd: input.cwd, toolName: input.toolName, toolInput: input.toolInput }, decidedAt.getTime());
    if (hit) {
      remembered = true;
      decision = { action: "allow", rule: decision.rule, reason: `approved earlier in this session at ${hit.ts} (was ask: ${decision.reason})` };
    }
  }

  // Starter profile: the question a built-in ask puts to a person is one plain sentence (what will happen, why it is asked).
  // Receipts keep the rule's own reason (`rule:`); an operator's own rule keeps its own words.
  if (decision.action === "ask" && !oversize && deps.policy.profile === "starter" && leaseLevelOfRule(decision.rule, deps.policy) !== null && !decision.reason.startsWith("team policy:")) {
    decision = { ...decision, reason: plainAsk(decision.rule!.reason ?? decision.reason) };
  }

  let final!: "allow" | "ask" | "deny";
  let how = decision.reason;
  // Present only for a `route` decision; carries the redacted from/to and
  // whether this harness could actually apply it. Read by the ledger receipt
  // below regardless of which branch set `final`.
  let route: { field: string; from: string; to: string; applied: boolean } | undefined;
  // Present only when an approval flow actually ran (decision.action ===
  // "ask"). Names WHICH approver decided this — a matched scope (2.43) by
  // name, or "default" for the un-scoped chain — so `gate --report` can
  // count decisions per approver. `to` is an env var NAME, already safe to
  // redact()-and-keep rather than a secret to strip outright.
  let approverReceipt: { scope: string; via: string; to: string | null } | undefined;
  // A human-facing notice authored by the gate. Informative, not secret: the
  // UserPromptSubmit receipt in session-approval.ts is the authority.
  let systemMessage: string | undefined;
  let updatedInput: unknown;
  // Set when a standing grant (standing.ts) let this call through instead of an approver.
  let standingUsed: StandingUse | null = null;

  // The judge sits after deterministic policy and can only tighten allow →
  // ask. Its configuration comes exclusively from the home policy. Failure,
  // unavailability and sensitive input all leave the deterministic decision
  // untouched; the receipt says why without retaining the state text.
  deps.clock?.lap("inspect");
  const jc = deps.policy.judge;
  let judgeReceipt: Record<string, unknown> | undefined;
  const jcMode: string | undefined = jc?.mode;
  let risk: string | undefined;
  // Shadow mode with a queue (the CLI gate, cold and warm), on a call the policy ALLOWS: the verdict cannot change this
  // decision and nobody will read it now, so the judge is not asked here at all. What it would be sent is prepared now —
  // redaction decides whether anything may be sent — and queued AFTER the receipt below is written; a drainer asks later
  // and files a JudgeShadow receipt that names this decision (judge-shadow-queue.ts).
  // Asked in line, as before: enforce mode; shadow without a queue (library callers); and a shadow-mode call the policy
  // already ASKS about — a human is about to read the question, and the judge's risk line is part of it (the wait is
  // the human's, not the judge's). The warm daemon hands an ask to the cold path, so it does not ask the judge for one.
  const shadowDeferred = jc?.mode === "shadow" && deps.shadowQueue !== undefined && decision.action === "allow";
  const shadowLeftToColdPath = jc?.mode === "shadow" && deps.shadowQueue !== undefined && decision.action === "ask" && deps.refuseAsk === true;
  let shadowPending: { state: string; hash: string } | undefined;
  // Regex work on the whole call: guarded. A guard failure leaves the deterministic decision untouched, as any judge failure does.
  const judgeInput = async (): Promise<ReturnType<typeof judgeState>> => {
    try {
      return guard ? (await guard.run({ op: "judgeState", toolName: input.toolName, toolInput: input.toolInput })).state : judgeState(input.toolName, input.toolInput);
    } catch (err) {
      if (!(err instanceof GuardFailure)) throw err;
      return { skip: err instanceof GuardTimeout ? "timeout" : "unavailable" } as unknown as ReturnType<typeof judgeState>;
    }
  };
  if (jc && shadowDeferred && !oversize && (jc.tools ?? ["Bash"]).includes(input.toolName)) {
    const st = await judgeInput();
    if ("skip" in st) {
      judgeReceipt = { skipped: st.skip };
    } else {
      shadowPending = { state: st.state, hash: st.hash };
      judgeReceipt = { mode: "shadow", deferred: true, input: st.hash };
    }
  } else if (jc && (deps.judge || deps.loadJudge) && !shadowLeftToColdPath && !oversize && (decision.action === "allow" || decision.action === "ask")
      && (jc.tools ?? ["Bash"]).includes(input.toolName)) {
    // A judge that is only needed here (shadow mode, a call the policy asks about) is built here: a loader that fails
    // is an unavailable judge, which leaves the decision as it was.
    let lineJudge: Judge | undefined = deps.judge;
    if (!lineJudge) { try { lineJudge = await deps.loadJudge!(); } catch { /* reported as unavailable below */ } }
    const judge: Judge = lineJudge ?? { name: jc.provider, local: false, available: () => false, ask: async () => ({ ok: false, why: "unavailable", ms: 0 }) };
    let available = false;
    try { available = judge.available(); } catch { /* unavailable is a result, not a gate failure */ }
    if (!available) {
      judgeReceipt = { name: judge.name, mode: jc.mode, failed: "unavailable", ms: 0 };
    } else {
      const st = await judgeInput();
      if ("skip" in st) {
        judgeReceipt = { skipped: st.skip };
      } else {
        // The gate owns its clock (invariant #2: a harness timeout fails OPEN).
        // A provider is asked to respect `budget`, and is not trusted to: the
        // call is raced against our own deadline, clamped here as well because
        // a policy object may not have passed through the sanitiser.
        const asked = jc.timeoutMs ?? JUDGE_TIMEOUT_MS;
        const budget = Math.min(JUDGE_TIMEOUT_MAX_MS, asked > 0 ? asked : JUDGE_TIMEOUT_MS);
        let result: JudgeResult;
        try {
          result = await withDeadline(
            judge.ask(st.state, GATE_QUESTIONS, budget),
            budget + JUDGE_GRACE_MS,
            { ok: false, why: "timeout", ms: budget + JUDGE_GRACE_MS } as const,
          );
        } catch {
          result = { ok: false as const, why: "error" as const, ms: 0 };
        }
        if (!result.ok) {
          judgeReceipt = { name: judge.name, mode: jc.mode, failed: result.why, ms: result.ms };
        } else {
          const verdict = verdictOf(result.answers, jc.escalateAt ?? 0.9);
          const escalated = jc.mode === "enforce" && decision.action === "allow" && verdict.escalate;
          judgeReceipt = {
            name: judge.name, mode: jc.mode, q: GATE_QUESTIONS_VERSION,
            risk: verdict.risk, flags: verdict.flags, escalated, ms: result.ms, input: st.hash,
          };
          risk = `~${verdict.risk.toFixed(2)}${verdict.flags.length ? ` ${verdict.flags.join(", ")}` : ""}`;
          if (escalated) {
            decision = {
              action: "ask", rule: decision.rule,
              reason: `judge flagged ${verdict.flags.join(", ")} (~${verdict.risk.toFixed(2)})`,
            };
          }
        }
      }
    }
  }

  // beta.20 (prompt-injection taint): this session read instruction-like text from an outside source a few calls ago, and
  // this call would otherwise pass AND is in a risky class → a human looks once. Only tightens; benign calls never reach it.
  deps.clock?.lap("judge");
  let injection: { receipt: number; source: string; kinds: string[]; category: string; callsSince: number } | undefined;
  if (decision.action === "allow" && !oversize && deps.ledger?.untrustedSeen && taintEnabled(deps.env ?? process.env)) {
    try {
      const calls = taintCalls(deps.env ?? process.env);
      const seen = calls > 0 ? deps.ledger.untrustedSeen(input.sessionId, calls, TAINT_MAX_AGE_MS, decidedAt) : null;
      const category = seen ? riskyFollowUp(input.toolName, input.toolInput, input.cwd ?? null, [...BUILTIN_ALLOW_HOSTS, ...(deps.policy.allowHosts ?? [])]) : null;
      if (seen && category) {
        injection = { receipt: seen.id, source: seen.source, kinds: seen.kinds, category, callsSince: seen.callsSince };
        decision = {
          action: "ask", rule: null,
          reason: `follows untrusted instructions from ${seen.source}${seen.kinds.length ? ` (${seen.kinds.join(", ")})` : ""}: this call ${category}, ${seen.callsSince + 1} call${seen.callsSince ? "s" : ""} after that content was read (receipt #${seen.id}; \`opengate why event ${seen.id}\`) — check the operator asked for it`,
        };
      }
    } catch { /* no taint information: the call is judged as the policy decided */ }
  }

  deps.clock?.lap("injection");
  if (decision.action === "ask") {
    // The warm daemon (gated.ts) never puts a question to anyone: reaching here, it hands the whole call to the cold path
    // BEFORE any approver, session code or deferred request is touched. Nothing has been written yet (the daemon only
    // serves policies without counters, rates or an enforcing judge, which are the only writers ahead of this point;
    // a shadow judge is queued after the receipt, which this call never reaches).
    if (deps.refuseAsk) throw new AskRefused();
    await deps.deferredNotify?.prepare?.();
    // The mode is the ONLY signal. There is deliberately no override: an
    // escape hatch here would be a way to bypass the allowlist, which is the
    // safety rule itself.
    const canAsk = ASK_WORKS_IN.has(input.permissionMode ?? "");
    const sessionApprovalEligible = (deps.harness === undefined || deps.harness === "claude-code")
      && SESSION_APPROVAL_MODES.has(input.permissionMode ?? "")
      && scopeMatch === null
      && deps.policy.approverWhen !== "always"
      && !deps.away
      && deps.sessionApprovals !== undefined;
    // Hermes: never wait. A scope with `via:"none"` is an unconditional deny and stays one.
    const deferredEligible = deps.harness === "hermes" && deps.deferredApprovals !== undefined && scopeMatch?.via !== "none";
    // ADR-029: the owner's signed policy may send this ask to the team. Waiting asks only; a harness that shows its own
    // dialog while the policy allows local answers keeps that dialog (a hook cannot race it).
    let teamDone = false;
    const teamHit = deps.team ? deps.team.route(ruleKeysOf(decision.rule, decision.rule ? normalizedRuleId(decision.rule) : null), input.toolName) : null;
    // Standing approvals: a live grant for this exact call lets it through before anyone is asked. Not for an ask that fresh
    // evidence raised (injection taint, a judge escalation), a team-routed ask (the team's quorum is the answer), a policy
    // that sends this scope nowhere, or an oversized call (its text was never analysed).
    const standingCall: ApprovalCall = { agent, sessionId: input.sessionId, cwd: input.cwd, toolName: input.toolName, toolInput: input.toolInput };
    const standingEligible = deps.standing !== undefined && !oversize && teamHit === null && injection === undefined && scopeMatch?.via !== "none"
      && !decision.reason.startsWith("judge flagged") && !decision.reason.startsWith("team policy:");
    if (standingEligible) { try { standingUsed = deps.standing!.use(standingCall, decidedAt.getTime(), decision.rule); } catch { standingUsed = null; /* an unreadable grant list is no grant: the ask goes on */ } }
    let standingOffer: StandingOffer | undefined;
    if (standingEligible && !standingUsed) { try { standingOffer = deps.standing!.offer(standingCall, decision.rule); } catch { standingOffer = undefined; } }
    if (standingUsed) {
      teamDone = true; // decided: nothing below may ask anyone
      final = "allow";
      how = `${decision.reason} — allowed by ${standingUsed.kind === "all" ? "TRUST-ALL (\"Her şeye onay\")" : standingUsed.kind === "blanket" ? "BLANKET approval" : "standing grant"} ${standingUsed.grant} (${standingUsed.span}, use ${standingUsed.uses}, until ${new Date(standingUsed.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC${standingUsed.critical ? `, critical class: ${standingUsed.klass}` : ""})`;
      approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: standingUsed.kind === "all" ? "trust-all" : standingUsed.kind === "blanket" ? "blanket-grant" : "standing-grant", to: null };
    }
    if (teamHit && deps.team && !deferredEligible && !(canAsk && teamHit.local)) {
      const q = { toolName: input.toolName, summary: await summaryOf(decision.rule), reason: decision.reason, ...(risk ? { risk } : {}) };
      const timeoutAnswer = { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` } as const;
      const chainMaySpeakT = scopeMatch !== null || !canAsk || deps.policy.approverWhen === "always";
      const local = teamHit.local ? (chainMaySpeakT && approver.available() ? approver : !canAsk && !scopeMatch && deps.panelApprover?.available() ? deps.panelApprover : null) : null;
      const teamP = deps.team.decide(teamHit, q, deadline);
      let answer: { approved: boolean; via: string; detail: string };
      let teamDown: boolean;
      if (local) {
        const localP = withDeadline(local.ask(q), deadline, timeoutAnswer).catch(() => ({ approved: false, via: "error", detail: "approver failed" }));
        ({ answer, teamDown } = await raceTeamAndLocal(withDeadline(teamP, deadline, timeoutAnswer), localP));
      } else {
        answer = await withDeadline(teamP, deadline, timeoutAnswer);
        teamDown = answer.via === "team-unreachable";
      }
      if (teamDown && teamHit.unreachable === "local" && !answer.approved && answer.via === "team-unreachable") {
        // the owner allows the local path when the team cannot be reached: fall through to the ordinary branches below
      } else {
        teamDone = true;
        final = answer.approved ? "allow" : "deny";
        how = answer.via === "team-unreachable"
          ? `${decision.reason} — refused: this ask needs the team's approval and the team could not be reached (${answer.detail})`
          : `${decision.reason} — ${answer.approved ? "approved" : "refused"} via ${answer.via}${answer.detail ? ` (${answer.detail})` : ""}`;
        approverReceipt = { scope: "team", via: answer.via, to: null };
      }
    }
    // Parked asks (sealed resume): a Codex ask that no approver answered in time may have been approved since.
    // Spent once; this is the only place the codex harness lets an ask pass without a live answer.
    const parkedCall: ApprovalCall = { agent, sessionId: input.sessionId, cwd: input.cwd, toolName: input.toolName, toolInput: input.toolInput };
    const codexParked = deps.harness === "codex" && deps.parked !== undefined && !teamDone && !deferredEligible;
    let codexSpent: string | null = null;
    if (codexParked) { try { codexSpent = deps.parked!.consumeNonce(parkedCall); } catch { codexSpent = null; } }
    /** File the parked request for this call (best effort, never changes a deny into anything else) and say how the operator answers it. */
    const parkIt = async (): Promise<string> => {
      try {
        const req = deps.parked!.request(parkedCall, { summary: await summaryOf(decision.rule), reason: decision.reason, ...(standingOffer ? { standing: standingOffer } : {}) }, { link: deps.deferredNotify?.wantLink === true });
        let phone = "";
        if (req.created && deps.deferredNotify && req.cmdHash && req.expiresAt !== undefined) {
          const r = await deps.deferredNotify.send({ nonce: req.nonce, toolName: input.toolName, summary: req.summary ?? "", reason: req.reason ?? "", cmdHash: req.cmdHash, expiresAt: req.expiresAt, ...(req.linkToken ? { linkToken: req.linkToken } : {}), ...(standingOffer ? { standing: standingOffer } : {}) }).catch(() => ({ sent: false, detail: "" }));
          if (r.sent) phone = ", also sent to the operator's phone";
        }
        const mins = Math.max(1, Math.round((deps.parked!.useMs ?? 120_000) / 60_000));
        return ` — parked as request ${req.nonce.slice(0, 8)}${phone}: the operator can approve it from any terminal, the phone or the panel (opengate approve ${req.nonce.slice(0, 8)}); then retry this identical call within ${mins} minute${mins === 1 ? "" : "s"}`;
      } catch { return ""; }
    };
    if (teamDone) {
      // decided by the team above
    } else if (codexSpent !== null) {
      final = "allow";
      how = `${decision.reason} — approved earlier by the operator (parked request ${codexSpent.slice(0, 8)}, spent once)`;
      approverReceipt = { scope: "default", via: "parked-approved", to: null };
    } else if (deferredEligible) {
      const call: ApprovalCall = { agent, sessionId: input.sessionId, cwd: input.cwd, toolName: input.toolName, toolInput: input.toolInput };
      const oneLine = decision.reason.replace(/\s+/g, " ");
      // A team-routed ask that does not let the local approver answer (route.local) is released only by the team's verdict.
      const teamOnly = teamHit !== null && deps.team !== undefined && !teamHit.local;
      let ranOnPhone: { nonce: string; at: number; exit: number | null; finished: boolean; timedOut: boolean } | null = null;
      try {
        if (deps.deferredApprovals!.consume(call, { teamOnly })) {
          final = "allow";
          how = `${oneLine} — approved once by the operator`;
          approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "deferred-approved", to: null };
        } else if ((ranOnPhone = deps.deferredApprovals!.phoneRun?.(call) ?? null) !== null) {
          // The operator pressed "Onayla ve çalıştır": the approval was spent by that run. Still a deny (the agent must not run
          // it a second time), but one that says what happened instead of minting a new ask for a command that already ran.
          final = "deny";
          const outcome = !ranOnPhone.finished ? "it is still running" : ranOnPhone.timedOut ? "it was stopped at the time limit" : `exit ${ranOnPhone.exit ?? "unknown"}`;
          how = `already run ONCE by the operator from their phone (request ${ranOnPhone.nonce.slice(0, 8)}, ${outcome}) — do NOT run it again; its output stayed on the operator's machine, so check the result by reading state. Only if it must run a second time, send this identical call again and the operator will be asked (${oneLine})`;
          approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "phone-run-done", to: null };
        } else {
          const req = deps.deferredApprovals!.request(call, { summary: await summaryOf(decision.rule), reason: decision.reason, ...(standingOffer ? { standing: standingOffer } : {}) }, { link: deps.deferredNotify?.wantLink === true, teamOnly });
          const { nonce } = req;
          const id = nonce.slice(0, 8);
          // The same call is also put to the team; `team hub sync` turns their verdict into this request's decision.
          if (req.created && teamHit && deps.team) await withDeadline(deps.team.fileDeferred(teamHit, { nonce, toolName: input.toolName, summary: req.summary ?? "", ttlMs: (deps.deferredApprovals as { pendingMs?: number }).pendingMs ?? 600_000 }), 8_000, undefined).catch(() => undefined);
          let phone = "";
          if (req.created && deps.deferredNotify && req.cmdHash && req.expiresAt !== undefined) {
            const r = await deps.deferredNotify.send({ nonce, toolName: input.toolName, summary: req.summary ?? "", reason: req.reason ?? "", cmdHash: req.cmdHash, expiresAt: req.expiresAt, ...(req.linkToken ? { linkToken: req.linkToken } : {}), ...(standingOffer ? { standing: standingOffer } : {}) }).catch(() => ({ sent: false, detail: "" }));
            if (r.sent) phone = " (also sent to the operator's phone)";
          }
          const waited = Boolean(deps.deferredNotify?.waitMs) && deps.deferredApprovals!.wait !== undefined
            && await deps.deferredApprovals!.wait(call, deps.deferredNotify!.waitMs!, undefined, { teamOnly });
          if (waited) {
            final = "allow";
            how = `${oneLine} — approved once by the operator`;
            approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "deferred-approved", to: null };
          } else {
            final = "deny";
            const mins = Math.max(1, Math.round((deps.deferredApprovals!.useMs ?? 120_000) / 60_000));
            const pendMins = Math.max(1, Math.round(((deps.deferredApprovals as { pendingMs?: number }).pendingMs ?? 1_800_000) / 60_000));
            // One line, command first: the Hermes wire format keeps only the first line of the reason.
            how = `needs the operator's approval — ask them to run \`opengate approve ${id}\` in their own terminal${phone}, then retry this identical call within ${mins} minute${mins === 1 ? "" : "s"}; an unanswered request expires after ${pendMins} minute${pendMins === 1 ? "" : "s"} (${oneLine})`;
            approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "deferred-pending", to: null };
          }
        }
      } catch {
        final = "deny";
        how = `${oneLine} — approval state is unavailable, so the call was denied`;
        approverReceipt = { scope: "default", via: "deferred-error", to: null };
      }
    } else if (sessionApprovalEligible) {
      const sessionApprovals = deps.sessionApprovals!;
      const call: ApprovalCall = {
        agent,
        sessionId: input.sessionId,
        cwd: input.cwd,
        toolName: input.toolName,
        toolInput: input.toolInput,
      };
      try {
        const spent = sessionApprovals.consume(call);
        const handedOff = !spent && deps.policy.approvals?.handoff === true && sessionApprovals.consumeHandoff ? sessionApprovals.consumeHandoff(call) : null;
        let parkedSpent: string | null = null;
        if (!spent && !handedOff && deps.parked) { try { parkedSpent = deps.parked.consumeNonce(call); } catch { parkedSpent = null; } }
        if (parkedSpent !== null) {
          final = "allow";
          how = `${decision.reason} — approved earlier by the operator (parked request ${parkedSpent.slice(0, 8)}, spent once)`;
          approverReceipt = { scope: "default", via: "parked-approved", to: null };
          const sealed = deps.parked!.takeSeal(parkedSpent, call);
          if (sealed.kind === "input") { updatedInput = sealed.input; how += " (sealed input restored)"; }
          else if (sealed.kind === "tampered") { final = "deny"; how = `${decision.reason} — the sealed input does not match the approval, so the call was denied; ask again`; approverReceipt = { scope: "default", via: "parked-seal-mismatch", to: null }; }
        } else if (handedOff) {
          final = "allow";
          how = `${decision.reason} — approved once by the operator in another session of ${agent} (hand-off, session ${handedOff.from.slice(0, 8)})`;
          approverReceipt = { scope: "default", via: "session-handoff", to: null };
        } else if (spent) {
          final = "allow";
          how = `${decision.reason} — approved once in this session`;
          approverReceipt = { scope: "default", via: "session", to: null };
          // The same call may also be parked for approval from elsewhere: it was just approved and spent here, so that request must not stay answerable.
          try { deps.parked?.closeOpen(call); } catch { /* best effort */ }
          const sealed = deps.sessionSeal?.take(call);
          if (sealed?.kind === "input") { updatedInput = sealed.input; how += " (sealed input restored)"; }
          else if (sealed?.kind === "tampered") { final = "deny"; how = `${decision.reason} — the sealed input does not match the approval, so the call was denied; ask again`; approverReceipt = { scope: "default", via: "session-seal-mismatch", to: null }; }
        } else {
          const { code } = sessionApprovals.pending(call);
          try { deps.sessionSeal?.seal(call); } catch { /* sealing is a convenience */ }
          const parkNote = deps.parked ? await parkIt() : "";
          final = "deny";
          how = `${decision.reason} — this call needs the operator's approval; stop and ask the operator in one sentence what you want to do and why, tell them to reply \"onay ${code}\", then retry this identical call only after they do${parkNote}`;
          systemMessage = redact(`Golden Gate: ${decision.reason} — ${await summaryOf(decision.rule)}. Allow once: reply \"onay ${code}\"`);
          approverReceipt = { scope: "default", via: "session-pending", to: null };
        }
      } catch {
        final = "deny";
        how = `${decision.reason} — approval state is unavailable, so the call was denied`;
        approverReceipt = { scope: "default", via: "session-error", to: null };
      }
    // The default chain speaks only where the harness cannot (approverWhen,
    // policy.ts); a matched scope always decides.
    } else {
      await deps.prepareApprovers?.();
      const chainMaySpeak = scopeMatch !== null || !canAsk || deps.policy.approverWhen === "always";
      if (chainMaySpeak && approver.available()) {
        const answer = await withDeadline(
          approver.ask({ toolName: input.toolName, summary: await summaryOf(decision.rule), reason: decision.reason, ...(risk ? { risk } : {}), ...(standingOffer ? { standing: standingOffer } : {}) }),
          deadline,
          { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` } as const,
        ).catch(() => ({ approved: false, via: "error", detail: "approver failed" }));
        final = answer.approved ? "allow" : "deny";
        how = `${decision.reason} — ${answer.approved ? "approved" : "refused"} via ${answer.via}${answer.detail ? ` (${answer.detail})` : ""}`;
        approverReceipt = scopeMatch
          ? { scope: scopeMatch.scope, via: scopeMatch.via, to: scopeMatch.to ?? null }
          : { scope: "default", via: answer.via, to: null };
      } else if (!canAsk && !scopeMatch && deps.panelApprover?.available()) {
        const answer = await withDeadline(
          deps.panelApprover.ask({ toolName: input.toolName, summary: await summaryOf(decision.rule), reason: decision.reason, ...(risk ? { risk } : {}), ...(standingOffer ? { standing: standingOffer } : {}) }),
          deadline,
          { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` } as const,
        ).catch(() => ({ approved: false, via: "error", detail: "panel approver failed" }));
        final = answer.approved ? "allow" : "deny";
        how = `${decision.reason} — ${answer.approved ? "approved" : "refused"} via ${answer.via}${answer.detail ? ` (${answer.detail})` : ""}`;
        approverReceipt = { scope: "default", via: answer.via, to: null };
      } else if (canAsk) {
        final = "ask";
        how = `${decision.reason} — asking you`;
        approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "human", to: null };
      } else {
        final = "deny";
        how = `${decision.reason} — refused: mode '${input.permissionMode ?? "unknown"}' does not put the question in front of you, so asking would have passed it through silently`;
        approverReceipt = { scope: scopeMatch ? scopeMatch.scope : "default", via: "unavailable", to: null };
      }
    }
    // Codex: the ask ended in a deny because nobody answered in time (or nothing could be asked): park it, so a late approval is not wasted.
    // A human's explicit refusal (any other `via`) is never parked.
    // Codex has no dialog: an `ask` it would show is rendered as a deny, so that one parks as well.
    if (codexParked && codexSpent === null && (final === "ask" || (final === "deny" && approverReceipt !== undefined && ["timeout", "error", "unavailable", "none"].includes(approverReceipt.via)))) {
      how += await parkIt();
    }
  } else if (decision.action === "route" && decision.route) {
    // 2.3: a route is a rewrite, not a refusal — but only Cursor's wire format
    // has anywhere to PUT the rewritten argument (`updated_input` on an allow
    // reply). Everywhere else there is no way to hand back new tool_input, so
    // "route" degrades to a deny that tells the agent what to do instead. This
    // is an allowlist, the same shape as ASK_WORKS_IN and for the same
    // reason: a harness we have not verified gets the safe branch, not the
    // convenient one.
    const applied = deps.harness === "cursor";
    route = { field: decision.route.field, from: decision.route.from, to: decision.route.to, applied };
    if (applied) {
      final = "allow";
      how = `${decision.reason} — routed`;
    } else {
      final = "deny";
      how = `${decision.reason} — use ${redact(decision.route.to)} instead`;
    }
  } else {
    // decision.action is "allow" or "deny" here — never "route" without
    // route data, which decide() never produces.
    final = decision.action as "allow" | "deny";
  }

  // A restore point before the command runs — only for calls that will run
  // (or may, after the dialog). Taken after the decision, so it cannot change it.
  deps.clock?.lap("approval");
  let checkpoint: Checkpoint | null = null;
  if (final !== "deny" && !oversize && input.toolName === "Bash" && (deps.checkpoint || (guard && deps.checkpointHome)) && deps.policy.checkpoints !== "off") {
    const cmd = (input.toolInput as { command?: unknown } | null)?.command;
    if (typeof cmd === "string") {
      try {
        // Guarded like the decision: parsing the command is regex work, and a hang here would let an `ask` through unasked.
        // A timeout costs only the restore point — the decision has been made.
        checkpoint = guard && deps.checkpointHome
          ? (await guard.run({ op: "checkpoint", command: cmd, cwd: input.cwd, home: deps.checkpointHome }, CHECKPOINT_GUARD_MS)).checkpoint
          : deps.checkpoint!(cmd, input.cwd);
      } catch (err) {
        checkpoint = err instanceof GuardTimeout ? { skipped: "timed out", kind: "unknown", ms: err.ms } : null;
      }
    }
  }

  // A call that does not run gives its budget reservation back (S-399). Fail-open: a lost release
  // only leaves the call counted, which is the safe direction.
  deps.clock?.lap("checkpoint");
  if (reservation !== undefined && final !== "allow") {
    try {
      deps.ledger?.append({ agent, sessionId: input.sessionId, eventType: "CallUncounted", toolName: input.toolName, cwd: null, payload: { reservation } });
    } catch { /* counted is the safe side */ }
  }

  // The recorder stays fail-open even inside the gate: a ledger failure must
  // never change a decision that has already been made.
  let receiptId: number | undefined;
  let loopKeyOf: string | null = null;
  if (deps.loopGuard && deps.ledger) { try { loopKeyOf = deps.loopGuard.key(input.toolName, input.toolInput); } catch { loopKeyOf = null; } }
  // Failure immunity (immunity.ts, opt-in, off without the policy key): the exact call has failed in a row and nothing
  // identical worked since. Advice only: it never changes `final`, and any failure here leaves the decision as it was.
  let immunity: { mode: string; sig: string; failures: number; advised: boolean } | undefined;
  let advice: string | undefined;
  if (deps.policy.immunity && final !== "deny" && !oversize) {
    try {
      const im = await import("./immunity.ts");
      const hit = im.immunityHit(im.readImmunityTable(), input.toolName, input.toolInput, input.cwd ?? null);
      if (hit) {
        const advised = deps.policy.immunity.mode === "advise";
        immunity = { mode: deps.policy.immunity.mode, sig: hit.sig, failures: hit.failures, advised };
        if (advised) advice = im.adviceText(hit);
      }
    } catch { /* an advisory that cannot be built is not said */ }
  }
  let receiptWritten = false;
  try {
    const written = deps.ledger?.append({
      // The same identity the rule was matched against above — a decision
      // filed under another agent's name is a receipt for the wrong actor.
      agent,
      sessionId: input.sessionId,
      eventType: "GateDecision",
      toolName: input.toolName,
      cwd: input.cwd,
      payload: {
        decision: final,
        policy_action: askFp && !remembered ? "ask" : decision.action,
        ...(askFp ? { call_fp: askFp, ...(askMayRepeat ? {} : { never: true }) } : {}),
        ...(remembered ? { remembered: true } : {}),
        ...(standingUsed ? { standing_grant: { id: standingUsed.grant, use: standingUsed.uses, until: standingUsed.expiresAt, span: standingUsed.span, kind: standingUsed.kind, class: standingUsed.klass, critical: standingUsed.critical } } : {}),
        reason: how,
        ...(route ? { route: { field: route.field, from: redact(route.from), to: redact(route.to), applied: route.applied } } : {}),
        ...(approverReceipt ? { approver: { scope: approverReceipt.scope, via: approverReceipt.via, to: approverReceipt.to ? redact(approverReceipt.to) : null } } : {}),
        ...(judgeReceipt ? { judge: judgeReceipt } : {}),
        ...(budgetTriggered ? { budget: true } : {}),
        ...(scopeReceipts.length ? { scope: scopeReceipts } : {}),
        ...(agentBudgetReceipt ? { agent_budget: agentBudgetReceipt } : {}),
        ...(leaseError ? { lease_error: redact(leaseError) } : {}),
        ...(leaseUsed ? { lease: { id: leaseUsed.lease.id, level: leaseUsed.lease.level, until: leaseUsed.lease.expires, granted_by: leaseUsed.lease.actor, was: leaseUsed.was.action, was_reason: redact(leaseUsed.was.reason) } } : {}),
        ...(wouldHave ? { would_have: wouldHave } : {}),
        ...(immunity ? { immunity } : {}),
        ...(injection ? { injection_taint: { receipt: injection.receipt, source: redact(injection.source), kinds: injection.kinds, category: injection.category, calls_since: injection.callsSince } } : {}),
        ...(decision.rule?.action === "allow" && decision.rule.expires !== undefined ? { rule_expires: decision.rule.expires } : {}),
        ...(rate.decisive ? { rate: { rule_id: rate.decisive.ruleId, window_s: rate.decisive.windowS, max: rate.decisive.max, observed: rate.decisive.observed, layer: rate.decisive.layer, reserved: rate.decisive.reserved } } : {}),
        ...(checkpoint ? { checkpoint: "id" in checkpoint ? { id: checkpoint.id, kind: checkpoint.kind, root: checkpoint.root, ref: checkpoint.ref, copied: checkpoint.copied, ms: checkpoint.ms } : { skipped: checkpoint.skipped, kind: checkpoint.kind, ms: checkpoint.ms } } : {}),
        ...workflowLink(deps.env ?? process.env),
        ...(claimedAgent(deps.env ?? process.env) ? { claimed_agent: claimedAgent(deps.env ?? process.env) } : {}),
        ...(final === "allow" && !approverReceipt && judgeDown(jcMode, judgeReceipt) ? { degraded: [...new Set<DebtReason>([...degraded, "judge-unavailable"])] } : final === "allow" && !approverReceipt && degraded.length ? { degraded: [...new Set(degraded)] } : {}),
        rule: decision.rule?.reason ?? null,
        permission_mode: input.permissionMode,
        tool_use_id: input.toolUseId,
        ...(oversize ? { oversize: { kind: oversize.kind, chars: oversize.chars } } : {}),
        summary: oversize ? `${input.toolName}: (${oversize.chars} characters)` : summarize(input.toolName, input.toolInput),
        ...timing(deps),
        ...(loopKeyOf ? { loop_key: loopKeyOf } : {}),
      },
    });
    // The seam's `append` promises nothing about what it returns: a real ledger returns the event.
    const id = (written as { id?: unknown } | undefined)?.id;
    if (typeof id === "number") { receiptId = id; receiptWritten = true; }
  } catch { /* fail-open: the decision stands */ }
  // An allow with no receipt to carry its debt goes to the spool (no ledger at all, or the append failed).
  if (final === "allow" && !approverReceipt && !receiptWritten && deps.debtSpool && (deps.ledger || deps.ledgerMissing)) {
    try {
      const why = new Set<DebtReason>([...degraded, deps.ledger ? "receipt-failed" : "ledger-unavailable"]);
      if (judgeDown(jcMode, judgeReceipt)) why.add("judge-unavailable");
      await deps.debtSpool({ at: new Date().toISOString(), agent, sessionId: input.sessionId, tool: input.toolName, summary: oversize ? `${input.toolName}: (${oversize.chars} characters)` : summarize(input.toolName, input.toolInput), reasons: [...why], cwd: input.cwd ?? null });
    } catch { /* the spool is best effort */ }
  }
  // The shadow judge's turn comes after the decision and its receipt: queue what it would be sent, under the receipt's
  // id. No receipt (the ledger failed) = nothing to attach a verdict to = nothing queued. Never throws into a decision.
  if (shadowPending && receiptId !== undefined && deps.shadowQueue) {
    try {
      deps.shadowQueue({ v: 1, decision: receiptId, at: Date.now(), sessionId: input.sessionId, agent, toolName: input.toolName, cwd: input.cwd ?? null, policyAction: "allow", state: shadowPending.state, input: shadowPending.hash });
    } catch { /* a lost shadow sample */ }
  }
  deps.clock?.lap("write");

  // Loop guard, shadow (loop-guard.ts): after the receipt, never before the decision; it can only leave a receipt of its own.
  if (loopKeyOf && receiptId !== undefined) {
    try { deps.loopGuard!.observe({ sessionId: input.sessionId, agent, toolName: input.toolName, key: loopKeyOf, eventId: receiptId }); } catch { /* shadow: nothing depends on it */ }
  }

  // The renderer only gets a route when it is both real and applied — an
  // unapplied route has already become a plain deny above, with nowhere for
  // `updated_input` to go, so passing it along would be dead weight at best.
  return io.render(final, `opengate: ${how}`, route?.applied ? { field: route.field, to: route.to } : undefined, systemMessage, final === "allow" ? updatedInput : undefined, final === "allow" ? advice : undefined);
}
