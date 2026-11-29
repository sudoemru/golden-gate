/**
 * Cross-device search (sync S3): which brain items came from another device,
 * so `opengate search` can mark them with the device's name and
 * `--this-device` can leave them out.
 *
 * The answer comes from the receipts the brain layer already writes when it
 * creates an entity from a peer's op (`SyncFactAdded`/`SyncNoteAdded`/
 * `SyncTaskOpened`, sync-ops.ts): their agent is `device:<name>@<fp8>` and their
 * payload names the local id. They are found through the `source_uuid` index
 * (`sync:op:` prefix), never by scanning the ledger. Events from another
 * device are marked in search.ts itself (imported `SyncEvent` rows by their
 * agent, ledger-layer rows by `sync_foreign_events.device_name`).
 */
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import type { SearchHit } from "./search.ts";

const KIND_OF: Record<string, string> = { SyncFactAdded: "memory", SyncNoteAdded: "note", SyncTaskOpened: "task" };
const AGENT = /^device:(.+)@([a-f0-9]{8})$/;

/** `"memory#12" → "laptop"` for every fact, note and task this device took from another one. */
export function deviceOrigins(ledger: Ledger): Map<string, string> {
  const ids = (ledger.database.prepare(
    "SELECT id FROM events WHERE source_uuid >= 'sync:op:' AND source_uuid < 'sync:op;' AND event_type IN ('SyncFactAdded', 'SyncNoteAdded', 'SyncTaskOpened')",
  ).all() as Array<{ id: number }>).map((r) => r.id);
  const out = new Map<string, string>();
  for (const event of ledger.getMany(ids)) {
    const kind = KIND_OF[event.eventType];
    const name = AGENT.exec(event.agent)?.[1];
    if (!kind || !name) continue;
    let localId: unknown;
    try { localId = (JSON.parse(event.payload ?? "{}") as { localId?: unknown }).localId; } catch { continue; }
    if (Number.isSafeInteger(localId)) out.set(`${kind}#${String(localId)}`, redact(name));
  }
  return out;
}

/** For hits that did not pass through `search()` with origins (the by-meaning half of hybrid search). */
export function markDevices(hits: SearchHit[], origins: ReadonlyMap<string, string>, thisDevice = false): SearchHit[] {
  const marked = hits.map((hit) => (hit.device !== undefined || !origins.has(`${hit.kind}#${hit.id}`) ? hit : { ...hit, device: origins.get(`${hit.kind}#${hit.id}`)! }));
  return thisDevice ? marked.filter((hit) => hit.device === undefined && hit.kind !== "peer-event") : marked;
}
