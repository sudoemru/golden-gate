// `policy prune --duplicates / --unused [--days N]` (decision #591): dry run by default, plan-locked, backup before a write,
// operator-only apply, and nothing that LOOSENS the gate unless asked for explicitly. Temp homes only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmTree } from "./fs.testkit.ts";
import { hermeticEnv } from "./hermetic-env.testkit.ts";
import { Ledger } from "./ledger.ts";
import { prunePolicyFile } from "./policy.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const DAY = 86_400_000;
const R = (action: string, reason: string, command?: string) => ({ tool: "Bash", action, reason, ...(command ? { argMatches: { command } } : {}) });

function fx(rules: unknown[]) {
  const home = mkdtempSync(join(tmpdir(), "og-prune2-"));
  const policy = join(home, "policy.json");
  writeFileSync(policy, JSON.stringify({ version: 1, default: "allow", rules }, null, 2) + "\n", { mode: 0o600 });
  const decision = (rule: string | null, daysAgo: number, ledger: Ledger) =>
    ledger.append({ agent: "claude-code", sessionId: "s", eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", rule } }, { ts: new Date(Date.now() - daysAgo * DAY).toISOString() });
  return { home, policy, decision, cleanup: () => rmTree(home) };
}
const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [CLI, "policy", "prune", ...args], { env: hermeticEnv(home), cwd: home, encoding: "utf8" });
const rulesOf = (p: string): Array<{ reason: string }> => (JSON.parse(readFileSync(p, "utf8")) as { rules: Array<{ reason: string }> }).rules;

test("--duplicates: the later identical rule goes (key order does not matter), the first stays; dry run writes nothing", () => {
  const f = fx([R("allow", "build", "^make$"), R("deny", "no force push", "force"), { reason: "build", action: "allow", argMatches: { command: "^make$" }, tool: "Bash" }, R("allow", "build 2", "^make$")]);
  try {
    const before = readFileSync(f.policy, "utf8");
    const dry = prunePolicyFile({ home: f.home, duplicates: true });
    assert.deepEqual(dry.duplicateRules?.map((d) => [d.index, d.of]), [[2, 0]]);
    assert.equal(dry.total, 1);
    assert.equal(dry.backup, null);
    assert.equal(readFileSync(f.policy, "utf8"), before);
    assert.deepEqual(readdirSync(f.home).filter((n) => n.includes(".bak-")), []);
    const done = prunePolicyFile({ home: f.home, duplicates: true, apply: true, expectPlan: dry.plan! });
    assert.equal(done.removed, 1);
    assert.ok(done.backup && existsSync(done.backup));
    assert.equal(readFileSync(done.backup!, "utf8"), before, "the backup is the file as it was");
    assert.deepEqual(rulesOf(f.policy).map((r) => r.reason), ["build", "no force push", "build 2"]);
  } finally { f.cleanup(); }
});

test("--unused: allow rules no decision named in the window are removable; deny/ask are listed but kept; no reason = unknown, kept", () => {
  const f = fx([R("allow", "used allow", "^a$"), R("allow", "dead allow", "^b$"), R("deny", "dead deny", "^c$"), R("ask", "dead ask", "^d$"), { tool: "Bash", action: "allow", argMatches: { command: "^e$" } }]);
  const l = new Ledger(join(f.home, "ledger.db"));
  try {
    f.decision(null, 120, l);                 // the ledger is old enough to judge a 90-day window
    f.decision("used allow", 10, l);
    f.decision("dead allow", 200, l);         // matched, but long before the window: still unused
    const usage = { days: 90, matchedReasons: new Set(["used allow"]), coveredDays: 120 };
    const dry = prunePolicyFile({ home: f.home, usage });
    assert.deepEqual(dry.unusedRules?.map((u) => [u.reason, u.removable]), [["dead allow", true], ["dead deny", false], ["dead ask", false]]);
    assert.equal(dry.unusedUnknown, 1);
    assert.equal(dry.total, 1);
    const wide = prunePolicyFile({ home: f.home, usage: { ...usage, includeRestrictive: true } });
    assert.equal(wide.total, 3);
    assert.notEqual(wide.plan, dry.plan, "the plan covers exactly what would go");
    prunePolicyFile({ home: f.home, usage, apply: true });
    assert.deepEqual(rulesOf(f.policy).map((r) => r.reason), ["used allow", "dead deny", "dead ask", undefined]);
  } finally { l.close(); f.cleanup(); }
});

test("--unused refuses to judge when the ledger holds fewer days of decisions than the window", () => {
  const f = fx([R("allow", "x", "^x$")]);
  try {
    const r = prunePolicyFile({ home: f.home, usage: { days: 90, matchedReasons: new Set(), coveredDays: 12 } });
    assert.deepEqual(r.usageRefused, { coveredDays: 12, days: 90 });
    assert.equal(r.total, 0);
    assert.deepEqual(r.unusedRules, []);
  } finally { f.cleanup(); }
});

test("--expect-plan: a plan from before the file changed is refused and nothing is written", () => {
  const f = fx([R("allow", "a", "^a$"), R("allow", "a", "^a$")]);
  try {
    const dry = prunePolicyFile({ home: f.home, duplicates: true });
    writeFileSync(f.policy, JSON.stringify({ version: 1, default: "allow", rules: [R("allow", "a", "^a$"), R("allow", "a", "^a$"), R("allow", "a", "^a$")] }));
    const before = readFileSync(f.policy, "utf8");
    const r = prunePolicyFile({ home: f.home, duplicates: true, apply: true, expectPlan: dry.plan! });
    assert.ok(r.refused);
    assert.equal(readFileSync(f.policy, "utf8"), before);
  } finally { f.cleanup(); }
});

test("CLI: dry run is the default and prints a plan-locked apply line; --apply of the new modes is the operator's (refused without a terminal)", () => {
  const f = fx([R("allow", "dup", "^a$"), R("allow", "dup", "^a$")]);
  try {
    const before = readFileSync(f.policy, "utf8");
    const dry = run(f.home, "--duplicates");
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /duplicate, rule #2 is identical to rule #1: dup/);
    assert.match(dry.stdout, /Dry run — add --apply/);
    assert.match(dry.stdout, /apply with: opengate policy prune --duplicates --apply --expect-plan [0-9a-f]{12}/);
    const apply = run(f.home, "--duplicates", "--apply");
    assert.equal(apply.status, 2);
    assert.match(apply.stderr, /operator's call/);
    assert.equal(readFileSync(f.policy, "utf8"), before);
    assert.deepEqual(readdirSync(f.home).filter((n) => n.includes(".bak-")), []);
    // --unused on a home with no ledger history: refused to judge, still a dry run
    const un = run(f.home, "--unused", "--days", "30");
    assert.equal(un.status, 0, un.stderr);
    assert.match(un.stdout, /holds only 0 day\(s\) of gate decisions/);
    assert.equal(run(f.home, "--days", "30").status, 2);
    assert.equal(run(f.home, "--unused", "--days", "0").status, 2);
    mkdirSync(join(f.home, "x"));
  } finally { f.cleanup(); }
});

test("CLI --unused reads the real ledger: the rule a decision named recently is kept, the silent allow is listed, a restrictive one is flagged kept", () => {
  const f = fx([R("allow", "used allow", "^a$"), R("allow", "dead allow", "^b$"), R("deny", "dead deny", "^c$")]);
  const l = new Ledger(join(f.home, "ledger.db"));
  try {
    f.decision(null, 120, l);
    f.decision("used allow", 5, l);
    l.close();
    const r = run(f.home, "--unused", "--days", "90");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /unused 90d, rule #2 \(allow\): dead allow$/m);
    assert.match(r.stdout, /unused 90d, rule #3 \(deny\): dead deny .*kept: removing a deny rule would loosen the gate/);
    assert.doesNotMatch(r.stdout, /used allow/);
    assert.match(r.stdout, /Would remove 1 rule\(s\)/);
    assert.match(r.stdout, /prune --unused --days 90 --apply --expect-plan/);
  } finally { try { l.close(); } catch { /* closed */ } f.cleanup(); }
});
