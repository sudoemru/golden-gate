import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "./ledger.ts";
import { GATE_P95_TARGET_MS, daemonFromFiles, latencyVerdicts, renderStatus, statusReport } from "./status.ts";
import { TAIL } from "./tail-stats.ts";
import { rmTree } from "./fs.testkit.ts";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function home() {
  const dir = mkdtempSync(join(tmpdir(), "og-status-"));
  return { dir, cleanup: () => rmTree(dir) };
}

test("latencyVerdicts: under 256 samples is INSUFFICIENT whatever the numbers say; otherwise p95 against the target", () => {
  const many = (agent: string, ms: number, n: number) => Array.from({ length: n }, () => ({ agent, ms }));
  const rows = latencyVerdicts([...many("hermes", 900, 300), ...many("codex", 40, 256), ...many("claude-code", 5, 4), { agent: "codex", ms: Number.NaN }, { agent: "codex", ms: -1 }]);
  assert.deepEqual(rows.map((r) => [r.agent, r.n, r.verdict]), [["hermes", 300, "SLOW"], ["codex", 256, "OK"], ["claude-code", 4, "INSUFFICIENT"]]);
  assert.equal(TAIL.minSamples, 256);
  // the boundary: exactly the target passes, one over does not
  assert.equal(latencyVerdicts(many("a", GATE_P95_TARGET_MS, 256))[0]!.verdict, "OK");
  assert.equal(latencyVerdicts(many("a", GATE_P95_TARGET_MS + 1, 256))[0]!.verdict, "SLOW");
  // a slow tail the median hides
  const tail = latencyVerdicts([...many("a", 10, 270), ...many("a", 2000, 30)])[0]!;
  assert.equal(tail.p50, 10);
  assert.equal(tail.verdict, "SLOW");
  assert.deepEqual(latencyVerdicts([]), []);
});

test("status on a home with no ledger: every section says so, nothing is created", () => {
  const h = home();
  try {
    const r = statusReport(h.dir, "9.9.9", { now: NOW });
    assert.equal(r.brain.error, "no ledger yet — use your agent once");
    assert.equal(r.gate.fileRules, null);
    assert.equal(r.daemon.state, "not running");
    assert.equal(r.backup.at, null);
    const text = renderStatus(r);
    assert.match(text, /gate {6}on · profile standard · default built-in · no policy file/);
    assert.match(text, /backup {4}none — opengate backup/);
    assert.deepEqual(readdirSync(h.dir), [], "read-only: not even a ledger file");
  } finally { h.cleanup(); }
});

test("status: gate mode, standing approvals and leases, asks waiting, brain counts, latency verdict, last backup — one screen", () => {
  const h = home();
  try {
    writeFileSync(join(h.dir, "policy.json"), JSON.stringify({
      version: 1, default: "ask", profile: "starter",
      rules: [{ tool: "Bash", argMatches: { command: "^x$" }, action: "ask" }],
      leases: [
        { id: "live0001", expires: iso(Date.now() + 3_600_000), level: 2, actor: "operator", created: iso(Date.now() - 60_000) },
        { id: "dead0001", expires: iso(Date.now() - 3_600_000), level: 2, actor: "operator", created: iso(Date.now() - 7_200_000) },
      ],
    }));
    // The ledger stamps events with the real clock, so this test runs on it too.
    writeFileSync(join(h.dir, "away.json"), JSON.stringify({ since: Date.now() - 1000, until: Date.now() + 3_600_000 }));
    mkdirSync(join(h.dir, "backups"));
    const backupName = "ledger-20261215T000000Z.db";
    writeFileSync(join(h.dir, "backups", backupName), "x");
    const ledger = new Ledger(join(h.dir, "ledger.db"));
    const gate = (agent: string, ms: number, extra: Record<string, unknown> = {}) => ledger.append({ agent, sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { action: "allow", ms, ...extra } });
    for (let i = 0; i < 260; i++) gate("hermes", 100 + (i % 7));
    for (let i = 0; i < 3; i++) gate("claude-code", 20);
    gate("hermes", 90_000, { approver: "telegram" }); // a human waited: not the gate's time
    // a blanket approval (kind "blanket") and one exact standing grant
    ledger.append({ agent: "opengate", sessionId: "s", eventType: "StandingGrantCreated", payload: { grant: "blk0000111122223333", fp: "f1", agent: "hermes", kind: "blanket", createdAt: Date.now() - 1000, expiresAt: Date.now() + 86_400_000, class: "routine", via: "telegram" } });
    ledger.append({ agent: "opengate", sessionId: "s", eventType: "StandingGrantUsed", payload: { grant: "blk0000111122223333" } });
    ledger.append({ agent: "opengate", sessionId: "s", eventType: "StandingGrantCreated", payload: { grant: "ex00000111122223333", fp: "f2", agent: "hermes", tool: "Bash", createdAt: Date.now() - 1000, expiresAt: Date.now() + 86_400_000, class: "deploy", via: "cli" } });
    // two asks: one answered, one still waiting
    ledger.append({ agent: "hermes", sessionId: "s", eventType: "ApprovalRequested", payload: { nonce: "n-answered", expiresAt: Date.now() + 600_000, via: "telegram" } });
    ledger.append({ agent: "hermes", sessionId: "s", eventType: "ApprovalDecision", payload: { nonce: "n-answered", decision: "approve" } });
    ledger.append({ agent: "hermes", sessionId: "s", eventType: "ApprovalRequested", payload: { nonce: "n-waiting", expiresAt: Date.now() + 600_000, via: "telegram" } });
    ledger.append({ agent: "hermes", sessionId: "s", eventType: "ApprovalRequested", payload: { nonce: "n-expired", expiresAt: Date.now() - 1000, via: "telegram" } });
    const db = ledger.database;
    db.prepare("INSERT INTO memories (kind, content, scope, confidence, created_at) VALUES ('fact', 'a', '/p', 0.5, ?)").run(iso(NOW));
    db.prepare("INSERT INTO memories (kind, content, scope, confidence, created_at) VALUES ('fact', 'b', '/p', 0.5, ?)").run(iso(NOW));
    db.prepare("UPDATE memories SET superseded_by = 2 WHERE id = 1").run();
    db.prepare("INSERT INTO notes (kind, content, session_id, created_at) VALUES ('friction', 'n', 's', ?)").run(iso(NOW));
    db.prepare("INSERT INTO tasks (content, session_id, created_at) VALUES ('t1', 's', ?)").run(iso(NOW));
    db.prepare("INSERT INTO tasks (content, session_id, created_at, closed_at) VALUES ('t2', 's', ?, ?)").run(iso(NOW), iso(NOW));
    const events = ledger.lastId();
    ledger.close();
    writeFileSync(join(h.dir, "backups", `${backupName}.json`), JSON.stringify({ v: 1, file: backupName, at: iso(Date.now() - 2 * 86_400_000 - 60_000), events: 5, headId: 5, head: "h", sha256: "0".repeat(64), bytes: 1, unverifiable: 0 }));

    const sizeBefore = statSync(join(h.dir, "ledger.db")).size;
    const r = statusReport(h.dir, "9.9.9", { daemon: { state: "running", detail: "pid 42" } });
    assert.deepEqual([r.gate.profile, r.gate.default, r.gate.fileRules], ["starter", "ask", 1]);
    assert.match(r.gate.away ?? "", /^on until /);
    assert.deepEqual(r.trust.grants.map((g) => [g.kind, g.agent, g.id, g.uses]), [["blanket", "hermes", "blk00001", 1], ["exact", "hermes", "ex000001", 0]]);
    assert.equal(r.trust.leases.length, 1, "only the live lease");
    assert.deepEqual(r.asks.waiting, 1);
    // The lines a person acts on carry a receipt id for `opengate why <id>` (the ids are checked against the ledger below).
    assert.ok(renderStatus(r).includes(`opengate approvals · opengate why ${r.asks.oldestEvent})`));
    assert.match(renderStatus(r), /BLANKET approval: hermes .* — opengate revoke blk00001 · opengate why \d+/);
    assert.deepEqual([r.brain.facts, r.brain.notes, r.brain.openWork, r.brain.events], [1, 1, 1, events]);
    assert.deepEqual(r.latency.rows.map((x) => [x.agent, x.n, x.verdict]), [["hermes", 260, "OK"], ["claude-code", 3, "INSUFFICIENT"]]);
    assert.equal(r.backup.ageDays, 2);
    assert.equal(r.backup.stale, false);
    const text = renderStatus(r);
    for (const want of [
      /^Golden Gate 9\.9\.9 — /,
      /gate {6}on · profile starter · default ask · 1 rule\(s\) in your file/,
      /away on until .*phone/,
      /daemon {4}running — pid 42/,
      /trust {5}BLANKET approval: hermes until .* 1 use\(s\), id blk00001 — opengate revoke blk00001/,
      /1 standing approval\(s\) for one exact call each/,
      /lease: /,
      /asks {6}1 waiting on you/,
      /brain {5}1 fact\(s\) · 1 note\(s\) · 1 open work · \d+ event\(s\) · ledger /,
      /latency {3}OK {11}hermes: p50 10\d ms · p95 10\d ms · n=260 {3}\[gate's own time, 7 d, target p95 ≤ 300 ms\]/,
      /INSUFFICIENT claude-code: p50 20 ms · p95 20 ms · n=3 \(needs 256\)/,
      /backup {4}2d old \(.*5 events\)$/m,
    ]) assert.match(text, want);
    assert.ok(text.split("\n").length <= 24, `one screen: ${text.split("\n").length} lines`);
    assert.equal(statSync(join(h.dir, "ledger.db")).size, sizeBefore, "status writes no receipt");
    const again = new Ledger(join(h.dir, "ledger.db"));
    assert.equal(again.lastId(), events);
    const typeOf = (id: number | null | undefined): string | undefined => (id ? again.getMany([id])[0]?.eventType : undefined);
    assert.equal(typeOf(r.asks.oldestEvent), "ApprovalRequested");
    assert.ok(r.trust.grants.every((g) => typeOf(g.event) === "StandingGrantCreated"));
    again.close();
  } finally { h.cleanup(); }
});

test("status: a halt replaces the gate row; a stale backup and policy problems are said; an unreadable section does not fail the screen", () => {
  const h = home();
  try {
    writeFileSync(join(h.dir, "halt.json"), "{ not json");
    writeFileSync(join(h.dir, "policy.json"), JSON.stringify({ version: 1, default: "ask", rulez: [] , rules: [] }));
    mkdirSync(join(h.dir, "backups"));
    writeFileSync(join(h.dir, "backups", "ledger-20261101T000000Z.db"), "x");
    writeFileSync(join(h.dir, "backups", "ledger-20261101T000000Z.db.json"), JSON.stringify({ v: 1, file: "ledger-20261101T000000Z.db", at: "2026-11-01T00:00:00.000Z", events: 1, headId: 1, head: "h", sha256: "0".repeat(64), bytes: 1, unverifiable: 0 }));
    writeFileSync(join(h.dir, "ledger.db"), "this is not a sqlite file");
    const r = statusReport(h.dir, "9.9.9", { now: NOW });
    const text = renderStatus(r);
    assert.match(text, /gate {6}HALTED — halt\.json is unreadable/);
    assert.match(text, /!! 1 problem\(s\) in policy\.json — opengate doctor/);
    assert.match(text, /backup {4}46d old .* — STALE: opengate backup/);
    assert.match(text, /brain {5}ledger unreadable: /);
    assert.match(text, /latency {3}ledger unreadable: /);
  } finally { h.cleanup(); }
});

test("daemonFromFiles: no socket = not running (opt-in); a socket with no live pid is said as left behind", () => {
  const h = home();
  try {
    assert.deepEqual(daemonFromFiles(h.dir), { state: "not running", detail: "opt-in: opengate gated start" });
    mkdirSync(join(h.dir, "run"));
    writeFileSync(join(h.dir, "run", "gate.sock"), "");
    writeFileSync(join(h.dir, "run", "gated.json"), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    assert.match(daemonFromFiles(h.dir).detail, /left behind/);
    writeFileSync(join(h.dir, "run", "gated.json"), JSON.stringify({ pid: process.pid }));
    assert.deepEqual(daemonFromFiles(h.dir), { state: "running", detail: `pid ${process.pid} (not pinged)` });
  } finally { h.cleanup(); }
});

test("CLI: `opengate status` prints the screen and exits 0; --json carries the same report", () => {
  const h = home();
  try {
    const cliPath = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
    const env = { PATH: process.env.PATH ?? "", HOME: h.dir, OPENGATE_HOME: join(h.dir, ".opengate"), OPENGATE_NO_UPDATE_CHECK: "1" };
    mkdirSync(join(h.dir, ".opengate"));
    const l = new Ledger(join(h.dir, ".opengate", "ledger.db"));
    l.append({ agent: "codex", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { action: "allow", ms: 12 } });
    l.close();
    const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cliPath, ...args], { env, cwd: h.dir, encoding: "utf8", input: "", timeout: 60_000 });
    const r = run("status");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Golden Gate \d+\.\d+\.\d+/);
    for (const label of ["gate", "daemon", "trust", "asks", "brain", "latency", "backup"]) assert.match(r.stdout, new RegExp(`^  ${label} `, "m"));
    assert.match(r.stdout, /INSUFFICIENT codex: p50 12 ms/);
    const j = JSON.parse(run("status", "--json").stdout) as { latency: { rows: Array<{ agent: string; verdict: string }> }; asks: { waiting: number } };
    assert.deepEqual(j.latency.rows.map((x) => [x.agent, x.verdict]), [["codex", "INSUFFICIENT"]]);
    assert.equal(j.asks.waiting, 0);
  } finally { h.cleanup(); }
});
