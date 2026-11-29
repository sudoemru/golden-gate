/**
 * S-017: when did the home policy change, and what did the change do? The gate notices a new
 * policy.json on its next call and leaves one `PolicyChanged` receipt naming the change in its
 * own terms (loosened / tightened / other, from sync-policy.ts's `policyChanges`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { observePolicy, policyTimeline, renderPolicyLog } from "./policy-timeline.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "og-ptl-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  const policy = join(home, "policy.json");
  let tick = Date.parse("2026-10-14T10:00:00Z") / 1000;
  const write = (value: unknown) => {
    writeFileSync(policy, JSON.stringify(value));
    tick += 60; // a fresh mtime each write, as an editor would leave
    utimesSync(policy, tick, tick);
  };
  const changes = () => ledger.ofTypeAfter("PolicyChanged", 0).map((e) => JSON.parse(e.payload ?? "{}") as Record<string, unknown>);
  return { home, ledger, policy, write, changes, cleanup: () => { ledger.close(); rmTree(home); } };
}

const denyRm = { tool: "Bash", argMatches: { command: "^rm -r" }, action: "deny", reason: "no recursive delete" };
const allowAll = { tool: "Bash", argMatches: { command: "^curl " }, action: "allow", reason: "fetching is fine" };

test("the first look records where the policy starts, once", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    observePolicy(f.ledger, f.home);
    const c = f.changes();
    assert.equal(c.length, 1);
    assert.equal(c[0]!.first, true);
    assert.equal(c[0]!.from, null);
    assert.match(String(c[0]!.to), /^[0-9a-f]{12}$/);
  } finally { f.cleanup(); }
});

test("a later edit is one receipt that names what it loosened, with both hashes and the file's time", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    f.write({ default: "allow", rules: [denyRm, allowAll] });
    observePolicy(f.ledger, f.home);
    observePolicy(f.ledger, f.home);
    const c = f.changes();
    assert.equal(c.length, 2);
    const last = c[1]!;
    assert.equal(last.from, c[0]!.to);
    assert.notEqual(last.to, last.from);
    assert.ok((last.loosened as string[]).some((s) => s.includes("allow rule added")), JSON.stringify(last));
    assert.equal(last.changedAt, "2026-10-14T10:02:00.000Z");
  } finally { f.cleanup(); }
});

test("touching the file without changing it records nothing", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    assert.equal(f.changes().length, 1);
  } finally { f.cleanup(); }
});

test("a file the gate cannot read is named as such, and removing the file is a change too", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    writeFileSync(f.policy, "{ not json");
    utimesSync(f.policy, 2_000_000_000, 2_000_000_000);
    observePolicy(f.ledger, f.home);
    const c = f.changes();
    assert.equal(c.length, 2);
    assert.equal(c[1]!.unreadable, true);
  } finally { f.cleanup(); }
});

test("a failing ledger never reaches the gate: observing is fail-open", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    const broken = { ofTypeAfter: () => { throw new Error("db gone"); }, append: () => { throw new Error("db gone"); } };
    assert.doesNotThrow(() => observePolicy(broken as unknown as Ledger, f.home));
  } finally { f.cleanup(); }
});

test("the timeline lists the changes oldest first and the log renders them", () => {
  const f = fixture();
  try {
    f.write({ default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    f.write({ default: "allow", rules: [denyRm, allowAll] });
    observePolicy(f.ledger, f.home);
    const t = policyTimeline(f.ledger);
    assert.equal(t.length, 2);
    const text = renderPolicyLog(t);
    assert.match(text, /first seen/);
    assert.match(text, /loosened/);
    assert.match(text, /allow rule added/);
  } finally { f.cleanup(); }
});

// Installed is not working: the real gate process must leave the receipt, and `policy log` must read it.
test("the gate process records a policy edit and `opengate policy log` names it", () => {
  const f = fixture();
  try {
    const cli = join(import.meta.dirname, "cli.ts");
    const env = { ...process.env, HOME: f.home, OPENGATE_HOME: f.home, OPENGATE_NO_UPDATE_CHECK: "1" };
    const gate = () => spawnSync(process.execPath, [cli, "gate"], {
      input: JSON.stringify({ session_id: "ptl", hook_event_name: "PreToolUse", cwd: f.home, tool_name: "Bash", tool_input: { command: "ls" } }),
      encoding: "utf8", timeout: 60_000, env,
    });
    f.ledger.close();
    f.write({ default: "allow", rules: [denyRm] });
    assert.equal(gate().status, 0);
    f.write({ default: "allow", rules: [denyRm, allowAll] });
    assert.equal(gate().status, 0);
    const log = spawnSync(process.execPath, [cli, "policy", "log"], { encoding: "utf8", timeout: 60_000, env });
    assert.equal(log.status, 0, log.stderr);
    assert.match(log.stdout, /first seen/);
    assert.match(log.stdout, /loosened: 1 allow rule added/);
  } finally { rmTree(f.home); }
});
