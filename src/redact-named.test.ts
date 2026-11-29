/**
 * S-046: a redaction marker that names what it hid. `[redacted]` tells a person approving a call that
 * something was hidden, not whether it was a provider key (rotate it) or a session token (audit). The
 * named form is a separate function: ledger receipts, mirrors and every other output keep `[redacted]` exactly, so
 * nothing that reads them changes. The human-facing approval text uses the named form.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { redact, redactNamed } from "./redact.ts";
import { approvalSummary } from "./approval-text.ts";

const key = () => "sk-" + "proj-" + randomBytes(36).toString("base64url").replace(/[-_]/g, "a").slice(0, 46) + "7q";
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = () => `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", n: randomBytes(6).toString("hex") })}.${randomBytes(32).toString("base64url")}`;

test("the named form says which class it hid; the default form is unchanged", () => {
  const k = key();
  const text = `curl -H "x-api-key: ${k}" https://api.example.com`;
  assert.ok(!redact(text).includes(k));
  assert.match(redact(text), /\[redacted\]/);
  assert.doesNotMatch(redact(text), /\[redacted:/);
  const named = redactNamed(text);
  assert.ok(!named.includes(k));
  assert.match(named, /\[redacted:provider-key\]/);
  assert.match(redactNamed(`token=${jwt()}`), /\[redacted:jwt\]|\[redacted:secret-assignment\]/);
  assert.match(redactNamed(`Authorization: Bearer ${randomBytes(24).toString("hex")}`), /Bearer \[redacted:auth-scheme\]/);
});

test("the approval a person reads names the hidden class", () => {
  const k = key();
  const summary = approvalSummary("Bash", { command: `curl -H "x-api-key: ${k}" https://api.example.com` }, null);
  assert.ok(!summary.includes(k), summary);
  assert.match(summary, /\[redacted:provider-key\]/);
});
