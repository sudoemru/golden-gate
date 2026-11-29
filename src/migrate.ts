/**
 * Forward-only schema migrations, keyed on SQLite's `user_version`.
 *
 * Three rules, all load-bearing:
 *
 *   1. A migration NEVER rewrites `hash` or `prev_hash`, and never touches any
 *      column that feeds the hash material (see ledger.eventHash). Adding a
 *      column is safe precisely because the material is a fixed list that no
 *      migration may extend.
 *   2. There is no down-migration. The ledger is append-only; going backwards
 *      means deleting history.
 *   3. Migrations run on every open, including a brand-new database. A fresh
 *      ledger is created at v1 and migrated up like any other, so the upgrade
 *      path is exercised constantly instead of only on other people's disks.
 */
import type { DatabaseSync } from "node:sqlite";

/** 1 = F0 ledger · 2 = payload_bytes (F1) · 3 = memories (F2) · 10 = FTS search · 11 = goals · 12 = agents · 13 = mirror state · 14 = goal close receipts · 15 = schedules · 16 = workflows · 17 = forge proposals · 18 = workflow step depends · 19 = documents · 20 = fact embeddings · 22 = MCP tool pins · 23 = fact validity · 24 = hash_scheme (ledger hash v2, ADR-033) */
export const SCHEMA_VERSION = 24;

function userVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function columns(db: DatabaseSync, table = "events"): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

/**
 * v2 — `payload_bytes`: the payload's size BEFORE truncation.
 *
 * Waste analysis has to answer "what did this call cost?", and for a truncated
 * row the stored text is not the answer. That size was already being recorded
 * inside the truncation marker; lifting it into a column means analysis never
 * parses JSON to price a call, and rows written before this migration are
 * recovered rather than under-counted.
 */
function to2(db: DatabaseSync): void {
  if (!columns(db).includes("payload_bytes")) {
    db.exec("ALTER TABLE events ADD COLUMN payload_bytes INTEGER");
  }
  const rows = db
    .prepare("SELECT id, payload FROM events WHERE payload_bytes IS NULL AND payload IS NOT NULL")
    .all() as Array<{ id: number; payload: string }>;
  const set = db.prepare("UPDATE events SET payload_bytes = ? WHERE id = ?");
  for (const r of rows) {
    set.run(payloadBytesOf(r.payload), r.id);
  }
}

type Marker = { __opengate_truncated?: boolean; originalBytes?: number };

const isMarker = (v: unknown): v is Required<Marker> =>
  !!v && typeof v === "object" && (v as Marker).__opengate_truncated === true &&
  typeof (v as Marker).originalBytes === "number";

/**
 * The true size of a stored payload.
 *
 * Truncation markers can sit at the top level (the whole payload was too big)
 * OR on individual fields (one giant field was trimmed so its neighbours could
 * survive). Reading only the top level under-counts every per-field-trimmed
 * row — which is most of the expensive ones, exactly the rows this number
 * exists to price.
 */
export function payloadBytesOf(stored: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return Buffer.byteLength(stored, "utf8"); // not ours; the text is all we know
  }
  if (isMarker(parsed)) return parsed.originalBytes;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return Buffer.byteLength(stored, "utf8");
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (!entries.some(([, v]) => isMarker(v))) return Buffer.byteLength(stored, "utf8");
  // Sum the real field sizes, plus the JSON punctuation between them.
  let bytes = 2 + Math.max(0, entries.length - 1); // braces and commas
  for (const [k, v] of entries) {
    bytes += Buffer.byteLength(JSON.stringify(k), "utf8") + 1; // key and colon
    bytes += isMarker(v) ? v.originalBytes : Buffer.byteLength(JSON.stringify(v) ?? "null", "utf8");
  }
  return bytes;
}

/**
 * v3 — the brain.
 *
 * The shape encodes the thesis: `memory_sources` is meaningless without a row
 * in `events`, and a memory is meaningless without a row here. Foreign keys say
 * so to the database; MemoryStore.add says so to the caller. Both, because a
 * claim without a citation is the exact failure this product exists to avoid.
 */
function to3(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      scope TEXT NOT NULL,
      confidence REAL NOT NULL,
      created_at TEXT NOT NULL,
      superseded_by INTEGER REFERENCES memories(id)
    );
    CREATE TABLE IF NOT EXISTS memory_sources (
      memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (memory_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
    CREATE INDEX IF NOT EXISTS idx_memsrc_event ON memory_sources(event_id);
  `);
}

/**
 * Provenance for events reconstructed from Claude Code transcripts.
 *
 * Two jobs. It is the dedup key, so re-running an import is a no-op instead of
 * a second copy of everyone's history. And it is the honesty marker: an
 * imported event was read out of a JSONL file the operator can edit, so a
 * memory citing one has a weaker receipt than one citing an event we recorded
 * as it happened. `why` says which, rather than presenting both as equal.
 *
 * Deliberately NOT part of the hash material (ADR-003) — that order is a fixed
 * contract and this column is metadata about where a row came from, not part of
 * what the chain attests to.
 */
function to4(db: DatabaseSync): void {
  // ALTER TABLE has no IF NOT EXISTS, and a migration that only runs cleanly
  // once is not a migration. Same guard to2 uses.
  if (!columns(db).includes("source_uuid")) {
    db.exec("ALTER TABLE events ADD COLUMN source_uuid TEXT");
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_events_source_uuid
             ON events(source_uuid) WHERE source_uuid IS NOT NULL`);
}

/**
 * The scratchpad: what was rougher than it should have been.
 *
 * Copied from a pattern that two independent systems arrived at separately —
 * Others' scratchpad-write commands and this operator's own `is surtunme`. Agents
 * working inside your infrastructure hit its rough edges constantly and the
 * knowledge dies in the transcript.
 *
 * Where ours differs: `note_sources`. Others' scratchpad entry is a statement —
 * "I had trouble here". Ours carries the events that produced the trouble, so a
 * friction note is evidence, not a claim, and `why` works on it like anything
 * else. Same rule as memories: the note is worth what its receipt is worth.
 */
function to5(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      area TEXT,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS note_sources (
      note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (note_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_notes_session ON notes(session_id);
  `);
}

/**
 * Unfinished work.
 *
 * The largest single source of loss in agent work, and the reason is structural
 * rather than technical: the job stops half-done, and the ONLY record of where
 * it stopped is inside a conversation that is about to disappear. Others'
 * answer is one markdown file and agents forced to write to it; this operator
 * reached the same answer independently.
 *
 * A file is the right size for this. What a file cannot do is the reason this
 * is a table: a task cites the events that produced it, so "the deploy script
 * mishandles native modules" comes with the six calls where that was
 * discovered — and once the files it was about have been rewritten, we can say
 * so instead of leaving a stale line to rot at the bottom of a list.
 */
function to6(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      area TEXT,
      scope TEXT,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS task_sources (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (task_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(closed_at);
  `);
}

/**
 * Acknowledged findings.
 *
 * A report that shows the same ten lines every time stops being read. Measured
 * here: `waste` returned the same head of the list run after run, with no way
 * to say "seen it, that one is deliberate".
 *
 * But a plain dismiss button is worse than nothing, because it hides the thing
 * on the day it starts mattering. So an acknowledgement is recorded WITH the
 * magnitude it was made at: it holds while the finding stays that size and
 * lapses the moment it grows. Others call this re-raise auto-un-acking; the
 * companion rule is that anything whose current size cannot be determined is
 * never treated as done.
 */
function to7(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS acks (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      magnitude REAL NOT NULL,
      note TEXT,
      acked_at TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `);
}

/**
 * Reports — by reference, never by copy.
 *
 * A report is what survives when a delegate's context dies: the evidence burned
 * in a subagent's window, and a decision-ready summary came back. Others keep
 * hundreds of them, deliberately outside git.
 *
 * THE DESIGN QUESTION, answered here so it is not re-litigated: what is a
 * report in the `why` chain — an event, an attachment, or a reference?
 *
 * Not an event: payloads truncate at 32 KB and the chain attests to
 * OBSERVATIONS, not to derived prose. Not an attachment: the file on disk
 * already exists and is authoritative, so copying its content in would create
 * two representations of one thing — precisely the critique one such tool's own review
 * made of itself ("multiple representations of the same lifecycle").
 *
 * So: a reference plus its provenance. The content stays where it is. What the
 * ledger uniquely adds is the link — which events produced this report, and
 * whether the code it describes has been rewritten since. A folder of 501
 * markdown files cannot tell you which ones are still true.
 */
function to8(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      title TEXT,
      scope TEXT,
      bytes INTEGER,
      session_id TEXT,
      produced_at TEXT NOT NULL,
      registered_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS report_sources (
      report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (report_id, event_id)
    );
    CREATE INDEX IF NOT EXISTS idx_reports_scope ON reports(scope);
  `);
}

/**
 * Golden rules — a tier over memories, kept in its own table.
 *
 * Its own table rather than a column, so memory.ts stays untouched and a golden
 * rule that gets superseded simply stops being current: the tier never has to
 * know. Promotion is human-only (see rules.ts); this schema does not care who
 * promoted, only that someone did and when.
 */
function to9(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS golden_rules (
      memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
      promoted_at TEXT NOT NULL,
      note TEXT
    );
  `);
}

/**
 * Full-text search over the ledger's derived knowledge and event payloads.
 *
 * This migration deliberately creates empty tables only. Backfilling tens of
 * thousands of events while opening the recorder would put search latency on
 * the fail-open hook path; the first explicit search owns that work instead.
 */
function to10(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
      kind UNINDEXED,
      ref_id UNINDEXED,
      scope UNINDEXED,
      ts UNINDEXED,
      body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TABLE IF NOT EXISTS search_state (
      kind TEXT PRIMARY KEY,
      last_id INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
}

/** Goals sit above tasks: what this project is currently working toward. */
function to11(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content TEXT NOT NULL,
      scope TEXT,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS goal_sources (
      goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (goal_id, event_id)
    );
  `);
  if (!columns(db, "tasks").includes("goal_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN goal_id INTEGER REFERENCES goals(id)");
  }
}

/** Names already carried by events gain an optional harness and persona registry. */
function to12(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      name TEXT PRIMARY KEY,
      harness TEXT NOT NULL,
      persona TEXT,
      session_id TEXT NOT NULL,
      registered_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_sources (
      agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (agent_name, event_id)
    );
  `);
}

/** High-water marks for append-only readable mirrors. The files remain derived data. */
function to13(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mirror_state (
      kind TEXT PRIMARY KEY,
      last_id INTEGER,
      updated_at TEXT
    );
  `);
}

/** The work that closed a goal is separate evidence from the work that opened it. */
function to14(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS goal_close_sources (
      goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (goal_id, event_id)
    );
  `);
}

/** OS-owned timers, with the ledger events that justified each registration. */
function to15(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedules (
      name TEXT PRIMARY KEY,
      spec TEXT NOT NULL,
      argv_json TEXT NOT NULL,
      path TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_sources (
      schedule_name TEXT NOT NULL REFERENCES schedules(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (schedule_name, event_id)
    );
  `);
}

/**
 * Workflows: a named, ordered, resumable list of steps. Each step is one tool
 * call, goes through the gate, and leaves a receipt — the same "cite the
 * events" discipline as goals and tasks, one level up.
 *
 * `workflow_steps.event_id` is the receipt: the ledger event that carries this
 * step's `workflow_id`/`step` in its payload (see hook.ts), captured at the
 * moment a step is advanced rather than recomputed on every read — the same
 * choice goals.ts made for its own sources.
 *
 * `workflow_sources`/`template_sources` follow the house shape (goal_sources,
 * task_sources): the session tail at the moment of the action, not a derived
 * view.
 */
function to16(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      template_name TEXT,
      status TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_steps (
      workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      lane TEXT,
      status TEXT NOT NULL,
      event_id INTEGER REFERENCES events(id),
      report_path TEXT,
      PRIMARY KEY (workflow_id, idx)
    );
    CREATE TABLE IF NOT EXISTS workflow_templates (
      name TEXT PRIMARY KEY,
      body_json TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workflow_sources (
      workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (workflow_id, event_id)
    );
    CREATE TABLE IF NOT EXISTS template_sources (
      template_name TEXT NOT NULL REFERENCES workflow_templates(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (template_name, event_id)
    );
  `);
}

/**
 * Skill Forge (forge.ts): proposals mined from the ledger, and the events each
 * one came from. `status` moves proposed → accepted | rejected (→ retired);
 * `skill_path` + `written_sha` are how the forge proves it owns a file before
 * it will ever write that file again.
 */
function to17(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS forge_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      draft TEXT NOT NULL,
      status TEXT NOT NULL,
      session_ids TEXT NOT NULL,
      evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT,
      reason TEXT,
      skill_path TEXT,
      agents_path TEXT,
      written_sha TEXT
    );
    CREATE TABLE IF NOT EXISTS forge_sources (
      proposal_id INTEGER NOT NULL REFERENCES forge_proposals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id),
      PRIMARY KEY (proposal_id, event_id)
    );
  `);
}

/**
 * K1.4 conductor depth: a step may name the steps it waits for. Plans already
 * produced `depends` (workflow.ts `parsePlan`) but it was dropped at save, so
 * the runner could only batch consecutive steps. NULL keeps the old meaning
 * (no declared order beyond the list itself); a JSON array of 1-based step
 * indices is an explicit dependency set. Additive column, forward-only.
 */
function to18(db: DatabaseSync): void {
  const cols = (db.prepare("PRAGMA table_info(workflow_steps)").all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes("depends_json")) db.exec("ALTER TABLE workflow_steps ADD COLUMN depends_json TEXT");
}

/**
 * Documents — stored BY CONTENT, the opposite choice from reports.ts (`to8`).
 * A report is a delegate's summary; the file on disk is authoritative and
 * copying it in would be two representations of one lifecycle. A document is
 * the SOURCE itself — the operator wants Golden Gate to hold the actual bytes,
 * so a fact can point at a paragraph long after the file on disk moved or was
 * deleted. So the content lives here, and `doc_revisions.event_id` makes each
 * revision ALSO a ledger event: the hash chain attests this exact content
 * existed at this time, on top of the table row.
 *
 * `doc_revisions.id` (not `(doc_id, rev)`) is the monotonic key search.ts
 * pulls against — the same "an id column search can cursor on" every other
 * source in search.ts already relies on.
 *
 * `doc_citations` is the fact→paragraph link `cite` writes: which standing
 * claim points at which paragraph of which revision. Not unique on `fact_id`
 * alone — a fact may cite more than one paragraph — but unique on the full
 * tuple so re-running the same `cite` does not pile up rows.
 */
function to19(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      title TEXT,
      scope TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS doc_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      content TEXT NOT NULL,
      event_id INTEGER NOT NULL REFERENCES events(id),
      created_at TEXT NOT NULL,
      UNIQUE (doc_id, rev)
    );
    CREATE INDEX IF NOT EXISTS idx_doc_revisions_doc ON doc_revisions(doc_id);
    CREATE TABLE IF NOT EXISTS doc_citations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fact_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      doc_id INTEGER NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
      rev INTEGER NOT NULL,
      paragraph INTEGER NOT NULL,
      event_id INTEGER NOT NULL REFERENCES events(id),
      created_at TEXT NOT NULL,
      UNIQUE (fact_id, doc_id, rev, paragraph)
    );
    CREATE INDEX IF NOT EXISTS idx_doc_citations_fact ON doc_citations(fact_id);
  `);
}

/**
 * v20 — `fact_embeddings`: one vector per (fact, embedding model), for hybrid recall (embed.ts).
 *
 * A derived cache, not history: every row can be recomputed from its fact, so
 * it carries no source table. `text_hash` is a hash of the fact content that
 * was embedded (redacted first) — a fact whose text no longer matches is unembedded
 * rather than answered with a stale vector. Keyed by model so switching models
 * never mixes vector spaces.
 */
function to20(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fact_embeddings (
      memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (memory_id, model)
    );
  `);
}

/**
 * v21 — `text_embeddings`: vectors for notes (decisions, frictions…) and document
 * chunks, so `search` can find them by meaning too (search-semantic.ts). A
 * derived cache like v20: every row is recomputed from its source, keyed by
 * (kind, id, chunk, model); `text_hash` retires a vector whose text changed.
 */
function to21(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS text_embeddings (
      kind TEXT NOT NULL,
      ref_id INTEGER NOT NULL,
      chunk INTEGER NOT NULL,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      text_hash TEXT NOT NULL,
      vec BLOB NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (kind, ref_id, chunk, model)
    );
  `);
}

/** v22 — redacted, canonical MCP tool identities and their active baseline. */
function to22(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tool_pins (
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      hash TEXT NOT NULL,
      first_event INTEGER NOT NULL REFERENCES events(id),
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      PRIMARY KEY (server, tool, hash)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mcp_tool_pins_active
      ON mcp_tool_pins(server, tool) WHERE active = 1;
    CREATE INDEX IF NOT EXISTS idx_mcp_tool_pins_server
      ON mcp_tool_pins(server, active, tool);
  `);
}

/**
 * v23 — event-backed validity intervals for facts.
 *
 * `valid_from_event` is the newest cited source by (timestamp, id), never
 * `MAX(event_id)`: imported events keep their original timestamps under fresh
 * local ids, so insertion order and event time diverge.
 *
 * `invalidated_by_event` for an already-retired fact is the earliest local
 * `FactSuperseded`/`FactCorrected` receipt (by timestamp, then id) whose
 * payload names that fact as `old`. Receipts that arrived in an imported bundle
 * (`source_uuid` set) are skipped: their ids name the exporter's facts.
 *
 * Old relearn, recite and bundle-import code retired facts without such a
 * receipt, and an encrypted payload cannot be read here. Those rows close at
 * the replacing fact's own `valid_from_event` — its newest cited source, data
 * already in the file. Deterministic and idempotent (only rows whose boundary
 * is still NULL are touched). When the replacement's newest source is the same
 * as, or older than, the retired fact's own (a relearn that kept an older
 * subset of the evidence), the interval is empty — end at or before start —
 * and the retired fact never stands at any cutoff; `history` and `why` say
 * "never stood". That under-reports history rather than inventing it.
 *
 * No event is appended. A migration cannot synthesize a hash-chained receipt
 * safely, and every hook and the fail-closed gate open a Ledger — a write on
 * open could fail the gate or double-append under concurrent opens.
 */
function to23(db: DatabaseSync): void {
  const memoryColumns = columns(db, "memories");
  if (!memoryColumns.includes("valid_from_event")) {
    db.exec("ALTER TABLE memories ADD COLUMN valid_from_event INTEGER REFERENCES events(id)");
  }
  if (!memoryColumns.includes("invalidated_by_event")) {
    db.exec("ALTER TABLE memories ADD COLUMN invalidated_by_event INTEGER REFERENCES events(id)");
  }

  db.exec(`
    UPDATE memories
       SET valid_from_event = (
         SELECT ms.event_id
           FROM memory_sources ms
           JOIN events e ON e.id = ms.event_id
          WHERE ms.memory_id = memories.id
          ORDER BY e.ts DESC, e.id DESC
          LIMIT 1
       )
     WHERE valid_from_event IS NULL;
  `);

  const retired = db.prepare(
    "SELECT id, superseded_by FROM memories WHERE superseded_by IS NOT NULL AND invalidated_by_event IS NULL ORDER BY id",
  ).all() as Array<{ id: number; superseded_by: number }>;
  if (retired.length) {
    const receipts = db.prepare(
      `SELECT id, event_type, payload FROM events
        WHERE event_type IN ('FactSuperseded', 'FactCorrected') AND source_uuid IS NULL
        ORDER BY ts, id`,
    ).all() as Array<{ id: number; event_type: string; payload: string | null }>;
    const earliest = new Map<number, number>();
    for (const receipt of receipts) {
      if (receipt.payload === null) continue;
      let named: { old?: unknown; by?: unknown };
      try {
        named = JSON.parse(receipt.payload) as { old?: unknown; by?: unknown };
      } catch {
        continue; // sealed or foreign payload: the replacement fallback decides
      }
      if (typeof named !== "object" || named === null || !Number.isInteger(named.old)) continue;
      const old = named.old as number;
      if (earliest.has(old)) continue;
      earliest.set(old, receipt.id);
    }
    const replacementStart = db.prepare("SELECT valid_from_event FROM memories WHERE id = ?");
    const close = db.prepare("UPDATE memories SET invalidated_by_event = ? WHERE id = ? AND invalidated_by_event IS NULL");
    for (const memory of retired) {
      const receipt = earliest.get(memory.id) ?? null;
      const fallback = (replacementStart.get(memory.superseded_by) as { valid_from_event: number | null } | undefined)?.valid_from_event ?? null;
      const eventId = receipt ?? fallback;
      if (eventId !== null) close.run(eventId, memory.id);
    }
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_memories_validity ON memories(scope, valid_from_event, invalidated_by_event)");
}

/**
 * v24 — `hash_scheme`: which hash material the writer used (NULL/1 = v1, 2 = v2, ADR-033).
 *
 * Existing rows stay NULL (v1) and are NOT rehashed — rule 1 above holds, old anchors stay valid. The column is
 * a writer-side hint only: verify() decides the scheme by position in the chain (see Ledger.verify), so editing
 * this column cannot downgrade a v2 event to a weaker check.
 */
function to24(db: DatabaseSync): void {
  if (!columns(db).includes("hash_scheme")) db.exec("ALTER TABLE events ADD COLUMN hash_scheme INTEGER");
}

/** STEPS[n - 1] migrates a database at version n to version n + 1. */
const STEPS: Array<(db: DatabaseSync) => void> = [to2, to3, to4, to5, to6, to7, to8, to9, to10, to11, to12, to13, to14, to15, to16, to17, to18, to19, to20, to21, to22, to23, to24];

export function migrate(db: DatabaseSync): number {
  // A brand-new database reports 0; the F0 schema is v1 by definition.
  let v = userVersion(db) || 1;
  while (v < SCHEMA_VERSION) {
    STEPS[v - 1]!(db);
    v++;
    db.exec(`PRAGMA user_version = ${v}`);
  }
  return v;
}
