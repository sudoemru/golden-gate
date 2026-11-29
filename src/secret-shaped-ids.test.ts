/**
 * S-021: identifiers built from recorded text must not carry a secret. Measured 15.10: a forged skill
 * name is a slug of the failing command's label, lowercased — `aws s3 ls --key AKIA…` became
 * `aws-s3-ls-key-akia…-auth-pitfall`, a hex password became a name segment, both passed `validName`,
 * and `redact()` no longer recognises a lowercased key. The name is a directory and the key Claude
 * Code knows the skill by. And a Cedar error quoted an identifier from the source verbatim (the CLI
 * redacts its output; the error itself did not).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { slug, validName } from "./forge.ts";
import { CedarError } from "./cedar.ts";

const aws = () => "AK" + "IA" + randomBytes(10).toString("hex").toUpperCase().slice(0, 16);
// A digit and a letter are pinned in, so a random draw can never be all letters or all digits.
const gh = () => "gh" + "p_" + randomBytes(27).toString("base64url").replace(/[-_]/g, "a").slice(0, 34) + "7q";
const hex = () => randomBytes(11).toString("hex") + "a1";
const tokenLike = (name: string) => name.split("-").some((s) => s.length >= 16 && /[a-z]/.test(s) && /\d/.test(s));

test("a skill name slugged from a command never keeps a secret or a token-like segment", () => {
  for (const secret of [aws(), gh(), hex()]) {
    const name = slug(`curl -u user:${secret} https://example.com -auth-pitfall`);
    assert.ok(validName(name), name);
    assert.ok(!tokenLike(name), name);
    const s = secret.toLowerCase();
    for (let i = 0; i + 8 <= s.length; i++) assert.ok(!name.includes(s.slice(i, i + 8)), `${name} keeps ${s.slice(i, i + 8)}`);
  }
  assert.equal(slug("git push then deploy"), "git-push-then-deploy");
  assert.equal(slug("ed25519 key rotation"), "ed25519-key-rotation");
});

test("the skill write gate refuses a token-like name and keeps ordinary ones", () => {
  assert.equal(validName(`deploy-${aws().toLowerCase()}`), false);
  assert.equal(validName(`fix-${hex()}`), false);
  for (const ok of ["git-push-then-deploy", "ed25519-key-rotation", "sha256-pin", "node-22-upgrade", "build-2026-10-15"]) assert.equal(validName(ok), true, ok);
});

test("a Cedar error never carries a secret from the source", () => {
  const key = aws();
  const e = new CedarError(`'${key}' is not a counter policy.ts understands`, 1, 5);
  assert.ok(!e.message.includes(key), e.message);
  assert.match(e.message, /line 1, column 5/);
});
