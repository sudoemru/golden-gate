import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { isTourDir, tourEnv } from "./tour.ts";

const CLI = join(import.meta.dirname, "cli.ts");

test("tour runs deny, ask, receipt and recall in a temp home, then removes it and never opens the real home", () => {
  const root = mkdtempSync(join(tmpdir(), "og-tour-test-"));
  try {
    const realHome = join(root, "real-home");           // what OPENGATE_HOME of the caller points at
    const tmp = join(root, "tmp");                       // the tour's temp dir lives here
    mkdirSync(tmp);
    const env = { ...hermeticEnv(realHome), TMPDIR: tmp, OPENGATE_TG_TOKEN: "must-not-leak", OPENGATE_TG_CHAT: "1" };
    const r = spawnSync(process.execPath, [CLI, "tour", "--yes"], { env, encoding: "utf8", timeout: 120_000, input: "" });
    assert.equal(r.status, 0, `exit ${r.status}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /→ allow:/);
    assert.match(r.stdout, /→ deny: tour rule: no force pushes/);
    assert.match(r.stdout, /→ ask: /);
    assert.match(r.stdout, /Allow once: reply "onay \d{4}"/);
    assert.match(r.stdout, /hash chain intact/);
    assert.match(r.stdout, /this project runs its tests with node --test/);
    assert.match(r.stdout, /Learned from 1 receipt/);
    assert.match(r.stdout, /Cleaned up the temporary home/);
    assert.deepEqual(readdirSync(tmp), [], "the temp home must be gone");
    assert.equal(existsSync(realHome), false, "the caller's own opengate home must not even be created");
  } finally { rmTree(root); }
});

test("tourEnv drops inherited OPENGATE_* values and points HOME at the temp home", () => {
  const env = tourEnv("/x/og-tour-abc", { PATH: "/bin", HOME: "/home/me", OPENGATE_TG_TOKEN: "t", OPENGATE_KEY: "k", LANG: "C" });
  assert.equal(env.HOME, "/x/og-tour-abc");
  assert.equal(env.OPENGATE_HOME, "/x/og-tour-abc");
  assert.equal(env.OPENGATE_TG_TOKEN, undefined);
  assert.equal(env.OPENGATE_KEY, undefined);
  assert.equal(env.PATH, "/bin");
  assert.equal(env.LANG, "C");
});

test("isTourDir only accepts a directory named og-tour-* directly under the temp dir", () => {
  const made = mkdtempSync(join(tmpdir(), "og-tour-"));
  const other = mkdtempSync(join(tmpdir(), "og-other-"));
  try {
    assert.equal(isTourDir(made), true);
    assert.equal(isTourDir(other), false);
    assert.equal(isTourDir(tmpdir()), false);
    assert.equal(isTourDir(join(made, "missing")), false);
    assert.equal(isTourDir(join(made, "..", "..")), false);
  } finally { rmTree(made); rmTree(other); }
});
