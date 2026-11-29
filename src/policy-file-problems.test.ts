/**
 * S-020: an invalid policy file must not fall back silently. Measured 15.10 before the fix: a broken
 * JSON file, an invalid `default` or a non-array `rules` made the gate ignore the WHOLE file (the
 * operator's deny on `curl` was gone, curl allowed) while doctor said "ok"; a rule with
 * `"action": "block"` reached Claude Code as `permissionDecision: "block"`; a typo'd key (`rulez`)
 * was ignored without a word.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide, parsePolicyText, policyFileProblems } from "./policy.ts";
import { buildOutput } from "./gate-io.ts";

const denyCurl = { tool: "Bash", argMatches: { command: "^curl " }, action: "deny", reason: "no curl" };
const file = (o: unknown) => JSON.stringify(o);

test("a rule with an action the gate does not know is read as deny, and says so", () => {
  const p = parsePolicyText(file({ version: 1, default: "allow", rules: [{ ...denyCurl, action: "block" }] }))!;
  const d = decide(p, "Bash", { command: "curl https://example.com" });
  assert.equal(d.action, "deny");
  assert.match(d.reason, /invalid action "block"/);
});

test("the wire never carries a decision outside allow/ask/deny", () => {
  const out = buildOutput("block" as unknown as "deny", "x");
  const j = JSON.parse(out.stdout) as { hookSpecificOutput: { permissionDecision: string } };
  assert.equal(j.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(out.exitCode, 2);
});

test("every way a file is ignored or bent is named", () => {
  const named = (text: string) => policyFileProblems(text).join(" | ");
  assert.equal(policyFileProblems(file({ version: 1, default: "allow", rules: [denyCurl] })).length, 0);
  assert.match(named(file({ version: 1, default: "allow", rules: [denyCurl] }).slice(0, -1)), /not valid JSON.*whole file is ignored/);
  assert.match(named(file({ version: 1, default: "maybe", rules: [denyCurl] })), /"default".*whole file is ignored/);
  assert.match(named(file({ version: 1, default: "allow", rules: { tool: "Bash" } })), /"rules" is not a list.*whole file is ignored/);
  assert.match(named(file({ version: 1, default: "allow", rules: [{ ...denyCurl, action: "block" }] })), /1 rule.*action "block".*read as deny/);
  assert.match(named(file({ version: 1, default: "allow", rules: [], rulez: [denyCurl] })), /"rulez".*did you mean "rules"/);
  assert.match(named(file({ version: 2, default: "allow", rules: [] })), /"version" 2/);
  // Keys read by other modules, and keys far from every known one, are not flagged.
  assert.equal(policyFileProblems(file({ version: 1, default: "allow", rules: [], routing: {}, triage: {}, myNotes: "x" })).length, 0);
});

test("the built-in default policy has no problems to report", () => {
  assert.equal(policyFileProblems(JSON.stringify(DEFAULT_POLICY)).length, 0);
});

test("doctor says a policy file the gate ignores is not healthy, and stays quiet about a good one", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { doctor } = await import("./doctor.ts");
  const { rmTree } = await import("./fs.testkit.ts");
  const dir = mkdtempSync(join(tmpdir(), "og-s020-doc-"));
  try {
    const path = join(dir, "policy.json");
    const check = () => doctor({ home: dir, expectedTails: [], policy: DEFAULT_POLICY, policyFile: path } as Parameters<typeof doctor>[0]).find((c) => c.name === "policy file readable");
    writeFileSync(path, file({ version: 1, default: "allow", rules: [denyCurl] }).slice(0, -1));
    const bad = check();
    assert.equal(bad?.ok, false);
    assert.match(bad!.detail, /not valid JSON/);
    writeFileSync(path, file({ version: 1, default: "allow", rules: [denyCurl] }));
    assert.equal(check(), undefined);
  } finally { rmTree(dir); }
});
