/**
 * MEDIUM-1 of the #22 re-review: a function's "$@" was filled with the argv through String.replace's
 * replacement-pattern semantics (`$'` = "the text after the match", `$&`, `` $` ``, `$$`), kept so the #99 change
 * would not move a decision. In a shell `$'…'` is ANSI-C quoting. So an ANSI-C program name forwarded through
 * a function was pasted as mangled text and never resolved. Measured 15.10: `f(){ "$@"; }; f $'\x72\x6d' -rf ~/`
 * was ALLOW (ask without the function), and a raw device write spelled the same way was ALLOW (deny without it).
 * The argv is now pasted as the text it is.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { resolveHiddenCommands } from "./shell-resolve.ts";

const v = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const ansiRm = "$'\\x72\\x6d'";
const ansiDd = "$'\\x64\\x64'";
const dev = " if=/dev/zero of=/dev/" + "disk0";

test("an ANSI-C program name forwarded through a function is judged like the same name outside it", () => {
  assert.equal(v(`${ansiRm} -rf ~/`), "ask");
  assert.equal(v(`f(){ "$@"; }; f ${ansiRm} -rf ~/`), "ask");
  assert.equal(v(`f(){ $@; }; f ${ansiRm} -rf ~/`), "ask");
  assert.equal(v(`${ansiDd}${dev}`), "deny");
  assert.equal(v(`f(){ "$@"; }; f ${ansiDd}${dev}`), "deny");
});

test("ordinary functions that pass $-text through are unchanged", () => {
  assert.equal(v(`f(){ echo "$@"; }; f "price $5"`), "allow");
  assert.equal(v(`f(){ printf '%s\\n' "$@"; }; f $'line1\\nline2'`), "allow");
  assert.equal(v(`f(){ "$@"; }; f ls -la`), "allow");
});

test("a $' in the argv is text, not a pattern: no copy of the body is pasted, and it stays fast", () => {
  const cmd = `q(){ echo ${Array(400).fill("$@").join(" ")} ${"x".repeat(2000)}; }; q ${Array(400).fill("$'").join(" ")}`;
  const t0 = performance.now();
  resolveHiddenCommands(cmd);
  assert.ok(performance.now() - t0 < 2000);
});
