import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

test("report and bundle CLI byte sizes use the shared IEC labels", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cli-bytes-"));
  const report = join(dir, "report.md");
  const bundle = join(dir, "bundle.json");
  writeFileSync(report, "# Report\n" + "x".repeat(1536));
  const ledger = new Ledger(join(dir, "ledger.db"));
  ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  ledger.close();
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    encoding: "utf8", env: { ...process.env, OPENGATE_HOME: dir },
  });

  assert.equal(run("report", "add", report, "--scope", "/p").status, 0);
  const listed = run("report", "--all");
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /1\.5 KiB/);
  assert.doesNotMatch(listed.stdout, /\bkb\b|\bKB\b|\bMB\b/);

  const exported = run("export", "--scope", "/p", "--out", bundle);
  assert.equal(exported.status, 0, exported.stderr);
  assert.match(exported.stdout, /^  bundle  \d+(?:\.\d)? (?:B|KiB|MiB)$/m);
  assert.doesNotMatch(exported.stdout, /\bKB\b|\bMB\b|\bGB\b/);
  rmTree(dir);
});
