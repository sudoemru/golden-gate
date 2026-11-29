import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("only node:sqlite's experimental warning is dropped; other warnings print as Node prints them", () => {
  const quiet = pathToFileURL(join(import.meta.dirname, "quiet-warnings.ts")).href;
  const script = [
    `await import(${JSON.stringify(quiet)});`,
    `process.emitWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning");`,
    `process.emitWarning("some other feature is experimental", "ExperimentalWarning");`,
    `process.emitWarning("kept", "DeprecationWarning");`,
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /SQLite/);
  assert.match(r.stderr, /ExperimentalWarning: some other feature is experimental/);
  assert.match(r.stderr, /DeprecationWarning: kept/);
});

test("a direct CLI call prints no SQLite warning, on any Node this runs on", () => {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /ExperimentalWarning/);
});
