/**
 * The scratchpad, and the closeout that makes people use it.
 *
 * Two mechanisms, one loop. Agents working inside your infrastructure hit its
 * rough edges constantly — a command that needed three tries, a doc that was
 * wrong, a tool that lied. That knowledge is worth more than most of what gets
 * written down, and it dies in the transcript because nobody stops to record it.
 *
 * The closeout stops the session from ending until one thing is recorded. Not a
 * reminder — a block. A reminder is a thing you learn to ignore.
 *
 * What makes ours worth more than a plain scratchpad: every note is joined to
 * the events that produced it. "I had trouble here" is a claim; "I had trouble
 * here, and these are the six tool calls where it happened" is evidence. Same
 * rule the brain lives under — a note is worth what its receipt is worth.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { actorFromEnv } from "./actor.ts";
import { buildGroups, parseStatusEvent, silencedFrom, STATUS_EVENT, STATUS_REFUSED_KINDS, type NoteGroup, type NoteStatus } from "./note-groups.ts";

export const KINDS = ["friction", "bug", "improvement", "idea", "praise", "decision"] as const;
export type Kind = (typeof KINDS)[number];

export const isKind = (v: string): v is Kind => (KINDS as readonly string[]).includes(v);

export type Note = {
  id: number;
  kind: Kind;
  content: string;
  area: string | null;
  sessionId: string;
  createdAt: string;
  sourceEventIds: number[];
};

/** How many of the session's most recent events a note carries as evidence. */
export const RECEIPT_WINDOW = 6;

export class NoteStore {
  private db: DatabaseSync;
  private ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
    this.db = ledger.database;
  }

  /**
   * Record one note, attaching what the operator was actually doing.
   *
   * The receipt is the tail of the session rather than a span the writer picks,
   * because friction is noticed *after* it happens: you write the note once the
   * third attempt finally worked. A window the writer chooses would be a second
   * self-report bolted onto the first.
   */
  add(input: { kind: Kind; content: string; area?: string | null; sessionId: string; createdAt?: string }): Note {
    const content = input.content.trim();
    if (!content) throw new Error("a note needs something in it");

    const createdAt = input.createdAt ?? new Date().toISOString();
    const sources = (
      this.db
        .prepare("SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?")
        .all(input.sessionId, RECEIPT_WINDOW) as Array<{ id: number }>
    ).map((r) => r.id).reverse();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const info = this.db
        .prepare("INSERT INTO notes (kind, content, area, session_id, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(input.kind, content, input.area ?? null, input.sessionId, createdAt);
      const id = Number(info.lastInsertRowid);
      const link = this.db.prepare("INSERT INTO note_sources (note_id, event_id) VALUES (?, ?)");
      for (const eventId of sources) link.run(id, eventId);
      this.db.exec("COMMIT");
      return { id, kind: input.kind, content, area: input.area ?? null, sessionId: input.sessionId, createdAt, sourceEventIds: sources };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Notes, newest first. */
  all(limit = 50): Note[] {
    const rows = this.db
      .prepare("SELECT id, kind, content, area, session_id, created_at FROM notes ORDER BY id DESC LIMIT ?")
      .all(limit) as Array<{ id: number; kind: string; content: string; area: string | null; session_id: string; created_at: string }>;
    const srcStmt = this.db.prepare("SELECT event_id FROM note_sources WHERE note_id = ? ORDER BY event_id");
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind as Kind,
      content: r.content,
      area: r.area,
      sessionId: r.session_id,
      createdAt: r.created_at,
      sourceEventIds: (srcStmt.all(r.id) as Array<{ event_id: number }>).map((x) => x.event_id),
    }));
  }

  /** Groups of recurring notes with their status (note-groups.ts), newest activity first. */
  groups(): NoteGroup[] {
    const notes = (this.db.prepare("SELECT id, kind, content, created_at FROM notes").all() as Array<{ id: number; kind: string; content: string; created_at: string }>)
      .map((r) => ({ id: r.id, kind: r.kind as Kind, content: r.content, createdAt: r.created_at }));
    const events = this.ledger.noteStatusEvents().map((e) => parseStatusEvent(e.ts, e.payload)).filter((e) => e !== null);
    return buildGroups(notes, events);
  }

  /** `all`, minus notes in groups that are wontfix or resolved-and-quiet: what may be pushed at people. */
  surfaced(limit = 50): Note[] {
    const silent = silencedFrom(this.groups());
    if (!silent.size) return this.all(limit);
    return this.all(Number.MAX_SAFE_INTEGER).filter((n) => !silent.has(n.id)).slice(0, limit);
  }

  /**
   * Set a group's status — a receipted ledger event, nothing rewritten. The
   * target is a group key or a note id (`12`, `n#12`, `#12`). `by` defaults to
   * the actor derived from the environment (actor.ts); only `operator` silences,
   * anything else is recorded as a proposal. Decisions and praise take no
   * status: a decision is replaced by a newer decision, not resolved.
   */
  setStatus(target: string, status: NoteStatus, opts: { reason?: string; by?: string; sessionId?: string; at?: string } = {}): NoteGroup {
    const groups = this.groups();
    const id = /^(?:n?#)?(\d+)$/.exec(target.trim());
    const group = id ? groups.find((g) => g.noteIds.includes(Number(id[1]))) : groups.find((g) => g.key === target.trim());
    if (!group) throw new Error(`no such note group: ${target}`);
    if (STATUS_REFUSED_KINDS.includes(group.kind)) {
      throw new Error(group.kind === "decision"
        ? "a decision has no status: it stays direction until a newer decision replaces it (opengate decide)"
        : "praise has no status: there is nothing to resolve");
    }
    this.ledger.append(
      {
        agent: "opengate", sessionId: opts.sessionId ?? "manual", eventType: STATUS_EVENT,
        payload: { key: group.key, kind: group.kind, status, previous: group.status, reason: opts.reason?.trim() || undefined, by: opts.by ?? actorFromEnv(), notes: group.count, noteIds: group.noteIds },
      },
      opts.at ? { ts: opts.at } : {},
    );
    return this.groups().find((g) => g.key === group.key)!;
  }

  /** Has this session already left a note? The closeout asks once, not forever. */
  hasNote(sessionId: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM notes WHERE session_id = ? LIMIT 1").get(sessionId);
    return row !== undefined;
  }

  /** Did the session ever receive a prompt through the recorder? None = nobody typed here. */
  hasPrompt(sessionId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM events WHERE session_id = ? AND event_type = 'UserPromptSubmit' LIMIT 1")
      .get(sessionId);
    return row !== undefined;
  }

  /** How much work this session did. A session that did nothing owes nothing. */
  eventCount(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ?")
      .get(sessionId) as { n: number };
    return row.n;
  }
}

/**
 * Below this, a session is not substantial enough to owe a note.
 *
 * Blocking someone who opened a session, ran one command and quit teaches them
 * that the block is noise. The threshold protects the mechanism, not the user.
 */
export const MIN_EVENTS_TO_OWE = 8;

export type CloseoutDecision =
  | { block: false; reason: "no session" | "too small" | "already noted" | "already asked" | "headless" }
  | { block: true; message: string };

/**
 * Is nobody there to answer a closeout? (ledger note #286)
 *
 * A `claude -p` / SDK / Codex-exec run has no operator at the terminal: the
 * block would either be fed back to a one-shot agent that cannot satisfy it or
 * hold a scripted process open. Claude Code puts `CLAUDE_CODE_ENTRYPOINT`
 * (`cli` interactive, `sdk-cli`/`sdk-*` print and SDK) and
 * `CLAUDE_CODE_SESSION_ATTENDED` (`0` = unattended) into every hook's
 * environment; both were observed on a real headless session (entrypoint
 * `sdk-cli`, attended `0`). Codex exposes no such marker, so `codex exec` is
 * covered only by the opt-out below and by the caller's second check: a
 * session that never received a `UserPromptSubmit` is treated as unattended.
 *
 * `OPENGATE_CLOSEOUT=off` always opts out, `=on` always forces the old
 * behaviour. Anything we cannot read as headless stays interactive — the
 * closeout was a block before, and a missing marker must not change that.
 */
export function closeoutHeadless(env: Record<string, string | undefined>): boolean {
  const switchValue = (env.OPENGATE_CLOSEOUT ?? "").trim().toLowerCase();
  if (switchValue === "on") return false;
  if (switchValue === "off") return true;
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "0") return true;
  return /^sdk/i.test(env.CLAUDE_CODE_ENTRYPOINT ?? "");
}

/**
 * Should this session be held open until a note is written?
 *
 * Deliberately a pure function: the Stop hook contract is the one place in this
 * product where getting it wrong costs the operator their turn, so the decision
 * is testable without a Stop hook, a ledger, or a session.
 */
export function closeoutDecision(input: {
  sessionId: string | null;
  events: number;
  alreadyNoted: boolean;
  /** Did the session record unfinished work? That counts too. */
  leftTask?: boolean;
  /**
   * Was this session already asked, or does the harness say this stop is the
   * continuation of a blocked one? Measured 19.09: a read-only Codex run could
   * not write the note, so the block repeated 19 times and the process never
   * ended. The ask is made once; after that the session may close.
   */
  alreadyAsked?: boolean;
  /** Unattended run (print mode, SDK, opt-out): nobody to ask. See `closeoutHeadless`. */
  headless?: boolean;
}): CloseoutDecision {
  if (!input.sessionId) return { block: false, reason: "no session" };
  if (input.headless) return { block: false, reason: "headless" };
  if (input.alreadyAsked) return { block: false, reason: "already asked" };
  // Either kind of writing-down discharges it. A second independent block would
  // teach people to resent both, and the mechanism only survives while it is
  // cheap to satisfy.
  if (input.alreadyNoted || input.leftTask) return { block: false, reason: "already noted" };
  if (input.events < MIN_EVENTS_TO_OWE) return { block: false, reason: "too small" };
  return {
    block: true,
    message: [
      "Before this session closes: write the one thing that was rougher than it should have been.",
      "",
      `  opengate note friction "<what happened>"`,
      "",
      `Other kinds: ${KINDS.join(" · ")}. If genuinely nothing was rough, say so with praise:`,
      `  opengate note praise "<what worked>"`,
      "",
      "Leaving work unfinished counts too — that is the thing most worth keeping:",
      `  opengate todo "<what is left>"`,
      "",
      "The note carries the last few events of this session as its receipt, so it is",
      "evidence rather than a recollection. This asks once per session.",
    ].join("\n"),
  };
}

/**
 * A decision is a note that carries its reason, so that six months on nobody
 * reopens the same argument from zero. The operator's `is ret`, productised.
 */
export const decisionContent = (what: string, because: string): string =>
  `${what.trim()} — because: ${because.trim()}`;
