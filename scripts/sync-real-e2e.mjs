#!/usr/bin/env node
/**
 * Real multi-device sync e2e: two devices (two OPENGATE_HOME + two HOME dirs), the real CLI as a child process,
 * a real hub per transport. Nothing is mocked and the global ~/.opengate is never touched.
 *
 *   node scripts/sync-real-e2e.mjs [--hubs folder,git,s3,webdav] [--work <dir>] [--big <MiB>]
 *
 * folder and git (a local bare repo) need nothing. s3 and webdav need a server the caller started:
 *   s3     OPENGATE_E2E_S3=s3://<bucket>      + OPENGATE_S3_ENDPOINT, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY
 *   webdav OPENGATE_E2E_WEBDAV=webdav://127.0.0.1:<port>/<path> + OPENGATE_WEBDAV_USER / OPENGATE_WEBDAV_PASSWORD
 * Steps per hub: init, failed pairs (#185), pair, write+push on A, pull+recall on B, concurrent writes,
 * revoke B, large brain (#186). Every command and its output goes to <work>/e2e.log; the table to <work>/e2e.json.
 * Exit code 1 when any step fails.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const work = resolve(opt("work", mkdtempSync(join(tmpdir(), "og-sync-e2e-"))));
const hubsWanted = (opt("hubs", process.env.OPENGATE_E2E_HUBS ?? "folder,git")).split(",").filter(Boolean);
const bigMiB = Number(opt("big", process.env.OPENGATE_E2E_BIG_MIB ?? "20"));
mkdirSync(work, { recursive: true });
const logFile = join(work, "e2e.log");
const log = (s) => appendFileSync(logFile, `${s}\n`);
const KEY = randomBytes(32).toString("base64");
const runId = randomBytes(3).toString("hex");

const scrub = (s) => String(s).replaceAll(KEY, "<key>").replace(/(eyJ[A-Za-z0-9_-]{12})[A-Za-z0-9_=-]+/g, "$1…");
function env(dev, extra = {}) {
  const home = join(work, dev, "home"), h = join(work, dev, "h");
  mkdirSync(home, { recursive: true }); mkdirSync(h, { recursive: true });
  return { ...process.env, OPENGATE_HOME: home, HOME: h, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_SYNC_KEY: KEY, ...extra };
}
const homeOf = (dev) => join(work, dev, "home");
function cli(dev, argv, extra = {}) {
  const r = spawnSync(process.execPath, [join(root, "src/cli.ts"), ...argv], { env: env(dev, extra), cwd: join(work, dev, "h"), encoding: "utf8", timeout: 240_000, maxBuffer: 64 << 20 });
  const out = scrub(`${r.stdout ?? ""}${r.stderr ?? ""}`).trim();
  log(`\n[${dev}] $ opengate ${scrub(argv.join(" "))}\n(exit ${r.status})\n${out.length > 3000 ? `${out.slice(0, 3000)}\n…(${out.length} chars)` : out}`);
  return { code: r.status, out };
}
function seed(dev, mode, arg, extra = {}) {
  const r = spawnSync(process.execPath, [join(root, "scripts/sync-e2e-seed.mjs"), mode, String(arg)], { env: env(dev, extra), encoding: "utf8", timeout: 240_000 });
  const out = scrub(`${r.stdout ?? ""}${r.stderr ?? ""}`).trim();
  log(`\n[${dev}] $ seed ${mode} ${scrub(String(arg)).slice(0, 80)}\n(exit ${r.status})\n${out}`);
  if (r.status !== 0) throw new Error(`seed failed: ${out}`);
  return out;
}
/** Run CLI calls truly concurrently (separate processes). */
function parallel(calls) {
  return Promise.all(calls.map(([dev, argv, extra]) => new Promise((ok) => {
    const p = spawn(process.execPath, [join(root, "src/cli.ts"), ...argv], { env: env(dev, extra), cwd: join(work, dev, "h") });
    let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
    p.on("close", (code) => { out = scrub(out).trim(); log(`\n[${dev}] (parallel) $ opengate ${argv.join(" ")}\n(exit ${code})\n${out}`); ok({ code, out }); });
  })));
}

/** `devices pair` on `a` printing a code, `devices join` on `b`. `mangle` corrupts the code. */
async function pairDevices(a, b, hub, names, { mangle = false, extraA = {}, extraB = {} } = {}) {
  const child = spawn(process.execPath, [join(root, "src/cli.ts"), "devices", "pair", "--hub", hub, "--name", names[0], "--yes"], { env: env(a, extraA), cwd: join(work, a, "h") });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const done = new Promise((ok) => child.on("close", (code) => ok(code)));
  let code = null;
  for (let i = 0; i < 300 && !code; i++) {
    const m = /Pairing code[^\n]*\n(\S+)/.exec(out);
    if (m) code = m[1]; else if (child.exitCode !== null) break; else await new Promise((r) => setTimeout(r, 100));
  }
  if (!code) {
    const c = await Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 5000))]);
    log(`\n[${a}] $ opengate devices pair --hub ${hub}\n(exit ${c})\n${scrub(out)}`); child.kill();
    return { a: { code: c, out: scrub(out) }, b: { code: null, out: "no code printed" } };
  }
  const joinCode = mangle ? `${code.slice(0, -6)}${code.slice(-6).split("").reverse().join("")}x` : code;
  const bRes = cli(b, ["devices", "join", joinCode, "--name", names[1], "--hub", hub], extraB);
  let aCode;
  if (mangle) { child.kill(); aCode = "killed"; } else aCode = await Promise.race([done, new Promise((r) => setTimeout(() => r("timeout"), 60_000))]);
  log(`\n[${a}] $ opengate devices pair --hub ${hub} --name ${names[0]} --yes\n(exit ${aCode})\n${scrub(out)}`);
  return { a: { code: aCode, out: scrub(out) }, b: bRes };
}

// ---- hubs ---------------------------------------------------------------------------------------------------
function hubAddress(kind, scenario) {
  const tag = `${runId}-${scenario}`;
  if (kind === "folder") { const d = join(work, "hubs", `folder-${scenario}`); mkdirSync(d, { recursive: true }); return { addr: `folder:${d}`, dead: "folder:/proc/no-such/hub" }; }
  if (kind === "git") {
    const d = join(work, "hubs", `git-${scenario}.git`); mkdirSync(d, { recursive: true });
    const r = spawnSync("git", ["init", "--bare", "-q", "-b", "main", d], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git init --bare failed: ${r.stderr}`);
    return { addr: `git:${d}`, dead: `git:${join(work, "hubs", "no-such.git")}` };
  }
  if (kind === "s3") { const b = process.env.OPENGATE_E2E_S3; if (!b) throw new Error("OPENGATE_E2E_S3 not set"); return { addr: `${b.replace(/\/$/, "")}/e2e-${tag}`, dead: `${b.replace(/\/$/, "")}/dead`, deadEnv: { OPENGATE_S3_ENDPOINT: "http://127.0.0.1:1" } }; }
  if (kind === "webdav") { const u = process.env.OPENGATE_E2E_WEBDAV; if (!u) throw new Error("OPENGATE_E2E_WEBDAV not set"); const dead = new URL(u); dead.port = "1"; return { addr: `${u.replace(/\/$/, "")}/e2e-${tag}`, dead: dead.toString() }; }
  throw new Error(`unknown hub ${kind}`);
}

// ---- steps --------------------------------------------------------------------------------------------------
const results = [];
async function step(hub, name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ hub, step: name, ok: true, note: note ?? "", ms: Date.now() - t0 });
    console.log(`PASS ${hub.padEnd(7)} ${name}${note ? ` — ${note}` : ""}`);
  } catch (err) {
    const msg = scrub(err instanceof Error ? err.message : String(err)).split("\n")[0];
    results.push({ hub, step: name, ok: false, note: msg, ms: Date.now() - t0 });
    console.log(`FAIL ${hub.padEnd(7)} ${name} — ${msg}`);
    log(`!! FAIL ${hub} ${name}: ${msg}`);
  }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const syncFile = (dev) => join(homeOf(dev), "sync.json");
const extraLines = (out) => out.split("\n").slice(1).filter(Boolean);

async function runHub(kind) {
  const main = hubAddress(kind, "main");
  const [A, B, C] = [`${kind}-A`, `${kind}-B`, `${kind}-C`];
  log(`\n======== HUB ${kind}: ${main.addr} ========`);

  await step(kind, "init", async () => {
    for (const d of [A, B]) {
      const r = cli(d, ["init", "--settings", join(work, d, "settings.json"), "--no-mcp", "--no-hint"]);
      must(r.code === 0, `init exit ${r.code}: ${r.out.slice(0, 200)}`);
    }
  });

  // #185: a pair that cannot reach / complete must not leave a bad hub behind.
  await step(kind, "failed pair: unreachable hub writes nothing (#185)", async () => {
    const r = cli(C, ["devices", "pair", "--hub", main.dead, "--name", "dev-c", "--yes"], { ...(main.deadEnv ?? {}) });
    must(r.code !== 0, `pair to a dead hub exited 0: ${r.out.slice(0, 200)}`);
    must(!existsSync(syncFile(C)), `sync.json was written for a hub that never answered: ${r.out.slice(0, 120)}`);
    return `exit ${r.code}`;
  });
  await step(kind, "failed pair: wrong code joins nothing (#185)", async () => {
    const bad = await pairDevices(`${kind}-X`, `${kind}-Y`, hubAddress(kind, "bad").addr, ["dev-x", "dev-y"], { mangle: true });
    must(bad.b.code !== 0, `join with a mangled code exited 0: ${bad.b.out.slice(0, 200)}`);
    must(!existsSync(syncFile(`${kind}-Y`)), "sync.json written on the joining device after a failed join");
    const list = cli(`${kind}-Y`, ["devices", "list"]);
    must(/no paired devices/.test(list.out), `joiner lists paired devices after failure: ${list.out.slice(0, 200)}`);
  });

  await step(kind, "pair A<->B", async () => {
    const r = await pairDevices(A, B, main.addr, ["dev-a", "dev-b"]);
    must(r.a.code === 0 && r.b.code === 0, `pair exit a=${r.a.code} b=${r.b.code}: ${r.a.out.slice(-200)} | ${r.b.out.slice(-200)}`);
    must(/Paired /.test(r.b.out), "joiner did not report Paired");
    const l = cli(A, ["devices", "list"]);
    must(/dev-b/.test(l.out), `A does not list dev-b: ${l.out}`);
  });

  await step(kind, "write on A + push", async () => {
    seed(A, "fact", "pelican-gateway listens on port 4711");
    const r = cli(A, ["sync", "now"]);
    must(r.code === 0 && /[1-9]\d* pushed/.test(r.out) && !extraLines(r.out).length, `push: ${r.out.slice(0, 300)}`);
    return r.out.split("\n")[0];
  });
  await step(kind, "pull on B + recall", async () => {
    const r = cli(B, ["sync", "now"]);
    must(r.code === 0 && /[1-9]\d* pulled/.test(r.out) && !extraLines(r.out).length, `pull: ${r.out.slice(0, 300)}`);
    const rc = cli(B, ["recall", "pelican gateway port"]);
    must(/4711/.test(rc.out), `B recall misses the fact: ${rc.out.slice(0, 300)}`);
    const se = cli(B, ["search", "pelican-gateway"]);
    must(/4711/.test(se.out), `B search misses the fact: ${se.out.slice(0, 300)}`);
    return r.out.split("\n")[0];
  });

  await step(kind, "concurrent writes converge", async () => {
    seed(A, "fact", "alpha-cache TTL is 30 seconds on device A");
    seed(B, "fact", "beta-queue depth is 64 on device B");
    const [ra, rb] = await parallel([[A, ["sync", "now"]], [B, ["sync", "now"]]]);
    must(ra.code === 0 && rb.code === 0, `concurrent sync exit a=${ra.code} b=${rb.code}: ${ra.out.slice(0, 150)} | ${rb.out.slice(0, 150)}`);
    cli(A, ["sync", "now"]); cli(B, ["sync", "now"]);
    for (const [d, q, want] of [[A, "beta-queue depth", "64"], [B, "alpha-cache TTL", "30 seconds"]]) {
      const r = cli(d, ["recall", q]);
      must(r.out.includes(want), `${d} did not converge on "${q}": ${r.out.slice(0, 200)}`);
    }
    for (const d of [A, B]) {
      const s = cli(d, ["sync", "status", "--json"]);
      const j = JSON.parse(s.out);
      must(!j.cycles?.length && j.hubs.every((h) => h.reachable), `${d} status not clean: ${s.out.slice(0, 200)}`);
    }
  });

  await step(kind, "revoke B: B cannot read new records", async () => {
    const rm = cli(A, ["devices", "remove", "dev-b", "--yes"]);
    must(rm.code === 0, `remove: ${rm.out.slice(0, 300)}`);
    seed(A, "fact", "post-revoke secret: walrus-protocol is v9");
    const pa = cli(A, ["sync", "now"]);
    must(pa.code === 0, `A sync after revoke: ${pa.out.slice(0, 300)}`);
    const pb = cli(B, ["sync", "now"]);
    const rc = cli(B, ["recall", "walrus-protocol"]);
    must(!/walrus-protocol is v9/.test(rc.out), `B recalled a post-revoke fact: ${rc.out.slice(0, 200)}`);
    const sr = cli(B, ["search", "walrus"]);
    must(!/walrus-protocol is v9/.test(sr.out), `B searched a post-revoke fact: ${sr.out.slice(0, 200)}`);
    return `B sync: ${pb.out.split("\n").slice(0, 2).join(" | ").slice(0, 140)}`;
  });

  // #186: a first publish of a brain far above the 8 MiB record limit.
  if (bigMiB > 0) {
    const [P, Q] = [`${kind}-P`, `${kind}-Q`];
    const big = hubAddress(kind, "big");
    await step(kind, "pair P<->Q (large brain scenario)", async () => {
      const r = await pairDevices(P, Q, big.addr, ["dev-p", "dev-q"]);
      must(r.a.code === 0 && r.b.code === 0, `pair exit a=${r.a.code} b=${r.b.code}: ${r.b.out.slice(-200)}`);
    });
    await step(kind, `large brain ${bigMiB} MiB: push splits, pull converges (#186)`, async () => {
      const s = seed(P, "big", bigMiB);
      const pa = cli(P, ["sync", "now"]);
      must(pa.code === 0 && !extraLines(pa.out).length, `big push: ${pa.out.slice(0, 400)}`);
      const pb = cli(Q, ["sync", "now"]);
      must(pb.code === 0 && !extraLines(pb.out).length, `big pull: ${pb.out.slice(0, 400)}`);
      const rc = cli(Q, ["recall", "pelican-gateway"]);
      must(/small fact after the big brain/.test(rc.out), `Q misses the fact after the big brain: ${rc.out.slice(0, 300)}`);
      const st = JSON.parse(cli(P, ["sync", "status", "--json"]).out);
      return `${s}; ${pa.out.split("\n")[0]}; own seq ${st.ownSeq}`;
    });
  }
}

for (const kind of hubsWanted) {
  try { await runHub(kind); } catch (err) { results.push({ hub: kind, step: "setup", ok: false, note: String(err.message).split("\n")[0] }); console.log(`FAIL ${kind} setup — ${err.message}`); }
}
writeFileSync(join(work, "e2e.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} steps passed. work dir: ${work}`);
process.exitCode = failed.length ? 1 : 0;
