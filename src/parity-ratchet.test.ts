import { test } from "node:test";
import assert from "node:assert/strict";
import { baselineFrom, gateVerdict, ratchet, redactVerdict, tally, type Baseline } from "./parity-ratchet.ts";

const base: Baseline = {
  version: 1,
  stricter_tolerance: 1,
  operator_decision: ["open"],
  families: { a: { weaker: 3, stricter: 1 }, b: { weaker: 0, stricter: 0 }, open: { weaker: 5, stricter: 0 } },
};
const counts = (a: [number, number], b: [number, number], open: [number, number]) => ({
  a: { AGREE: 9, WEAKER: a[0], STRICTER: a[1], na: 0 },
  b: { AGREE: 9, WEAKER: b[0], STRICTER: b[1], na: 0 },
  open: { AGREE: 9, WEAKER: open[0], STRICTER: open[1], na: 0 },
});

test("verdicts: block/pass against ask/deny/allow, detect/clean against survival/change", () => {
  assert.equal(gateVerdict("block", "ask"), "AGREE");
  assert.equal(gateVerdict("block", "allow"), "WEAKER");
  assert.equal(gateVerdict("pass", "deny"), "STRICTER");
  assert.equal(gateVerdict("pass", "allow"), "AGREE");
  assert.equal(redactVerdict("detected", true, true), "WEAKER");
  assert.equal(redactVerdict("detected", false, true), "AGREE");
  assert.equal(redactVerdict("not-detected", false, true), "STRICTER");
  assert.equal(redactVerdict("not-detected", false, false), "AGREE");
});

test("tally groups by family and counts n/a apart", () => {
  const t = tally([{ family: "x", verdict: "WEAKER" }, { family: "x", verdict: "n/a" }, { family: "y", verdict: "AGREE" }]);
  assert.deepEqual(t.x, { AGREE: 0, WEAKER: 1, STRICTER: 0, na: 1 });
  assert.equal(t.y.AGREE, 1);
});

test("ratchet: same counts pass with no hint", () => {
  const r = ratchet(counts([3, 1], [0, 0], [5, 0]), base);
  assert.deepEqual(r, { ok: true, failures: [], hints: [] });
});

test("ratchet: WEAKER going up fails", () => {
  const r = ratchet(counts([4, 1], [0, 0], [5, 0]), base);
  assert.equal(r.ok, false);
  assert.match(r.failures[0], /a: WEAKER 3 -> 4/);
});

test("ratchet: a new family with any WEAKER fails; STRICTER within tolerance passes, beyond fails", () => {
  assert.equal(ratchet({ ...counts([3, 1], [0, 0], [5, 0]), c: { AGREE: 1, WEAKER: 1, STRICTER: 0, na: 0 } }, base).ok, false);
  assert.equal(ratchet(counts([3, 2], [0, 0], [5, 0]), base).ok, true);
  const r = ratchet(counts([3, 3], [0, 1], [5, 0]), base);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /a: STRICTER 1 -> 3/);
});

test("ratchet: counts going down pass and say what to tighten", () => {
  const r = ratchet(counts([1, 0], [0, 0], [5, 0]), base);
  assert.equal(r.ok, true);
  assert.deepEqual(r.hints, ["a: WEAKER 3 -> 1", "a: STRICTER 1 -> 0"]);
});

test("ratchet: operator_decision families never fail and never hint", () => {
  const r = ratchet(counts([3, 1], [0, 0], [99, 50]), base);
  assert.equal(r.ok, true);
  assert.deepEqual(r.hints, []);
});

test("baselineFrom records WEAKER/STRICTER per family, sorted", () => {
  const b = baselineFrom({ z: { AGREE: 1, WEAKER: 2, STRICTER: 0, na: 0 }, a: { AGREE: 0, WEAKER: 0, STRICTER: 1, na: 0 } }, ["z"]);
  assert.deepEqual(Object.keys(b.families), ["a", "z"]);
  assert.deepEqual(b.families.z, { weaker: 2, stricter: 0 });
  assert.deepEqual(b.operator_decision, ["z"]);
});
