/**
 * One guarded job (decide-guard.ts), judged synchronously. The decision worker runs it where a runaway
 * pattern can be killed; `DecideGuard` runs it on the calling thread only when every pattern involved is
 * one we ship and the input is small (`DecideGuard.inline`).
 *
 * Imports are kept to what judging needs (policy, redact, approval text) — a worker pays for every module
 * it loads, and this one starts on the gate's critical path.
 */
import { BUILTIN_RULE_LIST, builtinIndex, decide, decideLayered, fileReader, matchingRateRules, type Policy, type Rule } from "./policy.ts";
import { approvalSummary } from "./approval-text.ts";
import { shellWriteTaint } from "./script-taint.ts";
import { judgeState } from "./judge.ts";
import { takeCheckpoint } from "./checkpoint.ts";
import type { GuardJob, GuardResult } from "./decide-guard.ts";

export function runJob(job: GuardJob): GuardResult {
  if (job.op === "summary") return { op: "summary", text: approvalSummary(job.toolName, job.toolInput, job.rule) };
  if (job.op === "judgeState") return { op: "judgeState", state: judgeState(job.toolName, job.toolInput) };
  if (job.op === "checkpoint") return { op: "checkpoint", checkpoint: takeCheckpoint(job.command, job.cwd, { home: job.home }) };
  const readFile = fileReader(job.cwd, undefined, job.tainted?.length ? new Set(job.tainted) : undefined);
  const decision = decideLayered(job.policy, job.projectPolicy, job.toolName, job.toolInput, job.counters, job.agent, readFile, job.nowMs);
  if (job.op === "layered") return { op: "layered", decision };
  // op "judge": also what the rate guards need (gate.ts evaluateRateGuards), so the main thread never runs a rule pattern.
  const homeOrdinary = decide(job.policy, job.toolName, job.toolInput, undefined, job.agent, readFile, job.nowMs);
  const rateHome = matchingRateRules(job.policy, job.toolName, job.toolInput, job.agent, readFile);
  const rateProject = job.projectPolicy ? matchingRateRules(job.projectPolicy, job.toolName, job.toolInput, job.agent, readFile) : [];
  // Script-like files a shell command writes: the gate records them (script-taint.ts) so a later call that runs one is judged by its text.
  const writes = shellWriteTaint(job.toolName, job.toolInput, job.cwd);
  return { op: "judge", decision, homeOrdinary, rateHome, rateProject, ...(writes.length ? { writes } : {}) };
}

/**
 * Which rules of a job ARE shipped rule objects. policy.ts recognises the built-ins by identity (deny-first
 * in `firstMatch`: a frozen copy in a policy file must stay where the operator put it, so content cannot
 * decide), and `postMessage` clones every rule into a fresh object — in the worker no rule was a built-in
 * any more, deny-first was off, and an earlier generic ask decided over a hard deny (audit CRITICAL-1,
 * 11.10.2026). So the identity crosses as an index into `BUILTIN_RULE_LIST`, per position: -1 for a rule
 * that is not a built-in object (an operator rule, a frozen copy), else its index.
 */
type ListMarks = { rules?: number[]; timedAllows?: number[] };
export type BuiltinMarks = { policy?: ListMarks; projectPolicy?: ListMarks; rule?: number };

const marksOf = (list: unknown): number[] | undefined => (Array.isArray(list) ? list.map(builtinIndex) : undefined);
const policyMarks = (p: Policy): ListMarks => ({ rules: marksOf(p.rules), timedAllows: marksOf(p.timedAllows) });

export function builtinMarks(job: GuardJob): BuiltinMarks {
  switch (job.op) {
    case "judge":
    case "layered":
      return { policy: policyMarks(job.policy), ...(job.projectPolicy ? { projectPolicy: policyMarks(job.projectPolicy) } : {}) };
    case "summary":
      return job.rule ? { rule: builtinIndex(job.rule) } : {};
    default:
      return {};
  }
}

let ownJson: string[] | undefined;
/** This thread's built-in at `k`, after checking the clone in hand is that rule byte for byte. */
function ownBuiltin(k: number, clone: unknown, where: string): Rule {
  const own = BUILTIN_RULE_LIST[k];
  ownJson ??= BUILTIN_RULE_LIST.map((r) => JSON.stringify(r));
  // Both threads load the same module, so this never differs; if it ever did, judging with a rule
  // other than the one the caller holds could loosen the verdict — refuse (the guard denies).
  if (!own || JSON.stringify(clone) !== ownJson[k]) throw new Error(`${where} is not built-in rule #${k} on the decision worker`);
  return own;
}

function restoreList(list: Rule[] | undefined, marks: number[] | undefined, where: string): Rule[] | undefined {
  if (!list || !marks) return list;
  if (marks.length !== list.length) throw new Error(`${where}: built-in marks do not fit the rule list`);
  return list.map((r, i) => (marks[i]! < 0 ? r : ownBuiltin(marks[i]!, r, `${where}[${i}]`)));
}

function restorePolicy(p: Policy, m: ListMarks | undefined, where: string): Policy {
  if (!m) return p;
  const out: Policy = { ...p, rules: restoreList(p.rules, m.rules, `${where}.rules`) ?? p.rules };
  if (p.timedAllows) out.timedAllows = restoreList(p.timedAllows, m.timedAllows, `${where}.timedAllows`);
  return out;
}

/**
 * The worker half of `builtinMarks`: the job with this thread's own built-in objects back in every marked
 * position, so the policy is judged exactly as the calling thread would judge it. Throws (the guard then
 * denies) when a mark does not fit.
 */
export function withOwnBuiltins(job: GuardJob, marks: BuiltinMarks | undefined): GuardJob {
  switch (job.op) {
    case "judge":
    case "layered":
      // Without marks the worker would judge clones and deny-first would be quietly off: refuse (the guard denies).
      if (!marks) throw new Error(`${job.op}: built-in marks are missing`);
      return {
        ...job,
        policy: restorePolicy(job.policy, marks.policy, "policy"),
        projectPolicy: job.projectPolicy ? restorePolicy(job.projectPolicy, marks.projectPolicy, "projectPolicy") : job.projectPolicy,
      };
    case "summary":
      return job.rule && marks?.rule !== undefined && marks.rule >= 0 ? { ...job, rule: ownBuiltin(marks.rule, job.rule, "rule") } : job;
    default:
      return job;
  }
}
