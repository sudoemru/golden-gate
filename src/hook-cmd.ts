/**
 * The recorder (`opengate hook`) and the process helpers the gate shares with it.
 *
 * Lives outside cli.ts on purpose: cli.ts statically imports ~140 modules (2.8 MB of JS) and every tool
 * call pays to load them. The two commands that run on EVERY tool call (`hook`, `gate`) import only what
 * their path needs; anything rare (prompt hints, routing, session approval codes) is a dynamic import.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Ledger, opengateHome, type EventInput } from "./ledger.ts";
import { recordHarnessPid } from "./proc-tree.ts";
import { OUTPUT_FIELDS, parseClaudeHook, parseCopilotHook, parseAntigravityHook, redactOutput, withoutOutput, type OutputFindings } from "./hook.ts";
import { KnownValueScanner, envSecretValues } from "./taint.ts";
import { AGENT_NAME, bindHarnessIdentity } from "./agents.ts";
import { redact } from "./redact.ts";
import { DISTILL_MARKER } from "./distill-marker.ts";
import { contentless, recordingOff } from "./norecord.ts";
import { addressedOutput } from "./output-screen.ts";
import { injectionTaintOf, taintEnabled } from "./injection-taint.ts";

/** Where the recorder's stdout goes. The warm daemon swaps `write` for the length of one (serialised) request. */
export const sink: { write: (s: string) => void } = { write: (s) => { process.stdout.write(s); } };

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function logError(err: unknown): void {
  try {
    mkdirSync(opengateHome(), { recursive: true });
    appendFileSync(join(opengateHome(), "error.log"), `${new Date().toISOString()} ${String(err)}\n`);
  } catch {
    /* a failing error log must not become a second failure */
  }
}

/** Recording must never break the operator's agent session: exit 0 always. */
export async function cmdHook(argv: string[], rawIn?: string, opts: { startedAt?: number } = {}): Promise<void> {
  // The instant the agent started waiting for this hook, on performance.now()'s scale: process start (0) on the cold
  // path, the request's arrival in the warm daemon. The prompt hint's hard budget (K11) is counted from here.
  const startedAt = opts.startedAt ?? performance.now();
  const flag = (name: string): string | undefined => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (name: string): boolean => argv.includes(`--${name}`);
  // Distillation runs `claude -p`, which is itself a Claude Code session with
  // our hooks installed. Recording it would make the brain distil the noise of
  // its own last run, and the redundancy figures would count our own reads as
  // the operator's waste.
  if (process.env[DISTILL_MARKER]) return;
  try {
    const raw = rawIn ?? await readStdin();
    // Only Copilot and Antigravity need their own mapper: their field names
    // (toolName/toolArgs, toolCall{name,args}) differ from Claude Code's.
    // Gemini's stdin matches Claude Code's field for field (measured,
    // docs/plans/2026-09-16-gemini-copilot-contracts.md), so it is wired bare
    // and takes the default path below, unchanged.
    const harness = flag("harness");
    attributeHarness(harness);
    const event = harness === "copilot"
      ? parseCopilotHook(raw, "postToolUse")
      : harness === "antigravity"
        ? parseAntigravityHook(raw, "PostToolUse")
        : parseClaudeHook(raw);
    if (!event) {
      logError(`unparseable hook input (${raw.length} bytes)`);
      return;
    }
    // Cold path only (a warm daemon is not the harness's child): note which harness process this session runs in, so the kill switch can stop its children.
    if (rawIn === undefined) recordHarnessPid(opengateHome(), { session: event.sessionId, agent: event.agent });
    const ledger = new Ledger();
    const found: { value: OutputFindings | null } = { value: null };
    // An opted-out project (norecord.ts) leaves a contentless row and nothing
    // derived from its content: no output screening, no prompt hint.
    if (recordingOff(event.cwd)) {
      ledger.append(contentless(event));
      await approveSessionPrompt(ledger, event, harness);
      ledger.close();
      return;
    }
    const stored = ledger.append(scanOutput(event, found));
    recordAgentUsage(ledger, event, stored.id);
    await approveSessionPrompt(ledger, event, harness);
    // The screens below read the output as it came: the event object, not the stored row.
    flagAddressedOutput(ledger, event, stored.id);
    markUntrusted(ledger, event, stored.id);
    noteSecretInOutput(ledger, event, stored.id, found);
    if (has("hint")) { await hintOnPrompt(ledger, event, stored.id, startedAt); await routeOnPrompt(ledger, event, stored.id); }
    ledger.close();
  } catch (err) {
    logError(err);
  }
}

/**
 * A hook payload that carried a cost or token figure leaves one `AgentUsage` receipt under the acting agent, which the
 * per-agent budget sums (agent-budget.ts, ADR-038). No figure, no event; fail-open like the rest of the recorder.
 */
function recordAgentUsage(ledger: Ledger, event: EventInput, sourceId: number): void {
  try {
    const p = event.payload as { cost_usd?: unknown; usage_tokens?: unknown } | undefined;
    const costUsd = typeof p?.cost_usd === "number" ? p.cost_usd : undefined;
    const tokens = typeof p?.usage_tokens === "number" ? p.usage_tokens : undefined;
    if (costUsd === undefined && tokens === undefined) return;
    ledger.append({ agent: event.agent, sessionId: event.sessionId, eventType: "AgentUsage", toolName: event.toolName, cwd: event.cwd ?? null, payload: { ...(costUsd !== undefined ? { costUsd } : {}), ...(tokens !== undefined ? { tokens } : {}), source: sourceId } });
  } catch (err) {
    logError(err);
  }
}

/**
 * Only a human-authored, main-thread Claude Code UserPromptSubmit can turn a
 * pending session ask into a one-time approval. This remains on the recorder's
 * fail-open side: a write failure records no approval and prints no success,
 * so the next gate lookup fails closed.
 */
async function approveSessionPrompt(ledger: Ledger, event: EventInput, harness: string | undefined): Promise<void> {
  try {
    if (harness && harness !== "claude-code") return;
    if (event.eventType !== "UserPromptSubmit") return;
    const p = event.payload as { prompt?: unknown; agent_id?: unknown } | undefined;
    if (typeof p?.prompt !== "string") return;
    const { APPROVAL_TTL_MS, SessionApprovalStore } = await import("./session-approval.ts");
    const result = new SessionApprovalStore(ledger).approvePrompt({
      agent: event.agent,
      sessionId: event.sessionId,
      cwd: event.cwd ?? null,
      prompt: p.prompt,
      ...(typeof p.agent_id === "string" ? { agentId: p.agent_id } : {}),
    });
    // The harness puts this in front of the model, which tells the human; silence left it guessing (03.10).
    const said: Partial<Record<typeof result.status, string>> = {
      approved: `Golden Gate recorded one-time approval ${result.code}; retry only the identical call.`,
      expired: `Golden Gate: code ${result.code} has expired (codes last ${APPROVAL_TTL_MS / 60_000} minutes); nothing was approved. Retry the call for a new code and ask the operator again.`,
      missed: `Golden Gate: no pending code ${result.code} in this session; nothing was approved. Three wrong codes void every pending one.`,
      voided: `Golden Gate: a third wrong code; every pending code in this session is void. Retry the call for a new code.`,
    };
    const line = said[result.status];
    if (line && result.code) sink.write(`${redact(line)}\n`);
  } catch (err) {
    logError(err);
  }
}

/**
 * `--hint` (opt-in, wired by nothing yet): on UserPromptSubmit, one line to
 * stdout when the brain plainly knows the topic — the harness puts a
 * UserPromptSubmit hook's stdout in front of the model. A pointer, never a
 * fact (prompt-hint.ts). The receipt records that a hint was offered and how
 * big it claimed to be, so "did the agent then recall?" can be counted per
 * session. Fail-open like everything else here.
 */
async function hintOnPrompt(ledger: Ledger, event: EventInput, storedId: number, startedAt: number): Promise<void> {
  // K11: a hint that is not ready inside the budget is dropped, with a receipt saying where the time ran out. The clock
  // is looked at between stages and every 256 facts (one SQLite statement cannot be interrupted), so the overshoot is
  // one such step. OPENGATE_HINT_BUDGET_MS can only shorten it.
  const asked = Number(process.env.OPENGATE_HINT_BUDGET_MS);
  const budgetMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, HINT_BUDGET_DEFAULT_MS) : HINT_BUDGET_DEFAULT_MS;
  const expired = (): boolean => performance.now() - startedAt > budgetMs;
  try {
    if (event.eventType !== "UserPromptSubmit") return;
    const prompt = (event.payload as { prompt?: unknown } | undefined)?.prompt;
    if (typeof prompt !== "string") return;
    if (expired()) { hintBudgetReceipt(ledger, event, storedId, budgetMs, startedAt, "before the hint"); return; }
    const [{ MemoryStore }, { promptHint, promptFacts, HintBudgetExceeded }, { recallReceipt }] = await Promise.all([import("./memory.ts"), import("./prompt-hint.ts"), import("./recall.ts")]);
    const store = new MemoryStore(ledger);
    // Facts mode is the default since 24.09 (measurement.md 5.49); OPENGATE_HINT=pointer keeps the old one line.
    if (process.env.OPENGATE_HINT !== "pointer") {
      // Staleness is looked up for the candidate facts only (prompt-hint.ts StalenessSource). Reading every write event and
      // every receipt any fact cites, up front, was ~1.7 s of this hook on a 9,340-fact brain (measurement.md §5.97).
      let found: ReturnType<typeof promptFacts>;
      try {
        found = promptFacts(store, prompt, { staleness: ledger, cwd: event.cwd ?? undefined, expired });
      } catch (err) {
        if (!(err instanceof HintBudgetExceeded)) throw err;
        hintBudgetReceipt(ledger, event, storedId, budgetMs, startedAt, err.stage);
        return;
      }
      if (!found) return;
      sink.write(`${found.text}\n`);
      ledger.append({
        agent: event.agent, sessionId: event.sessionId, eventType: "PromptHint", cwd: event.cwd ?? null,
        payload: { prompt: storedId, mode: "facts", facts: found.matched, returned: found.facts.map((f) => f.id), terms: found.terms, tokens: found.tokens },
      });
      recallReceipt(ledger, {
        sessionId: event.sessionId, query: found.terms.join(" "), via: "hint", cwd: event.cwd ?? null,
        // The hint applied its own, tighter budget; the receipt records what it handed over.
        fit: { kept: found.facts.map((f) => ({ id: f.id, kind: "fact" as const, content: f.content, confidence: 0, sources: f.sources, stale: false })), dropped: [], tokens: found.tokens },
      });
      return;
    }
    const hint = promptHint(store, prompt);
    if (!hint) return;
    sink.write(`${redact(hint.line)}\n`);
    ledger.append({
      agent: event.agent, sessionId: event.sessionId, eventType: "PromptHint", cwd: event.cwd ?? null,
      payload: { prompt: storedId, facts: hint.facts, terms: hint.terms },
    });
  } catch (err) {
    logError(err);
  }
}

/** Mirrors prompt-hint.ts HINT_BUDGET_MS without loading that module on every hook run. */
const HINT_BUDGET_DEFAULT_MS = 800;

/** The hint was dropped for time: countable (`hint --usage`, latency), and it names the stage — never the prompt. */
function hintBudgetReceipt(ledger: Ledger, event: EventInput, storedId: number, budgetMs: number, startedAt: number, stage: string): void {
  try {
    ledger.append({
      agent: event.agent, sessionId: event.sessionId, eventType: "HintBudgetExceeded", cwd: event.cwd ?? null,
      payload: { prompt: storedId, budget_ms: budgetMs, elapsed_ms: Math.round(performance.now() - startedAt), stage },
    });
  } catch (err) {
    logError(err);
  }
}

/**
 * R2 (route.ts): one line pointing a sweep or a trace at the lane that takes
 * them, only when the home policy sets `routing.hint` — the 04.10 replay did
 * not justify it on by default. Evidence comes from the incremental cache
 * (~1 ms warm). A RouteHint receipt makes uptake countable (`route --usage`).
 */
async function routeOnPrompt(ledger: Ledger, event: EventInput, storedId: number): Promise<void> {
  try {
    if (event.eventType !== "UserPromptSubmit") return;
    const prompt = (event.payload as { prompt?: unknown } | undefined)?.prompt;
    if (typeof prompt !== "string") return;
    const [{ cachedEvidence, routeHint, routingConfig }, { loadPolicy }] = await Promise.all([import("./route.ts"), import("./policy.ts")]);
    const cfg = routingConfig(loadPolicy());
    if (!cfg.hint) return;
    const now = Date.now();
    const h = routeHint(prompt, { evidence: cachedEvidence(ledger, join(opengateHome(), "lane-evidence.json"), now), priors: cfg.priors, now });
    if (!h) return;
    const line = redact(h.line);
    sink.write(`${line}\n`);
    ledger.append({
      agent: "opengate", sessionId: event.sessionId, eventType: "RouteHint", cwd: event.cwd ?? null,
      payload: { prompt: storedId, class: h.class, cues: h.cues, lane: h.lane, tokens: Math.ceil(line.length / 4) },
    });
  } catch (err) {
    logError(err);
  }
}

/**
 * The event as it is stored: a tool's output with secrets masked (hook.ts `redactOutput`). The scan is on the
 * recorder's fail-open side in the only sense that matters to the session — it never throws into it — but a scan that
 * fails does not fall back to writing the output raw: the event is stored without its output and the error is logged.
 */
export function scanOutput(
  event: EventInput,
  found: { value: OutputFindings | null },
  scan: (payload: unknown) => ReturnType<typeof redactOutput> = (payload) => redactOutput(payload, new KnownValueScanner(envSecretValues(process.env))),
): EventInput {
  if (!event.payload || typeof event.payload !== "object") return event;
  const p = event.payload as Record<string, unknown>;
  if (!OUTPUT_FIELDS.some((f) => p[f] !== undefined)) return event;
  try {
    const r = scan(event.payload);
    found.value = r.found;
    return r.found ? { ...event, payload: r.payload } : event;
  } catch (err) {
    logError(err);
    return { ...event, payload: withoutOutput(event.payload) };
  }
}

/**
 * A secret a tool printed leaves a receipt next to the event it was masked in: which classes and how many, never the
 * text. It is the operator's cue to rotate: masking the ledger's copy does not take the value back from the model's
 * context or the harness's own transcript.
 */
function noteSecretInOutput(ledger: Ledger, event: EventInput, storedId: number, found: { value: OutputFindings | null }): void {
  try {
    if (!found.value) return;
    ledger.append({
      agent: event.agent, sessionId: event.sessionId, eventType: "SecretInOutput", toolName: event.toolName ?? null, cwd: event.cwd ?? null,
      payload: { event: storedId, classes: found.value.classes, total: found.value.total },
    });
  } catch (err) {
    logError(err);
  }
}

/**
 * Someone else's text that talks TO the agent leaves a receipt next to the
 * output it was found in. Flag-only and fail-open like the recorder it lives
 * in: it never blocks, prints nothing into the session, asks no model. The
 * receipt names the event and the kind of phrasing — never the text, which is
 * already in the event it points at.
 */
function flagAddressedOutput(ledger: Ledger, event: EventInput, storedId: number): void {
  try {
    const kind = addressedOutput(event);
    if (!kind) return;
    ledger.append({
      agent: event.agent, sessionId: event.sessionId, eventType: "OutputFlagged", toolName: event.toolName ?? null, cwd: event.cwd ?? null,
      payload: { event: storedId, kind, via: "prefilter" },
    });
  } catch (err) {
    logError(err);
  }
}

/**
 * Prompt-injection taint (injection-taint.ts): a tool result that carries instruction-like text from an outside source
 * leaves an `UntrustedContentSeen` receipt; the gate reads it for the next calls of this session and asks before a risky
 * one. Names the source and the kinds, never the text (that is in the event it points at). Fail-open like the recorder.
 */
function markUntrusted(ledger: Ledger, event: EventInput, storedId: number): void {
  try {
    if (event.eventType !== "PostToolUse" || !taintEnabled()) return;
    const t = injectionTaintOf(event);
    if (!t) return;
    ledger.append({
      agent: event.agent, sessionId: event.sessionId, eventType: "UntrustedContentSeen", toolName: event.toolName ?? null, cwd: event.cwd ?? null,
      payload: { event: storedId, source: redact(t.source), cls: t.cls, kinds: t.kinds },
    });
  } catch (err) {
    logError(err);
  }
}

/**
 * A command wired as `--harness <name>` speaks for that harness: the harness is bound from the adapter that delivered
 * the call, an explicit OPENGATE_AGENT is kept only as a persona label when it agrees (agents.ts, bindHarnessIdentity),
 * and without one the harness name is the agent, so Codex's events stop being filed under the default agent.
 * `bare`: the wiring that carries no flag IS Claude Code's (the gate), so it binds to that.
 */
export function attributeHarness(harness: string | undefined, bare?: string): void {
  const bound = harness ?? bare;
  if (bound === undefined) return;
  // A bare wiring only binds the harness and rejects forged harness names; it does not rename an unlabelled agent.
  const wasUnset = !process.env.OPENGATE_AGENT;
  bindHarnessIdentity(bound, process.env);
  if (harness === undefined && wasUnset) delete process.env.OPENGATE_AGENT;
}
