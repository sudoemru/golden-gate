import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  CedarError, cedarHomePath, cedarProjectPath, compileCedar, globToRegex,
  mergeCedarIntoPolicy, policyCompileTargets, runPolicyCompile,
} from "./cedar.ts";
import { decideLayered, type Policy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

// ── one translation case per construct ────────────────────────────────────

test("forbid with an unconstrained principal becomes an unconditional deny", () => {
  const { rules, warnings } = compileCedar(`forbid (principal, action == Action::"Bash", resource);`);
  assert.equal(warnings.length, 0);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0], { tool: "Bash", action: "deny", reason: 'forbid Action::"Bash" (Cedar, line 1)', source: "cedar" });
});

test("principal == Agent::\"<name>\" becomes Rule.agent", () => {
  const { rules } = compileCedar(`forbid (principal == Agent::"codex", action == Action::"Bash", resource);`);
  assert.equal(rules[0]!.agent, "codex");
  assert.match(rules[0]!.reason!, /Agent::"codex"/);
});

test("`like` becomes an escaped, anchored regex under argMatches", () => {
  const { rules } = compileCedar(`forbid (principal, action == Action::"Write", resource) when { context.file_path like "*.env*" };`);
  assert.equal(rules.length, 1);
  const re = new RegExp(rules[0]!.argMatches!.file_path!);
  assert.ok(re.test("/repo/.env"));
  assert.ok(!re.test("/repo/README.md"));
});

test("`==` becomes an exact, escaped match", () => {
  const { rules } = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { context.command == "rm -rf /" };`);
  const re = new RegExp(rules[0]!.argMatches!.command!);
  assert.ok(re.test("rm -rf /"));
  assert.ok(!re.test("rm -rf /tmp"));
});

test("a counter comparison becomes Rule.when, > and >=", () => {
  const gt = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { context.calls_today > 50 };`).rules[0]!;
  assert.deepEqual(gt.when, { calls_today: ">50" });
  const gte = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { context.calls_this_session >= 10 };`).rules[0]!;
  assert.deepEqual(gte.when, { calls_this_session: ">=10" });
});

test("&& combines into one Rule (both conditions must hold)", () => {
  const { rules } = compileCedar(
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" && context.calls_today > 5 };`,
  );
  assert.equal(rules.length, 1);
  assert.ok(new RegExp(rules[0]!.argMatches!.command!).test("rm -rf x"));
  assert.deepEqual(rules[0]!.when, { calls_today: ">5" });
});

test("|| splits into one Rule per disjunct — first-match-wins treats either as a hit", () => {
  const { rules } = compileCedar(
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" || context.command like "*dd*" };`,
  );
  assert.equal(rules.length, 2);
  assert.ok(rules.some((r) => new RegExp(r.argMatches!.command!).test("rm -rf x") && !new RegExp(r.argMatches!.command!).test("dd if=x")));
  assert.ok(rules.some((r) => new RegExp(r.argMatches!.command!).test("dd if=x") && !new RegExp(r.argMatches!.command!).test("rm -rf x")));
});

test("! negates a like/== leaf via a single lookahead regex", () => {
  const { rules } = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { ! (context.command like "*safe*") };`);
  const re = new RegExp(rules[0]!.argMatches!.command!);
  assert.ok(re.test("rm -rf /"), "does not contain 'safe': the negated glob should match");
  assert.ok(!re.test("this is safe"), "contains 'safe': the negated glob should not match");
});

test("! on a counter comparison is rejected — Rule.when has no less-than", () => {
  assert.throws(
    () => compileCedar(`forbid (principal, action == Action::"Bash", resource) when { ! (context.calls_today > 5) };`),
    (err: unknown) => err instanceof CedarError && /cannot negate a counter/.test(err.message),
  );
});

test("parentheses group sub-expressions, changing precedence", () => {
  const withoutParens = compileCedar(
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*a*" || context.command like "*b*" && context.calls_today > 1 };`,
  );
  // && binds tighter than ||: this is (a) || (b && calls_today>1) — two disjuncts.
  assert.equal(withoutParens.rules.length, 2);
  const withParens = compileCedar(
    `forbid (principal, action == Action::"Bash", resource) when { (context.command like "*a*" || context.command like "*b*") && context.calls_today > 1 };`,
  );
  // Now it is (a || b) && calls_today>1 — still two disjuncts, but EACH one now carries the counter.
  assert.equal(withParens.rules.length, 2);
  assert.ok(withParens.rules.every((r) => r.when?.calls_today === ">1"));
});

test("unless negates its whole clause and ANDs it with when", () => {
  const { rules } = compileCedar(
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" } unless { context.command like "*--dry-run*" };`,
  );
  assert.equal(rules.length, 1);
  const re = new RegExp(rules[0]!.argMatches!.command!);
  assert.ok(re.test("rm -rf x"));
  assert.ok(!re.test("rm -rf x --dry-run"), "unless should exempt the dry-run form");
});

test("multiple policy statements in one file each produce their own rules", () => {
  const { rules } = compileCedar([
    `forbid (principal, action == Action::"Bash", resource);`,
    `forbid (principal, action == Action::"Write", resource) when { context.file_path like "*.env*" };`,
  ].join("\n"));
  assert.equal(rules.length, 2);
  assert.equal(rules[0]!.tool, "Bash");
  assert.equal(rules[1]!.tool, "Write");
});

// ── syntax errors carry a line and column ─────────────────────────────────

test("a syntax error reports the line and column where the grammar broke", () => {
  const source = `forbid (principal, action == Action::"Bash", resource);\nforbid (principal, act == Action::"Write", resource);`;
  assert.throws(
    () => compileCedar(source),
    (err: unknown) => {
      assert.ok(err instanceof CedarError);
      assert.equal(err.line, 2);
      assert.equal(err.column, 20);
      return true;
    },
  );
});

test("anything outside the fixed subset is a syntax error, not a guess", () => {
  for (const bad of [
    `allow (principal, action == Action::"Bash", resource);`, // wrong keyword
    `forbid (principal, action == Action::"Bash", resource) when { context.command < "x" };`, // no '<' in the subset
    `forbid (principal, action == Action::"Bash", resource)`, // missing ';'
    `forbid (principal, action == Action::"Bash", resource) when { context.command like 5 };`, // like wants a string
  ]) {
    assert.throws(() => compileCedar(bad), CedarError, bad);
  }
});

// ── permit is a warning, never a Rule (ADR-005) ────────────────────────────

test("a bare permit compiles to nothing but a warning", () => {
  const { rules, warnings } = compileCedar(`permit (principal, action == Action::"Bash", resource);`);
  assert.equal(rules.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /ADR-005/);
});

test("permit with a when clause is also a no-op warning, not a conditional allow", () => {
  const { rules, warnings } = compileCedar(
    `permit (principal, action == Action::"Bash", resource) when { context.command like "*ls*" };`,
  );
  assert.equal(rules.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /permit/);
});

// ── '#' comments (P5: packs need a version header and a marker line) ─────

test("a '#' runs to end of line and is otherwise invisible to the grammar", () => {
  const { rules, warnings } = compileCedar(
    [
      "# version: 1",
      "# this whole line is ignored, including odd chars like ; { } \"quotes\"",
      'forbid (principal, action == Action::"Bash", resource); # trailing comment too',
    ].join("\n"),
  );
  assert.equal(warnings.length, 0);
  assert.equal(rules.length, 1);
  assert.equal(rules[0]!.tool, "Bash");
});

// ── glob -> regex escaping ─────────────────────────────────────────────────

test("glob-to-regex escapes '.', '(' and '?' literally, and turns '*' into 'any'", () => {
  const re = new RegExp(globToRegex("a.b(c)?*"));
  assert.ok(re.test("a.b(c)?anything-here"));
  assert.ok(!re.test("aXbYcZ?anything"), "a literal '.' must not match an arbitrary character");
  assert.ok(!re.test("a.b(c)"), "a literal '?' must not make the preceding char optional");
});

// ── layering: a project's Cedar file cannot loosen home's deny ────────────

test("a project Cedar-compiled policy cannot talk a home deny down", () => {
  // Cedar's own `permit` already cannot become a Rule (ADR-005), so this
  // proves the guarantee from the other, structural side: even a Cedar file
  // whose intent was "allow Bash" produces no rule to loosen anything, and
  // decideLayered's home-then-project order still gives home the final word.
  const home: Policy = { version: 1, default: "allow", rules: [{ tool: "Bash", action: "deny", reason: "home says no" }] };
  const { rules, warnings } = compileCedar(`permit (principal, action == Action::"Bash", resource);`);
  assert.equal(rules.length, 0);
  assert.equal(warnings.length, 1);
  const project = mergeCedarIntoPolicy({ version: 1, default: "allow", rules: [] }, rules, "/proj/.opengate/policy.cedar");
  const d = decideLayered(home, project, "Bash", { command: "ls" });
  assert.equal(d.action, "deny");
  assert.equal(d.reason, "home says no");
});

test("a project Cedar `forbid` tightens, and still cannot be talked down by home's allow default", () => {
  const home: Policy = { version: 1, default: "allow", rules: [] };
  const { rules } = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { context.command like "*curl*" };`);
  const project = mergeCedarIntoPolicy({ version: 1, default: "allow", rules: [] }, rules, "/proj/.opengate/policy.cedar");
  assert.equal(decideLayered(home, project, "Bash", { command: "curl https://x" }).action, "deny");
  assert.equal(decideLayered(home, project, "Bash", { command: "ls" }).action, "allow");
});

// ── merge: recompiling replaces only what THIS source produced ────────────

test("mergeCedarIntoPolicy replaces previously compiled rules and keeps hand-written ones", () => {
  const handWritten: Policy["rules"][number] = { tool: "Write", argMatches: { file_path: "\\.env" }, action: "deny", reason: "hand-written" };
  const stalePrevCompile: Policy["rules"][number] = { tool: "Bash", action: "deny", reason: "stale", source: "cedar" };
  const before: Policy = { version: 1, default: "allow", rules: [handWritten, stalePrevCompile] };
  const fresh = compileCedar(`forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" };`).rules;
  const after = mergeCedarIntoPolicy(before, fresh, "/proj/.opengate/policy.cedar");
  assert.equal(after.cedar, "/proj/.opengate/policy.cedar");
  assert.deepEqual(after.rules, [handWritten, ...fresh]);
  assert.ok(!after.rules.some((r) => r.reason === "stale"), "the stale cedar-sourced rule from a previous compile is gone");
});

// ── a realistic ~10-rule file compiles cleanly end to end ──────────────────

test("a realistic ten-rule Cedar file compiles without error", () => {
  const source = [
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm -rf*" };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*mkfs*" };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*dd if=*of=/dev*" };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*curl*" && context.command like "*| sh*" };`,
    `forbid (principal, action == Action::"Write", resource) when { context.file_path like "*.env*" };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*chmod 777*" };`,
    `forbid (principal == Agent::"codex", action == Action::"Bash", resource) when { context.command like "*git push*" };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.calls_today > 200 };`,
    `forbid (principal, action == Action::"Bash", resource) when { context.command like "*sudo*" } unless { context.command like "*sudo -l*" };`,
    `permit (principal, action == Action::"Read", resource);`,
  ].join("\n");
  const { rules, warnings } = compileCedar(source);
  assert.equal(warnings.length, 1, "the permit line is a no-op warning");
  assert.equal(rules.length, 9, "nine forbid statements, one rule each (none of them use ||)");
  assert.ok(rules.every((r) => r.action === "deny"));
});

// ── file paths mirror policy.ts's ─────────────────────────────────────────

test("cedar file paths mirror policyPath's home/project resolution", () => {
  assert.equal(cedarHomePath("/x"), join("/x", "policy.cedar"));
  assert.equal(cedarProjectPath("/proj"), join("/proj", ".opengate", "policy.cedar"));
});

// ── runPolicyCompile: the pure read/compile/write/receipt job ─────────────

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "og-cedar-"));
  const home = join(dir, "home");
  const cwd = join(dir, "project");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return { dir, home, cwd, cleanup: () => rmTree(dir) };
}

test("runPolicyCompile reports 'missing' when neither .cedar file exists", () => {
  const e = tempEnv();
  const results = runPolicyCompile({ home: e.home, cwd: e.cwd });
  assert.ok(results.every((r) => r.status === "missing"));
  e.cleanup();
});

test("runPolicyCompile --check validates without writing anything", () => {
  const e = tempEnv();
  writeFileSync(cedarHomePath(e.home), `forbid (principal, action == Action::"Bash", resource);`);
  const results = runPolicyCompile({ home: e.home, cwd: e.cwd, check: true });
  const home = results.find((r) => r.target.scope === "home")!;
  assert.equal(home.status, "checked");
  assert.equal((home as { ruleCount: number }).ruleCount, 1);
  assert.ok(!existsSync(join(e.home, "policy.json")), "check must not write policy.json");
  e.cleanup();
});

test("runPolicyCompile writes the compiled rules into policy.json with a cedar reference", () => {
  const e = tempEnv();
  writeFileSync(cedarHomePath(e.home), `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" };`);
  const appended: unknown[] = [];
  const results = runPolicyCompile({ home: e.home, cwd: e.cwd, ledger: { append: (ev) => appended.push(ev) } });
  const home = results.find((r) => r.target.scope === "home")!;
  assert.equal(home.status, "compiled");
  const written = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(written.cedar, cedarHomePath(e.home));
  assert.equal(written.rules.length, 1);
  assert.equal(written.rules[0].source, "cedar");
  assert.equal(appended.length, 1);
  assert.equal((appended[0] as { eventType: string }).eventType, "PolicyCompiled");
  e.cleanup();
});

test("runPolicyCompile surfaces a syntax error with its line/column and writes nothing", () => {
  const e = tempEnv();
  mkdirSync(join(e.cwd, ".opengate"), { recursive: true });
  writeFileSync(cedarProjectPath(e.cwd), `forbid (principal, act == Action::"Bash", resource);`);
  const results = runPolicyCompile({ home: e.home, cwd: e.cwd });
  const project = results.find((r) => r.target.scope === "project")!;
  assert.equal(project.status, "error");
  assert.equal((project as { error: { line: number } }).error.line, 1);
  assert.ok(!existsSync(join(e.cwd, ".opengate", "policy.json")));
  e.cleanup();
});

test("recompiling replaces the rules this cedar file previously produced, keeps hand-written ones, in place", () => {
  const e = tempEnv();
  mkdirSync(join(e.home), { recursive: true });
  writeFileSync(join(e.home, "policy.json"), JSON.stringify({
    version: 1, default: "allow",
    rules: [{ tool: "Write", argMatches: { file_path: "\\.env" }, action: "deny", reason: "hand-written" }],
  }));
  writeFileSync(cedarHomePath(e.home), `forbid (principal, action == Action::"Bash", resource) when { context.command like "*a*" };`);
  runPolicyCompile({ home: e.home, cwd: e.cwd });
  writeFileSync(cedarHomePath(e.home), `forbid (principal, action == Action::"Bash", resource) when { context.command like "*b*" };`);
  runPolicyCompile({ home: e.home, cwd: e.cwd });
  const written = JSON.parse(readFileSync(join(e.home, "policy.json"), "utf8"));
  assert.equal(written.rules.length, 2, "hand-written + the ONE current cedar rule, not two stale copies");
  assert.equal(written.rules[0].reason, "hand-written");
  assert.match(written.rules[1].argMatches.command, /b/);
  e.cleanup();
});

test("policyCompileTargets names both the home and project cedar/policy.json paths", () => {
  const targets = policyCompileTargets({ home: "/h", cwd: "/p" });
  assert.deepEqual(targets.map((t) => t.scope), ["home", "project"]);
  assert.equal(targets[0]!.cedarPath, join("/h", "policy.cedar"));
  assert.equal(targets[1]!.cedarPath, join("/p", ".opengate", "policy.cedar"));
});

// ── CLI: `opengate policy compile [--check]` ──────────────────────────────

test("CLI: policy compile --check exits 1 on a syntax error and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cedar-cli-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "policy.cedar"), `forbid (principal, act == Action::"Bash", resource);`);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home },
    encoding: "utf8",
  });
  const out = run("policy", "compile", "--check");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /policy\.cedar:1:\d+/);
  assert.ok(!existsSync(join(home, "policy.json")));
  rmTree(dir);
});

test("CLI: policy compile writes policy.json, records a receipt, and 'policy' shows the cedar reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-cedar-cli-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "policy.cedar"), `forbid (principal, action == Action::"Bash", resource) when { context.command like "*rm*" };`);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, OPENGATE_HOME: home },
    encoding: "utf8",
  });
  const compiled = run("policy", "compile");
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.match(compiled.stdout, /Compiled 1 rule\(s\)/);
  const shown = run("policy");
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /\[cedar: /);
  assert.match(shown.stdout, /\[cedar\]/, "the compiled rule itself is marked, in the rule listing");
  rmTree(dir);
});

