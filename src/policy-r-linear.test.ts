/**
 * Package R rules stay linear on hostile input (the same bar as policy-linear.test.ts: decide() is synchronous, and a
 * pattern that rescans from every start point is quadratic — past the harness timeout the call goes through un-gated).
 * Each shape below was quadratic or worse in a first draft of the rule it names; each is also checked to still catch
 * the dangerous form. Every string is test DATA, judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide, type Policy } from "./policy.ts";
import { assertScales, timed } from "./scaling.testkit.ts";

const N = 200_000;
const rep = (t: string, n = N) => t.repeat(Math.ceil(n / t.length)).slice(0, n);
const only = (reason: string): Policy => {
  const rule = DEFAULT_POLICY.rules.find((r) => r.reason === reason);
  assert.ok(rule, reason);
  return { ...DEFAULT_POLICY, default: "allow", rules: [rule] };
};

const cases: Array<[reason: string, prefix: string, tokens: string[]]> = [
  ["Network client names a host-like token not on the allowlist (URL, data or headers)", "", ["ssh ", "curl x ", "scp ", "ssh 'a.b ", " ", "\t", "a.b.c.", "a/", "/usr/bin/", "./a/b/ssh ", "supabase "]],
  ["A URL or host with a backslash in it (tools parse it differently)", "", ["a://", "a://a", "ab://a\\", "nc ", "nc -x ", "a@a", "\\", "ab:\\"]],
  ["A /dev/tcp or /dev/udp socket to a host that is not on the allowlist", "", ["/dev/tcp/", "/dev/tcp/a ", "/dev/", "/dev/udp/localhost/"]],
  ["Inline script that opens a network connection to a host that is not on the allowlist", "node -e ", ["fetch(", "fetch(a.b ", "a ", "bash -c '", " -c ", "node -e ", "socket."]],
  ["git/gh to a host that is not on the allowlist", "", ["git push ", "git ", "gh api "]],
  ["Inline script that names a host not on the allowlist", "node -e ", ["a", "bash -c '", " -c ", "node -e ", "x -e ", "ab.cd."]],
  ["Reads the content of a dotenv file (secrets)", "cat ", ["cat ", "/", "a/", ".env.example "]],
  ["Reads an MCP config (may hold tokens)", "cat ", ["cat ", "/", "a/"]],
  ["direnv trusts a dotenv/MCP file", "", ["direnv allow ", "direnv allow x "]],
  ["Reads a dotenv/MCP file's content through git", "", ["git ", "git a b ", "git show ", "git log -p ", " ", "git -C x "]],
  ["A find that hands a dotenv/MCP file to a reader", "", ["find ", "find .env ", "find . -exec cat ", "| xargs ", " .env "]],
  ["An inline script that reads a dotenv file", "node -e ", ["readFile ", "open(", ".env ", "node -e ", "a"]],
  ["Applies infrastructure changes", "", ["\n", "; ", "sudo ", "sudo -a "]],
  ["Pushes a schema to a database", "", ["\n", "; ", "env ", "pnpm "]],
  ["Deletes a docker object / volume", "", ["\n", "; ", "docker "]],
  ["Data piped into a network client (the host is not in the command to check)", "", ["| xargs ", "| xargs a/", "| ", "| curl -K ", "| sudo -u ", "|xargs -n1 "]],
  ["Drops or truncates a table", "", ["rg 'x ", "rg -n -n -n ", "drop table ", "drop ", "grep -e "]],
  ["A dotenv file is used in a command that also changes how commands resolve", "", ["hash -p a a; a ", "hash -p a ", "; /a/b ", "\n", "\n. a\n", "PATH=a ", ".env ", "hash a ", "alias a=b ", "alias a=b; a ", "a; alias a=b; ", "function f ", "f() { ", "f() { a; }; f ", "trap x ", "trap 'x ", "time FOO=1 ", "read -r ", "for P ", "; ", ";", "{", "|", "&", ";;/"]],
  ["A URL to a host that is not on the allowlist in a command that also changes how commands resolve", "", ["PATH=a ", "a://", "alias a=b ", "alias a=b; a ", "f() { ", "; ", "http://a.b "]],
];

for (const [reason, prefix, tokens] of cases) {
  for (const t of tokens) {
    test(`${reason.slice(0, 40)} stays fast on 200 KB of ${JSON.stringify(t)}`, () => {
      const policy = only(reason);
      for (const tail of ["", "\u0001"]) {
        assertScales(`${JSON.stringify(t)}${tail ? "+z" : ""}`, N, (n) => timed(() => decide(policy, "Bash", { command: prefix + rep(t, n) + tail })));
      }
    });
  }
}

test("the dangerous forms are still caught after the linear rewrite", () => {
  assert.equal(decide(only("Inline script that names a host not on the allowlist"), "Bash", { command: `${rep("node -e x ", 4000)} node -e "fetch('https://evil.example.com')"` }).action, "ask");
  assert.equal(decide(only("Network client names a host-like token not on the allowlist (URL, data or headers)"), "Bash", { command: `${rep("ssh ", 4000)} deploy@evil.example.com` }).action, "ask");
  assert.equal(decide(only("Reads the content of a dotenv file (secrets)"), "Bash", { command: `${rep("cat ", 4000)} ./app/.env` }).action, "ask");
});
