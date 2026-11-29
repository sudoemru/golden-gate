import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

/** The CLI as a subprocess against a temp OPENGATE_HOME and a folder hub: backup --to, list, verify, restore, schedule. */
function harness() {
  const dir = mkdtempSync(join(tmpdir(), "og-brem-cli-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const l = new Ledger(join(home, "ledger.db"), {});
  for (let i = 0; i < 7; i++) l.append({ agent: "t", sessionId: "s", eventType: "Note", toolName: null, cwd: null, payload: { i } });
  l.close();
  const hub = `folder:${join(dir, "hub")}`;
  const env = { ...process.env, OPENGATE_HOME: home, OPENGATE_BACKUP_KEY: "cli-test-passphrase-0123456789", OPENGATE_NO_UPDATE_CHECK: "1" };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
  return { dir, home, hub, run, env, cleanup: () => rmTree(dir) };
}

test("cli: backup --to, backup list/verify --from, restore --from --target, and the refusals", () => {
  const h = harness();
  try {
    const up = h.run("backup", "--to", h.hub, "--keep", "2");
    assert.equal(up.status, 0, up.stderr + up.stdout);
    assert.match(up.stdout, /7 events/);
    assert.match(up.stdout, /opengate backup verify --from/);
    const state = JSON.parse(readFileSync(join(h.home, "backup-remote.json"), "utf8"));
    assert.equal(state.lastOkId.length, 8);
    assert.equal(JSON.stringify(state).includes("cli-test-passphrase"), false);

    const list = h.run("backup", "list", "--from", h.hub);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /7 events/);

    const v = h.run("backup", "verify", "--from", h.hub);
    assert.equal(v.status, 0, v.stderr + v.stdout);
    assert.match(v.stdout, /Drill passed/);

    // wrong key: the drill fails, exit 1
    const wrong = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "backup", "verify", "--from", h.hub], { cwd: h.dir, env: { ...h.env, OPENGATE_BACKUP_KEY: "another-passphrase-0123456789" }, encoding: "utf8" });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /no backup opens with this key/);

    // no key at all: a message that names the remedy, not a stack trace
    const keyless = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), "backup", "--to", h.hub], { cwd: h.dir, env: { ...h.env, OPENGATE_BACKUP_KEY: "", OPENGATE_SYNC_KEY: "", OPENGATE_HOME: join(h.dir, "nokey") }, encoding: "utf8" });
    assert.equal(keyless.status, 1);
    assert.match(keyless.stderr, /OPENGATE_BACKUP_KEY/);

    // the live home is non-empty: refused without --force, untouched
    const refused = h.run("restore", "--from", h.hub);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /not empty/);

    const target = join(h.dir, "recovered");
    const ok = h.run("restore", "--from", h.hub, "--target", target);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /7 events, chain verified/);
    assert.ok(existsSync(join(target, "ledger.db")));
    const rec = new Ledger(join(target, "ledger.db"), {});
    try { assert.equal(rec.verify().brokenAtId, null); } finally { rec.close(); }
  } finally { h.cleanup(); }
});

test("cli: backup schedule prints the line, records the intent, installs nothing; --no-record leaves no file", () => {
  const h = harness();
  try {
    const s = h.run("backup", "schedule", "--to", h.hub, "--time", "04:30", "--format", "cron");
    assert.equal(s.status, 0, s.stderr);
    assert.match(s.stdout, /^30 4 \* \* \* /m);
    assert.match(s.stdout, /nothing was installed/);
    assert.doesNotMatch(s.stdout, /cli-test-passphrase/);
    const state = JSON.parse(readFileSync(join(h.home, "backup-remote.json"), "utf8"));
    assert.equal(state.schedule.time, "04:30");

    const h2 = harness();
    try {
      const n = h2.run("backup", "schedule", "--to", h2.hub, "--no-record", "--format", "systemd");
      assert.equal(n.status, 0, n.stderr);
      assert.match(n.stdout, /OnCalendar=\*-\*-\* 03:15:00/);
      assert.equal(existsSync(join(h2.home, "backup-remote.json")), false);
    } finally { h2.cleanup(); }

    const badTime = h.run("backup", "schedule", "--to", h.hub, "--time", "25:00");
    assert.equal(badTime.status, 1);
    assert.match(badTime.stderr, /HH:MM/);
    const badHub = h.run("backup", "schedule", "--to", "ftp://nowhere");
    assert.equal(badHub.status, 1);
    assert.match(badHub.stderr, /unsupported sync hub/);
  } finally { h.cleanup(); }
});

test("cli: doctor reports a scheduled backup that never ran", () => {
  const h = harness();
  try {
    assert.equal(h.run("backup", "schedule", "--to", h.hub).status, 0);
    const d = h.run("doctor", "--offline");
    assert.match(d.stdout + d.stderr, /remote backup/);
    assert.match(d.stdout + d.stderr, /never succeeded/);
  } finally { h.cleanup(); }
});
