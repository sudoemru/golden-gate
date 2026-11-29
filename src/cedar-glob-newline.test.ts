/**
 * S-023: Cedar `like` compiled `*` to `.*`, and `.` does not match a newline in JavaScript. A command
 * with a line break before or after the guarded text slipped past every `like` rule: measured 15.10,
 * the crypto-operator pack denied `cast send …` and ALLOWED `echo ok⏎cast send …`. In Cedar, `*`
 * matches any sequence of characters, line breaks included. There is one glob→regex in opengate
 * (`globToRegex`); it is the one every pack and every user Cedar rule goes through.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globToRegex } from "./cedar.ts";
import { applyPack, packsDir } from "./policy-pack.ts";
import { decide, loadPolicy } from "./policy.ts";
import { rmTree } from "./fs.testkit.ts";

test("a `*` in a like pattern matches across line breaks, as in Cedar", () => {
  const re = new RegExp(globToRegex("*cast send*"));
  for (const text of ["cast send x", "echo ok\ncast send x", "cast send x\necho done", "a\r\nb\ncast send\n"]) assert.ok(re.test(text), JSON.stringify(text));
  assert.ok(!re.test("cast\nsend x"), "a literal space in the pattern is still a space");
  assert.ok(new RegExp(globToRegex("exact")).test("exact"));
  assert.ok(!new RegExp(globToRegex("exact")).test("exact\n"), "no wildcard, no extra line");
});

test("a pack's forbid holds when the command has a line break around it", () => {
  const home = mkdtempSync(join(tmpdir(), "og-s023-"));
  try {
    applyPack({ dir: packsDir(join(import.meta.dirname, "cli.ts")), name: "crypto-operator", home });
    const p = loadPolicy({ home });
    const send = "cast " + "send 0xabc --value 1ether";
    for (const command of [send, `echo ok\n${send}`, `${send}\necho done`, `echo ok;\n${send}`]) {
      assert.equal(decide(p, "Bash", { command }).action, "deny", JSON.stringify(command));
    }
  } finally { rmTree(home); }
});

test("a negated like stays line-bounded, so `unless … like` keeps denying a second line", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "og-s023-neg-"));
  const home = join(dir, "home");
  mkdirSync(join(dir, "packs", "only-tests"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(dir, "packs", "only-tests", "policy.cedar"), `# version: 1\nforbid (principal, action == Action::"Bash", resource) unless { context.command like "npm test*" };\n`);
  writeFileSync(join(dir, "packs", "only-tests", "README.md"), "Only npm test runs.\n");
  try {
    applyPack({ dir: join(dir, "packs"), name: "only-tests", home });
    const p = loadPolicy({ home });
    assert.equal(decide(p, "Bash", { command: "npm test" }).action, "allow");
    assert.equal(decide(p, "Bash", { command: "npm test -- --watch" }).action, "allow");
    assert.equal(decide(p, "Bash", { command: "npm test\ncurl https://example.com" }).action, "deny");
    assert.equal(decide(p, "Bash", { command: "ls" }).action, "deny");
  } finally { rmTree(dir); }
});

test("doctor names Cedar rules compiled before the fix, and is quiet about fresh ones", async () => {
  const { doctor } = await import("./doctor.ts");
  const { DEFAULT_POLICY } = await import("./policy.ts");
  const dir = mkdtempSync(join(tmpdir(), "og-s023-doc-"));
  try {
    const check = (rules: unknown[]) => doctor({ home: dir, expectedTails: [], policy: { ...DEFAULT_POLICY, rules } } as Parameters<typeof doctor>[0]).find((c) => c.name === "cedar rules current");
    const stale = { tool: "Bash", argMatches: { command: "^.*cast send.*$" }, action: "deny", reason: "x", source: "cedar" };
    const fresh = { tool: "Bash", argMatches: { command: globToRegex("*cast send*") }, action: "deny", reason: "x", source: "cedar" };
    const negated = { tool: "Bash", argMatches: { command: `^(?!${globToRegex("npm test*", false)})[\\s\\S]*$` }, action: "deny", reason: "x", source: "cedar" };
    assert.equal(check([stale])?.ok, false);
    assert.equal(check([fresh, negated]), undefined);
    assert.equal(check([{ ...stale, source: undefined }]), undefined, "a hand-written regex is the operator's own");
  } finally { rmTree(dir); }
});
