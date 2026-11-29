import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprint } from "./fingerprint.ts";
import { truncatePayload, MAX_PAYLOAD_BYTES } from "./ledger.ts";

const p = (o: unknown) => JSON.stringify(o);

test("identical reads of one file share a key", () => {
  const a = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts" } }));
  const b = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts" } }));
  assert.equal(a!.kind, "read");
  assert.equal(a!.key, b!.key);
  assert.equal(a!.target, "/a/b.ts");
});

test("reads of different files do not share a key", () => {
  const a = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts" } }));
  const b = fingerprint("Read", p({ tool_input: { file_path: "/a/c.ts" } }));
  assert.notEqual(a!.key, b!.key);
});

test("an offset/limit read of the same file is still the same file", () => {
  const whole = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts" } }));
  const part = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts", offset: 200, limit: 50 } }));
  assert.equal(whole!.key, part!.key);
});

test("writes are classified as writes, because they reset redundancy", () => {
  assert.equal(fingerprint("Write", p({ tool_input: { file_path: "/a/b.ts" } }))!.kind, "write");
  assert.equal(fingerprint("Edit", p({ tool_input: { file_path: "/a/b.ts" } }))!.kind, "write");
  assert.equal(fingerprint("Edit", p({ tool_input: { file_path: "/a/b.ts" } }))!.target, "/a/b.ts");
});

test("a write and a read of one file share a target, so the reset can find it", () => {
  // The waste engine clears `read:<target>` when it sees a write. If these two
  // disagreed about the target string, writes would silently stop resetting.
  const r = fingerprint("Read", p({ tool_input: { file_path: "/a/b.ts" } }));
  const w = fingerprint("Write", p({ tool_input: { file_path: "/a/b.ts" } }));
  assert.equal(r!.target, w!.target);
});

test("searches key on pattern plus path", () => {
  const a = fingerprint("Grep", p({ tool_input: { pattern: "foo", path: "src" } }));
  const b = fingerprint("Grep", p({ tool_input: { pattern: "foo", path: "src" } }));
  const c = fingerprint("Grep", p({ tool_input: { pattern: "foo", path: "lib" } }));
  assert.equal(a!.kind, "search");
  assert.equal(a!.key, b!.key);
  assert.notEqual(a!.key, c!.key);
});

test("read-only bash commands count, and whitespace does not split them", () => {
  const a = fingerprint("Bash", p({ tool_input: { command: "cat  package.json" } }));
  const b = fingerprint("Bash", p({ tool_input: { command: "cat package.json" } }));
  assert.equal(a!.kind, "read");
  assert.equal(a!.key, b!.key);
});

test("state-changing bash is 'other' and never counted as waste", () => {
  for (const cmd of ["npm test", "rm -rf build", "git commit -m x", "cat a.ts > b.ts", "ls | wc -l"]) {
    assert.equal(fingerprint("Bash", p({ tool_input: { command: cmd } }))!.kind, "other", cmd);
  }
});

test("a command that merely starts with a read-only word is not trusted blindly", () => {
  // `catalog-build` starts with "cat"; a prefix match without a word boundary
  // would price a build as a redundant read.
  assert.equal(fingerprint("Bash", p({ tool_input: { command: "catalog-build --all" } }))!.kind, "other");
  assert.equal(fingerprint("Bash", p({ tool_input: { command: "lsof -i" } }))!.kind, "other");
});

test("unreadable or irrelevant events return null", () => {
  assert.equal(fingerprint("Read", null), null);
  assert.equal(fingerprint(null, p({})), null);
  assert.equal(fingerprint("Read", "not json"), null);
  assert.equal(fingerprint("Read", p({ tool_input: {} })), null); // no file_path
});

test("a huge tool_response does not cost us the fingerprint", () => {
  // Per-field truncation (Task 1) keeps tool_input intact while trimming the
  // giant response. If that regressed, every expensive call — the ones that
  // matter most — would drop out of the analysis entirely.
  const stored = truncatePayload({
    tool_input: { file_path: "/a/big.ts" },
    tool_response: { content: "x".repeat(MAX_PAYLOAD_BYTES * 2) },
  });
  const f = fingerprint("Read", stored);
  assert.equal(f!.kind, "read");
  assert.equal(f!.target, "/a/big.ts");
});

test("an unknown tool is 'other' rather than a guess", () => {
  assert.equal(fingerprint("SomeFutureTool", p({ tool_input: { x: 1 } }))!.kind, "other");
});
