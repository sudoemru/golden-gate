// Measures the live panel: memory and CPU of the server process, SSE latency, snapshot time.
//   node scripts/live-bench.mjs [events=10000] [seconds=10] [ratePerSec=20] [clients=3]
// Runs entirely in a temp OPENGATE_HOME; never touches ~/.opengate. Needs a Node that can run .ts directly.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const N = Number(process.argv[2] ?? 10000), SECS = Number(process.argv[3] ?? 10), RATE = Number(process.argv[4] ?? 20), CLIENTS = Number(process.argv[5] ?? 3);
const home = mkdtempSync(join(tmpdir(), "og-livebench-"));
const dbPath = join(home, "ledger.db");
const root = new URL("..", import.meta.url).pathname;
const { Ledger } = await import(new URL("../src/ledger.ts", import.meta.url));

const ledger = new Ledger(dbPath);
const decisions = ["allow", "allow", "allow", "allow", "allow", "allow", "allow", "allow", "deny", "ask"];
let t0 = Date.now();
for (let i = 0; i < N; i++) {
  const agent = i % 3 === 0 ? "claude-code" : i % 3 === 1 ? "codex" : "hermes";
  if (i % 4 === 3) ledger.append({ agent, sessionId: `s${i % 7}`, eventType: "PostToolUse", toolName: "Bash", payload: { tool_response: "ok" } });
  else ledger.append({ agent, sessionId: `s${i % 7}`, eventType: "GateDecision", toolName: "Bash", payload: { decision: decisions[i % 10], reason: "bench", summary: `Bash: echo ${i}`, rule: null } });
}
console.log(`ledger: ${N} events built in ${Date.now() - t0} ms`);

const child = spawn(process.execPath, ["--input-type=module", "-e", `
  const { serveLive } = await import(${JSON.stringify(new URL("../src/live.ts", import.meta.url).href)});
  const h = await serveLive({ port: 0, dbPath: ${JSON.stringify(dbPath)}, home: ${JSON.stringify(home)} });
  console.log("URL " + h.url);
`], { cwd: root, env: { ...process.env, OPENGATE_HOME: home, HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "pipe", "inherit"] });
const url = await new Promise((res) => child.stdout.on("data", (d) => { const m = /URL (\S+)/.exec(String(d)); if (m) res(m[1]); }));
const base = url.split("/?")[0], token = url.split("t=")[1];

const rss = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"))[1]) / 1024;
const cpu = () => { const f = readFileSync(`/proc/${child.pid}/stat`, "utf8").split(") ")[1].split(" "); return (Number(f[11]) + Number(f[12])) / 100; }; // seconds
const pct = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : NaN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { events: N };

out.rssStartMB = +rss().toFixed(1);
t0 = performance.now(); await (await fetch(`${base}/api/snapshot?t=${token}`)).json(); out.snapshotColdMs = +(performance.now() - t0).toFixed(1);
t0 = performance.now(); await (await fetch(`${base}/api/snapshot?t=${token}`)).json(); out.snapshotWarmMs = +(performance.now() - t0).toFixed(1);
const lat = [];
for (let i = 0; i < 20; i++) { t0 = performance.now(); await (await fetch(`${base}/api/recent?n=40&t=${token}`)).json(); lat.push(performance.now() - t0); }
out.recentMsP50 = +pct(lat, 0.5).toFixed(1);

// idle, no clients
let c0 = cpu(); await sleep(5000); out.cpuIdleNoClientsPct = +(((cpu() - c0) / 5) * 100).toFixed(2);
// idle, clients attached (the tail poller runs)
const sentAt = new Map(), latencies = [];
const ac = new AbortController();
for (let c = 0; c < CLIENTS; c++) {
  const r = await fetch(`${base}/api/stream?t=${token}`, { signal: ac.signal });
  (async () => {
    const dec = new TextDecoder(); let buf = "";
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        const m = /^id: (\d+)/m.exec(frame);
        if (m && sentAt.has(+m[1])) latencies.push(performance.now() - sentAt.get(+m[1]));
      }
    }
  })().catch(() => {});
}
await sleep(500);
c0 = cpu(); await sleep(5000); out.cpuIdleWithClientsPct = +(((cpu() - c0) / 5) * 100).toFixed(2);
// load: RATE events/s
c0 = cpu(); const rss0 = rss(); let sent = 0; const end = Date.now() + SECS * 1000;
while (Date.now() < end) {
  const e = ledger.append({ agent: "claude-code", sessionId: "live", eventType: "GateDecision", toolName: "Bash", payload: { decision: sent % 10 === 0 ? "deny" : "allow", reason: "bench", summary: `Bash: live ${sent}`, rule: null } });
  sentAt.set(e.id, performance.now()); sent++;
  await sleep(1000 / RATE);
}
await sleep(1000);
out.load = { eventsPerSec: RATE, clients: CLIENTS, sent, deliveries: latencies.length, expectedDeliveries: sent * CLIENTS };
out.cpuLoadPct = +(((cpu() - c0) / SECS) * 100).toFixed(2);
out.sseLatencyMs = { p50: +pct(latencies, 0.5).toFixed(1), p95: +pct(latencies, 0.95).toFixed(1), max: +Math.max(...latencies).toFixed(1) };
out.rssAfterLoadMB = +rss().toFixed(1);
out.rssGrowthMB = +(rss() - rss0).toFixed(1);
ac.abort();
await sleep(300);
out.rssAfterDisconnectMB = +rss().toFixed(1);
console.log(JSON.stringify(out, null, 2));
child.kill();
ledger.close();
process.exit(0);
