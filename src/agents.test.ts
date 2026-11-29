import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentError, AgentStore, agentName, renderAgents } from "./agents.ts";
import { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./migrate.ts";
import { RECEIPT_WINDOW } from "./tasks.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-agent-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  return {
    dir,
    path,
    ledger,
    agents: new AgentStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("agentName uses a valid override and falls back without throwing", () => {
  assert.equal(agentName({}), "claude-code");
  assert.equal(agentName({ OPENGATE_AGENT: "alice-fable" }), "alice-fable");
  assert.equal(agentName({ OPENGATE_AGENT: "Bad Name!" }), "claude-code");
});

test("a fresh database has the current agent schema and an intact chain", () => {
  const f = fixture();
  const version = (f.ledger.database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  const tables = (f.ledger.database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
  assert.equal(version, SCHEMA_VERSION);
  assert.ok(tables.includes("agents"));
  assert.ok(tables.includes("agent_sources"));
  assert.equal(f.ledger.verify().ok, true);

  f.ledger.close();
  const raw = new DatabaseSync(f.path);
  assert.equal((raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, SCHEMA_VERSION);
  raw.close();
  rmTree(f.dir);
});

test("register carries a receipt, re-register updates it, and get/all/forget round-trip", () => {
  const f = fixture();
  for (let i = 0; i < RECEIPT_WINDOW + 2; i++) {
    f.ledger.append({ agent: "claude-code", sessionId: "first", eventType: "PostToolUse" });
  }
  const first = f.agents.register("alice-fable", {
    harness: "claude-code",
    persona: "main loop",
    sessionId: "first",
  });
  assert.deepEqual(first.sourceEventIds, [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(f.agents.get("alice-fable"), first);
  assert.deepEqual(f.agents.all(), [first]);

  f.ledger.append({ agent: "alice-fable", sessionId: "second", eventType: "PostToolUse" });
  const updated = f.agents.register("alice-fable", {
    harness: "codex",
    persona: "reviewer",
    sessionId: "second",
  });
  assert.equal(updated.name, "alice-fable");
  assert.equal(updated.harness, "codex");
  assert.equal(updated.persona, "reviewer");
  assert.equal(updated.sessionId, "second");
  assert.deepEqual(updated.sourceEventIds, [9]);
  assert.equal(f.agents.all().length, 1);
  assert.equal(f.agents.forget("alice-fable"), true);
  assert.equal(f.agents.get("alice-fable"), null);
  assert.equal((f.ledger.database.prepare("SELECT COUNT(*) AS n FROM agent_sources").get() as { n: number }).n, 0);
  assert.equal(f.agents.forget("alice-fable"), false);
  f.cleanup();
});

test("invalid agent names and unknown harnesses throw AgentError", () => {
  const f = fixture();
  assert.throws(
    () => f.agents.register("Bad Name!", { harness: "claude-code", sessionId: "s" }),
    AgentError,
  );
  assert.throws(
    () => f.agents.register("valid", { harness: "unknown", sessionId: "s" }),
    (err: unknown) => err instanceof AgentError && /claude-code, codex, cursor, hermes, gemini, copilot, openclaw, antigravity, other/.test(err.message),
  );
  f.cleanup();
});

test("seen combines registered and unregistered event agents with exact activity", () => {
  const f = fixture();
  f.agents.register("alice-fable", { harness: "claude-code", persona: "main loop", sessionId: "manual" });
  f.ledger.append(
    { agent: "claude-code", sessionId: "c1", eventType: "SessionStart" },
    { ts: "2026-09-09T09:00:00.000Z" },
  );
  f.ledger.append(
    { agent: "alice-fable", sessionId: "e1", eventType: "PostToolUse" },
    { ts: "2026-09-09T10:00:00.000Z" },
  );
  f.ledger.append(
    { agent: "claude-code", sessionId: "c2", eventType: "PostToolUse" },
    { ts: "2026-09-10T11:00:00.000Z" },
  );
  f.ledger.append(
    { agent: "claude-code", sessionId: "c2", eventType: "Stop" },
    { ts: "2026-09-11T12:00:00.000Z" },
  );

  assert.deepEqual(f.agents.seen(f.ledger.scanAll()), [
    {
      name: "claude-code", harness: null, persona: null, registered: false,
      events: 3, sessions: 2,
      firstSeen: "2026-09-09T09:00:00.000Z", lastSeen: "2026-09-11T12:00:00.000Z",
    },
    {
      name: "alice-fable", harness: "claude-code", persona: "main loop", registered: true,
      events: 1, sessions: 1,
      firstSeen: "2026-09-09T10:00:00.000Z", lastSeen: "2026-09-09T10:00:00.000Z",
    },
  ]);
  f.cleanup();
});

test("renderAgents marks unregistered agents and redacts persona text", () => {
  const rendered = renderAgents([
    { name: "alice-fable", harness: "claude-code", persona: "token=sk-ant-api03-" + "abcdefghijklmnopqrstuvwxyz123456", registered: true, events: 2, sessions: 1, firstSeen: "2026-09-10T00:00:00.000Z", lastSeen: "2026-09-11T00:00:00.000Z" },
    { name: "claude-code", harness: null, persona: null, registered: false, events: 1, sessions: 1, firstSeen: "2026-09-09T00:00:00.000Z", lastSeen: "2026-09-09T00:00:00.000Z" },
  ]);
  assert.match(rendered, /name\s+harness\s+events\s+sessions\s+last seen\s+persona/);
  assert.match(rendered, /claude-code\s+\(unregistered\)/);
  assert.doesNotMatch(rendered, /sk-ant-api03/);
});

test("agent CLI registers, lists, forgets, documents itself, and maps AgentError to exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-agent-cli-"));
  const home = join(dir, "home");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home, CLAUDE_CODE_SESSION_ID: "cli-session" },
    encoding: "utf8",
  });

  const registered = run("agent", "register", "alice-fable", "--harness", "claude-code", "--persona", "main loop");
  assert.equal(registered.status, 0, registered.stderr);
  assert.equal(registered.stdout.trim(), "Registered alice-fable (claude-code) — set OPENGATE_AGENT=alice-fable in that agent's environment");
  const listed = run("agent");
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /alice-fable\s+claude-code\s+0\s+0/);
  assert.match(listed.stdout, /main loop/);

  const invalid = run("agent", "register", "Bad Name!", "--harness", "claude-code");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid agent name/);
  const harness = run("agent", "register", "valid", "--harness", "unknown");
  assert.equal(harness.status, 1);
  assert.match(harness.stderr, /claude-code, codex, cursor, hermes, gemini, copilot, openclaw, antigravity, other/);

  const forgotten = run("agent", "forget", "alice-fable");
  assert.equal(forgotten.status, 0, forgotten.stderr);
  assert.match(forgotten.stdout, /Forgot alice-fable/);
  assert.doesNotMatch(run("agent").stdout, /alice-fable/);
  const help = run("help").stdout;
  assert.match(help, /opengate agent register <name> --harness <h>/);
  assert.match(help, /opengate agent forget <name>/);
  rmTree(dir);
});
