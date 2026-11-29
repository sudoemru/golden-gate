/**
 * The worker half of the panel's Friction page (panel-web-data.ts `frictionView`): friction + coach walk every event of the
 * window (about 16 s on 120k events, synchronous), so they run here, off the server's thread. Reads only; opens its own
 * connection to the same ledger file and a window of 2 x days (coach compares with the period before).
 */
import { parentPort, workerData } from "node:worker_threads";
import { Ledger } from "./ledger.ts";
import { computeFriction } from "./panel-web-data.ts";

const port = parentPort!;
const w = workerData as { dbPath?: string; now: number; days: number };
let ledger: Ledger | null = null;
try {
  ledger = new Ledger(w.dbPath);
  const since = new Date(w.now - 2 * w.days * 86_400_000).toISOString();
  port.postMessage({ ok: true, result: computeFriction(ledger, ledger.eventsSince(since), w.now, w.days) });
} catch (err) {
  port.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) });
} finally {
  ledger?.close();
}
