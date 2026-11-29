/**
 * What did you have to do more than once because it failed?
 *
 * The idea is taken from ELF (Emergent-Learning-Framework_ELF, archived
 * 29.01.2026), which records an `outcome` on every entry and mines failures for
 * retry patterns — the one mechanism in it that we did not already have. The
 * idea only, none of its code: its licence is not machine-detectable despite
 * the README saying MIT, and it is Python against our zero-dependency
 * TypeScript.
 *
 * Ours is DERIVED rather than supplied, which is what makes it work without
 * anyone changing how they operate. ELF needs something upstream to set
 * `outcome`; the harness already tells us. Measured on the real ledger: 585 of
 * 22,809 responses are failures (2.6%), and 368 of those — 63% — are followed
 * by another go at the same tool.
 *
 * WHAT WE DELIBERATELY DO NOT USE AS A SIGNAL: stderr. It looks like the
 * obvious one and it is wrong. On this machine every successful shell call
 * writes "Shell cwd was reset to ..." to stderr, so non-empty stderr would mark
 * 656 successes as failures. The reliable marker is the harness returning an
 * error string in place of a structured result.
 */
import { redact } from "./redact.ts";
import { fingerprint } from "./fingerprint.ts";
import { isToolResult, type LedgerEvent } from "./ledger.ts";

/** Did this call fail? */
export function failed(e: LedgerEvent): boolean {
  // Claude Code's own verdict: a failed call is a different event.
  if (e.eventType === "PostToolUseFailure") return true;
  if (!e.payload) return false;
  let p: { tool_response?: unknown };
  try {
    p = JSON.parse(e.payload) as { tool_response?: unknown };
  } catch {
    return false;
  }
  const r = p.tool_response;
  // The harness replaces the structured result with an error string. A
  // structured result that merely mentions "error" in its output is NOT a
  // failure — that is a grep finding the word.
  if (typeof r === "string") return /^error\b/i.test(r.trim());
  if (r && typeof r === "object") {
    const o = r as Record<string, unknown>;
    if (o.is_error === true || o.interrupted === true) return true;
  }
  return false;
}

/** How many calls later still counts as "trying again". */
export const RETRY_WINDOW = 3;

export type FrictionItem = {
  /** What was being attempted: a file, a command shape, or just the tool. */
  key: string;
  toolName: string;
  failures: number;
  /** Failures followed within RETRY_WINDOW calls by another go at the same thing. */
  retried: number;
  sessions: number;
  /** The first failing call, with secrets removed. */
  example: string;
  eventIds: number[];
  /** The first nearby successful retry, when one exists. */
  resolvedBy?: { eventId: number; example: string };
};

export type FrictionReport = {
  windowDays: number | null;
  calls: number;
  failures: number;
  retried: number;
  items: FrictionItem[];
};

/**
 * Programs that frame the work rather than do it: a heading, a shell option, an
 * environment line. Measured on a real ledger (20.09.2026): 3522 of 19673 shell
 * calls — 18% — were keyed under one of these, `echo` alone being the single
 * largest key, because a compound script so often opens with `echo "== step"`.
 * Unrelated scripts then shared a key, and the coach had to refuse to speak
 * about the whole bucket.
 */
const SCAFFOLDING = new Set(["echo", "printf", "set", "export", "true", ":", "source", ".", "unset", "local", "readonly", "sleep"]);

/** Shell grammar, not programs. Measured after the scaffolding fix: `for` had become the sixth-largest key (1072 calls). */
const LOOP_HEAD = new Set(["for", "select", "case"]);
const KEYWORD = new Set(["do", "then", "else", "elif", "if", "while", "until", "fi", "done", "esac", "{", "}", "(", ")", "!", "time"]);

/**
 * The program a shell command is really about.
 *
 * Skips env assignments and `cd`. Both are prefixes rather than the work, and
 * grouping by them recreates the artefact this keying exists to avoid: on real
 * data, keying by the literal first word put 129 unrelated chained commands
 * under `cd`. Scaffolding is skipped the same way — but only while something
 * else follows: a command that is nothing but `echo` is still about `echo`.
 */
export function programOf(command: string): string {
  const segments = command.trim().split(/&&|\|\||;|\n/);
  let fallback = "";
  for (const seg of segments) {
    const words = seg.trim().split(/\s+/).filter(Boolean);
    // `for x in a b` names no program at all; what runs is after `do`.
    if (LOOP_HEAD.has(words[0] ?? "")) continue;
    const word = words.find((w) => !KEYWORD.has(w) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    if (!word) continue;
    const prog = word.split("/").pop() ?? word;
    if (!prog || prog === "cd") continue;
    if (!SCAFFOLDING.has(prog)) return prog;
    fallback ||= prog;
  }
  return fallback;
}

/**
 * What was being attempted, grouped tightly enough to be a finding.
 *
 * The tool name alone is NOT enough. Measured: keying unclassifiable calls by
 * tool put 287 unrelated shell failures into one bucket, and the report then
 * read as though one thing had failed 287 times — a grouping artefact wearing
 * the clothes of a finding. Shell calls are keyed by the program being run,
 * MCP calls by their action, which are the smallest groupings that are still
 * about the same thing.
 */
export const frictionKeyOf = (e: LedgerEvent): string => {
  return keyOf(e);
};

const keyOf = (e: LedgerEvent): string => {
  const fp = fingerprint(e.toolName, e.payload);
  if (fp?.target) return fp.target;
  const tool = e.toolName ?? "unknown";
  try {
    const p = JSON.parse(e.payload ?? "{}") as { tool_input?: Record<string, unknown> };
    const i = p.tool_input ?? {};
    if (typeof i.command === "string") {
      const prog = programOf(i.command);
      if (prog) return `${tool}:${prog}`;
    }
    if (typeof i.action === "string") return `${tool}:${i.action}`;
  } catch { /* fall through to the tool name */ }
  return fp?.key ?? tool;
};

/**
 * One legible line, not a JSON dump.
 *
 * This text is the whole value of the closeout prompt: it exists to jog the
 * operator's memory. Measured on a real session, dumping tool_input printed
 * 160 characters of escaped JavaScript, which jogs nothing. A shell command
 * shows its first line; an MCP call shows what it was trying to do.
 */
export function exampleOf(e: LedgerEvent): string {
  const tool = e.toolName ?? "";
  if (!e.payload) return tool;
  try {
    const p = JSON.parse(e.payload) as { tool_input?: Record<string, unknown> };
    const i = p.tool_input ?? {};
    let text: string | null = null;

    if (typeof i.command === "string") {
      // The first step that is actually WORK. Taking the literal first step
      // made every example read `cd ~/opengate` — measured on the closeout's
      // own first live run, where all three "roughest" lines were that and
      // jogged nothing. programOf already skips cd; this had not.
      const steps = i.command.trim().split("\n")[0]!.split(/&&|\|\||;/).map((x) => x.trim());
      text = steps.find((x) => x && programOf(x)) ?? steps[0] ?? "";
    } else if (typeof i.file_path === "string") text = i.file_path;
    else if (typeof i.url === "string") text = i.url;
    else if (typeof i.pattern === "string") text = `pattern ${i.pattern}`;
    else if (typeof i.action === "string") text = `${shortTool(tool)} ${i.action}`;
    else if (typeof i.description === "string") text = i.description;

    if (!text) {
      // Last resort: name the tool rather than print its arguments.
      const keys = Object.keys(i).slice(0, 3).join(", ");
      text = keys ? `${shortTool(tool)} (${keys})` : shortTool(tool);
    }
    // Redact BEFORE clipping. Every pattern in redact.ts is length-gated
    // (a provider key needs 16+ characters to be recognised), so a key cut in
    // half by the clip stops looking like a key and its head survives into the
    // report. Mask first, then shorten the already-safe text.
    const safe = redact(text);
    return safe.length > 110 ? safe.slice(0, 110) + "..." : safe;
  } catch {
    return tool;
  }
}

/** `mcp__Claude_Browser__computer` reads as `Browser.computer`. */
function shortTool(tool: string): string {
  const m = tool.match(/^mcp__([^_]+(?:_[^_]+)*)__(.+)$/);
  if (!m) return tool;
  const server = (m[1] ?? "").split("_").filter(Boolean).pop() ?? m[1]!;
  return `${server}.${m[2]}`;
}

export function friction(
  events: LedgerEvent[],
  opts: { days?: number; now?: Date; sessionId?: string } = {},
): FrictionReport {
  const now = opts.now ?? new Date();
  const cutoff = opts.days != null ? now.getTime() - opts.days * 86_400_000 : null;
  const ordered = [...events]
    .filter(isToolResult)
    .filter((e) => cutoff == null || Date.parse(e.ts) >= cutoff)
    .filter((e) => !opts.sessionId || e.sessionId === opts.sessionId)
    .sort((a, b) => (a.ts === b.ts ? a.id - b.id : a.ts < b.ts ? -1 : 1));

  // A retry is another go at the same thing SOON, not merely ever again in the
  // session. Measured: "ever again" scored 553 of 585 failures as retried (95%),
  // which is not a finding — in a long session there is almost always a later
  // call to the same tool. Bounded to the next few calls, it means what it says.
  const hasRetry = new Map<number, boolean>();
  const resolution = new Map<number, LedgerEvent>();
  const bySession = new Map<string, LedgerEvent[]>();
  for (const e of ordered) {
    (bySession.get(e.sessionId) ?? bySession.set(e.sessionId, []).get(e.sessionId)!).push(e);
  }
  for (const list of bySession.values()) {
    list.forEach((e, i) => {
      const key = keyOf(e);
      const soon = list.slice(i + 1, i + 1 + RETRY_WINDOW);
      hasRetry.set(e.id, soon.some((n) => keyOf(n) === key));
      if (failed(e)) {
        const success = soon.find((n) => keyOf(n) === key && !failed(n));
        if (success) resolution.set(e.id, success);
      }
    });
  }

  const per = new Map<string, FrictionItem & { sessionSet: Set<string> }>();
  let failures = 0;
  let retried = 0;

  for (const e of ordered) {
    if (!failed(e)) continue;
    failures++;
    const wasRetried = hasRetry.get(e.id) === true;
    if (wasRetried) retried++;
    const key = keyOf(e);
    const item = per.get(key) ?? {
      key,
      toolName: e.toolName ?? "unknown",
      failures: 0,
      retried: 0,
      sessions: 0,
      example: exampleOf(e),
      eventIds: [],
      sessionSet: new Set<string>(),
    };
    item.failures++;
    if (wasRetried) item.retried++;
    const resolved = resolution.get(e.id);
    if (!item.resolvedBy && resolved) {
      const example = exampleOf(resolved);
      item.resolvedBy = {
        eventId: resolved.id,
        example: example.length > 110 ? `${example.slice(0, 107)}...` : example,
      };
    }
    item.sessionSet.add(e.sessionId);
    if (item.eventIds.length < 6) item.eventIds.push(e.id);
    per.set(key, item);
  }

  const items = [...per.values()]
    .map(({ sessionSet, ...rest }) => ({ ...rest, sessions: sessionSet.size }))
    .sort((a, b) => b.failures - a.failures || b.retried - a.retried);

  return { windowDays: opts.days ?? null, calls: ordered.length, failures, retried, items };
}

export function renderFriction(r: FrictionReport, limit = 10): string {
  const out: string[] = [];
  out.push(`Friction ${r.windowDays ? `- last ${r.windowDays} days` : "- all time"} - ${r.calls} tool call(s)`);
  out.push("");
  if (!r.failures) {
    out.push("  Nothing failed in this window.");
    return out.join("\n");
  }
  out.push(
    `${r.failures} call(s) failed (${((r.failures / Math.max(1, r.calls)) * 100).toFixed(1)}%), ` +
      `${r.retried} of them retried within ${RETRY_WINDOW} calls.`,
  );
  out.push("");
  for (const i of r.items.slice(0, limit)) {
    out.push(`  ${String(i.failures).padStart(3)}x ${i.toolName.padEnd(10)} ${i.example}`);
    out.push(`       ${i.sessions} session(s)${i.retried ? ` - ${i.retried} retried` : ""} - events ${i.eventIds.join(",")}`);
    if (i.resolvedBy) out.push(`       resolved by: ${i.resolvedBy.example} - event ${i.resolvedBy.eventId}`);
  }
  out.push("");
  out.push("A failure is the harness returning an error instead of a result. Non-empty");
  out.push("stderr is NOT used: successful shell calls write to it routinely, and");
  out.push("treating it as failure would mark hundreds of successes as broken.");
  return out.join("\n");
}
