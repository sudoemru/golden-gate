import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Ledger } from "./ledger.ts";
import { redactValue } from "./redact.ts";
import { emptyBrainState, type BrainState } from "./sync-ops.ts";
import type { LayerState } from "./sync-layers.ts";
import type { SyncRecord } from "./sync-record.ts";
import { MAX_BLOB_BYTES } from "./sync-limits.ts";
import type { ResumeState } from "./sync-resume.ts";

export type SyncSettings = { deviceName: string; hubs: string[]; epoch: number };
export type AppliedHead = { seq: number; hash: string | null };
/**
 * A sealed record whose seq is already spent. It is written into state.json in
 * the same atomic rename that advances `ownSeq`, BEFORE the queue file exists:
 * a crash at any point then leaves either nothing sealed or these exact bytes,
 * so a sequence number is never sealed twice (29.09 review, finding 4).
 */
export type PendingRecord = { record: SyncRecord; opTypes: string[]; events: number };
/** `resume`: sessions already handed off (sync-resume.ts). `layers`: per-layer cursors and heads of the S3 layers (sync-layers.ts); absent until a layer first runs. */
export type SyncState = { v: 1; ownSeq: number; ownPrev: string | null; applied: Record<string, AppliedHead>; brain: BrainState; pending?: PendingRecord | null; resume?: ResumeState; layers?: LayerState };

export const settingsPath = (home: string): string => join(home, "sync.json");
export const statePath = (home: string): string => join(home, "sync", "state.json");
export const queueDir = (home: string): string => join(home, "sync", "queue");

export function defaultSyncState(): SyncState {
  return { v: 1, ownSeq: 0, ownPrev: null, applied: {}, brain: emptyBrainState() };
}

export function readSyncSettings(home: string): SyncSettings {
  if (!existsSync(settingsPath(home))) throw new Error(`sync is not configured: ${settingsPath(home)} does not exist`);
  const raw = JSON.parse(readFileSync(settingsPath(home), "utf8")) as Partial<SyncSettings>;
  if (!raw.deviceName?.trim()) throw new Error("sync.json needs deviceName");
  if (!Array.isArray(raw.hubs) || !raw.hubs.length || raw.hubs.some((h) => typeof h !== "string" || !h)) throw new Error("sync.json needs at least one hub");
  if (!Number.isSafeInteger(raw.epoch) || Number(raw.epoch) < 1) throw new Error("sync.json has an invalid epoch");
  return { deviceName: raw.deviceName, hubs: [...new Set(raw.hubs)], epoch: Number(raw.epoch) };
}

// Crash-safe replace: fsync the temp before the rename, the directory after
// (best effort), and sweep temp files an earlier crash left behind (30.09 review 3, hub 7).
function atomicJson(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prefix = `${basename(path)}.tmp-`;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      try { if (Date.now() - statSync(join(dir, name)).mtimeMs > 3_600_000) unlinkSync(join(dir, name)); } catch { /* raced */ }
    }
  } catch { /* sweeping is best effort */ }
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmp, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  try { const d = openSync(dir, "r"); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* directory fsync is best effort */ }
}

export function writeSyncSettings(home: string, settings: SyncSettings, ledger?: Ledger): void {
  if (!settings.deviceName.trim() || !settings.hubs.length || !Number.isSafeInteger(settings.epoch) || settings.epoch < 1) throw new Error("invalid sync settings");
  // Keys this writer does not own (`agent` — sync-agent.ts; S3 "policy", "layers") are the operator's; a hub or epoch change must not drop them.
  let kept: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(settingsPath(home), "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) kept = raw as Record<string, unknown>;
  } catch { /* no file yet, or a broken one: write the known keys only */ }
  atomicJson(settingsPath(home), { ...kept, deviceName: settings.deviceName.trim(), hubs: [...new Set(settings.hubs)], epoch: settings.epoch });
  ledger?.append({ agent: "opengate", sessionId: "sync", eventType: "SyncSettingsChanged", payload: redactValue({ deviceName: settings.deviceName, hubs: settings.hubs, epoch: settings.epoch }) });
}

export function readSyncState(home: string): SyncState {
  if (!existsSync(statePath(home))) return defaultSyncState();
  const state = JSON.parse(readFileSync(statePath(home), "utf8") as string) as SyncState;
  if (state.v !== 1 || !Number.isSafeInteger(state.ownSeq) || !state.brain || !state.applied) throw new Error("sync state is malformed");
  return state;
}

export function writeSyncState(home: string, state: SyncState): void { atomicJson(statePath(home), state); }

export function queuedRecords(home: string): Array<{ device: string; seq: number; path: string }> {
  const root = queueDir(home);
  if (!existsSync(root)) return [];
  const out: Array<{ device: string; seq: number; path: string }> = [];
  for (const device of readdirSync(root)) {
    if (!/^[a-f0-9]{8}$/.test(device)) continue;
    const dir = join(root, device);
    for (const file of readdirSync(dir)) {
      const match = /^(\d+)\.ogr$/.exec(file);
      if (match) out.push({ device, seq: Number(match[1]), path: join(dir, file) });
    }
  }
  return out.sort((a, b) => a.device.localeCompare(b.device) || a.seq - b.seq);
}

export const sentDir = (home: string): string => join(home, "sync", "sent");

export function sentPath(home: string, device: string, seq: number): string {
  return join(sentDir(home), device, `${seq}.ogr`);
}

/** The archived bytes of one of this device's delivered records, or null. */
export function readSent(home: string, device: string, seq: number): Buffer | null {
  try { return readFileSync(sentPath(home, device, seq)); } catch { return null; }
}

/**
 * Move a delivered queue file into the local archive (30.09 review 3, hub 1):
 * a hub that later loses the record can be refilled from these exact bytes.
 * Never rewritten — an archive slot holding other bytes keeps them and reports `conflict`.
 */
export function archiveSent(home: string, device: string, seq: number, from: string): "archived" | "conflict" {
  const path = sentPath(home, device, seq);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let result: "archived" | "conflict" = "archived";
  try {
    linkSync(from, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (!readFileSync(path).equals(readFileSync(from))) result = "conflict";
  }
  unlinkSync(from);
  return result;
}

export function queuePath(home: string, device: string, seq: number): string {
  return join(queueDir(home), device, `${seq}.ogr`);
}

/**
 * Put a sealed record in the push queue. Temp file + hard link, like the folder
 * hub: a killed writer leaves a temp or the whole file, never a truncated slot.
 * The same bytes already queued is success; different bytes is refused.
 */
export function writeQueued(home: string, record: SyncRecord): void {
  const path = queuePath(home, record.device, record.seq);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const bytes = JSON.stringify(record);
  if (Buffer.byteLength(bytes) > MAX_BLOB_BYTES) throw new Error("record is larger than the push queue limit");
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
  try {
    linkSync(tmp, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (readFileSync(path, "utf8") !== bytes) throw new Error(`the queue already holds a different record at ${record.device}/${record.seq}`);
  } finally {
    unlinkSync(tmp);
  }
}
