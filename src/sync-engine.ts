import { createPublicKey, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { redact, redactValue } from "./redact.ts";
import { type SyncHub, MAX_BLOB_BYTES, hubFromAddress } from "./sync-hub.ts";
import { applyResumeOps, collectResumeOps } from "./sync-resume.ts";
import { APPLIED_LAYERS, applyLayerRecord, layerPlanner, type LayerDeps, type LayerPhase, type PlannedRecord } from "./sync-layers.ts";
import { SyncApplyError, applyBrainOps, brainStateAfter, collectBrainOps, type BrainOp, type BrainState, type OriginRef, type SyncEvent } from "./sync-ops.ts";
import { type SyncKeyStore, DefaultSyncKeyStore, deviceFp8 } from "./sync-pair.ts";
import { SyncKeyring, applyMembershipRecord, maintainMembership, membersOf, membershipView, cutoffOf, revocationProblems, scanMembership, type MembershipOutcome, type Prefetched, type SealingKey } from "./sync-members.ts";
import { RecordRefused, recordHash, sealRecord, type RefusalReason, type SyncRecord } from "./sync-record.ts";
import { archiveSent, queuePath, queuedRecords, readSent, readSyncSettings, readSyncState, writeQueued, writeSyncState, type PendingRecord, type SyncState } from "./sync-state.ts";
import { loadIdentity, roster } from "./team.ts";

/**
 * `refused`: a genuine record that breaks a sync rule (layer, authorship, a
 * re-pointed ref) — never applied. `unresolved`: a genuine record naming
 * something whose own record has not arrived — retried next run. `conflict`:
 * a sequence number of this device is already held elsewhere with other bytes.
 * `busy`: another sync run holds the home's lock; this one did nothing.
 * `removed` (S2): this device was removed from the group. `revoked` (S2): records
 * of a removed device past its cutoff — refused, never applied.
 */
export type SyncProblemKind = "unreachable" | "forged" | "wrong-epoch" | "replay" | "withheld" | "invalid" | "refused" | "unresolved" | "conflict" | "cycle" | "busy" | "removed" | "revoked";
export type SyncProblem = { hub: string; device?: string; seq?: number; kind: SyncProblemKind; detail: string };
/** `deadlineHit`: the run stopped pulling at `deadline` (S1 session start); the rest is pulled next run.
 * `membership` (S2): what this run did to the group — removals, a new epoch key, shares. */
export type SyncResult = { pushed: number; pulled: number; applied: number; queued: number; problems: SyncProblem[]; deadlineHit?: boolean; membership?: MembershipOutcome };

/**
 * S1 runtime knobs, all optional; omitted = the S0 behaviour (push, pull, no
 * deadline, a receipt every run). `push: false` skips mirror, flush and sealing
 * (session start); `pull: false` skips the pull (the Stop push). `deadline`
 * (epoch ms) stops starting new hub reads and records once passed — a record
 * is applied whole or not at all, so stopping between records is clean.
 * `receipt: "on-change"` drops the SyncRan receipt of a run that moved nothing
 * and met no problem (the agent polls every minute; 1440 empty receipts a day
 * would bury the real ones).
 */
export type SyncRunOptions = { push?: boolean; pull?: boolean; deadline?: number; receipt?: "always" | "on-change" };
type BrainSealOptions = { maxBytes?: number; afterSealed?: (seq: number) => void };

// `key`: genuine, but no epoch key this device holds opens it yet — waited for, not invalid (S2).
const REFUSAL_KIND: Record<RefusalReason, SyncProblemKind> = { malformed: "invalid", signature: "forged", layer: "refused", epoch: "wrong-epoch", chain: "invalid", key: "unresolved" };

const message = (err: unknown): string => redact(err instanceof Error ? err.message : String(err));

// Errors here never echo hub bytes: JSON.parse messages quote the input (30.09 review 3, hub 3).
function parseRecord(blob: Buffer): SyncRecord {
  if (blob.length > MAX_BLOB_BYTES) throw new Error("record is too large");
  let value: SyncRecord;
  try { value = JSON.parse(blob.toString("utf8")) as SyncRecord; } catch { throw new Error("record is not valid JSON"); }
  if (!value || value.v !== 1 || typeof value.device !== "string" || typeof value.sig !== "string") throw new Error("record is malformed");
  return value;
}

function peer(ledger: Ledger, device: string): { key: KeyObject; name: string } | null {
  const matches = roster(ledger).members.filter((member) => member.roles.includes("device") && member.fingerprint.replaceAll(":", "").startsWith(device));
  if (!matches.length) return null;
  if (matches.length !== 1) throw new Error(`ambiguous device fingerprint ${device}`);
  return { key: createPublicKey({ key: Buffer.from(matches[0]!.publicKey, "base64"), format: "der", type: "spki" }), name: matches[0]!.name };
}

function once(ledger: Ledger, sourceUuid: string, eventType: string, payload: unknown): void {
  if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(sourceUuid)) return;
  ledger.append({ agent: "opengate", sessionId: "sync", eventType, payload: redactValue(payload) }, { sourceUuid });
}

async function hubCopy(hub: SyncHub, device: string, seq: number): Promise<Buffer | null> {
  return (await hub.get(device, seq - 1)).find((item) => item.seq === seq)?.blob ?? null;
}

// Per hub and run: a hub added late or long offline catches up over several runs.
const MIRROR_LIMIT = 200;

/**
 * Repair every hub's copy of this device's OWN log (30.09 review 2, finding 2;
 * 30.09 review 3, hubs 1-2). The queue file is gone once any hub took a record,
 * so the sealed bytes live in the local archive (sync/sent) and on the hubs.
 * Missing seqs are {1..ownSeq} minus what the hub lists — a hole below its head
 * counts, and so does a hub that rolled back. Each source blob must parse, match
 * its slot and verify against our own key: archive first, else another hub's
 * copy. Seqs go in ascending order; a seq that cannot be filled blocks the lane
 * so flushQueue never pushes N+1 past it. A hub that lacked anything is
 * reported on THIS device, which is the only one that can repair it.
 */
async function mirrorOwnLog(home: string, ledger: Ledger, hubs: SyncHub[], mine: string, ring: SyncKeyring, ownSeq: number, blocked: Set<string>, problems: SyncProblem[]): Promise<void> {
  if (ownSeq < 1) return;
  // Our own committed seq caps what can exist: a hub claiming more (999) is no source of truth and must never block an honest hub's lane.
  const listed = new Map<SyncHub, Set<number>>();
  for (const hub of hubs) {
    try { listed.set(hub, new Set(await hub.list(mine))); } catch { /* readHeads reports it */ }
  }
  const missingOf = (hub: SyncHub): number[] => Array.from({ length: ownSeq }, (_, i) => i + 1).filter((seq) => !listed.get(hub)!.has(seq));
  const lacking = hubs.filter((hub) => listed.has(hub) && missingOf(hub).length);
  if (!lacking.length) return;
  let member: { key: KeyObject; name: string } | null;
  try { member = peer(ledger, mine); } catch { return; }
  if (!member) return;
  const members = membersOf(readSyncState(home));
  const genuine = (seq: number, blobs: Buffer[]): Buffer | null => {
    for (const blob of blobs) {
      try {
        const record = parseRecord(blob);
        if (record.device !== mine || record.seq !== seq) continue;
        ring.open(record, member.key, { prev: record.prev, layer: record.layer }, members);
        return blob;
      } catch { /* a forged or foreign copy is never mirrored */ }
    }
    return null;
  };
  // Other hubs' copies are read only when the archive cannot supply a seq.
  let copies: Map<number, Buffer[]> | null = null;
  const fromHubs = async (): Promise<Map<number, Buffer[]>> => {
    if (copies) return copies;
    copies = new Map();
    for (const hub of hubs) {
      if (!listed.get(hub)?.size) continue;
      try {
        for (const item of await hub.get(mine, 0)) copies.set(item.seq, [...(copies.get(item.seq) ?? []), item.blob]);
      } catch { /* another hub may hold the same records */ }
    }
    return copies;
  };
  for (const hub of lacking) {
    const lane = `${hub.address}\n${mine}`;
    const missing = missingOf(hub).filter((seq) => !existsSync(queuePath(home, mine, seq)));
    const restored: number[] = [];
    const again: number[] = [];
    let stuck = false;
    for (const seq of missingOf(hub)) {
      if (restored.length >= MIRROR_LIMIT) { stuck = true; break; }
      // A seq still in the local queue is pushed by flushQueue in order; it is not a hole.
      if (existsSync(queuePath(home, mine, seq))) break;
      const archived = readSent(home, mine, seq);
      let blob = archived ? genuine(seq, [archived]) : null;
      if (!blob) blob = genuine(seq, (await fromHubs()).get(seq) ?? []);
      if (!blob) { stuck = true; break; }
      try { await hub.put(mine, seq, blob); } catch { stuck = true; break; }
      restored.push(seq);
      // One receipt per (hub, seq): a hub that swallows puts must not grow the ledger every run (30.09 review 3, hub 3).
      const receipt = `sync:mirrored:${redact(hub.address)}:${mine}:${seq}`;
      if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(receipt)) again.push(seq);
      else once(ledger, receipt, "SyncRecordMirrored", { device: mine, seq, hub: redact(hub.address) });
    }
    if (stuck) blocked.add(lane);
    if (missing.length) {
      const left = missing.filter((seq) => !restored.includes(seq));
      problems.push({ hub: hub.address, device: mine, seq: missing[0], kind: "withheld", detail: `the hub lacks this device's records ${missing.join(", ")}; ${restored.length ? `restored ${restored.join(", ")}` : "restored none"}${left.length ? `; not restored ${left.join(", ")}` : ""}${again.length ? `; the hub accepts records but does not keep them (${again.join(", ")} were mirrored to it before)` : ""}` });
    }
  }
}

/**
 * Push every queued record. `blocked` is shared by the run's two flushes: once
 * a (hub, device) lane fails, later sequences skip that hub — pushing N+1 past
 * a missing or twin N would hand readers a gap or a broken chain.
 */
async function flushQueue(home: string, ledger: Ledger, hubs: SyncHub[], problems: SyncProblem[], blocked: Set<string>): Promise<number> {
  let pushed = 0;
  for (const queued of queuedRecords(home)) {
    const blob = readFileSync(queued.path);
    if (blob.length > MAX_BLOB_BYTES) {
      problems.push({ hub: "local", device: queued.device, seq: queued.seq, kind: "invalid", detail: `queued record is ${blob.length} bytes, larger than the ${MAX_BLOB_BYTES}-byte hub limit; it was not pushed` });
      continue;
    }
    let delivered = false;
    // Which hubs hold it (S1): delivered once one acknowledged; a lagging
    // mirror is refilled later by mirrorOwnLog, which asks each hub via list().
    const acked: string[] = [];
    for (const hub of hubs) {
      const lane = `${hub.address}\n${queued.device}`;
      if (blocked.has(lane)) continue;
      try {
        await hub.put(queued.device, queued.seq, blob);
        delivered = true;
        acked.push(redact(hub.address));
      } catch (err) {
        let held: Buffer | null = null;
        try { held = await hubCopy(hub, queued.device, queued.seq); } catch { /* report the original failure */ }
        if (held?.equals(blob)) { delivered = true; acked.push(redact(hub.address)); continue; }
        blocked.add(lane);
        // "Already exists" with other bytes is not a network blip: the slot is
        // spent, and retrying forever as "unreachable" hid that (29.09 review, finding 4).
        if (held) problems.push({ hub: hub.address, device: queued.device, seq: queued.seq, kind: "conflict", detail: "the hub already holds different bytes at this sequence; this device's sync state is behind its own log (restored from a backup or copied to another machine)" });
        else problems.push({ hub: hub.address, device: queued.device, seq: queued.seq, kind: "unreachable", detail: message(err) });
      }
    }
    if (delivered) {
      // Moved, not deleted: the archive refills a hub that later loses this record (30.09 review 3, hub 1).
      if (archiveSent(home, queued.device, queued.seq, queued.path) === "conflict") problems.push({ hub: "local", device: queued.device, seq: queued.seq, kind: "conflict", detail: "the local archive already holds different bytes at this sequence; the old archive copy was kept" });
      pushed++;
      ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncRecordPushed", payload: { device: queued.device, seq: queued.seq, hubs: acked } });
    }
  }
  return pushed;
}

/** Queue a sealed record whose seq is already committed in state.json, write its receipts, then clear `pending`. Idempotent. */
function finishSealing(home: string, ledger: Ledger, state: SyncState, pending: PendingRecord, problems?: SyncProblem[]): boolean {
  const { device, seq } = pending.record;
  const bytes = Buffer.byteLength(JSON.stringify(pending.record));
  if (bytes > MAX_BLOB_BYTES) {
    problems?.push({ hub: "local", device, seq, kind: "invalid", detail: `sealed record is ${bytes} bytes, larger than the ${MAX_BLOB_BYTES}-byte hub limit; it was not queued` });
    return false;
  }
  writeQueued(home, pending.record);
  pending.opTypes.forEach((type, index) => once(ledger, `sync:op:${device}:${seq}:${index}`, "SyncOpOriginated", { device, seq, index, type }));
  once(ledger, `sync:queued:${device}:${seq}`, "SyncRecordQueued", { device, seq, layer: pending.record.layer, ops: pending.opTypes.length, events: pending.events });
  state.pending = null;
  writeSyncState(home, state);
  return true;
}

/** A run that died after committing a seq finishes queueing those exact bytes before anything else. */
function recoverPending(home: string, ledger: Ledger, problems: SyncProblem[]): boolean {
  const state = readSyncState(home);
  if (!state.pending) return true;
  return finishSealing(home, ledger, state, state.pending, problems);
}

/**
 * Seal one record of any layer (S3: brain, policy, ledger) with the brain
 * record's commit protocol: refuse a seq something already holds, then one
 * atomic state write spends the seq, stores the bytes and applies the
 * planner's `commit`, and only then is the queue file written. S2: sealed with
 * `seal` — the newest epoch key no removed device holds (sync-members chooses it).
 */
function sealPlanned(home: string, ledger: Ledger, seal: SealingKey, ownHead: number | null, problems: SyncProblem[], plan: (state: SyncState, device: string) => PlannedRecord | null, planFirst = false, maxBytes = MAX_BLOB_BYTES): boolean {
  const identity = loadIdentity(home);
  if (!identity) throw new Error("no device identity — run `opengate devices pair` or `join` first");
  const device = deviceFp8(identity);
  const state = readSyncState(home);
  const seq = state.ownSeq + 1;
  // S3 layers plan first: a layer with nothing to seal must not report the conflict again.
  const early = planFirst ? plan(state, device) : null;
  if (planFirst && !early) return false;
  // A seq the queue or a hub already holds was sealed by an earlier copy of
  // this state; sealing it again with other bytes broke the chain for every
  // reader (29.09 review, finding 4, repro r4). Refuse and say so (once per run).
  const holder = existsSync(queuePath(home, device, seq)) ? "the push queue" : ownHead !== null && ownHead >= seq ? `a hub (head ${ownHead})` : null;
  if (holder) {
    if (!problems.some((p) => p.hub === "local" && p.kind === "conflict" && p.seq === seq)) {
      problems.push({ hub: "local", device, seq, kind: "conflict", detail: `${holder} already holds seq ${seq} while sync state is at ${state.ownSeq}; nothing new is sealed so no sequence is reused (restored from a backup or copied to another machine?)` });
    }
    return false;
  }
  const planned = early ?? plan(state, device);
  if (!planned) return false;
  const record = sealRecord({ device, seq, prev: state.ownPrev, epoch: seal.epoch, layer: planned.layer }, planned.body, seal.key, identity.privateKey);
  const bytes = Buffer.byteLength(JSON.stringify(record));
  if (bytes > maxBytes || bytes > MAX_BLOB_BYTES) {
    problems.push({ hub: "local", device, seq, kind: "invalid", detail: `${planned.layer} record would be ${bytes} bytes, larger than the ${Math.min(maxBytes, MAX_BLOB_BYTES)}-byte record limit; it was not sealed` });
    return false;
  }
  const pending: PendingRecord = { record, opTypes: planned.opTypes, events: planned.events };
  state.ownSeq = seq;
  state.ownPrev = recordHash(record);
  planned.commit(state);
  state.pending = pending;
  // The commit point: one atomic rename spends the seq and stores its bytes.
  // The queue file is written only after it, so a crash anywhere leaves either
  // nothing sealed or exactly these bytes to re-queue.
  writeSyncState(home, state);
  if (!finishSealing(home, ledger, state, pending, problems)) return false;
  planned.sealed?.(seq);
  return true;
}

const originKey = (ref: OriginRef): string => `${ref.device}:${ref.id}`;
const brainOpKey = (op: BrainOp): string => {
  if (op.type === "DeviceIntroduced") return `${op.type}:${op.publicKey}`;
  if (op.type === "FactSuperseded") return `${op.type}:${originKey(op.old)}:${originKey(op.by)}`;
  if (op.type === "TaskClosed") return `${op.type}:${originKey(op.task)}:${op.closedAt}`;
  if (op.type === "GoalClosed") return `${op.type}:${originKey(op.goal)}:${op.closedAt}`;
  return `${op.type}:${originKey(op.ref)}`;
};

function brainBatch(input: {
  ledger: Ledger; state: BrainState; device: string; seq: number; prev: string | null; seal: SealingKey;
  privateKey: KeyObject; hardLimit: number; skipped: Set<string>; reported: Set<string>; problems: SyncProblem[];
}): { ops: BrainOp[]; events: SyncEvent[] } | null {
  const collected = collectBrainOps(input.ledger, input.device, input.state);
  if (!collected.ops.length) return null;
  const events = new Map(collected.events.map((event) => [originKey(event.ref), event]));
  const available = {
    facts: new Set(input.state.published.facts),
    tasks: new Set(input.state.published.tasks),
    goals: new Set(input.state.published.goals),
  };
  const selectedOps: BrainOp[] = [];
  const selectedEvents = new Map<string, SyncEvent>();
  let opBytes = 0;
  let eventBytes = 0;
  // AES-GCM ciphertext is base64 in the outer JSON. Stay below this plain-body
  // target in normal batches, then measure the actual sealed bytes before the
  // commit. A single large unit gets an exact trial instead (29.10).
  const headroom = Math.min(64 * 1024, Math.max(64, Math.floor(input.hardLimit / 32)));
  const plainTarget = Math.max(0, Math.floor((input.hardLimit - headroom) * 3 / 4) - 1024);
  const bodyBytes = (ops: number, opSum: number, eventCount: number, eventSum: number): number =>
    Buffer.byteLength('{"ops":[],"events":[]}') + opSum + Math.max(0, ops - 1) + eventSum + Math.max(0, eventCount - 1);
  const has = (kind: "facts" | "tasks" | "goals", ref: OriginRef): boolean => ref.device !== input.device || available[kind].has(ref.id);
  const dependency = (op: BrainOp): string | null => {
    if (op.type === "TaskOpened" && op.goal && !has("goals", op.goal)) return `goal ${originKey(op.goal)}`;
    if (op.type === "FactSuperseded" && !has("facts", op.old)) return `fact ${originKey(op.old)}`;
    if (op.type === "FactSuperseded" && !has("facts", op.by)) return `fact ${originKey(op.by)}`;
    if (op.type === "TaskClosed" && !has("tasks", op.task)) return `task ${originKey(op.task)}`;
    if (op.type === "GoalClosed" && !has("goals", op.goal)) return `goal ${originKey(op.goal)}`;
    return null;
  };
  const markAvailable = (op: BrainOp): void => {
    if (op.type === "FactAdded") available.facts.add(op.ref.id);
    else if (op.type === "TaskOpened") available.tasks.add(op.ref.id);
    else if (op.type === "GoalOpened") available.goals.add(op.ref.id);
  };
  for (const op of collected.ops) {
    const key = brainOpKey(op);
    if (input.skipped.has(key)) continue;
    const missing = dependency(op);
    if (missing) {
      const report = `${key}:dependency`;
      if (!input.reported.has(report)) {
        input.reported.add(report);
        input.problems.push({ hub: "local", device: input.device, kind: "invalid", detail: `brain op ${op.type} was left unpublished because its ${missing} dependency was not publishable` });
      }
      continue;
    }
    const unitEvents: SyncEvent[] = [];
    if (op.type === "FactAdded") {
      let missingEvent: string | null = null;
      for (const citation of op.citations) {
        if (citation.device !== input.device) continue;
        const event = events.get(originKey(citation));
        if (!event) { missingEvent = originKey(citation); break; }
        if (!selectedEvents.has(originKey(citation))) unitEvents.push(event);
      }
      if (missingEvent) {
        if (!input.reported.has(key)) {
          input.reported.add(key);
          input.problems.push({ hub: "local", device: input.device, kind: "invalid", detail: `brain op FactAdded was left unpublished because citation ${missingEvent} was unavailable` });
        }
        continue;
      }
    }
    const oneOpBytes = Buffer.byteLength(JSON.stringify(op));
    const newEventBytes = unitEvents.reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0);
    const candidateBytes = bodyBytes(selectedOps.length + 1, opBytes + oneOpBytes, selectedEvents.size + unitEvents.length, eventBytes + newEventBytes);
    if (selectedOps.length && candidateBytes > plainTarget) break;
    if (!selectedOps.length && candidateBytes > plainTarget) {
      const trial = sealRecord({ device: input.device, seq: input.seq, prev: input.prev, epoch: input.seal.epoch, layer: "brain" }, { ops: [op], events: unitEvents }, input.seal.key, input.privateKey);
      const sealedBytes = Buffer.byteLength(JSON.stringify(trial));
      if (sealedBytes > input.hardLimit) {
        input.skipped.add(key);
        if (!input.reported.has(key)) {
          input.reported.add(key);
          input.problems.push({ hub: "local", device: input.device, kind: "invalid", detail: `brain op ${op.type} and its required events seal to ${sealedBytes} bytes, larger than the ${input.hardLimit}-byte record limit; it was left unpublished` });
        }
        continue;
      }
      selectedOps.push(op);
      unitEvents.forEach((event) => selectedEvents.set(originKey(event.ref), event));
      return { ops: selectedOps, events: [...selectedEvents.values()] };
    }
    selectedOps.push(op);
    opBytes += oneOpBytes;
    for (const event of unitEvents) {
      selectedEvents.set(originKey(event.ref), event);
      eventBytes += Buffer.byteLength(JSON.stringify(event));
    }
    markAvailable(op);
  }
  return selectedOps.length ? { ops: selectedOps, events: [...selectedEvents.values()] } : null;
}

async function createBrainRecords(home: string, ledger: Ledger, seal: SealingKey, ownHead: number | null, problems: SyncProblem[], options: BrainSealOptions = {}): Promise<boolean> {
  const identity = loadIdentity(home);
  if (!identity) return false;
  const hardLimit = Math.min(options.maxBytes ?? MAX_BLOB_BYTES, MAX_BLOB_BYTES);
  if (!Number.isSafeInteger(hardLimit) || hardLimit < 512) throw new Error("brain record limit is invalid");
  const skipped = new Set<string>();
  const reported = new Set<string>();
  let any = false;
  for (;;) {
    const sealed = sealPlanned(home, ledger, seal, ownHead, problems, (state, device) => {
      const batch = brainBatch({ ledger, state: state.brain, device, seq: state.ownSeq + 1, prev: state.ownPrev, seal, privateKey: identity.privateKey, hardLimit, skipped, reported, problems });
      if (!batch) return null;
      return {
        layer: "brain", body: batch, opTypes: batch.ops.map((op) => op.type), events: batch.events.length,
        commit: (next) => { next.brain = brainStateAfter(next.brain, device, batch.ops); },
        sealed: options.afterSealed,
      };
    }, false, hardLimit);
    if (!sealed) return any;
    any = true;
  }
}

/** S3 layers (sync-layers.ts): the phase's state-only steps, then up to `max` records. */
function sealLayers(home: string, ledger: Ledger, seal: SealingKey, ownHead: number | null, problems: SyncProblem[], phase: LayerPhase, deps?: LayerDeps): boolean {
  const planner = layerPlanner(phase, { home, ledger, problems, deps });
  let sealed = false;
  for (let i = 0; i < planner.max; i++) {
    if (!sealPlanned(home, ledger, seal, ownHead, problems, planner.next, true)) break;
    sealed = true;
  }
  return sealed;
}

/**
 * The resume layer (sync plan 5.7): session handoffs sealed as their own record
 * on the same per-device chain, right after the brain record. Same commit
 * discipline as the brain record: the seq is spent in state.json together with
 * the sealed bytes before the queue file exists.
 */
async function createResumeRecord(home: string, ledger: Ledger, seal: SealingKey, ownHead: number | null, problems: SyncProblem[]): Promise<boolean> {
  const identity = loadIdentity(home);
  if (!identity) return false;
  const device = deviceFp8(identity);
  const state = readSyncState(home);
  const collected = collectResumeOps(ledger, state.resume);
  if (!collected.ops.length) {
    if (JSON.stringify(collected.state) !== JSON.stringify(state.resume ?? { sessions: {} })) { state.resume = collected.state; writeSyncState(home, state); }
    return false;
  }
  const seq = state.ownSeq + 1;
  const holder = existsSync(queuePath(home, device, seq)) ? "the push queue" : ownHead !== null && ownHead >= seq ? `a hub (head ${ownHead})` : null;
  if (holder) {
    problems.push({ hub: "local", device, seq, kind: "conflict", detail: `${holder} already holds seq ${seq} while sync state is at ${state.ownSeq}; no handoff is sealed so no sequence is reused` });
    return false;
  }
  const record = sealRecord({ device, seq, prev: state.ownPrev, epoch: seal.epoch, layer: "resume" }, { ops: collected.ops, events: [] }, seal.key, identity.privateKey);
  const bytes = Buffer.byteLength(JSON.stringify(record));
  if (bytes > MAX_BLOB_BYTES) {
    problems.push({ hub: "local", device, seq, kind: "invalid", detail: `resume record would be ${bytes} bytes, larger than the ${MAX_BLOB_BYTES}-byte record limit; it was not sealed` });
    return false;
  }
  const pending: PendingRecord = { record, opTypes: collected.ops.map((op) => op.type), events: 0 };
  state.ownSeq = seq;
  state.ownPrev = recordHash(record);
  state.resume = collected.state;
  state.pending = pending;
  writeSyncState(home, state);
  return finishSealing(home, ledger, state, pending, problems);
}

async function readHeads(hubs: SyncHub[], problems: SyncProblem[]): Promise<{ heads: Record<string, number>; answered: number }> {
  const heads: Record<string, number> = {};
  let answered = 0;
  for (const hub of hubs) {
    try {
      for (const [device, seq] of Object.entries(await hub.heads())) heads[device] = Math.max(heads[device] ?? 0, seq);
      answered++;
    } catch (err) {
      problems.push({ hub: hub.address, kind: "unreachable", detail: message(err) });
    }
  }
  return { heads, answered };
}

type PullInput = {
  home: string; ledger: Ledger; ring: SyncKeyring; hubs: SyncHub[]; state: SyncState; problems: SyncProblem[];
  heads: Record<string, number>; answered: number; mine: string | null; prefetched?: Prefetched; deps?: LayerDeps;
  /** S1: past this epoch ms no new record is started; `cut.hit` tells the caller. */
  deadline?: number; cut?: { hit: boolean };
};
const pastDeadline = (input: PullInput): boolean => {
  if (input.deadline === undefined || Date.now() < input.deadline) return false;
  if (input.cut) input.cut.hit = true;
  return true;
};
type WalkOutcome = { pulled: number; applied: number; waiting?: SyncProblem };

/**
 * One device's log, walked in order. Each hub's tail is fetched ONCE and
 * reused for every seq: fetching `get(device, seq-1)` per seq read the whole
 * tail each time — 200 records cost 20,100 blob reads (29.09 review, finding 7).
 * A copy that fails verification is reported and the next hub's copy is
 * tried: a forgery on one hub must not block the genuine record on another.
 */
function walker(input: PullInput, device: string): () => Promise<WalkOutcome> {
  const { home, ledger, ring, hubs, state, problems, mine } = input;
  const members = membersOf(state);
  const head = input.heads[device] ?? 0;
  const start = state.applied[device]?.seq ?? 0;
  const tails = new Map<SyncHub, Map<number, Buffer[]> | null>();
  const reported = new Set<string>();
  let member: { key: KeyObject; name: string } | null = null;

  const report = (problem: SyncProblem): void => {
    const id = `${problem.hub}\n${problem.seq}\n${problem.kind}`;
    if (!reported.has(id)) { reported.add(id); problems.push(problem); }
  };
  const tailOf = async (hub: SyncHub): Promise<Map<number, Buffer[]> | null> => {
    if (tails.has(hub)) return tails.get(hub)!;
    let tail: Map<number, Buffer[]> | null = new Map();
    try {
      // The membership pre-scan may already hold this exact tail (S2).
      const prefetched = input.prefetched?.get(hub)?.get(device);
      for (const item of prefetched?.after === start ? prefetched.items : await hub.get(device, start)) {
        const copies = tail.get(item.seq) ?? [];
        if (!copies.some((blob) => blob.equals(item.blob))) copies.push(item.blob);
        tail.set(item.seq, copies);
      }
    } catch (err) {
      tail = null;
      report({ hub: hub.address, device, kind: "unreachable", detail: message(err) });
    }
    tails.set(hub, tail);
    return tail;
  };
  let keyMissing: SyncProblem | null = null;
  const verify = (blob: Buffer, hub: SyncHub, expected: number, prev: string | null, applied: number): { record: SyncRecord; body: { ops: BrainOp[]; events: SyncEvent[] } } | null => {
    const refuse = (kind: SyncProblemKind, detail: string) => { report({ hub: hub.address, device, seq: expected, kind, detail }); return null; };
    let record: SyncRecord;
    try { record = parseRecord(blob); } catch (err) { return refuse("invalid", message(err)); }
    if (record.device !== device || record.seq !== expected) return refuse(record.seq <= applied ? "replay" : "invalid", "record identity or sequence does not match its hub slot");
    try {
      member ??= peer(ledger, device);
      if (!member) throw new Error(`unknown device ${device}`);
      // Signature first, then layer, epoch and chain (sync-record.ts): a forgery is never reported as a wrong epoch.
      // S2: each record opens with its own epoch's key; `keys` records are membership (sync-members.ts).
      // Every layer this build applies is accepted (S2 resume/keys, S3 policy/ledger); any other is refused as before.
      const layer = APPLIED_LAYERS.has(record.layer) || record.layer === "resume" || record.layer === "keys" ? record.layer : "brain";
      return { record, body: ring.open<BrainOp, SyncEvent>(record, member.key, { prev, layer }, members) };
    } catch (err) {
      if (err instanceof RecordRefused && err.reason === "key") {
        // The key may still arrive (a share, a rotation not walked yet): wait, like an unresolved ref.
        // A removed device waits silently — it is told once that it was removed.
        if (!membershipView(members).revoked.has(mine ?? "")) keyMissing = { hub: hub.address, device, seq: expected, kind: "unresolved", detail: message(err) };
        return null;
      }
      return refuse(err instanceof RecordRefused ? REFUSAL_KIND[err.reason] : "invalid", message(err));
    }
  };

  return async () => {
    let pulled = 0;
    let applied = 0;
    // A device nobody here has met yet is not an error while other devices'
    // records may still introduce it: wait, retry, report only if nothing moves
    // (30.09 review 2, finding 1).
    let known: boolean | null = true;
    try { if (!member) { member = peer(ledger, device); known = member !== null; } } catch { /* ambiguous: verify reports it */ }
    if (!known) {
      return { pulled, applied, waiting: { hub: "all", device, kind: "unresolved", detail: `device ${device} is not in this roster yet; pair it, or wait for a paired device to introduce it` } };
    }
    for (;;) {
      if (pastDeadline(input)) return { pulled, applied };
      const current = state.applied[device] ?? { seq: 0, hash: null };
      const expected = current.seq + 1;
      // A removed device's records past its cutoff are never applied (S2; reported by revocationProblems).
      if (expected > cutoffOf(membershipView(members), device)) return { pulled, applied };
      keyMissing = null;
      let found: { hub: SyncHub; record: SyncRecord; body: { ops: BrainOp[]; events: SyncEvent[] } } | null = null;
      let copies = 0;
      let later = false;
      let answered = 0;
      for (const hub of hubs) {
        // Past the advertised head only tails already in hand are consulted: an
        // up-to-date device costs no extra round trip.
        if (expected > head && !tails.has(hub)) continue;
        const tail = await tailOf(hub);
        if (!tail) continue;
        answered++;
        for (const seq of tail.keys()) if (seq > expected) later = true;
        for (const blob of tail.get(expected) ?? []) {
          copies++;
          const opened = verify(blob, hub, expected, current.hash, current.seq);
          if (opened) { found = { hub, ...opened }; break; }
        }
        if (found) break;
      }
      if (!found) {
        if (keyMissing) return { pulled, applied, waiting: keyMissing };
        if (!copies && answered && (expected <= head || later)) {
          report({ hub: "all", device, seq: expected, kind: "withheld", detail: later ? "a later record exists but this sequence is missing" : "hub advertised a head but could not produce this sequence" });
        }
        return { pulled, applied };
      }
      try {
        const name = member?.name ?? device;
        if (found.record.layer === "keys") {
          applied += applyMembershipRecord(ledger, state, device, expected, found.body);
        } else if (found.record.layer === "resume") {
          applied += applyResumeOps(ledger, { device, seq: expected, name, ops: found.body.ops });
        } else {
          const result = found.record.layer === "brain"
            ? applyBrainOps(ledger, state.brain, { device, seq: expected, name, self: mine, events: found.body.events, ops: found.body.ops })
            : await applyLayerRecord({ home, ledger, state, layer: found.record.layer, device, seq: expected, name, self: mine, body: found.body, deps: input.deps });
          applied += result.applied;
          for (const detail of "cycles" in result ? result.cycles ?? [] : []) report({ hub: found.hub.address, device, seq: expected, kind: "cycle", detail });
          for (const detail of "refusals" in result ? result.refusals ?? [] : []) report({ hub: found.hub.address, device, seq: expected, kind: "refused", detail });
        }
      } catch (err) {
        // Keep whatever refs the failed apply did write; receipts rebuild the rest on the retry.
        writeSyncState(home, state);
        const problem: SyncProblem = { hub: found.hub.address, device, seq: expected, kind: err instanceof SyncApplyError ? err.kind : "invalid", detail: message(err) };
        if (problem.kind === "unresolved") return { pulled, applied, waiting: problem };
        report(problem);
        return { pulled, applied };
      }
      pulled++;
      state.applied[device] = { seq: expected, hash: recordHash(found.record) };
      writeSyncState(home, state);
    }
  };
}

async function pull(input: PullInput): Promise<{ pulled: number; applied: number }> {
  const { state, problems, heads, answered, mine } = input;
  // S2: every removal on the hubs is known before any content is applied (sync-members.ts).
  input.prefetched ??= await scanMembership({ home: input.home, ledger: input.ledger, hubs: input.hubs, state, heads, mine, ring: input.ring });
  let queue: string[] = [];
  // Every device ever applied is checked, not only the ones a hub lists: a hub
  // that hides a whole log is the deepest rollback there is (29.09 review, finding 6).
  for (const device of [...new Set([...Object.keys(heads), ...Object.keys(state.applied)])].sort()) {
    if (device === mine) continue;
    const have = state.applied[device]?.seq ?? 0;
    const head = heads[device];
    if (head === undefined) {
      if (answered && have > 0) problems.push({ hub: "all", device, kind: "replay", detail: `no hub lists this device any more, but ${have} of its records were applied here` });
    } else if (head < have) {
      problems.push({ hub: "all", device, seq: head, kind: "replay", detail: "hub head regressed below the applied sequence" });
    } else if (head > have) {
      queue.push(device);
    }
  }
  // A record may name another device's entity whose record sorts later. Walk
  // until nothing moves; only what still waits then is reported (29.09 review, finding 3).
  const walks = new Map(queue.map((device) => [device, walker(input, device)]));
  const waiting = new Map<string, SyncProblem>();
  let pulled = 0;
  let applied = 0;
  for (let moved = true; moved && queue.length;) {
    if (pastDeadline(input)) break;
    moved = false;
    const blocked: string[] = [];
    for (const device of queue) {
      const outcome = await walks.get(device)!();
      pulled += outcome.pulled;
      applied += outcome.applied;
      if (outcome.pulled) moved = true;
      if (outcome.waiting) { blocked.push(device); waiting.set(device, outcome.waiting); } else waiting.delete(device);
    }
    queue = blocked;
  }
  // Cut short by a deadline, a device still waiting may only lack time, not a record.
  if (!input.cut?.hit) problems.push(...waiting.values());
  problems.push(...revocationProblems(input.ledger, state, heads, mine));
  return { pulled, applied };
}

const LOCK_STALE_MS = 10 * 60 * 1000;

/**
 * One sync at a time per home, across processes (30.09 review 3, hub 5). Returns
 * "busy" when a live pid younger than 10 minutes holds it, "taken-over" when it
 * replaced a stale one, otherwise "taken". Stale = dead pid, older than 10 minutes, stamped more than 10 minutes in the future (clock stepped back), or unreadable.
 */
function takeLock(path: string): "taken" | "taken-over" | "busy" {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = () => JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  try { writeFileSync(path, body(), { flag: "wx", mode: 0o600 }); return "taken"; }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  let live = false;
  try {
    const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown; startedAt?: unknown };
    if (Number.isSafeInteger(held.pid) && typeof held.startedAt === "number" && Math.abs(Date.now() - held.startedAt) < LOCK_STALE_MS) {
      try { process.kill(Number(held.pid), 0); live = true; } catch (e) { live = (e as NodeJS.ErrnoException).code === "EPERM"; }
    }
  } catch { /* unreadable lock: treat as stale */ }
  if (live) return "busy";
  try { unlinkSync(path); writeFileSync(path, body(), { flag: "wx", mode: 0o600 }); return "taken-over"; }
  catch { return "busy"; } // lost the takeover race to another run
}

/** `remove` (S2): full fingerprints of devices to remove in this run — after the pull, before anything new is sealed. */
export async function syncNow(input: { home: string; ledger: Ledger; keys?: SyncKeyStore; hubs?: SyncHub[]; layers?: LayerDeps; remove?: readonly string[]; brain?: BrainSealOptions } & SyncRunOptions): Promise<SyncResult> {
  const settings = readSyncSettings(input.home);
  // Per home since S2: the key's keychain name follows the home being synced, not OPENGATE_HOME.
  const keys = input.keys ?? new DefaultSyncKeyStore(process.env, input.home);
  const key = keys.get();
  if (!key) throw new Error(`sync key is unavailable from ${keys.description}`);
  const hubs = input.hubs ?? settings.hubs.map((address) => hubFromAddress(address, undefined, { home: input.home }));
  const problems: SyncProblem[] = [];
  const counts = { pushed: 0, pulled: 0, applied: 0 };
  const cut = { hit: false };
  let membership: MembershipOutcome | undefined;
  let failed: string | null = null;
  const lockPath = join(input.home, "sync", "lock");
  const lock = takeLock(lockPath);
  if (lock === "busy") return { ...counts, queued: queuedRecords(input.home).length, problems: [{ hub: "local", kind: "busy", detail: "another sync run is in progress" }] };
  try {
    if (lock === "taken-over") input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncLockTakenOver", payload: { path: "sync/lock" } });
    const identity = loadIdentity(input.home);
    const mine = identity ? deviceFp8(identity) : null;
    const ring = new SyncKeyring({ home: input.home, ledger: input.ledger, keys, self: mine, base: key });
    const blocked = new Set<string>();
    const pendingRecovered = recoverPending(input.home, input.ledger, problems);
    const pushing = input.push !== false;
    if (pushing && mine !== null) await mirrorOwnLog(input.home, input.ledger, hubs, mine, ring, readSyncState(input.home).ownSeq, blocked, problems);
    if (pushing) counts.pushed += await flushQueue(input.home, input.ledger, hubs, problems, blocked);
    const seen = await readHeads(hubs, problems);
    const ownHead = mine !== null && seen.answered ? seen.heads[mine] ?? 0 : null;
    // S2: every membership record on the hubs is read BEFORE anything new is sealed — a
    // rotation already there decides this run's key, so a removed device cannot read
    // what is written after its removal is known. Key-free: content is applied later, in
    // S0's order (seal, then pull), which collectBrainOps' observed-state rule relies on.
    // S1: scanning is key-free and read-only, so every run does it; maintaining membership may
    // seal (a removal, a rotation, a share) and, like every seal, happens only when pushing.
    const prefetched = await scanMembership({ home: input.home, ledger: input.ledger, hubs, state: readSyncState(input.home), heads: seen.heads, mine, ring });
    if (pushing && pendingRecovered) membership = maintainMembership({ home: input.home, ledger: input.ledger, ring, ownHead, remove: input.remove, problems });
    const seal = pushing ? membership?.sealing ?? null : null;
    const sealedBrain = seal ? await createBrainRecords(input.home, input.ledger, seal, ownHead, problems, input.brain) : false;
    if (membership?.sealedRecord || sealedBrain) counts.pushed += await flushQueue(input.home, input.ledger, hubs, problems, blocked);
    if (seal) {
      // Fail-open: a handoff that cannot be built never costs the brain sync.
      try {
        if (await createResumeRecord(input.home, input.ledger, seal, ownHead, problems)) counts.pushed += await flushQueue(input.home, input.ledger, hubs, problems, blocked);
      } catch (err) { problems.push({ hub: "local", kind: "invalid", detail: `resume handoff skipped: ${message(err)}` }); }
      // S3: a local policy edit and ledger batches go out before the pull ...
      if (sealLayers(input.home, input.ledger, seal, ownHead, problems, "before-pull", input.layers)) counts.pushed += await flushQueue(input.home, input.ledger, hubs, problems, blocked);
    }
    if (input.pull !== false) {
      const got = await pull({ home: input.home, ledger: input.ledger, ring, hubs, state: readSyncState(input.home), problems, heads: seen.heads, answered: seen.answered, mine, prefetched, deadline: input.deadline, cut, deps: input.layers });
      counts.pulled = got.pulled;
      counts.applied = got.applied;
    }
    // ... and a device's first policy run decides after it: adopt a peer's policy, or publish its own.
    // It seals, so only when pushing; without a pull in this run the later-edit rule (§6) still converges.
    if (seal && sealLayers(input.home, input.ledger, seal, ownHead, problems, "after-pull", input.layers)) counts.pushed += await flushQueue(input.home, input.ledger, hubs, problems, blocked);
  } catch (err) {
    failed = message(err);
    throw err;
  } finally {
    try { unlinkSync(lockPath); } catch { /* already gone */ }
    // Every run leaves a receipt, including one that died half way: a throw
    // used to skip SyncRan and leave no trace of the attempt (29.09 review, finding 3).
    try {
      const idle = failed === null && !problems.length && !counts.pushed && !counts.pulled && !counts.applied;
      if (input.receipt !== "on-change" || !idle) {
        input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncRan", payload: redactValue({ ...counts, queued: queuedRecords(input.home).length, problems: problems.map((p) => ({ ...p, detail: redact(p.detail) })), ...(failed === null ? {} : { failed }), ...(cut.hit ? { deadlineHit: true } : {}) }) });
      }
    } catch (err) {
      if (failed === null) throw err; // never mask the run's own error with the receipt's
    }
  }
  return { ...counts, queued: queuedRecords(input.home).length, problems, ...(cut.hit ? { deadlineHit: true } : {}), ...(membership ? { membership } : {}) };
}

/** Cycles standing in the store right now, contents shortened (30.09 review 2, finding 5). */
function standingCycles(ledger: Ledger): string[] {
  const store = new MemoryStore(ledger);
  const brief = (id: number): string => { const one = (store.get(id)?.content ?? "?").replace(/\s+/g, " ").trim(); return `#${id} "${one.length > 60 ? `${one.slice(0, 57)}...` : one}"`; };
  return store.cycles().map((ids) => ids.map(brief).join(" -> "));
}

/**
 * One hub's state for `sync status` (S1, several hubs at once). `lag`: records
 * this hub lacks that another reachable hub — or, for this device's own log,
 * this device — holds (from heads, so a hole below a head shows in `ownMissing`
 * only). `ownMissing`: this device's sealed seqs the hub does not list; the
 * next run refills them (mirrorOwnLog). `ms`: the heads() round trip.
 */
export type HubStatus = { address: string; heads: Record<string, number> | null; error?: string; reachable: boolean; ms: number; lag: number | null; ownMissing: number | null };

export async function syncStatus(input: { home: string; ledger: Ledger; hubs?: SyncHub[] }): Promise<{ hubs: HubStatus[]; ownSeq: number; queued: number; cycles: string[] }> {
  const settings = readSyncSettings(input.home);
  const hubs = input.hubs ?? settings.hubs.map((address) => hubFromAddress(address, undefined, { home: input.home }));
  const ownSeq = readSyncState(input.home).ownSeq;
  const identity = loadIdentity(input.home);
  const mine = identity ? deviceFp8(identity) : null;
  const status: HubStatus[] = [];
  const own = new Map<HubStatus, number | null>();
  for (const hub of hubs) {
    const started = performance.now();
    try {
      const heads = await hub.heads();
      const one: HubStatus = { address: redact(hub.address), heads, reachable: true, ms: Math.round(performance.now() - started), lag: null, ownMissing: null };
      let missing: number | null = null;
      if (mine !== null) {
        try { const held = new Set(await hub.list(mine)); missing = Array.from({ length: ownSeq }, (_, i) => i + 1).filter((seq) => !held.has(seq)).length; } catch { /* heads answered; the hole count is unknown */ }
      }
      own.set(one, missing);
      status.push(one);
    } catch (err) {
      status.push({ address: redact(hub.address), heads: null, error: message(err), reachable: false, ms: Math.round(performance.now() - started), lag: null, ownMissing: null });
    }
  }
  const best: Record<string, number> = {};
  for (const one of status) for (const [device, seq] of Object.entries(one.heads ?? {})) best[device] = Math.max(best[device] ?? 0, seq);
  if (mine !== null) best[mine] = Math.max(best[mine] ?? 0, ownSeq);
  for (const one of status) {
    if (!one.heads) continue;
    one.lag = Object.entries(best).reduce((sum, [device, seq]) => sum + Math.max(0, seq - (one.heads![device] ?? 0)), 0);
    one.ownMissing = own.get(one) ?? null;
  }
  return { hubs: status, ownSeq, queued: queuedRecords(input.home).length, cycles: standingCycles(input.ledger) };
}
