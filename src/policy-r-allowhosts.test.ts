/**
 * `allowHosts`: the user's own additions to the egress allowlist (package R, E1/E2/E3).
 *
 * Home policy only (a project's policy.json can only tighten, so its list is ignored — and
 * is reported by policyFileProblems). A domain entry covers its subdomains; `*` matches one
 * label (`192.168.*.*`); anything that is not host-shaped is dropped. Every string is test DATA.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeAllowHosts } from "./egress-rules.ts";
import { DEFAULT_POLICY, decide, loadPolicy, policyFileProblems, withBuiltins, type Policy } from "./policy.ts";

const withHosts = (allowHosts: string[]): Policy => withBuiltins({ version: 1, default: "allow", rules: [], allowHosts } as Policy);
const act = (p: Policy, command: string) => decide(p, "Bash", { command }).action;

test("a listed domain, its subdomains and a listed IP stop asking; others still ask", () => {
  const p = withHosts(["myhost.example", "203.0.113.9"]);
  for (const c of [
    "ssh deploy@myhost.example",
    "curl https://api.myhost.example/v1",
    "scp ./a deploy@203.0.113.9:/tmp/",
    "git push https://git.myhost.example/o/r.git",
    "node -e \"fetch('https://myhost.example/x')\"",
  ]) assert.equal(act(p, c), "allow", c);
  for (const c of ["ssh deploy@other.example", "curl https://evilmyhost.example/x", "curl https://myhost.example.evil.example/x", "ssh deploy@203.0.113.99"]) {
    assert.equal(act(p, c), "ask", c);
  }
  // the default policy is untouched
  assert.equal(act(DEFAULT_POLICY, "ssh deploy@myhost.example"), "ask");
});

test("a command naming a listed AND an unlisted host still asks", () => {
  const p = withHosts(["myhost.example"]);
  assert.equal(act(p, "scp deploy@myhost.example:/a deploy@evil.example.net:/b"), "ask");
});

test("`*` matches one label (a LAN range)", () => {
  const p = withHosts(["192.168.*.*"]);
  assert.equal(act(p, "ssh pi@192.168.1.20"), "allow");
  assert.equal(act(p, "ssh pi@10.0.0.5"), "ask");
});

test("sanitizeAllowHosts keeps host-shaped entries, lowercases, dedupes, drops the rest", () => {
  assert.deepEqual(sanitizeAllowHosts(["MyHost.Example", "myhost.example", "203.0.113.9", "*.corp.example", "bad host", "a/b", "", 7, ".*", "x;rm"]), ["myhost.example", "203.0.113.9", "corp.example"]);
  assert.deepEqual(sanitizeAllowHosts("nope"), []);
  assert.deepEqual(sanitizeAllowHosts(undefined), []);
});

test("a regex-looking entry cannot widen the list", () => {
  const p = withHosts([".*", "a.b|c"]);
  assert.equal(act(p, "curl https://evil.example.com/x"), "ask");
});

test("loadPolicy reads allowHosts from the home policy file", () => {
  const home = mkdtempSync(join(tmpdir(), "og-allow-"));
  try {
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], allowHosts: ["myhost.example"] }));
    const p = loadPolicy({ home });
    assert.equal(act(p, "ssh deploy@myhost.example"), "allow");
    assert.equal(act(p, "ssh deploy@elsewhere.example"), "ask");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("extends:none opts out of the built-ins, allowHosts or not", () => {
  const p = withBuiltins({ version: 1, default: "allow", rules: [], extends: "none", allowHosts: ["myhost.example"] } as Policy);
  assert.equal(act(p, "ssh deploy@elsewhere.example"), "allow");
});

test("policyFileProblems names a malformed allowHosts and ignores a good one", () => {
  const ok = policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], allowHosts: ["myhost.example"] }));
  assert.deepEqual(ok, []);
  const bad = policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], allowHosts: ["good.example", "bad host", 3] }));
  assert.ok(bad.some((m) => /allowHosts/.test(m) && /bad host/.test(m)), bad.join("|"));
  const notList = policyFileProblems(JSON.stringify({ version: 1, default: "allow", rules: [], allowHosts: "myhost.example" }));
  assert.ok(notList.some((m) => /allowHosts/.test(m)), notList.join("|"));
});
