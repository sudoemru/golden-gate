// W9 helper: runs inside the READER container. Polls the local ledger's tasks table every 5 ms and
// prints "<marker> <epoch-ms first seen>" for W9-LAT-<n> markers. Usage: node w9-latency-poll.mjs <count> <timeout-s>
import { DatabaseSync } from "node:sqlite";
const count = Number(process.argv[2] ?? 10), timeout = Number(process.argv[3] ?? 120) * 1000;
const db = new DatabaseSync(`${process.env.HOME}/.opengate/ledger.db`, { readOnly: true });
const seen = new Map(); const start = Date.now();
while (seen.size < count && Date.now() - start < timeout) {
  for (const r of db.prepare("select content from tasks where content like 'W9-LAT-%'").all()) {
    const m = /^W9-LAT-(\d+)/.exec(r.content);
    if (m && !seen.has(m[1])) seen.set(m[1], Date.now());
  }
  await new Promise((r) => setTimeout(r, 5));
}
for (const [k, v] of seen) console.log(`${k} ${v}`);
