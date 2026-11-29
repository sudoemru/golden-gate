import { test } from "node:test";
import assert from "node:assert/strict";
import { hermesEnabled } from "./doctor.ts";

test("a comment at column 0 inside plugins.enabled does not end the block (doctor false alarm)", () => {
  assert.equal(hermesEnabled("plugins:\n# comment at col 0\n  # indented\n  enabled:\n    - opengate\n"), true);
});

test("comments between the key, the list and its items are ignored at any indent", () => {
  assert.equal(hermesEnabled("plugins:\n  enabled:\n# between\n    - other\n# again\n    - opengate\n"), true);
  assert.equal(hermesEnabled("plugins:\n  enabled:\n    - other   # trailing comment\n    - opengate # on\n"), true);
});

test("a commented-out entry is still not enabled, and the plain cases are unchanged", () => {
  assert.equal(hermesEnabled("plugins:\n# note\n  enabled:\n    # - opengate\n    - other\n"), false);
  assert.equal(hermesEnabled("plugins:\n  enabled:\n    - opengate\n"), true);
  assert.equal(hermesEnabled("plugins:\n  enabled:\n    - something-else\n"), false);
  assert.equal(hermesEnabled("not_plugins:\n  enabled:\n    - opengate\n"), false);
});
