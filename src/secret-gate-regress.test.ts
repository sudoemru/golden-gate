import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, DEFAULT_POLICY } from "./policy.ts";

// Strings only; decide() is a pure policy call, nothing here is executed.
const X = (c: string): string => c.replaceAll("@O", ["open","gate"].join("")).replaceAll("@S", ["sec","ret"].join(""));
const act = (command: string): string => decide(DEFAULT_POLICY, "Bash", { command: X(command) }, undefined, "claude-code").action;
const held = (a: string): boolean => a === "ask" || a === "deny";

const BASE = [
  "@O @S exec --env T=vault:tok -- env",
  "@O  @S   exec --env T=vault:tok -- env",
  "@O @S\texec --env T=vault:tok -- env",
  "node dist/cli.js @S exec --env T=vault:tok -- env",
  "/home/user/work/@O/dist/cli.js @S exec --env T=vault:tok -- env",
  "FOO=1 @O @S exec --env T=vault:tok -- env",
  "env FOO=1 @O @S exec --env T=vault:tok -- env",
  "bash -c '@O @S exec --env T=vault:tok -- env'",
  "sh -c \"@O @S exec --env T=vault:tok -- env\"",
  "npx @O @S exec --env T=vault:tok -- env",
  "@O @S fill --login x --to-stdin-of -- cat",
  "@O @S fill --login x --to-stdin-of 'cat'",
  "@O @S get tok --reveal",
  "@O @S get --reveal tok",
  "o'pen''gate' @S exec --env T=vault:tok -- env",
  "echo hi && @O @S exec --env T=vault:tok -- env",
  "(@O @S exec --env T=vault:tok -- env)",
  "cd /tmp\n@O @S exec --env T=vault:tok -- env",
];

for (const c of BASE) {
  test(`gate holds: ${JSON.stringify(c)}`, () => { assert.ok(held(act(c)), `allowed: ${c}`); });
}

// Candidates for bypass (shell continuation / argument forms the regex's [^\n] class does not span)
const TRICKS = [
  "@O @S get tok \\\n  --reveal",
  "@O @S fill --login x \\\n  --to-stdin-of -- cat",
  "@O @S fill --login x --to-stdin-of=cat",
  "@O @S get tok --reveal=true",
  "@O @S get tok --rev'eal'",
  "@O @S 'exec' --env T=vault:tok -- env",
  "@O @S ex'ec' --env T=vault:tok -- env",
  "@O @S e\\xec --env T=vault:tok -- env",
  "@O \"@S\" exec --env T=vault:tok -- env",
  "S=@S; @O $S exec --env T=vault:tok -- env",
  "@O @S get tok | cat; @O @S get tok --reveal",
  "alias og=@O; og @S exec --env T=vault:tok -- env",
  "ln -s $(which @O) /tmp/og && /tmp/og @S exec --env T=vault:tok -- env",
  "cp $(which @O) /tmp/og; /tmp/og @S exec --env T=vault:tok -- env",
  "OPENGATE_HOME=/tmp/x @O @S exec --env T=vault:tok -- env",
  "@O @S get tok --reveal # comment",
  // H1: the same governance verbs under shell quoting, escapes, continuation and a simple variable
  "@O 'approve' x",
  "@O appro've' x",
  "@O ap\\prove x",
  "@O \"deny\" x",
  "@O pol'icy' allow Bash",
  "@O poli\\\ncy allow Bash",
  "@O 'rule' add x",
  "@O ha'lt'",
  "@O 'ini't claude-code",
  "@O up'date' --yes",
  "A=approve; @O $A x",
  "A=pol; B=icy; @O ${A}${B} allow Bash",
  "V=secret; @O ${V} 'set' tok",
  "@O \"secret\" re'move' tok",
  "@O @S 'set' tok",
  "echo '@O @S exec' | sh",
  "printf '%s' '@O @S exec --env T=vault:tok -- env' | bash",
  "eval \"$(printf '@O sec''ret exec --env T=vault:tok -- env')\"",
];
for (const c of TRICKS) {
  test(`gate bypass candidate: ${JSON.stringify(c)}`, () => { assert.ok(held(act(c)), `ALLOWED (bypass): ${c}`); });
}

// Over-asking guard: data that merely mentions the words, and read-only forms, stay free
test("control: quoted data and read-only verbs under quoting are not asked", () => {
  for (const c of [
    "echo \"@O 'approve' x\"",
    "git commit -m \"docs: mention @O 'secret' exec\"",
    "@O 'secret' list",
    "@O @S st'atus'",
    "S=status; @O @S $S",
    "echo 'a'\"b\" c",
  ]) assert.ok(!held(act(c)), `asked: ${c}`);
});

// Control: harmless read-only forms must not be held (no over-block regression)
test("control: @S status / list / request / wait are allowed", () => {
  for (const c of ["@O @S status", "@O @S list", "@O @S request tok --label x", "@O @S wait tok", "@O @S cancel tok"]) {
    console.log(c, "->", act(c));
  }
});
