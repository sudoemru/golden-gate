/**
 * Sync membership (S2, 03.10): removing a device, rotating the group key, and
 * getting every epoch key to every device that stays — design and threats in
 * `docs/plans/notes/sync-w4.md`, T-25.5 and T-25.23+.
 *
 * Membership travels in its own records: layer `keys`, always sealed at epoch 1
 * with the base key, which every member — current or removed — holds. So a
 * device that missed a rotation can still read the rotation, and a removed device
 * learns it was removed; what it learns is only fingerprints, public keys and
 * wraps it cannot open. Content (brain…) is sealed with the newest epoch key that
 * no removed device holds.
 *
 * Three ops, each signed by the record's device:
 *   - DeviceKeyAnnounced {x25519, holds}: the device's X25519 key (first one
 *     wins) and the epoch keys it already has (from pairing) — S0 devices
 *     publish theirs on their first S2 sync;
 *   - KeyRotated {epoch, check, removed[{fingerprint, name, upTo}], wraps[]}: a
 *     new epoch key, wrapped to the author and to every remaining device whose
 *     X25519 key is known; `removed` revokes devices, `upTo` = the removed
 *     device's last seq the author had applied;
 *   - KeyShared {key, wrap}: an existing epoch key for a device that announced
 *     its X25519 key late (an S0-paired device upgrading, a joiner without a
 *     keychain).
 *
 * The derived state is a pure function of the SET of ops (`evaluateMembership`),
 * so devices that hold the same ops agree whatever order they arrived in (§6).
 */
import { randomBytes, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import type { Ledger } from "./ledger.ts";
import { redact, redactValue } from "./redact.ts";
import type { SyncProblem } from "./sync-engine.ts";
import type { HubRecord, SyncHub } from "./sync-hub.ts";
import { MAX_BLOB_BYTES } from "./sync-limits.ts";
import {
  BASE_KEY_ID, deviceX25519, isX25519PublicKey, keyCheck, keyCheckMatches, parseKeyId, readDeviceX25519, rotatedKeyId, unwrapSyncKey, wrapSyncKey,
  type KeyId, type PairKeyring, type SyncKeyStore, type Wrap, type X25519Identity,
} from "./sync-keys.ts";
import { SyncApplyError } from "./sync-ops.ts";
import { RecordRefused, openRecord, recordHash, recordSignatureValid, sealRecord, type RecordBody, type SyncLayer, type SyncRecord } from "./sync-record.ts";
import { queuePath, readSyncSettings, readSyncState, writeQueued, writeSyncSettings, writeSyncState, type AppliedHead, type PendingRecord, type SyncState } from "./sync-state.ts";
import { loadIdentity, roster } from "./team.ts";

export type Removal = { fingerprint: string; name: string; upTo: number };
export type DeviceKeyAnnounced = { type: "DeviceKeyAnnounced"; x25519: string; holds: KeyId[] };
export type KeyRotated = { type: "KeyRotated"; epoch: number; check: string; removed: Removal[]; wraps: Wrap[] };
export type KeyShared = { type: "KeyShared"; key: KeyId; wrap: Wrap };
export type MembershipOp = DeviceKeyAnnounced | KeyRotated | KeyShared;
export type StoredOp = { author: string; seq: number; index: number; op: MembershipOp };
/** Kept in sync/state.json (`members`), written in the same atomic rename as the applied heads.
 * `paired`: devices this one paired after a rotation, with the X25519 key their signed pairing
 * request named and the epoch keys they were sent — published as shares on the next run, so every
 * device counts them as holders even if they never sync. */
export type PairedHolder = { device: string; x25519: string; keys: KeyId[] };
export type MembershipState = { v: 1; ops: StoredOp[]; scanned: Record<string, AppliedHead>; paired?: PairedHolder[] };

const FP8 = /^[a-f0-9]{8}$/;
const FINGERPRINT = /^([a-f0-9]{4}:){7}[a-f0-9]{4}$/;
const SHOWABLE = /^[A-Za-z0-9._ -]{1,64}$/;
/** Records of one device verified per run by the pre-scan. */
const SCAN_LIMIT = 1000;
/** How far past its cutoff a removed device's log is ever read — the same window on every
 * device, so all of them see the same ops; a removed device that floods its log only hides
 * its own later records. A concurrent removal sits right after the cutoff, well inside it. */
export const REVOKED_SCAN_WINDOW = 1000;

export const fp8Of = (fingerprint: string): string => fingerprint.replaceAll(":", "").slice(0, 8);

export function membersOf(state: SyncState): MembershipState {
  const holder = state as SyncState & { members?: MembershipState };
  holder.members ??= { v: 1, ops: [], scanned: {} };
  holder.members.ops ??= [];
  holder.members.scanned ??= {};
  return holder.members;
}

// ── validation and collection ─────────────────────────────────────────────────

const refuse = (message: string): SyncApplyError => new SyncApplyError("refused", message);
const base64 = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && /^[A-Za-z0-9+/]+={0,2}$/.test(value);

function wrapOf(value: unknown): Wrap {
  const w = value as Wrap | null;
  if (!w || typeof w !== "object" || !FP8.test(String(w.to)) || !isX25519PublicKey(w.x25519) || !isX25519PublicKey(w.ephemeral)
    || !base64(w.nonce, 24) || !base64(w.ciphertext, 100)) throw refuse("a key wrap is malformed");
  return { to: w.to, x25519: w.x25519, ephemeral: w.ephemeral, nonce: w.nonce, ciphertext: w.ciphertext };
}

/** The ops of a `keys` record, normalized, or a refusal: a keys record carries membership ops and nothing else. */
export function validateMembershipBody(body: unknown, author: string): MembershipOp[] {
  const b = body as { ops?: unknown; events?: unknown } | null;
  if (!b || !Array.isArray(b.ops) || !Array.isArray(b.events) || b.events.length) throw refuse("a keys record carries membership ops only");
  if (!b.ops.length || b.ops.length > 512) throw refuse("a keys record carries 1 to 512 ops");
  let rotations = 0;
  return (b.ops as unknown[]).map((value, index): MembershipOp => {
    const op = value as Record<string, unknown> | null;
    if (!op || typeof op !== "object") throw refuse(`membership op ${index} is malformed`);
    if (op.type === "DeviceKeyAnnounced") {
      const holds = op.holds;
      if (!isX25519PublicKey(op.x25519) || !Array.isArray(holds) || holds.length > 10_000 || holds.some((id) => typeof id !== "string" || !parseKeyId(id)?.author)) throw refuse("a key announcement is malformed");
      return { type: "DeviceKeyAnnounced", x25519: op.x25519, holds: [...new Set(holds as string[])] };
    }
    if (op.type === "KeyRotated") {
      if (++rotations > 1) throw refuse("a record carries at most one key rotation");
      if (!Number.isSafeInteger(op.epoch) || (op.epoch as number) < 2 || (op.epoch as number) > 1e12) throw refuse("a key rotation names an invalid epoch");
      if (typeof op.check !== "string" || !/^[a-f0-9]{64}$/.test(op.check)) throw refuse("a key rotation has no valid key commitment");
      if (!Array.isArray(op.removed) || op.removed.length > 256 || !Array.isArray(op.wraps) || op.wraps.length > 1024) throw refuse("a key rotation is malformed");
      const removed = (op.removed as Array<Record<string, unknown> | null>).map((r): Removal => {
        if (!r || typeof r.fingerprint !== "string" || !FINGERPRINT.test(r.fingerprint) || typeof r.name !== "string" || !SHOWABLE.test(r.name)
          || !Number.isSafeInteger(r.upTo) || (r.upTo as number) < 0) throw refuse("a device removal is malformed");
        if (fp8Of(r.fingerprint) === author) throw refuse("a device cannot remove itself");
        return { fingerprint: r.fingerprint, name: r.name, upTo: r.upTo as number };
      });
      const wraps = (op.wraps as unknown[]).map(wrapOf);
      if (new Set(wraps.map((w) => w.to)).size !== wraps.length) throw refuse("a key rotation wraps twice to one device");
      return { type: "KeyRotated", epoch: op.epoch as number, check: op.check, removed, wraps };
    }
    if (op.type === "KeyShared") {
      if (typeof op.key !== "string" || !parseKeyId(op.key)?.author) throw refuse("a key share names an invalid key");
      return { type: "KeyShared", key: op.key, wrap: wrapOf(op.wrap) };
    }
    throw refuse(`membership op ${index} has an unknown type`);
  });
}

function once(ledger: Ledger, sourceUuid: string, eventType: string, payload: unknown): void {
  if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(sourceUuid)) return;
  ledger.append({ agent: "opengate", sessionId: "sync", eventType, payload: redactValue(payload) }, { sourceUuid });
}

const RECEIPT: Record<MembershipOp["type"], string> = { DeviceKeyAnnounced: "SyncDeviceKeyAnnounced", KeyRotated: "SyncKeyRotated", KeyShared: "SyncKeyShared" };

function summary(op: MembershipOp, author: string): unknown {
  if (op.type === "DeviceKeyAnnounced") return { device: author, holds: op.holds.length };
  if (op.type === "KeyShared") return { device: author, key: op.key, to: op.wrap.to };
  return { device: author, epoch: op.epoch, removed: op.removed, delivered: op.wraps.map((w) => w.to) };
}

/** Add one record's ops to the set. Idempotent by (author, seq, index); one receipt per op. */
export function collectMembership(ledger: Ledger, members: MembershipState, author: string, seq: number, ops: MembershipOp[], receipts = true): boolean {
  let changed = false;
  ops.forEach((op, index) => {
    if (members.ops.some((s) => s.author === author && s.seq === seq && s.index === index)) return;
    members.ops.push({ author, seq, index, op });
    changed = true;
    if (receipts) once(ledger, `sync:op:${author}:${seq}:${index}`, RECEIPT[op.type], summary(op, author));
  });
  return changed;
}

// ── evaluation: a pure function of the op set ─────────────────────────────────

export type Revocation = { fingerprint: string; name: string; by: string[]; cutoff: number };
export type KeyInfo = { id: KeyId; epoch: number; author: string | null; seq: number; check: string | null; holders: Set<string>; compromised: boolean };
export type Announcement = { x25519: string; holds: Set<KeyId>; seq: number };
export type Evaluation = {
  revoked: Map<string, Revocation>;
  keys: Map<KeyId, KeyInfo>;
  announced: Map<string, Announcement>;
  maxEpoch: number;
  /** Keys no revoked device holds, best first: highest epoch, then the smallest (author, seq). */
  safe: KeyInfo[];
};

const byOrigin = (a: StoredOp, b: StoredOp): number => a.author.localeCompare(b.author) || a.seq - b.seq || a.index - b.index;

export function cutoffOf(ev: Evaluation, device: string): number {
  return ev.revoked.get(device)?.cutoff ?? Infinity;
}

/**
 * Which removals count. A removal of X by P counts when, apart from X itself,
 * nobody had removed P before P wrote it — P's record is within every other
 * remover's cutoff. So two devices removing each other at once both leave,
 * whatever order their records arrive in (neither had seen the other's); a
 * removed device's later removal of a bystander never counts; it can take a
 * device that removed it down with it only while that is its ONLY remover
 * (indistinguishable from a concurrent mutual removal) — removed from a second
 * device, it cannot; and it never undoes its own removal. Solved by iteration
 * from "all count"; a set that does not settle (a removal cycle of three or
 * more) falls back to "all count" — everyone in the cycle leaves, the safe direction.
 */
function countingRemovals(kicks: Array<{ author: string; seq: number; target: string; upTo: number }>): boolean[] {
  let counts = kicks.map(() => true);
  let stable = false;
  for (let round = 0; round <= kicks.length + 1 && !stable; round++) {
    const next = kicks.map((k) => {
      let cut = Infinity;
      kicks.forEach((other, j) => {
        if (counts[j] && other.target === k.author && other.author !== k.target) cut = cut === Infinity ? other.upTo : Math.max(cut, other.upTo);
      });
      return k.seq <= cut;
    });
    stable = next.every((value, i) => value === counts[i]);
    counts = next;
  }
  return stable ? counts : kicks.map(() => true);
}

export function evaluateMembership(members: MembershipState): Evaluation {
  const ops = [...members.ops].sort(byOrigin);
  const kicks: Array<{ author: string; seq: number; target: string; fingerprint: string; name: string; upTo: number }> = [];
  for (const s of ops) {
    if (s.op.type !== "KeyRotated") continue;
    for (const r of s.op.removed) {
      const target = fp8Of(r.fingerprint);
      if (target !== s.author) kicks.push({ author: s.author, seq: s.seq, target, fingerprint: r.fingerprint, name: r.name, upTo: r.upTo });
    }
  }
  const counts = countingRemovals(kicks);
  const revoked = new Map<string, Revocation>();
  kicks.forEach((k, i) => {
    if (!counts[i]) return;
    const known = revoked.get(k.target);
    if (!known) { revoked.set(k.target, { fingerprint: k.fingerprint, name: k.name, by: [k.author], cutoff: k.upTo }); return; }
    // The latest cutoff any counting removal names: a device that already applied a record
    // up to it keeps it, and every other device catches up to it — cutoffs only grow.
    known.cutoff = Math.max(known.cutoff, k.upTo);
    if (!known.by.includes(k.author)) known.by.push(k.author);
  });
  const cutoff = (device: string): number => revoked.get(device)?.cutoff ?? Infinity;
  const keys = new Map<KeyId, KeyInfo>();
  keys.set(BASE_KEY_ID, { id: BASE_KEY_ID, epoch: 1, author: null, seq: 0, check: null, holders: new Set(), compromised: false });
  for (const s of ops) {
    if (s.op.type !== "KeyRotated") continue;
    const id = rotatedKeyId(s.op.epoch, s.author, s.seq);
    if (keys.has(id)) continue;
    keys.set(id, { id, epoch: s.op.epoch, author: s.author, seq: s.seq, check: s.op.check, holders: new Set([s.author, ...s.op.wraps.map((w) => w.to)]), compromised: false });
  }
  // Announcements and shares count only from a device's records within its cutoff:
  // a removed device's later claims cannot mark keys held (forcing rotations) or announce keys.
  const announced = new Map<string, Announcement>();
  for (const s of ops) {
    if (s.seq > cutoff(s.author)) continue;
    if (s.op.type === "DeviceKeyAnnounced" && !announced.has(s.author)) announced.set(s.author, { x25519: s.op.x25519, holds: new Set(s.op.holds), seq: s.seq });
    if (s.op.type === "KeyShared") {
      const info = keys.get(s.op.key);
      if (info) { info.holders.add(s.author); info.holders.add(s.op.wrap.to); }
    }
  }
  for (const [device, a] of announced) for (const id of a.holds) keys.get(id)?.holders.add(device);
  for (const info of keys.values()) {
    // Every member ever paired received the base key, so any removal compromises it.
    info.compromised = info.author === null ? revoked.size > 0 : revoked.has(info.author) || [...info.holders].some((h) => revoked.has(h));
  }
  // A removed device's rotations past its cutoff are read (their keys may open an honest record) but never number the next epoch.
  const maxEpoch = Math.max(1, ...[...keys.values()].filter((k) => k.author === null || k.seq <= cutoff(k.author)).map((k) => k.epoch));
  const safe = [...keys.values()].filter((k) => !k.compromised)
    .sort((a, b) => b.epoch - a.epoch || (a.author ?? "").localeCompare(b.author ?? "") || a.seq - b.seq);
  return { revoked, keys, announced, maxEpoch, safe };
}

const views = new WeakMap<MembershipState, { n: number; ev: Evaluation }>();
/** `evaluateMembership`, cached until the op set grows (ops are only ever appended). */
export function membershipView(members: MembershipState): Evaluation {
  const hit = views.get(members);
  if (hit && hit.n === members.ops.length) return hit.ev;
  const ev = evaluateMembership(members);
  views.set(members, { n: members.ops.length, ev });
  return ev;
}

// ── keys at run time ──────────────────────────────────────────────────────────

/** Resolves epoch keys for one sync run: unwrapped from the op set first (about a millisecond),
 * else the keychain (a process spawn, ~25 ms on macOS) — where keys received at pairing live;
 * caches successes. */
export class SyncKeyring {
  readonly home: string;
  readonly ledger: Ledger;
  readonly keys: SyncKeyStore;
  readonly self: string | null;
  private baseKey: Buffer | undefined;
  private readonly cache = new Map<KeyId, Buffer>();
  private readonly keychainTried = new Set<KeyId>();
  private own: X25519Identity | null = null;

  constructor(input: { home: string; ledger: Ledger; keys: SyncKeyStore; self: string | null; base?: Buffer }) {
    this.home = input.home;
    this.ledger = input.ledger;
    this.keys = input.keys;
    this.self = input.self;
    this.baseKey = input.base;
  }

  base(): Buffer {
    this.baseKey ??= this.keys.get();
    if (!this.baseKey) throw new Error(`sync key is unavailable from ${this.keys.description}`);
    return this.baseKey;
  }

  remember(id: KeyId, key: Buffer): void { this.cache.set(id, key); }

  resolve(id: KeyId, members: MembershipState): Buffer | null {
    if (id === BASE_KEY_ID) return this.base();
    const cached = this.cache.get(id);
    if (cached) return cached;
    const ev = membershipView(members);
    const info = ev.keys.get(id);
    if (!info?.check) return null;
    if (!this.own) this.own = readDeviceX25519(this.home); // made mid-run by a first announcement
    if (this.own && this.self) {
      for (const s of members.ops) {
        let wrap: Wrap | undefined;
        if (s.op.type === "KeyRotated" && s.author === info.author && s.seq === info.seq) wrap = s.op.wraps.find((w) => w.to === this.self);
        else if (s.op.type === "KeyShared" && s.op.key === id && s.op.wrap.to === this.self && s.seq <= cutoffOf(ev, s.author)) wrap = s.op.wrap;
        if (!wrap) continue;
        const key = unwrapSyncKey(wrap, id, s.author, this.self, this.own);
        if (key && keyCheckMatches(key, id, info.check)) { this.cache.set(id, key); return key; }
      }
    }
    if (!this.keychainTried.has(id)) {
      this.keychainTried.add(id);
      let stored: Buffer | undefined;
      try { stored = this.keys.getKey?.(id); } catch { /* a broken entry counts as missing */ }
      if (stored && keyCheckMatches(stored, id, info.check)) { this.cache.set(id, stored); return stored; }
    }
    return null;
  }

  /** Every key this device can use to try a record of `epoch`; the epoch's safe keys first. */
  candidates(epoch: number, members: MembershipState): Buffer[] {
    if (epoch === 1) return [this.base()];
    const infos = [...membershipView(members).keys.values()].filter((k) => k.epoch === epoch)
      .sort((a, b) => Number(a.compromised) - Number(b.compromised) || (a.author ?? "").localeCompare(b.author ?? "") || a.seq - b.seq);
    const out: Buffer[] = [];
    for (const info of infos) {
      const key = this.resolve(info.id, members);
      if (key) out.push(key);
    }
    return out;
  }

  /**
   * `openRecord` with the key of the record's own epoch. Signature, layer, epoch
   * and chain are judged first, so a forgery is still reported as forged; a
   * genuine record no held key opens is refused for its `key` — the engine waits
   * for that key instead of calling the record invalid. Keys records are epoch 1.
   */
  open<Op = unknown, Event = unknown>(record: SyncRecord, publicKey: KeyObject, expected: { prev: string | null; layer: SyncLayer }, members: MembershipState): RecordBody<Op, Event> {
    const epoch = expected.layer === "keys" ? 1 : record.epoch;
    const keys = epoch === record.epoch ? this.candidates(epoch, members) : [];
    const attempts = keys.length ? keys : [randomBytes(32)];
    for (const key of attempts) {
      try {
        return openRecord<Op, Event>(record, key, publicKey, { epoch, prev: expected.prev, layer: expected.layer });
      } catch (err) {
        if (!(err instanceof RecordRefused) || err.reason !== "key") throw err;
      }
    }
    throw new RecordRefused("key", keys.length
      ? `no epoch ${record.epoch} key this device holds opens this record`
      : `the epoch ${record.epoch} key has not reached this device yet`);
  }
}

// ── reading: the pre-scan and the walker's hook ───────────────────────────────

function memberKeys(ledger: Ledger): (device: string) => KeyObject | null {
  const members = roster(ledger).members.filter((m) => m.roles.includes("device"));
  return (device) => {
    const matches = members.filter((m) => fp8Of(m.fingerprint) === device);
    return matches.length === 1 ? createPublicKey({ key: Buffer.from(matches[0]!.publicKey, "base64"), format: "der", type: "spki" }) : null;
  };
}

function parseBlob(blob: Buffer): SyncRecord | null {
  if (blob.length > MAX_BLOB_BYTES) return null;
  try {
    const value = JSON.parse(blob.toString("utf8")) as SyncRecord;
    return value && value.v === 1 && typeof value.device === "string" ? value : null;
  } catch {
    return null;
  }
}

/** What the pre-scan already fetched, by hub and device, so the walker does not ask twice. */
export type Prefetched = Map<SyncHub, Map<string, { after: number; items: HubRecord[] }>>;

/**
 * Before any content is applied, walk every known device's chain on the hubs —
 * signatures and `prev` links only, no key needed — and collect the membership
 * ops of its `keys` records. A device that comes back after a removal therefore
 * knows the removal before it reaches the removed device's later records,
 * whatever order the logs are walked in; and it sees a removed device's records
 * past its cutoff (a removal of its own remover counts, §evaluateMembership).
 * Silent: the walker reports what is wrong with a record.
 */
export async function scanMembership(input: { home: string; ledger: Ledger; hubs: SyncHub[]; state: SyncState; heads: Record<string, number>; mine: string | null; ring: SyncKeyring }): Promise<Prefetched> {
  const members = membersOf(input.state);
  const prefetched: Prefetched = new Map();
  let changed = false;
  const devices = [...new Set([...Object.keys(input.heads), ...Object.keys(input.state.applied), ...Object.keys(members.scanned)])].sort();
  const memberKey = memberKeys(input.ledger);
  for (const device of devices) {
    if (device === input.mine || !FP8.test(device)) continue;
    const publicKey = memberKey(device);
    if (!publicKey) continue;
    const applied = input.state.applied[device] ?? { seq: 0, hash: null };
    const scanned = members.scanned[device];
    let at: AppliedHead = scanned && scanned.seq > applied.seq ? scanned : applied;
    const limit = cutoffOf(membershipView(members), device) + REVOKED_SCAN_WINDOW;
    if ((input.heads[device] ?? 0) <= at.seq || at.seq >= limit) continue;
    const copies = new Map<number, Buffer[]>();
    for (const hub of input.hubs) {
      let items: HubRecord[];
      try { items = await hub.get(device, at.seq); } catch { continue; }
      if (!prefetched.has(hub)) prefetched.set(hub, new Map());
      prefetched.get(hub)!.set(device, { after: at.seq, items });
      for (const item of items) {
        const list = copies.get(item.seq) ?? [];
        if (!list.some((blob) => blob.equals(item.blob))) list.push(item.blob);
        copies.set(item.seq, list);
      }
    }
    for (let n = 0; n < SCAN_LIMIT && at.seq < limit; n++) {
      const seq = at.seq + 1;
      let next: SyncRecord | null = null;
      for (const blob of copies.get(seq) ?? []) {
        const record = parseBlob(blob);
        if (record && record.device === device && record.seq === seq && record.prev === at.hash && recordSignatureValid(record, publicKey)) { next = record; break; }
      }
      if (!next) break;
      if (next.layer === "keys") {
        try {
          const body = input.ring.open(next, publicKey, { prev: at.hash, layer: "keys" }, members);
          if (collectMembership(input.ledger, members, device, seq, validateMembershipBody(body, device))) changed = true;
        } catch {
          break; // the walker reports it when it gets here
        }
      }
      at = { seq, hash: recordHash(next) };
      members.scanned[device] = at;
      // A live device's scan head is caught up by the walker in this same run; only a removed
      // device's (whose records past its cutoff the walker never applies) is worth an fsync'd write.
      if (limit !== Infinity) changed = true;
    }
  }
  if (changed) writeSyncState(input.home, input.state);
  return prefetched;
}

/** The walker's hook for an opened `keys` record: validate, then add to the set. A refusal never applies part of it. */
export function applyMembershipRecord(ledger: Ledger, state: SyncState, device: string, seq: number, body: unknown): number {
  const ops = validateMembershipBody(body, device);
  collectMembership(ledger, membersOf(state), device, seq, ops);
  return ops.length;
}

/** What the removals mean for the logs this run walked: refused records and records kept from before a removal arrived. */
export function revocationProblems(ledger: Ledger, state: SyncState, heads: Record<string, number>, mine: string | null): SyncProblem[] {
  const ev = membershipView(membersOf(state));
  const problems: SyncProblem[] = [];
  for (const [device, r] of [...ev.revoked].sort(([a], [b]) => a.localeCompare(b))) {
    if (device === mine) continue;
    const have = state.applied[device]?.seq ?? 0;
    const who = r.by.map((fp) => deviceName(ledger, fp)).join(", ");
    if (have > r.cutoff) {
      const receipt = `sync:kept:${device}:${have}`;
      if (!ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(receipt)) {
        once(ledger, receipt, "SyncRemovedRecordsKept", { device, cutoff: r.cutoff, applied: have });
        problems.push({ hub: "local", device, seq: r.cutoff + 1, kind: "revoked", detail: `${redact(r.name)} was removed by ${who}; its records ${r.cutoff + 1}..${have} had already been applied here before the removal arrived and are kept — other devices refuse them` });
      }
    }
    const head = heads[device] ?? 0;
    if (head > Math.max(r.cutoff, have)) {
      problems.push({ hub: "all", device, seq: Math.max(r.cutoff, have) + 1, kind: "revoked", detail: `${redact(r.name)} was removed by ${who}; its ${head - Math.max(r.cutoff, have)} record(s) after seq ${r.cutoff} are refused` });
    }
  }
  return problems;
}

function deviceName(ledger: Ledger, device: string): string {
  return roster(ledger).members.find((m) => fp8Of(m.fingerprint) === device)?.name ?? device;
}

// ── writing: the membership record and the content key ───────────────────────

export type SealingKey = { epoch: number; key: Buffer; id: KeyId };
export type MembershipOutcome = {
  /** The key content is sealed with this run, or null: removed, or waiting for a key. */
  sealing: SealingKey | null;
  /** A keys record was sealed and queued this run. */
  sealedRecord: boolean;
  removed: Removal[];
  rotated: { epoch: number; id: KeyId; delivered: string[]; pending: string[] } | null;
  shared: number;
};

/**
 * A wrap to one device, or null and a problem: a device whose announced key cannot be wrapped to
 * costs that device its share, never the run (S2 review R1 — keys stored before validation
 * refused small-order points still throw here).
 */
function tryWrap(key: Buffer, id: KeyId, mine: string, device: string, x25519: string, problems: SyncProblem[]): Wrap | null {
  try { return wrapSyncKey(key, id, mine, device, x25519); } catch (err) {
    problems.push({ hub: "local", device, kind: "invalid", detail: `no key can be wrapped to ${device}: its announced X25519 key is unusable (${err instanceof Error ? err.message : String(err)})` });
    return null;
  }
}

function chooseSealing(ring: SyncKeyring, members: MembershipState, mine: string, problems: SyncProblem[]): SealingKey | null {
  const ev = membershipView(members);
  if (ev.revoked.has(mine)) return null;
  for (const info of ev.safe) {
    const key = ring.resolve(info.id, members);
    if (key) return { epoch: info.epoch, key, id: info.id };
  }
  if (ev.safe.length) {
    problems.push({ hub: "local", device: mine, kind: "unresolved", detail: `waiting for the epoch ${ev.safe[0]!.epoch} key from another device (this device's X25519 key is announced); nothing new is sealed until it arrives` });
  }
  return null;
}

function withOps(members: MembershipState, author: string, seq: number, ops: MembershipOp[]): MembershipState {
  return { v: 1, ops: [...members.ops, ...ops.map((op, index) => ({ author, seq, index, op }))], scanned: members.scanned };
}

/**
 * Once per run, after the pull and before content is sealed: announce this
 * device's X25519 key (once), record requested removals with a new epoch key,
 * rotate when no key is left that no removed device holds (after concurrent
 * removals), and share keys with devices that announced late. All of it goes in
 * ONE `keys` record, committed with the same crash protocol as a brain record.
 */
export function maintainMembership(input: { home: string; ledger: Ledger; ring: SyncKeyring; ownHead: number | null; remove?: readonly string[]; problems: SyncProblem[] }): MembershipOutcome {
  const out: MembershipOutcome = { sealing: null, sealedRecord: false, removed: [], rotated: null, shared: 0 };
  const identity = loadIdentity(input.home);
  if (!identity) {
    if (input.remove?.length) throw new Error("no device identity — this home is not paired");
    return out;
  }
  const mine = fp8Of(identity.fingerprint);
  const state = readSyncState(input.home);
  const members = membersOf(state);
  const ev = membershipView(members);
  const me = ev.revoked.get(mine);
  if (me) {
    if (input.remove?.length) throw new Error("this device was removed from the sync group; it cannot remove others");
    const removedRemovers = me.by.filter((fp) => ev.revoked.has(fp)).map((fp) => deviceName(input.ledger, fp));
    // A device removed by a device it removed (a race, or a thief answering its removal):
    // removing that device from one more device reinstates this one (evaluateMembership).
    const hint = removedRemovers.length ? ` ${removedRemovers.join(", ")} ${removedRemovers.length > 1 ? "were" : "was"} removed too; remove ${removedRemovers.length > 1 ? "them" : "it"} from one more device and this device is reinstated.` : " To rejoin, pair again under a new identity.";
    input.problems.push({ hub: "local", device: mine, kind: "removed", detail: `this device was removed from the sync group by ${me.by.map((fp) => deviceName(input.ledger, fp)).join(", ")}; it seals nothing new and cannot read what the others write from now on.${hint}` });
    return out;
  }
  const seq = state.ownSeq + 1;
  const devices = roster(input.ledger).members.filter((m) => m.roles.includes("device"));
  const kicks: Removal[] = [];
  for (const target of input.remove ?? []) {
    const member = devices.find((m) => m.fingerprint === target);
    if (!member) throw new Error(`no paired device has fingerprint ${target}`);
    const device = fp8Of(member.fingerprint);
    if (device === mine) throw new Error("this is the device you are on; remove it from another device");
    // Removed elsewhere already: recording it here too is not a no-op — it adds this device's
    // cutoff, which voids the removed device's answers to its other removal (evaluateMembership).
    if (ev.revoked.get(device)?.by.includes(mine)) throw new Error(`${member.name} was already removed from this device`);
    if (!SHOWABLE.test(member.name)) throw new Error("the device's name cannot be recorded");
    kicks.push({ fingerprint: member.fingerprint, name: member.name, upTo: state.applied[device]?.seq ?? 0 });
  }
  // Announce once membership matters here: a device with an X25519 key (every device
  // paired since S2, and S0 joiners), any membership record seen, or a removal asked
  // for. A group that never used S2 then writes exactly the records S0 wrote, and an
  // S0 peer keeps reading it; an S0 inviter announces at the first rotation and gets
  // the key by a share.
  const active = members.ops.length > 0 || kicks.length > 0 || Boolean(members.paired?.length) || readDeviceX25519(input.home) !== null;
  if (!active) {
    out.sealing = chooseSealing(input.ring, members, mine, input.problems);
    return out;
  }
  const x = deviceX25519(input.home, input.ledger);
  const ops: MembershipOp[] = [];
  if (!ev.announced.has(mine)) {
    const holds = [...ev.keys.values()].filter((k) => k.author !== null && input.ring.resolve(k.id, members)).map((k) => k.id);
    ops.push({ type: "DeviceKeyAnnounced", x25519: x.publicKey, holds });
  }
  let fresh: { id: KeyId; key: Buffer } | null = null;
  if (kicks.length || !ev.safe.length) {
    const epoch = ev.maxEpoch + 1;
    const id = rotatedKeyId(epoch, mine, seq);
    const key = randomBytes(32);
    const after = kicks.length ? evaluateMembership(withOps(members, mine, seq, [{ type: "KeyRotated", epoch, check: "0".repeat(64), removed: kicks, wraps: [] }])) : ev;
    const wraps = [wrapSyncKey(key, id, mine, mine, x.publicKey)];
    const delivered: string[] = [];
    const pending: string[] = [];
    for (const member of [...devices].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))) {
      const device = fp8Of(member.fingerprint);
      if (device === mine || after.revoked.has(device)) continue;
      const announced = after.announced.get(device);
      const wrap = announced ? tryWrap(key, id, mine, device, announced.x25519, input.problems) : null;
      if (wrap) { wraps.push(wrap); delivered.push(member.name); }
      else pending.push(member.name);
    }
    ops.push({ type: "KeyRotated", epoch, check: keyCheck(key, id), removed: kicks, wraps });
    input.ring.remember(id, key);
    fresh = { id, key };
    out.rotated = { epoch, id, delivered, pending };
  }
  // Keys a device paired here was sent: shared once more so its holding is on record everywhere.
  const paired = members.paired ?? [];
  const pairedView = paired.length ? evaluateMembership(withOps(members, mine, seq, ops)) : ev;
  for (const entry of paired) {
    if (entry.device === mine || pairedView.revoked.has(entry.device)) continue;
    for (const id of entry.keys) {
      const info = pairedView.keys.get(id);
      if (!info || info.holders.has(entry.device) || ops.length >= 512) continue;
      const key = input.ring.resolve(id, members);
      if (!key) continue;
      const wrap = tryWrap(key, id, mine, entry.device, entry.x25519, input.problems);
      if (!wrap) break; // the same key fails for every id: skip this device for the run
      ops.push({ type: "KeyShared", key: id, wrap });
      out.shared++;
    }
  }
  // Keys a device that announced late does not hold yet (every epoch: it needs them to read history).
  const view = evaluateMembership(withOps(members, mine, seq, ops));
  for (const [device, announced] of [...view.announced].sort(([a], [b]) => a.localeCompare(b))) {
    if (device === mine || view.revoked.has(device)) continue;
    for (const info of view.keys.values()) {
      if (info.author === null || info.holders.has(device) || ops.length >= 512) continue;
      const key = fresh?.id === info.id ? fresh.key : input.ring.resolve(info.id, members);
      if (!key) continue;
      const wrap = tryWrap(key, info.id, mine, device, announced.x25519, input.problems);
      if (!wrap) break; // the same key fails for every id: skip this device for the run
      ops.push({ type: "KeyShared", key: info.id, wrap });
      out.shared++;
    }
  }
  if (ops.length) {
    // Same rule as a brain record: a seq the queue or a hub already holds is never sealed again.
    if (existsSync(queuePath(input.home, mine, seq)) || (input.ownHead !== null && input.ownHead >= seq)) {
      input.problems.push({ hub: "local", device: mine, seq, kind: "conflict", detail: `seq ${seq} is already held elsewhere while sync state is at ${state.ownSeq}; no membership record is sealed so no sequence is reused` });
      if (kicks.length) throw new Error("the removal could not be recorded: this device's sync state is behind its own log (see the conflict above)");
      return out;
    }
    const record = sealRecord({ device: mine, seq, prev: state.ownPrev, epoch: 1, layer: "keys" }, { ops, events: [] }, input.ring.base(), identity.privateKey);
    const bytes = Buffer.byteLength(JSON.stringify(record));
    if (bytes > MAX_BLOB_BYTES) {
      input.problems.push({ hub: "local", device: mine, seq, kind: "invalid", detail: `keys record would be ${bytes} bytes, larger than the ${MAX_BLOB_BYTES}-byte record limit; it was not sealed` });
      if (kicks.length) throw new Error("the removal could not be recorded: its membership record exceeds the sync record limit");
      return out;
    }
    const pending: PendingRecord = { record, opTypes: ops.map((op) => op.type), events: 0 };
    state.ownSeq = seq;
    state.ownPrev = recordHash(record);
    collectMembership(input.ledger, members, mine, seq, ops, false);
    members.paired = [];
    state.pending = pending;
    // The commit point: the seq, the record's bytes and the new key's self-wrap in one atomic rename.
    writeSyncState(input.home, state);
    writeQueued(input.home, record);
    ops.forEach((op, index) => once(input.ledger, `sync:op:${mine}:${seq}:${index}`, "SyncOpOriginated", { device: mine, seq, index, type: op.type }));
    once(input.ledger, `sync:queued:${mine}:${seq}`, "SyncRecordQueued", { device: mine, seq, layer: "keys", ops: ops.length, events: 0 });
    for (const kick of kicks) once(input.ledger, `sync:removed:${fp8Of(kick.fingerprint)}:${mine}:${seq}`, "SyncDeviceRemoved", { name: kick.name, fingerprint: kick.fingerprint, upTo: kick.upTo, epoch: out.rotated?.epoch });
    state.pending = null;
    writeSyncState(input.home, state);
    if (fresh) { try { input.ring.keys.setKey?.(fresh.id, fresh.key); } catch { /* derivable from its self-wrap */ } }
    out.sealedRecord = true;
    out.removed = kicks;
  } else if (paired.length) {
    members.paired = [];
    writeSyncState(input.home, state);
  }
  out.sealing = chooseSealing(input.ring, members, mine, input.problems);
  if (out.sealing) {
    try {
      const settings = readSyncSettings(input.home);
      // Informational since S2 (keys decide the epoch); kept current for `sync status` and older readers.
      if (settings.epoch !== out.sealing.epoch) writeSyncSettings(input.home, { ...settings, epoch: out.sealing.epoch }, input.ledger);
    } catch { /* sync.json is read again by the next run */ }
  }
  return out;
}

// ── pairing ───────────────────────────────────────────────────────────────────

/** Every epoch key this device can hand a joiner, with the base key. Without state, the base key alone (S0). */
export function pairKeyring(home: string, ledger: Ledger, keys: SyncKeyStore): PairKeyring {
  const base = keys.get();
  if (!base) throw new Error(`sync key is unavailable from ${keys.description}`);
  let members: MembershipState;
  try { members = membersOf(readSyncState(home)); } catch { return { base, keys: [] }; }
  const identity = loadIdentity(home);
  const ring = new SyncKeyring({ home, ledger, keys, self: identity ? fp8Of(identity.fingerprint) : null });
  const out: PairKeyring["keys"] = [];
  for (const info of membershipView(members).keys.values()) {
    if (info.author === null) continue;
    const key = ring.resolve(info.id, members);
    if (key) out.push({ id: info.id, key });
  }
  return { base, keys: out };
}

/** Remember a device paired here after a rotation: the keys it was sent and the X25519 key its signed request named. */
export function recordPairedHolder(home: string, fingerprint: string, x25519: string, keys: KeyId[]): void {
  if (!keys.length || !isX25519PublicKey(x25519)) return;
  const state = readSyncState(home);
  const members = membersOf(state);
  const device = fp8Of(fingerprint);
  members.paired = [...(members.paired ?? []).filter((p) => p.device !== device), { device, x25519, keys }];
  writeSyncState(home, state);
}

/** The revocation a removal recorded for this fingerprint, if any. Pairing refuses such a device: a removed device never comes back. */
export function removalOf(home: string, fingerprint: string): Revocation | null {
  let state: SyncState;
  try { state = readSyncState(home); } catch { return null; }
  return membershipView(membersOf(state)).revoked.get(fp8Of(fingerprint)) ?? null;
}
