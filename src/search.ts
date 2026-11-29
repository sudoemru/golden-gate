/**
 * Local full-text search across facts, notes, reports, events and tasks.
 *
 * Indexing is pull-based: writes stay fast, and a search advances each source
 * from its last indexed id in one transaction. The FTS table is derived data;
 * the append-only event chain remains untouched.
 */
import type { DatabaseSync } from "node:sqlite";
import { redact } from "./redact.ts";
import { isSealed, unseal } from "./crypto.ts";

export const EVENT_BODY_CHARS = 4000;

// "peer-event": an event another device recorded, shipped by the sync ledger layer (sync-layers.ts).
export const SEARCH_KINDS = ["memory", "note", "report", "event", "task", "doc", "peer-event"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export type SearchHit = {
  kind: SearchKind;
  id: number;
  ts: string;
  scope: string | null;
  snippet: string;
  score: number;
  stale?: boolean;
  closed?: boolean;
  /** Set by the hybrid path (search-semantic.ts): matched by words, by meaning, or both. */
  via?: "words" | "meaning" | "both";
  /** The device this came from, when it was synced from another one (sync S3). Absent: this device. */
  device?: string;
};

type IndexRow = {
  id: number;
  body?: string | null;
  kind?: string | null;
  content?: string | null;
  title?: string | null;
  path?: string | null;
  tool_name?: string | null;
  payload?: string | null;
  session_id?: string | null;
  scope?: string | null;
  area?: string | null;
  doc_id?: number | null;
  ts: string;
};

type Source = {
  kind: SearchKind;
  sql: string;
  // `key` is only meaningful for the event source (events.payload may be
  // sealed); every other source ignores the extra argument.
  body: (row: IndexRow, key: Buffer | null) => string;
  scope: (row: IndexRow) => string | null;
  /** The ref id stored in search_index — defaults to `String(row.id)`. Docs
   * key on the DOCUMENT, not the revision row, so a later revision replaces
   * its predecessor instead of piling up beside it (see `replace`). */
  refId?: (row: IndexRow) => string;
  /** True when a later row for the same (kind, refId) must REPLACE the
   * earlier one rather than add beside it. Only "doc" needs this — search
   * shows the latest revision, not every revision that ever existed. */
  replace?: boolean;
  /** A source whose table may not exist yet (created on first use, e.g. by the sync ledger layer): skipped until it does. */
  table?: string;
};

const SOURCES: readonly Source[] = [
  {
    kind: "memory",
    sql: "SELECT id, kind, content, scope, created_at AS ts FROM memories WHERE id > ? ORDER BY id",
    body: (row) => `${row.kind ?? ""} ${row.content ?? ""}`.trim(),
    scope: (row) => row.scope ?? null,
  },
  {
    kind: "note",
    sql: "SELECT id, kind, content, area, created_at AS ts FROM notes WHERE id > ? ORDER BY id",
    body: (row) => `${row.kind ?? ""} ${row.content ?? ""}`.trim(),
    scope: (row) => row.area ?? null,
  },
  {
    kind: "report",
    sql: "SELECT id, title, path, scope, produced_at AS ts FROM reports WHERE id > ? ORDER BY id",
    body: (row) => `${row.title ?? ""} ${row.path ?? ""}`.trim(),
    scope: (row) => row.scope ?? null,
  },
  {
    kind: "event",
    sql: "SELECT id, tool_name, payload, session_id, cwd AS scope, ts FROM events WHERE id > ? ORDER BY id",
    body: (row, key) => `${row.tool_name ?? ""} ${payloadText(row.payload ?? null, row.session_id ?? null, key)}`.trim(),
    scope: (row) => row.scope ?? null,
  },
  {
    kind: "task",
    sql: "SELECT id, content, scope, area, created_at AS ts FROM tasks WHERE id > ? ORDER BY id",
    body: (row) => row.content ?? "",
    scope: (row) => row.scope ?? row.area ?? null,
  },
  {
    kind: "doc",
    // Cursors on the revision row's own autoincrement id (monotonic across
    // every doc), but every OTHER field — and the ref id below — points at
    // the document, not the revision: a document's content is already
    // redact()'d at write time (docs.ts), so it is indexed as-is.
    sql: `SELECT dr.id AS id, dr.doc_id AS doc_id, d.title AS title, d.path AS path, d.scope AS scope,
                 dr.content AS content, dr.created_at AS ts
            FROM doc_revisions dr JOIN docs d ON d.id = dr.doc_id
           WHERE dr.id > ? ORDER BY dr.id`,
    body: (row) => `${row.title ?? ""} ${row.path ?? ""} ${row.content ?? ""}`.trim(),
    scope: (row) => row.scope ?? null,
    refId: (row) => String(row.doc_id),
    replace: true,
  },
  {
    kind: "peer-event",
    // Another device's events (sync ledger layer). The payload's AAD is `aad`, read as the session for unsealing.
    sql: "SELECT id, tool_name, payload, aad AS session_id, cwd AS scope, ts FROM sync_foreign_events WHERE id > ? ORDER BY id",
    body: (row, key) => `${row.tool_name ?? ""} ${payloadText(row.payload ?? null, row.session_id ?? null, key)}`.trim(),
    scope: (row) => row.scope ?? null,
    table: "sync_foreign_events",
  },
];

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * Flatten only string values from stored JSON, in traversal order.
 *
 * `sessionId`/`key` are only needed when `payload` is sealed (`enc:v1:…`):
 * with a key, the body is indexed as plaintext, exactly like an unencrypted
 * row. Without one — no key configured, or decryption fails — the raw
 * ciphertext must never be indexed (it is noise at best, and defeats the
 * point of encrypting at rest at worst), so the body is the literal marker
 * `[encrypted]` instead: searchable as a concept, never as content.
 */
export function payloadText(payload: string | null, sessionId: string | null = null, key: Buffer | null = null): string {
  if (payload == null) return "";
  if (isSealed(payload)) {
    if (!key || !sessionId) return "[encrypted]";
    try {
      payload = unseal(key, payload, sessionId);
    } catch {
      return "[encrypted]";
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return "";
  }

  const strings: string[] = [];
  const visit = (item: unknown, key?: string): void => {
    if (key === "__opengate_truncated") return;
    if (typeof item === "string") {
      strings.push(item);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (item && typeof item === "object") {
      for (const [childKey, child] of Object.entries(item as Record<string, unknown>)) visit(child, childKey);
    }
  };
  visit(value);
  return strings.join(" ").slice(0, EVENT_BODY_CHARS);
}

/**
 * Turn user words into FTS phrases without exposing MATCH syntax.
 *
 * Every term is quoted, embedded quotes are doubled, and only the final term
 * receives prefix matching. Punctuation with no letter or number is ignored.
 */
export function toMatchQuery(query: string, join: "AND" | "OR" = "AND"): string | null {
  const terms = query
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .split(/\s+/u)
    .filter((term) => /[\p{L}\p{N}]/u.test(term));
  if (!terms.length) return null;
  return terms
    .map((term, index) => {
      const suffix = index === terms.length - 1 ? "*" : "";
      const quoted = (value: string) => `"${value.replaceAll('"', '""')}"${suffix}`;
      // unicode61 folds ü/ö/ç/ş/ğ (decomposable) but Turkish dotless ı is a
      // separate letter, not a diacritic. Vowel harmony makes a word carry
      // either i or ı almost never both, so one all-dotless variant OR'd with
      // the exact term is enough for ASCII `gunaydin` to find `Günaydın`.
      const dotless = term.replaceAll("i", "ı");
      return dotless === term ? quoted(term) : `(${quoted(term)} OR ${quoted(dotless)})`;
    })
    // Explicit operator: FTS5 joins bare phrases implicitly, but not a
    // parenthesised group and a phrase — `("is" OR "ıs") "locked"*` is a syntax
    // error. Found by the first user on the second search they typed. AND is
    // what a search means; OR (bm25-ranked) is what a context query means —
    // "sync-public guard" should surface the facts about either, not none.
    .join(` ${join} `);
}

function stateOf(db: DatabaseSync, kind: SearchKind): number {
  return (db.prepare("SELECT last_id FROM search_state WHERE kind = ?").get(kind) as { last_id: number } | undefined)?.last_id ?? 0;
}

function indexPendingInTransaction(db: DatabaseSync, key: Buffer | null): number {
  const insert = db.prepare("INSERT INTO search_index (kind, ref_id, scope, ts, body) VALUES (?, ?, ?, ?, ?)");
  const remove = db.prepare("DELETE FROM search_index WHERE kind = ? AND ref_id = ?");
  const update = db.prepare(`
    INSERT INTO search_state (kind, last_id, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(kind) DO UPDATE SET last_id = excluded.last_id, updated_at = excluded.updated_at
  `);
  const updatedAt = new Date().toISOString();
  let indexed = 0;

  for (const source of SOURCES) {
    if (source.table && !hasTable(db, source.table)) continue;
    const lastId = stateOf(db, source.kind);
    const rows = db.prepare(source.sql).all(lastId) as IndexRow[];
    let nextId = lastId;
    for (const row of rows) {
      const ref = source.refId ? source.refId(row) : String(row.id);
      if (source.replace) remove.run(source.kind, ref);
      insert.run(source.kind, ref, source.scope(row), row.ts, source.body(row, key));
      nextId = row.id;
      indexed++;
    }
    update.run(source.kind, nextId, updatedAt);
  }
  return indexed;
}

/** Index every source row newer than that source's saved high-water mark.
 * `key` is the ledger's encryption key (if any) — without it, an event
 * row whose payload is sealed indexes as `[encrypted]`, never ciphertext. */
export function indexPending(db: DatabaseSync, key: Buffer | null = null): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    const indexed = indexPendingInTransaction(db, key);
    db.exec("COMMIT");
    return indexed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Discard derived FTS data and rebuild it from the source tables. */
export function reindex(db: DatabaseSync, key: Buffer | null = null): number {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM search_index; DELETE FROM search_state;");
    const indexed = indexPendingInTransaction(db, key);
    db.exec("COMMIT");
    return indexed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type SearchRow = {
  kind: SearchKind;
  id: number;
  ts: string;
  scope: string | null;
  snippet: string;
  score: number;
  stale: number;
  closed: number;
};

const DEVICE_AGENT = /^device:(.+)@[a-f0-9]{8}$/;

export function search(
  db: DatabaseSync,
  query: string,
  opts: {
    kind?: SearchKind | string; scope?: string; limit?: number; all?: boolean; any?: boolean;
    /** `"memory#12" → device name` for items synced from another device (sync-search.ts `deviceOrigins`). */
    origins?: ReadonlyMap<string, string>;
    /** Only what this device recorded or learned itself: no synced items, no other device's events. */
    thisDevice?: boolean;
  } = {},
): SearchHit[] {
  const match = toMatchQuery(query, opts.any ? "OR" : "AND");
  if (!match) return [];

  const requestedLimit = Number.isFinite(opts.limit) ? Math.trunc(opts.limit!) : 10;
  const limit = Math.min(100, Math.max(1, requestedLimit));
  const where = ["search_index MATCH ?"];
  const params: Array<string | number> = [match];
  if (opts.kind) {
    where.push("search_index.kind = ?");
    params.push(opts.kind);
  }
  if (opts.scope) {
    where.push("search_index.scope = ?");
    params.push(opts.scope);
  }
  if (!opts.all) {
    where.push("NOT (search_index.kind = 'memory' AND memories.superseded_by IS NOT NULL)");
    where.push("NOT (search_index.kind = 'task' AND tasks.closed_at IS NOT NULL)");
  }
  if (opts.thisDevice) {
    where.push("search_index.kind <> 'peer-event'");
    where.push("NOT (search_index.kind = 'event' AND EXISTS (SELECT 1 FROM events ev WHERE ev.id = CAST(search_index.ref_id AS INTEGER) AND ev.agent LIKE 'device:%'))");
    if (opts.origins?.size) {
      where.push("(search_index.kind || '#' || search_index.ref_id) NOT IN (SELECT value FROM json_each(?))");
      params.push(JSON.stringify([...opts.origins.keys()]));
    }
  }
  params.push(limit);

  const rows = db.prepare(`
    SELECT search_index.kind AS kind,
           CAST(search_index.ref_id AS INTEGER) AS id,
           search_index.ts AS ts,
           search_index.scope AS scope,
           snippet(search_index, 4, '[', ']', '…', 12) AS snippet,
           bm25(search_index) AS score,
           CASE WHEN search_index.kind = 'memory' AND memories.superseded_by IS NOT NULL THEN 1 ELSE 0 END AS stale,
           CASE WHEN search_index.kind = 'task' AND tasks.closed_at IS NOT NULL THEN 1 ELSE 0 END AS closed
      FROM search_index
      LEFT JOIN memories ON search_index.kind = 'memory' AND memories.id = CAST(search_index.ref_id AS INTEGER)
      LEFT JOIN tasks ON search_index.kind = 'task' AND tasks.id = CAST(search_index.ref_id AS INTEGER)
     WHERE ${where.join(" AND ")}
     ORDER BY score ASC, search_index.kind ASC, id ASC
     LIMIT ?
  `).all(...(params as never[])) as SearchRow[];

  // Looked up for the returned rows only: a join here would run for every match before the sort.
  const peers = rows.some((row) => row.kind === "peer-event") && hasTable(db, "sync_foreign_events")
    ? db.prepare("SELECT device_name FROM sync_foreign_events WHERE id = ?") : null;
  const agents = rows.some((row) => row.kind === "event") ? db.prepare("SELECT agent FROM events WHERE id = ?") : null;
  const deviceOf = (row: SearchRow): string | undefined => {
    if (row.kind === "peer-event") return (peers?.get(row.id) as { device_name: string } | undefined)?.device_name;
    if (row.kind === "event") { const agent = (agents?.get(row.id) as { agent: string } | undefined)?.agent; return agent ? DEVICE_AGENT.exec(agent)?.[1] : undefined; }
    return opts.origins?.get(`${row.kind}#${row.id}`);
  };
  return rows.map((row) => {
    const hit: SearchHit = {
      kind: redact(row.kind) as SearchKind,
      id: row.id,
      ts: redact(row.ts),
      scope: row.scope == null ? null : redact(row.scope),
      snippet: redact(row.snippet),
      score: row.score,
    };
    if (row.kind === "memory") hit.stale = row.stale === 1;
    if (row.kind === "task") hit.closed = row.closed === 1;
    const device = deviceOf(row);
    if (device !== undefined) hit.device = redact(device);
    return hit;
  });
}

const when = (ts: string): string => ts.slice(5, 16).replace("T", " ");

/** Human-readable search rows, in the same compact family as why/history. */
export function renderSearch(hits: SearchHit[]): string {
  if (!hits.length) return "No search results.";
  return hits.map((hit) => {
    const status = (hit.stale ? " [stale]" : hit.closed ? " [closed]" : "") + (hit.via === "meaning" ? " (by meaning)" : "");
    return redact(`${hit.kind}#${hit.id}  ${when(hit.ts)}  ${hit.scope ?? "-"}  ${hit.snippet}${status}${hit.device ? `  @${hit.device}` : ""}`);
  }).join("\n");
}
