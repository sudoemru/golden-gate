/**
 * The agent-facing surface: pull tools plus receipted scratchpad writes, and a
 * nudge that makes the brain discoverable.
 *
 * Tool definitions sit in the context window for the whole session, on every
 * agent, whether or not they are called. Keep every schema terse.
 *
 * WHY A HINT AT ALL. Pure pull has a hole: an agent that does not know a brain
 * exists never calls recall, and the feature ships unused. A ~40-token line at
 * session start closes that without becoming the 17,000-token memory injection
 * this whole design exists to avoid.
 *
 * WHY NOT ON EVERY SESSION START. Verified: SessionStart fires on startup,
 * resume, clear, compact AND fork. Three of those continue a conversation that
 * already has its context; re-injecting there is pure cost.
 *
 * Nothing here may throw into the agent's session. A broken brain degrades to
 * "nothing recalled" — never to a failed tool call.
 */
import { digest, renderDigest } from "./digest.ts";
import { RuleStore } from "./rules.ts";
import { NOTHING_RECALLED, fitBudget, fitBudgetReport, historyIntent, recall, recallPool, recallReceipt, type Recalled } from "./recall.ts";
import { degradedLine, floorFor, recallPoolMaybeHybrid, type Semantic } from "./recall-hybrid.ts";
import { searchHybrid } from "./search-semantic.ts";
import { compileContextFor } from "./handoff.ts";
import { compileTaskContext, recordTaskContextRun } from "./context-task.ts";
import { factSimilarity } from "./context-semantic.ts";
import { TaskStore, renderTasks, todoCountLine } from "./tasks.ts";
import { GoalStore, renderGoals } from "./goals.ts";
import { ReportStore } from "./reports.ts";
import { deviceOrigins, markDevices } from "./sync-search.ts";
import { indexPending, renderSearch, search } from "./search.ts";
import { coach, renderCoach } from "./coach.ts";
import { factHistory, fileHistory, renderFactHistory, renderFileHistory } from "./history.ts";
import { why, renderWhy } from "./why.ts";
import { AgentStore, agentIdentity, agentName, renderAgents } from "./agents.ts";
import { HandoffError, ackHandoff } from "./handoff.ts";
import { friction, renderFriction } from "./friction.ts";
import { NoteStore, decisionContent, isKind } from "./notes.ts";
import { redact } from "./redact.ts";
import { type Ledger, opengateHome } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { fileURLToPath } from "node:url";
import { requestPush } from "./sync-runtime.ts";
import type { MemoryStore } from "./memory.ts";
import { resolveAsOf, type AsOf } from "./provenance.ts";
import { EXTRA_NAMES, EXTRA_TOOLS, McpInputError, callExtra, numberArg, secretRequestText, stringArg, type Args } from "./mcp-tools.ts";
import { META_SERVER_INFO, MODERN_VERSION, SUPPORTED_VERSIONS, UNSUPPORTED_PROTOCOL_VERSION, negotiateLegacy, requestedVersion } from "./mcp-spec.ts";
import { packageVersion } from "./mcp-version.ts";

/** Estimated tokens the tool schema may occupy (the original fourteen took ~700; the read-only extras are capped separately; 1500 → 1600 for tool annotations, +~290 measured; 1600 → 1700 for `handoffs` + `handoff_ack`, 28 tools measured ~1680; 1700 → 1900 for `secret_request` + `secret_status`, 30 tools measured ~1880 by the estimate this test uses). */
export const SCHEMA_TOKEN_BUDGET = 1900;
/** Estimated tokens the session hint may occupy. */
export const HINT_TOKEN_BUDGET = 40;

/** Days without a new fact after which a brain is called stale — in the hint and in `doctor`. */
export const BRAIN_STALE_DAYS = 3;

const CORE_TOOLS = [
  {
    name: "recall",
    description: "Recall receipted facts this project's agents learned.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, as_of: { type: "string", description: "event id or ISO time" } },
      required: ["query"],
    },
  },
  {
    name: "context",
    description: "Token-capped project context: receipted facts, open work, reports.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        budget: { type: "number" },
        query: { type: "string" },
        task: { type: "string", description: "next job; ranks by relevance" },
      },
    },
  },
  {
    name: "search",
    description: "Search facts, notes, reports, events, tasks. local: this device only.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" }, kind: { type: "string" },
        scope: { type: "string" }, limit: { type: "number" }, local: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "digest",
    description: "Last N hours, counted.",
    inputSchema: { type: "object", properties: { hours: { type: "number" } } },
  },
  {
    name: "coach",
    description: "Measured, receipted suggestions; promotes nothing.",
    inputSchema: {
      type: "object",
      properties: { days: { type: "number" }, scope: { type: "string" } },
    },
  },
  {
    name: "goals",
    description: "List current outcomes and linked-work counts.",
    inputSchema: { type: "object", properties: { scope: { type: "string" } } },
  },
  {
    name: "todos",
    description: "List unfinished work, with stale provenance.",
    inputSchema: { type: "object", properties: { scope: { type: "string" } } },
  },
  {
    name: "history",
    description: "Trace a fact chain or recorded file changes.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", enum: ["fact", "file"] }, key: { type: "string" } },
      required: ["target", "key"],
    },
  },
  {
    name: "why",
    description: "Show the receipts behind a fact.",
    inputSchema: {
      type: "object", properties: { query: { type: "string" } }, required: ["query"],
    },
  },
  {
    name: "agents",
    description: "List seen agents and registry metadata.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "friction",
    description: "Show failed calls and nearby retries.",
    inputSchema: { type: "object", properties: { days: { type: "number" } } },
  },
  {
    name: "todo_add",
    description: "Record receipted unfinished work.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" }, area: { type: "string" }, scope: { type: "string" },
        goal_id: { type: "number" },
      },
      required: ["content"],
    },
  },
  {
    name: "note_add",
    description: "Add a receipted scratchpad note.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["friction", "bug", "improvement", "idea", "praise", "decision"] },
        content: { type: "string" }, area: { type: "string" },
      },
      required: ["kind", "content"],
    },
  },
  {
    name: "decide",
    description: "Record a receipted decision with its reason.",
    inputSchema: {
      type: "object",
      properties: { what: { type: "string" }, because: { type: "string" } },
      required: ["what", "because"],
    },
  },
  {
    name: "handoff_ack",
    description: "Answer a handoff addressed to you (accepted | done | declined); receipted.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "number" }, status: { type: "string", enum: ["accepted", "done", "declined"] }, note: { type: "string" } },
      required: ["id"],
    },
  },
] as const;

/** The four tools that write. Each one only ever appends a receipted row; none overwrites or deletes. */
const MCP_WRITES = new Set(["todo_add", "note_add", "decide", "handoff_ack", "secret_request"]);

/**
 * Tool annotations (spec ≥ 2025-03-26), at the smallest size that still says the true thing: the schema sits in
 * every session's context (SCHEMA_TOKEN_BUDGET). Measured: the full four-hint form cost +413 tokens, this form
 * ≈ +290. A reader says `readOnlyHint` alone (destructiveHint is meaningless there). A writer says it writes but
 * never destroys — `destructiveHint` defaults to TRUE, so it must be stated; every write appends a receipted row.
 * `openWorldHint` / `idempotentHint` are left at their defaults on purpose. Annotations are hints a client MUST
 * treat as untrusted: they inform a UI, they never replace the gate.
 */
const READER = { readOnlyHint: true } as const;
const WRITER = { readOnlyHint: false, destructiveHint: false } as const;

/** The original fourteen, then the read-only extras (mcp-tools.ts) — each with its annotations. */
export const TOOLS = [...CORE_TOOLS, ...EXTRA_TOOLS].map((tool) => ({
  ...tool, annotations: MCP_WRITES.has(tool.name) ? WRITER : READER,
}));

type Req = { jsonrpc: "2.0"; id?: number | string; method: string; params?: unknown };
type Res = { jsonrpc: "2.0"; id?: number | string; result?: unknown; error?: { code: number; message: string; data?: unknown } };

const SERVER_NAME = "opengate-memory";
const serverInfo = () => ({ name: SERVER_NAME, version: packageVersion() });
/** How long a modern client may cache tools/list and server/discover: the surface is fixed per build. */
const CACHE_TTL_MS = 300_000;


function writeSession(env: NodeJS.ProcessEnv): string {
  const value = env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID;
  return value && value.trim() ? value : "mcp";
}

/**
 * The session-start nudge, or nothing.
 *
 * Says a brain exists and how to ask it. Deliberately inlines no facts: the
 * moment it starts carrying content it becomes the push-into-context failure
 * it was written to prevent.
 */
export function sessionHint(
  store: MemoryStore,
  input: { source?: string; cwd?: string },
  /** Open unfinished work here, if any. Counts only — see the budget note. */
  openWork?: { open: number; stale: number },
  /** Golden rules for this project. A count, never the text — same budget note. */
  golden?: number,
  /** Injectable clock, so a test can age a brain without waiting. */
  now: Date = new Date(),
): string {
  // Only sessions that genuinely start blind. resume/compact/fork continue a
  // conversation that already has its bearings.
  if (input.source !== "startup" && input.source !== "clear") return "";
  let n = 0;
  let ageDays = 0;
  try {
    const facts = store.current(input.cwd);
    n = facts.length;
    const newest = facts.reduce((max, m) => Math.max(max, Date.parse(m.createdAt) || 0), 0);
    if (newest) ageDays = Math.floor((now.getTime() - newest) / 86_400_000);
  } catch {
    return ""; // a brain we cannot read is a brain we do not advertise
  }

  // Every part is a count plus the command that acts on it, nothing more.
  // Measured: the sentence form of this hint reached ~53 tokens once all three
  // counts were present — over the 40-token budget that R-17 fixes. Half of it
  // was a full-sentence instruction. The instruction survives as three words.
  const parts: string[] = [];
  // Measured 19.09: this brain went unfed for 11 days while its ledger doubled, and the
  // hint kept offering "N facts" with no age. Agents were blamed for not asking; the
  // brain had nothing new to say. A stale brain now says so, and names the fix.
  if (n && ageDays >= BRAIN_STALE_DAYS) parts.push(`Opengate: ${n} fact(s), newest ${ageDays}d old — recall(query); opengate distill.`);
  else if (n) parts.push(`Opengate knows ${n} fact(s) — recall(query) before exploring.`);
  // COUNTS, never content. The whole reason this hint has a hard token budget
  // is R-17: a memory layer that prints itself into every session opening costs
  // more than it saves. One number is an invitation to ask; a list is a tax.
  if (openWork?.open) {
    parts.push(`${openWork.open} unfinished${openWork.stale ? ` (${openWork.stale} stale)` : ""} — opengate todo.`);
  }
  // The operator's own tool injects up to six rule lines at startup. Ours
  // injects a number: their budget is theirs, and R-17 is ours.
  if (golden) parts.push(`${golden} golden rule(s) — opengate rule.`);
  return parts.join(" ");
}

/**
 * Handle one JSON-RPC message. Returns null for notifications, per spec.
 *
 * A request that declares its protocol version in `_meta` is modern (2026-07-28,
 * stateless); anything else is legacy (`initialize` handshake, or none at all —
 * stdio is one process, one client, so a handshake-less request is served).
 */
export function handle(msg: Req, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv = process.env): Res | null {
  if (msg.id === undefined) return null; // a notification expects no answer
  const version = requestedVersion(msg.params);
  if (version === undefined) return handleLegacy(msg, store, ledger, env);

  const fail = (code: number, message: string, data?: unknown): Res =>
    ({ jsonrpc: "2.0", id: msg.id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  if (version !== MODERN_VERSION) {
    return fail(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: [...SUPPORTED_VERSIONS], requested: version });
  }
  if (msg.method === "server/discover") {
    return modernResult(msg, {
      supportedVersions: [...SUPPORTED_VERSIONS],
      capabilities: { tools: {} },
      ttlMs: CACHE_TTL_MS, cacheScope: "private",
    });
  }
  if (msg.method === "tools/list" || msg.method === "tools/call") {
    const res = handleLegacy(msg, store, ledger, env);
    return res ? modernResult(msg, res) : res;
  }
  if (msg.method === "initialize") {
    return fail(-32601, `initialize does not exist in ${MODERN_VERSION}; send requests directly with _meta. Supported versions: ${SUPPORTED_VERSIONS.join(", ")}`);
  }
  return fail(-32601, `unknown method ${msg.method}`); // ping and logging/setLevel were removed in 2026-07-28
}

/** A modern success result: `resultType`, our identity in `_meta`, and the cache hints on a list. Idempotent. */
function modernResult(msg: Req, from: Res | Record<string, unknown>): Res {
  const res = ("jsonrpc" in from ? from : { jsonrpc: "2.0", id: msg.id, result: from }) as Res;
  if (res.result === undefined || res.result === null || typeof res.result !== "object") return res;
  const result = res.result as Record<string, unknown>;
  const meta = (result._meta ?? {}) as Record<string, unknown>;
  return {
    ...res,
    result: {
      resultType: "complete", ...result,
      ...(msg.method === "tools/list" ? { ttlMs: CACHE_TTL_MS, cacheScope: "private" } : {}),
      _meta: { [META_SERVER_INFO]: serverInfo(), ...meta },
    },
  };
}

function handleLegacy(msg: Req, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv): Res | null {

  const reply = (result: unknown): Res => ({ jsonrpc: "2.0", id: msg.id, result });

  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: negotiateLegacy((msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: serverInfo(),
      });

    case "ping":
      return reply({}); // legacy only; removed in 2026-07-28

    case "server/discover": // a probe that forgot its _meta still gets the honest answer
      return modernResult(msg, { supportedVersions: [...SUPPORTED_VERSIONS], capabilities: { tools: {} }, ttlMs: CACHE_TTL_MS, cacheScope: "private" });

    case "tools/list":
      return reply({ tools: TOOLS });

    case "tools/call": {
      const p = (msg.params ?? {}) as { name?: string; arguments?: Args };
      const args = p.arguments ?? {};
      try {
        let text: string;
        switch (p.name) {
          case "recall":
            text = recallText(store, ledger, stringArg(args, "query", true)!, stringArg(args, "scope"), stringArg(args, "as_of"), env);
            break;
          case "context":
            text = contextText(store, ledger, agentName(env), {
              scope: stringArg(args, "scope"), budget: numberArg(args, "budget"), query: stringArg(args, "query"),
            });
            break;
          case "search": {
            indexPending(ledger.database);
            text = renderSearch(search(ledger.database, stringArg(args, "query", true)!, {
              ...(stringArg(args, "kind") ? { kind: stringArg(args, "kind") } : {}),
              ...(stringArg(args, "scope") ? { scope: stringArg(args, "scope") } : {}),
              ...(numberArg(args, "limit") !== undefined ? { limit: numberArg(args, "limit") } : {}),
              // Synced items end in @<device> (sync-search.ts); `local` keeps only this device's.
              origins: deviceOrigins(ledger),
              ...(args.local === true ? { thisDevice: true } : {}),
            }));
            break;
          }
          case "digest":
            text = renderDigest(digest(ledger, { hours: numberArg(args, "hours") ?? 24 }));
            break;
          case "coach":
            text = renderCoach(coach({
              events: ledger.scanAll(), ruleStore: new RuleStore(ledger), noteStore: new NoteStore(ledger),
            }, {
              days: numberArg(args, "days") ?? 30,
              ...(stringArg(args, "scope") ? { scope: stringArg(args, "scope") } : {}),
            }));
            break;
          case "goals":
            text = renderGoals(new GoalStore(ledger).list(undefined, stringArg(args, "scope")));
            break;
          case "todos":
            {
              const tasks = new TaskStore(ledger), scope = stringArg(args, "scope") ?? process.cwd();
              const open = tasks.open(undefined, scope);
              text = `${renderTasks(open)}\n\n${todoCountLine(tasks, scope, open.length)}`;
            }
            break;
          case "history": {
            const target = stringArg(args, "target", true)!;
            const key = stringArg(args, "key", true)!;
            attachCold(ledger, opengateHome());
            if (target === "fact") {
              const result = factHistory(store, ledger.scanAll(), key);
              text = result ? renderFactHistory(result) : "No fact matches that.";
            } else if (target === "file") {
              text = renderFileHistory(key, fileHistory(ledger.scanAll(), key));
            } else {
              throw new McpInputError("target must be fact or file");
            }
            break;
          }
          case "why":
            text = renderWhy(why(store, ledger.scanAll(), stringArg(args, "query", true)!));
            break;
          case "agents":
            text = renderAgents(new AgentStore(ledger).seen(ledger.scanAll()));
            break;
          case "friction":
            text = renderFriction(friction(ledger.scanAll(), {
              ...(numberArg(args, "days") !== undefined ? { days: numberArg(args, "days") } : {}),
            }));
            break;
          case "todo_add": {
            const task = new TaskStore(ledger).add({
              content: stringArg(args, "content", true)!,
              area: stringArg(args, "area") ?? null,
              scope: stringArg(args, "scope") ?? process.cwd(),
              sessionId: writeSession(env),
              goalId: numberArg(args, "goal_id") ?? null,
            });
            text = `Noted as #${task.id} — ${task.sourceEventIds.length} event(s) attached as receipt.`;
            break;
          }
          case "note_add": {
            const kind = stringArg(args, "kind", true)!;
            if (!isKind(kind)) throw new McpInputError("unknown note kind");
            const note = new NoteStore(ledger).add({
              kind, content: stringArg(args, "content", true)!, area: stringArg(args, "area") ?? null,
              sessionId: writeSession(env),
            });
            text = `Noted (#${note.id}, ${kind}) — ${note.sourceEventIds.length} event(s) attached as receipt.`;
            break;
          }
          case "handoff_ack": {
            const status = stringArg(args, "status");
            if (status !== undefined && status !== "accepted" && status !== "done" && status !== "declined") throw new McpInputError("status is accepted, done or declined");
            try {
              const h = ackHandoff({
                ledger, id: numberArg(args, "id")!, by: { actor: "agent", name: agentName(env), id: agentIdentity(env).id },
                ...(status ? { status } : {}), ...(stringArg(args, "note") ? { note: stringArg(args, "note")! } : {}), sessionId: writeSession(env),
              });
              text = `Handoff #${h.id} ${h.status}.`;
            } catch (e) {
              if (e instanceof HandoffError) throw new McpInputError(e.message);
              throw e;
            }
            break;
          }
          case "decide": {
            const note = new NoteStore(ledger).add({
              kind: "decision",
              content: decisionContent(stringArg(args, "what", true)!, stringArg(args, "because", true)!),
              sessionId: writeSession(env),
            });
            text = `Decided (#${note.id}) — ${note.sourceEventIds.length} event(s) attached as receipt.`;
            break;
          }
          default:
            // Read-only extras (mcp-tools.ts). Anything not listed there — approve, deny, policy, pairing — is unknown.
            if (typeof p.name === "string" && EXTRA_NAMES.has(p.name)) { text = callExtra(p.name, args, { store, ledger, env }); break; }
            throw new McpInputError(`unknown tool ${p.name}`);
        }
        if (MCP_WRITES.has(p.name)) askPush(env);
        return reply({ content: [{ type: "text", text: redact(text) }] });
      } catch (error) {
        const code = error instanceof McpInputError ? -32602 : -32603;
        const message = error instanceof Error ? error.message : String(error);
        return { jsonrpc: "2.0", id: msg.id, error: { code, message: redact(message) } };
      }
    }

    default:
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
  }
}

function contextText(
  store: MemoryStore,
  ledger: Ledger,
  agent: string,
  args: { scope?: string; budget?: number; query?: string },
): string {
  try {
    const scope = args.scope ?? process.cwd();
    return compileContextFor(agent,
      {
        store,
        tasks: new TaskStore(ledger),
        goals: new GoalStore(ledger),
        reports: new ReportStore(ledger),
        ledger,
        db: ledger.database,
      },
      {
        scope,
        ...(args.budget !== undefined ? { budget: args.budget } : {}),
        ...(args.query !== undefined ? { query: args.query } : {}),
        golden: new RuleStore(ledger).goldenIds(scope),
      },
    ).text;
  } catch {
    return "No context available.";
  }
}

/**
 * Recall, rendered for an agent — and never as an error.
 *
 * A tool call that fails makes the agent work around us; a tool call that says
 * "nothing" makes it carry on. The second is always the right answer here.
 */
/** Every qualifying fact, ranked, before the budget. Throws like the store does; callers degrade. */
function cutoffFor(ledger: Ledger, raw: string | undefined): AsOf | null {
  if (raw === undefined) return null;
  const cutoff = resolveAsOf(raw, (id) => ledger.getMany([id])[0]);
  if (!cutoff) throw new McpInputError(`invalid as_of cutoff: ${raw}`);
  return cutoff;
}

function poolFor(store: MemoryStore, ledger: Ledger, query: string, scope?: string, asOf?: AsOf | null): Recalled[] {
  const facts = asOf ? store.at(asOf.stamp, scope) : historyIntent(query) ? store.all(scope) : store.current(scope);
  const sources = facts.flatMap((memory) => memory.sourceEventIds);
  return recallPool(store, [...ledger.writeEvents(), ...ledger.getMany(sources)], query, {
    // The server is started inside the project the agent works in: on an equal
    // match, that project's facts come first (a tie-break, never a filter).
    scope, golden: new RuleStore(ledger).goldenIds(scope), cwd: process.cwd(), ...(asOf ? { asOf: asOf.stamp, asOfFacts: facts } : {}),
  });
}

function renderRecalled(found: Recalled[]): string {
  if (!found.length) return NOTHING_RECALLED;
  return found
    .map((r) => `${r.content}  [receipts: ${r.sources.join(", ")}${r.superseded ? "; superseded — no longer stands" : ""}${r.stale ? "; stale" : ""}]`)
    .join("\n");
}

function recallText(store: MemoryStore, ledger: Ledger, query: string, scope: string | undefined, asOfRaw: string | undefined, env: NodeJS.ProcessEnv): string {
  const asOf = cutoffFor(ledger, asOfRaw);
  try {
    const fit = fitBudgetReport(poolFor(store, ledger, query, scope, asOf));
    recallReceipt(ledger, { sessionId: writeSession(env), query, scope, fit, via: "mcp", cwd: process.cwd(), ...(asOf ? { asOf: { eventId: asOf.eventId, ts: asOf.ts } } : {}) });
    return renderRecalled(fit.kept);
  } catch {
    return NOTHING_RECALLED;
  }
}

/** Reorders a ranked pool. Whatever it returns still goes through the budget. */
export type Reranker = (query: string, pool: Recalled[]) => Promise<Recalled[]>;

/**
 * `handle`, plus what it cannot do synchronously: let a judge reorder what
 * `recall` found, and recall by meaning (recall-hybrid.ts). Only that one tool
 * call is intercepted, and only when one of the two is configured; every other
 * message, and every failure, is exactly what the synchronous handler says.
 * The budget is applied AFTER both, so they can change the order and the
 * candidates an agent sees but never how much.
 */
export async function handleAsync(
  msg: Req, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv = process.env, rerank?: Reranker, semantic?: Semantic,
): Promise<Res | null> {
  const asked = requestedVersion(msg.params);
  if (asked !== undefined && asked !== MODERN_VERSION) return handle(msg, store, ledger, env); // refused, never served
  const res = await handleAsyncLegacyShape(msg, store, ledger, env, rerank, semantic);
  // The recall/search paths build legacy-shaped results; a modern request gets them dressed (never an unsupported version).
  return res && msg.method === "tools/call" && requestedVersion(msg.params) === MODERN_VERSION && res.result !== undefined ? modernResult(msg, res) : res;
}

async function handleAsyncLegacyShape(
  msg: Req, store: MemoryStore, ledger: Ledger, env: NodeJS.ProcessEnv, rerank?: Reranker, semantic?: Semantic,
): Promise<Res | null> {
  const p = (msg.params ?? {}) as { name?: string; arguments?: Args };
  if (msg.id !== undefined && msg.method === "tools/call" && p.name === "secret_request") {
    // Sends a message, so it is async. Any failure is a plain error reply carrying a redacted message — never the link or a value.
    try {
      const text = await secretRequestText(p.arguments ?? {}, { env });
      return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: redact(text) }] } };
    } catch (error) {
      const code = error instanceof McpInputError ? -32602 : -32603;
      return { jsonrpc: "2.0", id: msg.id, error: { code, message: redact(error instanceof Error ? error.message : String(error)) } };
    }
  }
  if (msg.id !== undefined && msg.method === "tools/call" && p.name === "context" && stringArg(p.arguments ?? {}, "task")?.trim()) {
    // The task-aware compiler (context-task.ts) for an agent that names what it is about to do; any failure is the plain context.
    try {
      const args = p.arguments ?? {};
      const scope = stringArg(args, "scope") ?? process.cwd();
      const out = await compileTaskContext(
        { store, tasks: new TaskStore(ledger), goals: new GoalStore(ledger), ledger, db: ledger.database },
        { scope, task: stringArg(args, "task")!, ...(numberArg(args, "budget") !== undefined ? { budget: numberArg(args, "budget") } : {}), golden: new RuleStore(ledger).goldenIds(scope),
          ...(semantic ? { semanticFacts: (t: string) => factSimilarity(ledger, semantic.embedder, t), semanticFloor: Math.max(0.3, floorFor(semantic.embedder.model) - 0.1) } : {}) },
      );
      recordTaskContextRun(ledger, writeSession(env), out.report, scope);
      return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: out.text }] } };
    } catch {
      return handle(msg, store, ledger, env);
    }
  }
  if (semantic && msg.id !== undefined && msg.method === "tools/call" && p.name === "search") {
    // By meaning too, over notes and documents (search-semantic.ts); any failure is the plain search.
    try {
      const args = p.arguments ?? {};
      indexPending(ledger.database);
      const origins = deviceOrigins(ledger);
      const found = await searchHybrid(ledger.database, stringArg(args, "query", true)!, {
        ...(stringArg(args, "kind") ? { kind: stringArg(args, "kind") } : {}),
        ...(stringArg(args, "scope") ? { scope: stringArg(args, "scope") } : {}),
        ...(numberArg(args, "limit") !== undefined ? { limit: numberArg(args, "limit") } : {}),
        origins,
        ...(args.local === true ? { thisDevice: true } : {}),
      }, { embedder: semantic.embedder, ...(semantic.deadlineMs ? { deadlineMs: semantic.deadlineMs } : {}), ...(semantic.onSlow ? { onSlow: semantic.onSlow } : {}) }); // notes have their own floor (search-semantic.ts)
      const { info } = found;
      const hits = markDevices(found.hits, origins);
      const degraded = degradedLine(info);
      const text = degraded ? `${renderSearch(hits)}\n${degraded}` : renderSearch(hits);
      return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } };
    } catch {
      return handle(msg, store, ledger, env);
    }
  }
  if ((!rerank && !semantic) || msg.id === undefined || msg.method !== "tools/call" || p.name !== "recall") return handle(msg, store, ledger, env);
  try {
    const args = p.arguments ?? {};
    const query = stringArg(args, "query", true)!;
    const scope = stringArg(args, "scope");
    const asOf = cutoffFor(ledger, stringArg(args, "as_of"));
    const facts = asOf ? store.at(asOf.stamp, scope) : store.current(scope);
    const sources = (asOf || !historyIntent(query) ? facts : store.all(scope)).flatMap((memory) => memory.sourceEventIds);
    const { pool, info } = await recallPoolMaybeHybrid({
      store, events: [...ledger.writeEvents(), ...ledger.getMany(sources)], query, facts,
      opts: { scope, golden: new RuleStore(ledger).goldenIds(scope), cwd: process.cwd(), ...(asOf ? { asOf: asOf.stamp, asOfFacts: facts } : {}) },
    }, semantic);
    const fit = fitBudgetReport(rerank ? await rerank(query, pool) : pool);
    recallReceipt(ledger, { sessionId: writeSession(env), query, scope, fit, via: "mcp", reranked: !!rerank, cwd: process.cwd(), ...(asOf ? { asOf: { eventId: asOf.eventId, ts: asOf.ts } } : {}), ...(info ? { semantic: info } : {}) });
    const degraded = degradedLine(info);
    const text = degraded ? `${renderRecalled(fit.kept)}\n${degraded}` : renderRecalled(fit.kept);
    return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } };
  } catch {
    return handle(msg, store, ledger, env);
  }
}

/** Newline-delimited JSON-RPC over stdio, which is what MCP clients speak. */
export async function serve(store: MemoryStore, ledger: Ledger, rerank?: Reranker, semantic?: Semantic): Promise<void> {
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let res: Res | null = null;
      try {
        res = await handleAsync(JSON.parse(line) as Req, store, ledger, process.env, rerank, semantic);
      } catch {
        // Malformed input from a client is not our session to break.
        continue;
      }
      if (res) process.stdout.write(JSON.stringify(res) + "\n");
    }
  }
}

/**
 * A brain write from an agent asks for a push now, not at the turn's end (sync
 * S1, W3 note 5). Nothing when sync is not configured; never throws — the write
 * already happened. The child runs this build's CLI, never `process.argv[1]`
 * (under a test runner that is the test file).
 */
function askPush(env: NodeJS.ProcessEnv): void {
  try {
    const cli = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./cli.ts" : "./cli.js", import.meta.url));
    requestPush(env.OPENGATE_HOME ?? opengateHome(), { args: [...process.execArgv, cli, "sync", "push", "--quiet"] });
  } catch { /* a courtesy, never the write's cost */ }
}
