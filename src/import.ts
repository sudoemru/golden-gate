/**
 * Claude Code transcripts → ledger events.
 *
 * The brain has a cold-start problem: a fresh install knows nothing until the
 * operator has worked for a week. But the history is already on disk — Claude
 * Code has been writing a JSONL transcript of every session all along. On this
 * machine that is 545 files and 728 MB of work that the brain could already
 * have learned from.
 *
 * What this is NOT: a second recorder. Live hook events and imported ones are
 * kept distinguishable (`source_uuid`), because an imported event was read from
 * a file the operator can edit, while a recorded one was captured as it
 * happened. A receipt that points at a transcript is weaker than one that
 * points at the chain, and `why` says so rather than presenting them as equal.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { EventInput } from "./ledger.ts";
import { agentName } from "./agents.ts";

/** One event recovered from a transcript, with the provenance to store it. */
export type ImportedEvent = {
  event: EventInput;
  ts: string;
  sourceUuid: string;
};

type Line = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * Pull the tool calls and prompts out of one transcript line.
 *
 * An assistant turn can contain several tool_use blocks, so this returns an
 * array. Tool results arrive on a LATER line, which is why the caller pairs
 * them up rather than this function doing it: the transcript interleaves.
 */
export function eventsFromLine(line: Line): ImportedEvent[] {
  const type = str(line.type);
  const ts = str(line.timestamp);
  const uuid = str(line.uuid);
  const sessionId = str(line.sessionId) ?? "unknown";
  const cwd = str(line.cwd);
  if (!ts || !uuid) return [];

  const base = { agent: agentName(), sessionId, cwd };

  if (type === "user") {
    const content = (line.message as Line | undefined)?.content;
    // A user turn is either the operator typing or a tool result coming back.
    // Only the first is a prompt; the second is handled as part of its call.
    if (typeof content === "string" && content.trim()) {
      return [{
        event: { ...base, eventType: "UserPromptSubmit", toolName: null, payload: { prompt: content } },
        ts, sourceUuid: uuid,
      }];
    }
    return [];
  }

  if (type !== "assistant") return [];
  const content = (line.message as Line | undefined)?.content;
  if (!Array.isArray(content)) return [];

  const out: ImportedEvent[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Line;
    if (b.type !== "tool_use") continue;
    const payload: Record<string, unknown> = { tool_input: b.input };
    // Effort is a live signal that cannot be recovered from anywhere else, and
    // the transcript happens to carry it. Same field name the hook uses, so the
    // advice engine sees imported and recorded sessions identically.
    if (line.effort !== undefined) payload.effort = line.effort;
    out.push({
      // PostToolUse is what the hook records and what the waste engine reads.
      // The response is attached later, when its result line turns up.
      event: { ...base, eventType: "PostToolUse", toolName: str(b.name), payload },
      ts,
      sourceUuid: `${uuid}:${str(b.id) ?? out.length}`,
    });
  }
  return out;
}

/** The tool_use id a result line answers, or null if it is not a result. */
export function resultFor(line: Line): { toolUseId: string; response: unknown } | null {
  if (str(line.type) !== "user") return null;
  const content = (line.message as Line | undefined)?.content;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Line;
    if (b.type !== "tool_result") continue;
    const id = str(b.tool_use_id);
    if (!id) continue;
    // toolUseResult is the structured form Claude Code stores alongside the
    // raw content; prefer it, because it is what the hook would have seen.
    return { toolUseId: id, response: line.toolUseResult ?? b.content };
  }
  return null;
}

/**
 * Read one transcript, pairing each tool call with its result.
 *
 * Streamed line by line: these files reach tens of megabytes and the point of
 * the import is that the operator has a lot of history, not a little.
 */
export async function readTranscript(path: string): Promise<ImportedEvent[]> {
  const events: ImportedEvent[] = [];
  const byToolUseId = new Map<string, ImportedEvent>();

  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const raw of rl) {
    if (!raw.trim()) continue;
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      // A truncated last line is normal in a transcript still being written.
      continue;
    }

    const result = resultFor(line);
    if (result) {
      const pending = byToolUseId.get(result.toolUseId);
      if (pending) {
        (pending.event.payload as Record<string, unknown>).tool_response = result.response;
        byToolUseId.delete(result.toolUseId);
      }
      continue;
    }

    for (const ev of eventsFromLine(line)) {
      events.push(ev);
      const toolUseId = ev.sourceUuid.split(":")[1];
      if (toolUseId && ev.event.eventType === "PostToolUse") byToolUseId.set(toolUseId, ev);
    }
  }
  return events;
}
