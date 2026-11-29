import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "./canonical-json.ts";
import { Ledger, type LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";

export type ToolPin = { tool: string; hash: string };
export type ManifestDiff = {
  firstSeen: boolean;
  unchanged: string[];
  added: ToolPin[];
  changed: Array<{ tool: string; from: string; to: string }>;
  missing: Array<{ tool: string; hash: string }>;
  /** What was observed and how, so `recordToolManifest` can re-inspect under the writer lock. */
  observed: ToolPin[];
  opts: InspectOptions;
};
/**
 * `partial`: this is one page of a paginated `tools/list` (the request carried
 * a cursor or the result a `nextCursor`). A page can show added and changed
 * tools, but a tool absent from one page proves nothing, so removals are only
 * inferred from a single-page manifest.
 *
 * `enrolling`: this page continues, in the same proxy connection, the cursor
 * walk that began with the server's first-ever enrollment. Its new tools join
 * that enrollment instead of asking; a changed pinned tool is still drift.
 */
export type InspectOptions = { partial?: boolean; enrolling?: boolean };
export type ToolPinCounts = { pinned: number; pending: number; changed: number; added: number; missing: number };

const clean = (s: string): string => redact(s);
const eventInput = (eventType: string, server: string, payload: unknown) => ({
  agent: "mcp-proxy", sessionId: `mcp-pins:${clean(server)}`, eventType, toolName: null, payload,
});

/**
 * A tool's identity: SHA-256 over the canonical JSON of the WHOLE raw tool
 * object — every field the proxy forwards (title, annotations, outputSchema,
 * _meta, …), not just name/description/inputSchema, and not a redacted copy.
 * Hashing a redacted copy made any text inside a span redact() masks (a URL
 * password, an `sk-…` run, a value under a secret-sounding key) invisible to
 * drift, while the raw text still reached the agent. The digest reveals none
 * of the text it covers; only the redacted name and the hash are stored.
 */
export function canonicalToolPin(tool: unknown): ToolPin {
  if (!tool || typeof tool !== "object" || Array.isArray(tool) || typeof (tool as { name?: unknown }).name !== "string" || !(tool as { name: string }).name.trim()) {
    throw new Error("unsafe MCP manifest: tool name must be a non-empty string");
  }
  const canonical = canonicalJson(tool);
  return { tool: clean((tool as { name: string }).name), hash: createHash("sha256").update(canonical, "utf8").digest("hex") };
}

export function canonicalToolManifest(value: unknown): ToolPin[] {
  if (!Array.isArray(value)) throw new Error("unsafe MCP manifest: tools must be an array");
  const pins = value.map(canonicalToolPin);
  const seen = new Set<string>();
  for (const pin of pins) {
    if (seen.has(pin.tool)) throw new Error(`unsafe MCP manifest: duplicate tool name ${clean(pin.tool)}`);
    seen.add(pin.tool);
  }
  return pins;
}

/**
 * Has this server ever been enrolled? Any pin row (active or not), or a
 * baseline receipt — an empty first manifest writes the receipt but no row.
 * "No active pins" is NOT the test: an empty first list, or an accepted
 * removal of every tool, would otherwise reopen silent first-seen enrollment.
 */
function everEnrolled(db: DatabaseSync, server: string): boolean {
  const safeServer = clean(server);
  if (db.prepare("SELECT 1 FROM mcp_tool_pins WHERE server = ? LIMIT 1").get(safeServer)) return true;
  return !!db.prepare("SELECT 1 FROM events WHERE session_id = ? AND event_type = 'McpToolPinned' LIMIT 1").get(eventInput("", safeServer, null).sessionId);
}

export function inspectToolManifest(db: DatabaseSync, server: string, pins: ToolPin[], opts: InspectOptions = {}): ManifestDiff {
  const active = db.prepare(
    "SELECT tool, hash FROM mcp_tool_pins WHERE server = ? AND active = 1 ORDER BY tool",
  ).all(clean(server)) as ToolPin[];
  const before = new Map(active.map((p) => [p.tool, p.hash]));
  const after = new Map(pins.map((p) => [p.tool, p.hash]));
  const unchanged: string[] = [];
  const added: ToolPin[] = [];
  const changed: ManifestDiff["changed"] = [];
  const missing: ManifestDiff["missing"] = [];
  for (const pin of pins) {
    const old = before.get(pin.tool);
    if (old === undefined) added.push(pin);
    else if (old === pin.hash) unchanged.push(pin.tool);
    else changed.push({ tool: pin.tool, from: old, to: pin.hash });
  }
  if (!opts.partial) for (const pin of active) if (!after.has(pin.tool)) missing.push({ tool: pin.tool, hash: pin.hash });
  const firstSeen = !everEnrolled(db, server) || (!!opts.enrolling && changed.length === 0 && added.length > 0);
  return { firstSeen, unchanged, added, changed, missing, observed: pins, opts };
}

export const hasDrift = (d: ManifestDiff): boolean => d.added.length + d.changed.length + d.missing.length > 0;

/** Does the proxy's pinned baseline contain this upstream tool? */
export function hasActivePin(db: DatabaseSync, server: string, tool: string): boolean {
  return !!db.prepare("SELECT 1 FROM mcp_tool_pins WHERE server = ? AND tool = ? AND active = 1").get(clean(server), clean(tool));
}

/**
 * Write what `diff` observed. The manifest is re-inspected under the writer
 * lock, so two sessions enrolling or reporting the same drift at once cannot
 * collide on a stale diff: the second one sees the first one's rows and
 * records only what is still new (possibly nothing — `eventId: null`).
 * Returns the diff that was actually in force when the lock was held.
 */
export function recordToolManifest(
  ledger: Ledger, server: string, diff: ManifestDiff, action: "ask" | "deny" | "allow" = "ask",
): { eventId: number | null; diff: ManifestDiff } {
  const safeServer = clean(server);
  let fresh = diff;
  const result = ledger.appendPlanned((db) => {
    fresh = inspectToolManifest(db, safeServer, diff.observed, diff.opts);
    if (fresh.firstSeen) {
      const tools = fresh.added.map((p) => ({ tool: clean(p.tool), hash: clean(p.hash) }));
      return {
        event: eventInput("McpToolPinned", safeServer, { server: safeServer, tools, count: tools.length }),
        mutate: (tx: DatabaseSync, receipt: LedgerEvent) => {
          const insert = tx.prepare("INSERT INTO mcp_tool_pins(server, tool, hash, first_event, active) VALUES (?, ?, ?, ?, 1)");
          for (const pin of tools) insert.run(safeServer, pin.tool, pin.hash, receipt.id);
          return tools.length;
        },
      };
    }
    if (!hasDrift(fresh)) return null;
    const payload = {
      server: safeServer,
      added: fresh.added.map((p) => ({ tool: clean(p.tool), hash: clean(p.hash) })),
      changed: fresh.changed.map((p) => ({ tool: clean(p.tool), from: clean(p.from), to: clean(p.to) })),
      missing: fresh.missing.map((p) => ({ tool: clean(p.tool), hash: clean(p.hash) })),
      action,
    };
    return {
      event: eventInput("McpToolManifestChanged", safeServer, payload),
      mutate: (tx: DatabaseSync, receipt: LedgerEvent) => {
        const insert = tx.prepare("INSERT OR IGNORE INTO mcp_tool_pins(server, tool, hash, first_event, active) VALUES (?, ?, ?, ?, 0)");
        for (const pin of payload.added) insert.run(safeServer, pin.tool, pin.hash, receipt.id);
        for (const pin of payload.changed) insert.run(safeServer, pin.tool, pin.to, receipt.id);
        return payload.added.length + payload.changed.length;
      },
    };
  });
  return { eventId: result?.event.id ?? null, diff: fresh };
}

type PendingChange = {
  event: LedgerEvent;
  added: ToolPin[];
  changed: Array<{ tool: string; from: string; to: string }>;
  missing: Array<{ tool: string; hash: string }>;
};

function parsePayload(e: LedgerEvent): Record<string, unknown> | null {
  if (!e.payload) return null;
  try { return JSON.parse(e.payload) as Record<string, unknown>; } catch { return null; }
}

function latestPending(ledger: Ledger, server: string): PendingChange | null {
  const safeServer = clean(server);
  const events = ledger.scanAll();
  const accepted = new Map<number, Set<string>>();
  for (const e of events) {
    if (e.eventType !== "McpToolPinAccepted") continue;
    const p = parsePayload(e);
    if (p?.server !== safeServer || typeof p.change_event !== "number" || !Array.isArray(p.tools)) continue;
    const set = accepted.get(p.change_event) ?? new Set<string>();
    for (const x of p.tools as Array<{ tool?: unknown }>) if (typeof x.tool === "string") set.add(x.tool);
    accepted.set(p.change_event, set);
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.eventType !== "McpToolManifestChanged") continue;
    const p = parsePayload(event);
    if (p?.server !== safeServer) continue;
    const done = accepted.get(event.id) ?? new Set<string>();
    const added = (Array.isArray(p.added) ? p.added : []).filter((x: ToolPin) => !done.has(x.tool)) as ToolPin[];
    const changed = (Array.isArray(p.changed) ? p.changed : []).filter((x: { tool: string }) => !done.has(x.tool)) as PendingChange["changed"];
    const missing = (Array.isArray(p.missing) ? p.missing : []).filter((x: { tool: string }) => !done.has(x.tool)) as PendingChange["missing"];
    return added.length || changed.length || missing.length ? { event, added, changed, missing } : null;
  }
  return null;
}

export function toolPinDetails(ledger: Ledger, server: string): {
  active: ToolPin[]; pending: PendingChange | null; counts: ToolPinCounts;
} {
  const safeServer = clean(server);
  const active = ledger.database.prepare(
    "SELECT tool, hash FROM mcp_tool_pins WHERE server = ? AND active = 1 ORDER BY tool",
  ).all(safeServer) as ToolPin[];
  const pending = latestPending(ledger, safeServer);
  const counts = {
    pinned: active.length,
    pending: pending ? pending.added.length + pending.changed.length + pending.missing.length : 0,
    changed: pending?.changed.length ?? 0,
    added: pending?.added.length ?? 0,
    missing: pending?.missing.length ?? 0,
  };
  return { active, pending, counts };
}

export function toolPinStatus(ledger: Ledger, server: string): ToolPinCounts {
  return toolPinDetails(ledger, server).counts;
}

export function acceptToolPins(ledger: Ledger, server: string, tools?: string[]): { accepted: number; eventId: number } {
  const safeServer = clean(server);
  const pending = latestPending(ledger, safeServer);
  if (!pending) throw new Error(`no pending MCP tool-manifest observation for ${safeServer}`);
  const all = [...pending.added.map((p) => ({ tool: p.tool, from: null as string | null, to: p.hash as string | null })),
    ...pending.changed.map((p) => ({ tool: p.tool, from: p.from as string | null, to: p.to as string | null })),
    ...pending.missing.map((p) => ({ tool: p.tool, from: p.hash as string | null, to: null as string | null }))];
  const requested = tools?.length ? [...new Set(tools.map(clean))] : all.map((p) => p.tool);
  const selected = requested.map((name) => {
    const found = all.find((p) => p.tool === name);
    if (!found) throw new Error(`MCP tool ${name} is not pending`);
    return found;
  });
  const payload = { server: safeServer, change_event: pending.event.id, tools: selected, accepted: selected.length };
  const result = ledger.appendDerived(eventInput("McpToolPinAccepted", safeServer, payload), (db) => {
    const deactivate = db.prepare("UPDATE mcp_tool_pins SET active = 0 WHERE server = ? AND tool = ? AND active = 1");
    const activate = db.prepare("UPDATE mcp_tool_pins SET active = 1 WHERE server = ? AND tool = ? AND hash = ?");
    for (const pin of selected) {
      deactivate.run(safeServer, pin.tool);
      if (pin.to !== null && activate.run(safeServer, pin.tool, pin.to).changes !== 1) {
        throw new Error(`pending MCP pin missing for ${pin.tool}`);
      }
    }
    return selected.length;
  });
  return { accepted: result.value, eventId: result.event.id };
}
