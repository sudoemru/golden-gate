/**
 * Review of S-041 (codex, 14.10): MultiEdit content never met the credential rules — the write
 * gate named Write `content`, Edit `new_string` and NotebookEdit `new_source`, so a provider key
 * in `edits[].new_string` was allowed (pre-existing). And a fixture path that `canonPath` could
 * not fully collapse (65 nested `..`) still read as `tests/`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DEFAULT_POLICY, decide } from "./policy.ts";

const realKey = () => "sk-" + "proj-" + randomBytes(36).toString("base64url").slice(0, 48);
const placeholder = "sk-" + "x".repeat(48);
const pem = () => ["-----BEGIN " + "PRIVATE KEY-----", ...Array.from({ length: 6 }, () => randomBytes(48).toString("base64")), "-----END " + "PRIVATE KEY-----"].join("\n");
const multi = (file_path: string, ...edits: Array<{ old_string: string; new_string: string }>) =>
  decide(DEFAULT_POLICY, "MultiEdit", { file_path, edits }).action;

test("a credential written by MultiEdit is denied like one written by Edit", () => {
  assert.equal(multi("/p/src/a.ts", { old_string: "a", new_string: "b" }, { old_string: "x", new_string: `const k = "${realKey()}";` }), "deny");
  assert.equal(multi("/p/src/a.ts", { old_string: "a", new_string: pem() }), "deny");
});

test("MultiEdit that removes a key, or writes nothing secret, stays allowed", () => {
  assert.equal(multi("/p/src/a.ts", { old_string: `const k = "${realKey()}";`, new_string: "const k = process.env.KEY;" }), "allow");
  assert.equal(multi("/p/src/a.ts", { old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }), "allow");
});

test("MultiEdit gets no placeholder softening: a fake key under tests/ still denies", () => {
  assert.equal(multi("/p/tests/a.test.ts", { old_string: "a", new_string: `const k = "${placeholder}";` }), "deny");
});

test("a fixture path canonPath could not collapse is not a fixture path", () => {
  const deep = "/p/tests/" + "d/".repeat(64) + "../".repeat(65) + "src/a.ts";
  const write = (file_path: string) => decide(DEFAULT_POLICY, "Write", { file_path, content: `const k = "${placeholder}";` }).action;
  assert.equal(write("/p/tests/a.test.ts"), "ask");
  assert.equal(write(deep), "deny");
});
