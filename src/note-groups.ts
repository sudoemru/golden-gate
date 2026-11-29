/**
 * Note recurrence and a status life cycle, computed by reading.
 *
 * The closeout makes agents write down what was rough; the same roughness gets
 * written again next session, and a flat list cannot say "this is the seventh
 * time". Notes whose normalised text and kind match form one group. A group's
 * status is never stored on the notes: it is the last `NoteGroupStatus` ledger
 * event for its key (receipted, append-only), so nothing is rewritten or
 * deleted and no schema changes.
 *
 * Silence rule: a `wontfix` group, and a `resolved` group that has not recurred,
 * are not pushed at people (triage, coach, digest, context, forge) — but ONLY
 * when the operator set that status. The agent runs the same CLI the operator
 * does, so a status from anyone else (`agent:<name>`, `unknown`) is a PROPOSAL:
 * shown beside the group with the command that confirms it, and the notes stay
 * surfaced. The actor is derived from the environment (actor.ts), never a flag.
 * Their notes are still recorded and still listed on request. A `resolved` group
 * with a note newer than the resolve event is `open` again ("reopened").
 *
 * Grouping is by exact (normalised) text: measured on a real home, 140 notes
 * made 140 groups, so recurrence across differently-worded notes is NOT detected
 * here — similarity grouping is planned (backlog), not built.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import type { Kind, Note } from "./notes.ts";

export const NOTE_STATUSES = ["open", "triaged", "resolved", "wontfix"] as const;
export type NoteStatus = (typeof NOTE_STATUSES)[number];
export const isNoteStatus = (v: string): v is NoteStatus => (NOTE_STATUSES as readonly string[]).includes(v);

export const STATUS_EVENT = "NoteGroupStatus";

/** Kinds a status makes sense for: a decision is replaced by a newer decision, praise is not a problem to fix. */
export const STATUS_REFUSED_KINDS: readonly string[] = ["decision", "praise"];

/** The only actor whose status silences. */
export const OPERATOR = "operator";

/**
 * The content key's text: lower case, volatile parts folded, punctuation gone.
 * Volatile = what differs between two sightings of the same lesson: uuids,
 * dates and times, hashes, home-folded paths (user name dropped, the rest of
 * the path kept), `#123`-style ids and every other number.
 */
export function normaliseNote(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " <id> ")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?)?/g, " <date> ")
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " <time> ")
    .replace(/(?:\/users|\/home)\/[^/\s]+\//g, "~/")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, " <hash> ")
    .replace(/\b[a-z]*#\d+\b/g, " <id> ")
    .replace(/\d+(?:[.,]\d+)*/g, " <n> ")
    .replace(/[^\p{L}\p{N}<>~/]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** FNV-1a 32-bit, hex: a short, stable, dependency-free key suffix. */
function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const groupKey = (kind: Kind | string, content: string): string => `${kind}-${fnv(`${kind}\n${normaliseNote(content)}`)}`;

export type NoteGroup = {
  key: string;
  kind: Kind;
  label: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
  noteIds: number[];
  status: NoteStatus;
  /** Why the current status was set, when the event carried a reason. */
  statusReason: string | null;
  statusAt: string | null;
  statusBy: string | null;
  /** When a resolved group recurred (the first note after the resolve event). */
  reopenedAt: string | null;
  /** A status somebody other than the operator asked for, not yet confirmed or overridden by the operator; never silences. */
  proposal: { status: NoteStatus; by: string; reason: string | null; at: string } | null;
};

export type StatusEvent = { ts: string; key: string; status: NoteStatus; reason: string | null; by: string | null };

export function parseStatusEvent(ts: string, payload: string | null): StatusEvent | null {
  try {
    const p = JSON.parse(payload ?? "") as Record<string, unknown>;
    if (typeof p.key !== "string" || typeof p.status !== "string" || !isNoteStatus(p.status)) return null;
    return { ts, key: p.key, status: p.status, reason: typeof p.reason === "string" ? p.reason : null, by: typeof p.by === "string" ? p.by : null };
  } catch {
    return null;
  }
}

type NoteLike = Pick<Note, "id" | "kind" | "content" | "createdAt">;

/** Pure: notes + status events (any order) → groups, newest activity first. */
export function buildGroups(notes: NoteLike[], events: StatusEvent[]): NoteGroup[] {
  const byKey = new Map<string, NoteLike[]>();
  for (const n of notes) {
    const k = groupKey(n.kind, n.content);
    (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(n);
  }
  // The operator's last word decides; a later event from anyone else is only a proposal.
  const last = new Map<string, StatusEvent>();
  const proposed = new Map<string, StatusEvent>();
  for (const e of [...events].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))) {
    if (e.by === OPERATOR) { last.set(e.key, e); proposed.delete(e.key); } else proposed.set(e.key, e);
  }
  const out: NoteGroup[] = [];
  for (const [key, list] of byKey) {
    list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id);
    const latest = list[list.length - 1]!;
    const ev = last.get(key);
    let status: NoteStatus = ev?.status ?? "open";
    let reopenedAt: string | null = null;
    if (ev?.status === "resolved") {
      const after = list.find((n) => Date.parse(n.createdAt) > Date.parse(ev.ts));
      if (after) { status = "open"; reopenedAt = after.createdAt; }
    }
    out.push({
      key, kind: latest.kind, label: latest.content, count: list.length,
      firstSeen: list[0]!.createdAt, lastSeen: latest.createdAt, noteIds: list.map((n) => n.id),
      status, statusReason: ev?.reason ?? null, statusAt: ev?.ts ?? null, statusBy: ev?.by ?? null, reopenedAt,
      proposal: proposed.has(key) && proposed.get(key)!.status !== status ? { status: proposed.get(key)!.status, by: proposed.get(key)!.by ?? "unknown", reason: proposed.get(key)!.reason, at: proposed.get(key)!.ts } : null,
    });
  }
  return out.sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen) || b.count - a.count);
}

/** Ids of notes in groups that must not be pushed at people. */
export function silencedFrom(groups: NoteGroup[]): Set<number> {
  const ids = new Set<number>();
  for (const g of groups) if (g.status === "wontfix" || g.status === "resolved") for (const id of g.noteIds) ids.add(id);
  return ids;
}

const VERB: Record<NoteStatus, string> = { resolved: "resolve", wontfix: "wontfix", triaged: "triage", open: "reopen" };

/** "agent says resolved: <reason> — confirm with `opengate note resolve <key>`" (no redaction here: callers redact). */
export function renderNoteProposal(g: Pick<NoteGroup, "key" | "proposal">): string {
  const p = g.proposal;
  if (!p) return "";
  const who = p.by.startsWith("agent:") ? "agent" : p.by === "unknown" ? "an unattributed caller" : p.by;
  return `${who} says ${p.status}${p.reason ? `: ${p.reason}` : ""} — confirm with \`opengate note ${VERB[p.status]} ${g.key}\``;
}

/**
 * For surfaces that hold a Ledger or only its database handle (digest, context).
 * With a Ledger the status events are read through its decrypting path (an
 * at-rest-encrypted ledger seals them; a raw read would skip them and the group
 * would stay open here while triage hides it). With a bare handle only plain
 * events can be read: an encrypted or unreadable status event is skipped, which
 * leaves its group `open` — the safe side is to surface. One indexed look
 * (idx_events_note_status); with no status events it returns at once without
 * reading a single note.
 */
export function silencedNoteIds(src: Ledger | DatabaseSync): Set<number> {
  try {
    const db = "noteStatusEvents" in src ? src.database : src;
    const events = ("noteStatusEvents" in src
      ? src.noteStatusEvents().map((e) => parseStatusEvent(e.ts, e.payload))
      : (db.prepare("SELECT ts, payload FROM events WHERE event_type = 'NoteGroupStatus' ORDER BY id").all() as Array<{ ts: string; payload: string | null }>).map((r) => parseStatusEvent(r.ts, r.payload))
    ).filter((e): e is StatusEvent => e !== null);
    if (!events.length) return new Set();
    const notes = (db.prepare("SELECT id, kind, content, created_at FROM notes").all() as Array<{ id: number; kind: string; content: string; created_at: string }>)
      .map((r) => ({ id: r.id, kind: r.kind as Kind, content: r.content, createdAt: r.created_at }));
    return silencedFrom(buildGroups(notes, events));
  } catch {
    return new Set();
  }
}
