#!/usr/bin/env node
// Sync S3 ledger layer: what shipping a real ledger costs per day, measured.
//
//   node scripts/ledger-layer-measure.mjs [--db <ledger.db>] [--days 14] [--out <copy dir>]
//
// The source database is opened READ-ONLY and copied with `VACUUM INTO` (a
// consistent snapshot; the live ledger is never written). The copy is then read
// with the same code the layer uses (`ledgerBatch`: originated events only,
// redacted) and every batch is sealed exactly as a record (`sealRecord`, gzip
// inside AES-256-GCM, base64 in JSON). Printed: per day the events shipped, the
// redacted JSON before compression, the gzip size, the bytes a hub stores, the
// record count and the build time. Numbers only — no event content is printed.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";

const { Ledger } = await import("../src/ledger.ts");
const { ledgerBatch } = await import("../src/sync-layers.ts");
const { sealRecord } = await import("../src/sync-record.ts");

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const source = arg("db", join(process.env.OPENGATE_HOME ?? join(homedir(), ".opengate"), "ledger.db"));
const days = Number(arg("days", "14"));
const outDir = arg("out", join(process.cwd(), ".ledger-measure"));
mkdirSync(outDir, { recursive: true });
const copy = join(outDir, "ledger-copy.db");
rmSync(copy, { force: true });

const t0 = performance.now();
const ro = new DatabaseSync(source, { readOnly: true });
ro.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
ro.close();
const copyMs = performance.now() - t0;

const ledger = new Ledger(copy);
const db = ledger.database;
const sealed = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload LIKE 'enc:v1:%'").get()).n;
const total = (db.prepare("SELECT COUNT(*) AS n FROM events").get()).n;
const key = randomBytes(32);
const { privateKey } = generateKeyPairSync("ed25519");
const fmt = (b) => (b / 1024 / 1024).toFixed(2);

const end = new Date();
end.setUTCHours(0, 0, 0, 0);
const rows = [];
for (let d = days; d >= 1; d--) {
  const from = new Date(end.getTime() - d * 86_400_000).toISOString();
  const to = new Date(end.getTime() - (d - 1) * 86_400_000).toISOString();
  const bounds = db.prepare("SELECT MIN(id) AS lo, MAX(id) AS hi, COUNT(*) AS n FROM events WHERE ts >= ? AND ts < ?").get(from, to);
  if (!bounds.n) continue;
  let cursor = bounds.lo - 1;
  let events = 0; let raw = 0; let gz = 0; let wire = 0; let records = 0;
  const t = performance.now();
  for (;;) {
    const batch = ledgerBatch(ledger, "0badc0de", cursor, { untilId: bounds.hi });
    if (!batch.events.length) break;
    const body = { ops: [], events: batch.events };
    const json = Buffer.from(JSON.stringify(body));
    raw += json.length;
    gz += gzipSync(json).length;
    const record = sealRecord({ device: "0badc0de", seq: records + 1, prev: null, epoch: 1, layer: "ledger" }, body, key, privateKey);
    wire += Buffer.byteLength(JSON.stringify(record));
    events += batch.events.length;
    records++;
    cursor = batch.last;
  }
  rows.push({ day: from.slice(0, 10), all: bounds.n, events, raw, gz, wire, records, ms: performance.now() - t });
}
ledger.close();
rmSync(copy, { force: true });

console.log(`source: ${total} events (${sealed} with a sealed payload — shipped as "[encrypted]" without OPENGATE_KEY), snapshot ${copyMs.toFixed(0)} ms`);
console.log("day         events  shipped  raw MiB  gzip MiB  hub MiB  ratio  records  build ms");
for (const r of rows) {
  console.log(`${r.day}  ${String(r.all).padStart(6)}  ${String(r.events).padStart(7)}  ${fmt(r.raw).padStart(7)}  ${fmt(r.gz).padStart(8)}  ${fmt(r.wire).padStart(7)}  ${(r.raw / Math.max(1, r.gz)).toFixed(1).padStart(5)}  ${String(r.records).padStart(7)}  ${r.ms.toFixed(0).padStart(8)}`);
}
const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
const sorted = (k) => rows.map((r) => r[k]).sort((a, b) => a - b);
const median = (k) => { const s = sorted(k); return s.length ? s[Math.floor(s.length / 2)] : 0; };
console.log(`\n${rows.length} days: raw ${fmt(sorted("raw")[0] ?? 0)}–${fmt(sorted("raw").at(-1) ?? 0)} MiB/day (median ${fmt(median("raw"))}), hub ${fmt(sorted("wire")[0] ?? 0)}–${fmt(sorted("wire").at(-1) ?? 0)} MiB/day (median ${fmt(median("wire"))}), gzip ratio ${(sum("raw") / Math.max(1, sum("gz"))).toFixed(1)}×, wire/raw ${(sum("wire") / Math.max(1, sum("raw")) * 100).toFixed(1)} %`);
