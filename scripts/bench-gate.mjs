#!/usr/bin/env node
// Gate / hook cold-start benchmark (hyperfine-like, no dependencies).
//
//   node scripts/bench-gate.mjs [--n 50] [--cli dist/cli.js] [--cmd gate|hook|both] [--json out.json]
//        [--warmup 3] [--label before] [--wait-load 2]
//        [--ab <other cli.js> [--label-a master] [--label-b branch]]   interleaved A/B on a noisy host
//        [--daemon]   interleaved A/B of THIS tree: cold (OPENGATE_GATED=0) vs a warm `gated` daemon started in the
//                     throwaway home (never ~/.opengate); prints how many requests the daemon served vs handed back
//
// Spawns `node <cli> gate|hook` N times per command against a THROWAWAY OPENGATE_HOME / HOME
// (never ~/.opengate), feeding a fixed PreToolUse payload on stdin, and reports wall-clock
// min / p50 / p95 / max in ms. A baseline `node -e 0` row shows the floor. Waits (up to 120 s)
// for the 1-minute load average to drop under --wait-load so numbers come from a quiet host.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg("n", "50"));
const warm = Number(arg("warmup", "3"));
const cli = resolve(arg("cli", "dist/cli.js"));
const which = arg("cmd", "both");
const maxLoad = Number(arg("wait-load", "2"));
const label = arg("label", "run");

for (let i = 0; i < 60 && loadavg()[0] >= maxLoad; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
const load1 = loadavg()[0];

const home = mkdtempSync(join(tmpdir(), "og-bench-"));
const env = { ...process.env, HOME: home, OPENGATE_HOME: join(home, ".opengate"), OPENGATE_NO_UPDATE_CHECK: "1" };
delete env.OPENGATE_POLICY;
// Never reach the operator's phone/inbox or use their keys from a benchmark.
for (const k of Object.keys(env)) if (/^OPENGATE_(TG|SMTP|SYNC|KEY|NEW_KEY|AGENT|HARNESS|WORKFLOW|STEP)/.test(k)) delete env[k];
const payloads = {
  gate: JSON.stringify({ session_id: "bench", hook_event_name: "PreToolUse", cwd: home, tool_name: "Bash", tool_input: { command: "ls -la" }, tool_use_id: "t1" }),
  hook: JSON.stringify({ session_id: "bench", hook_event_name: "PostToolUse", cwd: home, tool_name: "Bash", tool_input: { command: "ls -la" }, tool_response: { stdout: "x" }, tool_use_id: "t1" }),
};

// CPU time (user+sys of the child, via /usr/bin/time) is load-robust where wall time is not: on a shared
// host the wall column swings with whoever else is running, the CPU column barely moves.
const TIME = existsSync("/usr/bin/time") ? "/usr/bin/time" : null;
const tfile = join(home, "time.txt");
function once(args, input, extraEnv = {}) {
  const e = { ...env, ...extraEnv };
  const t = process.hrtime.bigint();
  const r = TIME
    ? spawnSync(TIME, ["-f", "%U %S", "-o", tfile, process.execPath, ...args], { input, env: e, encoding: "utf8" })
    : spawnSync(process.execPath, args, { input, env: e, encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  let cpu = NaN;
  if (TIME) { try { cpu = readFileSync(tfile, "utf8").trim().split("\n").pop().split(" ").map(Number).reduce((a, b) => a + b, 0) * 1000; } catch {} }
  return { ms, cpu, status: r.status, out: r.stdout };
}
const pct = (s, p) => s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
function stats(name, args, input) {
  for (let i = 0; i < warm; i++) once(args, input);
  const xs = [], cs = [];
  let bad = 0;
  for (let i = 0; i < N; i++) { const r = once(args, input); xs.push(r.ms); cs.push(r.cpu); if (r.status !== 0 && r.status !== 2) bad++; }
  xs.sort((a, b) => a - b); cs.sort((a, b) => a - b);
  return { name, n: N, min: xs[0], p50: pct(xs, 50), p95: pct(xs, 95), max: xs[xs.length - 1], cpu50: pct(cs, 50), cpu95: pct(cs, 95), bad };
}

// --ab <other cli>: alternate A/B runs iteration by iteration, so a noisy shared host hits both sides equally.
const other = arg("ab", null) ? resolve(arg("ab")) : null;
function statsAB(nameA, nameB, a, b, input, envA = {}, envB = {}) {
  for (let i = 0; i < warm; i++) { once(a, input, envA); once(b, input, envB); }
  const acc = [{ xs: [], cs: [], bad: 0 }, { xs: [], cs: [], bad: 0 }];
  for (let i = 0; i < N; i++) {
    [a, b].forEach((args, k) => { const r = once(args, input, k ? envB : envA); acc[k].xs.push(r.ms); acc[k].cs.push(r.cpu); if (r.status !== 0 && r.status !== 2) acc[k].bad++; });
  }
  return acc.map((x, k) => {
    x.xs.sort((p, q) => p - q); x.cs.sort((p, q) => p - q);
    return { name: k ? nameB : nameA, n: N, min: x.xs[0], p50: pct(x.xs, 50), p95: pct(x.xs, 95), max: x.xs[N - 1], cpu50: pct(x.cs, 50), cpu95: pct(x.cs, 95), bad: x.bad };
  });
}
const daemonMode = process.argv.includes("--daemon");
let daemonNote = "";
if (daemonMode) {
  const st = spawnSync(process.execPath, [cli, "gated", "start"], { env, encoding: "utf8" });
  if (st.status !== 0) { console.error("gated start failed:", st.stdout, st.stderr); process.exit(1); }
}
const rows = [stats("node -e 0 (floor)", ["-e", "0"], "")];
for (const [c, label] of [["gate", "gate"], ["hook", "hook"]]) {
  if (which !== "both" && which !== c) continue;
  if (daemonMode) rows.push(...statsAB(`opengate ${label} [cold]`, `opengate ${label} [warm daemon]`, [cli, c], [cli, c], payloads[c], { OPENGATE_GATED: "0" }, {}));
  else if (other) rows.push(...statsAB(`opengate ${label} [A ${arg("label-a", "baseline")}]`, `opengate ${label} [B ${arg("label-b", "this tree")}]`, [other, c], [cli, c], payloads[c]));
  else rows.push(stats(`opengate ${label}`, [cli, c], payloads[c]));
}

if (daemonMode) {
  const s = spawnSync(process.execPath, [cli, "gated", "status"], { env, encoding: "utf8" });
  daemonNote = s.stdout;
  spawnSync(process.execPath, [cli, "gated", "stop"], { env, encoding: "utf8" });
}
console.log(`# ${label}  node ${process.version}  cli=${cli}  N=${N}  load1=${load1.toFixed(2)}`);
console.log("| komut | n | min | p50 | p95 | max | cpu p50 | cpu p95 | hata |\n|---|---|---|---|---|---|---|---|---|");
for (const r of rows) console.log(`| ${r.name} | ${r.n} | ${r.min.toFixed(0)} | ${r.p50.toFixed(0)} | ${r.p95.toFixed(0)} | ${r.max.toFixed(0)} | ${r.cpu50.toFixed(0)} | ${r.cpu95.toFixed(0)} | ${r.bad} |`);
if (daemonNote) console.log("\ndaemon status after the run:\n" + daemonNote);
const jf = arg("json", null);
if (jf) writeFileSync(jf, JSON.stringify({ label, node: process.version, cli, n: N, load1, rows }, null, 2));
