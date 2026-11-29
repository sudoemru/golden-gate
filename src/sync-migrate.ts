/**
 * `opengate sync migrate --to <hub> [--replace]` — copy every record from the current hubs to a new one.
 *
 * Records are already sealed (AES-256-GCM, Ed25519, hash chain), so they are copied exactly as stored: no
 * re-encryption, no re-signing. A record the target already holds is skipped, but its bytes must equal the
 * source's (a different record under the same (device, seq) is a conflict and stops the migration). After the
 * copy the target is read back and compared record by record; only then is it added to sync.json (or, with
 * --replace, put in place of the old hubs). Pairing mailboxes are not copied: they are single-use.
 */
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { hubFromAddress, type SyncHub } from "./sync-hub.ts";
import { readSyncSettings, writeSyncSettings } from "./sync-state.ts";

export type MigrateResult = { target: string; copied: number; skipped: number; verified: number; sources: string[]; hubs: string[]; changed: boolean };

const message = (err: unknown): string => redact(err instanceof Error ? err.message : String(err));

export async function migrateHubs(input: { home: string; ledger: Ledger; to: string; replace?: boolean; sources?: SyncHub[]; target?: SyncHub }): Promise<MigrateResult> {
  const settings = readSyncSettings(input.home);
  const target = input.target ?? hubFromAddress(input.to, undefined, { home: input.home });
  const sources = (input.sources ?? settings.hubs.map((a) => hubFromAddress(a, undefined, { home: input.home }))).filter((h) => h.address !== target.address);
  if (!sources.length) throw new Error("there is no other hub to copy from");

  // 1. Read every source. A source that cannot be read is fatal under --replace (its records would be lost) and
  //    a reported gap otherwise.
  const wanted = new Map<string, Buffer>(); // "device/seq" -> bytes
  const readable: string[] = [];
  for (const source of sources) {
    try {
      const heads = await source.heads();
      for (const device of Object.keys(heads)) {
        for (const r of await source.get(device, 0)) {
          const id = `${device}/${r.seq}`;
          const seen = wanted.get(id);
          if (seen && !seen.equals(r.blob)) throw new Error(`hubs disagree about record ${id}; refusing to migrate (a different record under the same sequence)`);
          wanted.set(id, r.blob);
        }
      }
      readable.push(source.address);
    } catch (err) {
      if (input.replace || (err instanceof Error && /disagree/.test(err.message))) throw new Error(`cannot read ${redact(source.address)}: ${message(err)}`);
      input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncMigrateSourceSkipped", payload: { hub: redact(source.address), error: message(err) } });
    }
  }
  if (!readable.length) throw new Error("no source hub could be read");

  // 2. Copy what the target lacks; what it has must be byte-identical.
  const byDevice = new Map<string, number[]>();
  for (const id of wanted.keys()) { const [d, s] = id.split("/"); byDevice.set(d!, [...(byDevice.get(d!) ?? []), Number(s)]); }
  let copied = 0, skipped = 0;
  for (const [device, seqs] of byDevice) {
    const have = new Set(await target.list(device));
    const present = new Map((await target.get(device, 0)).map((r) => [r.seq, r.blob]));
    for (const seq of seqs.sort((a, b) => a - b)) {
      const bytes = wanted.get(`${device}/${seq}`)!;
      if (have.has(seq)) {
        const there = present.get(seq);
        if (there && !there.equals(bytes)) throw new Error(`the new hub already holds a different record ${device}/${seq}; refusing to migrate`);
        skipped++;
        continue;
      }
      await target.put(device, seq, bytes);
      copied++;
    }
  }

  // 3. Verify by reading the target back: heads and bytes.
  const targetHeads = await target.heads();
  let verified = 0;
  for (const [device, seqs] of byDevice) {
    const head = Math.max(...seqs);
    if ((targetHeads[device] ?? 0) < head) throw new Error(`verification failed: the new hub's head for ${device} is behind (${targetHeads[device] ?? 0} < ${head})`);
    const back = new Map((await target.get(device, 0)).map((r) => [r.seq, r.blob]));
    for (const seq of seqs) {
      const got = back.get(seq);
      if (!got || !got.equals(wanted.get(`${device}/${seq}`)!)) throw new Error(`verification failed: record ${device}/${seq} on the new hub differs from the source`);
      verified++;
    }
  }

  // 4. Only now does the configuration change.
  const hubs = input.replace ? [target.address] : [...new Set([...settings.hubs, target.address])];
  const changed = hubs.length !== settings.hubs.length || hubs.some((h, i) => h !== settings.hubs[i]);
  if (changed) writeSyncSettings(input.home, { ...settings, hubs }, input.ledger);
  const result: MigrateResult = { target: redact(target.address), copied, skipped, verified, sources: readable.map(redact), hubs: hubs.map(redact), changed };
  input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncHubMigrated", payload: { ...result, replace: Boolean(input.replace) } });
  return result;
}
