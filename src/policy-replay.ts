/**
 * `opengate gate replay --policy <file>` — what a policy change WOULD have
 * decided, over the calls this machine actually made.
 *
 * Policy engines keep test cases and simulation runs beside the policy. Ours
 * has the better input: every call the gate saw is in
 * the ledger. The home policy is the operator's to edit (never the agent's),
 * and until now the only way to learn what an edit does was to switch it on.
 *
 * Both policies are decided fresh on the same inputs — current vs candidate —
 * so a difference is the edit, not history (the policy in force a week ago may
 * already have been different). An input is rebuilt from the tool result that
 * followed the gate's decision (full input, up to the ledger's truncation);
 * a call that never ran (a deny) has only the gate's one-line summary, which
 * is enough for a shell command and is marked approximate. Budget (`when`)
 * and file-content (`fileMatches`) rules are not replayed: their state at the
 * time is gone. Read-only; the receipt carries counts and a hash of the file.
 */
import type { LedgerEvent } from "./ledger.ts";
import { decide, matchingRateRules, RANK, type Action, type Policy } from "./policy.ts";
import { rateScope, summarize } from "./gate.ts";
import { redact } from "./redact.ts";

export type ReplayInput = { eventId: number; ts: string; agent: string; cwd: string | null; toolName: string; input: unknown; approx: boolean };

/** Rebuild what each gated call asked for, oldest first. */
export function replayInputs(events: LedgerEvent[]): { inputs: ReplayInput[]; skipped: number } {
  const ordered = [...events].sort((a, b) => a.id - b.id);
  const waiting = new Map<string, Array<{ e: LedgerEvent; summary: string }>>();
  const matched = new Map<number, unknown>();
  for (const e of ordered) {
    if (!e.toolName) continue;
    const key = `${e.sessionId}\u0000${e.toolName}`;
    if (e.eventType === "GateDecision") {
      let summary = "";
      try { summary = String((JSON.parse(e.payload ?? "{}") as { summary?: unknown }).summary ?? ""); } catch { /* no summary */ }
      (waiting.get(key) ?? waiting.set(key, []).get(key)!).push({ e, summary });
      continue;
    }
    if (e.eventType !== "PostToolUse" && e.eventType !== "PostToolUseFailure") continue;
    const queue = waiting.get(key);
    if (!queue?.length) continue;
    let input: unknown;
    try { input = (JSON.parse(e.payload ?? "{}") as { tool_input?: unknown }).tool_input; } catch { continue; }
    const s = summarize(e.toolName, input);
    const at = queue.findIndex((g) => g.summary === s);
    if (at < 0) continue;
    matched.set(queue[at]!.e.id, input);
    queue.splice(0, at + 1); // earlier unmatched ones in this lane never ran
  }
  const inputs: ReplayInput[] = [];
  let skipped = 0;
  for (const e of ordered) {
    if (e.eventType !== "GateDecision" || !e.toolName) continue;
    if (matched.has(e.id)) {
      inputs.push({ eventId: e.id, ts: e.ts, agent: e.agent, cwd: e.cwd, toolName: e.toolName, input: matched.get(e.id), approx: false });
      continue;
    }
    // Never ran (denied, or refused at the dialog): a shell summary still carries the command.
    let summary = "";
    try { summary = String((JSON.parse(e.payload ?? "{}") as { summary?: unknown }).summary ?? ""); } catch { /* none */ }
    const prefix = `${e.toolName}: `;
    if (e.toolName === "Bash" && summary.startsWith(prefix)) {
      inputs.push({ eventId: e.id, ts: e.ts, agent: e.agent, cwd: e.cwd, toolName: e.toolName, input: { command: summary.slice(prefix.length) }, approx: true });
    } else {
      skipped++;
    }
  }
  inputs.sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId - b.eventId);
  return { inputs, skipped };
}

export type Transition = { from: Action; to: Action; n: number; loosens: boolean; examples: Array<{ eventId: number; text: string }> };
export type ReplayReport = { calls: number; skipped: number; approx: number; changed: number; loosened: number; transitions: Transition[]; rate: { current: { ask: number; deny: number }; candidate: { ask: number; deny: number } } };

const EXAMPLES = 3;

function replayOne(inputs: ReplayInput[], policy: Policy, clock: number): { decisions: Map<number, Action>; rate: { ask: number; deny: number }; timed: Map<number, string> } {
  const queues = new Map<string, number[]>();
  const decisions = new Map<number, Action>();
  const rate = { ask: 0, deny: 0 };
  // Calls decided by a live timed allow (Rule.expires), with the instant it lapses.
  const timed = new Map<number, string>();
  for (const x of [...inputs].sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId - b.eventId)) {
    // The wall clock, once per replay: a timed allow is judged as it would be NOW (a candidate is adopted now, not at the call's time).
    const verdict = decide(policy, x.toolName, x.input, undefined, x.agent, undefined, clock);
    const ordinary = verdict.action;
    if (verdict.rule?.action === "allow" && typeof verdict.rule.expires === "string") timed.set(x.eventId, verdict.rule.expires);
    if (ordinary === "deny") { decisions.set(x.eventId, ordinary); continue; }
    let action: Action = ordinary;
    const now = Date.parse(x.ts);
    // The same semantics as the live guard (gate.ts evaluateRateGuards): every
    // matched rule is checked, a full deny bucket wins over a full ask bucket,
    // a call that may run (admitted or asked about) is counted in every bucket,
    // the bucket is the project, and a `tool: "*"` rule is one bucket for all tools.
    const scope = rateScope(x.cwd);
    const matched = matchingRateRules(policy, x.toolName, x.input, x.agent).map((rr) => {
      const key = `${x.agent}\u0000${scope ?? "\u0000"}\u0000${rr.rule.tool === "*" ? "*" : x.toolName}\u0000${rr.id}`;
      const queue = queues.get(key) ?? queues.set(key, []).get(key)!;
      const lower = now - rr.rule.rate!.window_s * 1000;
      while (queue.length && queue[0]! <= lower) queue.shift();
      return { rr, queue, full: queue.length >= rr.rule.rate!.max };
    });
    const full = matched.filter((m) => m.full);
    const rateAction: "ask" | "deny" | null = full.some((m) => m.rr.rule.action !== "ask") ? "deny" : full.length ? "ask" : null;
    if (rateAction) {
      rate[rateAction]++;
      if (RANK[rateAction] > RANK[action]) action = rateAction;
    }
    // A breached deny never runs and never extends a window; anything else may run.
    if (rateAction !== "deny") for (const m of matched) m.queue.push(now);
    decisions.set(x.eventId, action);
  }
  return { decisions, rate, timed };
}

export function replayRatePolicies(inputs: ReplayInput[], current: Policy, candidate: Policy, skipped = 0, nowMs: number = Date.now()): ReplayReport {
  const currentRun = replayOne(inputs, current, nowMs);
  const candidateRun = replayOne(inputs, candidate, nowMs);
  const byKey = new Map<string, Transition>();
  let changed = 0;
  let loosened = 0;
  for (const x of inputs) {
    // No counters and no file reader: `when` and `fileMatches` rules cannot match here (stated in the report).
    const a = currentRun.decisions.get(x.eventId)!;
    const b = candidateRun.decisions.get(x.eventId)!;
    if (a === b) continue;
    changed++;
    const loosens = RANK[b] < RANK[a];
    if (loosens) loosened++;
    const key = `${a}>${b}`;
    const t = byKey.get(key) ?? byKey.set(key, { from: a, to: b, n: 0, loosens, examples: [] }).get(key)!;
    t.n++;
    const until = candidateRun.timed.get(x.eventId);
    if (t.examples.length < EXAMPLES) t.examples.push({ eventId: x.eventId, text: summarize(x.toolName, x.input).slice(0, 140) + (x.approx ? " (from summary)" : "") + (until && b === "allow" ? ` (timed until ${until})` : "") });
  }
  const transitions = [...byKey.values()].sort((p, q) => Number(q.loosens) - Number(p.loosens) || q.n - p.n);
  return { calls: inputs.length, skipped, approx: inputs.filter((x) => x.approx).length, changed, loosened, transitions, rate: { current: currentRun.rate, candidate: candidateRun.rate } };
}

export const replayPolicies = replayRatePolicies;

/** `labels`: a synced change (sync S3) is replayed as before → after, not as "in force" → candidate. */
export function renderReplay(r: ReplayReport, days: number, file: string, labels: { title?: string; than?: string; footer?: string } = {}): string {
  const out = [
    `Policy replay — ${redact(labels.title ?? `${file} against the policy in force`)}, over ${r.calls} gated call(s) from the last ${days} day(s)`,
    `  ${r.changed} would be decided differently${r.loosened ? ` — ${r.loosened} of them LOOSER than ${labels.than ?? "today"}` : ""}.`,
    `  Candidate rate guards: ${r.rate.candidate.deny} deny, ${r.rate.candidate.ask} ask.`,
  ];
  for (const t of r.transitions) {
    out.push("", `  ${t.from} → ${t.to}  ${t.n}${t.loosens ? "   ⚠ loosens" : ""}`);
    for (const ex of t.examples) out.push(`    #${ex.eventId}  ${redact(ex.text)}`);
  }
  out.push(
    "",
    `  Not replayed: budget (\`when\`) and file-content (\`fileMatches\`) rules — their state at the time is gone.${r.skipped ? ` ${r.skipped} call(s) had no recoverable input.` : ""}${r.approx ? ` ${r.approx} shell call(s) rebuilt from the gate's 300-character summary.` : ""}`,
    `  ${labels.footer ?? "Nothing was changed. To adopt the file, copy it over your home policy yourself."}`,
  );
  return out.join("\n");
}
