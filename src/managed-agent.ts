/**
 * A recorder for Anthropic's Managed Agents session event stream.
 *
 * Managed Agents (docs.claude.com -> platform.claude.com/docs/en/managed-agents,
 * beta header managed-agents-2026-04-01) runs an agent loop AND its sandbox on
 * Anthropic's own infrastructure -- there is no local process to gate. This module
 * only READS the session's event stream (GET /v1/sessions/{id}/events/stream,
 * Server-Sent Events, header x-api-key, key from env var ANTHROPIC_API_KEY)
 * and writes a PostToolUse-shaped ledger row for every tool call it observes. It
 * cannot refuse a tool call -- the sandbox is Anthropic's, not ours -- it can
 * only record. See docs/plans/2026-09-17-p5-managed-agent.md Section 0 for the
 * researched contract (endpoints, headers, event names, reconnection) with
 * quotes and URLs; nothing here is invented past what that page documents.
 *
 * Reconnection: the API has no Last-Event-ID mechanism (checked; absent from
 * the docs). Its own documented procedure is "open a new stream, list the full
 * event history to seed a set of seen event IDs, tail the live stream skipping
 * duplicates." We use a lighter version of that: sinceEventId names one
 * already-recorded event; the full history is fetched once, anything after
 * that id is treated as catch-up, and every ledger row carries sourceUuid:
 * event.id so a source_uuid UNIQUE-index collision (migrate.ts) is a second,
 * cheap safety net against double-recording at the history/live boundary.
 *
 * Fail-open, like every recorder in this codebase: a network error stops the
 * follow and reports where it left off -- it never fabricates a synthetic event
 * to paper over the gap, and never retries forever.
 */
import { redactValue } from "./redact.ts";
import type { EventInput } from "./ledger.ts";

export const MANAGED_AGENTS_BASE_URL = "https://api.anthropic.com";
export const MANAGED_AGENTS_BETA = "managed-agents-2026-04-01";
export const ANTHROPIC_VERSION = "2023-06-01";

/** One event off the stream (or out of the history list), as loosely typed as
 * the documented shape allows -- agent.custom_tool_use/agent.mcp_tool_use
 * are only shown in the docs with an id field, so name is optional here
 * rather than assumed. */
export type ManagedAgentEvent = {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  [key: string]: unknown;
};

/** The three tool-invocation event types the docs name. Everything else
 * (agent.message, session.status_*, ...) is observed and can stop the
 * follow (session.status_idle) but is never written as a PostToolUse row. */
const TOOL_USE_TYPES = new Set(["agent.tool_use", "agent.custom_tool_use", "agent.mcp_tool_use"]);

export type LedgerLike = {
  append(e: EventInput, opts?: { sourceUuid?: string }): unknown;
};

export type FollowDeps = {
  sessionId: string;
  /** The Anthropic API key value (from ANTHROPIC_API_KEY), read by the CLI
   * layer and handed in here -- this module never reads environment itself. */
  key: string;
  ledger: LedgerLike;
  /** Stop after the session goes idle rather than following forever. */
  untilDone?: boolean;
  /** Resume point: an event id already recorded on a previous run. History
   * events at or before it are skipped; only later ones are replayed. */
  sinceEventId?: string;
  /** Overridable for tests (a loopback fixture server). */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Called for every event seen (including non-tool ones), live or catch-up --
   * the CLI uses this to print progress. Never throws into the follow loop. */
  onEvent?: (e: ManagedAgentEvent, phase: "history" | "live") => void;
};

export type FollowResult = {
  outcome: "done" | "stream-ended" | "network-error";
  /** The last event id actually observed, live or catch-up -- what a caller
   * should pass as sinceEventId to resume. Null if nothing was ever seen. */
  lastEventId: string | null;
  /** Tool-use events written to the ledger (successful appends only). */
  recorded: number;
  /** Frames that were not valid JSON, or events dropped by a failed/duplicate append. */
  malformed: number;
  /** Set only when outcome === "network-error". */
  error?: string;
};

function authHeaders(key: string): Record<string, string> {
  return {
    "x-api-key": key,
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-beta": MANAGED_AGENTS_BETA,
  };
}

/**
 * Split an SSE byte stream into data: <json> frames and parse each as JSON.
 * A frame that fails to parse is reported via onMalformed and skipped --
 * malformed events are skipped and counted (brief) -- never thrown, never
 * fabricated.
 *
 * Exported for its own unit test: SSE framing is the one piece of this module
 * with no dependency on the network or the ledger.
 */
export async function* parseSseFrames(
  body: AsyncIterable<Uint8Array>,
  onMalformed: () => void,
): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let sep: number;
    // SSE frames are separated by a blank line; a frame may carry more than
    // one data: line (only the delta-preview events do, in practice), so
    // every data: line in the frame is joined before parsing.
    while ((sep = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (!dataLines.length) continue; // a comment/keepalive frame, not data
      try {
        yield JSON.parse(dataLines.join("\n"));
      } catch {
        onMalformed();
      }
    }
  }
}

/** event.ids already recorded (or older than sinceEventId), pulled once
 * from the plain (non-streaming) event history endpoint. Returns null when
 * sinceEventId was given but never found in the history -- the caller must
 * not guess a boundary it does not actually have. */
async function fetchHistoryCatchUp(
  sessionId: string,
  sinceEventId: string,
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch,
): Promise<ManagedAgentEvent[] | null> {
  const res = await fetchImpl(baseUrl + "/v1/sessions/" + sessionId + "/events?beta=true", {
    headers: authHeaders(key),
  });
  if (!res.ok) throw new Error("opengate: managed-agent history fetch failed (" + res.status + ")");
  const body = (await res.json()) as unknown;
  const list: unknown[] = Array.isArray(body)
    ? body
    : Array.isArray((body as { data?: unknown[] })?.data)
      ? (body as { data: unknown[] }).data
      : [];
  const events = list.filter((e): e is ManagedAgentEvent => !!e && typeof e === "object" && typeof (e as ManagedAgentEvent).type === "string");
  const cursor = events.findIndex((e) => e.id === sinceEventId);
  if (cursor < 0) return null; // unknown cursor: caller skips catch-up, warns, tails live
  return events.slice(cursor + 1);
}

/** Build the PostToolUse-equivalent ledger row for one tool-use event. Only
 * fields the docs actually show are read; nothing about agent.custom_tool_use
 * / agent.mcp_tool_use beyond their id is assumed, so toolName is null for
 * those unless name happens to be present. */
function toLedgerEvent(sessionId: string, e: ManagedAgentEvent): EventInput {
  return {
    agent: "managed:" + sessionId.slice(0, 8),
    sessionId,
    eventType: "PostToolUse",
    toolName: typeof e.name === "string" ? e.name : null,
    payload: redactValue(e),
  };
}

/** Record one event if it is tool-use-shaped; a duplicate source_uuid (the
 * history/live boundary can overlap by one) or any other append failure is
 * swallowed here -- fail-open, the follow itself must never crash on a ledger
 * problem. Returns true if a row was actually written. */
function recordIfToolUse(deps: FollowDeps, e: ManagedAgentEvent): boolean {
  if (!TOOL_USE_TYPES.has(e.type)) return false;
  try {
    deps.ledger.append(toLedgerEvent(deps.sessionId, e), { sourceUuid: e.id });
    return true;
  } catch {
    return false; // duplicate source_uuid, or a ledger error -- either way, not fatal
  }
}

/**
 * Follow one Managed Agents session's event stream and record every tool call
 * as a ledger event. Never throws: every outcome, including a network error,
 * comes back as a FollowResult.
 */
export async function followSession(deps: FollowDeps): Promise<FollowResult> {
  const baseUrl = deps.baseUrl ?? MANAGED_AGENTS_BASE_URL;
  const fetchImpl = deps.fetchImpl ?? fetch;
  let lastEventId: string | null = null;
  let recorded = 0;
  let malformed = 0;

  try {
    if (deps.sinceEventId) {
      const catchUp = await fetchHistoryCatchUp(deps.sessionId, deps.sinceEventId, baseUrl, deps.key, fetchImpl);
      if (catchUp === null) {
        // Documented behavior has no fallback for an unknown cursor -- we are
        // honest about it rather than replaying everything or nothing on a guess.
        deps.onEvent?.({ type: "opengate.since_event_not_found", id: deps.sinceEventId }, "history");
      } else {
        for (const e of catchUp) {
          lastEventId = e.id ?? lastEventId;
          if (recordIfToolUse(deps, e)) recorded++;
          deps.onEvent?.(e, "history");
        }
      }
    }

    const streamRes = await fetchImpl(baseUrl + "/v1/sessions/" + deps.sessionId + "/events/stream?beta=true", {
      headers: { ...authHeaders(deps.key), accept: "text/event-stream" },
    });
    if (!streamRes.ok || !streamRes.body) {
      return { outcome: "network-error", lastEventId, recorded, malformed, error: "opengate: managed-agent stream failed (" + streamRes.status + ")" };
    }

    for await (const raw of parseSseFrames(streamRes.body as unknown as AsyncIterable<Uint8Array>, () => malformed++)) {
      const e = raw as ManagedAgentEvent;
      if (!e || typeof e.type !== "string") { malformed++; continue; }
      lastEventId = e.id ?? lastEventId;
      const wrote = recordIfToolUse(deps, e);
      if (wrote) recorded++;
      deps.onEvent?.(e, "live");
      if (deps.untilDone && e.type === "session.status_idle") {
        return { outcome: "done", lastEventId, recorded, malformed };
      }
    }
    return { outcome: "stream-ended", lastEventId, recorded, malformed };
  } catch (err) {
    // Fail-open: the follow stops and says where it got to; it never invents
    // an event to fill the gap and never retries here (the operator decides,
    // with --since-event <lastEventId>).
    return { outcome: "network-error", lastEventId, recorded, malformed, error: err instanceof Error ? err.message : String(err) };
  }
}
