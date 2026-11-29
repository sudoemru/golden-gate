/**
 * The worker half of the panel's chain check (panel-web-data.ts `chainStatus`): `Ledger.verify()` walks every row of a
 * large ledger (about 15 s on 120k events) and is synchronous, so it runs here, where it cannot freeze the panel's server.
 * Opens its own connection to the same file; reads only.
 */
import { parentPort, workerData } from "node:worker_threads";
import { Ledger } from "./ledger.ts";

const port = parentPort!;
let ledger: Ledger | null = null;
try {
  ledger = new Ledger((workerData as { dbPath?: string } | null)?.dbPath);
  const v = ledger.verify();
  port.postMessage({ ok: true, result: { ok: v.ok, count: v.count, brokenAtId: v.brokenAtId, unverifiable: v.unverifiable } });
} catch (err) {
  port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
} finally {
  ledger?.close();
}
