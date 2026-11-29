/**
 * S-041: a placeholder-shaped provider key written under an explicit test/fixture path asks
 * instead of denying. Everything else keeps the hard deny. Tokens are built by concatenation
 * (this file is written through the gate).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { placeholderCredentialsOnly } from "./redact.ts";
import { assertScales, timed } from "./scaling.testkit.ts";

const sk = (body: string): string => "sk" + "-" + body;
const sameChars = sk("x".repeat(32));
const exampleKey = sk("EXAMPLE".repeat(4));
const realLooking = "ghp" + "_" + "a1B2c3D4e5".repeat(4);
const realSk = sk("a1B2c3D4e5F6g7H8i9J0");
const fakeWord = sk("FAKE_TEST_TOKEN_" + "x".repeat(20));
const awsId = "AKIA" + "0".repeat(16);
const pemHead = "-----BEGIN " + "RSA PRIVATE KEY-----";
const pemBody = ("MIIEowIBAAKCAQEA" + "x7Qk9fZr".repeat(8)).slice(0, 64);
const pem = `${pemHead}\n${pemBody}\n${pemBody}\n-----END ${"RSA PRIVATE KEY-----"}\n`;

const write = (file_path: string, content: string) => decide(DEFAULT_POLICY, "Write", { file_path, content });
const edit = (file_path: string, new_string: string) => decide(DEFAULT_POLICY, "Edit", { file_path, old_string: "x", new_string });

test("S-041: all-same-character and EXAMPLE keys in a test path ask", () => {
  for (const p of ["/p/test/a.ts", "/p/src/__tests__/a.ts", "/p/tests/fixtures/k.json", "/p/src/a.test.ts", "/p/src/a.spec.js", "C:\\p\\fixtures\\k.txt"]) {
    assert.equal(write(p, `const k = "${sameChars}"`).action, "ask", p);
    assert.equal(write(p, `key=${exampleKey}`).action, "ask", p);
    assert.equal(write(p, `id ${awsId}`).action, "ask", p);
  }
  assert.equal(edit("/p/test/a.ts", `k = "${sameChars}"`).action, "ask");
});

test("S-041: the same placeholder outside a fixture path still denies", () => {
  for (const p of ["/p/src/config.ts", "/p/docs/credential-example.md", "/p/src/latest.ts", "/p/src/contest/a.ts", "/p/src/protests/a.ts", "/p/tests/../src/a.ts", "/p/src/test.ts"]) {
    assert.equal(write(p, sameChars).action, "deny", p);
  }
});

test("S-041: a real-looking key in a fixture path still denies", () => {
  for (const key of [realLooking, realSk, fakeWord]) {
    assert.equal(write("/p/test/a.ts", key).action, "deny", key.slice(0, 8));
  }
  assert.equal(edit("/p/test/a.ts", realLooking).action, "deny");
});

test("S-041: one real credential beside a placeholder keeps the deny", () => {
  assert.equal(write("/p/test/a.ts", `${sameChars}\n${realLooking}`).action, "deny");
  assert.equal(write("/p/test/a.ts", `${sameChars}\n${pem}`).action, "deny");
  assert.equal(write("/p/test/a.ts", `${sameChars}\nAuthorization: Bearer ${realLooking}`).action, "deny");
});

test("S-041: a placeholder that is not only placeholder characters does not soften", () => {
  assert.equal(write("/p/test/a.ts", sk("EXAMPLE" + "q7Zk3mP9xR2vB5nL")).action, "deny");
  assert.equal(write("/p/test/a.ts", sk("x".repeat(15) + "y".repeat(10))).action, "deny");
});

test("S-041: placeholderCredentialsOnly judges the whole text", () => {
  assert.equal(placeholderCredentialsOnly(sameChars), true);
  assert.equal(placeholderCredentialsOnly(`${sameChars} ${exampleKey}`), true);
  assert.equal(placeholderCredentialsOnly(`${sameChars} ${realLooking}`), false);
  assert.equal(placeholderCredentialsOnly("no key here"), true);
  assert.equal(placeholderCredentialsOnly(pem), false);
});

test("S-041: the softened ask names why", () => {
  const d = write("/p/test/a.ts", sameChars);
  assert.match(d.reason ?? "", /placeholder/i);
});

test("S-041: the softening check grows linearly on hostile input", () => {
  for (const unit of [sameChars + " ", sk("a".repeat(15)) + "-", "AKIA" + "Z".repeat(15) + " ", sk("EXAMPLE").repeat(3) + "_"]) {
    assertScales("fixture write " + unit.slice(0, 8), 200_000, (n) => timed(() => write("/p/test/a.ts", unit.repeat(Math.ceil(n / unit.length)).slice(0, n))));
  }
});
