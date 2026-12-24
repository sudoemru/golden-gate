/**
 * #177: code that LOOKS like a credential assignment is not one. The live beta.19 gate asked on an
 * unquoted regex literal assigned to a `*_TOKEN` const (secretAssignment); the fix is the REGEX_LITERAL
 * look-ahead in redact.ts (beta.20). These are the must-allow cases, with real literals beside them
 * that must still be caught. Judged by decide(), never run. Real-looking tokens are built by
 * concatenation so this file holds no credential literal.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { critical, findings } from "./redact.ts";

const write = (content: string, file_path = "/p/src/tokens.ts") => decide(DEFAULT_POLICY, "Write", { file_path, content }).action;
const ghp = "ghp_" + "a1B2c3D4e5".repeat(4);

const REGEX_ASSIGNMENTS = [
  "const GITHUB_TOKEN = /^[A-Za-z0-9_]{36}$/;",
  "const API_TOKEN = /^(ghp|gho)_[A-Za-z0-9]+$/;",
  "export const SECRET_TOKEN = /[\\w-]+\\.[\\w-]+\\.[\\w-]+/g;",
  "const auth_token = /\\bBearer\\s+\\S+/i;",
  "let password = /^.{8,}$/;",
  "const clientSecret = /(?:sk|pk)_[a-z0-9]{20,}/;",
  "TOKEN_RE = /^[a-f0-9]{40}$/",
];

test("#177: an unquoted regex literal assigned to a credential-named const is code, not a secret", () => {
  for (const line of REGEX_ASSIGNMENTS) {
    assert.equal(write(line + "\n"), "allow", line);
    assert.equal(critical(findings(line)), false, `critical: ${line}`);
  }
});

test("#177: the same file passes in a multi-line module with the other redaction patterns", () => {
  const src = [
    "import { redact } from './redact.ts';",
    "export const GITHUB_TOKEN = /^[A-Za-z0-9_]{36}$/;",
    "export const isToken = (s: string): boolean => GITHUB_TOKEN.test(s);",
    "const PASSWORD_RE = /^(?=.*\\d).{8,}$/;",
  ].join("\n");
  assert.equal(write(src), "allow");
});

test("#177: a real literal next to a regex literal is still caught", () => {
  const mixed = `const GITHUB_TOKEN = /^[A-Za-z0-9_]{36}$/;\nconst deployToken = '${ghp}';\n`;
  assert.notEqual(write(mixed), "allow");
});

test("#177: a regex-shaped VALUE that is actually a quoted key is not excused", () => {
  assert.notEqual(write(`const GITHUB_TOKEN = "${ghp}";\n`), "allow");
  assert.notEqual(write(`const GITHUB_TOKEN = '${ghp}';\n`), "allow");
});
