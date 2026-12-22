import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { CACHE_FILE, cacheHit, cmdStatusline, readCache, statusline, watchKey } from "./statusline.ts";
import { left, paceModes, refresh, renderLine } from "./statusline-refresh.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-12-18T10:00:00.000Z");
const HOUR = 3_600_000, DAY = 86_400_000;

function tmpHome(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "og-sl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Ev = { type: string; payload: Record<string, unknown>; agent?: string; ts?: number };

/** Append events to the home's ledger through the real Ledger (which creates and migrates it). */
function seed(home: string, events: Ev[], env: Record<string, string | undefined> = {}): void {
  const ledger = new Ledger(join(home, "ledger.db"), env);
  try {
    for (const e of events) {
      ledger.append({ agent: e.agent ?? "opengate", sessionId: "s", eventType: e.type, payload: e.payload }, { ts: new Date(e.ts ?? NOW - 60_000).toISOString() });
    }
  } finally {
    ledger.close();
  }
}

const ask = (nonce: string, expiresAt: number): Ev => ({ type: "ApprovalRequested", payload: { nonce, expiresAt, toolName: "Bash", summary: "x" } });
const answered = (nonce: string): Ev => ({ type: "ApprovalDecision", payload: { nonce, decision: "approve" } });
const grant = (id: string, kind: string | undefined, agent: string, forMs: number, createdAt = NOW - 60_000): Ev =>
  ({ type: "StandingGrantCreated", payload: { grant: id, fp: "f", agent, createdAt, expiresAt: createdAt + forMs, ...(kind ? { kind } : {}) } });
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const line = async (home: string, now = NOW, extra: { noCache?: boolean; maxAgeS?: number; env?: Record<string, string | undefined> } = {}): Promise<string> =>
  (await statusline({ home, now, env: {}, ...extra })).line;

test("statusline: an empty home says so and writes only its cache; a home that does not exist is not created", async (t) => {
  const home = tmpHome(t);
  assert.equal(await line(home), "gate normal · asks 0 · trust off · no ledger");
  assert.deepEqual(readdirSync(home), [CACHE_FILE]);
  assert.equal(statSync(join(home, CACHE_FILE)).mode & 0o777, 0o600);
  const absent = join(home, "nope");
  assert.equal(await line(absent), "gate normal · asks 0 · trust off · no ledger");
  assert.equal(existsSync(absent), false);
});

test("statusline: asks waiting = requested, not answered, not expired", async (t) => {
  const home = tmpHome(t);
  seed(home, [ask("open-1", NOW + 600_000), ask("open-2", NOW + 900_000), ask("done", NOW + 600_000), answered("done"), ask("expired", NOW - 1000)]);
  const r = await statusline({ home, now: NOW, env: {} });
  assert.equal(r.line, "gate normal · asks 2 · trust off");
  assert.equal(r.status.asks, 2);
  assert.equal(r.status.ledger, "ok");
  assert.equal(r.cache, "miss");
});

test("statusline: bulk approvals — blanket per agent, trust-all, exact grants, revoked and expired ones gone", async (t) => {
  const exact = tmpHome(t);
  seed(exact, [grant("g1", undefined, "hermes", DAY), grant("g2", undefined, "codex", DAY), grant("old", undefined, "codex", 1000, NOW - DAY)]);
  assert.equal(await line(exact), "gate normal · asks 0 · grants 2");

  const blanket = tmpHome(t);
  seed(blanket, [grant("b1", "blanket", "hermes", 7 * DAY, NOW - HOUR), grant("g1", undefined, "codex", DAY)]);
  assert.equal(await line(blanket), "gate normal · asks 0 · blanket hermes 6d");

  const two = tmpHome(t);
  seed(two, [grant("b1", "blanket", "hermes", DAY), grant("b2", "blanket", "codex", DAY)]);
  assert.equal(await line(two), "gate normal · asks 0 · blanket 2 agents");

  // Trust-all (kind "all") is read from the same receipts whether or not this build can create one.
  const all = tmpHome(t);
  seed(all, [grant("b1", "blanket", "hermes", DAY), grant("t1", "all", "*", 3 * HOUR, NOW - 30 * 60_000)]);
  assert.equal(await line(all), "gate normal · asks 0 · trust ALL 2h");

  const revoked = tmpHome(t);
  seed(revoked, [grant("b1", "blanket", "hermes", DAY), { type: "StandingGrantRevoked", payload: { grant: "b1" } }]);
  assert.equal(await line(revoked), "gate normal · asks 0 · trust off");
});

test("statusline: the policy's cap shortens a grant and `approvals.blanket: false` suspends a blanket", async (t) => {
  const home = tmpHome(t);
  seed(home, [grant("b1", "blanket", "hermes", 7 * DAY, NOW - 2 * HOUR)]);
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, approvals: { standingMax: "12h" } }));
  assert.equal(await line(home), "gate normal · asks 0 · blanket hermes 10h");
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, approvals: { blanket: false } }));
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · asks 0 · blanket hermes 6d (suspended)");
  // An unreadable policy file falls back to the defaults instead of failing the line.
  writeFileSync(join(home, "policy.json"), "{ not json");
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · asks 0 · blanket hermes 6d");
});

test("statusline: halt outranks everything, a corrupt halt file counts as halted, an expired one does not", async (t) => {
  const home = tmpHome(t);
  seed(home, [grant("b1", "blanket", "hermes", DAY, NOW - HOUR)]);
  writeFileSync(join(home, "halt.json"), JSON.stringify({ v: 1, id: "x", halted: true, at: new Date(NOW - 1000).toISOString(), until: new Date(NOW + 2 * HOUR + 1000).toISOString(), reason: "r", by: "operator", device: null }));
  assert.equal(await line(home, NOW, { noCache: true }), "gate HALTED 2h · asks 0 · blanket hermes 23h (suspended)");
  assert.equal(await line(home, NOW + 3 * HOUR, { noCache: true }), "gate normal · asks 0 · blanket hermes 20h");
  writeFileSync(join(home, "halt.json"), "garbage");
  assert.equal(await line(home, NOW, { noCache: true }), "gate HALTED · asks 0 · blanket hermes 23h (suspended)");
  writeFileSync(join(home, "halt.json"), JSON.stringify({ v: 1, halted: false, at: new Date(NOW).toISOString(), until: null }));
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · asks 0 · blanket hermes 23h");
});

test("statusline: operating mode comes from the newest ModeChanged; absent means normal; an unreadable target is incident", async (t) => {
  const home = tmpHome(t);
  seed(home, [grant("t1", "all", "*", DAY, NOW - HOUR), { type: "ModeChanged", payload: { from: "normal", to: "incident" } }]);
  assert.equal(await line(home, NOW, { noCache: true }), "gate incident · asks 0 · trust ALL 23h (suspended)");
  seed(home, [{ type: "ModeChanged", payload: { from: "incident", to: "normal" } }]);
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · asks 0 · trust ALL 23h");
  seed(home, [{ type: "ModeChanged", payload: { to: "whatever" } }]);
  assert.equal(await line(home, NOW, { noCache: true }), "gate incident · asks 0 · trust ALL 23h (suspended)");
});

test("statusline: away and pace show only when they are on; pace needs `pace.enabled` in the home policy", async (t) => {
  const home = tmpHome(t);
  writeFileSync(join(home, "away.json"), JSON.stringify({ since: NOW - 1000, until: NOW + HOUR }));
  mkdirSync(join(home, "pace"));
  writeFileSync(join(home, "pace", "env.sh"), "export CLAUDE_CODE_EFFORT_LEVEL=medium\nexport OPENGATE_PACE_CLAUDE_MODE='conserve'\nexport OPENGATE_PACE_CODEX_EFFORT='high'\nexport OPENGATE_PACE_CODEX_MODE='push'\n");
  // The file alone is not "pace is on": without the policy switch nothing is shown.
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · away · asks 0 · trust off · no ledger");
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, pace: { enabled: true } }));
  assert.equal(await line(home, NOW, { noCache: true }), "gate normal · away · asks 0 · trust off · pace claude:conserve codex:push · no ledger");
  assert.equal(await line(home, NOW + 2 * HOUR, { noCache: true }), "gate normal · asks 0 · trust off · pace claude:conserve codex:push · no ledger");
  rmSync(join(home, "pace"), { recursive: true });
  assert.equal(await line(home, NOW + 2 * HOUR, { noCache: true }), "gate normal · asks 0 · trust off · pace on · no ledger");
  assert.deepEqual(paceModes("OPENGATE_PACE_CLAUDE_MODE=balanced\nexport OPENGATE_PACE_CODEX_MODE=\"$(id)\"\n# export OPENGATE_PACE_CODEX_MODE='push'\n"), { claude: "balanced" });
});

test("statusline: a hit serves the cached line until --max-age; a changed state file is seen at once", async (t) => {
  const home = tmpHome(t);
  seed(home, [ask("a1", NOW + 20 * 60_000)]);
  assert.equal((await statusline({ home, now: NOW, env: {} })).cache, "miss");
  // The ledger moved on: inside max-age the line is the cached one, after it the new truth.
  seed(home, [ask("a2", NOW + 20 * 60_000)]);
  const hit = await statusline({ home, now: NOW + 4000, env: {} });
  assert.deepEqual([hit.cache, hit.line, hit.ageMs], ["hit", "gate normal · asks 1 · trust off", 4000]);
  const later = await statusline({ home, now: NOW + 5000, env: {} });
  assert.deepEqual([later.cache, later.line], ["miss", "gate normal · asks 2 · trust off"]);
  // A halt must not wait for max-age: the watched files are part of the cache key.
  writeFileSync(join(home, "halt.json"), JSON.stringify({ v: 1, halted: true, at: new Date(NOW).toISOString(), until: null }));
  const halted = await statusline({ home, now: NOW + 5001, env: {} });
  assert.deepEqual([halted.cache, halted.line], ["miss", "gate HALTED · asks 2 · trust off"]);
  // A cache from the future (clock moved back) is not trusted.
  assert.equal(cacheHit(home, NOW - 10_000), null);
  assert.equal(watchKey(home).split("|").length, 4);
});

test("statusline: the cache expires at the next clock-driven change, not only at --max-age", async (t) => {
  const home = tmpHome(t);
  seed(home, [ask("soon", NOW + 2000)]);
  assert.equal(await line(home, NOW, { maxAgeS: 3600 }), "gate normal · asks 1 · trust off");
  assert.equal(readCache(home)!.validUntil, NOW + 2000);
  assert.equal(await line(home, NOW + 1999, { maxAgeS: 3600 }), "gate normal · asks 1 · trust off");
  assert.equal(await line(home, NOW + 2000, { maxAgeS: 3600 }), "gate normal · asks 0 · trust off");
});

test("statusline: the ledger scan is incremental, and a shorter ledger starts over", async (t) => {
  const home = tmpHome(t);
  seed(home, [grant("b1", "blanket", "hermes", DAY, NOW - HOUR)]);
  const first = refresh(home, NOW, null, {});
  assert.equal(first.scan.grants.length, 1);
  assert.ok(first.scan.lastId >= 1);
  // Nothing new: the carried state alone answers.
  const again = refresh(home, NOW, first.scan, {});
  assert.deepEqual(again.scan, first.scan);
  // A revocation that arrives later is folded onto the carried grant.
  seed(home, [{ type: "StandingGrantRevoked", payload: { grant: "b1" } }]);
  const after = refresh(home, NOW, first.scan, {});
  assert.deepEqual(after.scan.grants, []);
  assert.ok(after.scan.lastId > first.scan.lastId);
  assert.equal(renderLine(after.status, NOW), "gate normal · asks 0 · trust off");
  // A carried state from a longer ledger is another ledger's: ignored, the table is read from the start.
  const stale = { lastId: 10_000, grants: [{ id: "ghost", kind: "all" as const, agent: "*", createdAt: NOW - 1000, expiresAt: NOW + DAY }], revoked: [], modeTo: "incident" };
  assert.equal(renderLine(refresh(home, NOW, stale, {}).status, NOW), "gate normal · asks 0 · trust off");
});

test("statusline: payloads sealed at rest are read with OPENGATE_KEY; without the key nothing is guessed", async (t) => {
  const home = tmpHome(t);
  const key = randomBytes(32).toString("hex");
  seed(home, [ask("a1", NOW + 600_000), grant("b1", "blanket", "hermes", DAY, NOW - HOUR)], { OPENGATE_KEY: key });
  assert.equal(await line(home, NOW, { noCache: true, env: { OPENGATE_KEY: key } }), "gate normal · asks 1 · blanket hermes 23h");
  assert.equal(await line(home, NOW, { noCache: true, env: {} }), "gate normal · asks 0 · trust off");
});

test("statusline: the ledger is never written, created or migrated; --no-cache writes nothing at all", async (t) => {
  const home = tmpHome(t);
  seed(home, [ask("a1", NOW + 600_000), grant("b1", "blanket", "hermes", DAY, NOW - HOUR)]);
  const before = { names: readdirSync(home).sort(), ledger: sha(join(home, "ledger.db")) };
  // SQLite may create its empty -wal/-shm sidecars when it opens a WAL database read-only; the ledger file is untouched.
  const added = (): string[] => readdirSync(home).filter((n) => !before.names.includes(n) && !/^ledger\.db-(wal|shm)$/.test(n));
  await line(home, NOW, { noCache: true });
  assert.deepEqual(added(), []);
  assert.equal(sha(join(home, "ledger.db")), before.ledger);
  await line(home, NOW);
  assert.deepEqual(added(), [CACHE_FILE]);
  assert.equal(sha(join(home, "ledger.db")), before.ledger);
  // A file that is not a database: the line still comes, and says what it does not know.
  const broken = tmpHome(t);
  writeFileSync(join(broken, "ledger.db"), "this is not sqlite");
  assert.equal(await line(broken, NOW, { noCache: true }), "gate normal · asks ? · trust ?");
});

test("statusline: time left is rounded down and never zero", () => {
  assert.equal(left(NOW + 7 * DAY - 1, NOW), "6d");
  assert.equal(left(NOW + DAY, NOW), "1d");
  assert.equal(left(NOW + HOUR - 1, NOW), "59m");
  assert.equal(left(NOW + 10, NOW), "1m");
});

test("statusline: the hot module imports nothing of ours, and the slow half stays off policy/redact/ledger", () => {
  const ours = (file: string): string[] => [...readFileSync(join(SRC, file), "utf8").matchAll(/^import\s+(type\s+)?[^;]*?from\s+"(\.\/[^"]+)"/gm)].filter((m) => !m[1]).map((m) => m[2]!);
  assert.deepEqual(ours("statusline.ts"), []);
  assert.deepEqual(ours("statusline-refresh.ts").sort(), ["./approval-ttl.ts", "./crypto.ts"]);
  assert.deepEqual(ours("approval-ttl.ts"), []);
  assert.deepEqual(ours("crypto.ts"), []);
  // cli.ts answers `statusline` itself, before the full CLI is imported.
  const cli = readFileSync(join(SRC, "cli.ts"), "utf8");
  assert.ok(cli.indexOf('cmd === "statusline"') > 0 && cli.indexOf('cmd === "statusline"') < cli.indexOf('import("./cli-main.ts")'));
});

test("statusline: the real CLI prints the line and JSON; a bad option exits 2; it never fails a prompt", async (t) => {
  const home = tmpHome(t);
  seed(home, [ask("a1", Date.now() + 600_000)].map((e) => ({ ...e, ts: Date.now() - 1000 })));
  const run = (...args: string[]) => spawnSync(process.execPath, [join(SRC, "cli.ts"), "statusline", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" } });
  const plain = run();
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, "gate normal · asks 1 · trust off\n");
  const j = JSON.parse(run("--json").stdout) as { line: string; mode: string; asks: number; cache: string; trust: { exact: number } };
  assert.deepEqual([j.line, j.mode, j.asks, j.cache, j.trust.exact], ["gate normal · asks 1 · trust off", "normal", 1, "hit", 0]);
  assert.equal(run("--bogus").status, 2);
  assert.equal(run("--max-age", "x").status, 2);
  const out: string[] = [];
  assert.equal(await cmdStatusline(["--help"], (l) => out.push(l), () => {}), 0);
  assert.match(out.join("\n"), /--max-age/);
});

// ── the budget ──────────────────────────────────────────────────────────────────────────────────────────────────

const p95 = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;

/** p95 of a fixed, tiny piece of work (stat + read of a small file): the machine's own noise at this moment. */
function noise(file: string): number {
  const xs: number[] = [];
  for (let i = 0; i < 200; i++) {
    const t0 = performance.now();
    statSync(file);
    readFileSync(file);
    xs.push(performance.now() - t0);
  }
  return p95(xs);
}

// Scope (owner decision, 2026-12-18): the 20 ms target is the command's OWN work on a warm cache (p95, in process).
// It is not the end-to-end shell render, which includes starting Node.
test("statusline: the command's own work, warm cache, p95 under 20 ms", async (t) => {
  const BUDGET_MS = 20, RUNS = 300;
  const cores = Math.max(1, cpus().length);
  const load = loadavg()[0]!;
  if (load > cores * 4) {
    t.skip(`host under heavy load (1-min load ${load.toFixed(1)} on ${cores} cores): a latency budget measured now would say nothing about the code`);
    return;
  }
  const home = tmpHome(t);
  seed(home, [ask("a1", Date.now() + 3600_000), grant("b1", "blanket", "hermes", DAY, Date.now() - HOUR)].map((e) => ({ ...e, ts: Date.now() - 1000 })));
  writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1 }));
  const warm = await statusline({ home, maxAgeS: 3600, env: {} });
  assert.equal(warm.cache, "miss");
  const cacheFile = join(home, CACHE_FILE);

  const measure = async (): Promise<number> => {
    const xs: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      const r = await statusline({ home, maxAgeS: 3600, env: {} });
      xs.push(performance.now() - t0);
      assert.equal(r.cache, "hit");
    }
    return p95(xs);
  };

  let got = await measure();
  if (got >= BUDGET_MS) got = Math.min(got, await measure()); // one retry: a single stall is not the code
  const floor = noise(cacheFile);
  t.diagnostic(`warm p95 ${got.toFixed(3)} ms over ${RUNS} calls (budget ${BUDGET_MS} ms); a bare stat+read p95 ${floor.toFixed(3)} ms; load ${load.toFixed(1)} on ${cores} cores`);
  if (got >= BUDGET_MS && floor >= BUDGET_MS / 4) {
    t.skip(`host under heavy load: a bare stat+read of the cache file took p95 ${floor.toFixed(1)} ms, so the ${BUDGET_MS} ms budget cannot be judged (measured ${got.toFixed(1)} ms)`);
    return;
  }
  assert.ok(got < BUDGET_MS, `warm p95 ${got.toFixed(2)} ms is over the ${BUDGET_MS} ms budget while the machine itself is quiet (stat+read p95 ${floor.toFixed(2)} ms)`);
});
