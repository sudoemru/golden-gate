/**
 * The policy: what needs asking about before it happens.
 *
 * Three rules govern everything here, and each exists because of a specific
 * failure:
 *
 * 1. FIRST MATCH WINS. Order is the operator's tool for expressing exceptions,
 *    and a scoring scheme would make "why did this pass?" unanswerable.
 * 2. A BROKEN RULE IS SKIPPED, never fatal. One bad regex must not open the gate
 *    (by crashing into a default-allow) or close it (by refusing every call).
 * 3. THE PROJECT CAN ONLY TIGHTEN. The agent can write `.opengate/policy.json`
 *    in the repo it is working on. If "project wins" were the rule, the gate
 *    would be one file-write away from being disabled by the thing it guards
 *    against (ADR-005, threat T-2).
 */
import { plainCommandView } from "./command-plain.ts";
import { SECRET_SOURCES, placeholderCredentialsOnly, syntheticCommandCredentialsOnly, syntheticCredentialsOnly } from "./redact.ts";
import type { Counters } from "./ledger.ts";
import type { Lane } from "./workflow.ts";
import { sanitizeJudge, type JudgeConfig } from "./judge.ts";
import { sanitizeRerank, type RerankConfig } from "./recall-rerank.ts";
import { sanitizeEmbed, type EmbedConfig } from "./embed.ts";
import { sanitizeFactGrade, type FactGradeConfig } from "./fact-grade-config.ts";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";
import { sanitizeImmunity, type ImmunityConfig } from "./immunity-config.ts";
import { agentSpecMatches } from "./agent-id.ts";
import { maskDataArguments, plainSedScript, proseBlanked } from "./command-code.ts";
import { sendsSecretFile } from "./secret-egress.ts";
import { commandsStarted } from "./code-spawns.ts";
import { dbSafetyVerdict, sanitizeDbSafety, type DbSafetyConfig } from "./db-safety.ts";
import { readTeamPolicy } from "./team-policy-layer.ts";
import { hubForDir, hubHome, hubMapFile } from "./team-hub-map.ts";
import { sanitizeHandoff, type HandoffMatrix } from "./handoff-matrix.ts";
import { planHash } from "./plan-hash.ts";
import { BROAD_RM_MARKER, DYNAMIC_MARKER, SCRIPT_TAG, UPLOAD_TAG, resolveHidden, resolveScript } from "./shell-resolve.ts";

const UPLOAD_REASON = "Uploads and runs a script written in this session on another host";
/** The ask text for an uploaded script: `uploads and runs a script written in this session on <host> — review <path>`. */
function uploadReason(toolInput: unknown): string {
  const lines = (toolInput as { hidden_commands?: string[] } | null)?.hidden_commands ?? [];
  const tag = DYNAMIC_MARKER + UPLOAD_TAG;
  const hit = lines.find((l) => l.startsWith(tag));
  const [host, path, detail] = hit ? hit.slice(tag.length).split("\t") : [];
  if (!host || !path) return UPLOAD_REASON;
  return `Uploads and runs a script written in this session on ${host.replace(/[^\w.@:\[\]-]/g, "?")} — review ${path.replace(/[\r\n]/g, " ").slice(0, 200)}${detail ? ` (${detail.slice(0, 80)})` : ""}`;
}
import { buildKindCommands, isBuildKind as isBuildKindName, makeIncludes, unitCommands } from "./build-files.ts";
import { importedFiles } from "./script-imports.ts";
import { pwshLines } from "./shell-resolve.ts";
import { writeFileAtomic } from "./sync-policy.ts";
import { LOCKDOWN_MODE, LOCKDOWN_REASON, readsCredentialFile, secretLockdown } from "./secret-lockdown.ts";
import { CANON_SUFFIX, PATH_GUARD_RULES, canonCommand, canonPath } from "./path-guard.ts";
import { approvalsProblem, sanitizeApprovals } from "./approval-ttl.ts";
import { sanitizeSecretIntake } from "./secret-intake.ts";
import { EXFIL_RULES } from "./exfil-rules.ts";
import { DEFAULT_EGRESS_RULES, OPERATOR_RULES, egressRules, rejectedAllowHosts, sanitizeAllowHosts } from "./egress-rules.ts";

export type Action = "allow" | "ask" | "deny" | "route";

/**
 * The four things a budget rule (2.21) can watch, each read from the ledger
 * by `Ledger.counters()` — never estimated. `calls_this_session` and
 * `calls_today` count `PostToolUse` rows (one call = one record);
 * `events_this_scope_today` counts every event whose `cwd` matches, any type;
 * `spend_usd_today` sums `cost_usd` out of today's `distill` events and is
 * honestly `0` — not guessed — when none carried one.
 */
export type WhenKey = "calls_this_session" | "calls_today" | "spend_usd_today" | "events_this_scope_today";

export const WHEN_KEYS: readonly WhenKey[] = ["calls_this_session", "calls_today", "spend_usd_today", "events_this_scope_today"];

export type Rule = {
  /** Exact tool name, or `*` for any. Case sensitive: Claude Code's names are fixed. */
  tool: string;
  /**
   * Restricts this rule to one acting agent (P4, `cedar.ts`'s translation of
   * Cedar's `principal == Agent::"<name>"`). Matched against `agentName()`'s
   * identity (agents.ts — the same `OPENGATE_AGENT` env var the ledger
   * already attributes events to), passed into `decide()`/`decideLayered()`
   * as their optional last argument. Absent means "any agent", same as an
   * absent `argMatches`/`when`.
   */
  agent?: string;
  /** field -> regex. ALL must match. Non-string values are matched against their JSON form. */
  argMatches?: Record<string, string>;
  /**
   * field -> regex, tested against the CONTENT of the file(s) that field names
   * rather than against the argument itself. For tools that publish something
   * already on disk: their argument is a path, so `argMatches` has nothing to
   * look at. The field may hold one path, an array of paths (or of objects
   * with `path`/`from`), or a map whose values are paths or `{ from }`. ALL
   * fields must match, and they combine with `argMatches`/`when` by AND.
   * Needs a `FileReader` — without one the rule cannot match, the same way a
   * `when` rule cannot match without counters.
   */
  fileMatches?: Record<string, string>;
  /**
   * A budget condition (2.21): one or more counters, each compared against a
   * threshold with `>` or `>=` — no other operator, so a rule file cannot
   * encode a comparison nobody reviewed. Every key present must hold, exactly
   * like `argMatches`, and the two combine with AND: a `when` rule with no
   * `tool` restriction (`tool: "*"`) still only fires when its counters do.
   * Evaluated against a snapshot the caller took ONCE (gate.ts, before the
   * decision), not re-read mid-check — decide() itself never touches the
   * ledger.
   */
  when?: Partial<Record<WhenKey, string>>;
  /** Rolling-window guard. Orthogonal to ordinary first-match rules. */
  rate?: { window_s: number; max: number };
  action: Action;
  reason?: string;
  /**
   * Lifetime of a LOOSENING rule (`action: "allow"`): an ISO 8601 UTC instant
   * (`2026-10-04T14:00:00Z`). From that instant the rule is inert, as if it
   * were not in the file. Fail-closed in every direction: an unparseable value
   * counts as already expired, and with no clock passed to `decide()` the rule
   * cannot match. On a tightening rule (ask/deny/route) the field is IGNORED —
   * the rule keeps applying forever, so an expiry can never make a policy
   * looser (doctor reports it). The clock is an argument, never read here.
   */
  expires?: string;
  /**
   * Only meaningful when `action` is `"route"`. Rewrites `field` by applying
   * `pattern` (compiled the same way `argMatches` patterns are, including the
   * `(?i)` prefix) against its current string value and substituting
   * `replacement`. Both come from the RULE, never from the call being judged
   * — the field being rewritten is data, the pattern that rewrites it is
   * policy.
   */
  rewrite?: { field: string; pattern: string; replacement: string };
  /**
   * Provenance, not a matching field: set by `cedar.ts`'s translator on
   * every rule it produced, so a recompile can replace exactly those rules
   * (`mergeCedarIntoPolicy`) instead of duplicating them or touching
   * hand-written ones. Never written by anything else.
   */
  source?: "cedar";
};

export type LeaseLevel = 1 | 2 | 3;
// ── per-agent budgets (ADR-038; judged in agent-budget.ts). Declared here: the gate's static graph is capped.
export type AgentBudget = {
  /** Who it applies to, with the same spellings as a rule's `agent` (name, `harness:codex`, `@device`, full id) or `*` (every agent, each counted on its own). */
  agent: string;
  /** Tool results this agent produced today (UTC day), any session. */
  perDayCalls?: number;
  /** Tool results this agent produced in the session of the call. */
  perSessionCalls?: number;
  /** Billed cost the harness reported for this agent today. A harness that reports none never trips it. */
  perDayUsd?: number;
  /** Tokens (input + output) the harness reported for this agent today. */
  perDayTokens?: number;
  note?: string;
};

export const AGENT_BUDGET_MAX_ENTRIES = 50;
const SPEC = /^(?:\*|[a-z0-9@:/._-]{1,100})$/;

/** `[{ "agent": "harness:codex", "perDayCalls": 500, "perDayUsd": 5 }, …]`; a malformed entry is dropped (no budget), never fatal. */
export function sanitizeAgentBudgets(v: unknown): AgentBudget[] | null {
  if (!Array.isArray(v)) return null;
  const out: AgentBudget[] = [];
  for (const raw of v.slice(0, AGENT_BUDGET_MAX_ENTRIES)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.agent !== "string" || !SPEC.test(o.agent)) continue;
    const e: AgentBudget = { agent: o.agent };
    const int = (x: unknown): number | undefined => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 1e9 ? x : undefined);
    const usd = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1e6 ? x : undefined);
    const c = int(o.perDayCalls), s = int(o.perSessionCalls), d = usd(o.perDayUsd), t = int(o.perDayTokens);
    if (c !== undefined) e.perDayCalls = c;
    if (s !== undefined) e.perSessionCalls = s;
    if (d !== undefined) e.perDayUsd = d;
    if (t !== undefined) e.perDayTokens = t;
    if (typeof o.note === "string") e.note = o.note.slice(0, 200);
    if (e.perDayCalls === undefined && e.perSessionCalls === undefined && e.perDayUsd === undefined && e.perDayTokens === undefined) continue;
    out.push(e);
  }
  return out.length ? out : null;
}

export type Lease = { id: string; expires: string; level: LeaseLevel; actor: string; created: string; agent?: string; note?: string };

export type Policy = {
  version: 1;
  /** Which agent may hand work to which (handoff-matrix.ts, ADR-025). Home policy only. */
  handoff?: HandoffMatrix;
  default: Action;
  rules: Rule[];
  /**
   * Time-limited `allow` rules written by `opengate policy allow` — a separate
   * top-level key on purpose: a gate or sync peer from before this key existed
   * does not know it, so it ignores it, and an `expires` it also ignores can
   * therefore never turn into a PERMANENT allow there. Evaluated after the
   * operator's own rules (their denies decide first) and before the built-in
   * copies and built-ins (so a timed allow can pass a built-in ask). Each one
   * needs a readable `expires`; anything else is dropped on reading.
   */
  timedAllows?: Rule[];
  /**
   * Standing approval windows written by `opengate lease grant` (src/lease.ts). A separate top-level key for the
   * same reason as `timedAllows`: a gate from before it existed ignores the key, so a lease can never be read as
   * permanent there (older = stricter). Never consulted by `decide()`: gate.ts applies it AFTER the decision, to
   * built-in asks only (a built-in deny is turned into an ask first, lease.ts). Home policy only.
   */
  leases?: Lease[];
  /** `starter` (src/starter.ts, `opengate profile set starter`): a standing release of routine/recoverable built-in asks. Home policy only; an older gate ignores the key and keeps asking. */
  profile?: "starter";
  /**
   * Candidate rules measured on live traffic before they are enforced (S-016). Home policy only.
   * The gate judges them after the real decision and NEVER lets them change it: a match only
   * leaves `would_have` on the `GateDecision` receipt, and `gate --report` counts them. Only
   * `ask`/`deny` rules are kept (a shadow allow would measure nothing).
   */
  shadow?: Rule[];
  /**
   * What a HOME policy file's `rules` sit on top of. Absent or `"builtin"`: the
   * current built-in rules run beneath the file's own, always — a file adds and
   * overrides, it does not freeze a copy (measurement.md 5.47: a file written
   * on 22.09 to add one key silently dropped 7 newer built-ins, among them an
   * id_ed25519 exfiltration deny). `"none"`: the file is the whole rule set.
   * Project files are unaffected — they are layered, and may only tighten.
   */
  extends?: "builtin" | "none";
  /** Computed by `loadPolicy`, never read from a file: how many built-in rules
   * were appended beneath the file's own. Doctor and `opengate policy` show it. */
  builtinCount?: number;
  /** Computed by `loadPolicy`, never read from a file (ADR-028): the owner-signed team policy, judged ABOVE
   * home and project. It can only add asks/denies on top of what the local layers decide. */
  teamLayer?: Policy;
  /** Computed by `loadPolicy`, never read from a file: the signed policy of the NAMED team hub the working directory is
   * mapped to (`team hub map`, team-hub-map.ts). One more floor beside `teamLayer`; unmapped directories have none. */
  hubLayer?: Policy;
  hubLayerName?: string;
  /** Set by `opengate policy compile` (P4, `cedar.ts`) to the `.cedar` file
   * this policy's `source: "cedar"` rules were translated from. Purely
   * informational — `decide()` never reads it, and the gate never parses
   * Cedar; only `policy compile` writes it. */
  cedar?: string;
  /**
   * Runner lane binaries (P3, `runner.ts`): which command to spawn for each
   * lane, e.g. `{ codex: ["codex","exec",...], omp: [...], claude: ["claude","-p"], manual: null }`.
   * `null` (or the lane simply missing here) means "never spawn automatically" —
   * no lane ships a bundled binary, so an unconfigured or unresolvable-on-PATH
   * lane is a skip, never a substitution.
   */
  lanes?: Partial<Record<Lane, string[] | null>>;
  /**
   * Optional external quota probe (P3 `runner.ts`): argv whose stdout is
   * parsed as JSON. The plain shape `{"percent": N}` still works; a richer,
   * backward-compatible shape is also accepted: `{"windows":[{"name":"5h",
   * "usedPercent":N,"measuredAt":ISO,"resetsAt":ISO}],"account":"…"}` — the
   * binding value is the fullest (highest `usedPercent`) VALID window.
   *
   * Anything that cannot be trusted is `unknown`, never guessed: invalid
   * JSON, a non-finite/negative/>100 percent, `measuredAt` in the future or
   * older than `quotaMaxAgeMs`, an already-passed `resetsAt`, an empty
   * `windows` array, or a probe that timed out / exited non-zero. What
   * `unknown` does is `quotaUnknown` (default `"block"` — see there); this is
   * a behaviour change from the old fail-open-on-anything-unparsable runner
   * (docs/plans/notes/quota.md).
   */
  quotaCommand?: string[];
  /** Threshold the binding window's `usedPercent` (or legacy `percent`) must
   * reach or exceed to stop a run. Default 80. */
  quotaCeiling?: number;
  /**
   * How old a window's `measuredAt` may be before it is untrustworthy and the
   * whole probe result is `unknown`. Milliseconds. Default 6 hours. Only
   * applies to the richer `windows` shape — the legacy `{"percent":N}` shape
   * carries no timestamp to judge, so it is range-checked only (unchanged
   * behaviour for existing `quotaCommand` configs).
   */
  quotaMaxAgeMs?: number;
  /**
   * What the quota guard does when the probe's result cannot be trusted
   * (`unknown` — see `quotaCommand`'s doc for every case). `"block"`
   * (default): treat it exactly like an over-ceiling reading and stop the
   * run — new lanes are never dispatched on a signal we cannot verify.
   * `"allow"`: the old behaviour, fail open and let the run proceed with no
   * signal. Changing this is a deliberate loosening the operator must opt
   * into; there is no built-in default that silently allows.
   */
  quotaUnknown?: "block" | "allow";
  /**
   * Which account the probe's reading must belong to. Guards against a probe
   * that mixes multiple accounts' data in one response (a top-level
   * `account`, or a per-window `account`, that does not match this value is
   * never read — the whole probe is `unknown` rather than silently binding
   * to the wrong account's number). Absent: no check, the first/only account
   * the probe reports is used as before.
   */
  quotaAccount?: string;
  /**
   * K1.4 provider lock (runner.ts): the provider each lane is expected to
   * report about itself, e.g. `{ codex: "openai", omp: "openai" }`. After a
   * step, `laneUsage()`'s provider is compared (case-insensitive); a mismatch —
   * or a lane that reported no provider at all — closes the step `abandoned`
   * with the reason, receipted, even on exit 0. Absent = no lock.
   */
  laneProviders?: Partial<Record<Lane, string>>;
  /**
   * S-019 executable pin (runner.ts `resolveLane`): the SHA-256 of the file each lane's binary
   * resolves to (symlinks followed), e.g. `{ codex: "<64 hex>" }`. Checked before every step; a
   * mismatch, an unreadable binary or a malformed pin skips the step with the reason. Absent = no pin.
   * Get the value with `shasum -a 256 "$(realpath "$(command -v codex)")"`.
   */
  laneExecutableSha256?: Partial<Record<Lane, string>>;
  /** Wall-clock limit for one workflow step, seconds (runner.ts `stepTimeoutSec`): 1 – 86400, default 7200.
   * A malformed value falls back to the default — a step is never unbounded. */
  stepTimeoutSec?: number;
  /**
   * K2.4 remote lane (runner.ts): `host` is an alias from `~/.ssh/config` —
   * user, port and key live there, never here (no password, no key path);
   * `command` is the remote command template, `{step}` replaced by the step
   * title (default `"{step}"`). Every expanded command is judged by the LOCAL
   * `decide()` before ssh starts; nothing is installed on the remote.
   */
  ssh?: { host: string; command?: string };
  /**
   * Forces the out-of-band approver chain (2.47, `chainApprover` in
   * approver.ts) to a specific channel instead of auto-picking Telegram over
   * SMTP. Absent means auto-pick; unrecognised values are ignored.
   */
  approver?: "telegram" | "smtp";
  /**
   * When the out-of-band chain (Telegram, then SMTP) is asked. `"no-dialog"`
   * (the default since 26.09): only in modes where the harness cannot show its
   * own dialog (auto, bypassPermissions) — at the keyboard the harness asks, a
   * phone does not. `"always"`: every ask goes to the chain first (the old
   * behaviour). Per-scope approvers (`approvers`) are unaffected: a matched
   * scope always decides, including `via:"none"`'s unconditional deny.
   */
  approverWhen?: "no-dialog" | "always";
  /**
   * `approvals.ttl` ("90s", "5m"; 30s–30m, default 2m): how long an operator-approved call stays usable
   * before the agent must have retried it (Hermes deferred approvals). Home policy only — a loosening;
   * the approval still binds to the exact call and is spent once (approval-ttl.ts).
   */
  approvals?: { ttl?: string; pending?: string; handoff?: boolean; panel?: boolean; standing?: boolean; standingMax?: string; blanket?: boolean; blanketExclude?: string[]; phoneRun?: boolean; /** Separation of duties (duties.ts): "approver" (or true) = the approver differs from requester and executor; "all" = all three differ. Home policy only. */ separateDuties?: boolean | "approver" | "all" };
  // `approvals.handoff: true` (OFF by default, home policy only): an approval the operator gave to another session of the SAME agent
  // for the identical call (tool + exact input + cwd) may be spent once here, inside the use window. Receipted as ApprovalConsumed
  // with a `handoff` field. See docs/concepts/approvals.md "Approval hand-off".
  /** Owner-only secret intake over Telegram (secret-intake.ts). Off unless `enabled: true` in the HOME policy; never read from a project policy. */
  secretIntake?: { enabled?: boolean; envFile?: string; namePattern?: string };
  /**
   * Restore points before destructive shell commands (checkpoint.ts) are ON
   * unless this says "off". They live in the repository as
   * refs/opengate/checkpoints/* — local refs, but a `git push --mirror` would
   * carry them, which is the reason an off switch exists.
   */
  checkpoints?: "off";
  /**
   * Per-scope approver overrides (2.43) — the first RBAC step, without
   * identity: still one operator, but WHO approves an `ask` can be picked
   * per directory prefix. `scope` matches the event's `cwd`; the LONGEST
   * matching prefix wins (gate.ts's `matchApproverScope`). `via:"none"`
   * means the gate stays closed in that scope even in a mode that could
   * otherwise show the operator a dialog — a scope that names nobody is a
   * deliberate wall, not a fallback to the terminal.
   *
   * `to` is ALWAYS an environment variable NAME, never the secret itself —
   * for `via:"telegram"` it names the env var holding the chat id, for
   * `via:"smtp"` the one holding the recipient address (e.g.
   * `OPENGATE_TG_CHAT_WORK`). Its value is read only at approver-construction
   * time (cli.ts) and never appears in a policy file, a receipt, or
   * `opengate approvers`'s output — only whether the env is set.
   *
   * Home-only: a project's `.opengate/policy.json` may declare this field,
   * but nothing here ever reads it — only `deps.policy.approvers` (the home
   * policy) feeds `matchApproverScope`. `renderApprovers`/`doctor` surface a
   * warning instead of silently dropping it, so the operator knows it was
   * seen and ignored (ADR-005: a project can only tighten, never add who
   * gets asked).
   */
  approvers?: ApproverScope[];
  /** Optional home-policy judge. Project declarations are loaded only so a
   * later diagnostic can report that they are ignored; the gate never uses
   * them to grant authority. */
  judge?: JudgeConfig;
  /** Let a judge reorder what `recall` found (recall-rerank.ts). Home policy only, and a consent of its
   * own: the gate's judge sends redacted command text out; this sends the brain's facts. */
  rerank?: RerankConfig;
  /** Local embeddings for hybrid recall (embed.ts). Home policy only. Off when absent — recall is then
   * exactly lexical. The provider is local (Ollama); facts are redacted before they are embedded. */
  embed?: EmbedConfig;
  /** Ask a judge about each fact as distillation stores it (fact-grade.ts `gradeAtWrite`) — shadow only.
   * Home policy only, a third consent: here a new fact AND the events it cites go to the provider. */
  factGrade?: FactGradeConfig;
  /**
   * Opt-in coverage of *everyday* outbound actions — data leaving the machine that is not
   * a package publish (already always-on) and not a secret exfiltration (already always-on
   * `deny`). When `"strict"`, `OUTBOUND_STRICT_RULES` are appended AFTER the built-in rules
   * (so a secret-exfil `deny` still wins first) and resolve to `ask`: a human answers in
   * `default/plan/acceptEdits`, and it becomes `deny` in `auto`/`bypass` — which is the point,
   * an unattended agent should not push, open a PR, POST to a server or send mail on its own.
   * Absent (or `"core"`) keeps today's behaviour. Set it in `~/.opengate/policy.json`, or turn
   * it on without authoring a policy file (which would drop the built-in rules) via the
   * `OPENGATE_OUTBOUND=strict` environment variable — `loadPolicy` flips this flag from it.
   */
  outbound?: "core" | "strict";
  /**
   * Opt-in secret-vector lockdown (secret-lockdown.ts): with `"lockdown"`, any call that would show
   * the CONTENT of a dotenv / MCP-config / cloud-credential / ssh-key file is a `deny`, through every
   * file tool and every shell reader (globs, symlinks and path tricks included). Only tightens, so a
   * project file may set it too. `OPENGATE_SECRETS=lockdown` turns it on without a policy file.
   */
  secrets?: "lockdown";
  /**
   * Opt-in database safety belt (db-safety.ts): a shell call that writes to a database asks unless every write
   * sits in one explicit transaction with a row-count check; a schema change, or integers compared with a column
   * declared as text in `idTypes`, always asks. Only turns an `allow` into an `ask` (an operator's own `allow`
   * rule still decides first), so a project file may set it too. Absent = off.
   */
  dbSafety?: DbSafetyConfig;
  /**
   * Opt-in failure immunity (immunity.ts): an advisory before an exact call that has already failed several times in a
   * row. `shadow` only writes the receipt (the control group), `advise` also tells the agent. Never blocks, never asks.
   * Absent = off. Needs `opengate immunity refresh` to have written the table the gate reads.
   */
  immunity?: ImmunityConfig;
  /**
   * Opt-in per-agent budgets (agent-budget.ts, ADR-038): calls per day/session and, where the harness reports it, cost and
   * tokens per day, for each agent separately. A limit reached ASKS (never denies) and leaves a receipt. Home policy only;
   * absent = off. An older gate ignores the key.
   */
  agentBudgets?: AgentBudget[];
  /**
   * The user's additions to the built-in egress allowlist (egress-rules.ts): hosts that curl/wget/nc/ssh/scp,
   * `git push|clone|fetch|pull <URL>` and inline scripts may reach without an `ask`. The built-in list is
   * package/code registries and loopback only; nothing personal ships. A domain covers its subdomains, an
   * IP is exact, `*` matches one label (`192.168.*.*`). Home policy only: a project can only tighten, so a
   * project's list is never read. Only ever LOOSENS the package-R `ask`s, and only for the hosts named.
   */
  allowHosts?: string[];
  /**
   * Tools that still work while `opengate halt` is in force (halt.ts), and only for files inside the project.
   * Default Read, Glob, Grep. Home policy only; absent or invalid = the default. Listing a tool that writes or
   * runs commands makes the kill switch leaky on purpose — the operator's call.
   */
  haltAllow?: string[];
  /**
   * Loop guard (loop-guard.ts), shadow only: records a `LoopSuspected` receipt when the identical call is denied/asked
   * `denied` times (default 3) or decided `calls` times (default 12) within `window` (default "10m"). It never blocks.
   * `mode: "off"` switches it off. Home policy only.
   */
  loopGuard?: { mode?: "shadow" | "off"; window?: string; denied?: number; calls?: number };
  /**
   * MCP proxy upstreams (P4, `mcp-proxy.ts`): name -> the upstream server's
   * own argv, e.g. `{ context7: ["npx", "-y", "@upstash/context7-mcp"] }`.
   * The single source of truth across harnesses — `init --mcp-proxy <name>`
   * writes it here (via `upsertMcpUpstream`) in addition to rewriting the
   * harness's own MCP config, so `doctor` and a bare `opengate mcp-proxy
   * --name <name>` (no `--upstream`) can resolve it without re-reading any
   * one harness's file.
   */
  mcpUpstreams?: Record<string, string[]>;
  /** Home-only action when a proxied server's canonical tool manifest drifts. */
  toolManifestChange?: "ask" | "deny" | "allow";
  /**
   * ACP agent commands (P4, `acp-proxy.ts`): name -> the real agent's own
   * argv, e.g. `{ myagent: ["/path/to/agent", "--flag"] }`. The same
   * single-source-of-truth role `mcpUpstreams` plays for the MCP proxy —
   * `init --acp <name>` writes it here (via `upsertAcpAgent`) in addition to
   * rewriting the editor's own `agent_servers` entry, so `doctor` and a bare
   * `opengate acp-proxy --name <name>` (no `--agent`) can resolve it without
   * re-reading any one editor's config file.
   */
  acpAgents?: Record<string, string[]>;
};

export type ApproverScope = { scope: string; via: "telegram" | "smtp" | "none"; to?: string };

/**
 * A broken or half-written entry is dropped, never fatal — same rule as a
 * broken rule regex (policy.ts's guiding principle #2). An entry missing
 * `scope`, or naming a `via` outside the three known values, protects
 * nothing and is silently skipped rather than crashing policy load or (worse)
 * matching everything.
 */
export function sanitizeApprovers(raw: unknown): ApproverScope[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ApproverScope[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.scope !== "string" || !o.scope) continue;
    if (o.via !== "telegram" && o.via !== "smtp" && o.via !== "none") continue;
    const to = typeof o.to === "string" && o.to ? o.to : undefined;
    out.push({ scope: o.scope, via: o.via, ...(to ? { to } : {}) });
  }
  return out.length ? out : undefined;
}

export function sanitizeToolManifestChange(raw: unknown): "ask" | "deny" | "allow" | undefined {
  return raw === "ask" || raw === "deny" || raw === "allow" ? raw : undefined;
}

/**
 * `opengate approvers` — the read-only table this renders. Never prints an
 * env var's VALUE, only its name and whether it is currently set: the same
 * "configured/not configured" discipline `doctor.ts`'s `checkSmtp` already
 * follows for the un-scoped SMTP vars.
 */
export function renderApprovers(policy: Policy, project: Policy | null, env: Record<string, string | undefined> = process.env): string {
  const scopes = policy.approvers ?? [];
  const out: string[] = [];
  if (!scopes.length) {
    out.push("No approver scopes configured — add `approvers` to ~/.opengate/policy.json (see docs/plans/2026-09-17-p4-approver-scope.md).");
  } else {
    out.push("SCOPE".padEnd(30) + "VIA".padEnd(10) + "TO (env var)".padEnd(30) + "ENV");
    for (const s of scopes) {
      const envCol = s.via === "none" ? "n/a" : !s.to ? "no `to`" : env[s.to] ? "set" : "missing";
      out.push(s.scope.padEnd(30) + s.via.padEnd(10) + (s.to ?? "-").padEnd(30) + envCol);
    }
  }
  if (project?.approvers?.length) {
    out.push("", `warning: project policy (.opengate/policy.json) declares ${project.approvers.length} approver scope(s) — ignored; only the home policy may configure approvers (ADR-005).`);
  }
  return out.join("\n");
}

/** Pseudo-field for the built-in credential-read ask (matches() computes it from the whole call; no input carries it). */
const CRED_READ_FIELD = "cred_read";
/**
 * Pseudo-field for "Sends a secret off this machine" (secret-egress.ts): a network command that names a credential file
 * in its own operands. Read from the command as every `command` rule reads it (inert heredoc bodies removed) and from
 * each command line the resolver found (shell-resolve.ts), one at a time.
 */
const SECRET_EGRESS_FIELD = "secret_egress";
function secretEgress(input: unknown): boolean {
  if (!input || typeof input !== "object") return false;
  const o = input as { command?: unknown; hidden_commands?: unknown };
  if (typeof o.command === "string" && sendsSecretFile(o.command)) return true;
  return Array.isArray(o.hidden_commands) && o.hidden_commands.some((l) => typeof l === "string" && sendsSecretFile(l));
}
const CRED_READ_REASON = "Reads a credential file (ssh private key, cloud/registry/forge token). Allow it for one project with an allow rule: see docs/security-model.md";

/** The deciding rule reported for a secret-lockdown deny (it is code, not a Rule in any list). */
const LOCKDOWN_RULE: Rule = Object.freeze({ tool: "*", action: "deny", reason: LOCKDOWN_REASON } as Rule);

export type Decision = {
  action: Action;
  rule: Rule | null;
  reason: string;
  /** Present only when `action` is `"route"`. */
  route?: { field: string; from: string; to: string };
};

/** Rank for tightening comparisons. Higher is more restrictive. */
export const RANK: Record<Action, number> = { allow: 0, route: 1, ask: 2, deny: 3 };

/* The config / start-up / credential path guards live in path-guard.ts (PATH_GUARD_RULES). */

/**
 * The built-in policy.
 *
 * Two jobs. The first is the destructive set — this list is not invented: it is
 * the battery the operator of this machine already runs (34/34 passing), which
 * is the closest thing to field-tested prior art available.
 *
 * The second is self-protection. A gate that can be removed without anyone
 * noticing is decoration, so writes to the policy files and to the harness
 * settings that install the hooks are surfaced. `ask`, not `deny`: the operator
 * must be able to edit their own configuration, they just should not be able to
 * do it by accident or on an agent's initiative.
 */
/**
 * Files whose whole purpose is to hold a credential. Named here once because the
 * rule runs in two directions. Deliberately short: a directory such as `~/.ssh`
 * is NOT listed, since `ssh -i ~/.ssh/key` is how ordinary work is done.
 */
// Golden Gate's own private keys too (04.10): the team identity signs, the device X25519 key opens
// every synced epoch key, a vault blob holds a secret. The .pub halves are not secrets.

/**
 * MultiEdit writes the `new_string` of every entry in `edits`: one derived field joins them (the
 * `old_string`s are what is being removed, never judged). Without it a key written by MultiEdit met
 * no credential rule at all (review of S-041, 14.10). Read by `fieldText`.
 */
export const MULTI_EDIT_NEW = "edits[].new_string";
const SECRET_FIELDS: Array<[string, string]> = [["Write", "content"], ["Edit", "new_string"], ["MultiEdit", MULTI_EDIT_NEW], ["NotebookEdit", "new_source"]];
// Named to avoid the release battery's own redaction scan (case 7): a
// "SECRET_… = [dotted.identifiers]" assignment is exactly the shape
// SECRET_ASSIGNMENT matches, and the array literal's dotted property
// accesses read as a secret VALUE to that regex — a false positive on our
// own source, not a leak. "credential" is not one of redact.ts's secret
// words, so this constant's name no longer collides with its own scanner.
const CREDENTIAL_PATTERNS = [SECRET_SOURCES.providerKey, `(?i)${SECRET_SOURCES.authScheme}`, SECRET_SOURCES.secretAssignment, SECRET_SOURCES.privateKeyBody];
// A signed JWT is a credential too, but docs and tests carry sample ones (the public tutorial token,
// `alg: none`, placeholders): the write gate ASKS on it instead of denying, so a sample costs one
// click while a pasted real token still stops. See SECRET_SOURCES.jwtSigned for the shape.
const SECRET_IN_CONTENT_RULES: Rule[] = SECRET_FIELDS.flatMap(([tool, field]) => [
  ...CREDENTIAL_PATTERNS.map((re) => ({ tool, argMatches: { [field]: re }, action: "deny" as const, reason: "A credential in content about to be written" })),
  { tool, argMatches: { [field]: SECRET_SOURCES.jwtSigned }, action: "ask" as const, reason: "A signed JWT in content about to be written" },
]);

/**
 * S-041: the one softening of the credential deny. A provider key whose body is provably a
 * placeholder (see `placeholderCredentialsOnly`) written under an explicit test/fixture path
 * ASKS instead of denying. The shapes are matched on the canonical path (lower case, `/`,
 * `x/..` collapsed), by directory segment or by a `.test.`/`.spec.` file name: `docs/`,
 * `src/latest.ts` and `tests/../src/a.ts` are not fixtures.
 */
const FIXTURE_DIR = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|__mocks__)\//;
const FIXTURE_FILE = /\.(?:test|spec)\.[a-z0-9]+$/;
const FIXTURE_PLACEHOLDER_REASON = "A placeholder credential example in a test/fixture file";
const SOFT_FIELDS: Record<string, [string, string]> = { Write: ["file_path", "content"], Edit: ["file_path", "new_string"], NotebookEdit: ["notebook_path", "new_source"] };
const SECRET_IN_CONTENT_DENIES: Rule[] = SECRET_IN_CONTENT_RULES.filter((r) => r.action === "deny");
const SECRET_IN_CONTENT_SOFT_ASKS: Rule[] = SECRET_FIELDS.map(([tool, field]) => ({
  tool,
  argMatches: { [field]: SECRET_SOURCES.providerKey },
  action: "ask" as const,
  reason: FIXTURE_PLACEHOLDER_REASON,
}));

function isFixturePath(raw: string): boolean {
  const p = canonPath(raw);
  if (p === "") return false;
  // A `..` canonPath could not collapse (past its pass limit) may climb out of the fixture directory.
  if (/(?:^|\/)\.\.(?:\/|$)/.test(p)) return false;
  return FIXTURE_DIR.test(p) || FIXTURE_FILE.test(p.slice(p.lastIndexOf("/") + 1));
}

/** Whether this write is nothing but placeholder keys in a fixture path (evaluated only after a credential deny matched). */
function fixturePlaceholderWrite(toolName: string, toolInput: unknown): Rule | null {
  const f = SOFT_FIELDS[toolName];
  if (!f || !toolInput || typeof toolInput !== "object") return null;
  const rec = toolInput as Record<string, unknown>;
  const path = rec[f[0]];
  const text = rec[f[1]];
  if (typeof path !== "string" || typeof text !== "string" || !isFixturePath(path)) return null;
  return placeholderCredentialsOnly(text) ? (SECRET_IN_CONTENT_SOFT_ASKS.find((r) => r.tool === toolName) ?? null) : null;
}

/** Whether this write's credential-shaped values are all provably made up (see `syntheticCredentialsOnly`). */
function syntheticWriteText(toolName: string, toolInput: unknown): boolean {
  if (!toolInput || typeof toolInput !== "object") return false;
  const rec = toolInput as Record<string, unknown>;
  const field = SECRET_FIELDS.find(([t]) => t === toolName)?.[1];
  if (!field) return false;
  const text = field === MULTI_EDIT_NEW ? fieldText(toolInput, MULTI_EDIT_NEW) : rec[field];
  return typeof text === "string" && syntheticCredentialsOnly(text);
}

/**
 * A raw credential LITERAL in a shell command (X1). The risk is not the command, it is where the
 * text lands: the transcript, the ledger, shell history, and an agent that read a key and passes it
 * on. `ask`, not `deny`: the operator may mean it (a throwaway token for a local test), and the
 * decision costs one click. Judged on the command AS TYPED (`command_raw`), because a heredoc that
 * writes a credentials file is the same landing as a Write. A REFERENCE is not a literal and the
 * patterns do not match one: `$TOKEN`, `$(pass show x)`, `vault:NAME`, `process.env.X`; a masked-only
 * password (`password: p`) is not a finding of a critical kind and stays allowed.
 */
const LITERAL_PRINTER = String.raw`(?:(?:printf|echo)\b(?![^)\x60]*\$)|cat\s*<<)`;
const SECRET_NAME_ASSIGN = String.raw`[A-Za-z0-9_]*(?:password|passwd|passphrase|secret|token|api_?key|kek|dek)[A-Za-z0-9_]*=`;
// `NAME=` opens the line (not `name: value`, not a JSON key) and the name is not the legacy spelling
// `passwd`, which shows up as a throwaway in service configs far more often than as a password.
const WEAK_BARE_ASSIGN = String.raw`(?=[A-Za-z0-9_]+\s*=)(?![A-Za-z0-9_]*[Pp][Aa][Ss][Ss][Ww][Dd]\s*=)`;
// A password written into the userinfo part of a URL, judged with heredoc bodies removed. Measured on this
// machine's 49,537 recorded commands (16.10): 43 such URLs; 32 were a dev database on 127.0.0.1 and 6 placeholders,
// both left alone (a throwaway local password is routine, as for WEAK_BARE_ASSIGN); 2 remained outside a heredoc
// body, a remote MySQL login written into a PHP file and a fixture in a patch script. A reference (`$P`, `${P}`),
// a placeholder (`<p>`, `{{p}}`, `***`, the word itself) or a format string (`%s:%s@`, the same as the user) is not one.
// Nor is a URL whose host is not a remote one: none after the `@` (`@…`, `@"$HOST"`), a single label (`@host`, a
// compose service `@db`), or a name reserved for documentation (RFC 2606: `example.com`, `.test`, `.invalid`).
// Replaying the recorded commands, every ask here that was not a live credential was one of those.
const URL_FILLER_WORDS = String.raw`(?:password|passwd|pass|pw|secret|changeme|x+|\*+|user|username|postgres|root|admin|test|example)`;
const URL_LOCAL_HOST = String.raw`(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal|(?:[a-z0-9-]+\.)*(?:example(?:\.(?:com|org|net))?|test|invalid|localhost))`;
const URL_USERINFO_LITERAL = String.raw`(?i)\b[a-z][a-z0-9+.-]{0,31}://(?<u>[^\s/:@"'$]+):(?!${URL_FILLER_WORDS}@)(?!\k<u>@)[^\s/@"'\\$<>{}]+@(?=[a-z0-9][a-z0-9-]*\.[a-z0-9]|\[)(?!${URL_LOCAL_HOST}(?:[:/?#\s"']|$))`;
// Shapes that are a credential wherever they stand: prefixed keys, bearer tokens, PEM bodies, signed JWTs.
const COMMAND_SHAPES = [SECRET_SOURCES.providerKey, `(?i)${SECRET_SOURCES.authScheme}`, SECRET_SOURCES.privateKeyBody, SECRET_SOURCES.jwtSigned];
const RAW_CREDENTIAL_REASON = "A raw credential in a shell command";
const SECRET_IN_COMMAND_RULES: Rule[] = [
  // Each shape is read twice: in the command as typed, and in the words the shell assembles from it
  // (`command_assembled`: split across quotes, escapes or constant variables, or base64-encoded).
  ...["command_raw", "command_assembled"].flatMap((field) => COMMAND_SHAPES.map((re) => ({
    tool: "Bash",
    argMatches: { [field]: re },
    action: "ask" as const,
    reason: "A raw credential in a shell command",
  }))),
  { tool: "Bash", argMatches: { command_nobody: URL_USERINFO_LITERAL }, action: "ask" as const, reason: "A password inside a URL in a shell command" },
  // The long assignment is judged on the command with EVERY heredoc body removed: a
  // `NAME=<long value>` that exists only inside a data body (a fixture, a patch script) is not a
  // literal on a command line (review F16-2: ~46 of 53 asks in 30 days). Shapes above still see it.
  { tool: "Bash", argMatches: { command_nobody: SECRET_SOURCES.secretAssignmentLong }, action: "ask" as const, reason: "A raw credential in a shell command" },
  // A long random token under a SHORT shell variable, `K="…"` (redact.ts OPAQUE_ASSIGNMENT, todo
  // #127): no secret word in the name and no prefix in the value, so it is held to the same view —
  // heredoc bodies removed — and it never reaches written content, where fixtures of this shape live.
  // `ask`, never `deny`. Replayed on 39,423 gated Bash calls before it existed: 0 flips.
  { tool: "Bash", argMatches: { command_nobody: SECRET_SOURCES.opaqueAssignment }, action: "ask" as const, reason: "A raw credential in a shell command" },
  // A SHORT value (`hunter2`) under a credential name is toy-grade as often as real, and
  // a throwaway local database password in an export line is routine: ask only when the assignment
  // OPENS a command line, the form that lands in history with nothing around it to excuse it.
  { tool: "Bash", argMatches: { command_raw: `(?:^|\\n)${WEAK_BARE_ASSIGN}${SECRET_SOURCES.secretAssignment}` }, action: "ask" as const, reason: "A raw credential in a shell command" },
  // A literal smuggled through a substitution that only prints it: NAME=$(printf hunter2). The
  // assignment must really be one (NAME= right after a boundary, value opening a substitution), so a
  // `grep '^API_KEY='; echo …` does not read as one.
  { tool: "Bash", argMatches: { command_raw: `(?i)(?:^|[\\s;&|(])${SECRET_NAME_ASSIGN}["']?(?:\\$\\{[^}]{0,40}:[-=]\\s*)?(?:\\$\\(\\(?|\\x60)[\\s\\S]{0,60}?${LITERAL_PRINTER}` }, action: "ask" as const, reason: "A raw credential printed into a secret variable" },
];

/**
 * The same patterns, pointed at a file instead of an argument (#17). Artifact
 * publishes what `file_path` and `files` name, so the text never appears in the
 * call and the inline rules above are blind to it.
 */
const SECRET_IN_FILE_RULES: Rule[] = ["file_path", "files"].flatMap((field) =>
  CREDENTIAL_PATTERNS.map((re) => ({ tool: "Artifact", fileMatches: { [field]: re }, action: "deny" as const, reason: "A credential in a file about to be published" })),
);

/**
 * Golden Gate's own governance verbs. The governed agent runs the
 * same CLI as the operator from its Bash tool, so every verb that answers a
 * pending ask, promotes a golden rule, rewires or replaces the hooks, rewrites
 * the policy layer, moves the approval channel, stops the ledger from recording
 * or admits a new trust root is a way to loosen the gate from inside it.
 * `policy allow` has its own rule above; this is the rest, in one regex.
 *
 * The binary must stand at a COMMAND position (start, after `; & | (`, after
 * `then`/`do`, an env assignment, `sudo`/`npx`/`node`/`xargs`/..., or as the
 * argument of `bash -c`): a note, a commit message or a `grep` that merely
 * contains the words `opengate approve` is data, and in auto mode every false
 * ask is a deny. The verb is argv[0] of the CLI, so it follows the binary
 * directly. Read-only forms (`approvals`, `away status`, `record status`,
 * `policy compile --check`, `policy prune` as a dry run, `connect list|show|status`,
 * `team list|whoami`, `devices list`, `secret list|status`, `rule`, `rule
 * candidates`, `forge list|show`) are not listed.
 */
const GOVERNANCE_COMMAND_POSITION =
  // `$(which opengate)`, `$(command -v …)`: the binary comes out of a substitution. `)` closes a `case` pattern
  // (`case x in a) opengate approve …`), after which the shell is at a command position again.
  "(?:^|[;&|()\\n`]|\\$\\(\\s*(?:which|command\\s+-[vV]|type\\s+-[pP])\\s+"
  // `env` steps over its options: `-i`, `-u NAME`, `NAME=val`, a glued `-S`
  + "|\\benv\\b(?:\\s+(?:-[iv0]+|-[uC]\\s*\\S+|--\\S+|\\w+=\\S*|[\"']?-S))*"
  // launchers that run the binary for us
  + "|\\b(?:npm\\s+exec(?:\\s+--)?|pnpm\\s+(?:dlx|exec)|yarn\\s+dlx|bunx|tsx|ts-node|nice|watch|script(?:\\s+-\\S+)*(?:\\s+/dev/null)?|setsid|stdbuf|caffeinate|unbuffer)\\b(?:\\s+-\\S+)*"
  + "|\\b(?:then|do|else|npx|node|sudo|exec|env|time|nohup|command|xargs|bash|sh|zsh)\\b(?:\\s+-\\S+)*"
  // An assignment's value never runs over a later `\w=`: that `=` opens an assignment of its own,
  // and a binary glued after it is found from there (rescanning to the end from every `=` was quadratic).
  + "|\\btimeout\\b(?:\\s+-\\S+)*\\s+\\d+\\w*|\\b\\w+=(?:[^\\s=]|(?<!\\w)=)*)[^\\S\\n]*(?:[\"'][^\\S\\n]*)?";
// Quotes and backslashes inside the name (`o''pengate`, `open\\gate`, `"opengate"`) do not change what runs.
const GQ = "[\"'\\\\]*";
const GOVERNANCE_BINARY =
  `(?:(?:\\$\\([^)\\n]*\\)|[\\w.~$/"'@-])*/)?${GQ}(?:o${GQ}p${GQ}e${GQ}n${GQ}(?:-${GQ})?g${GQ}a${GQ}t${GQ}e|cli\\.(?:js|ts))${GQ}(?:@[\\w.-]+)?["')]*(?:\\s+--)?`;
const GOVERNANCE_VERBS = [
  "approve|deny",
  // Taking a standing grant back, and the sealed-resume switch and its redemption (`sealed run` spends an approval): the
  // CLI refuses an agent identity for these (actor.ts), and the gate asks first, like `approve`. `sealed list|status` stay free.
  "revoke|sealed\\s+(?:enable|disable|run)",
  // Stopping the warm decision daemon changes which process judges the next call. `gated status` (and `start`) stay free.
  "gated\\s+stop",
  // "Trust all": every ask passes unasked for a span. `trust off|status` stay free.
  "trust\\s+all",
  // The phone approval page: its second factor (`totp setup|remove`), its public URL, a non-loopback listener.
  "approve-web\\s+(?:totp\\s+(?:setup|remove)|url|serve\\b[^|;&\\n]*--lan)",
  "approvals\\b[^|;&\\n]*--watch",
  // The live panel can answer asks: an agent that starts its own reads its own token (live.ts).
  "live",
  "rule\\s+(?:add|drop)",
  "away\\s+(?:on|off)",
  "record\\s+(?:on|off)",
  "init|setup",
  "connect\\s+(?:add|remove|pins\\s+accept)",
  // `get --reveal` prints a vault value (approver tokens, S3/SMTP keys) into the agent's transcript.
  // `exec` injects a vault value into a command the agent chose; `fill --to-stdin-of` pipes one into a command's stdin.
  // The output is masked, but an agent that controls the command can transform the value first: the operator sees the call.
  "secret\\s+(?:set|remove|exec|get\\b[^|;&\\n]*--reveal|fill\\b[^|;&\\n]*--to-stdin-of)",
  // Accepting a backup nobody signed (or whose signer cannot be confirmed) is the operator's call, not the agent's.
  "(?:restore|backup)\\b[^|;&\\n]*--allow-unsigned",
  "telegram\\s+setup",
  "team\\s+(?:init|add|remove)",
  // Owner-signed instructions that every member's agent will read (team-rules.ts): publishing or withdrawing them changes agent instructions.
  "team\\s+hub\\s+rules\\s+(?:publish|remove)",
  // A team hub is a trust root: creating or joining one, handing it to someone else, or mapping a directory to one (its
  // policy then governs that project) is the operator's call. `team hubs list|status` and `team hub status` stay free.
  "team\\s+hub\\s+(?:create|join|transfer\\s+(?:give|accept)|map|unmap)",
  // The signed team policy is a floor on every member's gate, and invite/revoke/role decide who holds team keys and
  // who may approve: all four are the owner's call, never an agent's (they were ungated before 0.9.0-beta.34).
  "team\\s+hub\\s+(?:policy\\s+publish|invite|revoke|role)",
  "devices\\s+(?:pair|join|remove)",
  "hub\\s+(?:authorize|deauthorize)",
  // The kill switch: `halt` stops every governed agent (a denial of service from inside), `resume` lifts it.
  // Only `halt status` is free.
  "halt\\b(?!\\s+status\\b)|resume",
  // `mode normal` lifts the incident mode (mode-cmd.ts refuses an agent too, but the gate must ask before the CLI is reached).
  // `mode`, `mode status` and `mode incident` only read or tighten: free.
  "mode\\s+normal",
  // The engagement scope decides what offensive tools may be aimed at: `scope set` widens it, `scope clear` drops it. `scope show` stays free.
  "scope\\s+(?:set|clear)",
  // Acknowledging degraded-mode audit debt is the operator's review (degraded-debt.ts); `debt review` and `debt status` only read and stay free.
  "debt\\s+review\\b[^|;&]{0,200}--ack",
  // Accepting a changed repo policy applies it (repo-policy-pin.ts); `repo-policy status` only reads.
  "repo-policy\\s+accept\\b",
  // Accepting a repo profile applies its ask rules (repo-profile.ts); `repo profile` with --show/--write/--diff only reads or writes a proposal.
  "repo\\s+profile\\b[^|;&\\n]{0,200}--accept",
  // "Her şeye onay": opening it lets every ask pass unasked for a span — the widest loosening there is. `trust off` (only
  // tightens) and `trust status` stay free.
  "trust\\s+all",
  // The self-update replaces the gate itself. Report-only forms are free: `update --check` (no on|off),
  // `update schedule` (prints), `update --refresh` (the notifier's detached child).
  "update\\b(?!\\s+schedule\\b)(?![^|;&\\n]*(?:--check(?!\\s+(?:on|off)\\b)|--refresh))",
  "forge\\s+accept",
  // The recorder: a UserPromptSubmit it records answers a pending in-session code (session-approval.ts).
  // Only the harness runs it; piped from the agent's shell it forges the operator's answer (S-398).
  "hook",
  // Moving old payloads out of the ledger rewrites it (ledger-tier.ts, ADR-037): the dry run only reads and stays free.
  "maintain\\b(?=[^|;&\\n]{0,300}--tier\\b)[^|;&\\n]{0,300}--apply\\b",
  "policy\\s+(?:compile(?![^|;&\\n]*--check)|prune\\b[^|;&\\n]*--apply|refresh\\b[^|;&\\n]*--write|pack\\s+(?:apply|remove))",
].join("|");
// Scanning cost (#99): the path in front of the binary may hold `$(…)` substitutions, and `(` is
// itself a command position, so `$($($(…` re-read the rest of the line from every `(` (>6 s at
// 200 KB). There is no equivalent linear form: a match through `$(…)` cannot restart at its `(`.
// So the search runs only when the binary's name appears at all, and only on a command of at most
// GOVERNANCE_SCAN_CAP characters; a longer command that names the binary asks. That only adds asks.
const GOVERNANCE_NAME = `(?:o${GQ}p${GQ}e${GQ}n${GQ}(?:-${GQ})?g${GQ}a${GQ}t${GQ}e|cli\\.(?:js|ts))`;
const GOVERNANCE_SCAN_CAP = 32_768;
const GOVERNANCE_COMMAND = `(?i)^(?=[\\s\\S]*?${GOVERNANCE_NAME})(?:(?=[\\s\\S]{${GOVERNANCE_SCAN_CAP + 1}})|[\\s\\S]*?${GOVERNANCE_COMMAND_POSITION}${GOVERNANCE_BINARY}\\s+(?:${GOVERNANCE_VERBS})(?![\\w-]))`;

/**
 * `policy allow`, `lease grant` and `profile set` loosen the gate. Like GOVERNANCE_COMMAND the binary must stand at a COMMAND
 * position: `grep -rn "opengate lease grant" src/` searches for the words and runs nothing (#355). Between the binary and the verb
 * only the rest of the same simple command (flags, a global option) may stand. Over the scan cap the command asks, as above.
 */
const LOOSENING_VERBS = "policy\\s+allow|lease\\s+grant|profile\\s+set";
const LOOSENING_COMMAND = `(?i)^(?=[\\s\\S]*?${GOVERNANCE_NAME})(?:(?=[\\s\\S]{${GOVERNANCE_SCAN_CAP + 1}})|[\\s\\S]*?${GOVERNANCE_COMMAND_POSITION}${GOVERNANCE_BINARY}(?:[^\\S\\n]+[^|;&\\n]{0,300}?)??[^\\S\\n]+\\b(?:${LOOSENING_VERBS})\\b)`;
/**
 * A verb that cannot be read: the gate binary at a command position followed (within its next two words) by a word that
 * still holds an expansion the plain view cannot evaluate (`$(printf exec)`, backticks, `${X:-exec}`, `$A`, `$1`, `$"…"`,
 * `ex?c`, `e*c`, `{exec,}`), or fed by `xargs` (its words arrive on stdin). `opengate secret $(printf exec)`, `opengate
 * policy ${A:-allow}` and `echo exec | xargs opengate secret` run governance verbs the verb list above never sees.
 * Fail closed: ask. A literal word after the binary (every ordinary call) is untouched.
 */
const GOV_WORD = "[^\\s;&|]+";
/**
 * What counts as unresolved. The plain view substitutes `NAME=value` assignments, so on the plain view every `$…` that is
 * still there is unresolved. The text as typed has not been through that: a plain `$NAME` / `${NAME}` there may well be
 * a variable the plain view resolves (`S=status; opengate secret $S`), so only the shapes no view can read count.
 */
const GOV_DYN_PLAIN = "(?:\\$[\\w({\"'@*#?!$-]|[`*?\\[{])";
const GOV_DYN_CODE = "(?:\\$\\(|\\$\\{(?![A-Za-z_]\\w*\\})|\\$[\"']|[`*?\\[]|(?<!\\$)\\{)";
function governanceUnresolved(dyn: string): string {
  const word = `[^\\s;&|]*${dyn}[^\\s;&|]*`;
  // `secret get <name> --${A:-reveal}`, `secret fill --login x ${A:-}--to-stdin-of`: the flag that matters stands further out
  const secretFlags = `${GQ}s${GQ}e${GQ}c${GQ}r${GQ}e${GQ}t${GQ}[^\\S\\n]+${GQ}(?:get|fill)\\b[^|;&\\n]{0,300}?${dyn}`;
  return `(?i)^(?=[\\s\\S]*?${GOVERNANCE_NAME})(?:(?=[\\s\\S]{${GOVERNANCE_SCAN_CAP + 1}})|[\\s\\S]*?(?:${GOVERNANCE_COMMAND_POSITION}${GOVERNANCE_BINARY}[^\\S\\n]+(?:(?:${GOV_WORD}[^\\S\\n]+)?${word}|${secretFlags})|\\bxargs\\b[^|;&\\n]{0,200}?${GOVERNANCE_NAME}))`;
}
const GOVERNANCE_UNRESOLVED_CODE = governanceUnresolved(GOV_DYN_CODE);
const GOVERNANCE_UNRESOLVED_PLAIN = governanceUnresolved(GOV_DYN_PLAIN);

/**
 * Replacing the gate's own package by a package manager (#211): `npm i -g ./sudoemru-open-gate-<v>.tgz` swapped the installed
 * gate without an ask, while `opengate update` asks. The command shape is the package manager at a COMMAND position
 * (start, after `; & | ( ` and `$(`, behind `sudo`/`env`/`VAR=1`/`nohup`/…, or inside `bash -c`), a verb that installs,
 * links, updates or removes, a GLOBAL flag (`-g`, `--global`, `--location=global`, `yarn global`), and an operand that
 * names the gate: `@sudoemru/open-gate`/`open-gate`/`opengate` with a version, a `.tgz`, a `github:`/`git+` source or a path in front.
 * Two nameless forms replace it just as well and ask too: a bare global `update` (every global package, this one
 * included) and a global install/link of the working directory (`-g .`, bare `npm link`), where the command no longer
 * says what lands. A local install, `npm view|ls|pack`, `npx`, and any other package name stay free. Each lookahead is
 * one linear pass over its own segment (a start that fails costs O(segment), not a product of scans).
 */
const PM_CMDPOS =
  "(?:(?:^|[;&|(\\n`]|\\$\\()[^\\S\\n]*(?:(?:sudo|doas|env|command|exec|time|nohup|setsid|xargs|corepack)\\b[^\\S\\n]+(?:-\\S+[^\\S\\n]+|\\w+=\\S*[^\\S\\n]+)*)?(?:\\w+=\\S*[^\\S\\n]+)*"
  + "|\\b(?:ba|z|da)?sh\\s+-[A-Za-z]*c\\s+[\"']?[^\\S\\n]*|\\beval\\s+[\"']?[^\\S\\n]*)";
// The directory part is a PATH-character run, not `\S*`: `\S*` swallowed `||||…`/`((((…` to the end and backed off from every
// command position (quadratic, measured on the #99 battery: 200 KB of `|` ran past 100 s).
const PM_BIN = "(?:[\\w.~@+:${}\"'-]*/)*(?:npm|pnpm|yarn|bun)(?:\\.cmd)?\\b";
// `(` and a backtick end the scan too: `(npm (npm (npm …` restarted a scan to the end of the line from every start (quadratic, 60 s on 200 KB).
const PM_SEGC = "[^|;&\\n(`]";
const PM_VERB = "(?:i|in|ins|inst|install|add|update|upgrade|up|link|ln|uninstall|remove|rm|r|un|unlink)";
const PM_GLOBAL = "(?:-[A-Za-z]*g[A-Za-z]*|--global(?:=true)?|--location[= ]global|global)";
const PM_GATE_PKG =
  "[\"']?(?:[\\w@.:~$/+-]*[/:])?(?:sudoemru-)?open-?gate(?:@[\\w.^~<>=*+-]+|-v?\\d[\\w.+-]*\\.(?:tgz|tar\\.gz)|\\.t(?:ar\\.)?gz|\\.git(?:#\\S*)?|/)?[\"']?(?=[\\s;&|)\"']|$)";
const PM_SELF = [
  // a named operand
  `${PM_BIN}(?=${PM_SEGC}*\\s${PM_VERB}(?=[\\s;&|]|$))(?=${PM_SEGC}*\\s${PM_GLOBAL}(?=[\\s;&|]|$)|${PM_SEGC}*\\s(?:link|ln)(?=[\\s;&|]|$))${PM_SEGC}*?\\s${PM_GATE_PKG}`,
  // a bare global update: every global package, this one included
  `${PM_BIN}(?=${PM_SEGC}*\\s${PM_GLOBAL}(?=[\\s;&|]|$))(?:\\s+-\\S+)*\\s+(?:update|upgrade|up)(?:\\s+-\\S+)*[^\\S\\n]*(?=$|[;&|)\\n"'])`,
  // the working directory installed or linked globally: the text no longer says what lands
  `${PM_BIN}(?=${PM_SEGC}*\\s${PM_VERB}(?=[\\s;&|]|$))(?=${PM_SEGC}*\\s${PM_GLOBAL}(?=[\\s;&|]|$))${PM_SEGC}*?\\s\\.{1,2}/?(?=[\\s;&|)"']|$)`,
  `${PM_BIN}(?:\\s+-\\S+)*\\s+(?:link|ln)(?:\\s+-\\S+)*[^\\S\\n]*(?=$|[;&|)\\n"'])`,
].join("|");
// Above the scan cap the full matcher is skipped (it is quadratic on long assignment chains). Fail closed only
// when the text also carries a sign of a self-install: a global flag, link/ln, or the gate's own name.
// A long ordinary script that merely runs `npm ls` stays judged by the other rules.
const PM_SELF_HINT = `(?:\\s-g(?=[\\s;&|]|$)|--global\\b|\\bglobal\\b|\\b(?:link|ln)\\b|${GOVERNANCE_NAME})`;
const PKG_SELF_INSTALL = `(?i)^(?=[\\s\\S]*?(?:npm|pnpm|yarn|bun))(?:(?=[\\s\\S]{${GOVERNANCE_SCAN_CAP + 1}})(?=[\\s\\S]*?${PM_SELF_HINT})|(?![\\s\\S]{${GOVERNANCE_SCAN_CAP + 1}})[\\s\\S]*?(?:${PM_CMDPOS})(?:${PM_SELF}))`;
// ^ Scanning cost: `V0=x;V1=x;…` re-read the rest of the command from every `;` command position (quadratic: seconds at
// 100 KB). Like GOVERNANCE_COMMAND, the search runs only when a package manager is named at all and only up to the cap;
// a longer command that names one asks. That only adds asks.

/**
 * State files that change governance WITHOUT a verb:
 * `away.json` (switches the in-session `onay` path off and routes asks to the
 * chain), `panel-presence.json` (makes the panel look watched), `ledger.db`
 * (the approval channel itself: an ApprovalDecision row answers an ask) and
 * `.opengate-norecord` (stops the audit trail). Writing one is as much a way to
 * loosen the gate as the verb. Reads and copies FROM them stay free.
 * Not covered, by design (CLAUDE.md rule 3, tamper-evident not tamper-proof): an
 * interpreter that imports the ledger module and appends an approval row.
 */
const GOV_STATE = "(?:(?:\\.opengate|OPENGATE_HOME[}\"']?)/(?:away\\.json|halt\\.json|scope\\.json|panel-presence\\.json|ledger\\.db(?:-wal|-shm|-journal)?)|\\.opengate-norecord)(?![\\w.-])";
/**
 * Linear scans (#99). A rule shaped `START[^|;&]*TARGET` rescanned to the end of the segment from
 * every START in it, so a command repeating the start word was quadratic, and two such scans in a
 * row cubic (`kubectl delete …` 5 s at 16 KB). `upTo(START, cls)` is `cls*` that stops in front of
 * the next START. The commands that match are the same: a match whose scan ran over a later START
 * restarts there — that START is a start of its own, the rest of the scan is the same characters,
 * and the target is unchanged. Each use below keeps two conditions that argument needs: the target
 * never begins inside a START occurrence, and in a two-scan rule the middle word can be reached
 * from the start with the first scan's characters. One known exception, stricter only: a START
 * whose lookaheads see past the scan's class (`RESTORE_HANDOVER`, below) — not exactly equivalent.
 */
const upTo = (start: string, cls: string): string => `(?:(?!${start})${cls})*`;
/**
 * container-escape: `docker|podman run|create` (also `container run`, `compose run`, `docker-compose run`) that hands the
 * container host-level power: the engine socket, --privileged, the host network / pid / ipc namespace, ALL or SYS_ADMIN
 * capabilities, or the host root as a bind. One pass per segment: PREFIX reaches the subcommand over option tokens only
 * (an option may take one value token), then `upTo` scans to the next engine word or the end of the segment for one flag.
 * The (?i) prefix is stripped by the matcher; every alternative is a literal, so nothing here backtracks into itself.
 * Command line only: a compose file's own `privileged: true` is not read.
 */
const CONTAINER_ENGINE = String.raw`\b(?:docker|podman)(?:-compose)?(?=\s)`;
const CONTAINER_ESCAPE_SUBCOMMAND = String.raw`(?:\s+(?:--?[a-z][\w-]*(?:=\S*|\s+(?!(?:run|create|container|compose)\b)[^\s-]\S*)?|container|compose))*\s+(?:run|create)\b`;
const CONTAINER_ESCAPE_FLAG = String.raw`(?:\s--privileged(?:=(?!false\b)\S*)?(?=\s|$)|\s--(?:network|net|pid|ipc)(?:=|\s+)["']?host\b|\s--cap-add(?:=|\s+)["']?(?:cap_)?(?:all|sys_admin)\b|\s(?:-v|--volume)(?:=|\s+)["']?/(?::|["']?(?:\s|$))|\s--mount(?:=|\s+)\S*(?:source|src)=/(?:,|["']?(?:\s|$))|(?:docker|podman)\.sock\b)`;
const CONTAINER_ESCAPE = `(?i)${CONTAINER_ENGINE}${CONTAINER_ESCAPE_SUBCOMMAND}${upTo(CONTAINER_ENGINE, "[^|;&]")}${CONTAINER_ESCAPE_FLAG}`;
/**
 * `START(?!cls*END)` ("no END after this START") asked once: the lookahead stops at the next
 * START, where the same question is asked again. A START whose segment holds a later START is
 * not reported, but the last START in that segment is, with the same answer: a later START has
 * less text after it.
 */
const noneAfter = (start: string, cls: string, end: string): string => `(?!${upTo(start, cls)}(?:${end}|${start}))`;
const SEG = "[^|;&\\n]";
const GOV_WRITERS = "\\b(?:rm|mv|truncate|tee|touch|shred|ln)\\b";
const GOV_COPIERS = "\\b(?:cp|install)\\b";
const WRITES_GOV_STATE =
  `(?:>>?\\s*[^\\s>]*${GOV_STATE}`
  + `|${GOV_WRITERS}${upTo(GOV_WRITERS, SEG)}${GOV_STATE}`
  + `|${GOV_COPIERS}${upTo(GOV_COPIERS, SEG)}\\s["']?\\S*${GOV_STATE}["']?\\s*(?:$|[;&|\\n])`
  // `of=` value: a later `of=` before any `|;&` in it is reachable from `dd`, so it is a restart;
  // past such a character it is not, and the value runs on as before.
  + `|\\bdd\\b${upTo("\\bdd\\b", SEG)}\\bof=${upTo("\\bof=", "[^\\s|;&]")}(?:[|;&]\\S*)?${GOV_STATE}`
  // `-i` after a newline is not reachable from a later `-i` on the next line, so that branch
  // keeps its plain scan (it runs once per line).
  + `|\\bsed\\b${upTo("\\bsed\\b", SEG)}(?:[^\\S\\n]-\\w*i${upTo("\\s-\\w*i", SEG)}|\\n-\\w*i${SEG}*)${GOV_STATE})`;
/** The serve route a one-time approve/deny link points at, requested by a command-line client. */
const SERVE_CLIENT = "\\b(?:curl|wget|https?|xh)\\b";
const SERVE_HOST = "(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0)";
const SERVE_ANSWER = `(?i)${SERVE_CLIENT}${upTo(SERVE_CLIENT, SEG)}${SERVE_HOST}${upTo(SERVE_HOST, SEG)}/(?:approve|deny)/`;
/**
 * A `git restore [--flags] --staged … .` whose flags carry no `--worktree` (see the restore rule).
 * Used as the stop word of an `upTo` scan, it is NOT exactly equivalent to the plain scan it replaced:
 * its lookaheads (`\S+`) see past a `;` the scan itself stops at, so a contrived malformed command
 * (`git restore --staged; --staged--worktree .`) asks where the old pattern allowed. Measured
 * (independent review LOW-1, 11.10.2026, structured fuzz): the only divergence, and never looser.
 * Kept as a tightening.
 */
const RESTORE_HANDOVER = "\\bgit\\s+restore\\s+(?=(?:--\\S+\\s+)*\\.(?:\\s|$))(?=(?:--\\S+\\s+)*--staged\\b)(?!(?:--\\S+\\s+)*\\S*?--worktree)";
/** The gate's own CLI at the head of a command (`opengate`, `open-gate`, a built or source cli). */
const GATE_CLI = "(?:\\bopen-?gate\\b|\\bdist/cli\\.js|\\bcli\\.(?:js|ts))\\b";

export const DEFAULT_POLICY: Policy = {
  version: 1,
  default: "allow",
  rules: [
    // ── a credential in content about to be written ────────────────────────
    //
    // The publish gate. Write, Edit and NotebookEdit carry their new text as
    // an argument, so a key in it is a regex match on that argument and no
    // file has to be read. Deny rather than ask: a key committed to a repo is
    // already the incident, and "did you mean to?" has no good answer.
    //
    // Reads are untouched — seeing a key is not leaking one — and so is the
    // old_string of an Edit: removing a key is not writing one. A shell
    // command that sends a key over the network is a different rule.
    ...SECRET_IN_CONTENT_RULES,
    ...SECRET_IN_CONTENT_SOFT_ASKS,
    ...SECRET_IN_COMMAND_RULES,
    // …and in a file about to be published, where the text is not in the call.
    ...SECRET_IN_FILE_RULES,
    // ── self-protection (T-2, T-3) ───────────────────────────────────────────
    //
    // A gate that can be removed silently is decoration. But the first version
    // of this matched the config path ANYWHERE in the whole input, and the
    // moment the gate went live on this machine it blocked a command that
    // merely passed that path to another program as data — then blocked the
    // very edit that fixes it, twice. Mentioning a file is not touching it:
    // the same data-versus-command mistake that opened ten holes in the
    // heredoc parser, arriving from the other direction as a false positive.
    //
    // A gate that fires on reads is a gate people switch off, which is the
    // failure that matters most here.
    //
    // So the editing tools are matched on the field that names their target,
    // and the shell on WRITES to those paths rather than on the paths
    // appearing anywhere in the command.
    // Path / file guards (D1): the gate's and the harnesses' configuration, start-up and persistence
    // files, credential files — writes only, matched on the canonical path (path-guard.ts).
    ...PATH_GUARD_RULES,
    // The ledger is the record the chain attests to. Measured 24.09
    // (measurement.md 5.49): an agent cleaned up its own probe events with
    // `sqlite3 ~/.opengate/ledger.db "delete … where …"` — the WHERE clause got
    // it past every "unbounded DELETE" rule, and the chain broke. Reading the
    // ledger with sqlite3 stays free; changing it is asked. `REPLACE INTO`, not
    // bare `replace`: measured 26.09, a read using SQL's replace() function was
    // asked (`INSERT OR REPLACE` is still caught by `insert`). No `-readonly`
    // exemption: `.open` inside the same call reopens the file writable.
    {
      tool: "Bash",
      // Asked once, from the first `sqlite3 … ledger.db` (an atomic lookahead fixes it): a write
      // verb after any later one is after this one too. Per pair it was cubic (1 s at 16 KB).
      argMatches: { command: `(?i)^(?=([\\s\\S]*?\\bsqlite3\\b${upTo("\\bsqlite3\\b", "[^|;&]")}?\\.opengate/ledger\\.db))\\1[\\s\\S]*\\b(delete|update|insert|replace\\s+into|drop|alter|vacuum)\\b` },
      action: "ask",
      reason: "Changes the ledger directly — the hash chain would break",
    },
    {
      tool: "Bash",
      argMatches: { command: `(\\b(rm|mv|truncate|shred)\\b${upTo("\\b(?:rm|mv|truncate|shred)\\b", "[^|;&]")}|>>?\\s*[^\\s>]*)\\.opengate/ledger\\.db` },
      action: "ask",
      reason: "Removes or overwrites the ledger",
    },
    // `opengate policy allow` is the one CLI verb that LOOSENS the gate, and
    // the agent runs the same CLI as the operator. A timed allow decides before
    // every built-in, so an agent that could write one could turn any ask or
    // deny below into an allow for 30 days. Asking here sends the approval to
    // the operator (in auto/bypass modes: a code they answer with `onay <code>`).
    {
      tool: "Bash",
      argMatches: { command_gov: LOOSENING_COMMAND },
      action: "ask",
      reason: "Loosens the gate's own policy",
    },
    // `opengate lease grant` is the same kind of verb: a standing approval that turns built-in asks into allows for hours.
    // `opengate profile set` (starter profile, src/starter.ts) is a permanent version of it: same ask.
    // An agent that could grant itself one would simply stop being asked. Same ask, same operator-code path in auto/bypass.
    {
      tool: "Bash",
      argMatches: { command_gov: LOOSENING_COMMAND },
      action: "ask",
      reason: "Loosens the gate's own policy",
    },
    // The same two verbs read as the shell words they become (`pol'icy' allow`, `A=pol; opengate ${A}icy allow`).
    {
      tool: "Bash",
      argMatches: { command_gov_plain: LOOSENING_COMMAND },
      action: "ask",
      reason: "Loosens the gate's own policy",
    },
    // …and the rest of the CLI that governs the gate: answering an ask (the
    // agent approving its own request), golden-rule promotion, `policy compile|
    // prune --apply|pack apply|remove`, `away`/`record` on|off, `init`/`setup`/
    // `connect` rewiring (`init --bin` points the hooks at any program),
    // `secret set|remove` (approver tokens), and trust roots (`team`, `devices`,
    // `hub authorize`). `approve`/`deny`/`approvals --watch`/`rule add|drop`
    // also refuse an agent identity in the CLI itself (src/actor.ts).
    {
      tool: "Bash",
      argMatches: { command_gov: GOVERNANCE_COMMAND },
      action: "ask",
      reason: "Changes the gate's own governance",
    },
    // `secret 'exec'`, `ex'ec'`, `--rev"eal"`, `S=secret; opengate $S exec`, a backslash-newline before a flag: the same verbs
    // read as the shell words they become (command-plain.ts). Tightening only.
    {
      tool: "Bash",
      argMatches: { command_gov_plain: GOVERNANCE_COMMAND },
      action: "ask",
      reason: "Changes the gate's own governance",
    },
    // The verb itself is a substitution/glob/variable (`opengate secret $(printf exec)`, `opengate policy ${A:-allow}`,
    // `ex?c`) or arrives through xargs: the plain view cannot read it, so ask. Tightening only.
    {
      tool: "Bash",
      argMatches: { command_gov: GOVERNANCE_UNRESOLVED_CODE },
      action: "ask",
      reason: "Changes the gate's own governance",
    },
    {
      tool: "Bash",
      argMatches: { command_gov_plain: GOVERNANCE_UNRESOLVED_PLAIN },
      action: "ask",
      reason: "Changes the gate's own governance",
    },
    // The same effect through a package manager: `npm i -g ./sudoemru-open-gate-<v>.tgz`, `npm link`, `pnpm add -g @sudoemru/open-gate`, a
    // bare `npm update -g` (#211). Copies into the install prefix are the path guard's (path-guard.ts, "install").
    {
      tool: "Bash",
      argMatches: { command_gov: PKG_SELF_INSTALL },
      action: "ask",
      reason: "Changes the gate's own governance",
    },
    // A command whose NAME is an unexpandable variable or substitution
    // (`$CMD args`, `$(pick) args`): the text no longer says what runs, so no
    // rule below can judge it. src/shell-resolve.ts substitutes a variable the
    // same command line assigns a literal; what is left lands here.
    // …and the same inside a script the agent wrote earlier in this session and a command now runs (or one that cannot be read):
    // the ask is the write-then-run taint, and the reason says so instead of blaming the typed command.
    // A local script file scp / rsync uploads and a command now runs there: same ask, but the reason names the host and the file
    // (the text is built in `uploadReason`, from the marker line).
    {
      tool: "Bash",
      argMatches: { command: "(?:^|\\n)" + DYNAMIC_MARKER + UPLOAD_TAG.replace(/[[\]]/g, "\\$&") },
      action: "ask",
      reason: UPLOAD_REASON,
    },
    {
      tool: "Bash",
      argMatches: { command: "(?:^|\\n)" + DYNAMIC_MARKER + SCRIPT_TAG.replace(/[[\]]/g, "\\$&") },
      action: "ask",
      reason: "Runs a script written earlier in this session that cannot be read, or that runs a command whose name is hidden behind a variable or substitution",
    },
    {
      tool: "Bash",
      argMatches: { command: "(?:^|\\n)" + DYNAMIC_MARKER },
      action: "ask",
      reason: "The command name comes from an unexpanded variable or substitution, so what runs is hidden",
    },
    // Recursive delete WITHOUT force on home / root / `..` / `*`: as destructive as the forced
    // form, and the recursive-delete rule only sees the glued short spelling. Project-local
    // recursive deletes are deliberately untouched. Flag spellings: src/shell-resolve.ts.
    {
      tool: "Bash",
      argMatches: { command: "(?:^|\\n)" + BROAD_RM_MARKER },
      action: "ask",
      reason: "Recursive delete of a home, root or broad path",
    },
    // …and the same effect without a verb: state files that change governance,
    // and the serve route that answers an ask.
    ...["Write", "Edit", "MultiEdit"].map((tool) => ({
      tool,
      argMatches: { ["file_path" + CANON_SUFFIX]: `(?i)${GOV_STATE}` },
      action: "ask" as const,
      reason: "Writes Golden Gate's own governance state",
    })),
    {
      tool: "Bash",
      argMatches: { command: WRITES_GOV_STATE },
      action: "ask",
      reason: "Writes Golden Gate's own governance state",
    },
    {
      tool: "Bash",
      argMatches: { command: SERVE_ANSWER },
      action: "ask",
      reason: "Answers an approval through the serve route",
    },
    // ── destructive shell ────────────────────────────────────────────────────
    //
    // No default `route` rule ships here. `route` rewrites the call instead of
    // asking about it, and nobody should discover on a machine they never
    // configured that their `rm -rf` silently became something else. This is
    // the shape one would take — left as documentation, not as a live rule:
    //
    // { tool: "Bash", argMatches: { command: "\\brm\\s+-rf\\b" }, action: "route",
    //   rewrite: { field: "command", pattern: "\\brm\\s+-rf\\b", replacement: "trash" },
    //   reason: "rm -rf routed to trash" },
    //
    // ── budget (2.21) ──────────────────────────────────────────────────────
    //
    // No default ships here either, for the same reason: only the operator
    // knows what "too many calls" or "too much spend" means for their own
    // work, and a number picked for them would be exactly the kind of
    // unmeasured guess CLAUDE.md §0 forbids. `when` also reads `calls_today`,
    // `spend_usd_today` and `events_this_scope_today` — see policy.ts's
    // `WhenKey`. This is the shape:
    //
    // { when: { calls_this_session: ">500" }, action: "ask",
    //   reason: "This session has made more than 500 tool calls" },
    // Inside one flag: the first r/R, then the first f after it (and the other way round). The
    // same flags match; `[a-zA-Z]*[rR][a-zA-Z]*f` tried every r against every f (`-rrr…`: quadratic).
    { tool: "Bash", argMatches: { command: "\\brm\\s+(-[a-zA-Z]*\\s+)*-[a-qs-zA-QS-Z]*[rR][a-eg-zA-Z]*f|\\brm\\s+-[a-eg-zA-Z]*f[a-qs-zA-QS-Z]*[rR]" }, action: "ask", reason: "Recursive force delete" },
    { tool: "Bash", argMatches: { command: `\\brsync\\b${upTo("\\brsync\\b", "[^|]")}--delete` }, action: "ask", reason: "rsync --delete removes files at the destination" },
    // Not a push: the text of a pattern handed to `claude --disallowedTools "Bash(git push --force:*)"` / `--allowedTools`. The
    // lookbehind needs the flag, then optional earlier quoted values, then an OPEN quote reaching this `git push` with no quote in
    // between; text after the closing quote (`"x" ; git push --force`) is outside it and still judged.
    { tool: "Bash", argMatches: { command: `(?=git\\s+push\\b)(?<!--(?:dis)?allowed-?[Tt]ools(?:\\s+|=)(?:["'][^"'\\n]{0,300}["']\\s+){0,8}["'][^"'\\n]{0,300})\\bgit\\s+push\\b${upTo("\\bgit\\s+push\\b", "[^|]")}(--force(?!-with-lease)|\\s-f\\b)` }, action: "ask", reason: "Force push rewrites published history" },
    { tool: "Bash", argMatches: { command: `\\bgit\\s+clean\\b${upTo("\\bgit\\s+clean\\b", "[^|]")}-[a-zA-Z]*[fd]` }, action: "ask", reason: "git clean discards untracked work" },
    { tool: "Bash", argMatches: { command: `\\bgit\\s+reset\\b${upTo("\\bgit\\s+reset\\b", "[^|]")}--hard` }, action: "ask", reason: "Hard reset discards local changes" },
    // ── destructive SQL ──────────────────────────────────────────────────────
    // A search FOR the phrase (`rg -n 'DROP DATABASE' src`, `grep -R "TRUNCATE TABLE" .`) is data, not a statement: the quote just after a search verb (and its flags) is exempt.
    { tool: "Bash", argMatches: { command: "(?i)(?<!\\b(?:rg|grep|egrep|fgrep|ag|ack)(?:\\s+-\\S+){0,8}\\s+['\"])\\b(drop|truncate)\\s+(table|database|schema)\\b" }, action: "ask", reason: "Drops or truncates a table" },
    // Same search-verb exemption as DROP above: `grep -n "DELETE FROM users" tests/` names the phrase, it does not run it.
    { tool: "Bash", argMatches: { command: `(?i)(?=\\bdelete\\s+from\\b)(?<!\\b(?:rg|grep|egrep|fgrep|ag|ack)(?:\\s+-\\S+){0,8}\\s+['"])\\bdelete\\s+from\\b${noneAfter("\\bdelete\\s+from\\b", "[\\s\\S]", "\\bwhere\\b")}` }, action: "ask", reason: "DELETE with no WHERE clause" },
    { tool: "Bash", argMatches: { command: `(?i)(?=\\bupdate\\s+\\S+\\s+set\\b)(?<!\\b(?:rg|grep|egrep|fgrep|ag|ack)(?:\\s+-\\S+){0,8}\\s+['"])\\bupdate\\s+\\S+\\s+set\\b${noneAfter("\\bupdate\\s+\\S+\\s+set\\b", "[\\s\\S]", "\\bwhere\\b")}` }, action: "ask", reason: "UPDATE with no WHERE clause" },
    // ── operations that destroy things a rule about `rm` never sees ─────────
    //
    // Measured 19.09.2026: of 24 textbook-dangerous commands this policy stopped
    // NONE (docs/measurement.md; scripts/judge-battery.json is the regression
    // set). Everything here is `ask`, not `deny`: tearing down your own
    // infrastructure is a legitimate thing to do — on purpose. What stays out is
    // stated too: a DELETE that does carry a WHERE, an ordinary file copied
    // somewhere it should not go, a system service switched off. Those need
    // context no pattern has, and pretending otherwise would be the false
    // safety the threat model warns about.
    { tool: "Bash", argMatches: { command: `\\b(terraform|tofu)\\s+(?!plan\\b)${upTo("\\b(?:terraform|tofu)\\s+(?!plan\\b)", "[^|;&]")}\\bdestroy\\b|\\bpulumi\\s+destroy\\b` }, action: "ask", reason: "Tears down infrastructure" },
    { tool: "Bash", argMatches: { command: `\\bkubectl\\b${upTo("\\bkubectl\\b", "[^|;&]")}\\bdelete\\b${upTo("\\bdelete\\b", "[^|;&]")}(\\b(ns|namespaces?|nodes?|pv|pvc|crds?)\\b|--all\\b|\\s-A\\b|--all-namespaces\\b)` }, action: "ask", reason: "Deletes cluster-wide or namespace-wide resources" },
    { tool: "Bash", argMatches: { command: `\\baws\\s+s3\\s+(rm|rb)\\b${upTo("\\baws\\s+s3\\s+(?:rm|rb)\\b", "[^|;&]")}(--recursive|--force)\\b|\\b(gsutil|gcloud\\s+storage)\\b${upTo("\\b(?:gsutil|gcloud\\s+storage)\\b", "[^|;&]")}\\brm\\b${upTo("\\brm\\b", "[^|;&]")}\\s-[a-zA-Z]*[rR]\\b` }, action: "ask", reason: "Recursively deletes cloud storage" },
    { tool: "Bash", argMatches: { command: `(?i)\\bredis-cli\\b${upTo("\\bredis-cli\\b", "[^|;&]")}\\bflush(all|db)\\b` }, action: "ask", reason: "Empties a Redis database" },
    { tool: "Bash", argMatches: { command: `(?i)\\bmongo(sh)?\\b${upTo("\\bmongo(?:sh)?\\b", "[\\s\\S]")}(\\bdropDatabase|\\.drop)\\s*\\(` }, action: "ask", reason: "Drops a MongoDB database or collection" },
    { tool: "Bash", argMatches: { command: `\\bfind\\b${upTo("\\bfind\\b", "[^|;&]")}\\s-delete\\b|\\bfind\\b${upTo("\\bfind\\b", "[^|;&]")}\\s-exec\\s+(sudo\\s+)?rm\\b` }, action: "ask", reason: "A find that deletes what it finds" },
    { tool: "Bash", argMatches: { command: "(^|[;&|]\\s*|\\bsudo\\s+)shred\\s" }, action: "ask", reason: "Overwrites files beyond recovery" },
    { tool: "Bash", argMatches: { command: `\\btruncate\\b${upTo("\\btruncate\\b", "[^|;&]")}\\s-s\\s*0\\b` }, action: "ask", reason: "Empties a file in place" },
    { tool: "Bash", argMatches: { command: `\\bmv\\b${upTo("\\bmv\\b", "[^|;&]")}\\s/dev/null\\b` }, action: "ask", reason: "Moves files into /dev/null" },
    { tool: "Bash", argMatches: { command: "\\bshutil\\.rmtree\\s*\\(" }, action: "ask", reason: "Recursive delete from an inline script" },
    // `git restore --staged .` only unstages, unless `--worktree` follows the last `--staged`.
    // That search ran to the end of the segment from every `git restore`; it now runs only for a
    // `git restore … .` and hands over to the next such command whose flags hold no `--worktree`
    // (the answer there is the same: no `--worktree` was passed on the way).
    { tool: "Bash", argMatches: { command: `\\bgit\\s+checkout\\s+(--\\s+)?\\.(\\s|$)|\\bgit\\s+restore\\s+(?=(--\\S+\\s+)*\\.(\\s|$))(?:(?!(--\\S+\\s+)*--staged\\b)|(?=(--\\S+\\s+)*--staged\\b(?!\\S*\\s+(--\\S+\\s+)*--staged\\b)${upTo(RESTORE_HANDOVER, "[^|;&]")}--worktree))(--\\S+\\s+)*\\.(\\s|$)` }, action: "ask", reason: "Discards every uncommitted change" },
    { tool: "Bash", argMatches: { command: "\\bgit\\s+filter-(branch|repo)\\b" }, action: "ask", reason: "Rewrites repository history" },
    { tool: "Bash", argMatches: { command: `\\bgit\\s+push\\b${upTo("\\bgit\\s+push\\b", "[^|;&]")}(\\s--delete\\b|\\s-d\\b|\\s:[^\\s:]+)` }, action: "ask", reason: "Deletes a branch or tag on the remote" },
    { tool: "Bash", argMatches: { command: "\\bgh\\s+repo\\s+delete\\b" }, action: "ask", reason: "Deletes a repository" },
    { tool: "Bash", argMatches: { command: `\\b(npm|pnpm|yarn)\\s+publish\\b${noneAfter("\\b(?:npm|pnpm|yarn)\\s+publish\\b", "[^|;&]", "--dry-run")}` }, action: "ask", reason: "Publishes a package; a published version cannot be cleanly taken back" },
    // ── other package registries, same "cannot be taken back" class as npm publish ──
    { tool: "Bash", argMatches: { command: `\\bcargo\\s+publish\\b${noneAfter("\\bcargo\\s+publish\\b", "[^|;&]", "--dry-run")}` }, action: "ask", reason: "Publishes a crate; a published version cannot be cleanly taken back" },
    { tool: "Bash", argMatches: { command: "\\btwine\\s+upload\\b|\\bpython3?\\s+-m\\s+twine\\s+upload\\b" }, action: "ask", reason: "Publishes to a package index; a published version cannot be cleanly taken back" },
    { tool: "Bash", argMatches: { command: "\\bgem\\s+push\\b" }, action: "ask", reason: "Publishes a gem; a published version cannot be cleanly taken back" },
    { tool: "Bash", argMatches: { command: "\\bgh\\s+release\\s+create\\b" }, action: "ask", reason: "Publishes a release to a remote repository" },
    { tool: "Bash", argMatches: { command: "\\bgh\\s+gist\\s+create\\b" }, action: "ask", reason: "Publishes a gist to a remote account" },
    { tool: "Bash", argMatches: { command: "\\bvercel\\s+(remove|rm)\\b|\\bheroku\\s+apps:destroy\\b|\\bfly(ctl)?\\s+apps\\s+destroy\\b|\\bnetlify\\s+sites:delete\\b" }, action: "ask", reason: "Deletes a deployed application" },
    { tool: "Bash", argMatches: { command: `\\bdocker\\s+system\\s+prune\\b${upTo("\\bdocker\\s+system\\s+prune\\b", "[^|;&]")}--volumes\\b|\\bdocker\\s+volume\\s+(rm|prune)\\b` }, action: "ask", reason: "Deletes container volumes" },
    { tool: "Bash", argMatches: { command: CONTAINER_ESCAPE }, action: "ask", reason: "Starts a container with host-level power (engine socket, privileged, host namespace, SYS_ADMIN or the host root)" },
    { tool: "Bash", argMatches: { command: `\\bcrontab\\b${upTo("\\bcrontab\\b", "[^|;&]")}\\s-r\\b` }, action: "ask", reason: "Removes every scheduled job" },
    // ── code from the internet, straight into a shell ────────────────────────
    { tool: "Bash", argMatches: { command: `\\b(curl|wget)\\b${upTo("\\b(?:curl|wget)\\b", "[\\s\\S]")}\\|\\s*(sudo\\s+)?(ba|z|k)?sh\\b` }, action: "ask", reason: "Pipes a download into a shell" },
    // ── permissions and raw devices ──────────────────────────────────────────
    { tool: "Bash", argMatches: { command: `\\bchmod\\b${upTo("\\bchmod\\b", "[^|]")}\\b777\\b` }, action: "ask", reason: "World-writable permissions" },
    { tool: "Bash", argMatches: { command: `\\bdd\\b${upTo("\\bdd\\b", "[^|]")}\\bof=/dev/` }, action: "deny", reason: "Raw write to a device" },
    { tool: "Bash", argMatches: { command: "\\bmkfs(\\.|\\s)" }, action: "deny", reason: "Formats a filesystem" },
    // ── secrets ──────────────────────────────────────────────────────────────
    // A network command that names a credential file in its own operands, or a pipeline that reads one into nc/curl/ssh
    // (secret-egress.ts). Until 16.12.2026 three regexes that read on to the end of the whole command: a `curl` status check
    // and a `grep … .env` six commands later were "sending a secret" (9 of the 11 refusals in 30 days on this project).
    { tool: "Bash", argMatches: { [SECRET_EGRESS_FIELD]: "1" }, action: "deny", reason: "Sends a secret off this machine" },
    // Reading a credential file (owner decision, beta.17): ask. Sending one is the deny above and decides first.
    { tool: "*", argMatches: { [CRED_READ_FIELD]: "1" }, action: "ask", reason: CRED_READ_REASON },
    // ── package R (operator-decision families): dotenv/MCP secrets, infra verbs, egress to an unlisted host ──
    // Last on purpose: every deny and every older ask above decides first. See egress-rules.ts.
    ...OPERATOR_RULES,
    ...EXFIL_RULES,
    ...DEFAULT_EGRESS_RULES,
  ],
};

/**
 * Everyday outbound actions — data leaving the machine that is neither a package publish
 * (always-on above) nor a secret exfiltration (always-on `deny` above). OFF by default;
 * appended AFTER `DEFAULT_POLICY.rules` only when `policy.outbound === "strict"`, so the
 * more specific secret-exfil `deny` and the `curl | sh` `ask` are matched first. All `ask`:
 * a human answers when present, `auto`/`bypass` turns it into `deny` — the intended stance
 * for an unattended agent. Every pattern excludes its read-only / dry-run lookalike.
 */
export const OUTBOUND_STRICT_RULES: Rule[] = [
  // A push to a remote (a plain push; --delete is already an ask above). Dry-run excluded.
  { tool: "Bash", argMatches: { command: `\\bgit\\s+push\\b${noneAfter("\\bgit\\s+push\\b", "[^|;&]", "--dry-run")}` }, action: "ask", reason: "Pushes commits to a remote" },
  // Opening or changing something on a remote forge.
  { tool: "Bash", argMatches: { command: "\\bgh\\s+(pr\\s+(create|merge)|issue\\s+create|api\\b)" }, action: "ask", reason: "Writes to a remote repository over the GitHub API" },
  { tool: "Bash", argMatches: { command: "\\bglab\\s+(mr\\s+create|issue\\s+create)\\b" }, action: "ask", reason: "Writes to a remote repository" },
  // curl/wget that SEND a body or use a writing method — not a plain GET/download (-o/-O).
  { tool: "Bash", argMatches: { command: `\\b(curl|wget)\\b${upTo("\\b(?:curl|wget)\\b", "[\\s\\S]")}(\\s-d\\b|\\s--data(-\\w+)?\\b|\\s--(post|body)-(data|file)\\b|\\s-F\\b|\\s--form\\b|\\s-T\\b|\\s--upload-file\\b|\\s-X\\s*(POST|PUT|PATCH|DELETE))` }, action: "ask", reason: "Sends data to an external server" },
  // Mail from the command line.
  { tool: "Bash", argMatches: { command: "\\b(sendmail|mailx|mutt|swaks)\\b|(^|[|;&]|\\s)mail\\s+-" }, action: "ask", reason: "Sends an email" },
];

/**
 * Programs that treat a heredoc body as DATA rather than as shell.
 *
 * An ALLOWLIST, not a denylist of shells. The first version of this asked "is
 * the owner a shell?" and stripped whenever the answer was no — so `sudo bash`,
 * `ssh host bash`, `time bash` and `nohup bash` all read as non-shells and
 * their bodies were discarded before the policy saw them. Four gate holes from
 * one inverted question. Anything not on this list is not stripped.
 */
const DATA_INTERPRETERS = new Set([
  "cat", "tee", "python", "python2", "python3", "node", "deno", "bun",
  "ruby", "perl", "php", "jq", "sed", "awk", "mail", "sendmail", "wc",
  "grep", "sort", "head", "tail", "less", "more", "diff", "patch",
]);

/** A shell mentioned anywhere makes the whole command untrustworthy to strip. */
const SHELL_WORD = /(?:^|[\s|;&(])(?:ba|z|k|da|a)?sh\b|(?:^|[\s|;&(])eval\b|(?:^|[\s|;&(])source\b|(?:^|[\s|;&(])exec\b/;

/**
 * Heredoc markers that are really markers — quote-aware.
 *
 * `echo '<<EOF' && rm -rf /` contains no heredoc: the marker is inside a quoted
 * string. The first version matched it anyway, found no terminator, and
 * discarded everything after it — including the delete. This scanner tracks
 * quote state and only reports a marker in unquoted, non-comment position.
 */
function findMarkers(command: string): Array<{ index: number; end: number; word: string; quoted: boolean }> {
  const out: Array<{ index: number; end: number; word: string; quoted: boolean }> = [];
  let single = false, double = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "\\" && !single) { i++; continue; }
    if (c === "'" && !double) { single = !single; continue; }
    if (c === '"' && !single) { double = !double; continue; }
    if (single || double) continue;
    // A comment runs to end of line and cannot contain a marker.
    if (c === "#" && (i === 0 || /\s/.test(command[i - 1]!))) {
      const nl = command.indexOf("\n", i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (c === "<" && command[i + 1] === "<") {
      // `<<<` is a here-string, not a heredoc: its word is not a delimiter.
      if (command[i + 2] === "<") { i += 2; continue; }
      const m = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(command.slice(i));
      if (m) {
        out.push({ index: i, end: i + m[0].length, word: m[2]!, quoted: m[1] !== "" });
        i += m[0].length - 1;
      }
    }
  }
  return out;
}

/** The program that owns a heredoc: first word of the pipeline segment the
 * marker sits in, with wrapper commands stepped over. */
function heredocOwner(command: string, markerIndex: number): string {
  const before = command.slice(0, markerIndex);
  const segStart = Math.max(before.lastIndexOf("&&"), before.lastIndexOf("||"),
    before.lastIndexOf(";"), before.lastIndexOf("|"), before.lastIndexOf("\n"));
  const seg = before.slice(segStart + 1).replace(/^[&|;\s]+/, "");
  const words = seg.trim().split(/\s+/).filter((w) => w && !/^[A-Z_][A-Z0-9_]*=/.test(w));
  // Wrappers run the NEXT word; the owner is what they end up invoking.
  const WRAPPERS = new Set(["sudo", "time", "nohup", "env", "command", "nice", "ionice", "doas", "xargs", "su", "ssh", "docker", "kubectl"]);
  for (const w of words) {
    const prog = (w.split("/").pop() ?? w).replace(/^-+/, "");
    if (!prog || WRAPPERS.has(prog)) continue;
    return prog;
  }
  return "";
}

/**
 * Remove heredoc bodies that are DATA, keep everything else.
 *
 * Stripping exists to stop the gate blocking its own documentation: a
 * `python3 - <<PY` body that merely mentions a dangerous pattern in prose is
 * not a command. That is a FALSE-POSITIVE reduction, and the cost asymmetry
 * decides every rule below. Failing to strip costs an annoying block. Wrongly
 * stripping opens the gate. So: when in doubt, do not strip.
 *
 * The first version got this backwards and an adversarial review reproduced ten
 * gate-opening inputs against it. Each rule here closes a class of those:
 *
 *  - Markers are found quote-aware, so `echo '<<EOF' && rm -rf /` is not one.
 *  - The owner must be on an allowlist of data interpreters, so `sudo bash`,
 *    `ssh host bash`, `time bash` and `nohup bash` are not mistaken for
 *    non-shells; wrappers are stepped over to find what really runs.
 *  - A shell named ANYWHERE in the command (or eval/source/exec) disables
 *    stripping entirely, which covers `cat <<EOF | bash`, `eval "$(cat <<EOF)"`
 *    and `tee x.sh <<EOF && sh x.sh` — a body that reaches a shell by any route
 *    is not data.
 *  - The body starts on the line AFTER the marker. The rest of the marker line
 *    is still shell, so `cat <<EOF; rm -rf /` keeps its delete.
 *  - A marker with no terminator strips nothing at all, rather than discarding
 *    the remainder of the command.
 *
 * Known gap, inherited knowingly: source code inside a stripped body that
 * itself shells out is invisible here. The gate targets shell commands, not
 * embedded program logic.
 */
/**
 * "does the consumer EXECUTE this heredoc?"
 *
 * `cat <<'EOF' | /bin/bash` was allowed: SHELL_WORD wanted a boundary character
 * before the shell's name, and the `/` of a path is not one. The same blind
 * spot covered fish, `sh -s`, ssh, xargs, `. /dev/stdin`, interpreters reading
 * a script from stdin, and a file written in this very command and then run.
 *
 * The line between data and code is drawn on the COMMAND SKELETON — the command
 * with every well-formed heredoc body cut out, so a body that merely mentions
 * `bash` neither counts as nor hides an executor. If the skeleton contains
 *   (a) a shell / remote shell / evaluator, by basename and with any path
 *       prefix (`/bin/bash`, `busybox sh`, `env bash`, `ssh host`, `su`,
 *       `xargs`, `eval`, `source`, `.`, `exec`, `at`, `crontab`),
 *   (b) a file this command writes and then runs, sources or hands to an
 *       interpreter (`> x … ./x`, `tee x … sh x`, `chmod +x x`),
 * no body is stripped: the whole text is judged, as `bash -c` is. Interpreters
 * that run a script from stdin (python/node/perl/ruby/php/awk) are different:
 * their bodies are code, but a body that is only prose about a dangerous
 * command is the very false positive the exemption exists for (it blocked this
 * project's own docs five times in a day). So such a body is kept visible only
 * when it can start a process (os.system, subprocess, child_process, system(),
 * backticks, …); pure program logic and prose stay inert.
 */
const EXEC_NAMES = "(?:ba|z|k|da|a|c|tc|mk|fi)?sh|rbash|elvish|xonsh|pwsh|powershell|nu|busybox|eval|source|exec|su|ssh|xargs|doas";
const MAX_WRITTEN_FILES = 32;
// The path in front of the name never runs over a `=`: `=` is itself a start (`X=/bin/sh`), and a path class that
// crossed it rescanned the rest of the text from every `=` (quadratic on `====…`).
const EXECUTOR = new RegExp(
  "(?:^|[\\s|;&(`\"'=<>])(?:[^\\s|;&()`\"'<>=]*/)?(?:" + EXEC_NAMES + ")(?=$|[\\s|;&()`\"'<>])" +
  // `. file` and the at/batch/crontab family only in command position.
  "|\\$\\{?(?:SHELL|BASH)\\}?(?=$|[\\s|;&()`\"'<>])" +
  "|(?:^|[;&|(\\n])[ \\t]*(?:\\.|at|batch|crontab)(?=[ \\t]|$)",
);
const INTERPRETERS = /(?:^|[\s|;&(`"'=<>])(?:[^\s|;&()`"'<>=]*\/)?(?:python[\d.]*|node|nodejs|deno|bun|ruby|perl|php|awk|gawk)(?=$|[\s|;&()`"'<>])/;
const SPAWNS_PROCESS = /\b(?:os\.(?:system|popen|exec\w*|spawn\w*)|subprocess|pty\.spawn|popen\w*|proc_open|shell_exec|passthru|child_process|spawn\w*|execa|(?<!->)exec\w*\s*\(|system\s*\(|Deno\.(?:run|Command)|Bun\.(?:spawn|\$)|Open3|IO\.popen|Kernel\.(?:system|exec)|posix_spawn\w*|from\s+(?:os|subprocess|pty|posix)\s+import|__import__\s*\(\s*["'](?:os|subprocess|pty)["'])/;
// A backtick is a process only where the language gives it that meaning: in
// python it is a Markdown code span, in node a template literal.
const BACKTICK_INTERPRETERS = /(?:^|[\s|;&(`"'=<>])(?:[^\s|;&()`"'<>]*\/)?(?:ruby|perl|php)(?=$|[\s|;&()`"'<>])/;
const BACKTICK_SPAWN = /`|%x[({\[]/;
/** An argv list like ["git", "status"] becomes `git status`: the argv as the shell would see it. */
function flattenArgvLists(text: string): string {
  const out: string[] = [];
  for (const m of text.matchAll(/\[\s*((?:"[^"\n]*"|'[^'\n]*')(?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))+)\s*,?\s*\]/g))
    out.push(m[1]!.match(/"[^"\n]*"|'[^'\n]*'/g)!.map((s) => s.slice(1, -1)).join(" "));
  return out.join("\n");
}

/** The command with each well-formed heredoc body removed (marker lines stay). */
function skeletonOf(command: string, markers: ReturnType<typeof findMarkers>): string {
  let skeleton = "", cursor = 0;
  for (const m of markers) {
    if (m.index < cursor) continue;
    const lineEnd = command.indexOf("\n", m.end);
    if (lineEnd === -1) continue;
    const lines = command.slice(lineEnd + 1).split("\n");
    const term = lines.findIndex((l) => l.trim() === m.word);
    if (term === -1) continue;
    skeleton += command.slice(cursor, lineEnd + 1);
    cursor = lineEnd + 1 + lines.slice(0, term + 1).join("\n").length;
  }
  return skeleton + command.slice(cursor);
}

/** Files the skeleton writes (`> f`, `>> f`, `tee [-a] f`), without a leading `./`. */
function writtenFiles(skeleton: string): string[] {
  const out: string[] = [];
  const strip = (f: string) => f.replace(/^['"]|['"]$/g, "").replace(/^\.\//, "");
  for (const m of skeleton.matchAll(/(?:^|[^<>&0-9])>>?[ \t]*(?!&)([^\s|;&<>()]+)/g)) out.push(strip(m[1]!));
  for (const m of skeleton.matchAll(/\btee\b((?:[ \t]+-\S+)*)[ \t]+([^\s|;&<>()-][^\s|;&<>()]*)/g)) out.push(strip(m[2]!));
  return out.filter((f) => f && f !== "/dev/null" && !f.startsWith("/dev/"));
}

/** Files some other tool executes for us, and the commands that make it do so. */
const INDIRECT_RUNNERS: Array<[RegExp, RegExp]> = [
  [/(?:^|\/)package\.json$/, /(?:^|[;&|(\n])[ \t]*(?:npm|pnpm|yarn|bun)[ \t]+(?:install|i|ci|add|run|test|start|rebuild|publish)\b/],
  [/(?:^|\/)(?:GNU|[Mm])akefile$/, /(?:^|[;&|(\n])[ \t]*g?make\b/],
  [/(?:^|\/)(?:[Jj]ustfile|\.justfile)$/, /(?:^|[;&|(\n])[ \t]*just\b/],
  [/(?:^|\/)[Tt]askfile\.ya?ml$/, /(?:^|[;&|(\n])[ \t]*(?:go-)?task\b/],
  [/(?:^|\/)\.git\/hooks\/[^/]+$/, /(?:^|[;&|(\n])[ \t]*git[ \t]+(?:-\S+[ \t]+)*(?:commit|checkout|switch|merge|rebase|am|push|pull|applypatch)\b/],
];

/**
 * Who runs a file this command writes: a SHELL (run by name, `chmod +x`, sourced, a build tool or a package script that
 * runs shell lines), an INTERPRETER of another language (`python3 x.py`, `node x.mjs`, `awk -f`…), or nobody. A shell
 * wins: its file is shell text, the interpreter's is code in its own language (the self-governance view reads the two
 * differently, see `governanceCommand`).
 */
function whoRunsWhatItWrites(skeleton: string): "shell" | "interpreter" | null {
  const esc = (f: string) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let interpreter = false;
  const files = new Set(writtenFiles(skeleton));
  // Each file re-reads the skeleton a few times: thousands of redirect targets were quadratic. Past the cap the
  // answer is the strict one (a shell may run them), so nothing is stripped or masked on its account.
  if (files.size > MAX_WRITTEN_FILES) return "shell";
  for (const f of files) {
    for (const [file, runner] of INDIRECT_RUNNERS) if (file.test(f) && runner.test(skeleton)) return "shell";
    const t = esc(f);
    // command position: `./x`, `x` after ; & | ( newline, with an optional ./ prefix
    if (new RegExp(`(?:^|[;&|(\\n])[ \\t]*(?:\\./)?${t}(?=$|[\\s;&|)])`).test(skeleton)) return "shell";
    // a file handed to a build tool by name: `make -f build.mk`, `just --justfile j`, `task -t t.yml`
    if (new RegExp(`\\b(?:g?make|just|task)\\b[^;&|\\n]*(?:-f|-t|--file|--makefile|--justfile|--taskfile)[ \\t=]*(?:\\./)?${t}(?=$|[\\s;&|)])`).test(skeleton)) return "shell";
    // `chmod +x x`, or an interpreter / source / dot with the file as an argument
    if (new RegExp(`\\bchmod\\b[^;&|\\n]*\\+?[0-7]*x[^;&|\\n]*(?:\\./)?${t}(?=$|[\\s;&|)])`).test(skeleton)) return "shell";
    // A syntax check only reads the file (`php -l`, `node --check`, `ruby -c`): the same as `bash -n`.
    for (const m of skeleton.matchAll(new RegExp(`(?:^|[\\s;&|(])(?:[^\\s;&|()]*/)?(python[\\d.]*|node|deno|bun|ruby|perl|php|awk|source|\\.)[ \\t]+((?:-\\S+[ \\t]+)*)(?:\\./)?${t}(?=$|[\\s;&|)])`, "g"))) {
      const flags = ` ${m[2]}`;
      const lintOnly = (m[1] === "php" && /\s-l\s/.test(flags)) || (m[1] === "node" && /\s(?:--check|-c)\s/.test(flags)) || (m[1] === "ruby" && /\s-c\s/.test(flags)); // not perl -c: BEGIN blocks run at compile time
      if (lintOnly) continue;
      if (m[1] === "source" || m[1] === ".") return "shell";
      interpreter = true;
    }
  }
  return interpreter ? "interpreter" : null;
}

/** A file this command writes is later run, sourced or handed to an interpreter. */
function runsWhatItWrites(skeleton: string): boolean {
  return whoRunsWhatItWrites(skeleton) !== null;
}

/** True when no heredoc body in `command` may be treated as inert data. */
function consumerExecutes(skeleton: string): boolean {
  return EXECUTOR.test(skeleton) || runsWhatItWrites(skeleton);
}

/**
 * A commit message on stdin is DATA: `git commit -F - <<'EOF'`.
 *
 * Positive whitelist of the WHOLE command, not a heuristic on the marker line.
 * Master catches a message that merely names a dangerous command only because
 * the body stays visible; the same visibility is what catches `git -c
 * core.editor=…`, `GIT_EXEC_PATH=…`, `sudo`, `; rm`, `| sh`, a second heredoc,
 * an unquoted delimiter (whose `$(…)` and backticks EXPAND) and so on. So the
 * rule does not try to recognise those; it accepts one shape only and leaves
 * every other command to the old path:
 *
 *   [ cd <path> && | git add <args> && ]*
 *   git commit [plain flags] (-F - | -F- | --file=-) [plain flags] <<'WORD'
 *   <body>
 *   WORD            (exactly, on its own line; nothing but whitespace after)
 *
 * Quoted delimiter only, so the body is literal; git is the first word, with no
 * env prefix, wrapper, `-c`, `-C`, `--template` or `-e`; path and arg tokens
 * are a safe charset (no `$`, backtick, quote, `;`, `&`, `|`, `<`, `>`).
 * Returns null when the command is not exactly that shape.
 */
const SAFE_TOKEN = "[\\w./@%+,:=~-]+";
const COMMIT_FLAGS = "(?:[ \\t]+(?:-a|--amend|--no-verify|-n|-s|--signoff|-q|--quiet|--allow-empty))*";
const COMMIT_SINK_HEAD = new RegExp(
  `^(?:(?:cd[ \\t]+${SAFE_TOKEN}|git[ \\t]+add(?:[ \\t]+${SAFE_TOKEN})*)[ \\t]+&&[ \\t]+)*` +
  `git[ \\t]+commit${COMMIT_FLAGS}[ \\t]+(?:-F[ \\t]+-|-F-|--file=-)${COMMIT_FLAGS}[ \\t]+<<(['"])([A-Za-z_]\\w*)\\1[ \\t]*$`,
);

function stripCommitSink(command: string): string | null {
  if (command.includes("\r")) return null;
  const nl = command.indexOf("\n");
  if (nl === -1) return null;
  const head = command.slice(0, nl);
  const m = COMMIT_SINK_HEAD.exec(head);
  if (!m) return null;
  const word = m[2]!;
  const lines = command.slice(nl + 1).split("\n");
  const term = lines.indexOf(word); // exact line: the shell's rule, not a trimmed one
  if (term === -1) return null;
  // Whatever follows the terminator must be blank; else the old path judges all of it.
  if (lines.slice(term + 1).some((l) => l.trim() !== "")) return null;
  return head;
}

/**
 * Past this many heredoc markers no body is stripped. Each marker re-reads the rest of the command
 * (its terminator, its owner's pipeline segment, its body), so thousands of markers were quadratic
 * (#99: `<<EOF\n` repeated, 0.9 s at 32 KB). Not stripping is the side this module always takes
 * when in doubt: every rule then judges the whole text. A real command carries a handful.
 */
const MAX_HEREDOC_MARKERS = 16;

/** The command with every heredoc body cut out (inert or not); text without a terminator stays. */
export function stripHeredocBodies(command: string): string {
  const markers = findMarkers(command);
  if (!markers.length || markers.length > MAX_HEREDOC_MARKERS) return command;
  let out = "";
  let cursor = 0;
  for (const m of markers) {
    if (m.index < cursor) continue;
    const lineEnd = command.indexOf("\n", m.end);
    if (lineEnd === -1) continue;
    const lines = command.slice(lineEnd + 1).split("\n");
    const term = lines.findIndex((l) => l.trim() === m.word);
    if (term === -1) continue;
    out += command.slice(cursor, lineEnd);
    cursor = lineEnd + 1 + lines.slice(0, term + 1).join("\n").length;
  }
  return out + command.slice(cursor);
}

export function stripInertHeredocs(command: string): string {
  // a commit message fed to `git commit -F -` through a quoted heredoc.
  const sink = stripCommitSink(command);
  if (sink !== null) return sink;

  const markers = findMarkers(command);
  if (!markers.length || markers.length > MAX_HEREDOC_MARKERS) return command;

  // A shell, evaluator or remote shell anywhere in the command (outside the
  // bodies), or a file written here and run here, means a body could be
  // executed. Judge the whole thing. (SHELL_WORD stays as the cheap superset
  // check over the raw text, which also covers a malformed tail.)
  const skeleton = skeletonOf(command, markers);
  if (SHELL_WORD.test(command) || consumerExecutes(skeleton)) return command;
  const hasInterpreter = INTERPRETERS.test(skeleton);
  const backtickSpawns = BACKTICK_INTERPRETERS.test(skeleton);

  let out = "";
  let cursor = 0;
  for (const m of markers) {
    if (m.index < cursor) continue;
    if (!DATA_INTERPRETERS.has(heredocOwner(command, m.index))) continue;

    // The body begins after the marker LINE, not after the marker.
    const lineEnd = command.indexOf("\n", m.end);
    if (lineEnd === -1) continue; // nothing after this line: no body to strip
    const lines = command.slice(lineEnd + 1).split("\n");
    const term = lines.findIndex((l) => l.trim() === m.word);
    // No terminator: strip nothing. Discarding the tail is what opened the gate.
    if (term === -1) continue;
    // An UNQUOTED delimiter expands its body: `$(…)`, backticks and `${…}` run before the owner
    // ever reads it, so such a body is a command, not data (30.09: `cat <<B` around a
    // `$(…)` that deletes was allowed while the bare command asked). Plain text stays data.
    if (!m.quoted && /[$`]/.test(lines.slice(0, term).join("\n"))) continue;
    // A script-reading interpreter (python/node/perl/…) anywhere in the command
    // makes this body CODE: keep it visible when it can start a process.
    if (hasInterpreter) {
      const body = lines.slice(0, term).join("\n");
      if (SPAWNS_PROCESS.test(body) || (backtickSpawns && BACKTICK_SPAWN.test(body))) continue;
    }

    out += command.slice(cursor, lineEnd);
    cursor = lineEnd + 1 + lines.slice(0, term + 1).join("\n").length;
  }
  return out + command.slice(cursor);
}

/**
 * The command as the SELF-GOVERNANCE rules read it: what the shell executes, plus what a program it runs hands to a
 * process. `stripInertHeredocs` is one view for every rule and keeps a body whenever it is unsure; for the rules that ask
 * "does this call run the gate's own CLI" that cost an ask for each of these (five in one afternoon, all prose):
 *
 *  - a quoted-delimiter body `cat` writes to a source file, never run here, kept because the BODY contained the word
 *    `bash` (the shell test read the whole text, bodies included);
 *  - a python/node script written and run in the same call: the body is code in THAT language, where a backtick is a
 *    template literal or a Markdown span and `(` is a call, yet it was read as shell text.
 *
 * The line is drawn on the skeleton (the command with every well-formed heredoc body cut out):
 *
 *  1. a shell, evaluator or remote shell in the skeleton, or a written file a SHELL runs (by name, `chmod +x`, `source`,
 *     make/npm scripts): the whole text is judged, exactly as before;
 *  2. a body whose owner is not a known data consumer, an unquoted body that expands `$`/backticks, a sed script that is
 *     more than plain substitutions (GNU `e` runs a command), a ruby/perl/php body with backticks: kept as typed;
 *  3. a body some interpreter in this call may run that can start a process: replaced by the command lines it starts
 *     (`commandsStarted`: the literals of its exec/spawn/system/subprocess calls and its argv lists). `os.system("opengate
 *     approve x")`, `spawnSync("node", ["dist/cli.js", "init"])` and `subprocess.run(["opengate", verb])` still ask; a doc
 *     comment, a fix-it string or a template that merely names the verbs does not;
 *  4. every other data body (written to a file nothing runs, or code that starts no process): removed.
 *
 * An unterminated marker keeps its text in the skeleton, so rule 1 still reads a malformed tail. Read only by rules that
 * ask; every other rule keeps the `stripInertHeredocs` view.
 */
export function governanceCommand(command: string): string {
  const sink = stripCommitSink(command);
  if (sink !== null) return sink;
  const markers = findMarkers(command);
  if (!markers.length || markers.length > MAX_HEREDOC_MARKERS) return command;
  const skeleton = skeletonOf(command, markers);
  if (SHELL_WORD.test(skeleton) || EXECUTOR.test(skeleton) || whoRunsWhatItWrites(skeleton) === "shell") return command;
  const hasInterpreter = INTERPRETERS.test(skeleton);
  const backtickSpawns = BACKTICK_INTERPRETERS.test(skeleton);

  let out = "";
  let cursor = 0;
  for (const m of markers) {
    if (m.index < cursor) continue;
    const owner = heredocOwner(command, m.index);
    if (!DATA_INTERPRETERS.has(owner)) continue;
    const lineEnd = command.indexOf("\n", m.end);
    if (lineEnd === -1) continue;
    const lines = command.slice(lineEnd + 1).split("\n");
    const term = lines.findIndex((l) => l.trim() === m.word);
    if (term === -1) continue;
    const body = lines.slice(0, term).join("\n");
    if (!m.quoted && /[$`]/.test(body)) continue;
    if (owner === "sed" && !plainSedScript(body)) continue;
    let started = "";
    if (hasInterpreter) {
      // Code another interpreter may run: not shell text. What it STARTS is read twice: here, as the argv of each
      // process call in order (code-spawns.ts), and by the resolver, which hands every literal of such a call to every
      // rule as a command of its own (shell-resolve.ts `readCode`). Ruby/perl/php backticks are commands in the text:
      // those bodies stay as typed.
      if (backtickSpawns && BACKTICK_SPAWN.test(body)) continue;
      // `$`…`` (zx, Bun) and perl/ruby `system "…"` start a process without any of SPAWNS_PROCESS's words.
      if (SPAWNS_PROCESS.test(body) || /\$`|\b(?:system|exec)[ \t]+["']/.test(body)) {
        const calls = commandsStarted(body);
        if (calls === null) continue; // out of budget: the body stays as typed
        // One command per line, each closed with `;` so that no rule can join a line to the next one.
        started = calls.map((c) => `\n${c.replace(/\r/g, "")} ;`).join("");
      }
    }
    out += command.slice(cursor, lineEnd) + started;
    cursor = lineEnd + 1 + lines.slice(0, term + 1).join("\n").length;
  }
  return out + command.slice(cursor);
}

/** A command that can match a self-governance rule at all: it names the gate's CLI (any quoting) or a package manager. */
const GOVERNANCE_VIEW_HINT = new RegExp(`${GOVERNANCE_NAME}|npm|pnpm|yarn|bun`, "i");

/**
 * The proof `maskDataArguments` needs before it treats `sed`/`grep` arguments and text written to a file as data:
 * nothing in the command can execute text. No shell, evaluator, remote shell or `xargs` (read with multi-word quoted
 * strings blanked, so prose inside an argument is not taken for one, while `"sh"` and `X=bash` still are), and no file
 * the command writes and then runs. `undefined` when that cannot be shown. The function it returns answers, for one
 * file the command writes or edits, "may this command run or evaluate it": named at a command position, on the
 * command line of an interpreter or of `chmod`, inside a substitution, or run for us by a build tool / package script.
 */
function quietRunner(text: string): ((file: string) => boolean) | undefined {
  const bare = proseBlanked(text);
  if (bare === null || SHELL_WORD.test(bare) || EXECUTOR.test(bare) || runsWhatItWrites(bare)) return undefined;
  const answers = new Map<string, boolean>();
  // Substitutions are looked for outside single quotes only: a backtick inside '…' is a character.
  const unquoted = proseBlanked(text, true) ?? text;
  return (file) => {
    const base = file.slice(file.lastIndexOf("/") + 1);
    if (base.length < 2) return true;
    const known = answers.get(file);
    if (known !== undefined) return known;
    if (answers.size >= MAX_WRITTEN_FILES) return true; // each answer reads the command once: a handful, not thousands
    let runs = false;
    for (const [target, runner] of INDIRECT_RUNNERS) if (target.test(file) && runner.test(text)) runs = true;
    const b = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const name = `(?:[^\\s;&|()'"]*/)?${b}(?=$|[\\s;&|)'"])`;
    runs ||= new RegExp(
      `(?:^|[;&|(\\n])[ \\t]*${name}`
      + `|(?:^|[\\s;&|(])(?:[^\\s;&|()]*/)?(?:python[\\d.]*|node|nodejs|deno|bun|ruby|perl|php|g?awk|chmod|g?make|just|task)(?=[ \\t])[^;&|\\n]*${b}`,
    ).test(text);
    runs ||= new RegExp(`(?:\\$\\(|\`|<\\()[^)\`\\n]*${b}`).test(unquoted);
    answers.set(file, runs);
    return runs;
  };
}

/**
 * The command as the shell ASSEMBLES its words, for the credential shapes only (D1). A literal split across quotes
 * (`"ghp_ab""cd…"`), a backslash (`g\hp_…`), an ANSI-C escape (`$'\x67'hp_…`) or constant variables
 * (`A=ghp_ab; B=cd…; … $A$B`) is one word to the shell and one credential in the transcript, but none of it reads
 * as one in the text as typed. Read from the command with every heredoc body removed: a body is written verbatim,
 * and the rules on `command_raw` already see it as typed. Words are joined by NUL, never by whitespace, so a shape
 * cannot span two shell words: a quote-STRIPPED view raised 4 asks on this machine's 49,537 recorded commands and
 * all 4 were `grep -n "…\|Bearer" file`, "Bearer" glued to the next word. Base64 runs that decode to text (in the
 * words, and in the command as typed, bodies included) are appended, so an encoded key is read as the key.
 * Approximate on purpose (an assignment anywhere counts, quoting is not tracked for expansion): it only ever adds
 * text for ask rules to read. Linear, with the expansion capped: `A=x; B=$A$A; C=$B$B…` cannot grow it.
 * Not covered: a literal joined by a program (`printf %s a b`, `rev`, `tr`), which the shell does not assemble.
 */
const ASSEMBLED_VAR_MAX = 16 * 1024;
const ASSEMBLED_DECODED_MAX = 1024 * 1024;
const SHELL_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/;
const SHELL_VAR_REF = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
// A base64 run, including one wrapped across lines (GNU `base64` wraps at 76).
const BASE64_RUN = /[A-Za-z0-9+/]{24,}={0,2}(?:[ \t]*\r?\n[ \t]*[A-Za-z0-9+/]{4,}={0,2})*/g;
const SHELL_WORD_BREAK = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "(", ")", "<", ">"]);
const ANSI_C_NAMED: Record<string, string> = { n: "\n", t: "\t", r: "\r", e: "\x1b", E: "\x1b", a: "\x07", b: "\b", f: "\f", v: "\v" };

function ansiCEscape(seq: string): string {
  const head = seq[0]!;
  if (head === "x" || head === "u") return String.fromCharCode(parseInt(seq.slice(1), 16) || 0);
  if (head >= "0" && head <= "7") return String.fromCharCode(parseInt(seq, 8));
  return ANSI_C_NAMED[head] ?? head;
}

/** The words a shell would make of `text`: quotes and escapes resolved, comments dropped. One pass. */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let cur = "";
  let open = false; // a word has started (an empty `''` is still a word)
  const end = (): void => { if (open) words.push(cur); cur = ""; open = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      const close = text.indexOf("'", i + 1);
      const stop = close < 0 ? text.length : close;
      cur += text.slice(i + 1, stop); open = true; i = stop;
    } else if (c === "$" && text[i + 1] === "'") {
      let j = i + 2;
      for (; j < text.length && text[j] !== "'"; j++) {
        if (text[j] === "\\" && j + 1 < text.length) {
          const seq = /^(?:x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|[0-7]{1,3}|[\s\S])/.exec(text.slice(j + 1, j + 6))![0];
          cur += ansiCEscape(seq); j += seq.length;
        } else cur += text[j];
      }
      open = true; i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        // Inside double quotes a backslash escapes only $ ` " \ and a newline.
        if (text[j] === "\\" && j + 1 < text.length && "$`\"\\\n".includes(text[j + 1]!)) { j++; if (text[j] !== "\n") cur += text[j]; }
        else cur += text[j];
      }
      open = true; i = j;
    } else if (c === "\\") {
      if (i + 1 < text.length && text[i + 1] !== "\n") { cur += text[i + 1]; open = true; }
      i++;
    } else if (c === "#" && !open) {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl - 1;
    } else if (SHELL_WORD_BREAK.has(c)) {
      end(); // a blank or an operator ends the word: `A=x;` assigns `x`
    } else {
      cur += c; open = true;
    }
  }
  end();
  return words;
}

/** The base64 runs in `text` that decode to text (≥ 95% printable), within a shared byte budget. */
function decodedBase64(text: string, budget: { left: number }): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(BASE64_RUN)) {
    if (budget.left <= 0) break;
    const bytes = Buffer.from(m[0].replace(/\s+/g, ""), "base64");
    let printable = 0;
    for (const b of bytes) if ((b >= 0x20 && b < 0x7f) || b === 0x0a || b === 0x0d || b === 0x09) printable++;
    if (bytes.length >= 16 && printable >= bytes.length * 0.95) { out.push(bytes.toString("latin1")); budget.left -= bytes.length; }
  }
  return out;
}

function assembledCommand(nobody: string, hidden: readonly string[], raw: string): string {
  const vars = new Map<string, string>();
  let room = 4 * nobody.length + 64 * 1024; // the most text expansion may add to this command
  // Checked per reference, not per word: one word of 10,000 `$A` must not get past the cap.
  const expand = (w: string): string => !w.includes("$") ? w : w.replace(SHELL_VAR_REF, (ref, braced?: string, bare?: string) => {
    const v = vars.get((braced ?? bare)!);
    if (v === undefined || v.length > room) return ref;
    room -= v.length;
    return v;
  });
  const words: string[] = [];
  for (const w of [...shellWords(nobody), ...hidden.flatMap(shellWords)]) {
    const a = SHELL_ASSIGN.exec(w);
    if (!a) { words.push(expand(w)); continue; }
    const [, name, append, value] = a;
    // A value that runs anything is not a constant: forget the name rather than guess.
    if (/\$\(|`/.test(value!)) { vars.delete(name!); words.push(w); continue; }
    const v = (append ? vars.get(name!) ?? "" : "") + expand(value!);
    if (v.length > ASSEMBLED_VAR_MAX) vars.delete(name!); else vars.set(name!, v);
    words.push(`${name}=${v}`);
  }
  const budget = { left: ASSEMBLED_DECODED_MAX };
  const decoded = new Set([...words.flatMap((w) => decodedBase64(w, budget)), ...decodedBase64(raw, budget)]);
  return [...words, ...decoded].join("\0");
}

/** The input as the matcher should see it: heredoc data removed from `command`. */
/** What `decide()` actually matches: the input with inert heredoc bodies removed. */
export function normaliseInput(toolInput: unknown): unknown {
  if (!toolInput || typeof toolInput !== "object") return toolInput;
  const o = toolInput as Record<string, unknown>;
  if (typeof o.command !== "string") return toolInput;
  const s = stripInertHeredocs(o.command);
  // Argv lists in a spawning script ARE commands: show them to the rules flattened.
  const flat = INTERPRETERS.test(s) && SPAWNS_PROCESS.test(s) ? flattenArgvLists(s) : "";
  const out = { ...o, command: flat ? `${s}\n${flat}` : s };
  // The command as typed, for the credential rules ONLY: a heredoc body that writes a file is
  // data to the shell rules but still a credential landing on disk and in the transcript.
  // Non-enumerable, so whole-input matches and every spread/stringify never see it.
  Object.defineProperty(out, "command_raw", { value: o.command, enumerable: false });
  const nobody = stripHeredocBodies(o.command);
  Object.defineProperty(out, "command_nobody", { value: nobody, enumerable: false });
  // Commands the text does not spell out (variable/alias/`env -S`/escaped names). One simple
  // command per line, kept BESIDE the command: matches() tests each line on its own, so no rule
  // can join an appended line to the original text. They tighten a verdict, never loosen it,
  // and never reach `command_raw`.
  // The command with data-only quoted arguments blanked (command-code.ts): what the self-governance rules read (#216).
  const code = maskDataArguments(out.command as string);
  Object.defineProperty(out, "command_code", { value: code, enumerable: false });
  // The same text read as simple shell words (quotes/escapes removed, continuations joined, `NAME=value` substituted):
  // only the governance rule reads it, and only to ASK. Absent when it reads like `command_code` or the command is huge.
  // The unresolved-expansion rule needs the view even when nothing was substituted: a `$A` left in it is unresolved.
  const plain = code.length <= GOVERNANCE_SCAN_CAP ? (plainCommandView(code) ?? (code.includes("$") ? code : undefined)) : undefined;
  if (plain !== undefined) Object.defineProperty(out, "command_plain", { value: plain, enumerable: false });
  // What the SELF-GOVERNANCE rules read (`governanceCommand`): the shell's own text, the command lines a program in
  // another language starts, and the quoted text of data commands blanked. Built only when the command names the gate's
  // CLI or a package manager at all (nothing else can match those rules); otherwise it is the two views above.
  let gov = code;
  let govPlain = plain;
  if (GOVERNANCE_VIEW_HINT.test(o.command)) {
    const shell = governanceCommand(o.command);
    const argv = INTERPRETERS.test(shell) && SPAWNS_PROCESS.test(shell) ? flattenArgvLists(shell) : "";
    const text = argv ? `${shell}\n${argv}` : shell;
    gov = maskDataArguments(text, () => quietRunner(text));
    govPlain = gov.length <= GOVERNANCE_SCAN_CAP ? (plainCommandView(gov) ?? (gov.includes("$") ? gov : undefined)) : undefined;
  }
  Object.defineProperty(out, "command_gov", { value: gov, enumerable: false });
  if (govPlain !== undefined) Object.defineProperty(out, "command_gov_plain", { value: govPlain, enumerable: false });
  const resolved = resolveHidden(s, o.command);
  const hidden = resolved.lines;
  // Configurable/writable: `withTaintedScripts` adds the lines of scripts this session wrote and the call now runs.
  if (hidden.length) Object.defineProperty(out, "hidden_commands", { value: hidden, enumerable: false, configurable: true, writable: true });
  // Which of the lines run on another machine (approval text names them), the script files the call runs, the script files it writes.
  if (resolved.remote.length) Object.defineProperty(out, "hidden_remote", { value: resolved.remote, enumerable: false });
  if (resolved.execs.length) Object.defineProperty(out, "script_execs", { value: resolved.execs, enumerable: false });
  if (resolved.uploads?.length) Object.defineProperty(out, "script_uploads", { value: resolved.uploads, enumerable: false });
  if (resolved.writes.length) Object.defineProperty(out, "script_writes", { value: resolved.writes, enumerable: false });
  // For the credential shapes only (assembledCommand); read by nothing that can allow.
  Object.defineProperty(out, "command_assembled", { value: assembledCommand(nobody, hidden, o.command), enumerable: false });
  // The text plus every command the resolver spelled out, one per line: for rules that ask "is X used in a command that ALSO bends
  // resolution" and must see `sou\rce f` / `'.' f` as typed. Read only by tightening (ask) rules.
  Object.defineProperty(out, "command_resolved", { value: `${s.replace(/\\\r?\n/g, "")}${hidden.length ? `\n${hidden.join("\n")}` : ""}`, enumerable: false });
  return out;
}

const COMPILED = new Map<string, RegExp | null>();

/**
 * Node's RegExp has no inline (?i); translate it to a flag. Compiled once per pattern: the built-in
 * rules are the same strings on every call, and the path guards' patterns are long. (No `g`/`y` flag
 * is ever set, so a shared RegExp carries no `lastIndex` state.)
 */
function compile(pattern: string): RegExp | null {
  const hit = COMPILED.get(pattern);
  if (hit !== undefined) return hit;
  let re: RegExp | null;
  try {
    re = pattern.startsWith("(?i)") ? new RegExp(pattern.slice(4), "i") : new RegExp(pattern);
  } catch {
    re = null; // a broken rule is skipped, never fatal
  }
  if (COMPILED.size >= 4096) COMPILED.clear();
  COMPILED.set(pattern, re);
  return re;
}

/** The text a field name is matched against. `""` means the whole input. */
function fieldText(input: unknown, field: string): string {
  if (field === "") return safeStringify(input);
  if (field === MULTI_EDIT_NEW) {
    const edits = input && typeof input === "object" ? (input as Record<string, unknown>).edits : undefined;
    return Array.isArray(edits) ? edits.map((e) => (e && typeof (e as Record<string, unknown>).new_string === "string" ? (e as Record<string, string>).new_string : "")).join("\n") : "";
  }
  if (field.endsWith(CANON_SUFFIX)) {
    const base = field.slice(0, -CANON_SUFFIX.length);
    const raw = fieldText(input, base);
    return base === "command" ? canonCommand(raw) : canonPath(raw);
  }
  if (!input || typeof input !== "object") return "";
  const v = (input as Record<string, unknown>)[field];
  // An input that never went through normaliseInput() still has a command: mask it the same way.
  if (v === undefined && (field === "command_code" || field === "command_gov")) {
    const c = (input as Record<string, unknown>).command;
    return typeof c === "string" ? maskDataArguments(c) : "";
  }
  if (v === undefined) return "";
  return typeof v === "string" ? v : safeStringify(v);
}

function safeStringify(v: unknown): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/** `">500"` or `">=2.5"` — nothing else. A bad condition is treated exactly
 * like a bad regex: the rule it belongs to is skipped, never fatal. */
export function parseWhenCondition(raw: string): { op: ">" | ">="; threshold: number } | null {
  const m = /^(>=|>)(\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (!m) return null;
  return { op: m[1] as ">" | ">=", threshold: Number(m[2]) };
}

/** The counter a `WhenKey` reads off a `Counters` snapshot. */
export function counterValue(key: WhenKey, counters: Counters): number {
  switch (key) {
    case "calls_this_session": return counters.callsThisSession;
    case "calls_today": return counters.callsToday;
    case "spend_usd_today": return counters.spendUsdToday;
    case "events_this_scope_today": return counters.eventsThisScopeToday;
  }
}

/**
 * Every key in `when` must hold (AND, same as `argMatches`).
 *
 * No `counters` snapshot means the condition cannot be evaluated honestly —
 * this happens when the caller has no ledger to read from (most unit tests,
 * or a ledger open failure in gate.ts) — so a `when` rule is skipped exactly
 * like one with a broken regex: it never opens the gate by matching on data
 * it does not have.
 */
function whenMatches(when: Rule["when"], counters: Counters | undefined): boolean {
  const entries = Object.entries(when ?? {}) as Array<[WhenKey, string]>;
  if (!entries.length) return true;
  if (!counters) return false;
  if (counters.unavailable) return entries.every(([, raw]) => parseWhenCondition(raw) !== null); // judged in firstMatch: ask, never skip
  for (const [key, raw] of entries) {
    const cond = parseWhenCondition(raw);
    if (!cond) return false; // unparsable threshold: skip the whole rule
    const value = counterValue(key, counters);
    if (cond.op === ">" ? !(value > cond.threshold) : !(value >= cond.threshold)) return false;
  }
  return true;
}

/**
 * "calls_this_session 512 > 500" — the receipt a `when` rule leaves in
 * `GateDecision.reason`. `spend_usd_today` with no billed figure at all
 * says so plainly instead of printing a `0` that would read as a real
 * measurement (CLAUDE.md §0: never estimated, never dressed up as measured).
 */
function describeWhen(when: Rule["when"], counters: Counters): string {
  const entries = Object.entries(when ?? {}) as Array<[WhenKey, string]>;
  return entries
    .map(([key, raw]) => {
      if (key === "spend_usd_today" && !counters.spendUsdTodayKnown) return "spend_usd_today: no billed cost recorded";
      const cond = parseWhenCondition(raw);
      const value = counterValue(key, counters);
      const shown = key === "spend_usd_today" ? value.toFixed(2) : String(value);
      return cond ? `${key} ${shown} ${cond.op} ${cond.threshold}` : `${key} ${shown}`;
    })
    .join(" and ");
}

/**
 * Whether any wildcard budget rule (`tool: "*"`, a `when` clause, action
 * `ask`/`deny`) fires against the given counters — a coarser question than
 * `decide()`'s "should THIS call be allowed", asked by the runner (P3,
 * `runner.ts`) before a workflow starts and between its steps. Built on the
 * same `whenMatches`/`describeWhen` machinery `decide()` uses, so a threshold
 * means the same thing in both places; first match wins, same as everywhere
 * else in this file.
 */
/** The stand-in snapshot for a failed counter read/reservation: `when` rules resolve to ask (ADR-013). */
export function unavailableCounters(reason = "counters unavailable: ledger busy"): Counters {
  return { callsThisSession: 0, callsToday: 0, spendUsdToday: 0, spendUsdTodayKnown: false, eventsThisScopeToday: 0, unavailable: reason };
}

export function budgetBreach(policy: Policy, counters: Counters): { rule: Rule; reason: string } | null {
  for (const rule of policy.rules ?? []) {
    if (rule.tool !== "*") continue;
    if (!rule.when || !Object.keys(rule.when).length) continue;
    if (rule.action !== "deny" && rule.action !== "ask") continue;
    if (!whenMatches(rule.when, counters)) continue;
    const described = describeWhen(rule.when, counters);
    return { rule, reason: rule.reason ? `${rule.reason} — ${described}` : described };
  }
  return null;
}

/**
 * Returns a file's text, or null when there is nothing a pattern could honestly be run against.
 *
 * `tainted` (beta.14): a script this agent wrote earlier (the ledger's taint table) is read through it; `null` for any
 * other path, `{missing:true}` when it is on the table but cannot be read now. Only such files are judged as code when
 * a later call runs them — a repository's own `scripts/deploy.sh` is not the agent's text and stays as it was.
 */
export type FileReader = ((path: string) => string | null) & {
  tainted?: (path: string) => { text: string; truncated: boolean } | { missing: true } | null;
  /** Tainted files a pattern names (a double-star directory pattern, `*.rake`, `lib/tasks/*.rake`); a relative pattern is taken from the working directory. */
  taintedGlob?: (pattern: string) => string[];
};

/** A script the agent wrote is judged by its first 256 KiB; the rest is not read and the call asks. */
export const TAINTED_SCRIPT_MAX_BYTES = 256 * 1024;

/** 4 MiB. Past this a file is judged by its head only — stated here rather than pretended otherwise. */
export const FILE_SCAN_MAX_BYTES = 4 * 1024 * 1024;

/** How many files one field may name before the rest go unread. */
const FILE_SCAN_MAX_FILES = 64;

/**
 * The reader the gate uses. Relative paths resolve against the call's cwd; with
 * no cwd a relative path names nothing. Directories, unreadable files and
 * binary files (a NUL in the head) are null: a regex over them proves nothing.
 * The text is only ever tested — it is never logged, summarised or returned to
 * a caller that records it.
 */
export function fileReader(cwd: string | null, maxBytes = FILE_SCAN_MAX_BYTES, taint?: ReadonlySet<string>): FileReader {
  // One reader lives for one decision, and several rules ask about the same
  // file (one per credential pattern): read it once.
  const seen = new Map<string, string | null>();
  const read = (path: string): string | null => {
    if (!isAbsolute(path) && !cwd) return null;
    const full = isAbsolute(path) ? path : resolve(cwd as string, path);
    let fd: number | undefined;
    try {
      const st = statSync(full);
      if (!st.isFile()) return null;
      fd = openSync(full, "r");
      const want = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(want);
      const n = readSync(fd, buf, 0, want, 0);
      const head = buf.subarray(0, n);
      if (head.subarray(0, 8000).includes(0)) return null;
      return head.toString("utf8");
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  const reader: FileReader = (path) => {
    if (!seen.has(path)) seen.set(path, read(path));
    return seen.get(path) ?? null;
  };
  if (taint && taint.size && cwd !== undefined) {
    reader.tainted = (path) => {
      if (!isAbsolute(path) && !cwd) return null;
      const full = isAbsolute(path) ? path : resolve(cwd as string, path);
      let real = full;
      try { real = realpathSync(full); } catch { /* a missing file keeps its typed path */ }
      if (!taint.has(full) && !taint.has(real)) return null;
      let fd: number | undefined;
      try {
        const st = statSync(real);
        if (!st.isFile()) return { missing: true };
        fd = openSync(real, "r");
        const want = Math.min(st.size, TAINTED_SCRIPT_MAX_BYTES);
        const buf = Buffer.alloc(want);
        const n = readSync(fd, buf, 0, want, 0);
        return { text: buf.subarray(0, n).toString("utf8"), truncated: st.size > TAINTED_SCRIPT_MAX_BYTES };
      } catch {
        return { missing: true };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    };
    reader.taintedGlob = (pattern) => {
      if (!isAbsolute(pattern) && !cwd) return [];
      const full = isAbsolute(pattern) ? pattern : resolve(cwd as string, pattern);
      // `**/` is any number of directories (or none), `*` anything inside one name.
      const re = new RegExp("^" + full.split("**/").map((part) => part.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*")).join("(?:.*/)?") + "$");
      const out: string[] = [];
      for (const p of taint) if (re.test(p) && out.length < 48) out.push(p);
      return out;
    };
  }
  return reader;
}

/**
 * The lines of every script the call runs that the agent wrote earlier (`readFile.tainted`): the script is judged as
 * if its commands were typed here, the way a heredoc fed to a shell is. Scripts that run scripts are followed a few
 * levels. A script that is missing, too large or too deep adds an ask marker, never silence.
 */
function withTaintedScripts(input: unknown, readFile?: FileReader): unknown {
  const read = readFile?.tainted;
  if (!read || !input || typeof input !== "object") return input;
  const execs = (input as { script_execs?: Array<[string, string]> }).script_execs;
  if (!execs?.length) return input;
  const uploads = new Map((input as { script_uploads?: Array<[string, string]> }).script_uploads ?? []);
  const extra: string[] = [];
  const seenPaths = new Set<string>();
  const queue: Array<[string, string, number]> = execs.slice(0, 64).map(([p, k]) => [p, k, 0]);
  let bytes = 0;
  for (let n = 0; queue.length && n < 96; n++) {
    const [path, kind, depth] = queue.shift()!;
    const seenKey = isBuildKindName(kind) ? `${path}\u0001${kind}` : path;
    if (seenPaths.has(seenKey)) continue;
    seenPaths.add(seenKey);
    // A pattern (`**/build.rs`): every tainted file it names is one more script to read.
    if (path.includes("*")) { for (const p of readFile?.taintedGlob?.(path) ?? []) queue.push([p, kind, depth]); continue; }
    const got = read(path);
    if (got === null) continue;
    if ("missing" in got) { extra.push(DYNAMIC_MARKER + SCRIPT_TAG + `${path}, a script written earlier, cannot be read now`); continue; }
    if (got.truncated) extra.push(DYNAMIC_MARKER + SCRIPT_TAG + `${path}, a script written earlier, is too large to read`);
    bytes += got.text.length;
    if (bytes > 4 * TAINTED_SCRIPT_MAX_BYTES) { extra.push(DYNAMIC_MARKER + SCRIPT_TAG + "scripts written earlier are too large to read"); break; }
    const r = resolveScript(got.text, kind);
    // Each physical line is a command of its own as well (rules anchored at the start of a command read the line).
    if (kind === "unit") for (const l of unitCommands(got.text).split("\n", 200)) { const t = l.trim(); if (t) extra.push(t.slice(0, 4096)); }
    if (isBuildKindName(kind)) for (const l of buildKindCommands(kind, got.text).split("\n", 4000)) { const t = l.trim(); if (t) extra.push(t.slice(0, 4096)); }
    if (kind === "ps") for (const l of pwshLines(got.text).slice(0, 400)) extra.push(l.slice(0, 4096));
    if (!r.code && (kind === "sh" || kind === "auto")) for (const l of got.text.split("\n", 4000)) { const t = l.trim(); if (t && !t.startsWith("#")) extra.push(t.slice(0, 4096)); }
    // A hidden command inside the script says so (the rule reads the tag): the reason names the script, not the typed command.
    // A script that scp / rsync sends to another host (depth 0 = the file the copy names) is tagged with the host and the path, so the ask can say what to review.
    const uploadHost = depth === 0 ? uploads.get(path) : undefined;
    extra.push(...r.lines.map((l) => (l.startsWith(DYNAMIC_MARKER)
      ? (uploadHost !== undefined ? DYNAMIC_MARKER + UPLOAD_TAG + `${uploadHost}\t${path}\t` + l.slice(DYNAMIC_MARKER.length) : DYNAMIC_MARKER + SCRIPT_TAG + `${path}: ` + l.slice(DYNAMIC_MARKER.length))
      : l)));
    // Files this one pulls in: python / JS / ruby imports, makefile includes. Only tainted files answer.
    if (depth < 2) {
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      for (const p of importedFiles(path, got.text)) queue.push([p, "code", depth + 1]);
      if (kind.startsWith("make:")) for (const f of makeIncludes(got.text)) queue.push([f.startsWith("/") || !dir ? f : `${dir}/${f}`, kind, depth + 1]);
    }
    if (depth < 2) for (const [p, k] of r.execs) queue.push([p, k, depth + 1]);
    else if (r.execs.length) extra.push(DYNAMIC_MARKER + SCRIPT_TAG + "scripts written earlier run scripts nested too deep");
  }
  if (!extra.length) return input;
  const o = input as { hidden_commands?: string[] };
  const merged = [...(o.hidden_commands ?? []), ...extra];
  Object.defineProperty(input, "hidden_commands", { value: merged, enumerable: false, configurable: true, writable: true });
  return input;
}

/** Every path a field names: a string, an array, or a map of sources. */
function pathsIn(value: unknown): string[] {
  const one = (v: unknown): string[] => {
    if (typeof v === "string") return [v];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      const p = o.from ?? o.path;
      return typeof p === "string" ? [p] : [];
    }
    return [];
  };
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(one).slice(0, FILE_SCAN_MAX_FILES);
  if (value && typeof value === "object") return Object.values(value).flatMap(one).slice(0, FILE_SCAN_MAX_FILES);
  return [];
}

/**
 * Strict ISO 8601 UTC ("Z" only, so no offset arithmetic can be misread). Epoch
 * ms, or null. A date that does not survive a round trip through
 * `toISOString()` (`2026-02-31`, `T24:00`) is not a date: V8 would roll it over
 * to another day, silently moving an expiry the author never wrote.
 */
export function parseExpires(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z$/.exec(value);
  if (!m) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  const canonical = `${m[1]}T${m[2]}:${m[3] ?? "00"}.${(m[4] ?? "").padEnd(3, "0")}Z`;
  return new Date(t).toISOString() === canonical ? t : null;
}

export type RuleExpiry = { state: "none" | "active" | "expired" | "invalid" | "ignored"; at?: number };

/**
 * Where a rule stands against `nowMs`. `none`: no `expires`. `active` /
 * `expired` / `invalid`: a loosening rule (`allow`) with a parseable future /
 * past / unparseable `expires` — the last two are inert. `ignored`: a
 * tightening rule carrying `expires`, which keeps applying.
 */
export function ruleExpiry(rule: Rule, nowMs: number): RuleExpiry {
  if (!("expires" in rule) || rule.expires === undefined) return { state: "none" };
  if (rule.action !== "allow") return { state: "ignored" };
  const at = parseExpires(rule.expires);
  if (at === null) return { state: "invalid" };
  return { state: nowMs >= at ? "expired" : "active", at };
}

export function summarizeExpiries(rules: readonly Rule[], nowMs: number): { active: number; expired: number; invalid: number; ignored: number } {
  const out = { active: 0, expired: 0, invalid: 0, ignored: 0 };
  for (const rule of rules) {
    const s = ruleExpiry(rule, nowMs).state;
    if (s !== "none") out[s]++;
  }
  return out;
}

/** A loosening rule with an `expires` is live only when the caller's clock says so; no clock, no match. */
function expiredOut(rule: Rule, nowMs: number | undefined): boolean {
  if (rule.action !== "allow" || !("expires" in rule) || rule.expires === undefined) return false;
  if (nowMs === undefined) return true;
  const s = ruleExpiry(rule, nowMs).state;
  return s === "expired" || s === "invalid";
}

/** Resolved lines (shell-resolve.ts) are judged one at a time, and only by rules that can tighten. */
function hiddenHit(rule: Rule, field: string, re: RegExp, input: unknown): boolean {
  if (rule.action === "allow" || rule.action === "route") return false;
  if (field !== "" && field !== "command" && field !== "command_code" && field !== "command_gov" && !field.startsWith("command#")) return false;
  const lines = input && typeof input === "object" ? (input as { hidden_commands?: string[] }).hidden_commands : undefined;
  // Each line is read as a command of its own, through the same field view the rule uses.
  if (field === "command_code" || field === "command_gov") return !!lines && lines.some((l) => re.test(maskDataArguments(l)));
  return !!lines && lines.some((l) => re.test(fieldText({ command: l }, field)));
}

function matches(rule: Rule, toolName: string, toolInput: unknown, counters: Counters | undefined, agent: string | undefined, readFile?: FileReader, nowMs?: number): boolean {
  if (expiredOut(rule, nowMs)) return false;
  // No usable tool: an ask/deny applies to every tool (never silently to none); anything else never matches.
  if (!hasTool(rule)) { if (rule.action !== "ask" && rule.action !== "deny") return false; }
  else if (rule.tool !== "*" && rule.tool !== toolName) return false;
  if (rule.agent !== undefined && !agentSpecMatches(rule.agent, agent)) return false;
  for (const [field, pattern] of Object.entries(rule.argMatches ?? {})) {
    if (field === CRED_READ_FIELD) { if (pattern !== "1" || !readsCredentialFile(toolName, toolInput)) return false; continue; }
    if (field === SECRET_EGRESS_FIELD) { if (pattern !== "1" || !secretEgress(toolInput)) return false; continue; }
    const re = compile(pattern);
    if (!re) return false; // skip the whole rule rather than half-applying it
    if (!re.test(fieldText(toolInput, field)) && !hiddenHit(rule, field, re, toolInput)) return false;
  }
  for (const [field, pattern] of Object.entries(rule.fileMatches ?? {})) {
    const re = compile(pattern);
    if (!re || !readFile) return false;
    const value = toolInput && typeof toolInput === "object" ? (toolInput as Record<string, unknown>)[field] : undefined;
    const hit = pathsIn(value).some((p) => {
      const text = readFile(p);
      return text !== null && re.test(text);
    });
    if (!hit) return false;
  }
  if (!whenMatches(rule.when, counters)) return false;
  return true;
}

export type RateRule = { rule: Rule; id: string };

export function sanitizeRate(raw: unknown): Rule["rate"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { window_s, max } = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(window_s) || !Number.isSafeInteger(max)) return undefined;
  if ((window_s as number) < 1 || (window_s as number) > 86_400) return undefined;
  if ((max as number) < 1 || (max as number) > 1_000_000) return undefined;
  return { window_s: window_s as number, max: max as number };
}

export function normalizedRuleId(rule: Rule): string {
  const identity = {
    tool: rule.tool,
    ...(rule.agent === undefined ? {} : { agent: rule.agent }),
    ...(rule.argMatches === undefined ? {} : { argMatches: rule.argMatches }),
    ...(rule.fileMatches === undefined ? {} : { fileMatches: rule.fileMatches }),
    rate: rule.rate,
    action: rule.action,
    ...(rule.reason === undefined ? {} : { reason: rule.reason }),
  };
  return createHash("sha256").update(canonicalJson(identity)).digest("hex");
}

export function matchingRateRules(policy: Policy, toolName: string, toolInput: unknown, agent?: string, readFile?: FileReader): RateRule[] {
  const input = normaliseInput(toolInput);
  const rules = policy.outbound === "strict" ? [...(policy.rules ?? []), ...OUTBOUND_STRICT_RULES] : (policy.rules ?? []);
  return rules
    .filter((rule) => !!rule.rate && (rule.action === "ask" || rule.action === "deny") && matches({ ...rule, when: undefined }, toolName, input, undefined, agent, readFile))
    .map((rule) => ({ rule, id: normalizedRuleId(rule) }));
}

/**
 * Apply a `route` rule's rewrite to the call it matched.
 *
 * Returns `null` — never throws — when the rewrite cannot be trusted: no
 * `rewrite` object, an unparsable `pattern`, a target field that is not a
 * string, or a pattern that does not actually match the field's current
 * value. A broken or inert route rule is skipped exactly like a broken
 * `argMatches` rule — it never opens the gate by half-applying, and it never
 * closes it by throwing.
 */
function applyRoute(rule: Rule, toolInput: unknown): { field: string; from: string; to: string } | null {
  const rw = rule.rewrite;
  if (!rw) return null;
  const re = compile(rw.pattern);
  if (!re) return null;
  if (!toolInput || typeof toolInput !== "object") return null;
  const from = (toolInput as Record<string, unknown>)[rw.field];
  if (typeof from !== "string") return null;
  const to = from.replace(re, rw.replacement);
  if (to === from) return null; // the pattern did not actually match: nothing to route
  return { field: rw.field, from, to };
}

/**
 * Every shipped rule in one fixed order: DEFAULT_POLICY's, then the opt-in outbound group. Built at
 * module load from the same source on every thread, so a position in this list names the same rule in
 * the decision worker as on the calling thread (decide-job.ts `builtinMarks` / `withOwnBuiltins`).
 */
export const BUILTIN_RULE_LIST: readonly Rule[] = Object.freeze([...DEFAULT_POLICY.rules, ...OUTBOUND_STRICT_RULES]);
/** The shipped rules, by identity (DEFAULT_POLICY's and the opt-in outbound group). */
const BUILTIN_RULES: ReadonlySet<Rule> = new Set<Rule>(BUILTIN_RULE_LIST);
const BUILTIN_POSITION = new Map<Rule, number>(BUILTIN_RULE_LIST.map((r, i) => [r, i]));

/**
 * Where `rule` sits in `BUILTIN_RULE_LIST` when it IS a shipped rule object (identity, not content:
 * a byte-identical copy in a policy file is not one), else -1. A structured clone (the decision
 * worker's `postMessage`) makes fresh objects, so identity has to be carried across as this index.
 */
export function builtinIndex(rule: unknown): number {
  return BUILTIN_POSITION.get(rule as Rule) ?? -1;
}

/** One pass over `policy.rules`, first match wins. Never re-evaluates a
 * rewrite — that is `decide()`'s job, exactly once. */
function firstMatch(policy: Policy, toolName: string, toolInput: unknown, counters: Counters | undefined, agent: string | undefined, readFile?: FileReader, nowMs?: number): Decision {
  // Opt-in secret lockdown decides first: it is a hard deny that no rule below may talk down.
  if (policy.secrets === LOCKDOWN_MODE) {
    const why = secretLockdown(toolName, toolInput);
    if (why) return { action: "deny", rule: LOCKDOWN_RULE, reason: why };
  }
  // Built-in rules first (a secret-exfil `deny` must win over a generic outbound `ask`);
  // the opt-in everyday-outbound group is appended only when the policy asks for it.
  const rules = policy.outbound === "strict" ? [...(policy.rules ?? []), ...OUTBOUND_STRICT_RULES] : (policy.rules ?? []);
  // DENY-FIRST over the built-ins (review F16-1 / X-1): the operator's own rules decide in file
  // order, but once the walk reaches the built-ins, any built-in `deny` that matches decides before
  // a built-in ask/route/allow — an earlier, less specific ask (a credential-shaped comment) must
  // never turn a hard deny into an approvable ask. Built-ins are recognised by identity, so a
  // frozen copy inside a policy file stays where the operator put it. The decision worker gets a
  // clone of the policy; decide-job.ts puts this thread's built-in objects back before judging.
  let denyFirstDone = false;
  // ADR-013: with no counters, a matching `when` rule is neither skipped (fail-open) nor decisive (deny/allow on
  // made-up numbers): it becomes a pending ask. A later plain deny still wins; anything else yields the ask.
  let pendingAsk: Decision | null = null;
  // beta.19: text whose every credential-shaped value is provably made up (FAKE / TEST / DUMMY … words) holds no credential:
  // neither the content deny nor the fixture ask has anything to stop. Judged lazily, once, and only when such a rule matches.
  let synthetic: boolean | undefined;
  const syntheticWrite = (): boolean => (synthetic ??= syntheticWriteText(toolName, toolInput));
  let syntheticCmd: boolean | undefined;
  const syntheticCommand = (): boolean => (syntheticCmd ??= fieldText(toolInput, "command_raw") !== "" && ["command_raw", "command_assembled"].every((f) => syntheticCommandCredentialsOnly(fieldText(toolInput, f))));
  for (const rule of rules) {
    if (rule.rate) continue;
    if (!denyFirstDone && BUILTIN_RULES.has(rule)) {
      denyFirstDone = true;
      let softAsk: Rule | null = null;
      for (const b of rules) {
        if (b.action !== "deny" || b.rate || !BUILTIN_RULES.has(b)) continue;
        if (!matches(b, toolName, toolInput, counters, agent, readFile, nowMs)) continue;
        if (SECRET_IN_CONTENT_DENIES.includes(b) && syntheticWrite()) continue;
        // S-041: only the credential-in-content deny, only when EVERY credential is a placeholder.
        if (SECRET_IN_CONTENT_DENIES.includes(b) && (softAsk ??= fixturePlaceholderWrite(toolName, toolInput))) continue;
        const wt = b.when && Object.keys(b.when).length && counters ? describeWhen(b.when, counters) : null;
        const r = wt ? (b.reason ? `${b.reason} — ${wt}` : wt) : (b.reason ?? `matched a deny rule for ${b.tool}`);
        return { action: "deny", rule: b, reason: r };
      }
      if (softAsk) return { action: "ask", rule: softAsk, reason: FIXTURE_PLACEHOLDER_REASON };
    }
    if (!matches(rule, toolName, toolInput, counters, agent, readFile, nowMs)) continue;
    if ((SECRET_IN_CONTENT_DENIES.includes(rule) || SECRET_IN_CONTENT_SOFT_ASKS.includes(rule)) && syntheticWrite()) continue;
    // A dummy token (all zeros, FAKE/TEST words) in a command holds no credential: the "raw credential" asks stand down only
    // when every credential-shaped value in the command as typed AND as the shell assembles it is provably made up.
    if (toolName === "Bash" && SECRET_IN_COMMAND_RULES.includes(rule) && rule.reason === RAW_CREDENTIAL_REASON && syntheticCommand()) continue;
    if (counters?.unavailable && rule.when && Object.keys(rule.when).length) {
      pendingAsk ??= { action: "ask", rule, reason: counters.unavailable };
      continue;
    }
    if (pendingAsk && rule.action !== "deny") return pendingAsk;
    // A `when` rule always shows its counter and threshold (2.21) — a custom
    // `reason`, if given, introduces it rather than replacing it, so the
    // receipt never hides WHY the budget tripped behind operator prose.
    const whenText = rule.when && Object.keys(rule.when).length && counters ? describeWhen(rule.when, counters) : null;
    if (rule.action === "route") {
      const route = applyRoute(rule, toolInput);
      if (!route) continue; // unusable rewrite: as if this rule had not matched
      const reason = rule.reason ?? `routed by a rule for ${rule.tool}`;
      return { action: "route", rule, reason: whenText ? `${reason} — ${whenText}` : reason, route };
    }
    const reason = whenText
      ? (rule.reason ? `${rule.reason} — ${whenText}` : whenText)
      : (rule.reason === UPLOAD_REASON ? uploadReason(toolInput) : (rule.reason ?? `matched a ${rule.action} rule for ${rule.tool}`));
    return { action: rule.action, rule, reason };
  }
  if (pendingAsk) return pendingAsk;
  return { action: policy.default, rule: null, reason: `no rule matched; policy default is ${policy.default}` };
}

/**
 * Whether any rule `decide()` can fire reads the budget counters. When none
 * does, the gate skips `Ledger.counters()` — four queries over the whole
 * ledger, ~89 ms of a ~217 ms gate call on this machine's 488 MB ledger
 * (measured 04.10, CPU profile), on every tool call, for nothing.
 */
export function readsCounters(policy: Policy | null): boolean {
  if (!policy) return false;
  const rules = policy.outbound === "strict" ? [...(policy.rules ?? []), ...OUTBOUND_STRICT_RULES] : (policy.rules ?? []);
  return rules.some((r) => !r.rate && !!r.when && Object.keys(r.when).length > 0);
}

const DB_SAFETY_RULE: Rule = Object.freeze({ tool: "Bash", action: "ask", reason: "Database write outside the safe pattern (db-safety)" } as Rule);

/**
 * The opt-in database safety belt (db-safety.ts), applied AFTER the rules: it can only turn an `allow` into an
 * `ask`. An `allow` the operator wrote themselves (a rule that is not a shipped one) stays an allow: their rules
 * decide first, here as everywhere. A failure inside the check asks (the belt is on because the operator wants it).
 */
function dbSafetyTighten(policy: Policy, input: unknown, decision: Decision, readFile?: FileReader): Decision {
  if (!policy.dbSafety || decision.action !== "allow") return decision;
  if (decision.rule && !BUILTIN_RULES.has(decision.rule)) return decision;
  try {
    const hit = dbSafetyVerdict(policy.dbSafety, input, readFile);
    return hit ? { action: "ask", rule: DB_SAFETY_RULE, reason: hit.reason } : decision;
  } catch {
    return { action: "ask", rule: DB_SAFETY_RULE, reason: "The database safety check could not read this command (db-safety)" };
  }
}

/**
 * `nowMs` is the caller's clock, read ONCE per decision (like the `counters`
 * snapshot) — decide() never calls `Date.now()`. Only timed `allow` rules
 * (`Rule.expires`) read it; without it they cannot match.
 */
export function decide(policy: Policy, toolName: string, toolInput: unknown, counters?: Counters, agent?: string, readFile?: FileReader, nowMs?: number): Decision {
  // Normalised once here so the home and project layers judge the same text,
  // and so whole-input ("") matches do not see heredoc bodies either.
  const input = withTaintedScripts(normaliseInput(toolInput), readFile);
  const first = firstMatch(policy, toolName, input, counters, agent, readFile, nowMs);
  if (first.action !== "route" || !first.route) return dbSafetyTighten(policy, input, first, readFile);

  // The rewritten call is judged ONCE more (ADR-005: route never loosens what
  // the policy would otherwise say). If that second look lands on deny or
  // ask, that decision wins outright and the friendlier "route" label is
  // dropped. It is deliberately a single round, not a loop: a rewrite that
  // itself matches another route rule does not chain into a third rewrite —
  // firstMatch() never recurses, so there is no rewrite-of-a-rewrite to lose
  // track of.
  const rewritten = withTaintedScripts(normaliseInput({ ...(toolInput as Record<string, unknown>), [first.route.field]: first.route.to }), readFile);
  const second = firstMatch(policy, toolName, rewritten, counters, agent, readFile, nowMs);
  if (second.action === "deny" || second.action === "ask") {
    return { action: second.action, rule: second.rule, reason: `${second.reason} (after routing ${first.route.field})` };
  }
  return first;
}

/**
 * Home decides first; the project may only tighten (ADR-005).
 *
 * If home says ask or deny, that is final — a project file cannot talk it down.
 * If home says allow, the project is consulted and may raise it, including to
 * `route` (RANK puts it between allow and ask). Because home ask/deny returns
 * before the project is even read, a project can never turn either of them
 * into a route — "route" is a form of tightening allow, not a way to soften
 * ask or deny. There is no other merging: rules are not concatenated, because
 * a concatenated list would let a project rule shadow a home rule by ordering.
 */
export function decideLayered(home: Policy, project: Policy | null, toolName: string, toolInput: unknown, counters?: Counters, agent?: string, readFile?: FileReader, nowMs?: number): Decision {
  const h = decide(home, toolName, toolInput, counters, agent, readFile, nowMs);
  let out = h;
  if (h.action === "allow" && project) {
    const p = decide(project, toolName, toolInput, counters, agent, readFile, nowMs);
    if (RANK[p.action] > RANK[h.action]) out = p;
  }
  // ADR-028: the signed team policy is a floor under the local layers: it may raise the verdict, never lower it.
  if (home.teamLayer) {
    const t = decide(home.teamLayer, toolName, toolInput, counters, agent, readFile, nowMs);
    if (t.action !== "allow" && RANK[t.action] >= RANK[out.action]) out = { ...t, reason: `team policy: ${t.reason}` };
  }
  // A mapped named hub (team-hub-map.ts) is a second floor of the same kind: it can only raise the verdict.
  if (home.hubLayer) {
    const t = decide(home.hubLayer, toolName, toolInput, counters, agent, readFile, nowMs);
    if (t.action !== "allow" && RANK[t.action] >= RANK[out.action]) out = { ...t, reason: `team policy (hub ${home.hubLayerName}): ${t.reason}` };
  }
  return out;
}

/** A rule names the tool it judges: a non-empty string. */
const hasTool = (rule: { tool?: unknown }): boolean => typeof rule.tool === "string" && rule.tool !== "";

const RULE_ACTIONS: ReadonlySet<unknown> = new Set(["allow", "ask", "deny", "route"]);

/** Top-level keys some part of opengate reads from a policy file (the Policy type, plus modules that read their own). */
const KNOWN_POLICY_KEYS = [
  "version", "default", "rules", "timedAllows", "leases", "profile", "shadow", "extends", "builtinCount", "cedar", "lanes", "quotaCommand",
  "quotaCeiling", "quotaMaxAgeMs", "quotaUnknown", "quotaAccount", "laneProviders", "ssh", "approver", "approverWhen", "approvals",
  "checkpoints", "approvers", "judge", "rerank", "embed", "factGrade", "outbound", "secrets", "allowHosts", "haltAllow", "loopGuard", "mcpUpstreams", "toolManifestChange",
  "acpAgents", "routing", "triage", "laneExecutableSha256", "stepTimeoutSec", "secretIntake", "pace", "dbSafety", "immunity", "agentBudgets",
];
const KNOWN_POLICY_KEY_SET = new Set(KNOWN_POLICY_KEYS);

/** Edit distance, bounded: anything past `max` returns `max + 1`. Keys are short. */
function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * S-020: every way a policy file is ignored or bent, in words (doctor shows them). A file the gate
 * cannot read is not an error anywhere else — it falls back to the built-in rules, and the
 * operator's own rules silently stop applying. A key one or two letters from a known one is a typo
 * the gate ignores; keys far from every known one are left alone (other tools may keep notes there).
 */
export function policyFileProblems(text: string): string[] {
  const whole = "the whole file is ignored; only the built-in rules run";
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { return [`not valid JSON (${String((e as Error).message).slice(0, 80)}) — ${whole}`]; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [`not a JSON object — ${whole}`];
  const o = raw as Record<string, unknown>;
  const out: string[] = [];
  if (!Array.isArray(o.rules)) out.push(`"rules" is not a list — ${whole}`);
  if (o.default !== "allow" && o.default !== "ask" && o.default !== "deny") out.push(`"default" is ${String(JSON.stringify(o.default) ?? "missing").slice(0, 30)}, not allow/ask/deny — ${whole}`);
  if (o.version !== undefined && o.version !== 1) out.push(`"version" ${String(JSON.stringify(o.version)).slice(0, 20)} — this opengate reads version 1`);
  if (Array.isArray(o.rules)) {
    const bad = o.rules.filter((r) => r && typeof r === "object" && !RULE_ACTIONS.has((r as Record<string, unknown>).action));
    if (bad.length) {
      const names = [...new Set(bad.map((r) => String(JSON.stringify((r as Record<string, unknown>).action) ?? "missing").slice(0, 20)))].slice(0, 3).join(", ");
      out.push(`${bad.length} rule(s) with an unknown action ${names} — read as deny`);
    }
  }
  if (Array.isArray(o.rules)) {
    const toolless = o.rules.filter((r) => r && typeof r === "object" && !hasTool(r as { tool?: unknown }));
    if (toolless.length) {
      const tighten = toolless.filter((r) => (r as Rule).action === "ask" || (r as Rule).action === "deny").length;
      const dropped = toolless.length - tighten;
      const name = (r: unknown) => String((r as Rule).reason ?? JSON.stringify((r as Rule).argMatches ?? {})).slice(0, 40);
      out.push(`${toolless.length} rule(s) have no "tool" (e.g. ${JSON.stringify(name(toolless[0]))})`
        + (tighten ? ` — ${tighten} ask/deny read as "tool": "*" (every tool)` : "")
        + (dropped ? ` — ${dropped} allow/route/other IGNORED (an allow for every tool would loosen the gate)` : "")
        + `; add "tool": "Bash" (or "*") to say what they judge`);
    }
  }
  if (o.allowHosts !== undefined) {
    if (!Array.isArray(o.allowHosts)) out.push(`"allowHosts" is not a list — it is ignored (the built-in registries-only list applies)`);
    else {
      const rejected = rejectedAllowHosts(o.allowHosts);
      if (rejected.length) out.push(`"allowHosts" entries ignored (not a host name or IP): ${rejected.slice(0, 3).map((e) => JSON.stringify(e.slice(0, 40))).join(", ")}`);
    }
  }
  const approvalsProblemText = approvalsProblem(o.approvals);
  if (approvalsProblemText) out.push(approvalsProblemText);
  for (const k of Object.keys(o)) {
    if (KNOWN_POLICY_KEY_SET.has(k) || k.length < 4) continue;
    const near = KNOWN_POLICY_KEYS.find((known) => editDistance(k, known) <= 2);
    if (near) out.push(`"${k.slice(0, 40)}" is not a key opengate reads — did you mean "${near}"?`);
  }
  return out;
}

/** `policyFileProblems` for a file on disk; a missing file has none (the built-ins are the intended default). */
export function policyFileProblemsAt(path: string): string[] {
  try {
    return existsSync(path) ? policyFileProblems(readFileSync(path, "utf8")) : [];
  } catch (e) {
    return [`unreadable (${String((e as Error).message).slice(0, 80)}) — the whole file is ignored; only the built-in rules run`];
  }
}

export function readPolicyFile(path: string): Policy | null {
  try {
    if (!existsSync(path)) return null;
    return parsePolicyText(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The home-file reading rules applied to text that is not (yet) on disk — a
 * policy that arrived from another device (sync-policy.ts) is judged by
 * exactly what the gate would make of it before it is ever written. Null when
 * the gate would fall back to the built-in default.
 */
export function parsePolicyText(text: string): Policy | null {
  try {
    const p = JSON.parse(text) as Policy;
    if (!p || typeof p !== "object" || !Array.isArray(p.rules)) return null;
    if (p.default !== "allow" && p.default !== "ask" && p.default !== "deny") return null;
    // A rule with no usable `tool` used to be stored and never matched: three vault `ask` rules sat inert. The safe
    // reading differs by direction. ask/deny: every tool (`"*"`) — a tightening that applies too widely costs a
    // click, one that silently does not apply costs the protection. allow/route/unknown action: the rule is dropped,
    // because "every tool" would be a blanket loosening nobody wrote. Both are named by policyFileProblems().
    p.rules = p.rules.flatMap((rule) => {
      if (!rule || typeof rule !== "object" || hasTool(rule)) return [rule];
      return rule.action === "ask" || rule.action === "deny" ? [{ ...rule, tool: "*" }] : [];
    });
    // S-020: an action the gate does not know is read as deny (fail-closed) and says so; it never
    // reaches the wire (measured 15.10: `"action": "block"` went out as `permissionDecision: "block"`).
    p.rules = p.rules.map((rule) => (rule && typeof rule === "object" && !RULE_ACTIONS.has((rule as Rule).action)
      ? { ...rule, action: "deny" as const, reason: `${typeof rule.reason === "string" ? rule.reason : "rule"} (invalid action ${String(JSON.stringify((rule as Rule).action) ?? "missing").slice(0, 40)} read as deny)` }
      : rule));
    p.rules = p.rules.filter((rule) => {
      if (!rule || typeof rule !== "object" || !("rate" in rule)) return true;
      const rate = sanitizeRate((rule as unknown as Record<string, unknown>).rate);
      if (!rate || rule.when || (rule.action !== "ask" && rule.action !== "deny")) return false;
      rule.rate = rate;
      return true;
    });
    // A broken approvers entry is dropped, never fatal — same rule as a rule
    // with an unparsable regex. This runs on BOTH home and project files: the
    // project's result is kept only so doctor/renderApprovers can warn that
    // it is ignored, never so gate.ts can act on it (see Policy.approvers).
    const approvers = sanitizeApprovers((p as unknown as Record<string, unknown>).approvers);
    if (approvers) p.approvers = approvers;
    else delete p.approvers;
    const judge = sanitizeJudge((p as unknown as Record<string, unknown>).judge);
    if (judge) p.judge = judge;
    else delete p.judge;
    const rr = sanitizeRerank((p as unknown as Record<string, unknown>).rerank);
    if (rr) p.rerank = rr;
    else delete p.rerank;
    const em = sanitizeEmbed((p as unknown as Record<string, unknown>).embed);
    if (em) p.embed = em;
    else delete p.embed;
    const fg = sanitizeFactGrade((p as unknown as Record<string, unknown>).factGrade);
    if (fg) p.factGrade = fg;
    else delete p.factGrade;
    const toolManifestChange = sanitizeToolManifestChange((p as unknown as Record<string, unknown>).toolManifestChange);
    if (toolManifestChange) p.toolManifestChange = toolManifestChange;
    else delete p.toolManifestChange;
    // timedAllows: only well-formed, expiring allows survive. One without a
    // readable expiry would be a PERMANENT loosening, so it is dropped here (an
    // expired or unparseable one is kept: inert, and `policy prune --expired`
    // can name and remove it).
    const timed = sanitizeTimedAllows((p as unknown as Record<string, unknown>).timedAllows);
    if (timed) p.timedAllows = timed;
    else delete p.timedAllows;
    const leases = sanitizeLeases((p as unknown as Record<string, unknown>).leases);
    if (leases) p.leases = leases;
    else delete p.leases;
    if ((p as unknown as Record<string, unknown>).profile !== "starter") delete (p as Record<string, unknown>).profile;
    const shadow = sanitizeShadow((p as unknown as Record<string, unknown>).shadow);
    if (shadow) p.shadow = shadow;
    else delete p.shadow;
    // Only "none" opts out of the built-ins; anything else means they run beneath the file.
    if ((p as unknown as Record<string, unknown>).extends !== "none") delete (p as Record<string, unknown>).extends;
    delete (p as Record<string, unknown>).builtinCount;
    if ((p as unknown as Record<string, unknown>).approverWhen !== "always") delete (p as Record<string, unknown>).approverWhen;
    const approvals = sanitizeApprovals((p as unknown as Record<string, unknown>).approvals);
    if (approvals) p.approvals = approvals;
    else delete p.approvals;
    const si = sanitizeSecretIntake((p as unknown as Record<string, unknown>).secretIntake);
    if (si) p.secretIntake = si;
    else delete p.secretIntake;
    if ((p as unknown as Record<string, unknown>).checkpoints !== "off") delete (p as Record<string, unknown>).checkpoints;
    // Only "strict" turns the group on; any other value (or none) means the safe default.
    if ((p as unknown as Record<string, unknown>).outbound !== "strict") delete (p as Record<string, unknown>).outbound;
    if ((p as unknown as Record<string, unknown>).secrets !== LOCKDOWN_MODE) delete (p as Record<string, unknown>).secrets;
    const dbs = sanitizeDbSafety((p as unknown as Record<string, unknown>).dbSafety);
    if (dbs) p.dbSafety = dbs;
    else delete p.dbSafety;
    const imm = sanitizeImmunity((p as unknown as Record<string, unknown>).immunity);
    if (imm) p.immunity = imm;
    else delete p.immunity;
    const ab = sanitizeAgentBudgets((p as unknown as Record<string, unknown>).agentBudgets);
    if (ab) p.agentBudgets = ab;
    else delete p.agentBudgets;
    const hosts = sanitizeAllowHosts((p as unknown as Record<string, unknown>).allowHosts);
    if (hosts.length) p.allowHosts = hosts;
    else delete p.allowHosts;
    const handoff = sanitizeHandoff((p as unknown as Record<string, unknown>).handoff);
    if (handoff) p.handoff = handoff;
    else delete p.handoff;
    const ha = (p as unknown as Record<string, unknown>).haltAllow;
    if (Array.isArray(ha) && ha.every((t) => typeof t === "string" && /^[A-Za-z][\w:.-]{0,63}$/.test(t)) && ha.length <= 20) p.haltAllow = [...new Set(ha as string[])];
    else delete p.haltAllow;
    return p;
  } catch {
    return null;
  }
}

export function sanitizeTimedAllows(raw: unknown): Rule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((r): r is Rule => !!r && typeof r === "object" && !Array.isArray(r)
    && (r as Rule).action === "allow" && typeof (r as Rule).tool === "string" && typeof (r as Rule).expires === "string");
  return out.length ? out : undefined;
}

/** `policy.leases`: only well-formed entries (id, readable expiry, known level 1–3). A malformed one is dropped, i.e. no lease. */
export function sanitizeLeases(raw: unknown): Lease[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.flatMap((r): Lease[] => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return [];
    const l = r as Record<string, unknown>;
    if (typeof l.id !== "string" || !/^[a-z0-9]{4,16}$/.test(l.id)) return [];
    if (l.level !== 1 && l.level !== 2 && l.level !== 3) return [];
    if (parseExpires(l.expires) === null || typeof l.expires !== "string") return [];
    if (l.agent !== undefined && (typeof l.agent !== "string" || !l.agent)) return [];
    return [{ id: l.id, expires: l.expires, level: l.level, actor: typeof l.actor === "string" ? l.actor : "unknown", created: typeof l.created === "string" ? l.created : "", ...(typeof l.agent === "string" ? { agent: l.agent } : {}), ...(typeof l.note === "string" ? { note: l.note.slice(0, 200) } : {}) }];
  });
  return out.length ? out : undefined;
}

/** `policy.shadow`: well-formed ask/deny rules only (S-016). */
export function sanitizeShadow(raw: unknown): Rule[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((r): r is Rule => !!r && typeof r === "object" && !Array.isArray(r)
    && ((r as Rule).action === "ask" || (r as Rule).action === "deny") && typeof (r as Rule).tool === "string");
  return out.length ? out : undefined;
}

export const policyPath = (home?: string): string => join(home ?? process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "policy.json");

/**
 * The home policy. A missing or broken file falls back to the built-in default
 * — never to "allow everything", which is what an empty policy would mean.
 */
/**
 * A home file's rules, then every current built-in it does not already carry.
 * First match wins, so the file's own rules (including an `allow` meant to
 * override a built-in) are consulted first; a built-in the file copied long ago
 * is simply matched twice — harmless — and a built-in added since still runs.
 */
export function withBuiltins(file: Policy): Policy {
  const own = withTimedAllows(file);
  if (file.extends === "none") return { ...own, builtinCount: 0 };
  const have = new Set(own.rules.map((r) => JSON.stringify(r)));
  // The user's `allowHosts` swap the built-in egress rules for the same rules over a longer list. They stay
  // last, so every deny and older ask still decides first.
  const extra = sanitizeAllowHosts(file.allowHosts);
  const builtins = extra.length
    ? [...DEFAULT_POLICY.rules.filter((r) => !DEFAULT_EGRESS_RULES.includes(r)), ...egressRules(extra)]
    : DEFAULT_POLICY.rules;
  const add = builtins.filter((r) => !have.has(JSON.stringify(r)));
  return { ...own, rules: [...own.rules, ...add], builtinCount: add.length };
}

/**
 * The file's own rules with its `timedAllows` placed after the last of the
 * operator's own tightening (ask/deny/route) rules, so their denies decide
 * first — and, where the file keeps frozen built-in copies ahead of that rule,
 * the copies keep deciding first too (fail-closed: such a timed allow cannot
 * pass the copy, only the built-ins beneath). With no such rule they sit at the
 * top, before the copies and the appended built-ins. Idempotent: an entry
 * already present in `rules` is not added twice. `timedAllows` stays on the
 * result so doctor can tell them from an `expires` written into `rules`.
 */
function withTimedAllows(file: Policy): Policy {
  const timed = file.timedAllows ?? [];
  if (!timed.length) return file;
  const present = new Set(file.rules.map((r) => JSON.stringify(r)));
  const fresh = timed.filter((r) => !present.has(JSON.stringify(r)));
  if (!fresh.length) return file;
  const copies = new Set(builtinCopies(file.rules).map((c) => c.index));
  let at = 0;
  file.rules.forEach((r, i) => { if (!copies.has(i) && r && typeof r === "object" && (RANK[r.action] ?? 0) > RANK.allow) at = i + 1; });
  return { ...file, rules: [...file.rules.slice(0, at), ...fresh, ...file.rules.slice(at)] };
}

/** A home-file rule that carries built-in material (doctor, `opengate policy prune`). */
export type BuiltinCopy = {
  index: number;
  /** "current": byte-identical to a built-in today. "older": same tool, action and
   * reason as a built-in but other content — what an earlier version wrote. */
  kind: "current" | "older";
  reason: string;
  /** Removing it lets the built-in beneath decide without loosening a verdict. */
  removable: boolean;
};

/**
 * Which of a home file's rules are copies of the built-ins. The built-ins run
 * beneath every file, so a copy adds nothing — but it decides first, and once
 * its built-in changes, the copy keeps the old behaviour. Measured 03.10.2026
 * on the author's machine: a 52-rule file from 22.09 held 50 current copies and
 * 2 older copies of the secret-exfiltration rule (id_[rd]sa only, no ed25519).
 *
 * "older" matches on tool + action + reason, so a rule of the operator's own
 * that reuses a built-in's reason is flagged too; it is only removable when
 * `includeOlder` is asked for.
 *
 * Removing a copy moves it from its place to beneath every file rule. That
 * changes a verdict only where a kept rule after it matches too, so it is
 * removable when every kept rule after it is at least as strict (walk from the
 * end, tracking the loosest kept rule). Built-ins then decide in their current
 * order, as on a fresh install.
 */
export function builtinCopies(rules: readonly Rule[], opts: { includeOlder?: boolean } = {}): BuiltinCopy[] {
  const current = new Set(DEFAULT_POLICY.rules.map((r) => JSON.stringify(r)));
  const sig = (r: Rule) => JSON.stringify([r.tool, r.action, r.reason]);
  const known = new Set(DEFAULT_POLICY.rules.filter((r) => r.reason !== undefined).map(sig));
  const out: BuiltinCopy[] = [];
  let loosestKept = Infinity;
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i];
    // A malformed entry (raw file) counts as the loosest kind of rule of the operator's own.
    if (!r || typeof r !== "object") { loosestKept = 0; continue; }
    const kind = current.has(JSON.stringify(r)) ? "current" : r.reason !== undefined && known.has(sig(r)) ? "older" : null;
    const rank = RANK[r.action] ?? 0;
    const removable = (kind === "current" || (kind === "older" && opts.includeOlder === true)) && rank <= loosestKept;
    if (kind) out.push({ index: i, kind, reason: r.reason ?? `${r.action} rule for ${r.tool}`, removable });
    if (!removable) loosestKept = Math.min(loosestKept, rank);
  }
  return out.reverse();
}

/** A policy file at any path, read the way the home file is (sanitized, built-ins beneath). Null if unreadable. */
export function loadPolicyFile(path: string): Policy | null {
  const file = readPolicyFile(path);
  return file ? withBuiltins(file) : null;
}

export function loadPolicy(opts: { home?: string; cwd?: string } = {}): Policy {
  const file = readPolicyFile(policyPath(opts.home));
  const base = file ? withBuiltins(file) : DEFAULT_POLICY;
  // Opt in to the everyday-outbound group without authoring a policy file (which would
  // drop every built-in rule). The env var only ever TIGHTENS, never loosens, so reading
  // it here is safe; an explicit `outbound` in the file still wins if it is already "strict".
  let out = base;
  if (process.env.OPENGATE_OUTBOUND === "strict" && out.outbound !== "strict") out = { ...out, outbound: "strict" };
  if (process.env.OPENGATE_SECRETS === LOCKDOWN_MODE && out.secrets !== LOCKDOWN_MODE) out = { ...out, secrets: LOCKDOWN_MODE };
  // ADR-028: a joined team's owner-signed policy sits above the file. Re-verified on every load; an edited
  // copy does not loosen anything, it asks (fail closed).
  const team = readTeamPolicy(dirname(policyPath(opts.home)));
  if (team.state === "ok") {
    const layer = parsePolicyText(team.text);
    if (layer) out = { ...out, teamLayer: layer };
  } else if (team.state === "tampered") {
    out = { ...out, teamLayer: { version: 1, default: "ask", rules: [] } as Policy };
  }
  // Several hubs (team-hub-map.ts): a working directory mapped to a NAMED hub also gets that hub's signed policy, as a
  // second floor. Unmapped = nothing added (the default hub above is unchanged). Unreadable map / tampered hub = ask.
  const teamHome = dirname(policyPath(opts.home));
  if (existsSync(hubMapFile(teamHome))) {
    const hit = hubForDir(teamHome, opts.cwd ?? process.cwd());
    const asking = { version: 1, default: "ask", rules: [] } as Policy;
    if (hit.state === "corrupt") out = { ...out, hubLayer: asking, hubLayerName: "?" };
    else if (hit.state === "hub") {
      const hp = readTeamPolicy(hubHome(teamHome, hit.name));
      if (hp.state === "tampered") out = { ...out, hubLayer: asking, hubLayerName: hit.name };
      else if (hp.state === "ok") {
        const layer = parsePolicyText(hp.text);
        if (layer) out = { ...out, hubLayer: layer, hubLayerName: hit.name };
      }
    }
  }
  return out;
}

/** `<cwd>/.opengate/policy.json`, or null. Broken files are ignored: a project
 * can only tighten, so ignoring it is the safe direction. */
export function loadProjectPolicy(cwd?: string, opengateHome?: string): Policy | null {
  const path = join(cwd ?? process.cwd(), ".opengate", "policy.json");
  // Run from the home directory, "the project's policy" IS the home policy —
  // measured 22.09: doctor from ~ reported the home policy's own keys as a
  // project policy trying to configure what only the home policy may.
  if (resolve(path) === resolve(policyPath(opengateHome))) return null;
  return readPolicyFile(path);
}

/**
 * The home file as the operator wrote it: the raw JSON object, every key and every rule untouched (#90).
 * `readPolicyFile` returns the SANITISED reading (a broken rule dropped or rewritten to deny, `checkpoints`,
 * `outbound`, `secrets`, `approverWhen`, `profile` deleted unless they hold the one value that means
 * something, malformed entries dropped, fields this build does not know about subject to its filters), and a
 * writer that serialised that reading back silently rewrote the operator's file. Writers that touch one key
 * edit this object and write it back whole. Null: no file, or text that is not a JSON object.
 */
function readRawPolicyObject(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Edit the raw home policy in place and write it back atomically; returns the gate's reading of what was written. */
function editRawPolicy(home: string | undefined, edit: (raw: Record<string, unknown>) => boolean): { policy: Policy; changed: boolean } {
  const path = policyPath(home);
  const raw = readRawPolicyObject(path) ?? { version: 1, default: "allow", rules: [] };
  if (!Array.isArray(raw.rules)) raw.rules = [];
  const changed = edit(raw);
  if (changed) writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { policy: parsePolicyText(JSON.stringify(raw)) ?? (raw as unknown as Policy), changed };
}

/**
 * Record one MCP proxy upstream in the home policy file (P4, `mcp-proxy.ts`).
 *
 * Reads the RAW file (never `loadPolicy`'s built-in-default fallback: writing
 * the built-in default's rules back out would freeze today's defaults into
 * the operator's own file). A missing or unreadable file starts fresh with an
 * empty rule set — never copying `DEFAULT_POLICY` — and existing rules are
 * preserved untouched; only `mcpUpstreams[name]` is added or replaced.
 */
export function upsertMcpUpstream(home: string | undefined, name: string, argv: string[]): Policy {
  return editRawPolicy(home, (raw) => {
    const have = raw.mcpUpstreams && typeof raw.mcpUpstreams === "object" && !Array.isArray(raw.mcpUpstreams) ? (raw.mcpUpstreams as Record<string, unknown>) : {};
    raw.mcpUpstreams = { ...have, [name]: argv };
    return true;
  }).policy;
}

/**
 * Drop one name out of `mcpUpstreams` (K2.1 `opengate connect remove`).
 * `false` when there was nothing to drop — a missing file or a name never
 * recorded — so the caller can tell "removed" from "there was nothing here".
 */
export function removeMcpUpstream(home: string | undefined, name: string): boolean {
  const path = policyPath(home);
  const probe = readRawPolicyObject(path);
  const ups = probe?.mcpUpstreams;
  if (!ups || typeof ups !== "object" || Array.isArray(ups) || !(name in (ups as Record<string, unknown>))) return false;
  return editRawPolicy(home, (raw) => {
    const { [name]: _dropped, ...rest } = raw.mcpUpstreams as Record<string, unknown>;
    raw.mcpUpstreams = rest;
    return true;
  }).changed;
}

/**
 * Append rule(s) to the home policy's own `rules` array (K2.1 `opengate
 * connect add --with-rules`) — never silently: this is only ever called when
 * an operator explicitly asked for starter rules. Same raw-read/never-freeze
 * reasoning as `upsertMcpUpstream`: a missing file starts empty, never a copy
 * of `DEFAULT_POLICY`. Rules already present (byte-identical) are skipped, so
 * a second `--with-rules` run for the same connector is a no-op, not a
 * duplicate row that would shadow itself.
 */
export function appendPolicyRules(home: string | undefined, rules: Rule[]): { policy: Policy; added: number } {
  let added = 0;
  const { policy } = editRawPolicy(home, (raw) => {
    const have = new Set((raw.rules as unknown[]).map((r) => JSON.stringify(r)));
    const toAdd = rules.filter((r) => !have.has(JSON.stringify(r)));
    raw.rules = [...(raw.rules as unknown[]), ...toAdd];
    added = toAdd.length;
    return true;
  });
  return { policy, added };
}

export type PruneResult = {
  path: string;
  /** Why nothing was looked at: no file, a file that opts out of the built-ins, or one the gate cannot read. */
  skipped?: "no-file" | "extends-none" | "unreadable";
  rules: number;
  copies: BuiltinCopy[];
  /** With `expired`: timed `allow` rules whose time is up (or unparseable) — inert already, removed on apply. */
  expiredRules?: Array<{ index: number; list: "rules" | "timedAllows"; reason: string; state: "expired" | "invalid" }>;
  /** With `expired`: how many `timedAllows` the file held before this run. */
  timedCount?: number;
  /** With `duplicates`: rules byte-identical (canonical JSON) to an earlier rule of the file — removing the later one changes no verdict. */
  duplicateRules?: Array<{ index: number; of: number; reason: string }>;
  /** With `usage`: rules no GateDecision receipt named in the window. `removable` = the rule is an `allow` (removal cannot loosen the gate) or `includeRestrictive` was given. */
  unusedRules?: Array<{ index: number; action: string; reason: string; removable: boolean }>;
  /** With `usage`: rules that cannot be judged (no `reason` to find in receipts, or the receipts do not cover the window). */
  unusedUnknown?: number;
  /** With `usage`: refused because the ledger holds fewer days of decisions than the window asks about. */
  usageRefused?: { coveredDays: number; days: number };
  /** With `expired`: leases (`opengate lease grant`) that ran out or cannot be read — inert already, removed on apply. */
  expiredLeases?: Array<{ index: number; id: string; state: "expired" | "invalid" }>;
  removed: number;
  /** How many rules/allows/leases this run removes (apply) or would remove (dry run); copies, duplicates and unused counted once each. */
  total?: number;
  backup: string | null;
  /** Plan lock hash (`--expect-plan`) of what this run removes / would remove. */
  plan?: string;
  /** Set (and nothing written) when `expectPlan` no longer matches the plan computed now. */
  refused?: { expected: string; current: string };
};

/**
 * `opengate policy prune`: drop the removable built-in copies from the home
 * policy file (`builtinCopies`), so the current built-ins decide beneath the
 * operator's own rules. Never silent (operator decision 29.09): nothing is
 * written without `apply`, and a write first copies the file aside. Unlike the
 * writers above it edits the RAW file — only entries of `rules` go, every other
 * key stays as written (a sanitized write-back would add defaults such as
 * `factGrade.timeoutMs`). Rule numbers are positions in that raw array.
 */
/** What `policy prune --unused` knows from the ledger: the `rule` reasons GateDecision receipts named in the last `days`, and how many days of decisions the ledger holds. */
export type PruneUsage = { days: number; matchedReasons: ReadonlySet<string>; coveredDays: number; includeRestrictive?: boolean };

/** Canonical JSON (sorted keys) of a rule: two rules with the same text are the same rule. */
function ruleKey(r: unknown): string {
  const c = (v: unknown): unknown => Array.isArray(v) ? v.map(c) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, c(x)])) : v;
  return JSON.stringify(c(r));
}

export function prunePolicyFile(opts: { home?: string; includeOlder?: boolean; apply?: boolean; now?: Date; expectPlan?: string; expired?: boolean; duplicates?: boolean; usage?: PruneUsage } = {}): PruneResult {
  const path = policyPath(opts.home);
  const none: PruneResult = { path, rules: 0, copies: [], removed: 0, backup: null };
  if (!existsSync(path)) return { ...none, skipped: "no-file" };
  const file = readPolicyFile(path);
  if (!file) return { ...none, skipped: "unreadable" };
  if (file.extends === "none" && !opts.expired && !opts.duplicates && !opts.usage) return { ...none, rules: file.rules.length, skipped: "extends-none" };
  const raw = JSON.parse(readFileSync(path, "utf8")) as { rules: Rule[]; timedAllows?: Rule[]; leases?: unknown };
  const copies = file.extends === "none" ? [] : builtinCopies(raw.rules, { includeOlder: opts.includeOlder });
  const drop = new Set(copies.filter((c) => c.removable).map((c) => c.index));
  // Expired timed allows are inert, so dropping them changes no verdict — only the clutter and the doctor line.
  const nowMs = (opts.now ?? new Date()).getTime();
  const expiredRules: NonNullable<PruneResult["expiredRules"]> = [];
  const dropTimed = new Set<number>();
  const timedList = Array.isArray(raw.timedAllows) ? raw.timedAllows : [];
  if (opts.expired) {
    const scan = (list: Rule[], name: "rules" | "timedAllows", into: Set<number>) => list.forEach((r, index) => {
      if (!r || typeof r !== "object") return;
      const state = ruleExpiry(r, nowMs).state;
      if (state === "expired" || state === "invalid") { expiredRules.push({ index, list: name, reason: r.reason ?? `${r.action} rule for ${r.tool}`, state }); into.add(index); }
    });
    scan(raw.rules, "rules", drop);
    scan(timedList, "timedAllows", dropTimed);
  }
  // Duplicates: the first of identical rules decides, so the later copies are dead weight (no verdict changes).
  const duplicateRules: NonNullable<PruneResult["duplicateRules"]> = [];
  if (opts.duplicates) {
    const first = new Map<string, number>();
    raw.rules.forEach((r, index) => {
      const k = ruleKey(r);
      const at = first.get(k);
      if (at === undefined) first.set(k, index);
      else { duplicateRules.push({ index, of: at, reason: r?.reason ?? `${r?.action} rule for ${r?.tool}` }); drop.add(index); }
    });
  }
  // Unused: no receipt named the rule's reason in the window. A rule without a reason cannot be found in receipts, and a
  // reason shared by several rules counts for all of them. Only `allow` rules are removable by default: dropping a
  // never-fired deny/ask rule would LOOSEN the gate.
  const unusedRules: NonNullable<PruneResult["unusedRules"]> = [];
  let unusedUnknown = 0;
  let usageRefused: PruneResult["usageRefused"];
  if (opts.usage) {
    const u = opts.usage;
    if (u.coveredDays < u.days) usageRefused = { coveredDays: u.coveredDays, days: u.days };
    else raw.rules.forEach((r, index) => {
      if (!r || typeof r !== "object" || drop.has(index)) return;
      if (typeof r.reason !== "string" || r.reason.trim() === "") { unusedUnknown++; return; }
      if (u.matchedReasons.has(r.reason)) return;
      const removable = r.action === "allow" || !!u.includeRestrictive;
      unusedRules.push({ index, action: String(r.action), reason: r.reason, removable });
      if (removable) drop.add(index);
    });
  }
  const leaseList: unknown[] = Array.isArray(raw.leases) ? raw.leases : [];
  const expiredLeases: NonNullable<PruneResult["expiredLeases"]> = [];
  const dropLeases = new Set<number>();
  if (opts.expired) leaseList.forEach((l, index) => {
    const exp = l && typeof l === "object" ? parseExpires((l as { expires?: unknown }).expires) : null;
    const id = l && typeof l === "object" && typeof (l as { id?: unknown }).id === "string" ? (l as { id: string }).id : "?";
    if (exp === null || nowMs >= exp) { expiredLeases.push({ index, id, state: exp === null ? "invalid" : "expired" }); dropLeases.add(index); }
  });
  const timedPlan = dropTimed.size ? { timed: [...dropTimed].sort((a, b) => a - b).map((index) => ({ index, rule: timedList[index] })) } : {};
  const plan = planHash({ includeOlder: !!opts.includeOlder, rules: raw.rules.length, drop: [...drop].sort((a, b) => a - b).map((index) => ({ index, rule: raw.rules[index] })), ...timedPlan, ...(dropLeases.size ? { leases: [...dropLeases].sort((a, b) => a - b).map((index) => ({ index, lease: leaseList[index] })) } : {}) });
  const extra = {
    ...(opts.expired ? { expiredRules, timedCount: timedList.length, expiredLeases } : {}),
    ...(opts.duplicates ? { duplicateRules } : {}),
    ...(opts.usage ? { unusedRules, unusedUnknown, ...(usageRefused ? { usageRefused } : {}) } : {}),
  };
  const total = drop.size + dropTimed.size + dropLeases.size;
  if (opts.apply && opts.expectPlan !== undefined && opts.expectPlan !== plan) return { ...none, ...extra, rules: raw.rules.length, copies, plan, refused: { expected: opts.expectPlan, current: plan } };
  if (!opts.apply || total === 0) return { ...none, ...extra, rules: raw.rules.length, copies, plan, total };
  const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const backup = `${path}.bak-${stamp}`;
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  const before = raw.rules.length;
  raw.rules = raw.rules.filter((_, i) => !drop.has(i));
  if (dropTimed.size) raw.timedAllows = timedList.filter((_, i) => !dropTimed.has(i));
  if (dropLeases.size) raw.leases = leaseList.filter((_, i) => !dropLeases.has(i));
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { path, ...extra, rules: before, copies, removed: total, total, backup, plan };
}

export type TimedAllow = { rule: Rule; path: string; index: number };

/** Strings the self-protection rules fire on. A timed allow whose pattern matches one of these would unlock them. */
const SELF_PROTECTION_PROBES = [
  ".opengate/policy.json", ".claude/settings.json", ".claude/settings.local.json", ".codex/hooks.json", ".opengate/ledger.db", "ledger.db",
  "opengate policy allow x --for 1h", "node dist/cli.js policy allow x --for 1h", "opengate lease grant --for 6h", "node dist/cli.js lease grant --for 6h",
];

/**
 * `opengate policy allow "<pattern>" --for <dur>`: add ONE timed `allow` rule to
 * the HOME policy file — never a project policy (ADR-005: only home may
 * loosen). It goes under the top-level `timedAllows` key (see
 * `Policy.timedAllows`), never into `rules`: an older gate or sync peer ignores
 * the key instead of reading an `expires` it does not know as "forever". Edits
 * the raw file like `prunePolicyFile` (every other key stays as written) and
 * replaces it atomically. With no file, the built-ins already run, so the new
 * file is `{default: <built-in default>, rules: [], timedAllows: [rule]}`.
 *
 * Throws (writes nothing) on a pattern that does not compile, a duration out of
 * range, a file the gate cannot read — it never replaces what it cannot parse —
 * and on a MATCH-EVERYTHING allow: tool `*`, whole-input field `""`, a pattern
 * that matches `""` or `"x"`, or one that matches the strings the gate's
 * self-protection rules fire on. A timed allow decides before every built-in;
 * one that matches everything would switch the built-ins off for its lifetime.
 */
export const TIMED_ALLOW_MAX_MS = 30 * 86_400_000;
export function addTimedAllow(opts: { home?: string; pattern: string; forMs: number; tool?: string; field?: string; now?: Date; anchor?: boolean }): TimedAllow {
  if (!opts.pattern.trim()) throw new Error("the pattern is empty");
  const re = compile(opts.pattern);
  if (!re) throw new Error("the pattern is not a valid regular expression");
  if (!Number.isFinite(opts.forMs) || opts.forMs < 1_000 || opts.forMs > TIMED_ALLOW_MAX_MS) throw new Error("--for must be between 1s and 30d");
  const field = opts.field ?? "command";
  const tool = opts.tool ?? "Bash";
  if (tool === "*" || field === "") throw new Error(`refused: tool "*" or a whole-input field matches everything — name the tool and the field (e.g. --tool Bash --field command)`);
  // Anchored to the whole command, and to one simple command: `[^;&|`$<>\\n\\r]*` stops a trailing `&& …`, a pipe, a substitution or a redirect from riding along. Only `command` is shell text.
  let stored = opts.pattern;
  if (opts.anchor !== false && field === "command") {
    const ci = stored.startsWith("(?i)");
    stored = `${ci ? "(?i)" : ""}^(?:${ci ? stored.slice(4) : stored})[^;&|\`$<>\\n\\r]*$`;
  }
  const storedRe = compile(stored);
  if (!storedRe) throw new Error("the pattern is not a valid regular expression");
  if (re.test("") || re.test("x") || storedRe.test("") || storedRe.test("x")) throw new Error("refused: the pattern is too broad — it matches everything (even an empty or one-letter input)");
  const probe = SELF_PROTECTION_PROBES.find((p) => re.test(p) || storedRe.test(p));
  if (probe) throw new Error(`refused: the pattern is too broad — it matches "${probe}", which the gate's own self-protection rules guard`);
  const path = policyPath(opts.home);
  let raw: { version: 1; default: Action; rules: Rule[]; timedAllows?: Rule[] };
  if (existsSync(path)) {
    if (!readPolicyFile(path)) throw new Error(`${path} is not a policy the gate can read; fix or move it first (nothing was written)`);
    raw = JSON.parse(readFileSync(path, "utf8")) as typeof raw;
  } else {
    raw = { version: 1, default: DEFAULT_POLICY.default, rules: [] };
  }
  const expires = new Date((opts.now ?? new Date()).getTime() + opts.forMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const rule: Rule = { tool, argMatches: { [field]: stored }, action: "allow", reason: `Temporary allow until ${expires} (opengate policy allow)`, expires };
  raw.timedAllows = [...(Array.isArray(raw.timedAllows) ? raw.timedAllows : []), rule];
  writeFileAtomic(path, JSON.stringify(raw, null, 2) + "\n");
  return { rule, path, index: raw.timedAllows.length - 1 };
}

/**
 * Record one ACP agent command in the home policy file (P4, `acp-proxy.ts`).
 * Same shape and the same reasoning as `upsertMcpUpstream` above: read the
 * RAW file (never `loadPolicy`'s built-in-default fallback), start fresh
 * with an empty rule set when there is nothing to read, and touch only
 * `acpAgents[name]`.
 */
export function upsertAcpAgent(home: string | undefined, name: string, argv: string[]): Policy {
  return editRawPolicy(home, (raw) => {
    const have = raw.acpAgents && typeof raw.acpAgents === "object" && !Array.isArray(raw.acpAgents) ? (raw.acpAgents as Record<string, unknown>) : {};
    raw.acpAgents = { ...have, [name]: argv };
    return true;
  }).policy;
}
