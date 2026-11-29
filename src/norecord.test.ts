import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { NORECORD_FILE, contentless, recordingOff } from "./norecord.ts";
import { rmTree } from "./fs.testkit.ts";

const CLI = join(import.meta.dirname, "cli.ts");

test("the marker at the project root covers its subdirectories; elsewhere recording is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-norec-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  assert.equal(recordingOff(join(repo, "src", "deep")), false);
  writeFileSync(join(repo, NORECORD_FILE), "");
  assert.equal(recordingOff(join(repo, "src", "deep")), true);
  assert.equal(recordingOff(join(dir, "elsewhere")), false);
  assert.equal(recordingOff(null), false);
  rmTree(dir);
});

test("a contentless row keeps what kind of event, and nothing it said", () => {
  const row = contentless({ agent: "claude-code", sessionId: "s", eventType: "UserPromptSubmit", cwd: "/r", payload: { prompt: "my private plan" } });
  assert.deepEqual(row.payload, { norecord: true });
  assert.equal(row.eventType, "UserPromptSubmit");
});

test("the recorder keeps no prompt text from an opted-out project", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-norec-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(repo, NORECORD_FILE), "");
  const env = { ...process.env, OPENGATE_HOME: join(dir, "home") };
  const input = JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: repo, prompt: "the secret roadmap" });
  const r = spawnSync(process.execPath, [CLI, "hook"], { input, env, encoding: "utf8" });
  assert.equal(r.status, 0);
  const l = new Ledger(join(dir, "home", "ledger.db"));
  const rows = l.scanAll();
  l.close();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.eventType, "UserPromptSubmit");
  assert.doesNotMatch(rows[0]!.payload ?? "", /roadmap/);
  rmTree(dir);
});
