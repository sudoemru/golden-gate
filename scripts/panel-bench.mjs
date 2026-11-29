#!/usr/bin/env node
/**
 * Panel measurements (docs/measurement.md style): first paint in a real headless Chromium, API latency, on a SEEDED TEMP ledger.
 * Never touches ~/.opengate: everything lives under a fresh OPENGATE_HOME in the OS temp dir.
 *
 *   node scripts/panel-bench.mjs [--events 20000] [--runs 5] [--api 200] [--approve] [--json] [--reuse <home>]
 *   --reuse <home>  measure a ledger seeded earlier (a directory holding ledger.db + policy.json); copied to a temp dir first, never modified
 *   PLAYWRIGHT_DIR=/path/with/node_modules/playwright (any install that has a downloaded chromium)
 *
 * First paint = two numbers, both from the page's own clock (performance.now() since navigation start):
 *   shell  = first-contentful-paint (header + "Loading…")
 *   data   = the first dashboard card is on screen (what the operator actually waits for)
 * Server side runs in a separate process so the client timing is not the server's event loop.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const src = resolve(here, "..", "src");
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);

if (flag("serve")) {
  const { serveWebPanel } = await import(join(src, "panel-web.ts"));
  const h = await serveWebPanel({ port: 0, home: process.env.OPENGATE_HOME, dbPath: join(process.env.OPENGATE_HOME, "ledger.db"), token: "bench-token", approve: flag("approve"), approveToken: "BENCH-TOKEN", peerCheck: () => "clean" });
  process.stdout.write(`READY ${h.port}\n`);
  setInterval(() => {}, 1 << 30);
} else {
  const N = Number(opt("events", "20000")), RUNS = Number(opt("runs", "5")), API = Number(opt("api", "200"));
  const home = mkdtempSync(join(tmpdir(), "og-panel-bench-"));
  const reuse = opt("reuse", null);
  if (reuse) { for (const f of ["ledger.db", "policy.json"]) copyFileSync(join(reuse, f), join(home, f)); }
  else writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { panel: true } }));
  const { Ledger } = await import(join(src, "ledger.ts"));
  const { commandHash } = await import(join(src, "approval-sign.ts"));
  const ledger = new Ledger(join(home, "ledger.db"));
  if (!reuse) ledger.database.exec("PRAGMA synchronous=OFF"); // temp ledger: seeding is ~10x faster without a sync per append
  const t0 = Date.now();
  if (reuse) { /* seeded earlier */ } else {
  const agents = ["claude-code", "codex", "hermes"];
  for (let i = 0; i < N; i++) {
    const agent = agents[i % 3];
    if (i % 4 === 0) ledger.append({ agent, sessionId: `sess-${i % 40}`, eventType: "GateDecision", toolName: "Bash", payload: { decision: i % 53 === 0 ? "deny" : i % 17 === 0 ? "ask" : "allow", reason: i % 53 === 0 ? "recursive force delete" : "", summary: `Bash: ls dir${i}`, rule: null } });
    else ledger.append({ agent, sessionId: `sess-${i % 40}`, eventType: "PostToolUse", toolName: i % 2 ? "Read" : "Bash", payload: { tool_input: { command: `echo ${i}` }, tool_response: { ok: true } } });
  }
  for (let k = 0; k < 3; k++) {
    const summary = `Bash: terraform destroy env${k}`;
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: "telegram", nonce: [...Array(24)].map((_, j) => "0123456789abcdef"[(j * 7 + k * 5) % 16]).join(""), expiresAt: Date.now() + 3_600_000, toolName: "Bash", summary, reason: "infra teardown", cmdHash: commandHash("Bash", summary) } });
  }
  }
  const seedMs = Date.now() - t0;
  ledger.close();

  const spawnServer = () => new Promise((ok, bad) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--serve", ...(flag("approve") ? ["--approve"] : [])], { env: { ...process.env, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", "pipe", "inherit"] });
    let buf = "";
    child.stdout.on("data", (c) => { buf += c; const m = /READY (\d+)/.exec(buf); if (m) ok({ child, port: Number(m[1]) }); });
    child.on("exit", (c) => bad(new Error(`server exited ${c}`)));
  });
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
  const stats = (a) => ({ n: a.length, min: Math.round(Math.min(...a)), p50: Math.round(pct(a, 0.5)), p95: Math.round(pct(a, 0.95)), max: Math.round(Math.max(...a)) });

  const pwDir = process.env.PLAYWRIGHT_DIR ?? "/home/user/work/kk-int";
  const { chromium } = createRequire(join(pwDir, "x.js"))("playwright");
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}) });
  const paint = async (port, label) => {
    const ctx = await browser.newContext(); // fresh context = no HTTP cache, no cookies
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/?t=bench-token`, { waitUntil: "domcontentloaded" });
    const data = await page.evaluate(() => new Promise((r) => { const tick = () => (document.querySelector(".card") ? r(performance.now()) : requestAnimationFrame(tick)); tick(); }));
    const fcp = await page.evaluate(() => new Promise((r) => { const f = () => { const e = performance.getEntriesByName("first-contentful-paint")[0]; e ? r(e.startTime) : setTimeout(f, 5); }; f(); }));
    await ctx.close();
    return { fcp, data, label };
  };

  const out = { events: N, seedMs, host: `${process.platform} ${process.version}` };
  // cold: a new server process each run, first request ever (chain worker + friction worker start at listen)
  const cold = [];
  for (let i = 0; i < RUNS; i++) { const s = await spawnServer(); cold.push(await paint(s.port, "cold")); s.child.kill("SIGTERM"); await new Promise((r) => setTimeout(r, 300)); }
  out.coldShell = stats(cold.map((x) => x.fcp)); out.coldData = stats(cold.map((x) => x.data));
  // warm: one server, workers settled
  const s = await spawnServer();
  await new Promise((r) => setTimeout(r, 4000));
  const warm = [];
  for (let i = 0; i < RUNS; i++) warm.push(await paint(s.port, "warm"));
  out.warmShell = stats(warm.map((x) => x.fcp)); out.warmData = stats(warm.map((x) => x.data));

  const get = (path) => new Promise((ok, bad) => { const t = process.hrtime.bigint(); request({ host: "127.0.0.1", port: s.port, path, headers: { "x-opengate-token": "bench-token" } }, (res) => { res.resume(); res.on("end", () => ok({ ms: Number(process.hrtime.bigint() - t) / 1e6, status: res.statusCode })); }).on("error", bad).end(); });
  out.api = {};
  // The server rate-limits one IP at 600 requests/minute on purpose; let the window clear between endpoints so a 429 never posts as a latency.
  let sent = 0;
  for (const p of ["/api/meta", "/api/overview", "/api/overview/glance", "/api/overview/late", "/api/approvals", "/api/war", "/api/chain"]) {
    if (sent + API > 550) { await new Promise((r) => setTimeout(r, 62_000)); sent = 0; }
    sent += API;
    const xs = []; let bad = 0;
    for (let i = 0; i < API; i++) { const r = await get(p); if (r.status !== 200) bad++; xs.push(r.ms); }
    out.api[p] = { ...stats(xs), non200: bad };
  }
  s.child.kill("SIGTERM");
  await browser.close();
  if (flag("json")) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(`events ${N} (seeded in ${out.seedMs} ms), ${out.host}`);
    for (const k of ["coldShell", "coldData", "warmShell", "warmData"]) console.log(`${k.padEnd(10)} ${JSON.stringify(out[k])}`);
    for (const [p, v] of Object.entries(out.api)) console.log(`${p.padEnd(22)} ${JSON.stringify(v)}`);
  }
}
