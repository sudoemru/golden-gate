/**
 * The last few decisions made in this project, for a session that starts blind.
 *
 * A worklog digest: durable direction becomes boot context instead of chat
 * archaeology. We already
 * record the direction — `opengate decide` writes a `decision` note with its
 * reason and its receipt — but the session hint only ever said how many facts
 * existed, so a new session re-derived last week's decisions from nothing.
 * The operator was keeping hand-written hand-off files for exactly this.
 *
 * Bounded like everything that speaks at session start (R-17): at most
 * DIRECTION_MAX lines, each the decision itself without its reason (the reason
 * is one `opengate search` away), a hard token ceiling, only this project,
 * only recent. Silence is the default.
 */
import type { DatabaseSync } from "node:sqlite";
import { projectRoot } from "./fact-ops.ts";
import { estTokens } from "./recall.ts";
import { redact } from "./redact.ts";

export const DIRECTION_MAX = 3;
export const DIRECTION_LINE_CHARS = 90;
export const DIRECTION_TOKENS = 120;
/** Older than this, a decision has either held or been replaced — it is no longer "direction". */
export const DIRECTION_MAX_AGE_DAYS = 21;

export type Direction = { text: string; ids: number[]; tokens: number };

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

/** The decision without its "— because: …" half. */
const whatOf = (content: string): string => content.split(" — because:")[0]!.replace(/\s+/g, " ").trim();

export function directionDigest(db: DatabaseSync, cwd: string | undefined, now: Date = new Date()): Direction | null {
  if (!cwd) return null;
  const here = projectRoot(cwd);
  const since = new Date(now.getTime() - DIRECTION_MAX_AGE_DAYS * 86_400_000).toISOString();
  // The scope of a decision is where the session that made it was working:
  // the latest cwd among the events it cites as its receipt.
  const rows = db.prepare(
    `SELECT n.id, n.content,
            (SELECT e.cwd FROM note_sources ns JOIN events e ON e.id = ns.event_id
              WHERE ns.note_id = n.id AND e.cwd IS NOT NULL ORDER BY e.id DESC LIMIT 1) AS cwd
       FROM notes n
      WHERE n.kind = 'decision' AND n.created_at >= ?
      ORDER BY n.id DESC LIMIT 40`,
  ).all(since) as Array<{ id: number; content: string; cwd: string | null }>;

  // No note-status filter here on purpose: a decision has no status (it is replaced by a newer decision), so nothing an agent files can hide direction.
  const picked = rows.filter((r) => r.cwd && projectRoot(r.cwd) === here).slice(0, DIRECTION_MAX);
  if (!picked.length) return null;

  const render = (list: typeof picked): string =>
    `Recent decisions here: ${list.map((r) => `n#${r.id} ${clip(redact(whatOf(r.content)), DIRECTION_LINE_CHARS)}`).join(" · ")}`;
  // Newest first; the oldest goes first when the ceiling is hit.
  let list = picked;
  let text = render(list);
  while (list.length > 1 && estTokens(text) > DIRECTION_TOKENS) {
    list = list.slice(0, -1);
    text = render(list);
  }
  if (estTokens(text) > DIRECTION_TOKENS) return null;
  return { text, ids: list.map((r) => r.id), tokens: estTokens(text) };
}
