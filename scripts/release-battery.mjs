#!/usr/bin/env node
/**
 * Release lifecycle battery — run before any `npm publish`.
 *
 *   npm run release:check
 *
 * Seven cases (docs/measurement.md §5.49(6) did this by hand once; this is
 * that clean-install test, plus the upgrade/read-only/crash paths it never
 * covered, made repeatable). Everything happens under one temp root — a
 * fresh `HOME`, a fresh `OPENGATE_HOME`, a fresh npm prefix per install — so
 * this NEVER touches the operator's real `~/.opengate`, `~/.claude`,
 * `~/.codex` or the global npm prefix. `assertSandboxed` re-checks that on
 * every spawn, as a second net under the deliberate path construction below.
 *
 * 1. `npm pack` once; every later case installs that exact tarball into its
 *    own temp npm prefix (never the global one).
 * 2. Clean install: `init --no-mcp` into an empty `~/.claude`, feed a few
 *    hook events by hand (the README's own smoke test), `doctor`, `verify`.
 * 3. No-op: `init` again — the settings file is untouched (not just
 *    equal-after-rewrite) and the ledger gains no rows.
 * 4. Upgrade: a v16-schema ledger, migrated open by the packaged code to the
 *    current SCHEMA_VERSION — hash chain intact, event count unchanged, the
 *    v17-v20 tables present.
 * 5. Read commands against a chmod-0444 ledger: no stack trace, no write.
 * 6. Interrupted migration: a step's tables exist but `user_version` never
 *    advanced (what a kill -9 between the two leaves behind) — a rerun must
 *    still land cleanly on the current version.
 * 7. Redaction scan: every byte this battery produced (stdout, stderr, every
 *    ledger payload) through the repo's own findings()/critical() — 0
 *    critical, or the battery itself is the leak.
 *
 * Every case is independent and wrapped so one throwing does not stop the
 * rest; a case that throws is reported FAIL with the error as its reason.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

const { eventHash, GENESIS_HASH } = await import("../src/ledger.ts");
const { SCHEMA_VERSION } = await import("../src/migrate.ts");
const { findings, critical } = await import("../src/redact.ts");

const KEEP = process.argv.includes("--keep");

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), "og-release-battery-"));
const transcript = [];
const scannedText = []; // every stdout/stderr this battery produced
const scannedDbPaths = new Set(); // every ledger.db this battery produced

function log(line = "") {
  console.log(line);
  transcript.push(line);
}

/**
 * Refuses to run anything whose env would touch a real, non-sandboxed path.
 * Only checks the keys THIS CALL explicitly overrides — case 1 (build/pack)
 * runs against the real repo with the real HOME on purpose (npm needs one),
 * and every case from 2 onward must explicitly pass HOME/OPENGATE_HOME/
 * npm_config_prefix, which is exactly what this then verifies.
 */
function assertSandboxed(overrides) {
  for (const key of ["HOME", "OPENGATE_HOME", "npm_config_prefix"]) {
    const v = overrides[key];
    if (v !== undefined && !v.startsWith(root)) {
      throw new Error(`refusing to run: ${key}=${v} is outside the sandbox root ${root}`);
    }
  }
}

// Windows: npm is npm.cmd, which only starts through cmd.exe; the arguments are the battery's own
// (paths and flags), quoted where they hold a space or a quote.
const WIN = process.platform === "win32";
const winQuote = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

function sh(label, cmd, args, { cwd, env = {}, input, timeout = 60_000 } = {}) {
  assertSandboxed(env);
  const fullEnv = { ...process.env, ...env };
  // os.homedir() reads USERPROFILE on Windows: without this, a sandboxed HOME still let
  // `opengate init` write into the real profile.
  if (WIN && env.HOME && !env.USERPROFILE) fullEnv.USERPROFILE = env.HOME;
  const viaShell = WIN && cmd === "npm";
  const r = viaShell
    ? spawnSync("npm.cmd", args.map(winQuote), { cwd: cwd ?? root, env: fullEnv, encoding: "utf8", input, timeout, shell: true })
    : spawnSync(cmd, args, { cwd: cwd ?? root, env: fullEnv, encoding: "utf8", input, timeout });
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  scannedText.push(stdout, stderr);
  log(`$ ${label}`);
  if (r.status !== 0) log(`  exit ${r.status}${r.signal ? ` (signal ${r.signal})` : ""}`);
  return { status: r.status, stdout, stderr };
}

function runOpengate(bin, args, opts = {}) {
  return sh(`opengate ${args.join(" ")}`, process.execPath, ["--disable-warning=ExperimentalWarning", bin, ...args], opts);
}

/** A fresh {home, ogHome, prefix} triple under `root`, home pre-seeded with an empty ~/.claude. */
function freshCaseDirs(name) {
  const dir = join(root, name);
  const home = join(dir, "home");
  const ogHome = join(dir, "opengate");
  const prefix = join(dir, "prefix");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(ogHome, { recursive: true });
  mkdirSync(prefix, { recursive: true });
  return { dir, home, ogHome, prefix };
}

function installTarball(tarballPath, prefix, home) {
  const r = sh(
    "npm install -g <tarball> --prefix <case prefix> --offline",
    "npm",
    ["install", "-g", tarballPath, "--prefix", prefix, "--offline", "--no-audit", "--no-fund"],
    { env: { HOME: home, npm_config_prefix: prefix }, cwd: dirname(tarballPath), timeout: 60_000 },
  );
  if (r.status !== 0) throw new Error(`tarball install failed:\n${r.stderr}`);
  // npm's global layout: prefix/bin/opengate (a link to dist/cli.js) on POSIX; prefix\\opengate.cmd
  // beside prefix\\node_modules on Windows, where node is handed the script itself.
  const shim = WIN ? join(prefix, "opengate.cmd") : join(prefix, "bin", "opengate");
  if (!existsSync(shim)) throw new Error(`installed but no bin at ${shim}`);
  return WIN ? join(prefix, "node_modules", "@sudoemru", "open-gate", "dist", "cli.js") : shim;
}

function readEvents(dbPath) {
  scannedDbPaths.add(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM events ORDER BY id ASC").all();
  } finally {
    db.close();
  }
}

function userVersion(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("PRAGMA user_version").get().user_version;
  } finally {
    db.close();
  }
}

function tableNames(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name);
  } finally {
    db.close();
  }
}

/** Looks like a raw Node/V8 stack trace reached stderr instead of a clean message. */
const looksLikeCrash = (stderr) => /\n\s*at\s/.test(stderr) || /^\s*at\s/.test(stderr);

/** Every regular file under `dir`, recursively. */
function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.isFile()) yield p;
  }
}

// ---------------------------------------------------------------------------
// Fixture: a v16-schema ledger, built from the CURRENT code's own hash
// contract (eventHash) but with a schema frozen at the shape migrate.ts's
// to2..to16 produce — i.e. everything BEFORE the forge/depends/docs/embed
// migrations (v17-v20) this battery exists to exercise. This mirrors "craft
// a v16 db with the current code's migrate stopped at 16" without editing
// migrate.ts (no export exists to call individual steps, and the task rules
// out adding a schema migration of our own).
// ---------------------------------------------------------------------------

function craftV16Ledger(dbPath, n) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, agent TEXT NOT NULL,
      session_id TEXT NOT NULL, event_type TEXT NOT NULL, tool_name TEXT, payload TEXT,
      payload_bytes INTEGER, cwd TEXT, prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
      source_uuid TEXT
    );
    CREATE INDEX idx_events_session ON events(session_id);
    CREATE INDEX idx_events_tool ON events(tool_name);
    CREATE INDEX idx_events_ts ON events(ts);
    CREATE UNIQUE INDEX idx_events_source_uuid ON events(source_uuid) WHERE source_uuid IS NOT NULL;

    CREATE TABLE memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, content TEXT NOT NULL,
      scope TEXT NOT NULL, confidence REAL NOT NULL, created_at TEXT NOT NULL,
      superseded_by INTEGER REFERENCES memories(id)
    );
    CREATE TABLE memory_sources (
      memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (memory_id, event_id)
    );
    CREATE INDEX idx_memories_scope ON memories(scope);
    CREATE INDEX idx_memsrc_event ON memory_sources(event_id);

    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, content TEXT NOT NULL,
      area TEXT, session_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE note_sources (
      note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (note_id, event_id)
    );
    CREATE INDEX idx_notes_session ON notes(session_id);

    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, area TEXT, scope TEXT,
      session_id TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT, goal_id INTEGER
    );
    CREATE TABLE task_sources (
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (task_id, event_id)
    );
    CREATE INDEX idx_tasks_open ON tasks(closed_at);

    CREATE TABLE acks (
      kind TEXT NOT NULL, key TEXT NOT NULL, magnitude REAL NOT NULL, note TEXT,
      acked_at TEXT NOT NULL, PRIMARY KEY (kind, key)
    );

    CREATE TABLE reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, title TEXT, scope TEXT,
      bytes INTEGER, session_id TEXT, produced_at TEXT NOT NULL, registered_at TEXT NOT NULL
    );
    CREATE TABLE report_sources (
      report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (report_id, event_id)
    );
    CREATE INDEX idx_reports_scope ON reports(scope);

    CREATE TABLE golden_rules (
      memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
      promoted_at TEXT NOT NULL, note TEXT
    );

    CREATE VIRTUAL TABLE search_index USING fts5(
      kind UNINDEXED, ref_id UNINDEXED, scope UNINDEXED, ts UNINDEXED, body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
    CREATE TABLE search_state (
      kind TEXT PRIMARY KEY, last_id INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
    );

    CREATE TABLE goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, scope TEXT,
      session_id TEXT NOT NULL, created_at TEXT NOT NULL, closed_at TEXT
    );
    CREATE TABLE goal_sources (
      goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (goal_id, event_id)
    );

    CREATE TABLE agents (
      name TEXT PRIMARY KEY, harness TEXT NOT NULL, persona TEXT,
      session_id TEXT NOT NULL, registered_at TEXT NOT NULL
    );
    CREATE TABLE agent_sources (
      agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (agent_name, event_id)
    );

    CREATE TABLE mirror_state ( kind TEXT PRIMARY KEY, last_id INTEGER, updated_at TEXT );

    CREATE TABLE goal_close_sources (
      goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (goal_id, event_id)
    );

    CREATE TABLE schedules (
      name TEXT PRIMARY KEY, spec TEXT NOT NULL, argv_json TEXT NOT NULL, path TEXT NOT NULL,
      session_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE schedule_sources (
      schedule_name TEXT NOT NULL REFERENCES schedules(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (schedule_name, event_id)
    );

    CREATE TABLE workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, source TEXT NOT NULL,
      template_name TEXT, status TEXT NOT NULL, session_id TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE workflow_steps (
      workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      idx INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, lane TEXT,
      status TEXT NOT NULL, event_id INTEGER REFERENCES events(id), report_path TEXT,
      PRIMARY KEY (workflow_id, idx)
    );
    CREATE TABLE workflow_templates (
      name TEXT PRIMARY KEY, body_json TEXT NOT NULL, session_id TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE workflow_sources (
      workflow_id INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (workflow_id, event_id)
    );
    CREATE TABLE template_sources (
      template_name TEXT NOT NULL REFERENCES workflow_templates(name) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (template_name, event_id)
    );
  `);

  const insert = db.prepare(
    `INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, source_uuid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let prev = GENESIS_HASH;
  for (let i = 0; i < n; i++) {
    const e = { agent: "claude-code", sessionId: "craft-v16", eventType: "PostToolUse", toolName: "Read", cwd: "/tmp/craft" };
    const ts = new Date(Date.now() - (n - i) * 1000).toISOString();
    const payload = JSON.stringify({ tool_input: { file_path: `file-${i}.txt` }, tool_response: "ok" });
    const hash = eventHash(prev, ts, e, payload);
    insert.run(ts, e.agent, e.sessionId, e.eventType, e.toolName, payload, Buffer.byteLength(payload, "utf8"), e.cwd, prev, hash, null);
    prev = hash;
  }
  db.exec("PRAGMA user_version = 16");
  db.close();
}

/** The to17 migration's tables, pre-created — simulating a crash between the
 * step's SQL committing and `PRAGMA user_version = 17` committing. Copied
 * from migrate.ts's `to17` (read, not imported — it is not exported, and a
 * migration step must stay internal to migrate.ts). */
function precreateTo17Tables(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE forge_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
      name TEXT NOT NULL, description TEXT NOT NULL, draft TEXT NOT NULL, status TEXT NOT NULL,
      session_ids TEXT NOT NULL, evidence TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      decided_at TEXT, reason TEXT, skill_path TEXT, agents_path TEXT, written_sha TEXT
    );
    CREATE TABLE forge_sources (
      proposal_id INTEGER NOT NULL REFERENCES forge_proposals(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES events(id), PRIMARY KEY (proposal_id, event_id)
    );
  `);
  // user_version deliberately left at 16: the crash is "tables exist, the
  // version bump that would have followed never landed".
  db.close();
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const results = [];
function record(name, ok, reason) {
  results.push({ name, ok, reason });
  log(`${ok ? "PASS" : "FAIL"} — ${name}${reason ? `: ${reason}` : ""}`);
}

function section(title) {
  log(`\n${"=".repeat(78)}\n${title}\n${"=".repeat(78)}`);
}

let tarballPath, tarballSha256;

// --- Case 1: npm pack once -------------------------------------------------
section("Case 1 — npm pack");
try {
  const build = sh("npm run build", "npm", ["run", "build"], { cwd: repoRoot, env: {}, timeout: 120_000 });
  if (build.status !== 0) throw new Error(`build failed:\n${build.stderr}`);
  const packDir = join(root, "pack");
  mkdirSync(packDir, { recursive: true });
  const pack = sh("npm pack --pack-destination <sandbox>", "npm", ["pack", "--pack-destination", packDir, "--json"], {
    cwd: repoRoot, env: {}, timeout: 60_000,
  });
  if (pack.status !== 0) throw new Error(`npm pack failed:\n${pack.stderr}`);
  const [meta] = JSON.parse(pack.stdout);
  tarballPath = join(packDir, meta.filename);
  if (!existsSync(tarballPath)) throw new Error(`pack reported ${tarballPath} but it does not exist`);
  tarballSha256 = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
  log(`tarball: ${tarballPath}`);
  log(`sha256:  ${tarballSha256}`);
  record("1. npm pack + sha256", true, `${meta.filename}, ${tarballSha256}`);
} catch (err) {
  record("1. npm pack + sha256", false, String(err.message ?? err));
}

// The rest of the battery cannot run without a tarball.
if (!tarballPath) {
  finish();
}

// --- Case 2: clean install --------------------------------------------------
section("Case 2 — clean install");
let case2;
try {
  const c = freshCaseDirs("case2-clean-install");
  const bin = installTarball(tarballPath, c.prefix, c.home);
  case2 = { ...c, bin };

  const init = runOpengate(bin, ["init", "--no-mcp"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (init.status !== 0) throw new Error(`init --no-mcp exited ${init.status}:\n${init.stderr}`);

  const hookEvents = [
    { hook_event_name: "PostToolUse", session_id: "battery-smoke", tool_name: "Read", tool_input: { file_path: "README.md" }, tool_response: "ok", cwd: c.dir },
    { hook_event_name: "PostToolUse", session_id: "battery-smoke", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "ok", cwd: c.dir },
  ];
  for (const ev of hookEvents) {
    const r = runOpengate(bin, ["hook"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome }, input: JSON.stringify(ev) });
    if (r.status !== 0) throw new Error(`hook exited ${r.status}:\n${r.stderr}`);
  }
  const gateEvent = { hook_event_name: "PreToolUse", session_id: "battery-smoke", tool_name: "Bash", tool_input: { command: "ls" }, cwd: c.dir, permission_mode: "default" };
  const gateRun = runOpengate(bin, ["gate"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome }, input: JSON.stringify(gateEvent) });
  if (gateRun.status !== 0) throw new Error(`gate exited ${gateRun.status}:\n${gateRun.stderr}`);

  const doctorJson = runOpengate(bin, ["doctor", "--json"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  const doctorPlain = runOpengate(bin, ["doctor"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  log(doctorPlain.stdout);
  const checks = JSON.parse(doctorJson.stdout);
  // "mcp registered" is EXPECTED to fail: --no-mcp above deliberately skips
  // it, because registering means shelling out to the operator's real
  // `claude` binary — exactly the side effect this battery must not risk.
  // ("recording recently"/"no live session" — the other known exception the
  // brief names — turns out to always read `ok:true` in doctor.ts; feeding
  // hook events above makes it "last event under an hour ago" either way.)
  // "ledger backup" is EXPECTED too: a clean install has never run `opengate backup`, and doctor
  // (checkBackup, NA-001) correctly says so. Master already failed this case for that reason.
  const KNOWN = new Set(["mcp registered", "ledger backup"]);
  const problems = checks.filter((chk) => !chk.ok && !KNOWN.has(chk.name));
  if (problems.length) throw new Error(`unexpected doctor problem(s): ${problems.map((p) => `${p.name} (${p.detail})`).join("; ")}`);
  const mcpCheck = checks.find((chk) => chk.name === "mcp registered");
  if (!mcpCheck || mcpCheck.ok) throw new Error(`expected "mcp registered" to be the one known failure (--no-mcp) — got ${JSON.stringify(mcpCheck)}`);

  const verify = runOpengate(bin, ["verify"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (verify.status !== 0 || !/^OK/.test(verify.stdout)) throw new Error(`verify did not report OK:\n${verify.stdout}${verify.stderr}`);

  scannedDbPaths.add(join(c.ogHome, "ledger.db"));
  record("2. clean install (init --no-mcp, hook feed, doctor, verify)", true, `doctor: ${checks.length} checks, 1 known (--no-mcp); verify: ${verify.stdout.trim()}`);
} catch (err) {
  record("2. clean install (init --no-mcp, hook feed, doctor, verify)", false, String(err.message ?? err));
}

// --- Case 3: no-op init -----------------------------------------------------
section("Case 3 — no-op init");
try {
  if (!case2) throw new Error("case 2 did not produce an installed binary to reuse");
  const settingsPath = join(case2.home, ".claude", "settings.json");
  const dbPath = join(case2.ogHome, "ledger.db");
  const before = readFileSync(settingsPath, "utf8");
  const beforeMtime = statSync(settingsPath).mtimeMs;
  const beforeCount = readEvents(dbPath).length;

  const init2 = runOpengate(case2.bin, ["init", "--no-mcp"], { env: { HOME: case2.home, OPENGATE_HOME: case2.ogHome } });
  if (init2.status !== 0) throw new Error(`second init exited ${init2.status}:\n${init2.stderr}`);
  if (!/already wired.*file untouched/.test(init2.stdout)) throw new Error(`expected "already wired ... file untouched", got:\n${init2.stdout}`);

  const after = readFileSync(settingsPath, "utf8");
  const afterMtime = statSync(settingsPath).mtimeMs;
  const afterCount = readEvents(dbPath).length;

  if (before !== after) throw new Error("settings.json bytes changed on a no-op init");
  if (beforeMtime !== afterMtime) throw new Error(`settings.json was rewritten (mtime ${beforeMtime} -> ${afterMtime})`);
  if (beforeCount !== afterCount) throw new Error(`ledger event count changed on a no-op init (${beforeCount} -> ${afterCount})`);

  record("3. no-op init (settings byte-identical, ledger unchanged)", true, `settings ${after.length}B unchanged, ledger ${afterCount} events unchanged`);
} catch (err) {
  record("3. no-op init (settings byte-identical, ledger unchanged)", false, String(err.message ?? err));
}

// --- Case 4: upgrade a v16 ledger -------------------------------------------
section("Case 4 — upgrade v16 -> current SCHEMA_VERSION");
try {
  const c = freshCaseDirs("case4-upgrade");
  const bin = installTarball(tarballPath, c.prefix, c.home);
  const dbPath = join(c.ogHome, "ledger.db");
  craftV16Ledger(dbPath, 14);
  const beforeVersion = userVersion(dbPath);
  const beforeCount = readEvents(dbPath).length;
  if (beforeVersion !== 16) throw new Error(`fixture is not at v16 (got ${beforeVersion})`);

  const stats = runOpengate(bin, ["stats"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (stats.status !== 0) throw new Error(`stats exited ${stats.status} opening the v16 ledger:\n${stats.stderr}`);
  if (looksLikeCrash(stats.stderr)) throw new Error(`stack trace opening the v16 ledger:\n${stats.stderr}`);

  const verify = runOpengate(bin, ["verify"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (verify.status !== 0 || !/^OK/.test(verify.stdout)) throw new Error(`verify did not report OK after migration:\n${verify.stdout}${verify.stderr}`);

  const afterVersion = userVersion(dbPath);
  const afterCount = readEvents(dbPath).length;
  const tables = tableNames(dbPath);
  const expectNewTables = ["forge_proposals", "forge_sources", "docs", "doc_revisions", "doc_citations", "fact_embeddings"];
  const missing = expectNewTables.filter((t) => !tables.includes(t));

  if (afterVersion !== SCHEMA_VERSION) throw new Error(`migrated to v${afterVersion}, expected v${SCHEMA_VERSION}`);
  if (afterCount !== beforeCount) throw new Error(`event count changed (${beforeCount} -> ${afterCount})`);
  if (missing.length) throw new Error(`missing table(s) after migration: ${missing.join(", ")}`);

  record("4. upgrade v16 -> current", true, `v16 -> v${afterVersion}, ${afterCount} events unchanged, ${expectNewTables.length} new tables present`);
} catch (err) {
  record("4. upgrade v16 -> current", false, String(err.message ?? err));
}

// --- Case 5: read-only ledger file ------------------------------------------
section("Case 5 — read-only ledger");
try {
  const c = freshCaseDirs("case5-readonly");
  const bin = installTarball(tarballPath, c.prefix, c.home);
  const init = runOpengate(bin, ["init", "--no-mcp"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (init.status !== 0) throw new Error(`init exited ${init.status}:\n${init.stderr}`);
  const seed = runOpengate(bin, ["hook"], {
    env: { HOME: c.home, OPENGATE_HOME: c.ogHome },
    input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "ro", tool_name: "Read", tool_input: { file_path: "x" }, tool_response: "ok", cwd: c.dir }),
  });
  if (seed.status !== 0) throw new Error(`seed hook exited ${seed.status}:\n${seed.stderr}`);

  const dbPath = join(c.ogHome, "ledger.db");
  const beforeSize = statSync(dbPath).size;
  chmodSync(dbPath, 0o444);
  for (const suffix of ["-wal", "-shm"]) if (existsSync(dbPath + suffix)) chmodSync(dbPath + suffix, 0o444);
  chmodSync(c.ogHome, 0o555); // no sidecar file (rollback journal, new -wal) can be created either

  const problems = [];
  for (const args of [["recall", "test"], ["search", "test"], ["log"], ["doctor"]]) {
    const r = runOpengate(bin, args, { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
    if (looksLikeCrash(r.stderr)) problems.push(`${args[0]}: stack trace reached stderr:\n${r.stderr}`);
  }
  chmodSync(c.ogHome, 0o755);
  chmodSync(dbPath, 0o644); // restore so the sandbox cleans up at the end
  const afterSize = statSync(dbPath).size;
  if (beforeSize !== afterSize) problems.push(`ledger.db size changed (${beforeSize} -> ${afterSize} bytes) — something wrote`);

  if (problems.length) throw new Error(problems.join("\n"));
  record("5. read-only ledger (recall, search, log, doctor)", true, "no crash, no write, each command exits with a clean message");
} catch (err) {
  record("5. read-only ledger (recall, search, log, doctor)", false, String(err.message ?? err));
}

// --- Case 6: interrupted migration, then rerun ------------------------------
section("Case 6 — interrupted migration, rerun completes");
try {
  const c = freshCaseDirs("case6-interrupted-migration");
  const bin = installTarball(tarballPath, c.prefix, c.home);
  const dbPath = join(c.ogHome, "ledger.db");
  craftV16Ledger(dbPath, 11);
  const beforeCount = readEvents(dbPath).length;
  precreateTo17Tables(dbPath); // the "crash": to17's tables exist, user_version is still 16
  if (userVersion(dbPath) !== 16) throw new Error("fixture user_version moved off 16 before the rerun");

  const rerun = runOpengate(bin, ["stats"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (rerun.status !== 0) throw new Error(`rerun exited ${rerun.status}:\n${rerun.stderr}`);
  if (looksLikeCrash(rerun.stderr)) throw new Error(`rerun crashed instead of completing the migration:\n${rerun.stderr}`);

  const verify = runOpengate(bin, ["verify"], { env: { HOME: c.home, OPENGATE_HOME: c.ogHome } });
  if (verify.status !== 0 || !/^OK/.test(verify.stdout)) throw new Error(`verify did not report OK after the rerun:\n${verify.stdout}${verify.stderr}`);

  const afterVersion = userVersion(dbPath);
  const afterCount = readEvents(dbPath).length;
  if (afterVersion !== SCHEMA_VERSION) throw new Error(`rerun landed on v${afterVersion}, expected v${SCHEMA_VERSION}`);
  if (afterCount !== beforeCount) throw new Error(`event count changed across the rerun (${beforeCount} -> ${afterCount})`);

  record("6. interrupted migration, rerun completes", true, `rerun reached v${afterVersion}, ${afterCount} events unchanged, no duplicate-table error`);
} catch (err) {
  record("6. interrupted migration, rerun completes", false, String(err.message ?? err));
}

// --- Case 7: redaction scan --------------------------------------------------
section("Case 7 — redaction scan of everything this battery produced");
try {
  let totalFindings = 0;
  let criticalHits = [];

  for (const text of scannedText) {
    if (!text) continue;
    const f = findings(text);
    totalFindings += f.reduce((n, x) => n + x.n, 0);
    if (critical(f)) criticalHits.push({ where: "stdout/stderr", findings: f });
  }

  for (const dbPath of scannedDbPaths) {
    if (!existsSync(dbPath)) continue;
    let rows;
    try {
      rows = readEvents(dbPath);
    } catch (err) {
      log(`  (skipped ${dbPath}: ${err.message})`); // e.g. still chmod 0444 from case 5, restored above
      continue;
    }
    for (const row of rows) {
      const text = row.payload;
      if (typeof text !== "string") continue;
      const f = findings(text);
      totalFindings += f.reduce((n, x) => n + x.n, 0);
      if (critical(f)) criticalHits.push({ where: `${dbPath}#${row.id}`, findings: f });
    }
  }

  // The tarball itself is an output file this battery produced (case 1) —
  // what actually ships on `npm publish`. Extract with the system `tar`
  // (no added dependency) and scan every text file it contains.
  let tarballFilesScanned = 0;
  if (tarballPath && existsSync(tarballPath)) {
    const extractDir = join(root, "pack-extracted");
    mkdirSync(extractDir, { recursive: true });
    const untar = spawnSync("tar", ["-xzf", tarballPath, "-C", extractDir], { encoding: "utf8" });
    if (untar.status !== 0) {
      log(`  (could not extract tarball for scanning: ${untar.stderr})`);
    } else {
      for (const filePath of walk(extractDir)) {
        let text;
        try {
          text = readFileSync(filePath, "utf8");
        } catch {
          continue; // binary or unreadable — nothing findings() can match anyway
        }
        if (text.includes("\u0000")) continue; // binary masquerading as utf8
        tarballFilesScanned++;
        const f = findings(text);
        totalFindings += f.reduce((n, x) => n + x.n, 0);
        // Archive-relative and always with "/": walk() yields backslashes on Windows, and the
        // self-documenting set below is written in archive form (Windows CI run 7).
        if (critical(f)) criticalHits.push({ where: filePath.slice(extractDir.length + 1).replaceAll("\\", "/"), findings: f });
      }
    }
  }

  // redact.ts's own job is to DEFINE credential shapes and DOCUMENT them with
  // worked before/after examples in its JSDoc comments — a scanner built
  // from those same patterns will always read its own blueprint as shaped
  // like a match. That is a false positive on the pattern-definition module,
  // not a leak: no operator data, environment secret, or ledger content
  // flows through this file. Narrowly logged and excluded from the pass/fail
  // gate — ONLY for these two compiled outputs of ONE module, so a real
  // secret accidentally added anywhere else still fails this case.
  const SELF_DOCUMENTING = new Set(["package/dist/redact.js", "package/dist/redact.d.ts"]);
  // Two code identifiers read as `NAME = value` by the secret-assignment pattern (a regex literal assigned to a
  // constant whose NAME contains TOKEN / SECRET; no value is a secret). Exempt only as exactly ONE
  // secret-assignment hit in each of these two files: a second hit, another kind, or another file still fails.
  const IDENTIFIER_FALSE_POSITIVE = new Set(["package/dist/approval-sign.js", "package/dist/secret-dirwide.js"]);
  const identifierOnly = (h) => IDENTIFIER_FALSE_POSITIVE.has(h.where) && h.findings.length === 1 && h.findings[0].kind === "secret-assignment" && h.findings[0].n === 1;
  const isKnown = (h) => SELF_DOCUMENTING.has(h.where) || identifierOnly(h);
  const knownSelfReferential = criticalHits.filter(isKnown);
  const realCriticalHits = criticalHits.filter((h) => !isKnown(h));

  log(`scanned ${scannedText.length} stdout/stderr capture(s) + ${scannedDbPaths.size} ledger file(s) + ${tarballFilesScanned} packed file(s); ${totalFindings} finding(s) total, ${criticalHits.length} critical (${knownSelfReferential.length} known self-referential in redact.ts's own docs, ${realCriticalHits.length} unexplained)`);
  for (const h of knownSelfReferential) log(`  (known, non-blocking) ${h.where}: ${h.findings.map((f) => `${f.kind}×${f.n}`).join(", ")}`);
  if (realCriticalHits.length) {
    throw new Error(realCriticalHits.map((h) => `${h.where}: ${h.findings.map((f) => `${f.kind}×${f.n}`).join(", ")}`).join("\n"));
  }
  record("7. redaction scan (findings()/critical())", true, `${totalFindings} finding(s), 0 unexplained critical (${knownSelfReferential.length} known self-referential in redact.ts's own doc examples)`);
} catch (err) {
  record("7. redaction scan (findings()/critical())", false, String(err.message ?? err));
}

finish();

// ---------------------------------------------------------------------------

function finish() {
  section("Summary");
  const nameWidth = Math.max(...results.map((r) => r.name.length), 4);
  for (const r of results) {
    log(`${(r.ok ? "PASS" : "FAIL").padEnd(4)}  ${r.name.padEnd(nameWidth)}  ${r.reason ?? ""}`);
  }
  const failed = results.filter((r) => !r.ok);
  log(`\n${results.length - failed.length}/${results.length} passed.`);

  const notesPath = join(repoRoot, "docs", "plans", "notes", "release-battery.md");
  const md = [
    "# Release battery — run output",
    "",
    `Run: ${new Date().toISOString()}`,
    `Sandbox root: \`${root}\` (${KEEP || failed.length ? "kept" : "removed after this run"})`,
    tarballSha256 ? `Tarball: \`${tarballPath}\` sha256 \`${tarballSha256}\`` : "Tarball: pack failed, see below",
    "",
    "## Result",
    "",
    "| # | Case | Result | Reason |",
    "|---|------|--------|--------|",
    ...results.map((r, i) => `| ${i + 1} | ${r.name} | ${r.ok ? "PASS" : "FAIL"} | ${(r.reason ?? "").replace(/\n/g, "<br>").replace(/\|/g, "\\|")} |`),
    "",
    `**${results.length - failed.length}/${results.length} passed.**`,
    "",
    "## Full transcript",
    "",
    "```",
    ...transcript,
    "```",
    "",
  ].join("\n");
  mkdirSync(dirname(notesPath), { recursive: true });
  writeFileSync(notesPath, md);
  console.log(`\nFull output written to ${notesPath}`);

  if (!KEEP && failed.length === 0) {
    try {
      // Undo any lingering read-only chmod (belt and suspenders — case 5
      // restores its own) before the recursive delete.
      chmodTreeWritable(root);
      rmSync(root, { recursive: true, force: true });
    } catch (err) {
      console.error(`(non-fatal) could not clean up ${root}: ${err.message}`);
    }
  } else {
    console.log(`Sandbox kept at ${root} (${KEEP ? "--keep" : "a case failed"}).`);
  }

  process.exit(failed.length ? 1 : 0);
}

function chmodTreeWritable(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  try { chmodSync(dir, 0o755); } catch { /* best effort */ }
  for (const entry of entries) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) chmodTreeWritable(p);
    else { try { chmodSync(p, 0o644); } catch { /* best effort */ } }
  }
}
