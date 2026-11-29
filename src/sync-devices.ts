/**
 * `opengate devices list | remove` (S2, 03.10). The command bodies live here so
 * cli.ts only dispatches; the removal itself is one `syncNow` run with `remove`,
 * under the home's sync lock, after the membership pre-scan (sync-members.ts).
 */
import type { Ledger } from "./ledger.ts";
import { syncNow, type SyncResult } from "./sync-engine.ts";
import type { SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-keys.ts";
import { fp8Of, membersOf, membershipView, type Evaluation } from "./sync-members.ts";
import { readSyncSettings, readSyncState } from "./sync-state.ts";
import { redact } from "./redact.ts";
import { loadIdentity, roster, type Member } from "./team.ts";

function devicesOf(ledger: Ledger): Member[] {
  return roster(ledger).members.filter((m) => m.roles.includes("device"));
}

function evaluation(home: string): Evaluation | null {
  try { return membershipView(membersOf(readSyncState(home))); } catch { return null; }
}

/** A device by its exact name, or by its fingerprint (colons optional) or a unique prefix of at least 8 hex characters. */
export function resolveDevice(ledger: Ledger, target: string): Member {
  const devices = devicesOf(ledger);
  const byName = devices.filter((m) => m.name === target);
  if (byName.length === 1) return byName[0]!;
  const hex = target.toLowerCase().replaceAll(":", "");
  if (/^[a-f0-9]{8,64}$/.test(hex)) {
    const matches = devices.filter((m) => m.fingerprint.replaceAll(":", "").startsWith(hex));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`${target} matches ${matches.length} devices; give more of the fingerprint`);
  }
  throw new Error(`no paired device named or fingerprinted ${target} — see \`opengate devices list\``);
}

export function describeDevices(home: string, ledger: Ledger): string[] {
  const me = loadIdentity(home)?.fingerprint;
  const ev = evaluation(home);
  const name = (fp8: string): string => devicesOf(ledger).find((m) => fp8Of(m.fingerprint) === fp8)?.name ?? fp8;
  const lines = devicesOf(ledger).map((m) => {
    const removed = ev?.revoked.get(fp8Of(m.fingerprint));
    const status = removed
      ? `removed by ${removed.by.map(name).join(", ")} — its records after #${removed.cutoff} are refused, it reads nothing new`
      : m.fingerprint === me ? "this device" : "";
    return `  ${m.fingerprint === me ? "* " : "  "}${m.name.padEnd(16)} ${m.fingerprint}${status ? `  ${status}` : ""}`;
  });
  if (!lines.length) return ["  (no paired devices)"];
  const current = ev?.safe[0];
  if (current && current.epoch > 1) lines.push(`  key epoch ${current.epoch} — no removed device holds it`);
  return lines;
}

export type RemoveInput = {
  home: string; ledger: Ledger; target: string | undefined;
  keys?: SyncKeyStore; hubs?: SyncHub[];
  yes: boolean; tty: boolean; ask: (question: string) => Promise<boolean>;
};

/** Resolve, confirm, then remove in one sync run. Returns the lines to print. */
export async function removeDevice(input: RemoveInput): Promise<{ lines: string[]; result: SyncResult | null }> {
  if (!input.target || input.target.startsWith("--")) throw new Error("Usage: opengate devices remove <name|fingerprint> [--yes]");
  const device = resolveDevice(input.ledger, input.target);
  if (device.fingerprint === loadIdentity(input.home)?.fingerprint) throw new Error("this is the device you are on; remove it from another device");
  const ev = evaluation(input.home);
  const mine = loadIdentity(input.home);
  const earlier = ev?.revoked.get(fp8Of(device.fingerprint));
  if (earlier && mine && earlier.by.includes(fp8Of(mine.fingerprint))) throw new Error(`${device.name} was already removed from this device`);
  const question = earlier
    ? `"${device.name}" (${device.fingerprint}) was already removed by another device. Record the removal here too? Its answers to that removal stop counting.`
    : `Remove "${device.name}" (${device.fingerprint}) from the sync group? It keeps what it already has, reads nothing written from now on, and its new records are refused.`;
  if (!input.yes) {
    if (!input.tty) return { lines: [question, "No terminal to ask on, so nothing was removed. Run with --yes to remove without asking."], result: null };
    if (!(await input.ask(question))) return { lines: ["Nothing was removed."], result: null };
  }
  const result = await syncNow({ home: input.home, ledger: input.ledger, keys: input.keys, hubs: input.hubs, remove: [device.fingerprint] });
  if (result.problems.some((p) => p.kind === "busy")) throw new Error("another sync run is in progress; nothing was removed — try again in a moment");
  const rotated = result.membership?.rotated;
  const lines = [`Removed ${device.name} (${device.fingerprint}).`];
  if (rotated) {
    lines.push(`New key: epoch ${rotated.epoch}${rotated.delivered.length ? `, delivered to ${rotated.delivered.join(", ")}` : ""}.`);
    if (rotated.pending.length) {
      lines.push(`Waiting for ${rotated.pending.join(", ")}: no X25519 key announced yet. Each gets the key from any device that holds it after its next sync — keep this device syncing until then.`);
    }
  }
  // A server hub keeps admitting the removed key until its host deauthorizes it; only the
  // epoch key protects the data until then (W9 live, 03.10). No hub endpoint for this yet.
  const serverHubs = readSyncSettings(input.home).hubs.filter((h) => /^https?:\/\//.test(h));
  if (serverHubs.length) {
    lines.push(`On the host of ${serverHubs.join(", ")} also run: opengate hub deauthorize ${device.fingerprint} --dir <that hub's --dir> — until then the hub still accepts the removed device's requests (it can read only ciphertext it cannot open).`);
    try {
      input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "HubDeauthorizeSuggested", payload: { fingerprint: device.fingerprint, hubs: serverHubs.map((h) => redact(h)) } });
    } catch { /* the removal already happened; a failed receipt must not undo it */ }
  }
  const unreachable = result.problems.filter((p) => p.kind === "unreachable");
  if (unreachable.length && result.queued) lines.push(`The removal is queued (${result.queued} record(s)); the other devices learn of it when a hub is reachable.`);
  for (const p of result.problems) if (p.kind !== "unreachable") lines.push(`  ${p.kind}: ${p.device ?? p.hub}${p.seq ? `/${p.seq}` : ""} — ${p.detail}`);
  return { lines, result };
}
