/**
 * Portability of the built-in rule regexes. engines says node >=22.13, but V8 in Node 22 rejects a
 * regex that declares the same named group twice, even in different alternatives (that arrived in
 * V8 12.5 / Node 23). compile() swallows the SyntaxError, so on Node 22 a rule would be silently
 * skipped and protect nothing (found by the clean-container install matrix: doctor "policy rules
 * compile"). This runs on any Node, so it must not depend on the host's V8: it checks the TEXT.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_RULE_LIST } from "./policy.ts";

/** Names of `(?<name>` groups (not lookbehinds `(?<=` / `(?<!`), ignoring escaped parens. */
function groupNames(pattern: string): string[] {
  const names: string[] = [];
  for (const m of pattern.matchAll(/(?<!\\)(?:\\\\)*\(\?<([A-Za-z_$][\w$]*)>/g)) names.push(m[1]!);
  return names;
}

test("groupNames: sees named groups, not lookbehinds or escaped parens", () => {
  assert.deepEqual(groupNames(String.raw`(?<a>x)(?<!y)(?<=z)\(?<b>q(?<c>w)`), ["a", "c"]);
});

test("built-in rules: no regex declares a named group twice (Node 22 cannot compile that)", () => {
  const bad: string[] = [];
  for (const rule of BUILTIN_RULE_LIST) {
    for (const table of [rule.argMatches, rule.fileMatches]) {
      for (const [field, pattern] of Object.entries(table ?? {})) {
        const names = groupNames(pattern);
        const dupes = names.filter((n, i) => names.indexOf(n) !== i);
        if (dupes.length) bad.push(`${rule.tool}.${field}: ${[...new Set(dupes)].join(",")}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test("built-in rules: every pattern compiles on this Node", () => {
  const bad: string[] = [];
  for (const rule of BUILTIN_RULE_LIST) {
    for (const table of [rule.argMatches, rule.fileMatches]) {
      for (const [field, p] of Object.entries(table ?? {})) {
        try { new RegExp(p.startsWith("(?i)") ? p.slice(4) : p, p.startsWith("(?i)") ? "i" : ""); }
        catch (e) { bad.push(`${rule.tool}.${field}: ${(e as Error).message}`); }
      }
    }
  }
  assert.deepEqual(bad, []);
});
