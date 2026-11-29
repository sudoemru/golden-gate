/**
 * S-019: a lane's executable pinned by SHA-256. `policy.lanes` names what to spawn and
 * `laneProviders` checks what the lane says about itself afterwards; nothing checked that the binary
 * found on PATH is the one the operator meant. `laneExecutableSha256: { codex: "<64 hex>" }` makes
 * `resolveLane` hash the real file (symlinks followed) before the step runs and refuse a mismatch —
 * and refuse a malformed pin too, rather than running unpinned.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLane } from "./runner.ts";
import type { Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

const posixOnly = { skip: process.platform === "win32" && "POSIX executable bits and symlinks" };

function lane() {
  const root = mkdtempSync(join(tmpdir(), "og-pin-"));
  const bin = join(root, "bin");
  const real = join(root, "real");
  mkdirSync(bin); mkdirSync(real);
  const body = "#!/bin/sh\necho lane\n";
  writeFileSync(join(real, "fakelane"), body);
  chmodSync(join(real, "fakelane"), 0o755);
  symlinkSync(join(real, "fakelane"), join(bin, "fakelane"));
  const sha = createHash("sha256").update(body).digest("hex");
  const env = { PATH: bin };
  const policy = (pin?: unknown): Policy => ({ version: 1, default: "allow", rules: [], lanes: { codex: ["fakelane", "exec"] }, ...(pin === undefined ? {} : { laneExecutableSha256: { codex: pin } }) } as Policy);
  return { root, real, sha, env, policy, cleanup: () => rmTree(root) };
}

test("a lane whose binary matches its pin runs; without a pin nothing changes", posixOnly, () => {
  const l = lane();
  try {
    assert.deepEqual(resolveLane(l.policy(l.sha), "codex", l.env), { ok: true, argv: ["fakelane", "exec"] });
    assert.deepEqual(resolveLane(l.policy(l.sha.toUpperCase()), "codex", l.env), { ok: true, argv: ["fakelane", "exec"] });
    assert.deepEqual(resolveLane(l.policy(), "codex", l.env), { ok: true, argv: ["fakelane", "exec"] });
  } finally { l.cleanup(); }
});

test("a binary that changed after it was pinned is refused, naming the real file", posixOnly, () => {
  const l = lane();
  try {
    writeFileSync(join(l.real, "fakelane"), "#!/bin/sh\necho swapped\n");
    const r = resolveLane(l.policy(l.sha), "codex", l.env);
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /sha256 .* pinned .* refusing/);
    assert.match((r as { reason: string }).reason, /real[/\\]fakelane/);
  } finally { l.cleanup(); }
});

test("a malformed pin refuses instead of running unpinned", posixOnly, () => {
  const l = lane();
  try {
    for (const bad of ["abc", l.sha.slice(0, 63), 42, null]) {
      const r = resolveLane(l.policy(bad), "codex", l.env);
      assert.equal(r.ok, false, String(bad));
      assert.match((r as { reason: string }).reason, /not a sha256/);
    }
  } finally { l.cleanup(); }
});
