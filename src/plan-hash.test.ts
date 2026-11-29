import { test } from "node:test";
import assert from "node:assert/strict";
import { planHash, planLockMessage } from "./plan-hash.ts";

test("planHash: 12 hex chars, independent of object key order", () => {
  const a = planHash({ x: 1, y: { p: [1, 2], q: "z" } });
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(planHash({ y: { q: "z", p: [1, 2] }, x: 1 }), a);
});

test("planHash: array order is meaningful by default, ignored only for the keys named unordered", () => {
  assert.notEqual(planHash({ steps: [1, 2] }), planHash({ steps: [2, 1] }));
  assert.equal(planHash({ ids: [2, 1, 3] }, { unordered: ["ids"] }), planHash({ ids: [3, 1, 2] }, { unordered: ["ids"] }));
  assert.equal(planHash({ moves: [{ a: 1 }, { a: 2 }] }, { unordered: ["moves"] }), planHash({ moves: [{ a: 2 }, { a: 1 }] }, { unordered: ["moves"] }));
  assert.notEqual(planHash({ ids: [1, 2], other: [1, 2] }, { unordered: ["ids"] }), planHash({ ids: [1, 2], other: [2, 1] }, { unordered: ["ids"] }));
});

test("planHash: different content gives a different hash", () => {
  assert.notEqual(planHash({ drop: [1] }), planHash({ drop: [2] }));
  assert.notEqual(planHash([]), planHash({}));
});

test("planLockMessage names both hashes and tells the person to preview again", () => {
  const m = planLockMessage("aaaaaaaaaaaa", "bbbbbbbbbbbb", "opengate policy prune");
  assert.match(m, /aaaaaaaaaaaa/);
  assert.match(m, /bbbbbbbbbbbb/);
  assert.match(m, /preview again/i);
});
