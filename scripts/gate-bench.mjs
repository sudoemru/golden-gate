#!/usr/bin/env node
// gate-bench (plan v3 PR-5): the gate's cost on a FIXED corpus, cold and (optionally) warm, with a regression check.
//
//   node scripts/gate-bench.mjs [--n 5] [--cli dist/cli.js] [--daemon] [--json out.json]
//        [--check docs/tests/gate-bench-baseline.json]   exit 1 when REGRESSED (release:check runs this)
//        [--write-baseline docs/tests/gate-bench-baseline.json]
//        [--judge-ms 250] [--no-shadow | --shadow-only]
//
// Every call of scripts/gate-bench-corpus.json is put to `node <cli> gate` N times in a THROWAWAY home (never
// ~/.opengate, no operator secret in the environment), under three configurations:
//   builtin    no policy file: every pattern is ours, decided on the main thread
//   own-rule   a policy with one rule of the operator's own: the decision runs in the deadline worker
//   hermes     builtin policy, `--harness hermes` (the wire format with the phone notifier)
// and a PAIR measured interleaved (call by call, so host load hits both alike):
//   no-judge      an empty policy file
//   shadow-judge  the same file with a shadow-mode judge, answered by a loopback fake that takes --judge-ms
// The pair is the acceptance of the asynchronous shadow judge: the calls a judge covers (Bash) must cost the same with
// the judge on as with it off (src/gate-bench.testkit.ts `shadowAcceptance`); `--check` fails when they do not.
// Per configuration: wall time, the gate's own clock and its phases (OPENGATE_GATE_TRACE), CPU time. `--daemon`
// adds the same rows served by a warm daemon started in that home. Needs `npm run build` (it measures dist).
// The summary arithmetic and the verdicts live in src/gate-bench.testkit.ts.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BENCH_SCHEMA, compareBench, dist, phaseMedians, renderBench, shadowAcceptance, staticGraph, validateReport } from "../src/gate-bench.testkit.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const has = (n) => process.argv.includes(`--${n}`);
const N = Math.max(1, Number(arg("n", "5")) || 5);
const JUDGE_MS = Math.max(0, Number(arg("judge-ms", "250")) || 0);
const cli = resolve(arg("cli", join(root, "dist", "cli.js")));
if (!existsSync(cli)) { console.error(`gate-bench: ${cli} not found — run \`npm run build\` first (the benchmark measures the built CLI)`); process.exit(3); }
const entry = join(dirname(cli), "gate-cmd.js");

const corpusText = readFileSync(join(root, "scripts", "gate-bench-corpus.json"), "utf8");
const corpus = JSON.parse(corpusText).calls;
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const work = mkdtempSync(join(tmpdir(), "og-gate-bench-"));
const baseEnv = { ...process.env, HOME: work, OPENGATE_NO_UPDATE_CHECK: "1" };
// Never the operator's phone, keys, sync or identity; never their policy.
for (const k of Object.keys(baseEnv)) if (/^OPENGATE_/.test(k) && k !== "OPENGATE_NO_UPDATE_CHECK") delete baseEnv[k];
delete baseEnv.OPENROUTER_API_KEY; delete baseEnv.ANTHROPIC_API_KEY;

const sleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const OWN_RULE = { version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bgate-bench-own-rule\\b" }, action: "ask", reason: "gate-bench: a rule of the operator's own" }] };
const configs = [
  { policy: "builtin", argv: [], policyFile: null },
  { policy: "own-rule", argv: [], policyFile: OWN_RULE },
  { policy: "hermes", argv: ["--harness", "hermes"], policyFile: null },
];

function homeFor(c) {
  const home = join(work, c.policy, ".opengate");
  const project = join(work, c.policy, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(project, "src"), { recursive: true });
  if (c.policyFile) writeFileSync(join(home, "policy.json"), JSON.stringify(c.policyFile));
  return { home, project, trace: join(work, c.policy, "trace.jsonl") };
}

function run(c, at, call, i) {
  const input = JSON.stringify({ session_id: `bench-${c.policy}`, hook_event_name: "PreToolUse", cwd: at.project, tool_name: call.tool_name, tool_input: call.tool_input, tool_use_id: `${call.id}-${i}` });
  const t = process.hrtime.bigint();
  const r = spawnSync(process.execPath, [cli, "gate", ...c.argv], { input, env: { ...baseEnv, ...(c.env ?? {}), OPENGATE_HOME: at.home, OPENGATE_GATE_TRACE: at.trace }, encoding: "utf8", cwd: at.project });
  return { wall: Number(process.hrtime.bigint() - t) / 1e6, status: r.status };
}

/** One row from the walls of its runs and the trace lines those runs left (one line per run, in order). */
function summarise(id, at, walls, calls, bad) {
  let traces = [];
  try { traces = readFileSync(at.trace, "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { /* an old build writes none */ }
  const warm = id.endsWith("/warm");
  // The calls a judge covers by default: where a judge on the hot path would show.
  const bash = calls.map((c, i) => (c.tool_name === "Bash" ? i : -1)).filter((i) => i >= 0);
  const aligned = traces.length === walls.length;
  return {
    id, n: walls.length, wall: dist(walls),
    ...(traces.length ? { ms: dist(traces.map((t) => t.ms)), phases: phaseMedians(traces.map((t) => t.phases)) } : {}),
    // A warm row's trace is the daemon's own process: its CPU counter is cumulative, not this call's.
    ...(traces.length && !warm && traces.every((t) => Number.isFinite(t.cpu_ms)) ? { cpu: dist(traces.map((t) => t.cpu_ms)) } : {}),
    ...(bash.length ? { judged: { n: bash.length, wall: dist(bash.map((i) => walls[i])), ...(aligned ? { ms: dist(bash.map((i) => traces[i].ms)) } : {}) } } : {}),
    bad,
  };
}

/** Several configurations measured call by call in turn, so a busy minute on the host is shared by all of them. */
function measure(list, n = N) {
  for (const call of corpus) for (let w = 0; w < 2; w++) for (const m of list) run(m.c, m.at, call, `warmup${w}`); // compile cache, worker hint, page cache
  for (const m of list) { rmSync(m.at.trace, { force: true }); m.walls = []; m.calls = []; m.bad = 0; }
  for (let i = 0; i < n; i++) for (const call of corpus) for (const m of list) {
    const r = run(m.c, m.at, call, i); m.walls.push(r.wall); m.calls.push(call); if (r.status !== 0 && r.status !== 2) m.bad++;
  }
  return list.map((m) => summarise(m.id, m.at, m.walls, m.calls, m.bad));
}

function floor() {
  const walls = [], cpu = [];
  const n = Math.max(15, N * 3);
  for (let i = 0; i < n + 3; i++) {
    const t = process.hrtime.bigint();
    const r = spawnSync(process.execPath, ["-e", "const c=process.cpuUsage();process.stdout.write(String((c.user+c.system)/1000))"], { env: baseEnv, encoding: "utf8" });
    if (i < 3) continue;
    walls.push(Number(process.hrtime.bigint() - t) / 1e6); cpu.push(Number(r.stdout));
  }
  return { id: "floor", n, wall: dist(walls), cpu: dist(cpu), bad: 0 };
}

const daemonUp = (c, at) => {
  const st = spawnSync(process.execPath, [cli, "gated", "start"], { env: { ...baseEnv, ...(c.env ?? {}), OPENGATE_HOME: at.home }, encoding: "utf8", cwd: at.project });
  if (st.status !== 0) console.error(`gate-bench: the warm daemon did not start for ${c.policy}: ${(st.stderr || st.stdout).trim().split("\n")[0]}`);
  return st.status === 0;
};
const daemonDown = (c, at) => { spawnSync(process.execPath, [cli, "gated", "stop"], { env: { ...baseEnv, ...(c.env ?? {}), OPENGATE_HOME: at.home }, encoding: "utf8" }); };

// ── the shadow-judge pair ────────────────────────────────────────────────────────────────────────────────────────────

/** A Jev-shaped loopback endpoint in its own process (this script blocks in spawnSync): answers after `ms`. */
function startFakeJudge(ms) {
  const portFile = join(work, "judge.port");
  const code = `const http=require("node:http"),fs=require("node:fs");const s=http.createServer((q,r)=>{let b="";q.on("data",d=>b+=d);q.on("end",()=>{let a={};try{for(const k of Object.keys(JSON.parse(b).questions))a[k]={type:"noul",noul:0.1}}catch{}setTimeout(()=>{r.writeHead(200,{"content-type":"application/json"});r.end(JSON.stringify({answers:a}))},${ms})})});s.listen(0,"127.0.0.1",()=>fs.writeFileSync(${JSON.stringify(portFile)},String(s.address().port)));`;
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore", env: baseEnv });
  for (let i = 0; i < 100 && !existsSync(portFile); i++) sleep(50);
  if (!existsSync(portFile)) { child.kill(); return null; }
  return { url: `http://127.0.0.1:${readFileSync(portFile, "utf8").trim()}/decisions`, stop: () => child.kill() };
}

/**
 * Wait until the shadow queue of a home is empty (the drainer has asked for everything); what no drainer picked up is
 * drained by hand, as `opengate maintain` would. `last`: also stop the lingering drainer (the home is about to go).
 */
function settle(c, at, last = false) {
  const q = join(at.home, "judge-shadow", "q");
  const lock = join(at.home, "judge-shadow", "lock");
  const pending = () => { try { return readdirSync(q).length; } catch { return 0; } };
  for (let i = 0; i < 300 && pending() > 0; i++) sleep(100);
  if (pending() > 0) spawnSync(process.execPath, [cli, "judge", "drain", "--once"], { env: { ...baseEnv, ...(c.env ?? {}), OPENGATE_HOME: at.home }, encoding: "utf8" });
  sleep(JUDGE_MS + 300); // the entry being asked right now has already left the queue
  if (last) { try { const pid = JSON.parse(readFileSync(lock, "utf8")).pid; if (pid > 0) process.kill(pid, "SIGTERM"); } catch { /* no drainer left */ } }
  return pending();
}

/** What the receipts say about the judge, after event `since`: read straight from the throwaway ledger. */
async function judgeCounts(at, since = 0) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(at.home, "ledger.db"), { readOnly: true });
    try {
      const n = (sql) => Number(db.prepare(sql).get(since)?.n ?? 0);
      const dec = "FROM events WHERE id > ? AND event_type = 'GateDecision'";
      return {
        last: Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS n FROM events").get()?.n ?? 0),
        decisions: n(`SELECT COUNT(*) AS n ${dec}`),
        warm: n(`SELECT COUNT(*) AS n ${dec} AND payload LIKE '%"warm":true%'`),
        inline: n(`SELECT COUNT(*) AS n ${dec} AND payload LIKE '%"judge":{"name"%'`),
        deferred: n(`SELECT COUNT(*) AS n ${dec} AND payload LIKE '%"deferred":true%'`),
        verdicts: n("SELECT COUNT(*) AS n FROM events WHERE id > ? AND event_type = 'JudgeShadow'"),
        dropped: n("SELECT COUNT(*) AS n FROM events WHERE id > ? AND event_type = 'JudgeShadowDropped'"),
      };
    } finally { db.close(); }
  } catch { return null; }
}

async function shadowPair(rows) {
  const fake = startFakeJudge(JUDGE_MS);
  if (!fake) { console.error("gate-bench: the loopback judge did not start; the shadow-judge pair was not measured"); return; }
  // The key is a name and a throwaway value made here; it never leaves the loopback.
  const judgeEnv = { OPENGATE_JUDGE_URL: fake.url, GATE_BENCH_JUDGE_KEY: ["gate", "bench", String(process.pid)].join("-") };
  const off = { policy: "no-judge", argv: [], policyFile: { version: 1, default: "allow", rules: [] } };
  const on = { policy: "shadow-judge", argv: [], env: judgeEnv, policyFile: { version: 1, default: "allow", rules: [], judge: { provider: "jev", model: "bench", mode: "shadow", keyEnv: "GATE_BENCH_JUDGE_KEY" } } };
  const atOff = homeFor(off), atOn = homeFor(on);
  // The pair is judged on the Bash calls only (3 of 8): enough rounds for a p95 that is not simply the maximum.
  const rounds = Math.max(N, 8);
  try {
    const cold = measure([{ c: off, at: atOff, id: "no-judge/cold" }, { c: on, at: atOn, id: "shadow-judge/cold" }], rounds);
    const warmToo = has("daemon");
    const left = settle(on, atOn, !warmToo);
    const counts = await judgeCounts(atOn);
    if (counts) cold[1].shadow = { decisions: counts.decisions, inline: counts.inline, deferred: counts.deferred, verdicts: counts.verdicts, dropped: counts.dropped, unanswered: left };
    rows.push(...cold);
    if (warmToo && daemonUp(off, atOff) && daemonUp(on, atOn)) {
      const before = await judgeCounts(atOn);
      const warm = measure([{ c: off, at: atOff, id: "no-judge/warm" }, { c: on, at: atOn, id: "shadow-judge/warm" }], rounds);
      const leftWarm = settle(on, atOn, true);
      daemonDown(off, atOff); daemonDown(on, atOn);
      const after = await judgeCounts(atOn, before?.last ?? 0);
      if (after) warm[1].shadow = { decisions: after.decisions, served_warm: after.warm, inline: after.inline, deferred: after.deferred, verdicts: after.verdicts, dropped: after.dropped, unanswered: leftWarm };
      rows.push(...warm);
    }
  } finally { fake.stop(); }
}

const load1 = loadavg()[0];
const rows = [floor()];
for (const c of has("shadow-only") ? [] : configs) {
  const at = homeFor(c);
  rows.push(...measure([{ c, at, id: `${c.policy}/cold` }]));
  if (has("daemon") && daemonUp(c, at)) {
    rows.push(...measure([{ c, at, id: `${c.policy}/warm` }]));
    daemonDown(c, at);
  }
}
if (!has("no-shadow")) await shadowPair(rows);
rmSync(work, { recursive: true, force: true });

const report = {
  schema: BENCH_SCHEMA,
  stamp: { version, node: process.version, platform: process.platform, arch: process.arch, cpus: cpus().length, load1: Math.round(load1 * 100) / 100, n: N, corpus: createHash("sha256").update(corpusText).digest("hex"), entry: "dist/gate-cmd.js", at: new Date().toISOString(), judge_ms: JUDGE_MS },
  graph: staticGraph(entry),
  rows,
};
const invalid = validateReport(report);
if (invalid.length) { console.error(`gate-bench: internal error — the report is malformed: ${invalid.join("; ")}`); process.exit(3); }

console.log(renderBench(report));
const shadow = shadowAcceptance(report);
if (shadow.verdict !== "ABSENT") {
  console.log(`\nshadow judge on the hot path (fake judge answers in ${JUDGE_MS} ms; Bash calls, judge on vs off): ${shadow.verdict}`);
  for (const f of shadow.findings) console.log(`  !! ${f}`);
  for (const n of shadow.notes) console.log(`  -- ${n}`);
}
const jf = arg("json", null);
if (jf) writeFileSync(jf, JSON.stringify(report, null, 2) + "\n");
const wb = arg("write-baseline", null);
if (wb) { writeFileSync(wb, JSON.stringify(report, null, 2) + "\n"); console.log(`baseline written: ${wb}`); }

const check = arg("check", null);
if (check) {
  let baseline;
  try { baseline = JSON.parse(readFileSync(check, "utf8")); } catch (e) { console.error(`gate-bench: cannot read the baseline ${check}: ${e.message}`); process.exit(3); }
  const why = validateReport(baseline);
  if (why.length) { console.error(`gate-bench: the baseline is malformed: ${why.join("; ")}`); process.exit(3); }
  if (baseline.stamp.corpus !== report.stamp.corpus) { console.error("gate-bench: the baseline was measured on another corpus — rewrite it with --write-baseline"); process.exit(1); }
  const c = compareBench(baseline, report);
  console.log(`\ngate-bench against ${check} (opengate ${baseline.stamp.version}, ${baseline.stamp.at.slice(0, 10)}): ${c.verdict}`);
  for (const f of c.findings) console.log(`  !! ${f}`);
  for (const n of c.notes) console.log(`  -- ${n}`);
  if (c.verdict === "REGRESSED") process.exit(1);
  // The asynchronous shadow judge's acceptance: a judge on the hot path again is a release blocker.
  if (shadow.verdict === "FAILED") process.exit(1);
}
