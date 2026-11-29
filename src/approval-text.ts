/**
 * What a human reads when asked to approve a call (terminal message, panel,
 * Telegram, SMTP, away). Display only: receipts and hash material keep the
 * original text, this never feeds them.
 *
 * Two ways a plain `slice(0, 300)` lied to the reader:
 *   1. a long command was cut silently, so the part that triggered the rule
 *      (often at the END, after padding) was not on screen;
 *   2. bidi-override / zero-width characters reorder or hide text, so what was
 *      shown differed from what runs.
 * Now: invisible and bidi characters render as visible `\uXXXX` escapes, a cut
 * says how much is hidden, and the matched part is always kept in view.
 */
import { redact, redactNamed } from "./redact.ts";
import { normaliseInput, type Rule } from "./policy.ts";


/** Bidi controls, zero-width/format characters, BOM, soft hyphen, tag characters, C0/C1 controls (not \n \t). */
const INVISIBLE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]|[\u{E0000}-\u{E007F}]/gu;

export function escapeInvisible(text: string): string {
  return text.replace(INVISIBLE, (ch) => {
    const cp = ch.codePointAt(0)!;
    return cp > 0xFFFF ? `\\u{${cp.toString(16).toUpperCase()}}` : `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

/** `(?i)` prefix → flag, same as policy.ts; a broken pattern is simply no focus. */
function compileFocus(pattern: string): RegExp | null {
  try {
    return pattern.startsWith("(?i)") ? new RegExp(pattern.slice(4), "i") : new RegExp(pattern);
  } catch {
    return null;
  }
}

/** The span of `text` the rule's patterns matched, or null when none can be located. */
export function matchSpan(text: string, patterns: Iterable<string> | undefined): { start: number; end: number } | null {
  for (const p of patterns ?? []) {
    const m = compileFocus(p)?.exec(text);
    if (m && m[0].length > 0) return { start: m.index, end: m.index + m[0].length };
  }
  return null;
}

const hidden = (n: number): string => `(+${n} chars hidden)`;

/**
 * Fit `text` into `max` characters for a human. Shorter text is shown whole.
 * Longer text keeps the head, and — when the match lies beyond it — the match
 * with a little context, with an explicit "(+N chars hidden)" at every cut.
 */
export function forHuman(text: string, max: number, focus?: { start: number; end: number } | null): string {
  if (text.length <= max) return escapeInvisible(text);
  const e = escapeInvisible;
  if (!focus || focus.end <= max) {
    return `${e(text.slice(0, max))}… ${hidden(text.length - max)}`;
  }
  const head = Math.min(120, Math.floor(max / 2));
  const room = max - head;
  const matchLen = focus.end - focus.start;
  let from: number;
  let span: string;
  if (matchLen >= room) {
    // Longer than the room (a greedy pattern): the target is at its END, so keep that.
    from = Math.max(head, focus.end - room);
    span = text.slice(from, focus.end);
  } else {
    // Context around the match, never more than `room` in total.
    const ctx = Math.max(0, Math.min(40, Math.floor((room - matchLen) / 2)));
    from = Math.max(head, Math.min(focus.start - ctx, focus.start));
    const to = Math.min(text.length, Math.max(focus.end + ctx, focus.end));
    span = text.slice(from, Math.min(to, from + room));
  }
  const gapBefore = from - head;
  const after = text.length - (from + span.length);
  return `${e(text.slice(0, head))}… ${hidden(gapBefore)} …${e(span)}${after > 0 ? `… ${hidden(after)}` : ""}`;
}

/**
 * The same one-liner, for a HUMAN deciding whether to approve (terminal, panel,
 * Telegram, SMTP). Display only — receipts keep `summarize`. A long command
 * says how much is hidden and keeps the part the rule matched in view; bidi and
 * invisible characters show as visible escapes (approval-text.ts).
 */
export function approvalSummary(toolName: string, toolInput: unknown, rule?: Rule | null): string {
  // The text the rules matched (inert heredoc bodies removed), so the match shown is the real one.
  const judged = normaliseInput(toolInput);
  const o = (judged ?? {}) as Record<string, unknown>;
  const pick = o.command ?? o.file_path ?? o.pattern ?? o.url ?? o.description;
  const resolved = (judged as { hidden_commands?: string[] } | null)?.hidden_commands;
  // Lines that run on another machine (`ssh host CMD`) say so: the person approving must know where it runs.
  const remote = new Set((judged as { hidden_remote?: string[] } | null)?.hidden_remote ?? []);
  // Lines the resolver spelled out (variable/alias/env -S) are shown too: the rule may have matched one.
  const text = typeof pick === "string" ? (resolved?.length ? `${pick}\n${resolved.map((l) => `${remote.has(l) ? "[remote] " : "[resolved] "}${l}`).join("\n")}` : pick) : JSON.stringify(judged ?? {});
  // Redact the WHOLE text first, then locate the match and cut: a cut inside a
  // token would otherwise hide its prefix from redact() and leak the rest.
  // A person decides on this text: name what was hidden, so a key reads as "rotate it" (S-046).
  const safe = redactNamed(text);
  const focus = matchSpan(safe, rule?.argMatches ? Object.values(rule.argMatches) : undefined);
  return `${toolName}: ${forHuman(safe, 300, focus)}`;
}
