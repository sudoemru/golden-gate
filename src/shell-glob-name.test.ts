/**
 * S-015: the command word spelled through the shell's own expansion. The resolver already undoes
 * quotes, `$'…'`, backslashes, paths and wrappers; it took the command word's glob and brace forms
 * at face value. `/bin/r? -rf ~/` runs whatever matches on disk (`/bin/rm`), `{rm,x} -rf ~/` runs
 * `rm x -rf ~/`, `[r]m` runs `rm` when the directory holds a file of that name — all allowed.
 * What they run depends on the filesystem, so the command is unresolvable: ask.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DYNAMIC_MARKER, resolveHiddenCommands } from "./shell-resolve.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const r = "r" + "m";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;

test("a glob or brace expansion in the command word asks", () => {
  for (const command of [
    `/bin/r? -rf ~/`,
    `/bin/r* -rf ~/`,
    `[r]m -rf ~/`,
    `{${r},x} -rf ~/`,
    `{${r}..${r}} -rf ~/`,
    `sudo /bin/r? -rf ~/`,
    `cd /tmp && /bin/r? -rf ~/`,
  ]) {
    assert.equal(verdict(command), "ask", command);
    assert.ok(resolveHiddenCommands(command).some((l) => l.startsWith(DYNAMIC_MARKER)), command);
  }
});

test("test brackets, command groups, quoted and argument expansions stay as they were", () => {
  for (const command of [
    `[ -f x ] && echo ok`,
    `[[ -n "$HOME" ]] && echo ok`,
    `{ echo a; echo b; }`,
    `ls *.txt`,
    `echo {a,b}`,
    `cp notes.md{,.bak}`,
    `./build.sh --flag`,
    `'r?' x`,
    `"{a,b}" x`,
    `echo "\${HOME}"`,
  ]) {
    assert.equal(verdict(command), "allow", command);
    assert.ok(!resolveHiddenCommands(command).some((l) => l.startsWith(DYNAMIC_MARKER)), command);
  }
});

test("the command-word scan stays linear on 200 KB of brackets and braces", async () => {
  const { assertScales, timed } = await import("./scaling.testkit.ts");
  for (const unit of ["{", "[", "{,", "$'{", "\"{"]) {
    const make = (n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n) + " x";
    assertScales(JSON.stringify(unit), 200_000, (n) => timed(() => resolveHiddenCommands(make(n))));
  }
});
