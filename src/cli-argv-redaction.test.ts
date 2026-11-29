/**
 * S-047: an error that echoes argv must not echo a credential. Measured 15.10 over ten error paths:
 * nine were clean, `opengate gate replay --policy <key>` printed "opengate: <key> is not a readable
 * policy file" verbatim. cli.ts has 181 separate console.error calls and no shared error helper, so
 * the fix is at the stream: everything the CLI writes through console.error passes redact(). stdout is
 * left alone — `secret get --reveal` prints a secret there on purpose.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmTree } from "./fs.testkit.ts";

const key = () => "sk-" + "proj-" + randomBytes(36).toString("base64url").replace(/[-_]/g, "a").slice(0, 46) + "7q";

test("an error that echoes a credential-shaped argument prints it redacted", () => {
  const home = mkdtempSync(join(tmpdir(), "og-s047-"));
  try {
    const k = key();
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "gate", "replay", "--policy", k], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" },
    });
    assert.equal(r.status, 1);
    assert.ok(!r.stderr.includes(k), r.stderr);
    assert.ok(!r.stderr.includes(k.slice(10, 30)), r.stderr);
    assert.match(r.stderr, /is not a readable policy file/);
  } finally { rmTree(home); }
});
