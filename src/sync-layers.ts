/**
 * Sync S3 — the policy and ledger layers (plan §5.7, §5.8; decisions D5, D6).
 *
 * The engine (sync-engine.ts) owns records, sequence numbers and the commit
 * protocol; this module only says WHAT a layer seals and HOW a received record
 * lands. Settings live in `sync.json` beside the hubs, never in the policy
 * file (a project policy must not be able to switch a layer on):
 *
 *   "policy": "local"            this device neither applies nor publishes policy (default: synced)
 *   "layers": { "ledger": true } ship this device's raw events (default: off)
 *
 * Policy (D6, accepted risk T-25.4): a local edit of the home policy file
 * becomes one `PolicyChanged` op — content hash, base hash, origin time, the
 * projection (sync-policy.ts) and the change as its sender saw it. Receivers
 * recompute the change against what THEY had, so a sender cannot label a
 * loosening as a tightening. Conflicts: the last op by (origin time, device
 * fingerprint) wins on every device (§6); a local edit is stamped no earlier
 * than 1 ms after the op it was made on top of, so a skewed clock cannot keep
 * an honest later edit from winning. A file that fails the gate's reading
 * rules is never written; the replaced file is kept; the write is atomic.
 * A loosening leaves a receipt, is named at the next session start on every
 * device (`policyNotice`), goes to Telegram when the approver chat is
 * configured, and `opengate gate replay --policy synced` shows its effect on
 * this device's own calls.
 *
 * Ledger (opt-in): originated events — not the ones another device or bundle
 * sent, not sync's own receipts — redacted, batched, gzipped inside the
 * encrypted record (sync-record.ts). Imported events are FOREIGN: they land in
 * `sync_foreign_events`, outside the hash chain, which attests only to what
 * happened on this machine; one `SyncLedgerImported` receipt per record (with
 * a digest of the batch) is what the chain records. The layer starts when it
 * is switched on: history is not backfilled.
 */
import { readHalt, writeHalt, type HaltState } from "./halt.ts";
import { observePolicy } from "./policy-timeline.ts";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { telegramEnv } from "./approver-telegram.ts";
import { seal } from "./crypto.ts";
import type { Ledger } from "./ledger.ts";
import { loadPolicyFile, policyPath, type Policy } from "./policy.ts";
import { redact, redactValue } from "./redact.ts";
import { SyncApplyError, wireEvent, type SyncEvent } from "./sync-ops.ts";
import {
  EMPTY_PROJECTION, backupPolicy, changeSummary, loadSnapshot, mergeLocal, policyChanges, projectionHash,
  projectionOfText, projectionProblem, readLocalPolicy, saveSnapshot, snapshotPath, writeFileAtomic, type PolicyChanges, type PolicyProjection,
} from "./sync-policy.ts";
import { FOREIGN_TABLE, batchDigest, storedItem } from "./sync-foreign.ts";
import type { SyncLayer } from "./sync-record.ts";
import { readSyncSettings, readSyncState, settingsPath, writeSyncState, type SyncState } from "./sync-state.ts";
import { botApi } from "./telegram-chat.ts";

// --- settings and state ------------------------------------------------------------

export type LayerSettings = { policy: "synced" | "local"; ledger: boolean };

/** Read from `sync.json`. Anything but an absent or "synced" policy value counts as "local": a typo fails toward not applying. */
export function readLayerSettings(home: string): LayerSettings {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(readFileSync(settingsPath(home), "utf8")) as Record<string, unknown>; } catch { /* readSyncSettings reports a broken file */ }
  const layers = raw.layers && typeof raw.layers === "object" ? raw.layers as Record<string, unknown> : {};
  return { policy: raw.policy === undefined || raw.policy === "synced" ? "synced" : "local", ledger: layers.ledger === true };
}

export type PolicyHead = { at: string; device: string; hash: string };
/** `hash`: the projection last published or applied here. `head`: the winning op so far. */
export type PolicyLayerState = { hash: string; head: PolicyHead | null };
/** `cursor`: the last local event id considered for the ledger layer. */
export type LedgerLayerState = { cursor: number };
/** `halt`: the newest kill-switch state this device published or applied (halt.ts) — what a local change is compared against. */
export type HaltLayerState = { id: string; at: string; device: string };
export type LayerState = { policy?: PolicyLayerState; ledger?: LedgerLayerState; halt?: HaltLayerState };

export type Notify = (text: string) => Promise<void>;
/** `notify`: absent = the Telegram approver chat when configured, null = never send. */
export type LayerDeps = { notify?: Notify | null; now?: () => Date };

/** The engine's problem shape (SyncProblem); layers report only "invalid" and "refused". */
type Problem = { hub: string; device?: string; seq?: number; kind: string; detail: string };

/** What the engine seals: the same commit protocol as a brain record. */
export type PlannedRecord = {
  layer: SyncLayer;
  body: { ops: unknown[]; events: unknown[] };
  opTypes: string[];
  events: number;
  /** Applied to the state in the same atomic write that spends the seq. */
  commit: (state: SyncState) => void;
  /** After the record is queued. */
  sealed?: (seq: number) => void;
};

export type LayerContext = { home: string; ledger: Ledger; problems: Problem[]; deps?: LayerDeps };

const nowOf = (deps?: LayerDeps): Date => deps?.now?.() ?? new Date();

function receiptOnce(ledger: Ledger, sourceUuid: string, eventType: string, payload: unknown): number | null {
  if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(sourceUuid)) return null;
  return ledger.append({ agent: "opengate", sessionId: "sync", eventType, payload: redactValue(payload) }, { sourceUuid }).id;
}

function reportOnce(problems: Problem[], problem: Problem): void {
  if (!problems.some((p) => p.detail === problem.detail)) problems.push(problem);
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isIso = (value: unknown): value is string => typeof value === "string" && ISO.test(value) && new Date(Date.parse(value)).toISOString() === value;
const HEX64 = /^[a-f0-9]{64}$/;
/** §6 order: origin time, then device fingerprint. */
const wins = (x: { at: string; device: string }, y: { at: string; device: string } | null): boolean => !y || x.at > y.at || (x.at === y.at && x.device > y.device);

// --- policy: sealing ------------------------------------------------------------------

export type PolicyChangedOp = { type: "PolicyChanged"; hash: string; base: string | null; at: string; policy: PolicyProjection; changes: PolicyChanges };

function publishPlan(ctx: LayerContext, device: string, projection: PolicyProjection, base: string | null, before: PolicyProjection, at: string): PlannedRecord {
  const hash = projectionHash(projection);
  const changes = policyChanges(before, projection);
  // Snapshots first: content-addressed, so a seal that never happens leaves only a harmless file.
  const beforeHash = saveSnapshot(ctx.home, before);
  saveSnapshot(ctx.home, projection);
  const op: PolicyChangedOp = { type: "PolicyChanged", hash, base, at, policy: projection, changes };
  return {
    layer: "policy", body: { ops: [op], events: [] }, opTypes: ["PolicyChanged"], events: 0,
    commit: (state) => { state.layers = { ...state.layers, policy: { hash, head: { at, device, hash } } }; },
    sealed: (seq) => {
      receiptOnce(ctx.ledger, `sync:policy:${device}:${seq}`, "PolicyChangePublished", {
        device, name: deviceName(ctx.home), seq, at, hash, before: beforeHash, base, ...changes,
      });
    },
  };
}

function deviceName(home: string): string {
  try { return readSyncSettings(home).deviceName; } catch { return "this device"; }
}

/** A local edit since the last published or applied policy (before the pull). */
function policyEditPlan(ctx: LayerContext, state: SyncState, device: string): PlannedRecord | null {
  if (readLayerSettings(ctx.home).policy !== "synced") return null;
  const mine = state.layers?.policy;
  if (!mine) return null; // a first run decides after the pull
  const local = readLocalPolicy(policyPath(ctx.home));
  if (!local.projection) {
    reportOnce(ctx.problems, { hub: "local", kind: "invalid", detail: "the home policy file does not parse the way the gate reads it; it is not published until it does" });
    return null;
  }
  if (projectionHash(local.projection) === mine.hash) return null;
  const edited = local.exists && local.mtime ? local.mtime : nowOf(ctx.deps);
  const floor = mine.head ? Date.parse(mine.head.at) + 1 : 0;
  const at = new Date(Math.max(edited.getTime(), floor)).toISOString();
  return publishPlan(ctx, device, local.projection, mine.hash, loadSnapshot(ctx.home, mine.hash) ?? EMPTY_PROJECTION, at);
}

/** The first policy run on a device, after the pull: adopt what a peer published, or publish what this device has. */
function policyFirstRunPlan(ctx: LayerContext, state: SyncState, device: string): PlannedRecord | null {
  if (readLayerSettings(ctx.home).policy !== "synced" || state.layers?.policy) return null;
  const local = readLocalPolicy(policyPath(ctx.home));
  if (!local.projection || projectionHash(local.projection) === projectionHash(EMPTY_PROJECTION)) return null;
  return publishPlan(ctx, device, local.projection, null, EMPTY_PROJECTION, (local.mtime ?? nowOf(ctx.deps)).toISOString());
}

// --- halt: sealing -------------------------------------------------------------------------
//
// The kill switch rides the policy layer as a second op type (`HaltChanged`): the same signed, encrypted,
// per-device record chain, no new layer and no new wire format. It is NOT governed by `sync.policy: "local"` —
// a stop that a device can opt out of is not a stop — and `halt.json` is not part of the policy projection.

export type HaltChangedOp = { type: "HaltChanged"; id: string; halted: boolean; at: string; until: string | null; reason: string | null; by: string };

/** A halt or resume made here since the last one published or applied. */
function haltPlan(ctx: LayerContext, state: SyncState, device: string): PlannedRecord | null {
  const local = readHalt(ctx.home);
  if (!local || local === "corrupt") return null; // an unreadable file says nothing a peer should believe
  const head = state.layers?.halt;
  if (head && (head.id === local.id || head.at >= local.at)) return null;
  const op: HaltChangedOp = { type: "HaltChanged", id: local.id, halted: local.halted, at: local.at, until: local.until, reason: local.reason, by: local.by };
  return {
    layer: "policy", body: { ops: [op], events: [] }, opTypes: ["HaltChanged"], events: 0,
    commit: (s) => { s.layers = { ...s.layers, halt: { id: local.id, at: local.at, device } }; },
    sealed: (seq) => {
      receiptOnce(ctx.ledger, `sync:policy:${device}:${seq}`, "HaltPublished", { device, name: deviceName(ctx.home), seq, id: local.id, halted: local.halted, at: local.at, until: local.until, reason: local.reason ? redact(local.reason) : null, by: local.by });
    },
  };
}

// --- ledger: sealing ------------------------------------------------------------------

/** Per record: ≤ 2 MiB of JSON before gzip, ≤ 5,000 events. A record is ≤ 8 MiB on the wire (MAX_BLOB_BYTES). */
export const LEDGER_BATCH_BYTES = 2 * 1024 * 1024;
export const LEDGER_BATCH_EVENTS = 5000;
/** Records per sync run; the rest waits for the next run. */
export const LEDGER_RECORDS_PER_RUN = 20;

/**
 * Originated, not echoed: no row another device or bundle sent (`source_uuid`,
 * `team:*`, `device:*`), and none of sync's own receipts (session "sync") —
 * otherwise every push would ship the receipts of the previous push.
 */
const ORIGINATED = "source_uuid IS NULL AND session_id <> 'sync' AND agent NOT LIKE 'team:%' AND agent NOT LIKE 'device:%'";

/** Redacted wire events after `cursor`, one record's worth. Shared with the measurement script. */
export function ledgerBatch(ledger: Ledger, device: string, cursor: number, opts: { maxBytes?: number; maxEvents?: number; untilId?: number } = {}): { events: SyncEvent[]; last: number; bytes: number } {
  const maxBytes = opts.maxBytes ?? LEDGER_BATCH_BYTES;
  const until = opts.untilId ?? Number.MAX_SAFE_INTEGER;
  const ids = (ledger.database.prepare(`SELECT id FROM events WHERE id > ? AND id <= ? AND ${ORIGINATED} ORDER BY id LIMIT ?`)
    .all(cursor, until, opts.maxEvents ?? LEDGER_BATCH_EVENTS) as Array<{ id: number }>).map((r) => r.id);
  const events: SyncEvent[] = [];
  let bytes = 0;
  let last = cursor;
  for (const event of ledger.getMany(ids)) {
    const wire = wireEvent(event, device);
    const size = Buffer.byteLength(JSON.stringify(wire));
    if (events.length && bytes + size > maxBytes) break;
    events.push(wire);
    bytes += size;
    last = event.id;
  }
  return { events, last, bytes };
}

function ledgerPlan(ctx: LayerContext, state: SyncState, device: string): PlannedRecord | null {
  if (!readLayerSettings(ctx.home).ledger) return null;
  const cursor = state.layers?.ledger?.cursor;
  if (cursor === undefined) return null;
  const batch = ledgerBatch(ctx.ledger, device, cursor);
  if (!batch.events.length) return null;
  return {
    layer: "ledger", body: { ops: [], events: batch.events }, opTypes: [], events: batch.events.length,
    commit: (s) => { s.layers = { ...s.layers, ledger: { cursor: batch.last } }; },
  };
}

// --- the engine's entry points -----------------------------------------------------------

export type LayerPhase = "before-pull" | "after-pull";

/**
 * State-only steps of a phase, then a planner the engine calls until it
 * returns null (at most `max` records). Before the pull: a local policy edit,
 * then ledger batches. After the pull: a device's first policy run.
 */
export function layerPlanner(phase: LayerPhase, ctx: LayerContext): { max: number; next: (state: SyncState, device: string) => PlannedRecord | null } {
  const settings = readLayerSettings(ctx.home);
  const state = readSyncState(ctx.home);
  let dirty = false;
  if (phase === "before-pull") {
    if (settings.ledger && state.layers?.ledger === undefined) { state.layers = { ...state.layers, ledger: { cursor: ctx.ledger.lastId() } }; dirty = true; }
    // Switched off: forget the cursor, so switching it on again starts from then, not from a backlog.
    if (!settings.ledger && state.layers?.ledger !== undefined) { const { ledger: _off, ...rest } = state.layers; state.layers = rest; dirty = true; }
  } else if (settings.policy === "synced" && !state.layers?.policy) {
    const local = readLocalPolicy(policyPath(ctx.home));
    const empty = projectionHash(EMPTY_PROJECTION);
    if (!local.projection) reportOnce(ctx.problems, { hub: "local", kind: "invalid", detail: "the home policy file does not parse the way the gate reads it; the policy layer waits until it does" });
    else if (projectionHash(local.projection) === empty) {
      // Nothing to publish: a missing file is not a policy statement. Adopt whatever a peer publishes next.
      saveSnapshot(ctx.home, EMPTY_PROJECTION);
      state.layers = { ...state.layers, policy: { hash: empty, head: null } };
      dirty = true;
    }
  }
  if (dirty) writeSyncState(ctx.home, state);
  if (phase === "after-pull") return { max: 1, next: (s, device) => policyFirstRunPlan(ctx, s, device) };
  return { max: 2 + LEDGER_RECORDS_PER_RUN, next: (s, device) => policyEditPlan(ctx, s, device) ?? haltPlan(ctx, s, device) ?? ledgerPlan(ctx, s, device) };
}

export type LayerApplyInput = {
  home: string; ledger: Ledger; state: SyncState; layer: SyncLayer; device: string; seq: number; name: string; self: string | null;
  body: { ops: unknown[]; events: unknown[] }; deps?: LayerDeps;
};
/** `refusals`: reported, but the record is consumed — a bad policy must not stop the device's later records. */
export type LayerApplyResult = { applied: number; refusals?: string[] };

export const APPLIED_LAYERS: ReadonlySet<SyncLayer> = new Set(["brain", "policy", "ledger"]);

export async function applyLayerRecord(input: LayerApplyInput): Promise<LayerApplyResult> {
  if (input.layer === "policy") return applyPolicyRecord(input);
  if (input.layer === "ledger") return applyLedgerRecord(input);
  throw new SyncApplyError("refused", `record layer ${input.layer} is not applied here`);
}

// --- policy: applying -------------------------------------------------------------------

/** On a device's first run, its own unpublished file takes part in the order with its edit time. */
function localHead(home: string, state: SyncState, self: string | null): PolicyHead | null {
  if (state.layers?.policy) return state.layers.policy.head;
  const local = readLocalPolicy(policyPath(home));
  if (!local.projection || !local.mtime || self === null) return null;
  const hash = projectionHash(local.projection);
  return hash === projectionHash(EMPTY_PROJECTION) ? null : { at: local.mtime.toISOString(), device: self, hash };
}

export function telegramNotifier(): Notify | null {
  const env = telegramEnv();
  const token = env.token?.trim();
  const chat = env.chat?.trim();
  if (!token || !chat) return null;
  const api = botApi(token, env.apiBase?.trim() || undefined);
  return async (text) => { await api("sendMessage", { chat_id: chat, text: redact(text) }); };
}

async function applyPolicyRecord(input: LayerApplyInput): Promise<LayerApplyResult> {
  const { home, ledger, state, device, seq, name, self, body } = input;
  const refused = (message: string): SyncApplyError => new SyncApplyError("refused", message);
  if (body.events.length) throw refused("a policy record carries no events");
  if (body.ops.length !== 1) throw refused("a policy record carries exactly one op");
  const first = body.ops[0] as { type?: unknown } | null;
  if (first && typeof first === "object" && first.type === "HaltChanged") return applyHaltOp(input, first as Partial<HaltChangedOp>);
  const op = body.ops[0] as Partial<PolicyChangedOp> | null;
  if (!op || typeof op !== "object" || op.type !== "PolicyChanged") throw refused("a policy record carries only a PolicyChanged or HaltChanged op");

  const sourceUuid = `sync:policy:${device}:${seq}`;
  const from = redact(name);
  const prior = ledger.database.prepare("SELECT id, event_type FROM events WHERE source_uuid = ?").get(sourceUuid) as { id: number; event_type: string } | undefined;
  if (prior) {
    // Applied before a crash lost state.json: rebuild the head from the op itself.
    if (prior.event_type === "PolicySyncApplied" && isIso(op.at) && typeof op.hash === "string" && wins({ at: op.at, device }, state.layers?.policy?.head ?? null)) {
      state.layers = { ...state.layers, policy: { hash: op.hash, head: { at: op.at, device, hash: op.hash } } };
    }
    return { applied: 0 };
  }

  // Judged first, whatever the order says: a broken op is named even when it would have lost.
  const problem = !isIso(op.at) ? "origin time is malformed"
    : typeof op.hash !== "string" || !HEX64.test(op.hash) ? "content hash is malformed"
    : op.base !== null && (typeof op.base !== "string" || !HEX64.test(op.base)) ? "base hash is malformed"
    : projectionProblem(op.policy)
      ?? (projectionHash(op.policy as PolicyProjection) !== op.hash ? "the content hash does not match the policy it carries" : null);
  if (problem) {
    receiptOnce(ledger, sourceUuid, "PolicySyncRefused", { from, device, seq, reason: problem });
    return { applied: 0, refusals: [`policy from ${from} refused: ${problem}; the current file stays`] };
  }
  const at = op.at!;
  const hash = op.hash!;
  const policy = op.policy as PolicyProjection;

  if (readLayerSettings(home).policy !== "synced") {
    receiptOnce(ledger, sourceUuid, "PolicySyncIgnored", { from, device, seq, at, hash, reason: 'sync.policy is "local" on this device' });
    return { applied: 0 };
  }
  const head = localHead(home, state, self);
  if (head && !wins({ at, device }, head)) {
    receiptOnce(ledger, sourceUuid, "PolicySyncSuperseded", { from, device, seq, at, hash, winner: head });
    return { applied: 0 };
  }

  const path = policyPath(home);
  const local = readLocalPolicy(path);
  // An unreadable file is what the gate replaces with the built-in default: that is "before".
  const before = local.projection ?? EMPTY_PROJECTION;
  const changes = policyChanges(before, policy);
  const merged = `${JSON.stringify(mergeLocal(policy, local.raw), null, 2)}\n`;
  const check = projectionOfText(merged);
  if (!check || projectionHash(check) !== hash) {
    const reason = "merged with this device's own keys, the policy would not read back as sent";
    receiptOnce(ledger, sourceUuid, "PolicySyncRefused", { from, device, seq, reason });
    return { applied: 0, refusals: [`policy from ${from} refused: ${reason}; the current file stays`] };
  }
  const beforeHash = saveSnapshot(home, before);
  saveSnapshot(home, policy);
  const now = nowOf(input.deps);
  const unchanged = local.projection !== null && projectionHash(local.projection) === hash;
  const backup = unchanged ? null : backupPolicy(path, `${device}-${seq}`, now);
  if (!unchanged) writeFileAtomic(path, merged);
  // Name the writer on the receipt: this file changed because a peer's record was applied (backlog #80).
  if (!unchanged) observePolicy(ledger, home, Date.now(), { via: `sync:${device}:${seq}`, actor: `device:${from}` });
  state.layers = { ...state.layers, policy: { hash, head: { at, device, hash } } };
  const receipt = receiptOnce(ledger, sourceUuid, "PolicySyncApplied", {
    from, device, seq, at, hash, before: beforeHash, backup: backup ? basename(backup) : null, unchanged, ...changes,
  });

  if (changes.loosened.length && receipt !== null) {
    const notify = input.deps?.notify === undefined ? telegramNotifier() : input.deps.notify;
    if (notify) {
      const text = `Golden Gate · policy loosened by ${from}: ${changeSummary(changes.loosened)}. Applied on ${deviceName(home)}${backup ? `; the previous file is kept as ${basename(backup)}` : ""}. What it changes here: opengate gate replay --policy synced`;
      try {
        await notify(redact(text));
        receiptOnce(ledger, `sync:policy-sent:${device}:${seq}`, "PolicyLooseningSent", { receipt, via: "telegram", ok: true });
      } catch (err) {
        receiptOnce(ledger, `sync:policy-sent:${device}:${seq}`, "PolicyLooseningSent", { receipt, via: "telegram", ok: false, error: redact(err instanceof Error ? err.message : String(err)).slice(0, 200) });
      }
    }
  }
  return { applied: unchanged ? 0 : 1 };
}

/** A peer's halt or resume. Last by origin time, then device (the policy layer's order); a broken op is refused whole. */
function applyHaltOp(input: LayerApplyInput, op: Partial<HaltChangedOp>): LayerApplyResult {
  const { home, ledger, state, device, seq, name } = input;
  const from = redact(name);
  const sourceUuid = `sync:policy:${device}:${seq}`;
  if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(sourceUuid)) return { applied: 0 };
  const problem = typeof op.id !== "string" || !/^[a-f0-9]{8}$/.test(op.id) ? "halt id is malformed"
    : typeof op.halted !== "boolean" ? "halted flag is malformed"
    : !isIso(op.at) ? "origin time is malformed"
    : op.until !== null && !isIso(op.until) ? "end time is malformed"
    : op.reason !== null && (typeof op.reason !== "string" || op.reason.length > 300) ? "reason is malformed"
    : typeof op.by !== "string" || op.by.length > 80 ? "actor is malformed" : null;
  if (problem) {
    receiptOnce(ledger, sourceUuid, "HaltSyncRefused", { from, device, seq, reason: problem });
    return { applied: 0, refusals: [`halt from ${from} refused: ${problem}; this device's halt state stays`] };
  }
  const at = op.at!;
  const local = readHalt(home);
  const mine = local && local !== "corrupt" ? { at: local.at, device: local.device ?? "" } : null;
  if (mine && !wins({ at, device }, mine)) {
    receiptOnce(ledger, sourceUuid, "HaltSyncSuperseded", { from, device, seq, id: op.id, at, winner: mine });
    return { applied: 0 };
  }
  const next: HaltState = { v: 1, id: op.id!, halted: op.halted!, at, until: op.until ?? null, reason: op.reason ?? null, by: op.by!, device };
  writeHalt(home, next);
  state.layers = { ...state.layers, halt: { id: next.id, at, device } };
  receiptOnce(ledger, sourceUuid, "HaltSyncApplied", { from, device, seq, id: next.id, halted: next.halted, at, until: next.until, reason: next.reason ? redact(next.reason) : null, by: redact(next.by) });
  return { applied: 1 };
}

// --- ledger: applying --------------------------------------------------------------------

export { FOREIGN_TABLE };

/**
 * Events another device recorded. Not hash-chained here: their integrity is the
 * origin device's signature on the record, and this chain holds one
 * `SyncLedgerImported` receipt per record with a digest of the batch. A payload
 * is sealed under OPENGATE_KEY like `events.payload` (AAD = `aad`).
 */
export function ensureForeignTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${FOREIGN_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device TEXT NOT NULL,
      device_name TEXT NOT NULL,
      origin_id INTEGER NOT NULL,
      record_seq INTEGER NOT NULL,
      ts TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      tool_name TEXT,
      cwd TEXT,
      payload TEXT,
      aad TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      UNIQUE (device, origin_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sync_foreign_ts ON ${FOREIGN_TABLE}(ts);
  `);
}

const FP8 = /^[a-f0-9]{8}$/;

export function applyLedgerRecord(input: LayerApplyInput): LayerApplyResult {
  const { ledger, device, seq, name, body } = input;
  const refused = (message: string): SyncApplyError => new SyncApplyError("refused", message);
  if (body.ops.length) throw refused("a ledger record carries no ops");
  const items = body.events as SyncEvent[];
  for (const item of items) {
    const ref = item?.ref;
    if (!item || typeof item !== "object" || !ref || typeof ref.device !== "string" || !FP8.test(ref.device) || !Number.isSafeInteger(ref.id) || ref.id < 1) throw refused("a ledger event reference is malformed");
    if (ref.device !== device) throw refused(`a record from ${device} may carry only its own events`);
    if (typeof item.ts !== "string" || Number.isNaN(Date.parse(item.ts))) throw refused("a ledger event time is malformed");
    for (const [field, value] of [["agent", item.agent], ["session", item.sessionId], ["type", item.eventType]] as const) if (typeof value !== "string") throw refused(`a ledger event ${field} is malformed`);
    for (const [field, value] of [["tool", item.toolName], ["cwd", item.cwd]] as const) if (value !== null && typeof value !== "string") throw refused(`a ledger event ${field} is malformed`);
  }
  const sourceUuid = `sync:ledger:${device}:${seq}`;
  if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(sourceUuid)) return { applied: 0 };
  if (ledger.keyStatus === "malformed") throw new Error("OPENGATE_KEY is set but malformed — refusing to store another device's events in the clear");
  const key = ledger.key;
  const db = ledger.database;
  ensureForeignTable(db);
  const insert = db.prepare(`INSERT OR IGNORE INTO ${FOREIGN_TABLE}
    (device, device_name, origin_id, record_seq, ts, agent, session_id, event_type, tool_name, cwd, payload, aad, imported_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const importedAt = new Date().toISOString();
  const deviceLabel = redact(name);
  let inserted = 0;
  // The digest covers what this record put in the table, as stored (post-redaction): verify recomputes it from the rows.
  const stored: unknown[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of items) {
      const aad = `sync:ledger:${device}:${item.ref.id}`;
      // Redacted again here: a peer's redaction is never trusted.
      const json = item.payload === undefined ? null : JSON.stringify(redactValue(item.payload));
      const payload = json === null ? null : key ? seal(key, json, aad) : json;
      const info = insert.run(device, deviceLabel, item.ref.id, seq, item.ts, redact(item.agent), redact(item.sessionId), redact(item.eventType),
        item.toolName === null ? null : redact(item.toolName), item.cwd === null ? null : redact(item.cwd), payload, aad, importedAt);
      inserted += Number(info.changes);
      if (Number(info.changes) === 1) {
        stored.push(storedItem({ device, origin_id: item.ref.id, ts: item.ts, agent: redact(item.agent), session_id: redact(item.sessionId), event_type: redact(item.eventType),
          tool_name: item.toolName === null ? null : redact(item.toolName), cwd: item.cwd === null ? null : redact(item.cwd) }, json));
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  const digest = batchDigest(stored);
  receiptOnce(ledger, sourceUuid, "SyncLedgerImported", { device, name: deviceLabel, seq, events: items.length, inserted, digest });
  return { applied: inserted };
}

// --- visibility: session start, replay --------------------------------------------------

type PolicyReceipt = { id: number; ts: string; type: string; body: Record<string, unknown> };

/** Every policy receipt here, newest first — by the source_uuid index, never a scan of the ledger. */
function policyReceipts(ledger: Ledger): PolicyReceipt[] {
  const ids = (ledger.database.prepare("SELECT id FROM events WHERE source_uuid >= 'sync:policy:' AND source_uuid < 'sync:policy;' ORDER BY id DESC")
    .all() as Array<{ id: number }>).map((r) => r.id);
  const out: PolicyReceipt[] = [];
  for (const event of ledger.getMany(ids)) {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(event.payload ?? "{}") as Record<string, unknown>; } catch { continue; }
    out.push({ id: event.id, ts: event.ts, type: event.eventType, body });
  }
  return out.sort((a, b) => b.id - a.id);
}

const LOOSENING_TYPES = new Set(["PolicySyncApplied", "PolicyChangePublished"]);
export const NOTICE_MAX = 3;

/**
 * The loosenings this device has not named yet, as lines for the session-start
 * hook — and marked named, so the next start is quiet. Zero cost without sync:
 * no `sync.json`, no query. Null when there is nothing to say.
 */
export function policyNotice(ledger: Ledger, home: string, sessionId: string): string | null {
  try { readFileSync(settingsPath(home)); } catch { return null; }
  const pending = policyReceipts(ledger).filter((r) => LOOSENING_TYPES.has(r.type)
    && Array.isArray(r.body.loosened) && r.body.loosened.length > 0
    && !ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(`sync:policy-named:${r.id}`));
  if (!pending.length) return null;
  const when = (ts: string): string => ts.slice(5, 16).replace("T", " ");
  const lines = pending.slice(0, NOTICE_MAX).map((r) => {
    const who = r.type === "PolicyChangePublished" ? `on this device (${String(r.body.name ?? "this device")})` : `by ${String(r.body.from ?? "another device")}`;
    return redact(`Policy loosened ${who} ${when(String(r.body.at ?? r.ts))}: ${changeSummary(r.body.loosened as string[])}`);
  });
  if (pending.length > NOTICE_MAX) lines.push(`(+${pending.length - NOTICE_MAX} more policy loosenings)`);
  lines.push("`opengate gate replay --policy synced` shows what the last one changes on this device's calls.");
  for (const r of pending) {
    ledger.append({ agent: "opengate", sessionId: "sync", eventType: "PolicyLooseningNamed", payload: { receipt: r.id, session: redact(sessionId) } }, { sourceUuid: `sync:policy-named:${r.id}` });
  }
  return lines.join("\n");
}

export type SyncedPolicyChange = { receipt: number; from: string; at: string; before: Policy; after: Policy; loosened: string[] };

/**
 * The before/after pair of a synced policy change (the latest, or receipt
 * `id`), as the gate would load each — for `opengate gate replay --policy synced[:id]`.
 */
export function syncedPolicyChange(ledger: Ledger, home: string, id?: number): SyncedPolicyChange | null {
  const receipt = policyReceipts(ledger).find((r) => LOOSENING_TYPES.has(r.type) && r.body.unchanged !== true && (id === undefined || r.id === id));
  if (!receipt) return null;
  const load = (hash: unknown): Policy | null => (typeof hash === "string" && loadSnapshot(home, hash) ? loadPolicyFile(snapshotPath(home, hash)) : null);
  const before = load(receipt.body.before);
  const after = load(receipt.body.hash);
  if (!before || !after) return null;
  const from = receipt.type === "PolicyChangePublished" ? `this device (${String(receipt.body.name ?? "")})` : String(receipt.body.from ?? "another device");
  return { receipt: receipt.id, from, at: String(receipt.body.at ?? receipt.ts), before, after, loosened: Array.isArray(receipt.body.loosened) ? receipt.body.loosened as string[] : [] };
}

/** For `sync status`: what this device does with each layer. */
export function layerStatus(home: string): string {
  const settings = readLayerSettings(home);
  let state: SyncState | null = null;
  try { state = readSyncState(home); } catch { /* status says what it can */ }
  const policy = settings.policy === "local" ? "local (opted out)" : state?.layers?.policy ? `synced (${state.layers.policy.hash.slice(0, 12)})` : "synced (first run pending)";
  const ledger = settings.ledger ? `on (cursor ${state?.layers?.ledger?.cursor ?? "starts next run"})` : "off";
  return `layers   brain on · policy ${policy} · ledger ${ledger}`;
}
