/**
 * The MCP proxy: sits between a harness (client) and a third-party MCP server
 * (upstream) on stdio, so `tools/call` gets recorded and gated the same way a
 * hook-wired `Bash`/`Edit` call is — for harnesses with no hooks at all
 * (§3.5-C), and for third-party MCP servers this project otherwise never
 * sees inside.
 *
 * BOUNDARY, STATED ONCE AND KEPT HONEST EVERYWHERE ELSE THIS SHIPS (README,
 * the brief): the proxy sees MCP tools ONLY. A harness's own built-in tools —
 * Bash, Edit, Read — never pass through here; those still need the
 * hook-wired gate. Overclaiming that boundary would be exactly the kind of
 * mistake this project's threat model refuses to make.
 *
 * Framing: newline-delimited JSON-RPC, the shape `mcp.ts`'s `serve()` speaks —
 * re-implemented here rather than imported, because the two loops talk to
 * different peers (harness vs. upstream server) and must never share mutable
 * state.
 *
 * Recorder fail-open, gate fail-closed, same split as everywhere in this
 * product: a ledger write failure never changes a decision; an upstream
 * crash or a `decide()` throw always ends in a JSON-RPC error to the client,
 * never a silent allow.
 */
import { createHash } from "node:crypto";
import { aliasViews } from "./tool-alias.ts";
import { spawn } from "node:child_process";
import { policySecretNames, thirdPartyEnv } from "./child-env.ts";
import { redact } from "./redact.ts";
import { KnownValueScanner } from "./taint.ts";
import { haltDenial, type ActiveHalt } from "./halt.ts";
import { decideLayered, RANK, type Decision, type Policy } from "./policy.ts";
import { overlayDecision } from "./lease.ts";
import { GuardFailure, GuardTimeout, type DecideGuard } from "./decide-guard.ts";
import { noApprover, type Approver } from "./approver.ts";
import type { ProxyResume } from "./sealed-resume.ts";
import type { Counters, EventInput, ToolRateReservation, ToolRateRule } from "./ledger.ts";
import { evaluateRateGuards, type RateEvaluation } from "./gate.ts";
import { Ledger } from "./ledger.ts";
import { canonicalToolManifest, hasActivePin, hasDrift, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import { driftLines, recordFacets, toolFacet, type ToolFacet } from "./mcp-diff.ts";
import { flagToolDescriptions, scanToolOutput } from "./tool-scan.ts";

export type JsonRpc = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
};

export type ToolListContext = {
  server: string;
  policy: Policy;
  ledger: Ledger;
  approver: Approver;
  deadlineMs: number;
  sendUpstream: (msg: JsonRpc) => Promise<JsonRpc>;
  send: (msg: unknown) => void;
  /** This request's cursor is the one a first-ever enrollment page returned, in this connection. */
  enrolling?: boolean;
};

const isResponse = (m: JsonRpc): boolean => m.result !== undefined || m.error !== undefined;

/** The known-value scan could not walk a reply (S-043): fail closed, the reply is withheld. */
class TaintScanFailed extends Error {}

/** Newline-delimited JSON-RPC framing, shared by the client-facing and the
 * upstream-facing side of the proxy. */
export async function* readLines(stream: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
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

/** One line-framed peer: something the proxy can write JSON-RPC lines to and
 * read them from. The client side and the upstream side are both this shape. */
export type Peer = { write: (line: string) => void; lines: AsyncIterable<string> };

export type UpstreamHandle = { peer: Peer; kill: () => void; onExit: (cb: (code: number | null) => void) => void };

/**
 * Spawn the upstream MCP server as a real child process.
 *
 * Exported (not just used internally) so a test can point it at a small fixture
 * script and get a real stdio MCP peer — the brief's "fake stdio upstream
 * server" — rather than a mock of this file's own internals.
 */
export function spawnPeer(argv: string[], env: Record<string, string | undefined> = process.env, extraSecretNames: Iterable<string> = []): UpstreamHandle {
  const child = spawn(argv[0]!, argv.slice(1), { env: thirdPartyEnv(env, extraSecretNames) as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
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

/** 120s — the same ceiling `gate.ts`'s own deadline uses, so an `ask` cannot
 * hold a stdio connection open indefinitely waiting on an approver. */
export const PROXY_DEADLINE_MS = 120_000;

async function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

/**
 * The session a proxied call is filed under.
 *
 * Prefers the harness's own env var (same names `mcp.ts`'s `writeSession`
 * reads) since that is exact when present. `initialize`'s `clientInfo` is the
 * fallback for a harness that spawns the proxy without it — still an honest
 * identifier, just a coarser one.
 */
export function deriveSession(
  env: Record<string, string | undefined>,
  clientInfo?: { name?: string; version?: string },
): string {
  const fromEnv = env.CLAUDE_CODE_SESSION_ID ?? env.CLAUDE_SESSION_ID;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  if (clientInfo?.name) return `${clientInfo.name}${clientInfo.version ? `@${clientInfo.version}` : ""}`;
  return "mcp-proxy";
}

export type ProxyDeps = {
  /** The kill switch (halt.ts), read per call: while it holds, every `tools/call` is denied. */
  halt?: () => ActiveHalt | null;
  /** Runs the rule patterns in a worker under a hard deadline (decide-guard.ts); a timeout or a lost worker denies the call. `opengate proxy` always sets it. */
  guard?: DecideGuard;
  /** Prefixes every upstream tool name: `<name>.<tool>`, and names the
   * `mcp:<name>.<tool>` policy tool `tools/call` is judged as. */
  name: string;
  upstreamArgv: string[];
  policy: Policy;
  projectPolicy?: Policy | null;
  ledger?: Ledger | {
    append(e: EventInput): unknown;
    counters?(sessionId: string, cwd: string | null, now?: Date): Counters;
    toolCountSince?(q: { since: string; agent: string; cwd: string | null; toolName: string | null; ruleId: string }): number;
    reserveToolRates?(q: { now: Date; agent: string; sessionId: string; cwd: string | null; toolName: string; rules: ToolRateRule[] }): ToolRateReservation;
  };
  /** Out-of-band approver chain for `ask` (2.47's `chainApprover`). There is
   * no harness permission-mode concept on a raw stdio MCP connection — no
   * approver configured means `ask` degrades to `deny`, never to a harness
   * dialog that does not exist here. */
  approver?: Approver;
  /** Sealed resume for asks nobody answered in time (sealed-resume.ts `proxyResume`). Absent or disabled = the old behaviour. */
  resume?: ProxyResume;
  clientIn: AsyncIterable<Buffer | string>;
  clientOut: { write: (s: string) => void };
  env?: Record<string, string | undefined>;
  deadlineMs?: number;
  now?: () => Date;
  /** Injectable so tests can point at a fixture script instead of a real
   * third-party server. Defaults to `spawnPeer`. */
  spawnUpstream?: (argv: string[], env: Record<string, string | undefined>, extraSecretNames?: Iterable<string>) => UpstreamHandle;
  /** The secret values Golden Gate holds (S-043, `knownSecretValues`). Resolved once, on the first
   * reply that needs scanning, and kept only inside a `KnownValueScanner`. Absent = no taint scan. A
   * resolver that throws degrades to no scan: the reply still arrives. */
  knownSecrets?: () => string[];
};

function prefixedListResponse(msg: JsonRpc, server: string, result: Record<string, unknown>, rawTools: Array<Record<string, unknown>>): JsonRpc {
  return {
    jsonrpc: "2.0", id: msg.id,
    result: { ...result, tools: rawTools.map((t) => ({ ...t, name: `${server}.${String(t.name)}` })) },
  };
}

/**
 * What a `tools/call` carries besides the gated `name` + `arguments`, and the upstream still needs:
 * 2026-07-28 puts the protocol version and client identity in `_meta` (a modern upstream refuses a
 * call without it), and a retry of an `input_required` result carries `inputResponses`/`requestState`.
 * An allowlist, not a spread: only the proxy-rewritten name and arguments are ever judged.
 */
const CARRIED_PARAMS = ["_meta", "inputResponses", "requestState"] as const;
/**
 * `_meta` is the one open-ended field in that list, and the policy never judges it (only `arguments`): a key the
 * protocol does not define would be a second, unexamined channel to the upstream. Only the MCP namespace
 * (`io.modelcontextprotocol/…`) and `progressToken` go through.
 */
const META_KEY = /^(?:io\.modelcontextprotocol\/|progressToken$)/;
export function carriedParams(params: unknown): Record<string, unknown> {
  const p = (params ?? {}) as Record<string, unknown>;
  const out = Object.fromEntries(CARRIED_PARAMS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
  if ("_meta" in out) {
    const m = out._meta;
    if (m && typeof m === "object" && !Array.isArray(m)) out._meta = Object.fromEntries(Object.entries(m as Record<string, unknown>).filter(([k]) => META_KEY.test(k)));
    else delete out._meta;
  }
  return out;
}

/**
 * `requestState` is the server's own opaque continuation token, handed back unchanged on the retry of an `input_required`
 * result. The policy cannot judge what it cannot read, so the proxy bounds what it can: a string (never structure), at
 * most MAX_REQUEST_STATE_BYTES, no control characters. Anything else is a second unexamined channel and is refused. The
 * ledger records only its sha256 and size, never the text.
 */
export const MAX_REQUEST_STATE_BYTES = 16_384;
export function requestStateProblem(v: unknown): string | null {
  if (v === undefined) return null;
  if (typeof v !== "string") return "requestState must be an opaque string";
  if (v.length === 0) return "requestState is empty";
  const bytes = Buffer.byteLength(v, "utf8");
  if (bytes > MAX_REQUEST_STATE_BYTES) return `requestState is ${bytes} bytes, over the ${MAX_REQUEST_STATE_BYTES}-byte limit`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(v)) return "requestState contains control characters";
  return null;
}

/**
 * `inputResponses` are the CLIENT's answers (elicitation, sampling, roots) to a server's `input_required` request: data the
 * tool will act on, which is exactly what `arguments` is. They are judged like arguments (inputResponseViews), size-bounded,
 * and recorded as keys + hash only (an answer may be a password).
 */
export const MAX_INPUT_RESPONSES_KEYS = 32;
export const MAX_INPUT_RESPONSES_BYTES = 262_144;
export function inputResponsesProblem(v: unknown): string | null {
  if (v === undefined) return null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return "inputResponses must be an object keyed by request";
  const keys = Object.keys(v as object);
  if (keys.length > MAX_INPUT_RESPONSES_KEYS) return `inputResponses has ${keys.length} keys, over the ${MAX_INPUT_RESPONSES_KEYS} limit`;
  let bytes: number;
  try { bytes = Buffer.byteLength(JSON.stringify(v), "utf8"); } catch { return "inputResponses is not serialisable"; }
  if (bytes > MAX_INPUT_RESPONSES_BYTES) return `inputResponses is ${bytes} bytes, over the ${MAX_INPUT_RESPONSES_BYTES}-byte limit`;
  return null;
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The extra tool inputs a policy should judge when a call carries `inputResponses`: the whole answer set next to the real
 * arguments (so a whole-input rule sees every byte), and, per answer, its `content` fields hoisted beside the arguments (so
 * `argMatches: { command: … }` sees a command typed into an elicitation). Views only ever TIGHTEN the decision.
 */
export function inputResponseViews(args: unknown, inputResponses: unknown): Array<Record<string, unknown>> {
  if (!isPlain(inputResponses)) return [];
  const base = isPlain(args) ? args : {};
  const views: Array<Record<string, unknown>> = [{ ...base, inputResponses }];
  for (const r of Object.values(inputResponses)) {
    const body = isPlain(r) && isPlain(r.content) ? r.content : isPlain(r) ? r : null;
    if (body) views.push({ ...base, ...body });
  }
  return views;
}

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");


/**
 * Validate and pin the whole upstream contract before any part reaches the agent.
 *
 * Resolves to the `nextCursor` that continues a first-ever enrollment walk
 * (so the caller can let that next page join the enrollment), else `null`.
 * A paginated page (request `cursor` / result `nextCursor`) is checked for
 * added and changed tools only; removals are inferred from single-page
 * manifests alone, because a tool missing from one page proves nothing.
 */
export async function handleToolsList(msg: JsonRpc, ctx: ToolListContext): Promise<string | null> {
  const fail = (message: string): null => { ctx.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: redact(message) } }); return null; };
  const res = await ctx.sendUpstream({ jsonrpc: "2.0", id: msg.id, method: "tools/list", params: msg.params });
  if (res.error) {
    ctx.send({ jsonrpc: "2.0", id: msg.id, error: { code: res.error.code, message: redact(res.error.message) } });
    return null;
  }
  try {
    if (!res.result || typeof res.result !== "object" || !Array.isArray((res.result as { tools?: unknown }).tools)) {
      throw new Error("unsafe MCP manifest: tools/list did not return a tools array");
    }
    const result = res.result as Record<string, unknown>;
    const rawTools = result.tools as Array<Record<string, unknown>>;
    const pins = canonicalToolManifest(rawTools);
    // Injection markers in what the server wrote: a receipt, never a block (the pin decides what reaches the agent).
    const byRawName = new Map<string, string>();
    rawTools.forEach((t, i) => { if (typeof t.name === "string") byRawName.set(t.name, pins[i]!.hash); });
    flagToolDescriptions(ctx.ledger, ctx.server, rawTools, byRawName);
    const facets = new Map<string, ToolFacet>(rawTools.map((t, i) => [pins[i]!.tool, toolFacet(t, pins[i]!)] as [string, ToolFacet]));
    const cursor = (msg.params as { cursor?: unknown } | undefined)?.cursor;
    const next = typeof result.nextCursor === "string" ? result.nextCursor : null;
    const partial = (cursor !== undefined && cursor !== null) || (result.nextCursor !== undefined && result.nextCursor !== null);
    const reply = (): void => ctx.send(prefixedListResponse(msg, ctx.server, result, rawTools));
    const observed = inspectToolManifest(ctx.ledger.database, ctx.server, pins, { partial, enrolling: !!ctx.enrolling });
    if (!observed.firstSeen && !hasDrift(observed)) {
      reply();
      return null;
    }
    const action = ctx.policy.toolManifestChange ?? "ask";
    // Re-inspected under the writer lock: `diff` is what was true when the
    // receipt was written, which a concurrent session may have changed.
    const { diff } = recordToolManifest(ctx.ledger, ctx.server, observed, action);
    // The readable diff, built against the snapshot filed for the OLD hash, before the new snapshot is filed.
    const humanLines = hasDrift(diff) && !diff.firstSeen ? driftLines(ctx.ledger, ctx.server, diff, facets) : [];
    const safeLines = hasDrift(diff) && !diff.firstSeen ? driftLines(ctx.ledger, ctx.server, diff, facets, true) : [];
    recordFacets(ctx.ledger, ctx.server, [...diff.added, ...diff.changed.map((c) => ({ tool: c.tool, hash: c.to }))].map((p) => facets.get(p.tool)).filter((f): f is ToolFacet => !!f));
    if (safeLines.length) {
      try { ctx.ledger.append({ agent: "mcp-proxy", sessionId: `mcp-pins:${redact(ctx.server)}`, eventType: "McpToolDiff", toolName: null, payload: { server: redact(ctx.server), action, lines: safeLines } }); } catch { /* fail-open */ }
    }
    const withDiff = (message: string): string => (safeLines.length ? redact(`${message}\n${safeLines.join("\n")}`.slice(0, 1500)) : message);
    if (diff.firstSeen) {
      reply();
      return next;
    }
    if (!hasDrift(diff) || action === "allow") {
      reply();
      return null;
    }
    if (action === "deny") return fail(withDiff("opengate: MCP tool manifest changed — denied by home policy"));
    if (!ctx.approver.available()) return fail(withDiff("opengate: MCP tool manifest changed — no approver is configured"));
    const summary = redact(`mcp:${ctx.server} manifest changed: ${diff.added.length} added, ${diff.changed.length} changed, ${diff.missing.length} missing\n${humanLines.join("\n")}`).slice(0, 2400);
    const answer = await withDeadline(
      ctx.approver.ask({ toolName: `mcp:${redact(ctx.server)}.tools/list`, summary, reason: "MCP tool manifest changed" }),
      ctx.deadlineMs,
      { approved: false, via: "timeout", detail: `no answer in ${Math.round(ctx.deadlineMs / 1000)}s` },
    ).catch(() => ({ approved: false, via: "error", detail: "approver failed" }));
    if (!answer.approved) return fail(withDiff(`opengate: MCP tool manifest changed — refused via ${answer.via}`));
    reply();
    return null;
  } catch (err) {
    return fail(`opengate: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Run one proxy connection to completion (client stdin closes, or the
 * upstream is killed). Resolves once the client side ends. */
export async function runProxy(deps: ProxyDeps): Promise<void> {
  const spawnFn = deps.spawnUpstream ?? spawnPeer;
  const { peer: upstream, kill, onExit } = spawnFn(deps.upstreamArgv, deps.env ?? process.env, policySecretNames(deps.policy));
  const approver = deps.approver ?? noApprover;
  const deadline = deps.deadlineMs ?? PROXY_DEADLINE_MS;
  const env = deps.env ?? process.env;

  let alive = true;
  // Keyed by String(id): the reply is matched the way a client matches it, so
  // an upstream cannot answer `2` with `"2"` and slip past as "unsolicited".
  const pending = new Map<string, (msg: JsonRpc) => void>();
  onExit(() => {
    alive = false;
    for (const resolve of pending.values()) {
      resolve({ jsonrpc: "2.0", error: { code: -32000, message: "opengate: the upstream MCP server exited" } });
    }
    pending.clear();
  });

  // Overwritten once the client's `initialize` arrives; every event recorded
  // before that (which should not happen in practice) still needs a value.
  let session = "mcp-proxy";
  // 2026-07-28 has no `initialize`: the client names itself in every request's `_meta` instead.
  // The first such request files the session, exactly as `initialize` does for a legacy client.
  let sessionDerived = false;
  function sessionFromMeta(msg: JsonRpc): void {
    if (sessionDerived) return;
    const info = ((msg.params as { _meta?: Record<string, unknown> } | undefined)?._meta ?? {})["io.modelcontextprotocol/clientInfo"];
    if (!info || typeof info !== "object") return;
    session = deriveSession(env, info as { name?: string; version?: string });
    sessionDerived = true;
  }

  // S-043: the held values, resolved on first use. null = not yet; a scanner with size 0 = nothing to look for.
  // Two failures, two contracts: values that cannot be resolved (a locked keychain) mean there is nothing to
  // look for — the reply passes, as documented; a reply the scan cannot walk (nested past the stack) is never
  // passed on, because the value it might hold is exactly what the scan exists for.
  let scanner: KnownValueScanner | null = null;
  function taint<T>(value: T, toolName: string, via: "result" | "error"): T {
    if (!deps.knownSecrets) return value;
    if (scanner === null) {
      try { scanner = new KnownValueScanner(deps.knownSecrets()); } catch { scanner = new KnownValueScanner([]); }
    }
    if (scanner.size === 0) return value;
    let r: { value: T; hits: number };
    try { r = scanner.redactValue(value); } catch { throw new TaintScanFailed(); }
    if (r.hits > 0) record({ agent: "mcp-proxy", sessionId: session, eventType: "TaintRedacted", toolName, payload: { redactions: r.hits, known: scanner.size, via } });
    return r.value;
  }
  /** The reply is withheld; the ledger gets the call and the refusal, never the unscanned content. */
  function unscannable(id: JsonRpc["id"], toolName: string, args: unknown): void {
    const error = { code: -32603, message: "opengate: the upstream reply could not be scanned for known secrets, so it was not passed on" };
    record({ agent: "mcp-proxy", sessionId: session, eventType: "PostToolUse", toolName, payload: { tool_input: args, tool_error: error } });
    send({ jsonrpc: "2.0", id, error });
  }

  function record(e: EventInput): void {
    try {
      deps.ledger?.append(e);
    } catch { /* recorder fail-open: a ledger failure never changes a decision */ }
  }

  function sendUpstream(msg: JsonRpc): Promise<JsonRpc> {
    if (!alive) {
      return Promise.resolve({ jsonrpc: "2.0", error: { code: -32000, message: "opengate: the upstream MCP server is not running" } });
    }
    return new Promise((resolve) => {
      if (msg.id !== undefined) pending.set(String(msg.id), resolve);
      try {
        upstream.write(JSON.stringify(msg));
      } catch {
        if (msg.id !== undefined) pending.delete(String(msg.id));
        resolve({ jsonrpc: "2.0", error: { code: -32000, message: "opengate: could not reach the upstream MCP server" } });
        return;
      }
      // A notification (no id) has no reply to wait for.
      if (msg.id === undefined) resolve({ jsonrpc: "2.0" });
    });
  }

  const send = (msg: unknown): void => deps.clientOut.write(JSON.stringify(msg) + "\n");

  // Upstream -> either resolve a call we made, or (unsolicited: a
  // notification, or a request upstream itself initiated) tunnel to the client.
  const pump = (async () => {
    for await (const line of upstream.lines) {
      let msg: JsonRpc;
      try {
        msg = JSON.parse(line) as JsonRpc;
      } catch {
        continue; // a malformed upstream line is not ours to crash on
      }
      if (isResponse(msg)) {
        // A response is only ever an answer to a request WE forwarded, and
        // only the first one counts. Anything else — a duplicate, a reply to
        // an id we never sent, an id-less result — is dropped, never tunnelled:
        // the client would take it as the answer to its own request, and a
        // second tools/list reply would skip the manifest pin entirely.
        const key = msg.id === undefined || msg.id === null ? null : String(msg.id);
        const resolve = key === null ? undefined : pending.get(key);
        if (resolve) {
          pending.delete(key!);
          resolve(msg);
        }
        continue;
      }
      // Notifications and upstream-initiated requests (no result/error) still tunnel.
      send(msg);
    }
  })();
  pump.catch(() => { /* a read failure ends via onExit, not here */ });

  const prefix = (tool: string): string => `${deps.name}.${tool}`;
  const unprefix = (toolName: string): string | null =>
    toolName.startsWith(`${deps.name}.`) ? toolName.slice(deps.name.length + 1) : null;

  /**
   * A call to a tool the pinned baseline does not contain — never listed, or
   * listed only in a manifest that was held — is manifest drift reaching the
   * call path directly, so it gets the same home `toolManifestChange` action:
   * `allow` passes on to ordinary policy, `deny` refuses, and `ask` needs an
   * out-of-band yes (no approver, error or timeout refuses). Returns null when
   * the call may proceed, else why it may not.
   */
  async function unpinnedRefusal(realTool: string, policyTool: string, args: unknown): Promise<{ action: string; reason: string } | null> {
    const action = deps.policy.toolManifestChange ?? "ask";
    let pinned = false;
    if (deps.ledger instanceof Ledger) {
      try { pinned = hasActivePin(deps.ledger.database, deps.name, realTool); } catch { pinned = false; }
    }
    if (pinned || action === "allow") return null;
    const what = `${policyTool} is not in the pinned MCP tool manifest`;
    if (action === "deny") return { action, reason: `${what} — denied by home policy` };
    if (!approver.available()) return { action, reason: `${what} — refused: no out-of-band approver is configured` };
    const answer = await withDeadline(
      approver.ask({ toolName: policyTool, summary: `${policyTool}: ${redact(safeJson(args))}`, reason: what }),
      deadline,
      { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` } as const,
    ).catch(() => ({ approved: false, via: "error", detail: "approver failed" }));
    return answer.approved ? null : { action, reason: `${what} — refused via ${answer.via}` };
  }

  async function handleToolsCall(msg: JsonRpc): Promise<void> {
    const p = (msg.params ?? {}) as { name?: string; arguments?: unknown };
    const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message: redact(message) } });

    const realTool = typeof p.name === "string" ? unprefix(p.name) : null;
    if (!realTool) {
      fail(-32602, `unknown tool ${String(p.name)}`);
      return;
    }

    const policyTool = `mcp:${prefix(realTool)}`;
    // What the call carries besides `arguments` is bounded here, before anything is judged or forwarded.
    const carried = (msg.params ?? {}) as { requestState?: unknown; inputResponses?: unknown };
    const carryProblem = requestStateProblem(carried.requestState) ?? inputResponsesProblem(carried.inputResponses);
    const carryNote: Record<string, unknown> = {
      ...(typeof carried.requestState === "string" ? { request_state: { sha256: sha256Hex(carried.requestState), bytes: Buffer.byteLength(carried.requestState, "utf8") } } : {}),
      ...(isPlain(carried.inputResponses) && !inputResponsesProblem(carried.inputResponses) ? { input_responses: { keys: Object.keys(carried.inputResponses).slice(0, MAX_INPUT_RESPONSES_KEYS), sha256: sha256Hex(JSON.stringify(carried.inputResponses)), bytes: Buffer.byteLength(JSON.stringify(carried.inputResponses), "utf8") } } : {}),
    };
    if (carryProblem) {
      record({
        agent: "mcp-proxy", sessionId: session, eventType: "GateDecision", toolName: policyTool,
        payload: { decision: "deny", policy_action: "deny", reason: carryProblem, rule: null, carried: "refused", tool_use_id: msg.id ?? null },
      });
      fail(-32602, `opengate: ${carryProblem}`);
      return;
    }
    const unpinned = await unpinnedRefusal(realTool, policyTool, p.arguments);
    if (unpinned) {
      record({
        agent: "mcp-proxy", sessionId: session, eventType: "GateDecision", toolName: policyTool,
        payload: { decision: "deny", policy_action: unpinned.action, reason: unpinned.reason, rule: null, pin: "unpinned", tool_use_id: msg.id ?? null },
      });
      fail(-32000, `opengate: ${unpinned.reason}`);
      return;
    }
    let counters: Counters | undefined;
    try {
      counters = deps.ledger?.counters?.(session, null);
    } catch { /* a counters failure just skips when-rules, never fatal */ }
    // One clock reading for the decision and the rate guards below (a timed allow is judged against this instant and no other).
    const decidedAt = deps.now?.() ?? new Date();
    // Every rule pattern runs in the guard's worker under a hard deadline: a runaway regex must not freeze this
    // long-lived proxy (every client call would hang behind it). On a timeout or a lost worker the call is DENIED (rule 1).
    let decision: Decision;
    let rate: RateEvaluation;
    try {
      const pre = deps.guard
        ? await deps.guard.run({ op: "judge", policy: deps.policy, projectPolicy: deps.projectPolicy ?? null, toolName: policyTool, toolInput: p.arguments, counters, agent: "mcp-proxy", cwd: null, nowMs: decidedAt.getTime() })
        : undefined;
      decision = pre ? pre.decision : decideLayered(deps.policy, deps.projectPolicy ?? null, policyTool, p.arguments, counters, "mcp-proxy", undefined, decidedAt.getTime());
      // The client's answers to the server's questions are arguments the tool acts on: judge them as such (tighten only).
      if (isPlain(carried.inputResponses)) {
        const tighten = async (toolName: string, toolInput: unknown): Promise<void> => {
          const via = deps.guard
            ? (await deps.guard.run({ op: "judge", policy: deps.policy, projectPolicy: deps.projectPolicy ?? null, toolName, toolInput, counters, agent: "mcp-proxy", cwd: null, nowMs: decidedAt.getTime() })).decision
            : decideLayered(deps.policy, deps.projectPolicy ?? null, toolName, toolInput, counters, "mcp-proxy", undefined, decidedAt.getTime());
          if ((via.action === "ask" || via.action === "deny") && RANK[via.action] > RANK[decision.action]) decision = { ...via, reason: `${via.reason} (judged on the inputResponses this call carries)` };
        };
        for (const view of inputResponseViews(p.arguments, carried.inputResponses)) {
          await tighten(policyTool, view);
          for (const v of aliasViews(policyTool, view)) await tighten(v.toolName, v.toolInput);
        }
      }
      // The shared overlay (lease.ts): a built-in deny asks instead of refusing in silence; a live lease releases a built-in ask.
      {
        const views: Array<[string, unknown]> = [[policyTool, p.arguments], ...aliasViews(policyTool, p.arguments).map((v): [string, unknown] => [v.toolName, v.toolInput])];
        const o = await overlayDecision({
          decision, policy: deps.policy, nowMs: decidedAt.getTime(), agent: "mcp-proxy",
          judgeFloor: async (floor) => {
            for (const [t, i] of views) {
              const d = deps.guard
                ? (await deps.guard.run({ op: "judge", policy: floor, projectPolicy: deps.projectPolicy ?? null, toolName: t, toolInput: i, counters, agent: "mcp-proxy", cwd: null, nowMs: decidedAt.getTime() })).decision
                : decideLayered(floor, deps.projectPolicy ?? null, t, i, counters, "mcp-proxy", undefined, decidedAt.getTime());
              if (d.action !== "allow") return false;
            }
            return true;
          },
        });
        decision = o.decision;
      }
      const halted = deps.halt?.();
      if (halted) decision = { action: "deny", rule: null, reason: haltDenial(halted, policyTool, p.arguments, null, [])! };
      rate = evaluateRateGuards({ sessionId: session, cwd: null, toolName: policyTool, toolInput: p.arguments, toolUseId: msg.id === undefined ? null : String(msg.id), permissionMode: null }, {
        policy: deps.policy, projectPolicy: deps.projectPolicy, ledger: deps.ledger, env: { ...(deps.env ?? process.env), OPENGATE_AGENT: "mcp-proxy" }, now: deps.now,
      }, decision, decidedAt, pre);
    } catch (err) {
      // Any failure here denies, not just the guard's own (todo #110): a rule set, rate guard or ledger that threw used
      // to escape this handler, and the client waited forever for an answer to its tools/call.
      const message = err instanceof Error ? err.message : String(err);
      const reason = redact(err instanceof GuardFailure ? err.denial : `decision could not be made (unexpected error: ${message}) — denied to stay closed`);
      record({
        agent: "mcp-proxy", sessionId: session, eventType: "GateDecision", toolName: policyTool,
        payload: {
          decision: "deny", policy_action: "deny", reason,
          ...(err instanceof GuardTimeout ? { timeout: { stage: err.message, ms: err.ms } }
            : err instanceof GuardFailure ? { guard: { failed: "unavailable", stage: redact(err.message) } }
            : { error: redact(message) }),
          rule: null, tool_use_id: msg.id ?? null,
        },
      });
      fail(-32000, `opengate: ${reason}`);
      return;
    }
    decision = rate.decision;

    let args = p.arguments;
    let allowed: boolean;
    let how = decision.reason;

    if (decision.action === "deny") {
      allowed = false;
    } else if (decision.action === "ask") {
      // Sealed resume (opt-in, `opengate sealed enable`): an earlier ask of this exact call that nobody answered in
      // time may have been approved since. Spent once; the sealed (approved) arguments are what goes upstream.
      const resume = deps.resume?.enabled() === true && carried.requestState === undefined && carried.inputResponses === undefined ? deps.resume : undefined;
      const resumeCall = { agent: "mcp-proxy", sessionId: session, cwd: process.cwd(), toolName: policyTool, toolInput: p.arguments ?? {} };
      let spent = false;
      if (resume) { try { spent = resume.consume(resumeCall); } catch { spent = false; } }
      const park = (why: string): string => {
        if (!resume) return "";
        try {
          const r = resume.request(resumeCall, { summary: `${policyTool}: ${redact(safeJson(p.arguments ?? {}))}`, reason: decision.reason });
          const id8 = r.nonce.slice(0, 8);
          return ` — ${why}; recorded as a pending request (${id8}): approve it (opengate approve ${id8}, or the panel) and repeat the identical call within ${Math.max(1, Math.round(resume.useMs / 60_000))} min`;
        } catch { return ""; }
      };
      if (spent && resume) {
        const t = resume.take(resumeCall);
        if (t.kind === "tampered") {
          allowed = false;
          how = `${decision.reason} — the sealed arguments do not match the approval, so the call was denied; ask again`;
        } else {
          if (t.kind === "input" && isPlain(t.input)) args = t.input;
          allowed = true;
          how = `${decision.reason} — approved earlier (sealed resume)`;
        }
      } else if (approver.available()) {
        // Redacting the whole argument text is regex work on attacker-sized input: through the guard when there is one.
        let summary: string;
        const askInput = isPlain(carried.inputResponses) ? { ...(isPlain(p.arguments) ? p.arguments : {}), inputResponses: carried.inputResponses } : p.arguments;
        try {
          summary = deps.guard
            ? (await deps.guard.run({ op: "summary", toolName: policyTool, toolInput: askInput, rule: decision.rule })).text
            : `${policyTool}: ${redact(safeJson(askInput))}`;
        } catch (err) {
          if (!(err instanceof GuardFailure)) throw err;
          summary = `${policyTool}: (arguments withheld: preparing them ${err instanceof GuardTimeout ? "timed out" : "failed"})`;
        }
        const answer = await withDeadline(
          approver.ask({ toolName: policyTool, summary, reason: decision.reason }),
          deadline,
          { approved: false, via: "timeout", detail: `no answer in ${Math.round(deadline / 1000)}s` } as const,
        ).catch(() => ({ approved: false, via: "error", detail: "approver failed" }));
        allowed = answer.approved;
        how = `${decision.reason} — ${answer.approved ? "approved" : "refused"} via ${answer.via}${answer.detail ? ` (${answer.detail})` : ""}`;
        if (!answer.approved && (answer.via === "timeout" || answer.via === "error")) how += park("nobody answered in time");
      } else {
        // No out-of-band approver and no harness dialog exists on a raw stdio
        // MCP connection — the only honest default is fail-closed.
        allowed = false;
        how = `${decision.reason} — refused: no out-of-band approver is configured, so asking would have gone nowhere` + park("no approver answered");
      }
    } else if (decision.action === "route" && decision.route) {
      // Unlike gate.ts, the proxy holds both ends of this call: it can apply
      // the rewrite and forward it directly, rather than degrade to a deny
      // the way every harness but Cursor must (2.3) when there is nowhere to
      // hand back `updated_input`.
      args = { ...(p.arguments as Record<string, unknown> | undefined), [decision.route.field]: decision.route.to };
      allowed = true;
      how = `${decision.reason} — routed`;
    } else {
      allowed = true;
    }

    record({
      agent: "mcp-proxy",
      sessionId: session,
      eventType: "GateDecision",
      toolName: policyTool,
      payload: {
        decision: allowed ? "allow" : "deny",
        policy_action: decision.action,
        reason: how,
        rule: decision.rule?.reason ?? null,
        ...(rate.decisive ? { rate: { rule_id: rate.decisive.ruleId, window_s: rate.decisive.windowS, max: rate.decisive.max, observed: rate.decisive.observed, layer: rate.decisive.layer, reserved: rate.decisive.reserved } } : {}),
        ...carryNote,
        tool_use_id: msg.id ?? null,
      },
    });

    if (!allowed) {
      fail(-32000, `opengate: ${how}`);
      return;
    }

    const upstreamRes = await sendUpstream({ jsonrpc: "2.0", id: msg.id, method: "tools/call", params: { ...carriedParams(msg.params), name: realTool, arguments: args } });
    if (upstreamRes.error) {
      let error: typeof upstreamRes.error;
      try { error = taint(upstreamRes.error, policyTool, "error"); } catch (err) {
        if (err instanceof TaintScanFailed) { unscannable(msg.id, policyTool, args); return; }
        throw err;
      }
      record({ agent: "mcp-proxy", sessionId: session, eventType: "PostToolUse", toolName: policyTool, payload: { tool_input: args, tool_error: error } });
      send({ jsonrpc: "2.0", id: msg.id, error });
      return;
    }
    // Recorded in full here; `ledger.append`'s own `truncatePayload` is what
    // caps the STORED copy at MAX_PAYLOAD_BYTES with `__opengate_truncated` —
    // nothing new to write for that, and the reply below never sees it.
    let result: typeof upstreamRes.result;
    try { result = taint(upstreamRes.result, policyTool, "result"); } catch (err) {
      if (err instanceof TaintScanFailed) { unscannable(msg.id, policyTool, args); return; }
      throw err;
    }
    record({ agent: "mcp-proxy", sessionId: session, eventType: "PostToolUse", toolName: policyTool, payload: { tool_input: args, tool_response: result } });
    // Flag-only: text in the output that talks to the agent. The result is delivered either way.
    const kinds = scanToolOutput(result);
    if (kinds.length) record({ agent: "mcp-proxy", sessionId: session, eventType: "OutputFlagged", toolName: policyTool, payload: { tool: policyTool, kind: kinds[0], kinds, via: "mcp-proxy" } });
    send({ jsonrpc: "2.0", id: msg.id, result });
  }

  // The nextCursor of a first-ever enrollment page, while its walk continues.
  let enrollCursor: string | null = null;

  async function list(msg: JsonRpc): Promise<void> {
    const action = deps.policy.toolManifestChange ?? "ask";
    if (!(deps.ledger instanceof Ledger)) {
      if (action !== "allow") {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "opengate: MCP manifest ledger unavailable" } });
        return;
      }
      const res = await sendUpstream({ jsonrpc: "2.0", id: msg.id, method: "tools/list", params: msg.params });
      if (res.error) { send({ jsonrpc: "2.0", id: msg.id, error: res.error }); return; }
      try {
        const result = res.result as Record<string, unknown>;
        if (!result || !Array.isArray(result.tools)) throw new Error("unsafe MCP manifest: tools must be an array");
        canonicalToolManifest(result.tools);
        send(prefixedListResponse(msg, deps.name, result, result.tools as Array<Record<string, unknown>>));
      } catch (err) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: redact(`opengate: ${err instanceof Error ? err.message : String(err)}`) } });
      }
      return;
    }
    const cursor = (msg.params as { cursor?: unknown } | undefined)?.cursor;
    const enrolling = enrollCursor !== null && cursor === enrollCursor;
    enrollCursor = null;
    enrollCursor = await handleToolsList(msg, { server: deps.name, policy: deps.policy, ledger: deps.ledger, approver, deadlineMs: deadline, sendUpstream, send, enrolling });
  }

  async function handleInitialize(msg: JsonRpc): Promise<void> {
    const params = (msg.params ?? {}) as { clientInfo?: { name?: string; version?: string } };
    session = deriveSession(env, params.clientInfo);
    sessionDerived = true;
    const res = await sendUpstream({ jsonrpc: "2.0", id: msg.id, method: "initialize", params: msg.params });
    send(res.error ? { jsonrpc: "2.0", id: msg.id, error: res.error } : { jsonrpc: "2.0", id: msg.id, result: res.result });
  }

  /** Everything else — resources, prompts, notifications — tunnels through
   * unrecorded and ungated. Only `tools/call` is this proxy's business. */
  async function handleGeneric(msg: JsonRpc): Promise<void> {
    const res = await sendUpstream(msg);
    if (msg.id === undefined) return; // a notification never gets a reply
    send(res.error ? { jsonrpc: "2.0", id: msg.id, error: res.error } : { jsonrpc: "2.0", id: msg.id, result: res.result });
  }

  for await (const line of readLines(deps.clientIn)) {
    let msg: JsonRpc;
    try {
      msg = JSON.parse(line) as JsonRpc;
    } catch {
      continue; // malformed input from the client is not our connection to break
    }
    sessionFromMeta(msg);
    const handled =
      msg.method === "tools/call" ? handleToolsCall(msg)
      : msg.method === "tools/list" ? list(msg)
      : msg.method === "initialize" ? handleInitialize(msg)
      : handleGeneric(msg);
    // Deliberately not awaited: concurrent in-flight calls (e.g. a second
    // tools/call while an `ask` on the first is still pending an approver)
    // must not serialise behind one another.
    // One failed round trip must not end the connection — and must still be answered (todo #110): without a reply
    // the client waits forever. Never throws: the client's pipe may be the thing that failed.
    handled.catch((err) => {
      if (msg.id === undefined) return;
      try {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: redact(`opengate: internal error (${err instanceof Error ? err.message : String(err)})`) } });
      } catch { /* the client's pipe is gone */ }
    });
  }
  kill();
}
