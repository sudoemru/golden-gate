/**
 * Turn a model's answer into memories we are willing to store — or into
 * rejections we can count.
 *
 * This is where the product's thesis becomes enforceable. The model is asked to
 * say WHICH events each claim came from, and every cited id is checked against
 * the batch the model was actually shown. An id it invented cannot be laundered
 * into a citation, and a claim with no citation is not a memory.
 *
 * Pure by design: no database, no network, no LLM. The rule that guards the
 * brain is testable in milliseconds.
 *
 * REJECTIONS ARE RETURNED, NOT SWALLOWED. A high rejection rate means the
 * prompt is broken, and that has to be visible in `distill`'s output rather
 * than showing up as a brain that quietly learns nothing.
 */
import type { MemoryKind } from "./memory.ts";

export type Candidate = {
  kind: MemoryKind;
  content: string;
  confidence: number;
  sourceEventIds: number[];
};

export type ParseResult = {
  accepted: Candidate[];
  rejected: Array<{ reason: string; raw: unknown }>;
};

const KINDS = new Set<MemoryKind>(["fact", "structure", "preference", "open_thread"]);

/** A memory is a summary. Past this it is a document, and something has gone
 * wrong in the prompt rather than in the repo. */
const MAX_CONTENT = 500;

/** Used when the model returns a confidence outside 0..1 — a scale slip is a
 * formatting mistake, not a reason to throw away a well-sourced claim. */
const DEFAULT_CONFIDENCE = 0.5;

/**
 * Find the model's answer inside whatever it wrapped around it.
 *
 * Models fence their JSON, wrap the array in an object, and — measured against
 * a real local model — emit a whole reasoning block before it. None of that is
 * a lie, so none of it is a rejection: throwing away well-formed, correctly
 * cited facts because of a preamble is our bug, not theirs.
 */
function extractArray(raw: string): unknown[] | null {
  let text = raw
    // A thinking model's block, closed or (when truncated) never closed.
    .replace(/^[\s\S]*?<\/think>/i, "")
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/, "")
    .trim();

  let parsed: unknown = tryParse(text);
  if (parsed === undefined) {
    // Fall back to the first bracketed block in the text.
    const start = text.search(/[[{]/);
    const end = Math.max(text.lastIndexOf("]"), text.lastIndexOf("}"));
    if (start < 0 || end <= start) return null;
    parsed = tryParse(text.slice(start, end + 1));
    if (parsed === undefined) return null;
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const arr = Object.values(parsed as Record<string, unknown>).find(Array.isArray);
    if (arr) return arr as unknown[];
  }
  return null;
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export function parseCandidates(raw: string, allowedIds: Set<number>): ParseResult {
  const items = extractArray(raw);
  if (!items) {
    return { accepted: [], rejected: [{ reason: "response was not JSON we could read", raw }] };
  }

  const accepted: Candidate[] = [];
  const rejected: ParseResult["rejected"] = [];

  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      rejected.push({ reason: "candidate was not an object", raw: item });
      continue;
    }
    const c = item as Record<string, unknown>;

    if (typeof c.kind !== "string" || !KINDS.has(c.kind as MemoryKind)) {
      // Quietly demoting an unknown kind to "fact" would corrupt the category,
      // and categories are how recall stays useful.
      rejected.push({ reason: `unknown kind ${JSON.stringify(c.kind)}`, raw: item });
      continue;
    }

    const content = typeof c.content === "string" ? c.content.trim() : "";
    if (!content || content.length > MAX_CONTENT) {
      rejected.push({ reason: "content was empty or too long to be a summary", raw: item });
      continue;
    }

    const ids = c.sourceEventIds;
    if (!Array.isArray(ids) || ids.length === 0) {
      rejected.push({ reason: "no source events cited", raw: item });
      continue;
    }
    if (!ids.every((id) => typeof id === "number" && Number.isInteger(id))) {
      rejected.push({ reason: "a source id was not an integer", raw: item });
      continue;
    }
    const unique = [...new Set(ids as number[])];
    const invented = unique.filter((id) => !allowedIds.has(id));
    if (invented.length) {
      // Keeping the real half would turn a half-hallucinated claim into a cited
      // one — worse than dropping it.
      rejected.push({ reason: `source ${invented.join(", ")} is not in this batch`, raw: item });
      continue;
    }

    const conf = typeof c.confidence === "number" && c.confidence >= 0 && c.confidence <= 1
      ? c.confidence
      : DEFAULT_CONFIDENCE;

    accepted.push({ kind: c.kind as MemoryKind, content, confidence: conf, sourceEventIds: unique });
  }

  return { accepted, rejected };
}
