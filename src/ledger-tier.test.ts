import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { makeBackup } from "./backup.ts";
import { DEFAULT_TIER_DAYS, TIERABLE_TYPES, applyTier, coldReader, hasTierColumn, payloadOf, planTier, verifyTiers } from "./ledger-tier.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const NOW = new Date("2026-12-20T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (d: number): string => new Date(NOW.getTime() - d * DAY).toISOString();
const KEY = "0123456789abcdef".repeat(4);

type World = { home: string; db: string; ledger: Ledger; backups: string; ids: Record<string, number> };

function world(t: TestContext, env: Record<string, string | undefined> = {}): World {
  const home = mkdtempSync(join(tmpdir(), "og-tier-"));
  const db = join(home, "ledger.db");
  const ledger = new Ledger(db, env);
  t.after(() => { try { ledger.close(); } catch { /* closed */ } rmSync(home, { recursive: true, force: true }); });
  const at = (days: number, e: { type: string; tool?: string; sid?: string; payload?: unknown }): number =>
    ledger.append({ agent: "t", sessionId: e.sid ?? "s", eventType: e.type, toolName: e.tool ?? null, cwd: "/p", payload: e.payload ?? { p: `${e.type}-${days}`.padEnd(200, "x") } }, { ts: ago(days) }).id;
  const ids: Record<string, number> = {
    readOld: at(200, { type: "PostToolUse", tool: "Read" }),
    bashOld: at(150, { type: "PostToolUse", tool: "Bash" }),
    promptOld: at(120, { type: "UserPromptSubmit" }),
    writeOld: at(200, { type: "PostToolUse", tool: "Write" }),
    gateOld: at(200, { type: "GateDecision" }),
    citedOld: at(180, { type: "PostToolUse", tool: "Read", payload: { tool_input: { file_path: "/p/cited.ts" } } }),
    noPayloadOld: ledger.append({ agent: "t", sessionId: "s", eventType: "Stop", cwd: "/p" }, { ts: ago(150) }).id,
    readYoung: at(10, { type: "PostToolUse", tool: "Read" }),
  };
  new MemoryStore(ledger).add({ kind: "fact", content: "a cited fact", scope: "/p", confidence: 0.9, sourceEventIds: [ids.citedOld!] });
  const backups = join(home, "backups");
  return { home, db, ledger, backups, ids };
}

const backup = (w: World, env: Record<string, string | undefined> = {}): void => {
  const r = makeBackup(w.db, w.backups, { env, now: NOW });
  assert.ok(r.ok, r.ok ? "" : r.reason);
};
const opts = (w: World) => ({ now: NOW, backupDir: w.backups });

test("tiering is off by default: a fresh ledger has no tier column, no cold dir, and verify says nothing about tiers", (t) => {
  const w = world(t);
  assert.equal(hasTierColumn(w.ledger.database), false);
  assert.equal(existsSync(join(w.home, "cold")), false);
  const v = w.ledger.verify();
  assert.equal(v.ok, true);
  assert.equal(v.offloaded, undefined);
  assert.deepEqual(verifyTiers(w.ledger, w.home), { ok: true, lines: [], absent: [], problems: [] });
  planTier(w.ledger, { now: NOW });
  assert.equal(hasTierColumn(w.ledger.database), false, "a dry run never migrates");
});

test("plan: only old rows of high-volume types move; writes, state, cited, empty and young rows stay hot", (t) => {
  const w = world(t);
  const plan = planTier(w.ledger, { now: NOW });
  assert.equal(plan.olderThanDays, DEFAULT_TIER_DAYS);
  assert.deepEqual(plan.ids, [w.ids.readOld, w.ids.bashOld, w.ids.promptOld].map(Number).sort((a, b) => a - b));
  assert.equal(plan.keptCited, 1);
  assert.ok(TIERABLE_TYPES.every((x) => x !== "GateDecision" && x !== "ApprovalRequested"));
  // The same plan twice (and later the same UTC day) hashes the same; a different age does not.
  assert.equal(planTier(w.ledger, { now: new Date(NOW.getTime() + 3_600_000) }).planHash, plan.planHash);
  assert.notEqual(planTier(w.ledger, { now: NOW, olderThanDays: 30 }).planHash, plan.planHash);
  assert.throws(() => planTier(w.ledger, { olderThanDays: 0 }), /at least 1 day/);
});

test("apply refuses without a covering verified backup, on a stale plan hash, and writes nothing", (t) => {
  const w = world(t);
  const noBackup = applyTier(w.ledger, w.home, opts(w));
  assert.equal(noBackup.ok, false);
  assert.match((noBackup as { refused: string }).refused, /no verified backup/);
  backup(w);
  const stale = applyTier(w.ledger, w.home, { ...opts(w), expectPlan: "deadbeef0000" });
  assert.match((stale as { refused: string }).refused, /plan changed/);
  assert.equal(existsSync(join(w.home, "cold")), false);
  assert.equal(hasTierColumn(w.ledger.database), false);
  assert.equal(w.ledger.verify().ok, true);
});

test("apply: payloads move to an immutable segment, rows stay, verify passes at every level, receipts and readers agree", (t) => {
  const w = world(t);
  const before = w.ledger.scanAll().map((e) => ({ id: e.id, payload: e.payload, hash: e.hash }));
  backup(w);
  const plan = planTier(w.ledger, { now: NOW });
  const r = applyTier(w.ledger, w.home, { ...opts(w), expectPlan: plan.planHash });
  assert.ok(r.ok && r.applied, JSON.stringify(r));
  if (!r.ok || !r.applied) return;
  const seg = join(w.home, "cold", r.segment);
  assert.equal(statSync(seg).mode & 0o777, 0o400);
  assert.ok(existsSync(seg.replace(/\.db$/, ".json")));

  const rows = w.ledger.scanAll();
  assert.equal(rows.length, before.length + 1, "only the PayloadsTiered receipt is new");
  for (const id of plan.ids) {
    const e = rows.find((x) => x.id === id)!;
    assert.equal(e.payload, null);
    assert.equal(e.offloadedTo, r.segment);
    assert.equal(e.hash, before.find((x) => x.id === id)!.hash, "hash is untouched");
    assert.equal(payloadOf(w.ledger, w.home, id).payload, before.find((x) => x.id === id)!.payload);
    assert.equal(payloadOf(w.ledger, w.home, id).source, "segment");
  }
  for (const k of ["writeOld", "gateOld", "citedOld", "readYoung"]) assert.notEqual(rows.find((x) => x.id === w.ids[k])!.payload, null, `${k} stays hot`);
  assert.equal(payloadOf(w.ledger, w.home, w.ids.readYoung!).source, "row");

  const shallow = w.ledger.verify();
  assert.equal(shallow.ok, true);
  assert.equal(shallow.offloaded, plan.ids.length);
  const reader = coldReader(w.ledger, w.home);
  const deep = w.ledger.verify({ cold: reader });
  reader.close();
  assert.equal(deep.ok, true);
  assert.equal(deep.absentOffloaded, undefined);
  const tiers = verifyTiers(w.ledger, w.home, { deep: true });
  assert.equal(tiers.ok, true, tiers.lines.join("\n"));
  assert.match(tiers.lines[0]!, /offloaded to 1 cold segment/);

  // Idempotent: a second run has nothing left to move.
  const again = applyTier(w.ledger, w.home, opts(w));
  assert.ok(again.ok && !again.applied);
});

test("a changed byte in a segment fails verify (digest) and verify --deep (hash), a missing one is absent-not-tampered", (t) => {
  const w = world(t);
  backup(w);
  const r = applyTier(w.ledger, w.home, opts(w));
  assert.ok(r.ok && r.applied);
  if (!r.ok || !r.applied) return;
  const seg = join(w.home, "cold", r.segment);

  // 1. Missing segment: default verify stays OK (linkage), the finding names the ids; deep fails.
  const bytes = readFileSync(seg);
  chmodSync(seg, 0o600);
  rmSync(seg);
  const missing = verifyTiers(w.ledger, w.home);
  assert.equal(missing.ok, true);
  assert.equal(missing.absent.length, 1);
  assert.match(missing.absent[0]!, /events #\d+–#\d+/);
  assert.equal(verifyTiers(w.ledger, w.home, { deep: true }).ok, false);
  const reader = coldReader(w.ledger, w.home);
  const deepMissing = w.ledger.verify({ cold: reader });
  reader.close();
  assert.equal(deepMissing.ok, false);
  assert.ok((deepMissing.absentOffloaded ?? 0) > 0);
  assert.equal(deepMissing.brokenAtId, null, "absent is a different finding from tampered");

  // 2. Flipped byte somewhere in the file: the receipt's SHA-256 no longer matches.
  const flipped = Buffer.from(bytes);
  flipped[flipped.length - 100] = flipped[flipped.length - 100]! ^ 0xff;
  writeFileSync(seg, flipped);
  const bad = verifyTiers(w.ledger, w.home);
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join(" "), /SHA-256 does not match/);

  // 3. A payload edited inside a valid SQLite file (digest aside, the row hash must catch it).
  writeFileSync(seg, bytes);
  chmodSync(seg, 0o600);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(seg);
  db.prepare("UPDATE payloads SET payload = ? WHERE id = (SELECT MIN(id) FROM payloads)").run('{"p":"forged"}');
  db.close();
  const r2 = coldReader(w.ledger, w.home);
  const forged = w.ledger.verify({ cold: r2 });
  r2.close();
  assert.equal(forged.ok, false);
  assert.ok(forged.brokenAtId !== null, "deep verify names the row whose cold payload no longer reproduces its hash");
});

test("a row marked offloaded without a receipt is a tier problem; the deep check notices the cleared row too", (t) => {
  const w = world(t);
  backup(w);
  assert.ok(applyTier(w.ledger, w.home, opts(w)).ok);
  w.ledger.database.prepare("UPDATE events SET payload = NULL, payload_tier = ? WHERE id = ?").run("payloads-1-2.db", w.ids.readYoung);
  const v = verifyTiers(w.ledger, w.home);
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), new RegExp(`event #${w.ids.readYoung} is marked offloaded`));
  const reader = coldReader(w.ledger, w.home);
  assert.equal(w.ledger.verify({ cold: reader }).ok, false);
  reader.close();
});

test("a payload cleared without any marker is plain tampering: the hash chain breaks", (t) => {
  const w = world(t);
  w.ledger.database.prepare("UPDATE events SET payload = NULL WHERE id = ?").run(w.ids.readOld);
  assert.equal(w.ledger.verify().brokenAtId, w.ids.readOld);
});

test("sealed payloads stay sealed in the segment and re-verify with the key; without it they stay hot", (t) => {
  const env = { OPENGATE_KEY: KEY };
  const w = world(t, env);
  backup(w, env);
  const noKey = new Ledger(w.db, {});
  try {
    const plan = planTier(noKey, { now: NOW });
    assert.equal(plan.rows, 0, "no key: every old payload is sealed and stays hot");
    assert.ok(plan.keptSealed >= 3);
  } finally { noKey.close(); }
  const r = applyTier(w.ledger, w.home, { ...opts(w), backupDir: w.backups });
  assert.ok(r.ok && r.applied, JSON.stringify(r));
  if (!r.ok || !r.applied) return;
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const seg = new DatabaseSync(join(w.home, "cold", r.segment), { readOnly: true });
  const sample = (seg.prepare("SELECT payload FROM payloads LIMIT 1").get() as { payload: string }).payload;
  seg.close();
  assert.match(sample, /^enc:v1:/);
  const reader = coldReader(w.ledger, w.home);
  assert.equal(w.ledger.verify({ cold: reader }).ok, true);
  reader.close();
  const keyless = new Ledger(w.db, {});
  try {
    const rd = coldReader(keyless, w.home);
    const v = keyless.verify({ cold: rd });
    rd.close();
    assert.equal(v.ok, false, "cannot be fully confirmed without the key — never reported as fine");
    assert.ok(v.unverifiable > 0);
  } finally { keyless.close(); }
});

test("CLI: dry run prints a plan, --apply is refused for an agent identity, verify --deep reports offloaded rows and exits non-zero when a segment is gone", (t) => {
  const w = world(t);
  backup(w);
  const r = applyTier(w.ledger, w.home, opts(w));
  assert.ok(r.ok && r.applied);
  if (!r.ok || !r.applied) return;
  w.ledger.close();
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: w.home, OPENGATE_HOME: w.home, OPENGATE_NO_UPDATE_CHECK: "1" };
  const run = (e: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(SRC, "cli.ts"), ...args], { encoding: "utf8", env: e });

  const verify = run(env, "verify");
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(verify.stdout, /offloaded to 1 cold segment/);
  const deep = run(env, "verify", "--deep");
  assert.equal(deep.status, 0, deep.stderr);
  assert.match(deep.stdout, /every hash recomputed/);

  const dry = run(env, "maintain", "--tier", "--older-than", "30d", "--json");
  assert.equal(dry.status, 0, dry.stderr);
  const plan = JSON.parse(dry.stdout) as { olderThanDays: number; rows: number; planHash: string };
  assert.equal(plan.olderThanDays, 30);
  assert.match(run(env, "maintain", "--tier", "--older-than", "banana").stderr, /--older-than/);
  assert.match(run(env, "maintain", "--tier", "--expect-plan", "abc").stderr, /only applies to/);
  const asAgent = run({ ...env, CLAUDECODE: "1", OPENGATE_AGENT: "tester" }, "maintain", "--tier", "--apply");
  assert.equal(asAgent.status, 2);
  assert.match(asAgent.stderr, /agent|operator/i);

  const seg = join(w.home, "cold", r.segment);
  chmodSync(seg, 0o600);
  rmSync(seg);
  assert.equal(run(env, "verify").status, 0, "absent is reported, not a failure, at the default level");
  const gone = run(env, "verify", "--deep");
  assert.equal(gone.status, 1);
  assert.match(gone.stderr + gone.stdout, /could not be read|absent here/);
  assert.ok(readdirSync(join(w.home, "cold")).every((f) => !f.endsWith(".tmp")));
});
