/**
 * The ACP proxy: sits between an editor (Zed, JetBrains, …) and a coding
 * agent, speaking the Agent Client Protocol (JSON-RPC 2.0 over stdio,
 * agentclientprotocol.com). ACP has no plugin system of its own, so the
 * interception point is the CLIENT ROLE itself: the editor launches this
 * process exactly as it would launch the agent, we spawn the real agent as a
 * subprocess, and every message crosses through us in both directions.
 *
 * Unlike `mcp-proxy.ts`, this is genuinely BIDIRECTIONAL: the editor calls
 * the agent (`initialize`, `session/new`, `session/prompt`, `session/cancel`),
 * but the agent also calls BACK into the editor (`session/update`,
 * `session/request_permission`, `fs/*`, `terminal/*`). Two independent
 * pending-request maps track "a request we forwarded to the editor, waiting
 * on its reply" and "a request we forwarded to the agent, waiting on its
 * reply" — the two never collide because each is only ever consulted against
 * responses arriving from the peer it was sent to.
 *
 * Exactly three interceptions, per the brief (docs/plans/2026-09-17-p4-acp-proxy-brief.md):
 *
 *  1. `session/update` notifications carrying tool-call state are recorded
 *     (fail-open) and then forwarded to the editor unchanged, whether or not
 *     the recording succeeded.
 *  2. `session/request_permission` requests go through `decide()`. A `deny`
 *     is answered to the AGENT directly — the editor is never bothered —
 *     by selecting a reject/deny option out of the ones the agent offered
 *     (or `cancelled` if none look like one). Anything else (`allow`, `ask`,
 *     or a `route` with nowhere to put the rewrite) is relayed to the editor
 *     exactly as received; the editor's own answer is final, never loosened.
 *     Every branch writes a `GateDecision`.
 *  3. Everything else — `initialize`, `session/new` (whose response's
 *     `sessionId` is captured for later receipts), `session/prompt`,
 *     `session/cancel`, `fs/*`, `terminal/*`, and any method this version
 *     does not know about — is transparent in both directions.
 *
 * The protocol defines no timeout for `session/request_permission`. Silence
 * from the editor for `deadlineMs` (120s default, injectable) is answered
 * `cancelled` to the agent and receipted with reason "editor timeout" — we
 * close a gap the protocol leaves open, we do not pretend it was specified.
 *
 * Recorder fail-open, gate fail-closed, same split as everywhere else in this
 * product: a ledger write failure never changes a decision. An agent crash
 * ends the connection with a JSON-RPC error to the editor, never silence.
 */
import { spawn } from "node:child_process";
import { redact, redactValue } from "./redact.ts";
import { haltDenial, type ActiveHalt } from "./halt.ts";
import { decideLayered, type Decision, type Policy } from "./policy.ts";
import { overlayDecision } from "./lease.ts";
import { GuardFailure, GuardTimeout, type DecideGuard } from "./decide-guard.ts";
import type { Counters, EventInput } from "./ledger.ts";

type JsonRpc = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

const isResponse = (m: JsonRpc): boolean => m.result !== undefined || m.error !== undefined;

/** Newline-delimited JSON-RPC framing. Reimplemented here rather than shared
 * with `mcp-proxy.ts` — the two proxies talk to entirely different peers and
 * must never share mutable state; this generator has none, but keeping each
 * proxy self-contained is the house habit. */
async function* readLines(stream: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield line;
    }
  }
}

export type Peer = { write: (line: string) => void; lines: AsyncIterable<string> };
export type AgentHandle = { peer: Peer; kill: () => void; onExit: (cb: (code: number | null) => void) => void };

/** Spawn the real ACP agent as a child process. Exported so a test can point
 * it at a fixture script instead of a real coding agent. */
export function spawnAgent(argv: string[], env: Record<string, string | undefined> = process.env): AgentHandle {
  const child = spawn(argv[0]!, argv.slice(1), { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
  const peer: Peer = {
    write: (line) => {
      try {
        child.stdin.write(line + "\n");
      } catch { /* a dead pipe is covered by the exit handler, not here */ }
    },
    lines: readLines(child.stdout),
  };
  return {
    peer,
    kill: () => { try { child.kill(); } catch { /* already gone */ } },
    onExit: (cb) => {
      child.on("exit", (code) => cb(code));
      child.on("error", () => cb(1));
    },
  };
}

/** 120s — the same ceiling `gate.ts`/`mcp-proxy.ts` use. The ACP spec defines
 * no timeout for `session/request_permission` at all; this is us closing that
 * gap, not the protocol's own number. */
export const ACP_PROXY_DEADLINE_MS = 120_000;

const TIMED_OUT = Symbol("acp-proxy-editor-timeout");

async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type AcpProxyDeps = {
  /** The kill switch (halt.ts), read per request: while it holds, every permission request is answered as a deny. */
  halt?: () => ActiveHalt | null;
  /** Runs the rule patterns in a worker under a hard deadline (decide-guard.ts); a timeout or a lost worker is answered as a deny. `opengate acp` always sets it. */
  guard?: DecideGuard;
  /** Names the ledger's `agent` column (`acp:<name>`) and the `fix` hint doctor prints. */
  name: string;
  agentArgv: string[];
  policy: Policy;
  projectPolicy?: Policy | null;
  ledger?: {
    append(e: EventInput): unknown;
    counters?(sessionId: string, cwd: string | null, now?: Date): Counters;
  };
  /** The editor's side of the stdio connection — our own process's stdin/stdout in production. */
  editorIn: AsyncIterable<Buffer | string>;
  editorOut: { write: (s: string) => void };
  env?: Record<string, string | undefined>;
  deadlineMs?: number;
  /** Injectable so tests can point at a fixture ACP agent instead of a real one. */
  spawnAgent?: (argv: string[], env: Record<string, string | undefined>) => AgentHandle;
};

export type AcpProxyResult = { reason: "editor-closed" | "agent-exited"; code: number | null };

/** A reject/deny-shaped option out of the ones the agent itself offered, if
 * any — never invented, never a rewrite of the agent's own list. Prefers the
 * protocol's own `kind: "reject_once"`, falls back to a name that reads as
 * deny/reject for an agent that did not set `kind`. */
function findRejectOption(options: unknown): { optionId: string } | null {
  if (!Array.isArray(options)) return null;
  const byKind = options.find((o) => o && typeof o === "object" && (o as { kind?: unknown }).kind === "reject_once");
  if (byKind) return { optionId: String((byKind as { optionId: unknown }).optionId) };
  const byName = options.find((o) => o && typeof o === "object" && /deny|reject/i.test(String((o as { name?: unknown }).name ?? "")));
  if (byName) return { optionId: String((byName as { optionId: unknown }).optionId) };
  return null;
}

/** Run one ACP proxy connection to completion: either the editor's stdin
 * closes (a normal end of session), or the agent subprocess exits (a crash,
 * or its own clean exit) — whichever happens first. Never hangs: every
 * request we are still waiting on when the connection ends is answered with
 * an error rather than left pending forever. */
export async function runAcpProxy(deps: AcpProxyDeps): Promise<AcpProxyResult> {
  const spawnFn = deps.spawnAgent ?? spawnAgent;
  const { peer: agent, kill, onExit } = spawnFn(deps.agentArgv, deps.env ?? process.env);
  const deadline = deps.deadlineMs ?? ACP_PROXY_DEADLINE_MS;

  let alive = true;
  let sessionId: string | null = null;

  const pendingToEditor = new Map<string | number, (msg: JsonRpc) => void>();
  const pendingToAgent = new Map<string | number, (msg: JsonRpc) => void>();

  function record(e: EventInput): void {
    try {
      deps.ledger?.append(e);
    } catch { /* recorder fail-open: a ledger failure never changes a decision */ }
  }

  const agentWrite = (msg: unknown): void => agent.write(JSON.stringify(msg));
  const editorWrite = (msg: unknown): void => deps.editorOut.write(JSON.stringify(msg) + "\n");

  /** Forward `msg` to `write`, tracked in `pending` if it expects a reply
   * (has an `id`); resolves once that reply arrives, or immediately for a
   * notification. Shared shape for both directions — the map and the
   * transport are the only things that differ. */
  function relay(write: (m: unknown) => void, pending: Map<string | number, (m: JsonRpc) => void>, notRunning: () => boolean, notRunningMessage: string): (msg: JsonRpc) => Promise<JsonRpc> {
    return (msg: JsonRpc): Promise<JsonRpc> => {
      if (notRunning()) return Promise.resolve({ jsonrpc: "2.0", error: { code: -32000, message: notRunningMessage } });
      return new Promise((resolve) => {
        if (msg.id !== undefined) pending.set(msg.id, resolve);
        try {
          write(msg);
        } catch {
          if (msg.id !== undefined) pending.delete(msg.id);
          resolve({ jsonrpc: "2.0", error: { code: -32000, message: "opengate: could not write to the peer" } });
          return;
        }
        if (msg.id === undefined) resolve({ jsonrpc: "2.0" });
      });
    };
  }

  const sendToAgent = relay(agentWrite, pendingToAgent, () => !alive, "opengate: the ACP agent is not running");
  const sendToEditor = relay(editorWrite, pendingToEditor, () => false, "opengate: could not reach the editor");

  const agentExited = new Promise<{ code: number | null }>((resolve) => {
    onExit((code) => {
      alive = false;
      for (const resolve2 of pendingToAgent.values()) {
        resolve2({ jsonrpc: "2.0", error: { code: -32000, message: "opengate: the ACP agent exited" } });
      }
      pendingToAgent.clear();
      resolve({ code });
    });
  });

  // ── interception 1: session/update ──────────────────────────────────────
  function handleSessionUpdate(msg: JsonRpc): void {
    const params = (msg.params ?? {}) as { sessionId?: string; update?: Record<string, unknown> };
    const update = params.update ?? {};
    const discriminator = update.sessionUpdate;
    const isToolCall = discriminator === "tool_call" || discriminator === "tool_call_update" || typeof update.toolCallId === "string";
    if (isToolCall) {
      const kind = typeof update.kind === "string" ? update.kind : "unknown";
      record({
        agent: `acp:${deps.name}`,
        sessionId: sessionId ?? params.sessionId ?? "acp-proxy",
        eventType: "PostToolUse",
        toolName: kind,
        payload: redactValue({ title: update.title, rawInput: update.rawInput, status: update.status, locations: update.locations }),
      });
    }
    // Forwarded unchanged regardless of whether it was a tool-call update or
    // recording succeeded — this proxy never edits what the agent tells the
    // editor, and a ledger failure must never be felt by the session.
    editorWrite(msg);
  }

  // ── interception 2: session/request_permission ──────────────────────────
  async function handlePermission(msg: JsonRpc): Promise<void> {
    const params = (msg.params ?? {}) as {
      sessionId?: string;
      toolCall?: { kind?: string; title?: string; rawInput?: unknown; locations?: unknown };
      options?: unknown;
    };
    const toolCall = params.toolCall ?? {};
    const kind = typeof toolCall.kind === "string" ? toolCall.kind : "unknown";
    const policyTool = `acp:${kind}`;
    const toolInput = { rawInput: toolCall.rawInput, title: toolCall.title, locations: toolCall.locations };

    let counters: Counters | undefined;
    try {
      counters = deps.ledger?.counters?.(sessionId ?? "acp-proxy", null);
    } catch { /* a counters failure just skips when-rules, never fatal */ }
    const sid = sessionId ?? "acp-proxy";
    let decision: Decision;
    let guardFailure: Record<string, unknown> | undefined;
    try {
      decision = deps.guard
        ? (await deps.guard.run({ op: "layered", policy: deps.policy, projectPolicy: deps.projectPolicy ?? null, toolName: policyTool, toolInput, counters, agent: undefined, cwd: null, nowMs: Date.now() })).decision
        : decideLayered(deps.policy, deps.projectPolicy ?? null, policyTool, toolInput, counters, undefined, undefined, Date.now());
    } catch (err) {
      // Fail closed: the agent is told no without bothering the editor, exactly as for a policy deny. Any failure, not
      // just the guard's own (todo #110): a non-guard error used to escape, and the agent waited forever for an answer.
      const message = err instanceof Error ? err.message : String(err);
      decision = { action: "deny", rule: null, reason: redact(err instanceof GuardFailure ? err.denial : `decision could not be made (unexpected error: ${message}) — denied to stay closed`) };
      guardFailure = err instanceof GuardTimeout ? { timeout: { stage: err.message, ms: err.ms } }
        : err instanceof GuardFailure ? { guard: { failed: "unavailable", stage: redact(err.message) } }
        : { error: redact(message) };
    }

    const haltedNow = deps.halt?.();
    if (decision.action !== "allow") {
      // The shared overlay (lease.ts): a built-in deny is relayed to the editor as an ask (its own dialog is the approval);
      // a live lease releases a built-in ask.
      try {
        const o = await overlayDecision({
          decision, policy: deps.policy, nowMs: Date.now(),
          judgeFloor: async (floor) => {
            const d = deps.guard
              ? (await deps.guard.run({ op: "layered", policy: floor, projectPolicy: deps.projectPolicy ?? null, toolName: policyTool, toolInput, counters, agent: undefined, cwd: null, nowMs: Date.now() })).decision
              : decideLayered(floor, deps.projectPolicy ?? null, policyTool, toolInput, counters, undefined, undefined, Date.now());
            return d.action === "allow";
          },
        });
        decision = o.decision;
      } catch { /* the decision stands as the policy made it */ }
    }
    if (haltedNow) decision = { action: "deny", rule: null, reason: haltDenial(haltedNow, policyTool, toolInput, null, [])! };
    if (decision.action === "deny") {
      // The editor is never bothered: we answer the agent directly, choosing
      // a reject-shaped option out of the ones IT offered (never inventing
      // one), or `cancelled` when none look like a deny.
      const reject = findRejectOption(params.options);
      const outcome = reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
      agentWrite({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
      record({
        agent: `acp:${deps.name}`, sessionId: sid, eventType: "GateDecision", toolName: policyTool,
        payload: { decision: "deny", policy_action: decision.action, reason: decision.reason, ...guardFailure, rule: decision.rule?.reason ?? null, relayed_to_editor: false, outcome },
      });
      return;
    }

    // allow / ask / route: relayed to the editor exactly as received. There
    // is no field in this protocol's permission response for us to put a
    // rewrite into (unlike Cursor's `updated_input` in gate.ts), so a `route`
    // decision degrades to the same relay as `allow`/`ask` — the editor
    // decides, we never loosen or silently no-op it.
    const outcome = await withDeadline(sendToEditor(msg), deadline);
    if (outcome === TIMED_OUT) {
      pendingToEditor.delete(msg.id!); // a late reply, if it ever arrives, is dropped — see the response branch below
      agentWrite({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
      record({
        agent: `acp:${deps.name}`, sessionId: sid, eventType: "GateDecision", toolName: policyTool,
        payload: { decision: "cancelled", policy_action: decision.action, reason: "editor timeout", relayed_to_editor: true },
      });
      return;
    }
    agentWrite(outcome.error ? { jsonrpc: "2.0", id: msg.id, error: outcome.error } : { jsonrpc: "2.0", id: msg.id, result: outcome.result });
    record({
      agent: `acp:${deps.name}`, sessionId: sid, eventType: "GateDecision", toolName: policyTool,
      payload: { decision: outcome.error ? "error" : "relayed", policy_action: decision.action, reason: decision.reason, relayed_to_editor: true },
    });
  }

  // ── interception 3 (the default): transparent, both directions ─────────
  async function forwardEditorRequest(msg: JsonRpc): Promise<void> {
    const res = await sendToAgent(msg);
    if (msg.method === "session/new" && !res.error) {
      const sid = (res.result as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof sid === "string" && sid) sessionId = sid;
    }
    editorWrite(res.error ? { jsonrpc: "2.0", id: msg.id, error: res.error } : { jsonrpc: "2.0", id: msg.id, result: res.result });
  }

  async function forwardAgentRequest(msg: JsonRpc): Promise<void> {
    const res = await sendToEditor(msg);
    agentWrite(res.error ? { jsonrpc: "2.0", id: msg.id, error: res.error } : { jsonrpc: "2.0", id: msg.id, result: res.result });
  }

  /** Last resort for a round trip that failed in our own code (todo #110): the requester is still answered — a request
   * without a reply hangs that side of the session. A permission request is answered `cancelled`, so it fails closed.
   * Never throws: the peer's pipe may be the thing that failed. */
  function answerFailed(write: (m: unknown) => void, msg: JsonRpc, err: unknown, permission = false): void {
    try {
      write(permission
        ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
        : { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: redact(`opengate: internal error (${err instanceof Error ? err.message : String(err)})`) } });
    } catch { /* the peer's pipe is gone too */ }
  }

  // Agent -> editor: runs for the whole connection, independent of which side
  // closes first (mirrors mcp-proxy.ts's own `pump`).
  const agentPump = (async () => {
    for await (const line of agent.lines) {
      let msg: JsonRpc;
      try {
        msg = JSON.parse(line) as JsonRpc;
      } catch {
        continue; // a malformed line from the agent is not ours to crash on
      }
      if (msg.id !== undefined && isResponse(msg)) {
        const resolve = pendingToAgent.get(msg.id);
        if (resolve) { pendingToAgent.delete(msg.id); resolve(msg); }
        continue; // an unmatched response (e.g. after our own timeout elsewhere) is dropped, not misrouted
      }
      if (msg.method === "session/update") { handleSessionUpdate(msg); continue; }
      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        // One failed round trip must not end the connection, and is still answered.
        handlePermission(msg).catch((err) => answerFailed(agentWrite, msg, err, true));
        continue;
      }
      if (msg.id === undefined) { editorWrite(msg); continue; } // any other notification: transparent
      forwardAgentRequest(msg).catch((err) => answerFailed(agentWrite, msg, err)); // fs/*, terminal/*, unknown methods: transparent
    }
  })();
  agentPump.catch(() => { /* a read failure ends via onExit, not here */ });

  // Editor -> agent: the main driver. Ends when the editor's stdin closes.
  const editorLoop = (async () => {
    for await (const line of readLines(deps.editorIn)) {
      let msg: JsonRpc;
      try {
        msg = JSON.parse(line) as JsonRpc;
      } catch {
        continue; // malformed input from the editor is not our connection to break
      }
      if (msg.id !== undefined && isResponse(msg)) {
        const resolve = pendingToEditor.get(msg.id);
        if (resolve) { pendingToEditor.delete(msg.id); resolve(msg); }
        continue; // unmatched (e.g. a late reply after our timeout already answered the agent): dropped
      }
      if (msg.id === undefined) { agentWrite(msg); continue; } // transparent notification
      forwardEditorRequest(msg).catch((err) => answerFailed(editorWrite, msg, err)); // see the agent pump above
    }
  })();

  const race = await Promise.race([
    editorLoop.then(() => ({ agentDied: false as const })),
    agentExited.then(({ code }) => ({ agentDied: true as const, code })),
  ]);

  if (race.agentDied) {
    // The agent died mid-connection. The editor gets a JSON-RPC error — not
    // silence — and we close ourselves rather than keep relaying to nothing.
    try {
      editorWrite({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "opengate: the ACP agent exited" } });
    } catch { /* the editor's pipe may already be gone too */ }
    kill();
    return { reason: "agent-exited", code: race.code };
  }
  kill();
  return { reason: "editor-closed", code: null };
}
