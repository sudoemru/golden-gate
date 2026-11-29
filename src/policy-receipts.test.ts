/**
 * Backlog #80: every policy file change is a receipt — user policy, project policy, allowHosts,
 * timed rules, prune --apply — found at gate load by hash, so an out-of-band edit is caught too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { observePolicy, policyDiff } from "./policy-timeline.ts";
import { rmTree } from "./fs.testkit.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const denyRm = { tool: "Bash", argMatches: { command: "^rm -r" }, action: "deny", reason: "no recursive delete" };
const allowCurl = { tool: "Bash", argMatches: { command: "^curl " }, action: "allow", reason: "fetching is fine" };

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "og-prc-"));
  const project = mkdtempSync(join(tmpdir(), "og-prc-proj-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  const userFile = join(home, "policy.json");
  const projFile = join(project, ".opengate", "policy.json");
  let tick = Date.parse("2026-11-02T10:00:00Z") / 1000;
  const put = (file: string, value: unknown): string => {
    mkdirSync(join(file, ".."), { recursive: true });
    const text = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(file, text);
    tick += 60;
    utimesSync(file, tick, tick);
    return text;
  };
  const receipts = () => ledger.ofTypeAfter("PolicyChanged", 0).map((e) => ({ id: e.id, ...(JSON.parse(e.payload ?? "{}") as Record<string, unknown>) }));
  return { home, project, ledger, userFile, projFile, put, receipts, cleanup: () => { ledger.close(); rmTree(home); rmTree(project); } };
}

test("receipt carries path, full before/after sha256, redacted diff_summary, actor and via", () => {
  const f = fixture();
  try {
    const t1 = f.put(f.userFile, { default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    const t2 = f.put(f.userFile, { default: "allow", rules: [denyRm, allowCurl] });
    observePolicy(f.ledger, f.home);
    const [first, second] = f.receipts();
    assert.equal(first!.path, f.userFile);
    assert.equal(first!.before_sha256, null);
    assert.equal(first!.after_sha256, sha(t1));
    assert.equal(second!.before_sha256, sha(t1));
    assert.equal(second!.after_sha256, sha(t2));
    assert.equal(typeof second!.diff_summary, "string");
    assert.match(String(second!.diff_summary), /allow rule added/);
    assert.equal(second!.via, "out-of-band"); // nobody announced the write: found by hash at gate load
    assert.equal(second!.actor, "unknown");
    assert.equal(second!.scope, "user");
  } finally { f.cleanup(); }
});

test("a writer that announces itself is named (via, actor)", () => {
  const f = fixture();
  try {
    f.put(f.userFile, { default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    f.put(f.userFile, { default: "allow", rules: [] });
    observePolicy(f.ledger, f.home, Date.now(), { via: "cli:policy prune --apply", actor: "operator" });
    const r = f.receipts().at(-1)!;
    assert.equal(r.via, "cli:policy prune --apply");
    assert.equal(r.actor, "operator");
  } finally { f.cleanup(); }
});

test("the project policy is watched too, with its own path and scope", () => {
  const f = fixture();
  try {
    f.put(f.projFile, { default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home, Date.now(), { projectDir: f.project });
    f.put(f.projFile, { default: "allow", rules: [denyRm, { ...denyRm, argMatches: { command: "^git push" }, reason: "no push" }] });
    observePolicy(f.ledger, f.home, Date.now(), { projectDir: f.project });
    const rs = f.receipts().filter((r) => r.path === f.projFile);
    assert.equal(rs.length, 2);
    assert.equal(rs[1]!.scope, "project");
    assert.equal(rs[1]!.before_sha256, rs[0]!.after_sha256);
    assert.match(String(rs[1]!.diff_summary), /rule added/);
  } finally { f.cleanup(); }
});

test("an allowHosts change is named, and an added host is a loosening", () => {
  const f = fixture();
  try {
    f.put(f.userFile, { default: "allow", rules: [], allowHosts: ["registry.npmjs.org"] });
    observePolicy(f.ledger, f.home);
    f.put(f.userFile, { default: "allow", rules: [], allowHosts: ["registry.npmjs.org", "evil.example.net"] });
    observePolicy(f.ledger, f.home);
    const r = f.receipts().at(-1)!;
    assert.match(String(r.diff_summary), /allowHosts \+1/);
    assert.ok((r.loosened as string[]).some((s) => s.includes("allowHosts")), JSON.stringify(r));
    f.put(f.userFile, { default: "allow", rules: [], allowHosts: [] });
    observePolicy(f.ledger, f.home);
    const last = f.receipts().at(-1)!;
    assert.ok((last.tightened as string[]).some((s) => s.includes("allowHosts")), JSON.stringify(last));
  } finally { f.cleanup(); }
});

test("a timed allow added by hand is a receipt (timed rules are part of the file)", () => {
  const f = fixture();
  try {
    f.put(f.userFile, { default: "allow", rules: [] });
    observePolicy(f.ledger, f.home);
    f.put(f.userFile, { default: "allow", rules: [], timedAllows: [{ tool: "Bash", argMatches: { command: "^make$" }, action: "allow", reason: "t", expires: "2099-01-01T00:00:00Z" }] });
    observePolicy(f.ledger, f.home);
    assert.match(String(f.receipts().at(-1)!.diff_summary), /timed allow/);
  } finally { f.cleanup(); }
});

test("diff_summary is redacted: a key in a rule's reason never reaches the ledger", () => {
  const f = fixture();
  try {
    const key = "AKIAABCDEFGHIJKLMNOP";
    f.put(f.userFile, { default: "allow", rules: [{ ...denyRm, reason: `token ${key}` }] });
    observePolicy(f.ledger, f.home);
    f.put(f.userFile, { default: "allow", rules: [{ ...denyRm, action: "allow", reason: `token ${key}` }] });
    observePolicy(f.ledger, f.home);
    const raw = JSON.stringify(f.receipts());
    assert.ok(!raw.includes(key), raw);
    assert.match(String(f.receipts().at(-1)!.diff_summary), /loosened/);
  } finally { f.cleanup(); }
});

test("losing the seen-cache does not forge a baseline: the last receipt is the reference", () => {
  const f = fixture();
  try {
    f.put(f.userFile, { default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    rmSync(join(f.home, "policy-seen.json"));
    observePolicy(f.ledger, f.home); // unchanged file: no new receipt
    assert.equal(f.receipts().length, 1);
    rmSync(join(f.home, "policy-seen.json"));
    f.put(f.userFile, { default: "allow", rules: [denyRm, allowCurl] });
    observePolicy(f.ledger, f.home);
    const rs = f.receipts();
    assert.equal(rs.length, 2);
    assert.equal(rs[1]!.before_sha256, rs[0]!.after_sha256);
    assert.notEqual(rs[1]!.first, true);
    assert.match(String(rs[1]!.diff_summary), /allow rule added/);
  } finally { f.cleanup(); }
});

test("policyDiff --since: lists the receipts after an id and the net change per file", () => {
  const f = fixture();
  try {
    f.put(f.userFile, { default: "allow", rules: [denyRm] });
    observePolicy(f.ledger, f.home);
    const base = f.receipts()[0]!.id;
    f.put(f.userFile, { default: "allow", rules: [denyRm, allowCurl] });
    observePolicy(f.ledger, f.home);
    f.put(f.userFile, { default: "ask", rules: [denyRm, allowCurl] });
    observePolicy(f.ledger, f.home);
    const out = policyDiff(f.ledger, f.home, base);
    assert.match(out, /2 change\(s\) since #/);
    assert.match(out, /allow rule added/);
    assert.match(out, /net/i);
    assert.match(policyDiff(f.ledger, f.home, 10 ** 9), /No policy changes after #/);
  } finally { f.cleanup(); }
});

test("CLI: `policy prune --apply` leaves a receipt that names its verb, `policy diff --since` reads it", () => {
  const f = fixture();
  try {
    const cli = join(import.meta.dirname, "cli.ts");
    const env: Record<string, string | undefined> = { ...process.env, HOME: f.home, OPENGATE_HOME: f.home, OPENGATE_NO_UPDATE_CHECK: "1" };
    for (const k of ["OPENGATE_AGENT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_THREAD_ID"]) delete env[k];
    f.ledger.close();
    f.put(f.userFile, { default: "allow", rules: [denyRm, { tool: "Bash", action: "allow", argMatches: { command: "^x$" }, reason: "x", expires: "2000-01-01T00:00:00Z" }] });
    const run = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { encoding: "utf8", timeout: 60_000, env, cwd: f.project });
    const plan = run("policy", "prune", "--expired");
    const m = /plan (\S+)/.exec(plan.stdout);
    assert.ok(m, plan.stdout + plan.stderr);
    const apply = run("policy", "prune", "--expired", "--apply", "--expect-plan", m![1]!);
    assert.equal(apply.status, 0, apply.stderr);
    const diff = run("policy", "diff", "--since", "0");
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /policy prune/);
    assert.match(diff.stdout, /change\(s\) since #0/);
  } finally { rmTree(f.home); rmTree(f.project); }
});
