#!/usr/bin/env node
/**
 * D5 ablation runner — "brain on" vs "brain off", same model, same prompt, same
 * workdir snapshot. Design and the reasons for every isolation step:
 * docs/plans/2026-10-07-d5-ablation.md.
 *
 *   node scripts/ablation/run.mjs --dry-run
 *   node scripts/ablation/run.mjs --lane claude --model haiku --tasks 'c*' --runs 3
 *   node scripts/ablation/run.mjs --lane codex  --model gpt-5.6-sol --tasks 'c1-*' --runs 1
 *
 * Flags
 *   --lane claude|codex     agent CLI (default claude)
 *   --model <id>            model for BOTH arms (required for a real run)
 *   --tasks <glob>          matched against task ids; `*` only (default `*`)
 *   --runs N                runs per task per arm (default 3)
 *   --dry-run               print the matrix and a COST ESTIMATE; spend nothing
 *   --max-calls N           refuse a real run bigger than this (default 24) — a guard against
 *                           typing a big number by accident
 *   --budget <usd>          REQUIRED for a real run: refuse to start when the cost estimate exceeds it
 *   --price-per-call <usd>  per-call price; required for a model the built-in table does not know
 *                           (the table is an ESTIMATE, labelled so in the output)
 *   --distractors <file>    standing facts of THIS project's scope (written by mine.mjs, git-ignored) added
 *                           to every ON brain so it is not a toy (default: ../distractors.json when present)
 *   --distractors-n N       how many of them (default 300)
 *   --allow-codex-auth-copy codex lane only: opt in to COPYING ~/.codex/auth.json into the temp CODEX_HOME.
 *                           WARNING: if codex refreshes the token inside the copy, the refreshed refresh
 *                           token dies with the temp dir while the real file keeps a rotated-out one,
 *                           which can log the operator out. Nothing is ever written back to ~/.codex.
 *   --seed N                arm-order + bootstrap seed (default 1)
 *   --timeout S             per agent call (default 240)
 *   --dir <tasks dir>       default: the private ablation task directory
 *   --lane stub --agent-cmd '<shell>'   plumbing test with a scripted "agent" (no model, no cost)
 *
 * claude lane needs an explicit credential (CLAUDE_CODE_OAUTH_TOKEN from
 * `claude setup-token`, or ANTHROPIC_API_KEY): the login lives in the macOS
 * keychain bound to the real home/config dir, and an isolated HOME cannot see it.
 * codex lane is OPT-IN (--allow-codex-auth-copy): it copies ~/.codex/auth.json into the arm's
 * temp CODEX_HOME (see the warning above). Default: refuse.
 *
 * Interruption: SIGINT/SIGTERM/SIGHUP and any throw delete the temp root(s) and keep every trial
 * measured so far — each trial is appended to results/<ts>.jsonl as soon as it completes.
 *
 * Nothing here ever writes to ~/.opengate or the real ~/.claude / ~/.codex.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  admitClaim, assertArmEnv, assertLayout, assertOffClean, assertOnWired, buildArmEnv, ceilingUsd, estimateCost, listTaskFiles, matrixOf, MIN_TASKS,
  mulberry32, priceFor, quotaText, realDir, renderSummaryTr, reportOf, runOracle, tmpRoot, typicalPerCall, validateTask, writeFiles,
} from "../../src/ablation.ts";
import { seedBrain } from "../../src/ablation-seed.ts";
import { laneSpend } from "../../src/lane-spend.ts";
import { laneUsage } from "../../src/runner.ts";
import { redact } from "../../src/redact.ts";
import { cleanMined } from "../../src/ablation-mine.ts";
import { digest, measureStamp } from "../../src/measure-stamp.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const CLI = join(repo, "src", "cli.ts");
const NODE = process.execPath;
const NODE_FLAGS = ["--disable-warning=ExperimentalWarning"];

// The runner seeds the ON brain IN-PROCESS, so its own env must be clean too: an inherited
// OPENGATE_KEY would encrypt the seeded ledger with a key the ON arm never receives (found by
// the end-to-end test with a deliberately dirty parent env). Keep what is needed, then strip.
const BASE_ENV = { ...process.env };
const REAL_OG_HOME = process.env.OPENGATE_HOME;
for (const k of Object.keys(process.env)) if (/^OPENGATE_/.test(k)) delete process.env[k];

const argv = process.argv.slice(2);
const has = (n) => argv.includes(`--${n}`);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d; };

const opts = {
  lane: arg("lane", "claude"),
  model: arg("model", null),
  glob: arg("tasks", "*"),
  runs: Number(arg("runs", 3)),
  dry: has("dry-run"),
  maxCalls: Number(arg("max-calls", 24)),
  budget: arg("budget", null) === null ? null : Number(arg("budget", null)),
  pricePerCall: arg("price-per-call", undefined) === undefined ? undefined : Number(arg("price-per-call", undefined)),
  allowCodexAuthCopy: has("allow-codex-auth-copy"),
  distractorsFile: resolve(arg("distractors", join(resolve(arg("dir", join(repo, "docs", "tests", "ablation", "tasks"))), "..", "distractors.json"))),
  distractorsN: Number(arg("distractors-n", 300)),
  seed: Number(arg("seed", 1)),
  timeout: Number(arg("timeout", 240)),
  dir: resolve(arg("dir", join(repo, "docs", "tests", "ablation", "tasks"))),
  agentCmd: arg("agent-cmd", null),
};
if (!["claude", "codex", "stub"].includes(opts.lane)) die(`unknown lane '${opts.lane}' (claude|codex|stub)`);
if (opts.lane === "stub" && !opts.agentCmd) die("the stub lane (plumbing tests, no model) needs --agent-cmd");
if (!Number.isInteger(opts.runs) || opts.runs < 1) die("--runs must be a positive integer");

function die(msg, code = 2) { console.error(`ablation: ${msg}`); process.exit(code); }

// ── cleanup: temp roots die with the process, however it ends ───────────────
const liveRoots = new Set();
let liveChild = null;
const WIN = process.platform === "win32";
/** Kill the agent and everything it spawned: a process group on POSIX, taskkill /T on Windows. */
function killTree(child) {
  if (!child?.pid) return;
  try {
    if (WIN) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch { /* already gone */ }
}
function cleanupRoots() { for (const r of liveRoots) { try { rmSync(r, { recursive: true, force: true }); } catch { /* best effort */ } } liveRoots.clear(); }
process.on("exit", cleanupRoots);
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(sig, () => {
    killTree(liveChild);
    cleanupRoots();
    console.error(`\nablation: ${sig} — temp roots deleted; trials measured so far are in the results/*.jsonl file`);
    process.exit(code);
  });
}

// What a call typically costs when the ledger holds no receipt for the lane. Labelled
// "default" in the output; replaced by measured numbers once a smoke or a real run exists.
const DEFAULTS = {
  stub: { tokens: 0, costUsd: 0 },
  claude: { tokens: 60_000, costUsd: null },   // a small edit task through `claude -p` (system prompt + tools dominate); dollars come from the price table
  codex: { tokens: 25_000, costUsd: null },    // subscription lane: tokens, no dollars unless --price-per-call
};
const CALL_CAP_USD = 1; // passed to the claude CLI as --max-budget-usd

/** Price per call and where it came from; null when unknown. */
function priceInfo() {
  if (opts.lane === "stub") return { usd: 0, source: "stub (no model)" };
  if (opts.pricePerCall !== undefined) return { usd: opts.pricePerCall, source: "--price-per-call" };
  try { return { usd: priceFor(opts.model, undefined), source: "built-in price table — an ESTIMATE, not a measurement" }; } catch { return null; }
}

function loadDistractors(tasks) {
  if (!existsSync(opts.distractorsFile)) return [];
  try {
    const doc = JSON.parse(readFileSync(opts.distractorsFile, "utf8"));
    // Re-cleaned on load: a hand-edited file must not smuggle a home path or a secret into a brain the agent can read.
    const facts = (doc.facts ?? []).map((f) => cleanMined(f.content, homedir())).filter(Boolean);
    const banned = tasks.flatMap((t) => [t.answer, t.stale, t.brainWrong].filter(Boolean));
    return facts.filter((c) => !banned.some((b) => c.includes(b)));
  } catch { return []; }
}

const globRe = new RegExp("^" + opts.glob.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");

function loadTasks() {
  const stampPath = join(opts.dir, "..", "admitted.json");
  const stamp = existsSync(stampPath) ? JSON.parse(readFileSync(stampPath, "utf8")) : {};
  const tasks = [], skipped = [];
  for (const file of listTaskFiles(opts.dir)) {
    const raw = readFileSync(file);
    const task = JSON.parse(raw.toString("utf8"));
    if (!globRe.test(task.id)) continue;
    const errs = validateTask(task);
    if (errs.length) { skipped.push(`${task.id}: ${errs[0]}`); continue; }
    if (stamp[task.id] !== createHash("sha256").update(raw).digest("hex")) { skipped.push(`${task.id}: not admitted (run scripts/ablation/admit.mjs; the file changed since its oracle self-check)`); continue; }
    tasks.push(task);
  }
  return { tasks, skipped };
}

function ledgerSpend() {
  // Read-only, and only the receipts that carry lane usage.
  const db = join(REAL_OG_HOME ?? join(homedir(), ".opengate"), "ledger.db");
  if (!existsSync(db)) return [];
  try {
    const d = new DatabaseSync(db, { readOnly: true });
    const rows = d.prepare("SELECT event_type, ts, payload FROM events WHERE event_type IN ('WorkflowStepRan','DistillRun') AND ts > ?").all(new Date(Date.now() - 30 * 86_400_000).toISOString());
    d.close();
    return laneSpend(rows.map((r) => ({ eventType: r.event_type, ts: r.ts, payload: r.payload })), { days: 30 });
  } catch { return []; }
}

function printPlan(tasks, skipped, distractors) {
  const m = matrixOf(tasks.map((t) => t.id), opts.runs);
  const typ = typicalPerCall(ledgerSpend(), opts.lane, DEFAULTS[opts.lane]);
  const price = priceInfo();
  const est = estimateCost(m.length, { ...typ, costUsd: price ? price.usd : typ.costUsd });
  const fam = (f) => tasks.filter((t) => t.family === f).length;
  console.log(`D5 ablation — lane ${opts.lane}${opts.model ? ` · model ${opts.model}` : ""} · ${tasks.length} admitted task(s) (conflict ${fam("conflict")}, derivable ${fam("derivable")}, stale-brain ${fam("stale")}; ${tasks.filter((t) => t.guessable).length} guessable) · ${opts.runs} run(s)/arm`);
  for (const s of skipped) console.log(`  skipped  ${s}`);
  console.log(`\n  ${"task".padEnd(26)} ${"family".padEnd(10)} runs  arms`);
  for (const t of tasks) console.log(`  ${(t.id + (t.guessable ? " *" : "")).padEnd(26)} ${t.family.padEnd(10)} ${String(opts.runs).padEnd(5)} ON,OFF`);
  if (tasks.some((t) => t.guessable)) console.log(`  (* guessable: answerable without the brain; reported on its own line)`);
  console.log(`\n  matrix: ${tasks.length} tasks x 2 arms x ${opts.runs} runs = ${m.length} agent calls`);
  console.log(`  ON brain: ${distractors.length ? `${Math.min(distractors.length, opts.distractorsN)} distractor facts of this project's scope (of ${distractors.length}) + the task's own facts` : "TOY BRAIN — no distractors file (run scripts/ablation/mine.mjs); the task's own ~7 facts only, far from a real brain"}`);
  console.log(`  typical call: ~${typ.tokens.toLocaleString("en-US")} tokens [${typ.source === "ledger" ? "from the ledger's lane receipts" : "DEFAULT — no receipt for this lane; unmeasured"}]${price ? `, ~$${price.usd.toFixed(3)}/call [${price.source}]` : ", NO price known — a real run needs --price-per-call"}`);
  console.log(`  COST ESTIMATE: ~${est.tokens.toLocaleString("en-US")} tokens${price ? `, ~$${(est.costUsd ?? 0).toFixed(2)}` : ""}   (estimate, not a measurement)`);
  console.log(`  HARD CEILING: ${m.length} calls x $${CALL_CAP_USD} (--max-budget-usd per call) = $${ceilingUsd(m.length, CALL_CAP_USD).toFixed(2)}${opts.lane === "claude" ? "" : " (enforced by the claude lane only; other lanes have no per-call dollar cap)"}`);
  if (m.length > opts.maxCalls) console.log(`  NOTE: ${m.length} calls > --max-calls ${opts.maxCalls}: a real run of this matrix would be REFUSED unless --max-calls is raised`);
  if (opts.budget !== null && price && (est.costUsd ?? 0) > opts.budget) console.log(`  NOTE: estimate $${(est.costUsd ?? 0).toFixed(2)} > --budget $${opts.budget}: a real run would be REFUSED`);
  const g = fam("conflict");
  console.log(`  note: the interval width is set by tasks per family (now conflict ${g}, derivable ${fam("derivable")}, stale ${fam("stale")}), not by runs; below 5 tasks no interval is printed; see docs/plans/2026-10-07-d5-ablation.md §7`);
  return { calls: m.length, est, price };
}

// ── one trial ───────────────────────────────────────────────────────────────

function sh(cmd, args, env, extra = {}) {
  return spawnSync(cmd, args, { env, encoding: "utf8", timeout: 60_000, ...extra });
}

/** Every file under a dir, hashed together: did the agent change anything at all? */
function snapshot(dir) {
  const h = createHash("sha256");
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = join(d, e.name); if (e.isDirectory()) walk(f); else { h.update(f); h.update(readFileSync(f)); } } };
  walk(dir);
  return h.digest("hex");
}

function prepareArm(arm, task, sharedEnvBase, distractors) {
  const root = tmpRoot();
  liveRoots.add(root); // registered BEFORE anything can throw: a failure below still leaves nothing behind
  try {
    const home = join(root, "home"), work = join(root, "work");
    mkdirSync(home, { recursive: true }); mkdirSync(work, { recursive: true });
    const realHome = homedir();
    const ogHome = join(home, ".opengate");
    writeFiles(work, task.workdir);
    const env = buildArmEnv(arm, { base: sharedEnvBase, home, ogHome: arm === "on" ? ogHome : undefined, realHome });
    if (opts.lane === "codex") env.CODEX_HOME = join(home, ".codex");

    let wired = 0;
    if (arm === "on") {
      const facts = [...task.brain.facts, ...distractors.slice(0, opts.distractorsN).map((content) => ({ content }))];
      seedBrain(ogHome, facts, work);
      const bin = `${NODE} ${NODE_FLAGS.join(" ")} ${CLI}`;
      const r = sh(NODE, [...NODE_FLAGS, CLI, "init", "--bin", bin, ...(opts.lane === "codex" ? ["--harness", "codex"] : [])], env);
      if (r.status !== 0) throw new Error(`opengate init failed in the temp home: ${redact((r.stderr || r.stdout || "").slice(0, 300))}`);
      wired = facts.length;
      // `init` registers the MCP server through the `claude` CLI; where that CLI is absent (CI, the stub lane)
      // it registers nothing. Write the same user-scope entry `claude mcp add` would, into the temp home only.
      if (opts.lane !== "codex") {
        const cj = join(home, ".claude.json");
        let cfg = {};
        try { cfg = JSON.parse(readFileSync(cj, "utf8")); } catch { /* none yet */ }
        if (!cfg.mcpServers?.opengate) {
          cfg.mcpServers = { ...cfg.mcpServers, opengate: { type: "stdio", command: NODE, args: [...NODE_FLAGS, CLI, "mcp"], env: {} } };
          writeFileSync(cj, JSON.stringify(cfg, null, 2));
        }
      }
    }
    if (opts.lane === "codex") {
      mkdirSync(env.CODEX_HOME, { recursive: true });
      const auth = join(realHome, ".codex", "auth.json");
      if (!existsSync(auth)) throw new Error("no ~/.codex/auth.json to copy");
      copyFileSync(auth, join(env.CODEX_HOME, "auth.json"));
      const toml = [`[projects."${work}"]`, `trust_level = "trusted"`];
      if (arm === "on") toml.push("", "[mcp_servers.opengate]", `command = "${NODE}"`, `args = [${[...NODE_FLAGS, CLI, "mcp"].map((a) => JSON.stringify(a)).join(", ")}]`,
        ...["recall", "why", "context", "search"].flatMap((t) => ["", `[mcp_servers.opengate.tools.${t}]`, `approval_mode = "approve"`]));
      writeFileSync(join(env.CODEX_HOME, "config.toml"), toml.join("\n") + "\n");
    }

    // The isolation assertions. A failure aborts the whole run: nothing measured under a leak is recorded.
    const bad = [
      ...assertLayout(root, home, work, realHome),
      ...assertArmEnv(arm, env, realHome),
      ...(arm === "off" ? assertOffClean(home) : assertOnWired(home, ogHome, wired, opts.lane === "codex" ? "codex" : "claude")),
    ];
    if (opts.lane === "claude" && arm === "off" && Object.keys(env).some((k) => /^OPENGATE_/.test(k))) bad.push("OPENGATE_* in OFF env");
    if (bad.length) throw new Error(`isolation assertion failed (${arm}): ${bad.join(" | ")}`);
    return { root, home, work: realDir(work), ogHome, env };
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    liveRoots.delete(root);
    throw e;
  }
}

/** Async so the signal handlers can run while an agent is working (spawnSync would block them). */
function runAgent(cmd, args, o) {
  return new Promise((done) => {
    let stdout = "", stderr = "", error = null, finished = false;
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], detached: !WIN, shell: !!o.shell });
    liveChild = child;
    const cap = 32 * 1024 * 1024;
    child.stdout.on("data", (b) => { if (stdout.length < cap) stdout += b; });
    child.stderr.on("data", (b) => { if (stderr.length < cap) stderr += b; });
    const timer = setTimeout(() => { error = { code: "ETIMEDOUT" }; killTree(child); }, o.timeoutMs);
    const end = (status) => { if (finished) return; finished = true; clearTimeout(timer); liveChild = null; done({ status, stdout, stderr, error }); };
    child.on("error", (e) => { error = e; end(null); });
    child.on("close", (code) => end(code));
  });
}

async function invoke(arm, task, ctx) {
  const t0 = Date.now();
  let args, cmd;
  if (opts.lane === "stub") {
    // POSIX: sh -c. Windows has no sh to rely on: let the platform shell (cmd.exe) run the command line.
    cmd = WIN ? opts.agentCmd : "sh";
    args = WIN ? [] : ["-c", opts.agentCmd];
  } else if (opts.lane === "claude") {
    cmd = "claude";
    args = ["-p", task.prompt, "--model", opts.model, "--output-format", "json", "--permission-mode", "acceptEdits",
      "--allowedTools", "Read", "Edit", "Write", "Glob", "Grep", ...(arm === "on" ? ["mcp__opengate"] : []), "--max-budget-usd", String(CALL_CAP_USD)];
  } else {
    cmd = "codex";
    args = ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "workspace-write", "-C", ctx.work, "-c", 'model_reasoning_effort="low"', ...(opts.model ? ["-m", opts.model] : []), task.prompt];
  }
  const before = snapshot(ctx.work);
  const r = await runAgent(cmd, args, { cwd: ctx.work, env: ctx.env, timeoutMs: opts.timeout * 1000, shell: WIN && opts.lane === "stub" });
  const ms = Date.now() - t0;
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const usage = laneUsage(opts.lane, opts.lane === "claude" ? (r.stdout ?? "") : out);
  let text = "";
  if (opts.lane === "claude") { try { text = JSON.parse(r.stdout).result ?? ""; } catch { /* keep empty */ } }
  // Credit exhaustion is read from the TEXT: codex and omp have exited 0 on it.
  const quota = quotaText(out);
  const error = quota ? `quota${r.status ? ` (exit ${r.status})` : " (exit 0)"}` : r.error ? String(r.error.code ?? r.error.message) : r.status !== 0 ? `exit ${r.status}` : null;
  // Infrastructure failure = the agent never really ran (spawn error/timeout), or exit 0 with no tokens and no file touched on a model lane.
  const unchanged = snapshot(ctx.work) === before;
  const idle = opts.lane !== "stub" && r.status === 0 && !usage?.totalTokens && unchanged;
  const infra = !!r.error || idle;
  return { ms, usage, error, quota, infra, text: redact(text).slice(0, 300), tail: redact(out.slice(-400)) };
}

function brainUse(ctx) {
  // How much the ON arm actually touched the brain, read from its own temp ledger.
  const p = join(ctx.ogHome, "ledger.db");
  if (!existsSync(p)) return null;
  try {
    const d = new DatabaseSync(p, { readOnly: true });
    const n = (t) => d.prepare("SELECT count(*) c FROM events WHERE event_type = ?").get(t).c;
    const out = { promptHints: n("PromptHint"), recalls: n("Recall"), gateDecisions: n("GateDecision") };
    d.close();
    return out;
  } catch { return null; }
}

function finalize(meta, trials, outDir, stampName, extraNotes, planned) {
  const scored = trials.filter((t) => !t.infra);
  if (!scored.length) return false;
  // Infrastructure failures stay out of the point lift; `planned` bounds how far they could move it (NB-001).
  const report = reportOf(scored, { seed: opts.seed, planned });
  for (const r of report) r.admission = admitClaim(meta, r);
  writeFileSync(join(outDir, `${stampName}.json`), JSON.stringify({ meta, trials, report }, null, 2) + "\n");
  const md = renderSummaryTr(meta, report) + extraNotes;
  writeFileSync(join(outDir, `${stampName}.md`), md);
  console.log("\n" + md);
  console.log(`results: ${join(outDir, stampName)}.{json,md,jsonl}`);
  return true;
}

async function main() {
  const { tasks, skipped } = loadTasks();
  const distractors = loadDistractors(tasks);
  const { calls, est, price } = printPlan(tasks, skipped, distractors);
  if (opts.dry) return;
  if (!tasks.length) die("no admitted task matches", 3);
  if (!opts.model && opts.lane !== "stub") die("--model is required for a real run");
  if (opts.lane === "codex" && !opts.allowCodexAuthCopy) {
    die("the codex lane copies ~/.codex/auth.json into a temp CODEX_HOME; if codex refreshes the token there, the real file keeps a rotated-out refresh token and the operator can be logged out. Refusing by default. Re-run with --allow-codex-auth-copy to accept that risk (nothing is ever written back to ~/.codex).", 3);
  }
  if (opts.lane !== "stub") {
    if (!price) die(`no price known for model '${opts.model}': pass --price-per-call <usd> (the built-in table is haiku/sonnet/opus only)`, 3);
    if (opts.budget === null || !Number.isFinite(opts.budget) || opts.budget <= 0) die("a real run needs --budget <usd>; it refuses to start when the estimate exceeds it", 3);
    if ((est.costUsd ?? 0) > opts.budget) die(`estimate ~$${(est.costUsd ?? 0).toFixed(2)} exceeds --budget $${opts.budget} (hard ceiling $${ceilingUsd(calls, CALL_CAP_USD)}); lower --runs/--tasks or raise the budget deliberately`, 3);
  }
  if (calls > opts.maxCalls) die(`${calls} calls exceeds --max-calls ${opts.maxCalls}; raise it deliberately`, 3);
  if (opts.lane === "claude" && !process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    die("the claude lane needs CLAUDE_CODE_OAUTH_TOKEN (claude setup-token) or ANTHROPIC_API_KEY: an isolated HOME cannot see the keychain login (measured 07.10: `claude auth status` -> loggedIn:false).", 3);
  }
  if (opts.lane === "codex") console.error("ablation: WARNING --allow-codex-auth-copy: ~/.codex/auth.json is copied to a temp CODEX_HOME; a token refresh there can log the operator out of codex.");

  const at = new Date().toISOString();
  const stampName = at.replace(/[:.]/g, "-");
  const outDir = join(opts.dir, "..", "results");
  mkdirSync(outDir, { recursive: true });
  const jsonl = join(outDir, `${stampName}.jsonl`);
  const meta = { lane: opts.lane, model: opts.model, runs: opts.runs, seed: opts.seed, at, tasks: tasks.map((t) => t.id), distractors: Math.min(distractors.length, opts.distractorsN), stoppedByQuota: false, fatal: null };
  // What was measured, how it is scored and under which conditions (NB-002): scripts/measure-compare.mjs reads it.
  meta.stamp = measureStamp({
    cwd: repo,
    workload: { tasks: digest([...tasks].sort((a, b) => (a.id < b.id ? -1 : 1))), distractors: digest(distractors.slice(0, opts.distractorsN)) },
    estimator: { name: "ablation-lift", version: 1, params: { bootstrapIters: 4000, minTasks: MIN_TASKS, infra: "excluded from the point lift, bounded by attrition" } },
    conditions: { lane: opts.lane, model: opts.model, runsPerArm: opts.runs, distractors: meta.distractors, timeoutSec: opts.timeout, agentCmd: opts.agentCmd ? digest(opts.agentCmd) : null },
  });
  const famOf = new Map(tasks.map((t) => [t.id, t.family]));
  const planned = matrixOf(tasks.map((t) => t.id), opts.runs).map((c) => ({ ...c, family: famOf.get(c.taskId) }));
  appendFileSync(jsonl, JSON.stringify({ meta }) + "\n");

  const rnd = mulberry32(opts.seed);
  const trials = [];
  const base = BASE_ENV;
  try {
    outer: for (const task of tasks) for (let run = 1; run <= opts.runs; run++) {
      const order = rnd() < 0.5 ? ["on", "off"] : ["off", "on"];
      for (const arm of order) {
        const ctx = prepareArm(arm, task, base, distractors);
        try {
          const got = await invoke(arm, task, ctx);
          if (got.quota) {
            // Not a verdict on the agent: stop spending and keep what was measured so far.
            console.error(`  quota/credit failure on ${task.id} ${arm}: ${got.tail.slice(-160).replace(/\s+/g, " ")}\n  stopping; this trial is NOT recorded as a failure.`);
            meta.stoppedByQuota = true;
            break outer;
          }
          const oracle = runOracle(task.oracle, ctx.work);
          const use = arm === "on" ? brainUse(ctx) : null;
          const rec = { taskId: task.id, family: task.family, guessable: !!task.guessable, arm, run, pass: oracle.pass, failures: oracle.failures, tokens: got.usage?.totalTokens ?? null, costUsd: got.usage?.costUsd ?? null, ms: got.ms, error: got.error, infra: got.infra, brainUse: use, finalText: got.text, ...(got.error || got.infra ? { tail: got.tail } : {}) };
          trials.push(rec);
          appendFileSync(jsonl, JSON.stringify(rec) + "\n"); // kept even if the run dies on the next trial
          console.log(`  ${task.id.padEnd(24)} ${arm.toUpperCase().padEnd(3)} run ${run}  ${got.infra ? "INFRA" : oracle.pass ? "PASS" : "fail"}  ${(got.ms / 1000).toFixed(1)}s${got.usage?.totalTokens ? `  ${got.usage.totalTokens} tok` : ""}${got.error ? `  ERROR ${got.error}  tail: ${JSON.stringify(got.tail.slice(-200))}` : ""}${use ? `  brain: ${use.promptHints} hint · ${use.recalls} recall${use.promptHints + use.recalls === 0 ? "  (INERT)" : ""}` : ""}`);
        } finally {
          rmSync(ctx.root, { recursive: true, force: true });
          liveRoots.delete(ctx.root);
        }
      }
    }
  } catch (e) {
    meta.fatal = redact(String(e?.message ?? e)).slice(0, 400);
    console.error(`ablation: ABORTED: ${meta.fatal}\n  temp roots deleted; ${trials.length} trial(s) measured so far are kept.`);
    process.exitCode = 1;
  }
  const infraN = trials.filter((t) => t.infra).length;
  const erroredN = trials.filter((t) => t.error && !t.infra).length;
  meta.infraTrials = infraN; meta.erroredTrials = erroredN;
  const notes = (meta.stoppedByQuota ? `\n> UYARI: koşu kota/kredi hatasıyla YARIDA kesildi; yalnız tamamlanan koşular raporda, eksik görevler hesaba katılmadı.\n` : "")
    + (meta.fatal ? `\n> UYARI: koşu bir hatayla YARIDA kesildi (${meta.fatal}); yalnız o âna kadar ölçülenler raporda.\n` : "")
    + (infraN ? `\n> ${infraN} koşu ALTYAPI hatasıyla bitti (araç hiç çalışmadı: zaman aşımı/başlatma hatası ya da jetonsuz ve dosyasız çıkış 0); bunlar puanlamaya GİRMEDİ, ham kayıtta \`infra\` alanı var.\n` : "")
    + (erroredN ? `\n> ${erroredN} koşu araç hatasıyla (sıfır olmayan çıkış) bitti; bunlar BAŞARISIZ sayıldı, sessizce atılmadı — ham kayıtta \`error\` alanı var.\n` : "")
    + (meta.distractors ? "" : `\n> UYARI: ON beyni OYUNCAK boyutta (yalnız görevin kendi ~7 olgusu); gerçek bir beyin yüzlerce olgu taşır — sonuçlar bu sınırla okunmalı.\n`);
  if (!finalize(meta, trials, outDir, stampName, notes, planned)) {
    if (!process.exitCode) die("no scored trial completed (quota/credit failure or infrastructure error?) — nothing to report", 4);
  }
}

await main();
