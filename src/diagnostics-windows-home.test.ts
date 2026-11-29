/**
 * S-022 (the part testable without Windows): the account name must not leak through a path in the
 * diagnostics file, which exists to be attached to a support request. Measured 15.10: the scrubber folded
 * the home only in its exact spelling — `c:\users\alice\…`, `c:/users/alice/…` and `C:\USERS\ALICE\…` (a
 * lower-case drive letter is what git and several tools print) kept the account name. Windows paths are
 * case-insensitive and take either separator; the fold now is too. And fail-closed: a user directory that
 * is not this home (another account, a path copied from elsewhere) loses its name as well.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubber } from "./diagnostics.ts";

test("a Windows home is folded in any case and with either separator", () => {
  const s = scrubber("C:\\Users\\Alice");
  for (const p of [
    "C:\\Users\\Alice\\.claude\\skills\\x",
    "c:\\users\\alice\\.claude\\skills\\x",
    "C:/Users/Alice/.opengate",
    "c:/users/alice/.opengate",
    "C:\\USERS\\ALICE\\x",
    "see c:\\Users\\Alice\\proj for details",
  ]) {
    const out = s(p);
    assert.doesNotMatch(out, /alice/i, `${p} -> ${out}`);
    assert.match(out, /~/, `${p} -> ${out}`);
  }
});

test("any other account's user directory loses its name too (fail-closed)", () => {
  const s = scrubber("/Users/user");
  for (const [p, name] of [
    ["D:\\Users\\Someone\\proj\\a.ts", "Someone"],
    ["/Users/alice/work/repo", "alice"],
    ["/home/bob/.config/x", "bob"],
    ["c:/users/carol/AppData", "carol"],
  ] as const) {
    const out = s(p);
    assert.ok(!out.includes(name), `${p} -> ${out}`);
    assert.match(out, /<user>/, `${p} -> ${out}`);
  }
  assert.equal(s("/Users/user/opengate"), "~/opengate", "the own home still folds to ~");
});

test("a POSIX home keeps folding exactly as before", () => {
  const s = scrubber("/home/alice");
  assert.equal(s("/home/alice/.opengate/policy.json"), "~/.opengate/policy.json");
  assert.equal(s("no path here"), "no path here");
});
