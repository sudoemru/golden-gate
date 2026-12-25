/**
 * The Opengate ledger — an append-only, hash-chained record of agent actions.
 *
 * This is the ONE primitive the whole product stands on. Receipts are reads of
 * it, the approval gate (F1) is a policy check at its write path, memory (F3)
 * is a distillation of it, routing is the policy layer itself. Everything else
 * is a view.
 *
 * Tamper-evidence, not tamper-proofing: each event hashes its predecessor, so
 * an edited or deleted row breaks every hash after it. `verify()` walks the
 * chain. This is a flight recorder on the operator's own machine — the threat
 * model is silent corruption and "did the agent really do that?", not a
 * malicious root user.
 *
 * Zero runtime dependencies on purpose: node:sqlite ships with Node >= 22.5
 * and is unflagged from 22.13 (before that it needs --experimental-sqlite,
 * so `engines` says 22.13),
 * so `npx` users never compile a native module.
 */
import type { DatabaseSync } from "node:sqlite";

// node:sqlite is loaded when the first Ledger opens, not at import: importing the SDK must have
// no side effects, and on Node 22 loading it prints an ExperimentalWarning (CI on Node 22, 04.10).
// Bound to a name first, never `new (x as T).DatabaseSync(...)`: TypeScript 7
// drops the cast's parentheses on emit, and `new a.b().C()` calls C without
// `new` — every Ledger open threw in dist while the TS tests passed (04.10).
const openSqlite = (path: string): DatabaseSync => {
  const { DatabaseSync: Database } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  return new Database(path);
};
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { migrate } from "./migrate.ts";
import { writeTimeline, type Write } from "./provenance.ts";
import { KeyError, isSealed, keyFromEnv, seal, unseal } from "./crypto.ts";

/**
 * A tool call's result row. Claude Code files a failed call as
 * PostToolUseFailure, not PostToolUse — a reader that means "the calls that
 * ran" must take both (measured 26.09: 1.6–5.5% of allowed calls a day).
 */
export const isToolResult = (e: { eventType: string }): boolean =>
  e.eventType === "PostToolUse" || e.eventType === "PostToolUseFailure";
/** The same set, for SQL. */
export const TOOL_RESULT_SQL = "('PostToolUse','PostToolUseFailure')";

export type EventInput = {
  /** Which harness produced this: "claude-code", "codex", "omp", "cursor"… */
  agent: string;
  sessionId: string;
  /** Hook event name: "PostToolUse", "UserPromptSubmit", "SessionStart"… */
  eventType: string;
  toolName?: string | null;
  /** Arbitrary JSON; stored truncated — receipts need what happened, not full file dumps. */
  payload?: unknown;
  cwd?: string | null;
};

/** A row as the ledger returns it. `payloadBytes` is the size BEFORE truncation
 * — the number waste analysis prices a call with — and is null when there was
 * no payload at all (which is different from a payload of size zero). */

export type LedgerEvent = {
  id: number;
  ts: string;
  agent: string;
  sessionId: string;
  eventType: string;
  toolName: string | null;
  /** JSON string as stored (possibly a truncation record), or null. */
  payload: string | null;
  /** Size of the payload before truncation; null when there was no payload. */
  payloadBytes: number | null;
  cwd: string | null;
  prevHash: string;
  hash: string;
  /** True when the stored payload is sealed (`enc:v1:…`) and could not be
   * opened — no key, wrong key, or a corrupt envelope. `payload` is then
   * `null`: consumers must never see ciphertext, only its absence. */
  encrypted?: boolean;
  /** Cold segment holding this row's payload (ADR-037 tiering); `payload` is then null by design, not by loss. */
  offloadedTo?: string;
};

/**
 * Read-only counters for a policy `when` clause (2.21, policy.ts).
 *
 * Never an estimate. `spendUsdTodayKnown` says honestly whether ANY `distill`
 * event today carried a numeric `cost_usd` — a real "nothing was billed" and
 * "we have no billed figure at all" both surface as `spendUsdToday: 0`, and
 * this flag is what keeps them distinguishable to a caller (see
 * `describeWhen` in policy.ts, and `opengate budget`).
 */
export type Counters = {
  /**
   * Set (with the reason) only by the gate/runner when the counter read or reservation FAILED (ledger busy past its
   * busy_timeout). Every count below is then a placeholder 0 and must not be read: a `when` rule that would need
   * counters resolves to ask instead (fail-closed, ADR-013). Never set by the ledger itself.
   */
  unavailable?: string;
  /** This session's tool results (PostToolUse + PostToolUseFailure) — one call, one record. */
  callsThisSession: number;
  /** Tool results today, UTC day, any session. */
  callsToday: number;
  /** Sum of `cost_usd` out of today's `distill` events' payload, if any. */
  spendUsdToday: number;
  /** Whether that sum reflects an actual billed figure, or an absence. */
  spendUsdTodayKnown: boolean;
  /** Any event today (any type) whose `cwd` matches the one given. */
  eventsThisScopeToday: number;
};

/**
 * One rate bucket to check. `action` defaults to "deny"; `allTools` (a rule
 * with `tool: "*"`) makes the bucket every tool together instead of the one
 * being called.
 */
export type ToolRateRule = { ruleId: string; windowS: number; max: number; layer: "home" | "project"; action?: "ask" | "deny"; allTools?: boolean };
/**
 * `ok`: every bucket had room; one reservation records every rule.
 * Otherwise `breached` lists EVERY full bucket. If any of them is a deny rule,
 * nothing is reserved (`eventId: null`): the call will not run, and a refused
 * retry must not extend the window. If only ask rules are full, the call may
 * still run after approval, so one reservation records every rule — a refused
 * ask consumes a slot too (operator decision, 27.09).
 */
export type ToolRateReservation =
  | { ok: true; observed: Record<string, number>; eventId: number }
  | { ok: false; breached: string[]; observed: Record<string, number>; eventId: number | null };

export type TransactionEventWindow = {
  /** The one session the window reads; `null` reads these event types across ALL sessions (approval hand-off only). */
  sessionId: string | null;
  since: string;
  eventTypes: readonly string[];
};

export const GENESIS_HASH = "0".repeat(64);

/** SQL shared with the query-plan regression test. `+session_id` deliberately
 * keeps SQLite on the narrow timestamp window instead of the broad session
 * index; approval sessions can contain thousands of unrelated events. */
export function transactionEventSql(eventTypeCount: number, anySession = false): string {
  if (!Number.isSafeInteger(eventTypeCount) || eventTypeCount < 1) throw new Error("transaction event window needs an event type");
  if (anySession) {
    return `SELECT * FROM events INDEXED BY idx_events_ts
    WHERE ts >= ? AND event_type IN (${Array(eventTypeCount).fill("?").join(", ")})
    ORDER BY id ASC`;
  }
  return `SELECT * FROM events INDEXED BY idx_events_ts
    WHERE ts >= ? AND +session_id = ? AND event_type IN (${Array(eventTypeCount).fill("?").join(", ")})
    ORDER BY id ASC`;
}

/** Cap stored payloads. A Read tool response can be megabytes; a receipt that
 * big is noise and makes the ledger unshippable. The head survives with an
 * explicit truncation marker so nothing pretends to be complete. */
export const MAX_PAYLOAD_BYTES = 32_768;

export function opengateHome(): string {
  return process.env.OPENGATE_HOME ?? join(homedir(), ".opengate");
}

export function defaultDbPath(): string {
  return join(opengateHome(), "ledger.db");
}

/** Per-field ceiling used when trimming an oversized payload field by field.
 * Half the total, so two large fields can still coexist under the cap. */
const FIELD_BUDGET = MAX_PAYLOAD_BYTES >> 1;

function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return JSON.stringify(String(value));
  }
}

/** Byte-safe head of a JSON string, with an explicit marker around it. */
function marker(s: string, budget: number): { __opengate_truncated: true; originalBytes: number; head: string } {
  return {
    __opengate_truncated: true,
    originalBytes: Buffer.byteLength(s, "utf8"),
    // Round-trip through Buffer so a split multi-byte character is repaired
    // rather than stored half-written.
    head: Buffer.from(s, "utf8").subarray(0, budget).toString("utf8"),
  };
}

/**
 * Keep a payload under the size cap without throwing away what is cheap.
 *
 * FIELD BY FIELD, NOT ALL AT ONCE. A single 40 KB `tool_response` used to take
 * the whole payload with it — including the twenty-byte `effort` level, on
 * exactly the calls whose effort is most worth seeing. So an oversized payload
 * is trimmed one field at a time: the giant field is replaced by a marker
 * carrying its true size, and its small neighbours survive intact.
 *
 * A payload that is large in every field still degrades to a single
 * whole-payload marker — the cap is not negotiable, only what we spend it on.
 */
export function truncatePayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = toJson(value);
  if (s === undefined) return null;
  if (Buffer.byteLength(s, "utf8") <= MAX_PAYLOAD_BYTES) return s;

  if (typeof value === "object" && !Array.isArray(value)) {
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const vs = toJson(v);
      if (vs !== undefined && Buffer.byteLength(vs, "utf8") > FIELD_BUDGET) {
        trimmed[k] = marker(vs, FIELD_BUDGET);
      } else {
        trimmed[k] = v;
      }
    }
    const out = toJson(trimmed);
    if (out !== undefined && Buffer.byteLength(out, "utf8") <= MAX_PAYLOAD_BYTES) return out;
  }

  return JSON.stringify(marker(s, MAX_PAYLOAD_BYTES));
}

/**
 * The payload's true size in bytes, measured before any truncation.
 *
 * Deliberately null — not 0 — when there is no payload: "this call carried
 * nothing" and "we do not know what this cost" must stay distinguishable,
 * because the waste engine charges an unknown size as zero on purpose.
 */
export function payloadSize(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  try {
    const s = JSON.stringify(value);
    return s === undefined ? null : Buffer.byteLength(s, "utf8");
  } catch {
    return null;
  }
}

/** Marker that starts v2 hash material. A v1 array begins with a 64-hex prev hash, so the two can never collide. */
export const HASH_V2_TAG = "og-hash-v2";

/**
 * Deterministic hash material: a JSON array fixes field order for good.
 *
 * `payloadBytes === undefined` is the v1 scheme (the column was not covered — ADR-033). Passing the column
 * value (a number, or null for "no payload") selects v2, which hashes it too, so a changed `payload_bytes`
 * breaks verify. v1 material must never change: old events and old anchors depend on it.
 */
export function eventHash(
  prevHash: string,
  ts: string,
  e: { agent: string; sessionId: string; eventType: string; toolName?: string | null; cwd?: string | null },
  payload: string | null,
  payloadBytes?: number | null,
): string {
  const base = [prevHash, ts, e.agent, e.sessionId, e.eventType, e.toolName ?? null, payload, e.cwd ?? null];
  const material = JSON.stringify(payloadBytes === undefined ? base : [HASH_V2_TAG, ...base, payloadBytes]);
  return createHash("sha256").update(material).digest("hex");
}

/** Event type of the receipt that marks the switch from hash scheme v1 to v2 inside a chain. */
export const HASH_UPGRADE_EVENT = "HashSchemeUpgraded";

/** Digest of every (id, payload_bytes) pair below `beforeId`: the receipt pins the legacy column values the v1 hash never covered. */
export function legacyPayloadBytesDigest(db: DatabaseSync, beforeId: number): string {
  const h = createHash("sha256");
  for (const r of db.prepare("SELECT id, payload_bytes FROM events WHERE id < ? ORDER BY id ASC").iterate(beforeId) as Iterable<{ id: number; payload_bytes: number | null }>) {
    h.update(`${r.id}:${r.payload_bytes === null ? "null" : r.payload_bytes}\n`);
  }
  return h.digest("hex");
}

/**
 * `unverifiable` counts events whose payload is sealed and could not be
 * opened (no key, wrong key, or a corrupt envelope) — the hash for that row
 * could not be recomputed, so it was skipped rather than guessed. `ok` is
 * true only when the chain links up AND every row was actually checked:
 * "we do not know" is never reported as "it's fine".
 */
export type VerifyResult = {
  ok: boolean; count: number; brokenAtId: number | null; unverifiable: number;
  /**
   * Events hashed by the v1 rule AFTER the chain's first v2 receipt: a process still on older code kept appending while a newer one
   * had already switched the chain. Each is pinned by the next `HashSchemeUpgraded` receipt (or is the tail, awaiting it), so they
   * are verified, not forgiven; this only says how many writers were on an older build.
   */
  lateLegacy?: number;
  /** Rows whose payload lives in a cold segment (ADR-037): checked by chain linkage only, unless a cold reader was given. */
  offloaded?: number;
  /** With a cold reader (`verify --deep`): offloaded rows whose segment payload could not be read. They fail the check. */
  absentOffloaded?: number;
};

/** Where `verify` finds an offloaded row's stored payload (ADR-037); null = segment or row absent. */
export type ColdReader = (id: number) => string | null;

/** Decrypt a stored payload for reading, or say honestly that it could not be. */
function openPayload(stored: string | null, sessionId: string, key: Buffer | null): { payload: string | null; encrypted: boolean } {
  if (stored === null || !isSealed(stored)) return { payload: stored, encrypted: false };
  if (!key) return { payload: null, encrypted: true };
  try {
    return { payload: unseal(key, stored, sessionId), encrypted: false };
  } catch {
    return { payload: null, encrypted: true };
  }
}

/** One place turns a database row into a LedgerEvent, so a column added to the
 * schema cannot be picked up by one query and silently dropped by another. */
function mapRows(rows: Array<Record<string, unknown>>, key: Buffer | null): LedgerEvent[] {
  return rows.map((r) => {
    const sessionId = r.session_id as string;
    const { payload, encrypted } = openPayload((r.payload as string | null) ?? null, sessionId, key);
    return {
      id: r.id as number,
      ts: r.ts as string,
      agent: r.agent as string,
      sessionId,
      eventType: r.event_type as string,
      toolName: (r.tool_name as string | null) ?? null,
      payload,
      payloadBytes: (r.payload_bytes as number | null) ?? null,
      cwd: (r.cwd as string | null) ?? null,
      prevHash: r.prev_hash as string,
      hash: r.hash as string,
      encrypted,
      ...(typeof r.payload_tier === "string" && r.payload_tier ? { offloadedTo: r.payload_tier } : {}),
    };
  });
}

type KeyState =
  | { status: "absent" }
  | { status: "ok"; key: Buffer }
  | { status: "malformed"; error: string };

/** Programs that read manifests or configuration files of the working directory (or import its other files) when they run. */
const MANIFEST_TOOL = /(?<![\w.-])(?:rake|bundle|composer|cargo|pip3?|python[0-9.]*|uv|poe|pdm|hatch|tox|nox|invoke|inv|fab|doit|pytest|py\.test|go|gradle|gradlew|mvn|mvnw|pre-commit|lefthook|direnv|deno|foreman|overmind|honcho|hivemind|goreman|mise|rtx|ninja|cmake|meson|vagrant|ansible-playbook|ansible-pull|jupyter|papermill|terraform|tofu|npx|npm|pnpm|yarn|bun|node|nodejs|ruby|perl|php|bash|sh|zsh|make|gmake|just|task|vite|vitest|jest|webpack|rollup|next|nuxt|astro|tsup|eslint|playwright|cypress|babel|gulp|grunt|karma|mocha)(?![\w-])/;

export class Ledger {
  private db: DatabaseSync;
  private keyState: KeyState;
  /** Where the ledger file lives; the cold tier (ADR-037) sits beside it. */
  readonly path: string;
  /**
   * Set by `attachCold` (ledger-cold.ts) for the readers that must see tiered payloads (why, history, bundle, compliance,
   * restore). Unset = a reader that does not know about tiering: an offloaded row reads `payload: null` + `offloadedTo`.
   */
  hydrate: ((events: LedgerEvent[]) => LedgerEvent[]) | null = null;

  constructor(path: string = defaultDbPath(), env: Record<string, string | undefined> = process.env) {
    mkdirSync(dirname(path), { recursive: true });
    this.path = path;
    this.db = openSqlite(path);
    // Resolved once, at open time. A malformed OPENGATE_KEY must not crash
    // the ledger — reads still work, `doctor` can still say what is wrong —
    // it just means the write path refuses to encrypt-or-fall-back-to-plain.
    try {
      const key = keyFromEnv(env);
      this.keyState = key ? { status: "ok", key } : { status: "absent" };
    } catch (err) {
      this.keyState = { status: "malformed", error: err instanceof Error ? err.message : String(err) };
    }
    // busy_timeout FIRST: switching to WAL needs a lock too, and under contention (six processes opening at once)
    // it failed instantly with "database is locked" because the wait was not yet set — the BUDGET RACE flake (#379).
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      -- A recorder that hits a busy database must wait, not lose the event:
      -- measured 22.09, a ten-minute distill held the writer and eleven hook
      -- processes died with "database is locked" — each one an event gone.
      PRAGMA busy_timeout = 5000;
      -- Off by default in SQLite. The events table has no foreign keys, so this
      -- changes nothing for the ledger itself, but it makes memory_sources'
      -- references real rather than decorative (see memory.ts).
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        tool_name TEXT,
        payload TEXT,
        cwd TEXT,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE
      );
      CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
      CREATE INDEX IF NOT EXISTS idx_events_tool ON events(tool_name);
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
      -- Card offers/dismissals are a few dozen rows; one tiny partial index each
      -- (SQLite uses a partial index only for the exact predicate) lets pickCard,
      -- at every session start, read them without walking the ledger.
      CREATE INDEX IF NOT EXISTS idx_events_card_offered ON events(ts) WHERE event_type = 'CardOffered';
      CREATE INDEX IF NOT EXISTS idx_events_card_dismissed ON events(ts) WHERE event_type = 'CardDismissed';
      -- Same for synced session handoffs (sync-resume.ts, also read at every session start).
      CREATE INDEX IF NOT EXISTS idx_events_sync_handoff ON events(ts) WHERE event_type = 'SyncHandoff';
      -- Note-group status events (note-groups.ts) are read at every session start by digest/context/triage;
      -- a partial index (used only for this literal predicate) keeps that off the whole table.
      CREATE INDEX IF NOT EXISTS idx_events_note_status ON events(id) WHERE event_type = 'NoteGroupStatus';
      -- Prompt-injection taint (injection-taint.ts): the gate asks, per call, whether this session read untrusted
      -- instructions. The literal predicate keeps that one lookup off the session's whole history.
      CREATE INDEX IF NOT EXISTS idx_events_untrusted ON events(session_id, id) WHERE event_type = 'UntrustedContentSeen';
      -- Operating mode (mode.ts): the gate asks for the newest ModeChanged before a blanket or trust-all grant is used.
      -- A handful of rows; the literal predicate keeps that lookup off the whole table.
      CREATE INDEX IF NOT EXISTS idx_events_mode_changed ON events(id) WHERE event_type = 'ModeChanged';
      -- Briefing-card removals (brief.ts): SessionStart asks whether a card's receipt was removed after it was set.
      CREATE INDEX IF NOT EXISTS idx_events_brief_removed ON events(id) WHERE event_type = 'BriefRemoved';
    `);
    // Fresh databases are created at v1 above and migrated up like any other,
    // so the upgrade path is exercised on every install rather than only on
    // ledgers that predate a change.
    migrate(this.db);
  }

  /** "absent" | "ok" | "malformed" — everything `doctor` is allowed to say
   * about the key. The value itself never leaves this class. */
  get keyStatus(): KeyState["status"] {
    return this.keyState.status;
  }

  /** Why the key did not parse, when it did not. Undefined otherwise. */
  get keyError(): string | undefined {
    return this.keyState.status === "malformed" ? this.keyState.error : undefined;
  }

  /** The parsed key, or `null` when absent or malformed — either way, "cannot encrypt". */
  get key(): Buffer | null {
    return this.keyState.status === "ok" ? this.keyState.key : null;
  }

  /**
   * What to actually write to the `payload` column.
   *
   * A key that is SET but malformed must never fall back to plain text —
   * that would be a silent downgrade of a security setting. It throws
   * instead, so the event is not written at all; callers on the fail-open
   * recorder path (hook.ts → cli.ts cmdHook) already catch every error from
   * `append`/`appendMany` and exit 0 without writing anything.
   */
  private sealForStorage(payload: string | null, sessionId: string): string | null {
    if (payload === null) return null;
    if (this.keyState.status === "ok") return seal(this.keyState.key, payload, sessionId);
    if (this.keyState.status === "malformed") {
      throw new KeyError(`OPENGATE_KEY is set but malformed (${this.keyState.error}) — refusing to write this event in the clear`);
    }
    return payload;
  }

  /**
   * Hash scheme for the next event (caller holds BEGIN IMMEDIATE). An empty ledger starts at v2. A chain whose tail
   * is still v1 gets one `HashSchemeUpgraded` receipt — itself hashed v1, the last v1 event — and everything after
   * it is v2. The receipt carries a digest of the legacy `payload_bytes` column so those values are pinned too.
   */
  private tailLocked(): string {
    const last = this.db.prepare("SELECT hash, hash_scheme FROM events ORDER BY id DESC LIMIT 1").get() as { hash: string; hash_scheme: number | null } | undefined;
    if (!last) return GENESIS_HASH;
    if (last.hash_scheme === 2) return last.hash;
    const next = (this.db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS n FROM events").get() as { n: number }).n;
    const id = Math.max(next, 1);
    const receiptEvent: EventInput = {
      agent: "opengate", sessionId: "ledger", eventType: HASH_UPGRADE_EVENT, toolName: null, cwd: null,
      payload: { from: 1, to: 2, legacy_events: id - 1, legacy_payload_bytes_sha256: legacyPayloadBytesDigest(this.db, id) },
    };
    const payload = truncatePayload(receiptEvent.payload);
    const ts = new Date().toISOString();
    const hash = eventHash(last.hash, ts, receiptEvent, payload); // v1 rule: the last v1 event
    const stored = this.sealForStorage(payload, receiptEvent.sessionId);
    this.db.prepare(
      `INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, source_uuid, hash_scheme)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 2)`,
    ).run(ts, receiptEvent.agent, receiptEvent.sessionId, receiptEvent.eventType, null, stored, payloadSize(receiptEvent.payload), null, last.hash, hash);
    return hash;
  }

  /** Insert one already-prepared event. The caller must hold BEGIN IMMEDIATE. */
  private insertLocked(
    e: EventInput,
    prepared: { ts: string; payload: string | null; payloadBytes: number | null; stored: string | null; sourceUuid?: string },
  ): LedgerEvent {
    const prevHash = this.tailLocked();
    const hash = eventHash(prevHash, prepared.ts, e, prepared.payload, prepared.payloadBytes);
    const info = this.db.prepare(
      `INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, source_uuid, hash_scheme)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)`,
    ).run(
      prepared.ts, e.agent, e.sessionId, e.eventType, e.toolName ?? null, prepared.stored,
      prepared.payloadBytes, e.cwd ?? null, prevHash, hash, prepared.sourceUuid ?? null,
    );
    return {
      id: Number(info.lastInsertRowid), ts: prepared.ts, agent: e.agent, sessionId: e.sessionId,
      eventType: e.eventType, toolName: e.toolName ?? null, payload: prepared.payload,
      payloadBytes: prepared.payloadBytes, cwd: e.cwd ?? null, prevHash, hash, encrypted: false,
    };
  }

  /** Append one event. BEGIN IMMEDIATE serialises concurrent hook processes —
   * two agents finishing a tool call at once must not read the same prev_hash. */
  /**
   * `opts` exists for importing history, and for nothing else.
   *
   * A live recording has no business choosing its own timestamp. An imported
   * one must carry the timestamp it actually happened at, or every `--days`
   * window would think the operator's whole past happened this morning.
   *
   * The chain still attests to insertion order; it does not claim chronology,
   * and imported rows make that visible by arriving out of order.
   */
  /**
   * Append many events in one transaction.
   *
   * `append` opens a transaction per event, which is right for a hook — one
   * event, durable immediately. It is wrong for an import: 100,000 separate
   * fsyncs to replay history that is already on disk. Same chain, same hashes,
   * computed in order; only the transaction boundary differs.
   *
   * Returns the number actually written. Rows whose `sourceUuid` is already in
   * the ledger are skipped, so a re-run imports nothing rather than a second
   * copy of the operator's past.
   */
  appendMany(items: Array<{ event: EventInput; ts?: string; sourceUuid?: string }>): number {
    if (!items.length) return 0;
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, source_uuid, hash_scheme)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)`,
    );
    let written = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let prevHash = this.tailLocked();
      for (const { event: e, ts: suppliedTs, sourceUuid } of items) {
        // Hash material is ALWAYS the plaintext payload (ADR-003) — sealing
        // happens after the hash is fixed, purely as a storage transform.
        const payload = truncatePayload(e.payload);
        const payloadBytes = payloadSize(e.payload);
        const ts = suppliedTs ?? new Date().toISOString();
        const hash = eventHash(prevHash, ts, e, payload, payloadBytes);
        const stored = this.sealForStorage(payload, e.sessionId);
        const info = insert.run(ts, e.agent, e.sessionId, e.eventType, e.toolName ?? null, stored, payloadBytes, e.cwd ?? null, prevHash, hash, sourceUuid ?? null);
        // A skipped duplicate must NOT advance the chain: the next row has to
        // link to the hash that is actually the tail, or verify() breaks.
        if (info.changes) {
          prevHash = hash;
          written++;
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return written;
  }

  append(e: EventInput, opts: { ts?: string; sourceUuid?: string } = {}): LedgerEvent {
    // Hash material is ALWAYS the plaintext payload (ADR-003) — computed
    // before sealing, so encryption is purely a storage-time transform and
    // never touches what the chain attests to.
    const payload = truncatePayload(e.payload);
    const payloadBytes = payloadSize(e.payload);
    const ts = opts.ts ?? new Date().toISOString();
    // Resolved (and may throw KeyError for a malformed key) BEFORE opening a
    // transaction: a refused write must not touch the database at all.
    const stored = this.sealForStorage(payload, e.sessionId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const event = this.insertLocked(e, { ts, payload, payloadBytes, stored, sourceUuid: opts.sourceUuid });
      this.db.exec("COMMIT");
      return event;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Run `fn` in ONE write transaction on this connection. `append` inside it writes a receipt in that same transaction
   * (same hashing and sealing as `append()`), so a side-table change and its receipt land together or not at all.
   * `fn` must be synchronous and must not call `append()`/`appendIf()` (they open their own transaction). A throw rolls
   * everything back and is rethrown. Used by job leases (job-lease.ts).
   */
  transact<T>(fn: (tx: { db: DatabaseSync; append: (e: EventInput, at?: Date) => LedgerEvent }) => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn({
        db: this.db,
        append: (e, at = new Date()) => {
          const payload = truncatePayload(e.payload);
          return this.insertLocked(e, { ts: at.toISOString(), payload, payloadBytes: payloadSize(e.payload), stored: this.sealForStorage(payload, e.sessionId) });
        },
      });
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  /**
   * Script taint table (beta.14, a side table of the ledger database; created on first use, so the ledger schema version
   * is unchanged and an older binary simply never sees it). One row per script-like file the agent wrote: path, the
   * sha-256 of what was written when the writer knew it, size, session, time. A later call that runs the path is judged
   * against the file's current text (policy.ts `withTaintedScripts`). Bounded: 512 rows, 60 days.
   */
  taintScript(rec: { paths: string[]; sha256: string | null; bytes: number | null; sessionId: string | null; source: string }, now: Date = new Date()): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS script_taint (path TEXT PRIMARY KEY, sha256 TEXT, bytes INTEGER, session_id TEXT, source TEXT, ts TEXT NOT NULL)");
    const put = this.db.prepare("INSERT OR REPLACE INTO script_taint (path, sha256, bytes, session_id, source, ts) VALUES (?, ?, ?, ?, ?, ?)");
    for (const p of rec.paths.slice(0, 16)) put.run(p, rec.sha256, rec.bytes, rec.sessionId, rec.source, now.toISOString());
    this.db.prepare("DELETE FROM script_taint WHERE ts < ?").run(new Date(now.getTime() - 60 * 86_400_000).toISOString());
    this.db.prepare("DELETE FROM script_taint WHERE path NOT IN (SELECT path FROM script_taint ORDER BY ts DESC LIMIT 512)").run();
  }

  /**
   * Prompt-injection taint (injection-taint.ts): the newest `UntrustedContentSeen` receipt of this session that is still
   * live — fewer than `maxCalls` gate decisions since, and younger than `maxAgeMs` — or null.
   */
  untrustedSeen(sessionId: string, maxCalls: number, maxAgeMs: number, now: Date = new Date()): { id: number; source: string; kinds: string[]; event: number | null; callsSince: number; ageMs: number } | null {
    const row = this.db.prepare("SELECT * FROM events WHERE session_id = ? AND event_type = 'UntrustedContentSeen' ORDER BY id DESC LIMIT 1").get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const [e] = mapRows([row], this.key);
    if (!e) return null;
    const ageMs = now.getTime() - Date.parse(e.ts);
    if (!(ageMs <= maxAgeMs)) return null;
    const callsSince = (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND id > ? AND event_type = 'GateDecision'").get(sessionId, e.id) as { n: number }).n;
    if (callsSince >= maxCalls) return null;
    let p: { source?: unknown; kinds?: unknown; event?: unknown } = {};
    try { p = JSON.parse(e.payload ?? "{}") as typeof p; } catch { /* a receipt we cannot read still taints, by its id */ }
    return {
      id: e.id, source: typeof p.source === "string" ? p.source : "an untrusted tool result",
      kinds: Array.isArray(p.kinds) ? p.kinds.filter((k): k is string => typeof k === "string") : [],
      event: typeof p.event === "number" ? p.event : null, callsSince, ageMs,
    };
  }

  /** The tainted paths whose file name occurs in `command` (a cheap pre-filter: the decision worker does the exact match). */
  taintMatching(command: string, cwd?: string | null): string[] {
    const exists = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'script_taint'").get();
    if (!exists) return [];
    const rows = this.db.prepare("SELECT path FROM script_taint").all() as Array<{ path: string }>;
    // Build tools read a file they are not told about (`make deploy` reads Makefile, `npm test` package.json): those names match by the tool word.
    const tool = /\b(?:g?make|just|task|go-task|npm|yarn|pnpm|bun|turbo|lerna|nx)\b/.test(command);
    const implicit = /^(?:[Mm]akefile|GNUmakefile|[Jj]ustfile|\.justfile|[Tt]askfile\.ya?ml|package\.json)$/;
    // Hook files git runs (`.git/hooks/pre-commit`, `.husky/pre-push`) and unit files systemd starts are never named in the command.
    const git = /\bgit\b/.test(command), sysd = /\bsystemctl\b/.test(command);
    const named = rows.map((r) => r.path).filter((p) => {
      const name = p.slice(p.lastIndexOf("/") + 1);
      return command.includes(name) || (tool && implicit.test(name)) || (git && /\/(?:\.git\/hooks|\.husky)\/[^/]+$/.test(p)) || (sysd && /\.(?:service|timer|socket|path)$/.test(name));
    }).slice(0, 64);
    // beta.17: a script runs other files it was written next to (`. ./lib.sh`, `import helper`, `cargo build` -> build.rs). They are never named in
    // the command, so once the command names a tainted file or runs a tool that reads project files, the agent's other files under the same
    // working directory join the set (membership only: a file is read when a script or manifest actually refers to it).
    if (cwd && (named.length || MANIFEST_TOOL.test(command))) {
      const dir = cwd.endsWith("/") ? cwd : cwd + "/";
      const have = new Set(named);
      for (const r of rows) if (named.length < 320 && r.path.startsWith(dir) && !have.has(r.path)) { have.add(r.path); named.push(r.path); }
    }
    return named;
  }

  /** `toolName: null` counts the bucket across every tool (a `tool: "*"` rule). */
  toolCountSince(q: { since: string; agent: string; cwd: string | null; toolName: string | null; ruleId: string }): number {
    // The window is seconds wide; the time index finds it in a few rows. The
    // unary `+` keeps SQLite off the per-tool index, which it otherwise picks
    // for the equality and then walks every event of that tool — measured
    // 27.09 on 100k events: p95 6.2 ms with it, see the proposal's measurement file.
    if (!Number.isFinite(Date.parse(q.since))) throw new Error("invalid rate window timestamp");
    const where = ["event_type = 'ToolRateReserved'", "+agent = ?", q.cwd === null ? "cwd IS NULL" : "+cwd = ?", ...(q.toolName === null ? [] : ["+tool_name = ?"]), "ts > ?"];
    const params = [q.agent, ...(q.cwd === null ? [] : [q.cwd]), ...(q.toolName === null ? [] : [q.toolName]), q.since];
    const rows = this.db.prepare(`SELECT payload, session_id FROM events WHERE ${where.join(" AND ")}`)
      .all(...params) as Array<{ payload: string | null; session_id: string }>;
    let n = 0;
    for (const row of rows) {
      const opened = openPayload(row.payload, row.session_id, this.key);
      if (opened.encrypted || opened.payload === null) throw new Error("rate reservation payload is unreadable");
      let parsed: { rules?: Array<{ rule_id?: unknown }> };
      try { parsed = JSON.parse(opened.payload) as typeof parsed; } catch { throw new Error("rate reservation payload is malformed"); }
      if (!Array.isArray(parsed.rules)) throw new Error("rate reservation payload is malformed");
      if (parsed.rules.some((r) => r.rule_id === q.ruleId)) n++;
    }
    return n;
  }

  /**
   * Count every bucket and, unless a deny rule is full, append one
   * `ToolRateReserved` receipt naming every rule — all under one writer lock,
   * so two gate processes cannot both take the last slot. Every rule is
   * counted (no first-breach short cut), so a full deny bucket is never hidden
   * behind a full ask bucket listed before it. See `ToolRateReservation`.
   */
  reserveToolRates(q: { now: Date; agent: string; sessionId: string; cwd: string | null; toolName: string; rules: ToolRateRule[] }): ToolRateReservation {
    if (!q.rules.length) throw new Error("a rate reservation needs at least one rule");
    for (const rule of q.rules) {
      if (!Number.isSafeInteger(rule.windowS) || rule.windowS < 1 || !Number.isSafeInteger(rule.max) || rule.max < 1) throw new Error("invalid rate rule");
    }
    const observed: Record<string, number> = {};
    const breached: ToolRateRule[] = [];
    const written = this.appendPlanned(() => {
      for (const rule of q.rules) {
        const since = new Date(q.now.getTime() - rule.windowS * 1000).toISOString();
        const count = this.toolCountSince({ since, agent: q.agent, cwd: q.cwd, toolName: rule.allTools ? null : q.toolName, ruleId: rule.ruleId });
        observed[rule.ruleId] = count;
        if (count >= rule.max) breached.push(rule);
      }
      if (breached.some((rule) => (rule.action ?? "deny") === "deny")) return null;
      return {
        event: {
          agent: q.agent, sessionId: q.sessionId, eventType: "ToolRateReserved", toolName: q.toolName, cwd: q.cwd,
          payload: { rules: q.rules.map((rule) => ({ rule_id: rule.ruleId, window_s: rule.windowS, max: rule.max, observed: observed[rule.ruleId]!, layer: rule.layer, ...(rule.allTools ? { all_tools: true } : {}) })) },
        },
        mutate: () => undefined,
      };
    }, { ts: q.now.toISOString() });
    if (!breached.length) return { ok: true, observed, eventId: written!.event.id };
    return { ok: false, breached: breached.map((rule) => rule.ruleId), observed, eventId: written?.event.id ?? null };
  }

  /** Append one receipt and update its derived projection under one writer lock. */
  appendDerived<T>(
    e: EventInput,
    mutate: (db: DatabaseSync, receipt: LedgerEvent) => T,
    opts: { ts?: string; sourceUuid?: string } = {},
  ): { event: LedgerEvent; value: T } {
    return this.appendPlanned(() => ({ event: e, mutate }), opts)!;
  }

  /**
   * `appendDerived`, with the receipt itself decided under the writer lock.
   *
   * `plan` runs after BEGIN IMMEDIATE, so whatever it reads (a derived table,
   * the event tail) cannot change before its receipt commits. It returns
   * `null` to write nothing — the state it found already says what the caller
   * wanted to record, e.g. another process enrolled the same thing first.
   */
  appendPlanned<T>(
    plan: (db: DatabaseSync) => { event: EventInput; mutate: (db: DatabaseSync, receipt: LedgerEvent) => T } | null,
    opts: { ts?: string; sourceUuid?: string } = {},
  ): { event: LedgerEvent; value: T } | null {
    const ts = opts.ts ?? new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const planned = plan(this.db);
      if (!planned) {
        this.db.exec("COMMIT");
        return null;
      }
      const { event: e, mutate } = planned;
      const payload = truncatePayload(e.payload);
      const payloadBytes = payloadSize(e.payload);
      // May throw KeyError for a malformed key; the ROLLBACK below leaves nothing behind.
      const stored = this.sealForStorage(payload, e.sessionId);
      const event = this.insertLocked(e, { ts, payload, payloadBytes, stored, sourceUuid: opts.sourceUuid });
      const value = mutate(this.db, event);
      this.db.exec("COMMIT");
      return { event, value };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Derive and optionally append one event under the same writer lock.
   *
   * Approval state is ledger state: deciding whether an approval is still
   * live and consuming it must be one atomic operation, or two hook processes
   * could spend the same receipt. The callback sees the plaintext chain as it
   * existed before its event. Returning `event:null` is a read-only decision
   * made under that lock.
   */
  transactEvent<T>(
    derive: (events: LedgerEvent[]) => { event: EventInput | null; value: T },
    opts: { ts?: string; window: TransactionEventWindow },
  ): { event: LedgerEvent | null; value: T } {
    if (!Number.isFinite(Date.parse(opts.window.since))) throw new Error("invalid transaction event window timestamp");
    const anySession = opts.window.sessionId === null;
    const sql = transactionEventSql(opts.window.eventTypes.length, anySession);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const args = anySession ? [opts.window.since, ...opts.window.eventTypes] : [opts.window.since, opts.window.sessionId as string, ...opts.window.eventTypes];
      const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
      const events = mapRows(rows, this.key);
      const next = derive(events);
      if (!next.event) {
        this.db.exec("COMMIT");
        return { event: null, value: next.value };
      }
      const e = next.event;
      const payload = truncatePayload(e.payload);
      const payloadBytes = payloadSize(e.payload);
      const ts = opts.ts ?? new Date().toISOString();
      const stored = this.sealForStorage(payload, e.sessionId);
      const event = this.insertLocked(e, { ts, payload, payloadBytes, stored });
      this.db.exec("COMMIT");
      return { event, value: next.value };
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
      throw err;
    }
  }

  /**
   * The underlying database, for sibling modules that store data derived from
   * the ledger in the same file (memory.ts). Not part of the public API: one
   * file, one connection, so foreign keys and transactions actually mean
   * something across both.
   */
  get database(): DatabaseSync {
    return this.db;
  }

  /**
   * Walk the whole chain; any edited, deleted or reordered row surfaces here.
   *
   * A sealed row whose payload cannot be opened (no key, wrong key, corrupt
   * envelope) cannot have its hash recomputed — its slot in the chain is
   * still checked (`prev_hash` must line up), but the row itself is counted
   * as `unverifiable` rather than silently treated as fine. `ok` reflects
   * that honestly: it is true only when nothing was unverifiable AND nothing
   * was broken. "cannot tell" must never render as "it's fine".
   */
  verify(opts: { cold?: ColdReader } = {}): VerifyResult {
    const rows = this.db.prepare("SELECT * FROM events ORDER BY id ASC").all() as Array<{
      id: number; ts: string; agent: string; session_id: string; event_type: string;
      tool_name: string | null; payload: string | null; payload_bytes: number | null; cwd: string | null;
      prev_hash: string; hash: string; payload_tier?: string | null;
    }>;
    // ADR-037: a row whose payload moved to a cold segment keeps its skeleton. Without a cold reader it is checked by linkage
    // alone (its segment is tied to the chain by the PayloadsTiered receipt, ledger-tier.ts); with one, it is fully re-hashed.
    let offloaded = 0;
    let absentOffloaded = 0;
    let prev = GENESIS_HASH;
    let unverifiable = 0;
    const key = this.key;
    // Hash scheme is decided by POSITION, never by the editable hash_scheme column: the first verifiable row
    // before any receipt fixes the chain's mode (v1 = legacy chain, v2 = born v2); after the first
    // HashSchemeUpgraded receipt of a v1 chain every row must verify as v2 (no downgrade by relabelling).
    let mode: "unknown" | "v1" | "v2" = "unknown";
    let upgraded = false;
    // Version skew (a long-running process on older code appending v1 events after another process wrote the first receipt):
    // such a v1 row is accepted only as part of a run that the next HashSchemeUpgraded receipt closes — hashed v1 itself,
    // `legacy_events` = its id - 1, and a digest of every payload_bytes below it, so the run's legacy column is pinned just
    // like the first receipt pins the old chain. A v2 row, or the end of a mismatched receipt, inside an open run breaks it.
    let lateStart: number | null = null;
    let lateLegacy = 0;
    const running = createHash("sha256"); // digest of every (id, payload_bytes) walked so far == legacyPayloadBytesDigest(db, next id)
    for (const r of rows) {
      if (r.prev_hash !== prev) return { ok: false, count: rows.length, brokenAtId: r.id, unverifiable };
      const isReceipt = r.event_type === HASH_UPGRADE_EVENT && !upgraded && mode !== "v2";
      let stored = r.payload;
      if (stored === null && r.payload_tier) {
        offloaded++;
        const cold = opts.cold ? opts.cold(r.id) : null;
        if (cold === null) {
          if (opts.cold) absentOffloaded++;
          running.update(`${r.id}:${r.payload_bytes === null ? "null" : r.payload_bytes}\n`);
          prev = r.hash;
          continue;
        }
        stored = cold;
      }
      let plaintext = stored;
      let readable = true;
      if (stored !== null && isSealed(stored)) {
        if (!key) readable = false;
        else {
          try { plaintext = unseal(key, stored, r.session_id); } catch { readable = false; }
        }
      }
      if (!readable) {
        // Cannot recompute the hash: unverifiable rather than reported as tampered.
        unverifiable++;
        running.update(`${r.id}:${r.payload_bytes === null ? "null" : r.payload_bytes}\n`);
        prev = r.hash;
        if (isReceipt) upgraded = true;
        else if ((upgraded || mode === "v2") && r.event_type === HASH_UPGRADE_EVENT) lateStart = null; // a sealed late receipt cannot be read: counted unverifiable above
        continue;
      }
      const who = { agent: r.agent, sessionId: r.session_id, eventType: r.event_type, toolName: r.tool_name, cwd: r.cwd };
      const v1 = (): boolean => eventHash(prev, r.ts, who, plaintext) === r.hash;
      const v2 = (): boolean => eventHash(prev, r.ts, who, plaintext, r.payload_bytes) === r.hash;
      let good: boolean;
      if (upgraded || mode === "v2") {
        if (v2()) {
          if (lateStart !== null) return { ok: false, count: rows.length, brokenAtId: lateStart, unverifiable, lateLegacy };
          good = true;
        } else if (r.event_type === HASH_UPGRADE_EVENT && lateStart !== null && v1()) {
          let want: unknown;
          try { want = JSON.parse(plaintext ?? "null") as { legacy_events?: unknown; legacy_payload_bytes_sha256?: unknown } | null; } catch { want = undefined; }
          const w = (want ?? {}) as { legacy_events?: unknown; legacy_payload_bytes_sha256?: unknown };
          good = w.legacy_events === r.id - 1 && w.legacy_payload_bytes_sha256 === running.copy().digest("hex");
          if (good) lateStart = null; else return { ok: false, count: rows.length, brokenAtId: r.id, unverifiable, lateLegacy };
        } else if (r.event_type !== HASH_UPGRADE_EVENT && v1()) {
          good = true;
          lateStart ??= r.id;
          lateLegacy++;
        } else good = false;
      }
      else if (mode === "v1") good = v1();
      else if (v2()) { mode = "v2"; good = true; }
      else if (v1()) { mode = "v1"; good = true; }
      else good = false;
      if (!good) return { ok: false, count: rows.length, brokenAtId: r.id, unverifiable };
      if (isReceipt) {
        // The legacy column values the v1 hash never covered are pinned by the receipt.
        let want: unknown;
        try { want = (JSON.parse(plaintext ?? "null") as { legacy_payload_bytes_sha256?: unknown } | null)?.legacy_payload_bytes_sha256; } catch { want = undefined; }
        if (want !== legacyPayloadBytesDigest(this.db, r.id)) return { ok: false, count: rows.length, brokenAtId: r.id, unverifiable };
        mode = "v1";
        upgraded = true;
      }
      running.update(`${r.id}:${r.payload_bytes === null ? "null" : r.payload_bytes}\n`);
      prev = r.hash;
    }
    return {
      ok: unverifiable === 0 && absentOffloaded === 0, count: rows.length, brokenAtId: null, unverifiable,
      ...(lateLegacy ? { lateLegacy } : {}), ...(offloaded ? { offloaded } : {}), ...(absentOffloaded ? { absentOffloaded } : {}),
    };
  }

  private read(rows: Array<Record<string, unknown>>): LedgerEvent[] {
    const events = mapRows(rows, this.key);
    return this.hydrate ? this.hydrate(events) : events;
  }

  /** Events from `ts` on (ISO string), oldest first: a bounded read for windowed reports instead of `scanAll()`. */
  eventsSince(ts: string): LedgerEvent[] {
    return this.read(this.db.prepare("SELECT * FROM events WHERE ts >= ? ORDER BY id ASC").all(ts) as Array<Record<string, unknown>>);
  }

  recent(limit = 20, filter: { sessionId?: string; toolName?: string; agent?: string } = {}): LedgerEvent[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.sessionId) { where.push("session_id = ?"); args.push(filter.sessionId); }
    if (filter.toolName) { where.push("tool_name = ?"); args.push(filter.toolName); }
    if (filter.agent) { where.push("agent = ?"); args.push(filter.agent); }
    const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`;
    return this.read(this.db.prepare(sql).all(...args, String(limit)) as Array<Record<string, unknown>>);
  }

  /**
   * The newest `ModeChanged` receipt (mode.ts), or null. The type is a literal on purpose: SQLite uses the partial
   * index `idx_events_mode_changed` only for this exact predicate, and the gate asks this on its way to a wide grant.
   */
  lastModeChange(): LedgerEvent | null {
    return this.read(this.db.prepare("SELECT * FROM events WHERE event_type = 'ModeChanged' ORDER BY id DESC LIMIT 1").all() as Array<Record<string, unknown>>)[0] ?? null;
  }

  /**
   * Events of one type written after `afterId`, oldest first. The id is the
   * rowid, so this reads only the new tail — what a poll loop needs. Measured
   * 26.09: an approval poll that re-read the whole ledger took 331 ms a pass
   * on 53,609 events, every 700 ms while an approval waited.
   */
  ofTypeAfter(eventType: string, afterId: number): LedgerEvent[] {
    return this.read(this.db.prepare("SELECT * FROM events WHERE id > ? AND event_type = ? ORDER BY id ASC").all(afterId, eventType) as Array<Record<string, unknown>>);
  }

  /** Events of several types written after `afterId`, oldest first, in ONE pass over the table (`why` used one pass per type). */
  ofTypesAfter(eventTypes: string[], afterId: number): LedgerEvent[] {
    if (!eventTypes.length) return [];
    const marks = eventTypes.map(() => "?").join(", ");
    return this.read(this.db.prepare(`SELECT * FROM events WHERE id > ? AND event_type IN (${marks}) ORDER BY id ASC`).all(afterId, ...eventTypes) as Array<Record<string, unknown>>);
  }

  /**
   * Note-group status events, oldest first, payloads opened through the same
   * decrypting path as every other reader. The type is a literal on purpose: SQLite
   * uses a partial index only when the query's predicate is that exact text, a bound
   * parameter would scan the table (measured on 60k events, scripts: scan-probe).
   */
  noteStatusEvents(): LedgerEvent[] {
    return this.read(this.db.prepare("SELECT * FROM events WHERE event_type = 'NoteGroupStatus' ORDER BY id ASC").all() as Array<Record<string, unknown>>);
  }

  /**
   * `BriefRemoved` events written after `afterId`, oldest first (literal type: the partial index serves it, so the
   * SessionStart briefing check does not walk the ledger).
   */
  briefRemovedAfter(afterId: number): LedgerEvent[] {
    return this.read(this.db.prepare("SELECT * FROM events WHERE id > ? AND event_type = 'BriefRemoved' ORDER BY id ASC").all(afterId) as Array<Record<string, unknown>>);
  }

  /** The newest event id, or 0 for an empty ledger. */
  lastId(): number {
    return (this.db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM events").get() as { n: number }).n;
  }

  /**
   * Every event, oldest first — the input to analysis.
   *
   * Reads the whole ledger into memory on purpose: at roughly a kilobyte per
   * event (truncation keeps it there) a year of heavy use is tens of megabytes,
   * and a streaming cursor would buy nothing but complexity. Revisit when a
   * real ledger says otherwise, not before.
   */
  scanAll(): LedgerEvent[] {
    return this.read(this.db.prepare("SELECT * FROM events ORDER BY id ASC").all() as Array<Record<string, unknown>>);
  }

  /** Only writes that can invalidate event-backed provenance, oldest first. */
  writeEvents(): LedgerEvent[] {
    return this.read(this.db.prepare(
      `SELECT * FROM events
       WHERE event_type = 'PostToolUse'
         AND tool_name IN ('Write', 'Edit', 'MultiEdit', 'NotebookEdit')
       ORDER BY id ASC`,
    ).all() as Array<Record<string, unknown>>);
  }

  /**
   * `writeTimeline(writeEvents())` restricted to `ts` and later, without moving
   * every payload into JavaScript: SQLite reads the file path out of each write
   * (the rule of `fingerprint()` for the four write tools: `file_path`, else
   * `notebook_path`, a non-empty string) and only the rows it cannot parse
   * itself (encrypted, empty or malformed payloads) come through `getMany`.
   * A write older than the oldest point anything is current as of can never
   * make it stale, so a caller that knows that point reads only the recent ones.
   */
  writeTargetsSince(ts: string): Write[] {
    const rows = this.db.prepare(
      `SELECT id, ts, json_valid(payload) AS ok,
         CASE WHEN json_valid(payload) THEN COALESCE(
           CASE WHEN json_type(payload, '$.tool_input.file_path') = 'text' AND json_extract(payload, '$.tool_input.file_path') <> ''
                THEN json_extract(payload, '$.tool_input.file_path') END,
           CASE WHEN json_type(payload, '$.tool_input.notebook_path') = 'text' AND json_extract(payload, '$.tool_input.notebook_path') <> ''
                THEN json_extract(payload, '$.tool_input.notebook_path') END) END AS target
       FROM events
       WHERE event_type = 'PostToolUse'
         AND tool_name IN ('Write', 'Edit', 'MultiEdit', 'NotebookEdit')
         AND ts >= ?
       ORDER BY id ASC`,
    ).all(ts) as Array<{ id: number; ts: string; ok: number | null; target: string | null }>;
    const out: Write[] = [];
    for (const r of rows) if (r.ok === 1 && r.target) out.push({ ts: r.ts, id: r.id, target: r.target });
    const unparsed = rows.filter((r) => r.ok !== 1).map((r) => r.id);
    if (unparsed.length) out.push(...writeTimeline(this.getMany(unparsed)));
    return unparsed.length ? out.sort((x, y) => x.id - y.id) : out;
  }

  /** Resolve a bounded receipt set without reading unrelated ledger rows. */
  getMany(ids: number[]): LedgerEvent[] {
    const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (!unique.length) return [];
    const rows: Array<Record<string, unknown>> = [];
    for (let start = 0; start < unique.length; start += 500) {
      const chunk = unique.slice(start, start + 500);
      const marks = chunk.map(() => "?").join(", ");
      rows.push(...this.db.prepare(`SELECT * FROM events WHERE id IN (${marks})`)
        .all(...chunk) as Array<Record<string, unknown>>);
    }
    rows.sort((a, b) => Number(a.id) - Number(b.id));
    return this.read(rows);
  }

  stats(): { total: number; byTool: Array<{ tool: string; n: number }>; byAgent: Array<{ agent: string; n: number }>; byDay: Array<{ day: string; n: number }> } {
    const total = (this.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const byTool = this.db
      .prepare("SELECT tool_name AS tool, COUNT(*) AS n FROM events WHERE tool_name IS NOT NULL GROUP BY tool_name ORDER BY n DESC LIMIT 15")
      .all() as Array<{ tool: string; n: number }>;
    const byAgent = this.db
      .prepare("SELECT agent, COUNT(*) AS n FROM events GROUP BY agent ORDER BY n DESC")
      .all() as Array<{ agent: string; n: number }>;
    const byDay = this.db
      .prepare("SELECT substr(ts, 1, 10) AS day, COUNT(*) AS n FROM events GROUP BY day ORDER BY day DESC LIMIT 14")
      .all() as Array<{ day: string; n: number }>;
    return { total, byTool, byAgent, byDay };
  }

  /**
   * The four counters a policy `when` clause (2.21) can compare against a
   * threshold. Read-only, computed fresh on every call — no caching, because
   * a budget rule exists to see the current figure, not a stale one.
   */
  /**
   * S-399: `counters()` and a reservation in ONE write transaction, for a gate whose policy has a counter
   * rule. Counting completed calls alone was a check-then-act race — every call of a parallel batch saw
   * the same count (measured: room for 2 more calls, 6 concurrent gates allowed all 6). BEGIN IMMEDIATE
   * serialises the gates; each sees the reservations before it. A call counts as max(completed calls,
   * reservations − releases), so a session where every call went through the gate is counted exactly and
   * no count is ever lower than before. The gate releases a reservation it did not allow (CallUncounted);
   * a gate that dies holding one leaves it counted — the safe direction.
   */
  reserveCall(sessionId: string, cwd: string | null, now: Date = new Date()): { counters: Counters; reservation: number } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const base = this.counters(sessionId, cwd, now);
      const day = now.toISOString().slice(0, 10);
      const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
      const n = (sql: string, ...args: string[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;
      const session = n("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event_type = 'CallCounted'", sessionId)
        - n("SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event_type = 'CallUncounted'", sessionId);
      const today = n("SELECT COUNT(*) AS n FROM events WHERE event_type = 'CallCounted' AND ts >= ? AND ts < ?", day, next)
        - n("SELECT COUNT(*) AS n FROM events WHERE event_type = 'CallUncounted' AND ts >= ? AND ts < ?", day, next);
      const e: EventInput = { agent: "opengate", sessionId, eventType: "CallCounted", toolName: null, cwd: null, payload: {} };
      const payload = truncatePayload(e.payload);
      const stored = this.sealForStorage(payload, e.sessionId);
      const event = this.insertLocked(e, { ts: now.toISOString(), payload, payloadBytes: payloadSize(e.payload), stored });
      this.db.exec("COMMIT");
      return {
        counters: { ...base, callsThisSession: Math.max(base.callsThisSession, session), callsToday: Math.max(base.callsToday, today) },
        reservation: event.id,
      };
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  /**
   * Decide and append in ONE write transaction, for a decision that needs more than a count: `allow` is handed a reader
   * of this same connection (payloads opened through the usual decrypting path, so it works on a sealed ledger) and
   * `event` is appended only when it returns `{ ok: true }`. Nothing another process writes can land between the read and
   * the append. `allow` must be synchronous and must not write. Refused without writing when the newest event is more
   * than `maxAheadMs` ahead of `now` (a clock set back would reopen a window that was already spent). Used by the model
   * layer's money budget (src/models/budget.ts); this file knows nothing about models.
   */
  appendIf<W>(q: { event: EventInput; now?: Date; maxAheadMs?: number; allow: (read: { ofTypeSince: (eventType: string, sinceIso: string) => LedgerEvent[] }) => { ok: true } | { ok: false; why: W } }):
    { ok: true; event: LedgerEvent } | { ok: false; why: W | "clock" } {
    const now = q.now ?? new Date();
    const payload = truncatePayload(q.event.payload);
    const stored = this.sealForStorage(payload, q.event.sessionId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const last = this.db.prepare("SELECT MAX(ts) AS ts FROM events").get() as { ts: string | null } | undefined;
      const ahead = last?.ts ? Date.parse(last.ts) - now.getTime() : 0;
      if (q.maxAheadMs !== undefined && ahead > q.maxAheadMs) { this.db.exec("ROLLBACK"); return { ok: false, why: "clock" }; }
      const verdict = q.allow({
        ofTypeSince: (eventType, sinceIso) => mapRows(this.db.prepare("SELECT * FROM events WHERE event_type = ? AND ts >= ? ORDER BY id ASC").all(eventType, sinceIso) as Array<Record<string, unknown>>, this.key),
      });
      if (!verdict.ok) { this.db.exec("ROLLBACK"); return { ok: false, why: verdict.why }; }
      const event = this.insertLocked(q.event, { ts: now.toISOString(), payload, payloadBytes: payloadSize(q.event.payload), stored });
      this.db.exec("COMMIT");
      return { ok: true, event };
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  /**
   * Count and append in ONE write transaction (the `reserveCall` pattern, generic): `event` is appended only while
   * (events of type `count` − events of type `release`) in [since, until) is below `cap`. Two processes racing for the
   * last slot cannot both get it. Counting is by event type and time only, so it works on a sealed ledger too.
   * Refused without writing when the cap is reached, or when the newest event is more than `maxAheadMs` ahead of `now`
   * (a clock set back would reopen a window that was already spent). Used by the model layer's per-day call budget
   * (src/models/budget.ts); this file knows nothing about models.
   */
  reserveUnder(q: { event: EventInput; count: string; release: string; since: string; until: string; cap: number; now?: Date; maxAheadMs?: number }):
    { ok: true; event: LedgerEvent; used: number } | { ok: false; why: "cap" | "clock"; used: number } {
    const now = q.now ?? new Date();
    const payload = truncatePayload(q.event.payload);
    const stored = this.sealForStorage(payload, q.event.sessionId);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const n = (type: string): number => (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE event_type = ? AND ts >= ? AND ts < ?").get(type, q.since, q.until) as { n: number }).n;
      const used = Math.max(0, n(q.count) - n(q.release));
      const last = this.db.prepare("SELECT MAX(ts) AS ts FROM events").get() as { ts: string | null } | undefined;
      const ahead = last?.ts ? Date.parse(last.ts) - now.getTime() : 0;
      const why = q.maxAheadMs !== undefined && ahead > q.maxAheadMs ? "clock" as const : !(used < q.cap) ? "cap" as const : null;
      if (why) { this.db.exec("ROLLBACK"); return { ok: false, why, used }; }
      const event = this.insertLocked(q.event, { ts: now.toISOString(), payload, payloadBytes: payloadSize(q.event.payload), stored });
      this.db.exec("COMMIT");
      return { ok: true, event, used: used + 1 };
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  /**
   * S-044: re-seal every sealed payload under `next` (key rotation). The hash chain covers the PLAIN
   * payload (eventHash), so re-sealing leaves every hash as it was — ADR-003 is untouched. All or
   * nothing, in one write transaction: if any sealed payload does not open with the current key, nothing
   * is written (a half-rotated ledger would be readable by neither key). `apply: false` is a dry run that
   * opens everything and reports, then rolls back. Plain (never-sealed) payloads are counted, not touched.
   */
  rekey(next: Buffer, opts: { apply: boolean }): { resealed: number; plain: number; unreadable: number } {
    const current = this.key;
    if (!current) throw new KeyError("the current OPENGATE_KEY is not set or not usable — nothing sealed can be re-sealed without it");
    // ADR-037: sealed payloads that moved to cold segments are not re-sealed by this pass; rotating the key would strand them.
    const tiered = (this.db.prepare("SELECT 1 FROM pragma_table_info('events') WHERE name = 'payload_tier'").get() !== undefined)
      && this.db.prepare("SELECT 1 FROM events WHERE payload_tier IS NOT NULL LIMIT 1").get() !== undefined;
    if (tiered) throw new Error("this ledger has payloads in cold segments (maintain --tier); re-keying them is not supported yet — nothing was changed");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT id, session_id, payload FROM events WHERE payload LIKE 'enc:v1:%' ORDER BY id").all() as Array<{ id: number; session_id: string; payload: string }>;
      const plain = (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload IS NOT NULL AND payload NOT LIKE 'enc:v1:%'").get() as { n: number }).n;
      const resealed: Array<[string, number]> = [];
      let unreadable = 0;
      for (const r of rows) {
        let text: string;
        try { text = unseal(current, r.payload, r.session_id); } catch { unreadable++; continue; }
        resealed.push([seal(next, text, r.session_id), r.id]);
      }
      if (!opts.apply || unreadable > 0) {
        this.db.exec("ROLLBACK");
        return { resealed: resealed.length, plain, unreadable };
      }
      const update = this.db.prepare("UPDATE events SET payload = ? WHERE id = ?");
      for (const [payload, id] of resealed) update.run(payload, id);
      this.db.exec("COMMIT");
      return { resealed: resealed.length, plain, unreadable };
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw err;
    }
  }

  counters(sessionId: string, cwd: string | null, now: Date = new Date()): Counters {
    const day = now.toISOString().slice(0, 10); // UTC day, "YYYY-MM-DD"
    // A half-open ts range, not substr(ts, 1, 10) = day: the range can use
    // idx_events_ts, the substr scanned every row (ISO timestamps sort as text).
    const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);

    const callsThisSession = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND event_type IN ${TOOL_RESULT_SQL}`).get(sessionId) as { n: number }
    ).n;

    const callsToday = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM events WHERE event_type IN ${TOOL_RESULT_SQL} AND ts >= ? AND ts < ?`).get(day, next) as { n: number }
    ).n;

    const eventsThisScopeToday = (
      cwd === null
        ? this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE cwd IS NULL AND ts >= ? AND ts < ?").get(day, next)
        : this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE cwd = ? AND ts >= ? AND ts < ?").get(cwd, day, next)
    ) as { n: number };

    // Distill events, opened the same honest way `recent()`/`scanAll()` do —
    // a sealed payload we cannot open contributes nothing, never a guess.
    const distillRows = this.db
      .prepare("SELECT payload, session_id FROM events WHERE event_type = 'distill' AND ts >= ? AND ts < ?")
      .all(day, next) as Array<{ payload: string | null; session_id: string }>;
    let spendUsdToday = 0;
    let spendUsdTodayKnown = false;
    const key = this.key;
    for (const row of distillRows) {
      const { payload } = openPayload(row.payload, row.session_id, key);
      if (payload === null) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      const cost = (parsed as { cost_usd?: unknown } | null)?.cost_usd;
      if (typeof cost === "number" && Number.isFinite(cost)) {
        spendUsdToday += cost;
        spendUsdTodayKnown = true;
      }
    }

    return { callsThisSession, callsToday, spendUsdToday, spendUsdTodayKnown, eventsThisScopeToday: eventsThisScopeToday.n };
  }

  /** Agent names with a tool result today (UTC), for `budget show`. */
  agentsActiveToday(now: Date = new Date()): string[] {
    const day = now.toISOString().slice(0, 10);
    const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
    return (this.db.prepare(`SELECT DISTINCT agent FROM events WHERE event_type IN ${TOOL_RESULT_SQL} AND ts >= ? AND ts < ? ORDER BY agent`).all(day, next) as Array<{ agent: string }>).map((r) => r.agent).filter((a) => a !== "opengate");
  }

  /**
   * What one agent (the ledger's `agent` name) has done today (UTC) and in one session (ADR-038). Calls are tool
   * results, like `counters`. Cost and tokens are only what the harness reported: each `AgentUsage` receipt (written
   * by the recorder when a hook payload carried a figure) is summed, and `*Known` says whether any receipt existed,
   * so "reported nothing" is never shown as a measured 0. Read-only.
   */
  agentUsage(agent: string, sessionId: string, now: Date = new Date()): AgentUsage {
    const day = now.toISOString().slice(0, 10);
    const next = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
    const n = (sql: string, ...args: string[]): number => (this.db.prepare(sql).get(...args) as { n: number }).n;
    const callsToday = n(`SELECT COUNT(*) AS n FROM events WHERE agent = ? AND event_type IN ${TOOL_RESULT_SQL} AND ts >= ? AND ts < ?`, agent, day, next);
    const callsThisSession = n(`SELECT COUNT(*) AS n FROM events WHERE agent = ? AND session_id = ? AND event_type IN ${TOOL_RESULT_SQL}`, agent, sessionId);
    const rows = this.db.prepare("SELECT payload, session_id FROM events WHERE agent = ? AND event_type = 'AgentUsage' AND ts >= ? AND ts < ?").all(agent, day, next) as Array<{ payload: string | null; session_id: string }>;
    const out: AgentUsage = { callsToday, callsThisSession, usdToday: 0, usdKnown: false, tokensToday: 0, tokensKnown: false };
    for (const row of rows) {
      const { payload } = openPayload(row.payload, row.session_id, this.key);
      if (payload === null) continue;
      let p: { costUsd?: unknown; tokens?: unknown } | null;
      try { p = JSON.parse(payload) as { costUsd?: unknown; tokens?: unknown } | null; } catch { continue; }
      if (typeof p?.costUsd === "number" && Number.isFinite(p.costUsd) && p.costUsd >= 0) { out.usdToday += p.costUsd; out.usdKnown = true; }
      if (typeof p?.tokens === "number" && Number.isFinite(p.tokens) && p.tokens >= 0) { out.tokensToday += p.tokens; out.tokensKnown = true; }
    }
    return out;
  }

  close(): void {
    this.db.close();
  }
}

/** One agent's usage (Ledger.agentUsage, ADR-038). */
export type AgentUsage = { callsToday: number; callsThisSession: number; usdToday: number; usdKnown: boolean; tokensToday: number; tokensKnown: boolean };
