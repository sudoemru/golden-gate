import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

/** Runs the CLI as a subprocess against a temp OPENGATE_HOME — the same
 * shape as goal-cli.test.ts — so the wiring in cli.ts is exercised end to
 * end, not just restoreFile() in isolation. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "og-restore-cli-"));
  const home = join(dir, "home");
  const filePath = join(dir, "a.ts");
  writeFileSync(filePath, "prefix\nconst x = 2;\nsuffix\n", "utf8");

  // The Edit event to restore is recorded directly against the ledger the
  // CLI will open (via OPENGATE_HOME) — a hand-rolled receipt, the same way
  // history.test.ts and restore.test.ts build their fixtures, rather than
  // driving a real Edit tool call through a hook.
  const ledger = new Ledger(join(home, "ledger.db"));
  const editId = ledger.append({
    agent: "claude-code", sessionId: "cli-session", eventType: "PostToolUse", toolName: "Edit", cwd: dir,
    payload: { tool_input: { file_path: filePath, old_string: "const x = 1;", new_string: "const x = 2;" } },
  }).id;
  ledger.close();

  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home, CLAUDE_CODE_SESSION_ID: "cli-session" },
    encoding: "utf8",
  });

  return { dir, home, filePath, editId, run, cleanup: () => rmTree(dir) };
}

test("history file --restore applies with the built-in policy and exits 0", () => {
  const h = harness();
  const result = h.run("history", "file", h.filePath, "--restore", String(h.editId));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /restored/);
  assert.equal(readFileSync(h.filePath, "utf8"), "prefix\nconst x = 1;\nsuffix\n");
  h.cleanup();
});

test("history file --restore on an unknown event id exits 2 and leaves the file alone", () => {
  const h = harness();
  const result = h.run("history", "file", h.filePath, "--restore", "999999");
  assert.equal(result.status, 2);
  assert.equal(readFileSync(h.filePath, "utf8"), "prefix\nconst x = 2;\nsuffix\n");
  h.cleanup();
});

test("history file --restore is denied by a project policy and exits 2, file untouched", () => {
  const h = harness();
  const projectDir = join(h.dir, ".opengate");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "policy.json"), JSON.stringify({
    version: 1, default: "allow", rules: [{ tool: "Edit", action: "deny", reason: "no edits here" }],
  }));

  const result = h.run("history", "file", h.filePath, "--restore", String(h.editId));
  assert.equal(result.status, 2);
  assert.match(result.stdout, /no edits here/);
  assert.equal(readFileSync(h.filePath, "utf8"), "prefix\nconst x = 2;\nsuffix\n");
  h.cleanup();
});

test("history file --restore under an ask policy needs --yes; without it, exit 2, with it, applied", () => {
  const h = harness();
  const projectDir = join(h.dir, ".opengate");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "policy.json"), JSON.stringify({
    version: 1, default: "allow", rules: [{ tool: "Edit", action: "ask", reason: "confirm this edit" }],
  }));

  const refused = h.run("history", "file", h.filePath, "--restore", String(h.editId));
  assert.equal(refused.status, 2);
  assert.equal(readFileSync(h.filePath, "utf8"), "prefix\nconst x = 2;\nsuffix\n");

  const approved = h.run("history", "file", h.filePath, "--restore", String(h.editId), "--yes");
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(readFileSync(h.filePath, "utf8"), "prefix\nconst x = 1;\nsuffix\n");
  h.cleanup();
});

test("the applied restore shows up in a later `history file` read as kind restore", () => {
  const h = harness();
  const applied = h.run("history", "file", h.filePath, "--restore", String(h.editId));
  assert.equal(applied.status, 0, applied.stderr);

  const shown = h.run("history", "file", h.filePath);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /reversed #\d+/);
  h.cleanup();
});

test("help lists the restore usage", () => {
  const h = harness();
  const help = h.run("help");
  assert.match(help.stdout, /history file <path> --restore <id> \[--yes\]/);
  h.cleanup();
});
