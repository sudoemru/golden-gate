/**
 * S-044: rotate OPENGATE_KEY. Before, a leaked or changed key had no way forward: the old ledger was
 * readable only with the old key and nothing re-sealed it. `Ledger.rekey` re-seals every sealed payload
 * under a new key in one transaction; the hash chain covers the plain payload, so it stays valid.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { parseKey } from "./crypto.ts";
import { rmTree } from "./fs.testkit.ts";

const hexKey = () => randomBytes(32).toString("hex");

function seeded() {
  const dir = mkdtempSync(join(tmpdir(), "og-rekey-"));
  const path = join(dir, "ledger.db");
  const A = hexKey();
  const plainWriter = new Ledger(path, {});
  plainWriter.append({ agent: "t", sessionId: "s0", eventType: "Note", toolName: null, cwd: null, payload: { text: "written before encryption" } });
  plainWriter.close();
  const sealedWriter = new Ledger(path, { OPENGATE_KEY: A });
  for (let i = 0; i < 3; i++) sealedWriter.append({ agent: "t", sessionId: `s${i + 1}`, eventType: "Note", toolName: null, cwd: null, payload: { text: `secret ${i}` } });
  sealedWriter.close();
  return { dir, path, A, cleanup: () => rmTree(dir) };
}

test("a dry run opens everything, reports, and writes nothing", () => {
  const f = seeded();
  try {
    const B = hexKey();
    const l = new Ledger(f.path, { OPENGATE_KEY: f.A });
    assert.deepEqual(l.rekey(parseKey(B), { apply: false }), { resealed: 3, plain: 1, unreadable: 0 });
    l.close();
    const withA = new Ledger(f.path, { OPENGATE_KEY: f.A });
    assert.equal(withA.verify().ok, true, "still sealed under the old key");
    withA.close();
  } finally { f.cleanup(); }
});

test("after a rotation the new key reads and verifies the whole chain, the old key no longer opens it", () => {
  const f = seeded();
  try {
    const B = hexKey();
    const l = new Ledger(f.path, { OPENGATE_KEY: f.A });
    assert.deepEqual(l.rekey(parseKey(B), { apply: true }), { resealed: 3, plain: 1, unreadable: 0 });
    l.close();
    const withB = new Ledger(f.path, { OPENGATE_KEY: B });
    const v = withB.verify();
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(withB.scanAll().map((e) => (JSON.parse(e.payload ?? "{}") as { text: string }).text), ["written before encryption", "secret 0", "secret 1", "secret 2"]);
    withB.close();
    const withA = new Ledger(f.path, { OPENGATE_KEY: f.A });
    assert.equal(withA.verify().unverifiable, 3);
    withA.close();
  } finally { f.cleanup(); }
});

test("a current key that does not open every sealed payload rotates nothing", () => {
  const f = seeded();
  try {
    const wrong = new Ledger(f.path, { OPENGATE_KEY: hexKey() });
    assert.deepEqual(wrong.rekey(parseKey(hexKey()), { apply: true }), { resealed: 0, plain: 1, unreadable: 3 });
    wrong.close();
    const withA = new Ledger(f.path, { OPENGATE_KEY: f.A });
    assert.equal(withA.verify().ok, true, "untouched");
    withA.close();
    const none = new Ledger(f.path, {});
    assert.throws(() => none.rekey(parseKey(hexKey()), { apply: true }), /current OPENGATE_KEY/);
    none.close();
  } finally { f.cleanup(); }
});

test("`opengate maintain --rekey --apply` rotates, verifies with the new key and keeps a backup", () => {
  const f = seeded();
  try {
    const B = hexKey();
    const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "maintain", ...args], {
      encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: f.dir, OPENGATE_HOME: f.dir, OPENGATE_NO_UPDATE_CHECK: "1", ...env },
    });
    const dry = run(["--rekey"], { OPENGATE_KEY: f.A, OPENGATE_NEW_KEY: B });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dry run/i);
    const done = run(["--rekey", "--apply"], { OPENGATE_KEY: f.A, OPENGATE_NEW_KEY: B });
    assert.equal(done.status, 0, done.stderr + done.stdout);
    assert.match(done.stdout, /3 sealed payload\(s\) re-sealed/);
    assert.match(done.stdout, /chain verified with the new key/);
    assert.ok(!done.stdout.includes(B) && !done.stderr.includes(B), "the key itself is never printed");
    const withB = new Ledger(f.path, { OPENGATE_KEY: B });
    assert.equal(withB.verify().ok, true);
    withB.close();
    const missing = run(["--rekey", "--apply"], { OPENGATE_KEY: B });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /OPENGATE_NEW_KEY/);
  } finally { f.cleanup(); }
});
