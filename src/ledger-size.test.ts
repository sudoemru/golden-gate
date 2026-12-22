import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { AGE_BUCKETS, HOME_TARGET_BYTES, cmdLedger, dirBytes, ledgerSize, renderLedgerSize, type LedgerSize } from "./ledger-size.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const DAY = 86_400_000;

function tmpHome(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "og-lsize-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Ev = { type: string; ageDays: number; bytes: number };

/** Append events whose stored payload is a known number of bytes, at a known age. */
function seed(home: string, events: Ev[], now = NOW): void {
  const ledger = new Ledger(join(home, "ledger.db"), {});
  try {
    for (const e of events) {
      // `{"p":"…"}` is 8 bytes around the filler.
      ledger.append({ agent: "t", sessionId: "s", eventType: e.type, payload: { p: "x".repeat(e.bytes - 8) } }, { ts: new Date(now - e.ageDays * DAY).toISOString() });
    }
  } finally {
    ledger.close();
  }
}

const typeRow = (s: LedgerSize, type: string) => s.events!.byType.find((t) => t.type === type);
const ageRow = (s: LedgerSize, age: string) => s.events!.byAge.find((a) => a.age === age)!;

test("ledger size: events and stored payload bytes by type and by age, measured from the ledger", (t) => {
  const home = tmpHome(t);
  seed(home, [
    { type: "PostToolUse", ageDays: 0.5, bytes: 1000 },
    { type: "PostToolUse", ageDays: 3, bytes: 2000 },
    { type: "PostToolUse", ageDays: 20, bytes: 3000 },
    { type: "GateDecision", ageDays: 3, bytes: 100 },
    { type: "GateDecision", ageDays: 60, bytes: 100 },
    { type: "UserPromptSubmit", ageDays: 200, bytes: 500 },
  ]);
  const s = ledgerSize({ home, now: NOW });
  assert.equal(s.problem, undefined);
  assert.equal(s.events!.total, 6);
  assert.equal(s.events!.payloadBytes, 6700);
  assert.deepEqual(typeRow(s, "PostToolUse"), { type: "PostToolUse", events: 3, payloadBytes: 6000 });
  assert.deepEqual(typeRow(s, "GateDecision"), { type: "GateDecision", events: 2, payloadBytes: 200 });
  // Sorted by bytes, biggest first.
  assert.deepEqual(s.events!.byType.map((r) => r.type), ["PostToolUse", "UserPromptSubmit", "GateDecision"]);
  // Buckets do not overlap and cover everything.
  assert.deepEqual(s.events!.byAge.map((a) => a.age), AGE_BUCKETS.map((b) => b.name));
  assert.deepEqual(ageRow(s, "24h"), { age: "24h", events: 1, payloadBytes: 1000 });
  assert.deepEqual(ageRow(s, "7d"), { age: "7d", events: 2, payloadBytes: 2100 });
  assert.deepEqual(ageRow(s, "30d"), { age: "30d", events: 1, payloadBytes: 3000 });
  assert.deepEqual(ageRow(s, "90d"), { age: "90d", events: 1, payloadBytes: 100 });
  assert.deepEqual(ageRow(s, "older"), { age: "older", events: 1, payloadBytes: 500 });
  assert.equal(s.events!.byAge.reduce((n, a) => n + a.events, 0), s.events!.total);
  assert.equal(s.events!.firstTs, new Date(NOW - 200 * DAY).toISOString());
  assert.equal(s.events!.lastTs, new Date(NOW - 0.5 * DAY).toISOString());
});

test("ledger size: file sizes are the files' own, and the page figures come from the database", (t) => {
  const home = tmpHome(t);
  seed(home, [{ type: "PostToolUse", ageDays: 1, bytes: 5000 }]);
  mkdirSync(join(home, "backups"));
  writeFileSync(join(home, "backups", "a.db"), Buffer.alloc(300_000));
  writeFileSync(join(home, "policy.json"), "{}");
  const s = ledgerSize({ home, now: NOW });
  assert.equal(s.db.exists, true);
  assert.equal(s.db.bytes, statSync(join(home, "ledger.db")).size);
  assert.ok(s.db.pageSize! >= 512 && s.db.pages! >= 1);
  assert.equal(typeof s.db.schema, "number");
  assert.equal(s.db.reclaimableBytes, s.db.pageSize! * s.db.freePages!);
  // The home total is every direct entry (here all of them fit the top list), the big directory among them.
  assert.equal(s.homeBytes, s.homeTop.reduce((n, e) => n + e.bytes, 0));
  assert.ok(s.homeBytes! >= 300_000 + s.db.bytes);
  assert.deepEqual(s.homeTop.map((e) => e.bytes), [...s.homeTop.map((e) => e.bytes)].sort((a, b) => b - a));
  assert.equal(s.homeTop.find((e) => e.name === "backups")!.bytes, 300_000);
  assert.equal(s.homeTargetBytes, HOME_TARGET_BYTES);
});

test("ledger size: dirBytes sums files, does not follow symlinks, and survives a missing path", (t) => {
  const dir = tmpHome(t);
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  writeFileSync(join(dir, "a", "one"), Buffer.alloc(10));
  writeFileSync(join(dir, "a", "b", "two"), Buffer.alloc(20));
  const outside = tmpHome(t);
  writeFileSync(join(outside, "big"), Buffer.alloc(5000));
  if (process.platform !== "win32") symlinkSync(outside, join(dir, "a", "link"));
  assert.equal(dirBytes(join(dir, "a")), 30);
  assert.equal(dirBytes(join(dir, "nope")), 0);
});

test("ledger size: the projection is the last window's growth in a straight line, and says when the target is reached", (t) => {
  const home = tmpHome(t);
  // 60 days of history: 1000 payload bytes a day for the last 30, 100 a day before.
  const events: Ev[] = [];
  for (let d = 0; d < 30; d++) events.push({ type: "PostToolUse", ageDays: d + 0.5, bytes: 1000 });
  for (let d = 30; d < 60; d++) events.push({ type: "PostToolUse", ageDays: d + 0.5, bytes: 100 });
  seed(home, events);
  const s = ledgerSize({ home, now: NOW });
  const p = s.projection!;
  assert.equal(p.windowDays, 30);
  assert.equal(p.eventsPerDay, 1);
  assert.equal(p.payloadBytesPerDay, 1000);
  const ratio = s.db.bytes / s.events!.payloadBytes;
  assert.equal(p.fileBytesPerPayloadByte, Math.round(ratio * 100) / 100);
  assert.equal(p.dbBytesPerDay, Math.round(1000 * ratio));
  assert.deepEqual(p.at.map((a) => a.days), [30, 90, 365]);
  assert.equal(p.at[0]!.dbBytes, Math.round(s.db.bytes + 1000 * ratio * 30));
  assert.equal(p.daysToTarget, Math.ceil((HOME_TARGET_BYTES - s.db.bytes) / (1000 * ratio)));
  assert.match(p.method, /straight line; no pruning, no vacuum/);
  // What a tier boundary would move: older than 30 days = the 30 small events.
  assert.deepEqual(s.coldPreview[0], { olderThanDays: 30, events: 30, payloadBytes: 3000, sharePct: Math.round((1000 * 3000) / 33_000) / 10 });
  assert.deepEqual(s.coldPreview[1], { olderThanDays: 90, events: 0, payloadBytes: 0, sharePct: 0 });
});

test("ledger size: a ledger younger than the window divides by its own age, and no growth gives no date", (t) => {
  const young = tmpHome(t);
  seed(young, [{ type: "PostToolUse", ageDays: 2, bytes: 4000 }, { type: "PostToolUse", ageDays: 1, bytes: 4000 }]);
  const p = ledgerSize({ home: young, now: NOW }).projection!;
  assert.equal(p.windowDays, 2);
  assert.equal(p.payloadBytesPerDay, 4000);

  const quiet = tmpHome(t);
  seed(quiet, [{ type: "PostToolUse", ageDays: 100, bytes: 4000 }]);
  const q = ledgerSize({ home: quiet, now: NOW });
  assert.equal(q.projection!.payloadBytesPerDay, 0);
  assert.equal(q.projection!.daysToTarget, null);
  assert.match(renderLedgerSize(q), /no growth in the window: no date for the target/);
  assert.equal(q.coldPreview[1]!.sharePct, 100);
});

test("ledger size: no home, no ledger and an unreadable ledger each say so without creating anything", (t) => {
  const base = tmpHome(t);
  const absent = join(base, "nope");
  const none = ledgerSize({ home: absent, now: NOW });
  assert.equal(none.homeBytes, null);
  assert.equal(none.events, null);
  assert.match(renderLedgerSize(none), /does not exist/);
  assert.equal(existsSync(absent), false);

  const empty = join(base, "empty");
  mkdirSync(empty);
  const e = ledgerSize({ home: empty, now: NOW });
  assert.deepEqual([e.homeBytes, e.db.exists, e.events, e.projection], [0, false, null, null]);
  assert.match(renderLedgerSize(e), /no ledger\.db in this home/);
  assert.deepEqual(readdirSync(empty), []);

  const broken = join(base, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, "ledger.db"), "not a database, just text long enough to be read as a header ".repeat(4));
  const b = ledgerSize({ home: broken, now: NOW });
  assert.match(b.problem ?? "", /the ledger could not be read/);
  assert.equal(b.events, null);
  assert.match(renderLedgerSize(b), /!! the ledger could not be read/);
});

test("ledger size: read-only — the ledger file is byte-identical and nothing is recorded", (t) => {
  const home = tmpHome(t);
  seed(home, [{ type: "PostToolUse", ageDays: 1, bytes: 2000 }, { type: "GateDecision", ageDays: 40, bytes: 300 }]);
  const sha = (): string => createHash("sha256").update(readFileSync(join(home, "ledger.db"))).digest("hex");
  const before = { sha: sha(), names: readdirSync(home).sort() };
  const s = ledgerSize({ home, now: NOW });
  assert.equal(s.events!.total, 2);
  assert.equal(sha(), before.sha);
  // SQLite may add its empty -wal/-shm sidecars for a WAL database; nothing else appears.
  assert.deepEqual(readdirSync(home).filter((n) => !before.names.includes(n) && !/^ledger\.db-(wal|shm)$/.test(n)), []);
  const again = new Ledger(join(home, "ledger.db"), {});
  assert.equal(again.lastId(), 2);
  again.close();
});

test("ledger size: an event type name from the ledger cannot carry control characters into the report", (t) => {
  const home = tmpHome(t);
  seed(home, [{ type: "Odd\u001b[31m\nType with spaces and a very long tail ".repeat(3), ageDays: 1, bytes: 100 }]);
  const s = ledgerSize({ home, now: NOW });
  const name = s.events!.byType[0]!.type;
  assert.ok(name.length <= 48);
  assert.match(name, /^[\w.:?-]+$/);
  assert.doesNotMatch(renderLedgerSize(s), /\u001b/);
});

test("ledger size: the text report shows every part and marks the projection as an estimate", (t) => {
  const home = tmpHome(t);
  const events: Ev[] = [];
  for (let i = 0; i < 20; i++) events.push({ type: `Type${String(i).padStart(2, "0")}`, ageDays: i * 6 + 0.5, bytes: 1000 + i * 10 });
  seed(home, events);
  const text = renderLedgerSize(ledgerSize({ home, now: NOW }));
  assert.match(text, /^Ledger size — /);
  assert.match(text, /home\s+[\d.]+ (B|KiB|MiB) in total — the 1\.0 target is 1\.5 GiB \(under\)/);
  assert.match(text, /ledger\.db\s+[\d.]+ KiB/);
  assert.match(text, /events\s+20 from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2} · stored payload/);
  assert.match(text, /by age\s+events\s+payload/);
  assert.match(text, /last 24h/);
  assert.match(text, /older than 90d/);
  assert.match(text, /by event type/);
  assert.match(text, /5 more type\(s\)/);
  assert.match(text, /if a cold tier started at \(design only, ADR-037 — nothing is moved today\)/);
  assert.match(text, /projection \(an estimate: /);
  assert.match(text, /in 365 days\s+~[\d.]+ (KiB|MiB)/);
  assert.match(text, /Sizes are measured; the projection is an estimate\. Read-only/);
});

test("`opengate ledger size`: the real CLI prints the report and JSON; a wrong subcommand or option exits 2", (t) => {
  const home = tmpHome(t);
  seed(home, [{ type: "PostToolUse", ageDays: 0.1, bytes: 3000 }, { type: "GateDecision", ageDays: 0.2, bytes: 200 }], Date.now());
  const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(SRC, "cli.ts"), "ledger", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" } });
  const text = run("size");
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /Ledger size — /);
  assert.match(text.stdout, /PostToolUse\s+1\s+2\.9 KiB/);
  const j = run("size", "--json");
  assert.equal(j.status, 0, j.stderr);
  const s = JSON.parse(j.stdout) as LedgerSize;
  assert.equal(s.events!.total, 2);
  assert.equal(s.events!.payloadBytes, 3200);
  assert.equal(s.home, home);
  assert.equal(run("grow").status, 2);
  // The in-process entry agrees on usage.
  const err: string[] = [];
  assert.equal(cmdLedger([], () => {}, (l) => err.push(l)), 2);
  assert.equal(cmdLedger(["size", "--apply"], () => {}, (l) => err.push(l)), 2);
  assert.match(err.at(-1)!, /Unknown option --apply/);
  assert.equal(cmdLedger(["shrink"], () => {}, (l) => err.push(l)), 2);
  assert.match(err.join("\n"), /Unknown ledger command 'shrink'/);
  const out: string[] = [];
  assert.equal(cmdLedger(["--help"], (l) => out.push(l), () => {}), 0);
  assert.match(out.join("\n"), /opengate ledger size \[--json\]/);
});
