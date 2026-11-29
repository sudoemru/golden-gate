import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { rmTree } from "./fs.testkit.ts";

test("managed-agent follow: missing ANTHROPIC_API_KEY exits 1 and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-managed-agent-cli-"));
  const home = join(dir, "home");
  const env = { ...process.env, OPENGATE_HOME: home };
  delete env.ANTHROPIC_API_KEY;
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "managed-agent", "follow", "sesn_test123"], {
    cwd: dir,
    env,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ANTHROPIC_API_KEY/);
  const log = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "log"], { cwd: dir, env: { ...env }, encoding: "utf8" });
  // The ledger is never even opened on this path, so there is nothing to log
  // beyond "no events" -- no stray managed-agent row.
  assert.doesNotMatch(log.stdout, /managed:/);
});

test("managed-agent follow: usage error without a session id exits 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-managed-agent-cli-"));
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "managed-agent", "follow"], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: join(dir, "home") },
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stdout, /Usage: opengate managed-agent follow/);
  rmTree(dir);
});

test("help lists the managed-agent command", () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "help"], { encoding: "utf8" });
  assert.match(result.stdout, /opengate managed-agent follow/);
});
