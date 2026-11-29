/**
 * `opengate history` — what a fact used to say, and what a file used to be.
 *
 * Nothing here is new storage. A fact's history is the supersede chain the
 * store already keeps, walked in BOTH directions from wherever the reader
 * started; a file's history is the Edit and Write events the ledger already
 * holds for that path. 2,097 Edit events on the live ledger carry old_string
 * and new_string, so file history is a diff, not a list of who wrote when.
 *
 * Every string that leaves here passes redact(), under the same contract as
 * `why` and `recall`.
 */

import type { LedgerEvent } from "./ledger.ts";
import type { Memory, MemoryStore } from "./memory.ts";
import { redact } from "./redact.ts";
import { resolveFact, validityEnd } from "./why.ts";
import { atOrBefore, type Stamp } from "./provenance.ts";

export type Link = {
  memory: Memory; receipts: LedgerEvent[]; knownAt: string;
  validFrom: { event: number; ts: string };
  invalidatedBy: { event: number; ts: string } | null;
  stoodAtCutoff: boolean | null;
};
export type FactHistory = { chain: Link[]; asOf: Stamp | null };

export type FileChange = {
  event: LedgerEvent;
  kind: "edit" | "write" | "truncated" | "restore";
  old?: string;
  new?: string;
  /** For a full write: how much was written. The content itself is not replayed. */
  chars?: number;
  /**
   * For kind "restore" only — carried straight from the `restore` receipt's
   * payload (see restore.ts). `sourceEventId` is the Edit this reversed;
   * `decision` is what the policy said about the synthetic reverse edit;
   * `applied` is whether it was actually written, independent of `decision`
   * (an `ask` needs `--yes` too).
   */
  sourceEventId?: number;
  decision?: string;
  applied?: boolean;
  bytesBefore?: number;
  bytesAfter?: number;
};

// ── facts ────────────────────────────────────────────────────────────────────

/**
 * The whole chain a fact belongs to, oldest first.
 *
 * `idOrQuery` is a row id or words. Words go through `why`'s matcher, which
 * only searches current facts — that is the right end to start from, because
 * the reader is asking about what the brain believes now and wants to see how
 * it got there.
 */
export function factHistory(store: MemoryStore, events: LedgerEvent[], idOrQuery: string, opts: { asOf?: Stamp } = {}): FactHistory | null {
  const start = resolveFact(store, idOrQuery, opts).match;
  if (!start) return null;

  const all = store.all();
  const seen = new Set<number>([start.id]);

  // Back to the root: whoever this one replaced, and so on.
  const back: Memory[] = [];
  let cur: Memory | undefined = start;
  while (cur) {
    const prev = all.find((m) => m.supersededBy === cur!.id);
    if (!prev || seen.has(prev.id)) break;
    seen.add(prev.id);
    back.unshift(prev);
    cur = prev;
  }

  // Forward to the head: whoever replaced this one, and so on.
  const fwd: Memory[] = [];
  cur = start;
  while (cur?.supersededBy != null) {
    const next = store.get(cur.supersededBy);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    fwd.push(next);
    cur = next;
  }

  const byId = new Map(events.map((e) => [e.id, e]));
  const receiptsOf = (m: Memory): LedgerEvent[] =>
    m.sourceEventIds.map((id) => byId.get(id)).filter((e): e is LedgerEvent => !!e).sort((a, b) => a.id - b.id);

  const stampOf = (id: number): Stamp => ({ id, ts: byId.get(id)?.ts ?? "" });
  return {
    asOf: opts.asOf ?? null,
    chain: [...back, start, ...fwd].map((memory) => {
      const validFrom = stampOf(memory.validFromEvent);
      const invalidated = memory.invalidatedByEvent === null ? null : stampOf(memory.invalidatedByEvent);
      return {
        memory, receipts: receiptsOf(memory), knownAt: memory.createdAt,
        validFrom: { event: validFrom.id, ts: validFrom.ts },
        invalidatedBy: invalidated ? { event: invalidated.id, ts: invalidated.ts } : null,
        // The same rule as `MemoryStore.at`: a retired fact with no boundary never counts as standing.
        stoodAtCutoff: opts.asOf
          ? atOrBefore(validFrom, opts.asOf) && (invalidated ? !atOrBefore(invalidated, opts.asOf) : memory.supersededBy === null)
          : null,
      };
    }),
  };
}

// ── files ────────────────────────────────────────────────────────────────────

const WRITING_TOOLS = new Set(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

type Marker = { __opengate_truncated: true; head?: string };
const isMarker = (v: unknown): v is Marker =>
  typeof v === "object" && v !== null && (v as Marker).__opengate_truncated === true;

/**
 * The path an event touched, even when the ledger truncated the payload.
 *
 * Truncation is field by field, so an oversized `tool_input` becomes one
 * marker whose `head` is the first bytes of its JSON — the path is in there as
 * text, not as a field. Reading it back with a regex is honest: it is what
 * survived, and nothing is invented.
 */
function pathOf(payload: unknown): { path: string | null; truncated: boolean; input: Record<string, unknown> | null } {
  if (isMarker(payload)) return { path: pathFromHead(payload.head), truncated: true, input: null };
  const p = payload as { tool_input?: unknown } | null;
  const input = p?.tool_input;
  if (isMarker(input)) return { path: pathFromHead(input.head), truncated: true, input: null };
  if (typeof input !== "object" || input === null) return { path: null, truncated: false, input: null };
  const rec = input as Record<string, unknown>;
  const fp = rec["file_path"] ?? rec["notebook_path"];
  return { path: typeof fp === "string" ? fp : null, truncated: false, input: rec };
}

function pathFromHead(head: string | undefined): string | null {
  const m = head?.match(/"(?:file_path|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return m ? JSON.parse(`"${m[1]}"`) : null;
}

const matches = (fp: string, wanted: string): boolean => fp === wanted || fp.endsWith("/" + wanted);

/** A `restore` receipt's payload shape (see restore.ts) — read defensively,
 * the way pathOf() reads a tool_input, since this is still untrusted JSON. */
type RestorePayload = {
  file?: unknown;
  sourceEventId?: unknown;
  decision?: unknown;
  applied?: unknown;
  bytesBefore?: unknown;
  bytesAfter?: unknown;
};

/** Every recorded change to one file, in the order it happened. */
export function fileHistory(events: LedgerEvent[], path: string): FileChange[] {
  const out: FileChange[] = [];
  for (const e of events) {
    if (e.eventType === "restore") {
      if (!e.payload) continue;
      let payload: RestorePayload;
      try { payload = JSON.parse(e.payload) as RestorePayload; } catch { continue; }
      const fp = typeof payload.file === "string" ? payload.file : null;
      if (!fp || !matches(fp, path)) continue;
      out.push({
        event: e,
        kind: "restore",
        sourceEventId: typeof payload.sourceEventId === "number" ? payload.sourceEventId : undefined,
        decision: typeof payload.decision === "string" ? payload.decision : undefined,
        applied: typeof payload.applied === "boolean" ? payload.applied : undefined,
        bytesBefore: typeof payload.bytesBefore === "number" ? payload.bytesBefore : undefined,
        bytesAfter: typeof payload.bytesAfter === "number" ? payload.bytesAfter : undefined,
      });
      continue;
    }
    if (e.eventType !== "PostToolUse" || !e.toolName || !WRITING_TOOLS.has(e.toolName) || !e.payload) continue;
    let payload: unknown;
    try { payload = JSON.parse(e.payload); } catch { continue; }
    const { path: fp, truncated, input } = pathOf(payload);
    if (!fp || !matches(fp, path)) continue;

    if (truncated || !input) { out.push({ event: e, kind: "truncated" }); continue; }

    if (e.toolName === "Edit") {
      out.push({ event: e, kind: "edit", old: String(input["old_string"] ?? ""), new: String(input["new_string"] ?? "") });
    } else if (e.toolName === "MultiEdit") {
      const edits = Array.isArray(input["edits"]) ? (input["edits"] as Array<Record<string, unknown>>) : [];
      for (const ed of edits) out.push({ event: e, kind: "edit", old: String(ed["old_string"] ?? ""), new: String(ed["new_string"] ?? "") });
    } else {
      const content = input["content"] ?? input["new_source"];
      out.push({ event: e, kind: "write", chars: typeof content === "string" ? content.length : 0 });
    }
  }
  return out.sort((a, b) => a.event.id - b.event.id);
}

// ── rendering ────────────────────────────────────────────────────────────────

const when = (ts: string): string => ts.slice(5, 16).replace("T", " ");

function receiptLine(e: LedgerEvent): string {
  let detail = "";
  try {
    const input = (JSON.parse(e.payload ?? "null") as { tool_input?: Record<string, unknown> } | null)?.tool_input;
    for (const key of ["command", "file_path", "notebook_path", "pattern", "url", "prompt", "description"]) {
      const v = input?.[key];
      if (typeof v === "string" && v.trim()) { detail = v.replace(/\s+/g, " ").trim(); break; }
    }
  } catch { /* a receipt with no readable detail is still a receipt */ }
  if (detail.length > 72) detail = detail.slice(0, 71) + "…";
  return `    #${String(e.id).padStart(5)}  ${when(e.ts)}  ${e.agent.padEnd(11)}  ${(e.toolName ?? "").padEnd(8)} ${redact(detail)}`;
}

export function renderFactHistory(h: FactHistory): string {
  const out: string[] = [];
  h.chain.forEach((link, i) => {
    const m = link.memory;
    const status = m.supersededBy != null ? `replaced by #${m.supersededBy}` : "current";
    const stood = link.stoodAtCutoff ? " · stood at cutoff" : "";
    out.push(`${i === 0 ? "" : "\n"}#${m.id}  ${m.kind} · confidence ${m.confidence} · ${status}${stood}`);
    out.push(`  "${redact(m.content)}"`);
    out.push(`  known ${link.knownAt}`);
    out.push(`  valid from #${link.validFrom.event} (${link.validFrom.ts})${validityEnd(link.validFrom, link.invalidatedBy, "#")}`);
    out.push(`  ${link.receipts.length} receipt${link.receipts.length === 1 ? "" : "s"}:`);
    for (const e of link.receipts) out.push(receiptLine(e));
  });
  return out.join("\n");
}

/** Every line of a diff side carries its sign — a three-line removal is three `-` lines, not one. */
const mark = (sign: string, s: string): string => s.split("\n").map((l) => `      ${sign} ${l}`).join("\n");

export function renderFileHistory(path: string, changes: FileChange[]): string {
  if (!changes.length) return `No recorded change to ${path}. Only Edit and Write calls count; a shell command that touched it is not one.`;
  const out = [`${path} — ${changes.length} recorded change${changes.length === 1 ? "" : "s"}`, ""];
  for (const c of changes) {
    const e = c.event;
    const head = `#${String(e.id).padStart(5)}  ${when(e.ts)}  ${e.agent.padEnd(11)}  ${e.toolName}`;
    if (c.kind === "edit") {
      out.push(`${head}`, mark("-", redact(c.old ?? "")), mark("+", redact(c.new ?? "")), "");
    } else if (c.kind === "write") {
      out.push(`${head}  full write, ${c.chars} chars (content not replayed)`, "");
    } else if (c.kind === "restore") {
      const src = c.sourceEventId != null ? `#${c.sourceEventId}` : "an unknown event";
      const bytes = c.applied && c.bytesBefore != null && c.bytesAfter != null ? `, ${c.bytesBefore} → ${c.bytesAfter} bytes` : "";
      const verb = c.applied ? "reversed" : "refused to reverse";
      out.push(`${head}  ${verb} ${src} (decision: ${redact(c.decision ?? "unknown")}${bytes})`, "");
    } else {
      out.push(`${head}  content truncated at ingest — the change happened, its text was not kept`, "");
    }
  }
  return out.join("\n").trimEnd();
}
