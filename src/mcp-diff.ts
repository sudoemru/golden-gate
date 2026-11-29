/**
 * Readable diffs for MCP tool-manifest drift (ADR-017).
 *
 * The pin (mcp-pins.ts) is a hash: it says THAT a tool changed, not WHAT. A human asked "approve this
 * manifest change?" needs the what. So whenever the proxy records a baseline or a drift it also files a
 * `McpToolSnapshot` receipt per tool — a redacted, clipped FACET (description, property names, a short
 * digest of the rest) — and the next drift is explained against the facet stored for the old hash.
 * Snapshots are separate events on purpose: the pin receipts stay small and parseable, and a snapshot
 * that fails to write only costs the diff its "before" half (the diff then says so).
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";
import type { Ledger } from "./ledger.ts";
import type { ManifestDiff, ToolPin } from "./mcp-pins.ts";
import { redact } from "./redact.ts";
import { scanToolDescription } from "./tool-scan.ts";

export type ToolFacet = {
  tool: string;
  hash: string;
  title?: string;
  description: string;
  /** The description tripped a tool-scan marker: it is held in memory for the approver but never written to the ledger. */
  flagged?: boolean;
  props: string[];
  required: string[];
  /** Digests, not text: the whole inputSchema, and every field besides name/title/description/inputSchema. */
  schemaSha: string;
  otherSha: string;
};

const DESC_MAX = 600;
const sha12 = (v: unknown): string => createHash("sha256").update(canonicalJson(v), "utf8").digest("hex").slice(0, 12);
const names = (o: unknown): string[] => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o as object).map((k) => redact(k)).sort().slice(0, 60) : []);

export function toolFacet(tool: Record<string, unknown>, pin: ToolPin): ToolFacet {
  const schema = (tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {}) as Record<string, unknown>;
  const { name: _n, title: _t, description: _d, inputSchema: _s, ...rest } = tool;
  void _n; void _t; void _d; void _s;
  const flagged = scanToolDescription(tool).length > 0;
  return {
    tool: pin.tool,
    hash: pin.hash,
    ...(typeof tool.title === "string" ? { title: redact(tool.title).slice(0, 120) } : {}),
    description: redact(typeof tool.description === "string" ? tool.description : "").slice(0, DESC_MAX),
    ...(flagged ? { flagged: true } : {}),
    props: names(schema.properties),
    required: Array.isArray(schema.required) ? (schema.required as unknown[]).filter((x): x is string => typeof x === "string").map((x) => redact(x)).sort().slice(0, 60) : [],
    schemaSha: sha12(schema),
    otherSha: sha12(rest),
  };
}

const SESSION = (server: string): string => `mcp-pins:${redact(server)}`;

/**
 * File one snapshot receipt per chunk. A flagged description is NOT stored (a poisoned text the agent never
 * saw must not become searchable ledger text); its diff is shown to the human from memory only.
 * Fail-open: a failure costs the diff its "before" half, nothing else.
 */
export function recordFacets(ledger: Ledger, server: string, facets: ToolFacet[]): void {
  try {
    const storable = facets.map((f) => (f.flagged ? { ...f, description: "" } : f));
    for (let i = 0; i < storable.length; i += 8) {
      ledger.append({ agent: "mcp-proxy", sessionId: SESSION(server), eventType: "McpToolSnapshot", toolName: null, payload: { server: redact(server), tools: storable.slice(i, i + 8) } });
    }
  } catch { /* recorder fail-open */ }
}

/** The facet stored for (tool, hash), newest snapshot first; null when none was ever filed. */
export function findFacet(ledger: Ledger, server: string, tool: string, hash: string): ToolFacet | null {
  try {
    const ids = (ledger.database.prepare("SELECT id FROM events WHERE session_id = ? AND event_type = 'McpToolSnapshot' ORDER BY id DESC LIMIT 400").all(SESSION(server)) as Array<{ id: number }>).map((r) => r.id);
    for (const e of ledger.getMany(ids)) {
      let p: { tools?: ToolFacet[] } | null = null;
      try { p = e.payload ? (JSON.parse(e.payload) as { tools?: ToolFacet[] }) : null; } catch { p = null; }
      const hit = p?.tools?.find((f) => f.tool === tool && f.hash === hash);
      if (hit) return hit;
    }
  } catch { /* none */ }
  return null;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** `…common[-removed-][+added+]common…` for two strings, bounded. */
export function textDiff(a: string, b: string, width = 160): string {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const pre = a.slice(Math.max(0, p - 30), p);
  const post = a.slice(a.length - s, a.length - s + 30);
  const del = a.slice(p, a.length - s);
  const add = b.slice(p, b.length - s);
  return `${p > 30 ? "…" : ""}${pre}${del ? `[-${clip(del, width)}-]` : ""}${add ? `[+${clip(add, width)}+]` : ""}${post}${s > 30 ? "…" : ""}`;
}

export function facetDiff(before: ToolFacet, after: ToolFacet, safe = false): string[] {
  const out: string[] = [];
  const word = (s: string): string => (/^[\w.:-]{1,40}$/.test(s) ? s : "(unusual name)");
  if (before.title !== after.title) out.push(safe ? "title changed" : `title: ${JSON.stringify(before.title ?? "")} → ${JSON.stringify(after.title ?? "")}`);
  if (before.description !== after.description || before.flagged || after.flagged) {
    if (before.description === after.description && !before.flagged && !after.flagged) { /* equal */ }
    else if (safe) out.push(`description changed (${before.description.length} → ${after.description.length} chars)${after.flagged ? ", injection markers present" : ""}`);
    else if (before.flagged && !before.description) out.push(`description: (earlier text withheld: it was flagged) now: ${clip(after.description, 300)}`);
    else out.push(`description: ${textDiff(before.description, after.description)}`);
  }
  const addedProps = after.props.filter((x) => !before.props.includes(x));
  const goneProps = before.props.filter((x) => !after.props.includes(x));
  if (addedProps.length) out.push(`input properties added: ${addedProps.map(word).join(", ")}`);
  if (goneProps.length) out.push(`input properties removed: ${goneProps.map(word).join(", ")}`);
  const req = (f: ToolFacet): string => f.required.join(",");
  if (req(before) !== req(after)) out.push(safe ? "required properties changed" : `required: [${req(before)}] → [${req(after)}]`);
  if (before.schemaSha !== after.schemaSha && !addedProps.length && !goneProps.length && req(before) === req(after)) out.push("inputSchema changed inside a property (type, enum, default or description)");
  if (before.otherSha !== after.otherSha) out.push("other fields changed (annotations, outputSchema, _meta …)");
  return out.length ? out : ["no visible field changed (digest differs)"];
}

/**
 * Human lines for a drift. `facets` = the observed tools' facets (by tool name). `safe` = nothing the server wrote
 * (no description text): for the error the AGENT receives and for the receipt, where text could be read back later.
 */
export function driftLines(ledger: Ledger, server: string, diff: ManifestDiff, facets: Map<string, ToolFacet>, safe = false): string[] {
  const lines: string[] = [];
  const nm = (s: string): string => (/^[\w.:-]{1,60}$/.test(s) ? s : "(unusual name)");
  for (const a of diff.added) lines.push(safe ? `+ ${nm(a.tool)}` : `+ ${a.tool}: ${clip(facets.get(a.tool)?.description || "(no description)", 120)}`);
  for (const c of diff.changed) {
    const next = facets.get(c.tool);
    const prev = findFacet(ledger, server, c.tool, c.from);
    if (!next) { lines.push(`~ ${nm(c.tool)}: changed`); continue; }
    lines.push(`~ ${safe ? nm(c.tool) : c.tool}:`);
    if (!prev) lines.push("    (no earlier snapshot of this tool — it was pinned before snapshots existed)", ...(safe ? [] : [`    now: ${clip(next.description, 200)}`]));
    else for (const l of facetDiff(prev, next, safe)) lines.push(`    ${l}`);
  }
  for (const m of diff.missing) lines.push(`- ${safe ? nm(m.tool) : m.tool}: no longer offered`);
  return lines.slice(0, 40);
}
