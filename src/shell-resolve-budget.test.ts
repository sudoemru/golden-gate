/**
 * The resolver's scanning work is bounded (#98/#99): every scan is linear, but restarting one at each of n
 * positions was quadratic and ran past the harness timeout (fail-OPEN). Past the budget, or on any throw, the
 * command is unresolvable and asks.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DYNAMIC_MARKER, resolveHiddenCommands } from "./shell-resolve.ts";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { assertScales, timed } from "./scaling.testkit.ts";

const N = 200_000;
const rep = (t: string, n = N) => t.repeat(Math.ceil(n / t.length)).slice(0, n);

// Measured before the bound: `(` 1.8 s and `sudo ` 0.5 s at 32 KB, growing ~4× per doubling.
// Fast means linear: under 2 s outright, else at most 3× the half-size input (scaling.testkit.ts).
for (const t of ["(", "((x", "sudo ", "env ", "xargs ", "<<EOF\n", '"$(']) {
  test(`resolver stays fast on 200 KB of ${JSON.stringify(t)}`, () => {
    assertScales(JSON.stringify(t), N, (n) => timed(() => resolveHiddenCommands(rep(t, n))));
  });
}

test("a command past the parse budget asks instead of passing silently", () => {
  const cmd = "(".repeat(N);
  assert.deepEqual(resolveHiddenCommands(cmd), [DYNAMIC_MARKER + "parse budget spent"]);
  assert.equal(decide(DEFAULT_POLICY, "Bash", { command: cmd }).action, "ask");
});

test("a resolver throw asks too (was: no lines, so nothing resolved and nothing flagged)", () => {
  const cmd = '"$('.repeat(N / 3);
  const lines = resolveHiddenCommands(cmd);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.startsWith(DYNAMIC_MARKER), lines[0]);
});

// Audit CRITICAL-2 (11.10.2026): expansion was not charged. Six nested functions, k copies of `$@` each, are k⁶
// words from a few hundred bytes — k = 16 took 132 s and k = 18 crashed out of memory on the inline gate path.
const fnchain = (k: number, word = "$@") => {
  const defs: string[] = [];
  for (let i = 1; i <= 6; i++) defs.push(`f${i}(){ ${i < 6 ? `f${i + 1}` : "echo"} ${Array(k).fill(word).join(" ")}; }`);
  return defs.join("; ") + "; f1 a";
};

for (const k of [8, 12, 16, 18, 64]) {
  test(`nested functions with ${k} copies of "$@" each run out of budget at once and ask`, () => {
    for (const word of ["$@", '"$@"']) {
      const cmd = fnchain(k, word);
      // Lines resolved before the share ran out are kept (HIGH-1); the marker is among them.
      assert.ok(resolveHiddenCommands(cmd).includes(DYNAMIC_MARKER + "parse budget spent"));
      assert.equal(decide(DEFAULT_POLICY, "Bash", { command: cmd }).action, "ask");
      // Halving k divides k⁶ by 64: anything but a bounded resolver fails the ratio.
      assertScales(`${word} k=${k}`, k, (n) => timed(() => decide(DEFAULT_POLICY, "Bash", { command: fnchain(n, word) })));
    }
  });
}

test("$' in a function's argv (a replacement pattern when the body is filled in) is charged too", () => {
  // Each `$'` pasted the rest of the body: 4.4 KB ran the resolver out of memory before the charge.
  const cmd = `q(){ echo ${Array(400).fill("$@").join(" ")} ${"x".repeat(2000)}; }; q ${Array(400).fill("$'").join(" ")}`;
  assert.ok(resolveHiddenCommands(cmd).includes(DYNAMIC_MARKER + "parse budget spent"));
});

test("a function, an alias, bash -c inside a function: still resolved under the charged budget", () => {
  const R = "r" + "m";
  assert.ok(resolveHiddenCommands(`f(){ ${R} -rf "$@"; }; f build`).includes(`${R} -rf build`));
  assert.ok(resolveHiddenCommands(`alias x=${R}; x -rf build`).includes(`${R} -rf build`));
  assert.ok(resolveHiddenCommands(`g(){ bash -c "$1"; }; g "${R} -rf build"`).includes(`bash -c '${R} -rf build'`));
  // A small fan-out is still read in full, not given up on.
  assert.ok(!resolveHiddenCommands(fnchain(3)).some((l) => l.includes("parse budget spent")));
});

test("ordinary commands are untouched by the bound", () => {
  assert.deepEqual(resolveHiddenCommands("git status && npm test"), []);
  assert.ok(resolveHiddenCommands("X=rm; $X -rf build").some((l) => /\brm\b/.test(l)));
});

// Audit HIGH-1 (re-review, 12.10.2026): running out of budget threw away every resolved line, so a deny that only
// the resolver can see (a device write hidden in a one-line function) became the marker's approvable ask.
test("a budget burner next to a function-hidden deny leaves the deny a deny", () => {
  const hidden = "w(){ " + ["d", "d"].join("") + " if=/dev/zero of=/dev/disk0; }; w";
  const burner = fnchain(16);
  for (const cmd of [`${hidden}\n${burner}`, `${burner}\n${hidden}`]) {
    assert.equal(decide(DEFAULT_POLICY, "Bash", { command: cmd }).action, "deny", cmd.slice(0, 60));
  }
});

// A call to a big function early in a long script costs more than its fair share of the budget; that is not a
// burner (it fits once the other lines have left theirs over), so it must not ask.
test("a legitimate big function call before many lines is not flagged", () => {
  const filler = Array(2000).fill("true").join("\n");
  const cmd = `g(){ echo ${"x".repeat(20000)} "$@"; }; g a b\n${filler}`;
  assert.ok(!resolveHiddenCommands(cmd).some((l) => l.includes("parse budget spent")));
  assert.equal(decide(DEFAULT_POLICY, "Bash", { command: cmd }).action, "allow");
});
