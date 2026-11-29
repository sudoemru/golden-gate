import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveConfidence, MAX_CONFIDENCE } from "./confidence.ts";

const ev = (id: number, sessionId: string) => ({ id, sessionId });

test("a single source is a weak claim, not a certain one", () => {
  // Measured: a local model returned confidence 1.0 for all 19 facts it
  // produced. A model certain of everything is certain of nothing, so the
  // number has to come from something we can count.
  assert.ok(deriveConfidence([ev(1, "s")]) < 0.6);
});

test("more independent events raise it", () => {
  const one = deriveConfidence([ev(1, "s")]);
  const three = deriveConfidence([ev(1, "s"), ev(2, "s"), ev(3, "s")]);
  assert.ok(three > one);
});

test("evidence from separate sessions counts for more than the same session", () => {
  // Two observations inside one command prove less than the same thing seen
  // on two different days.
  const sameSession = deriveConfidence([ev(1, "s"), ev(2, "s")]);
  const twoSessions = deriveConfidence([ev(1, "s1"), ev(2, "s2")]);
  assert.ok(twoSessions > sameSession);
});

test("nothing derived from a log summary is ever certain", () => {
  const many = Array.from({ length: 50 }, (_, i) => ev(i, `s${i}`));
  assert.ok(deriveConfidence(many) <= MAX_CONFIDENCE);
  assert.ok(MAX_CONFIDENCE < 1);
});

test("no sources is zero, not a default", () => {
  assert.equal(deriveConfidence([]), 0);
});

test("the value is always a usable probability", () => {
  for (const n of [1, 2, 5, 20]) {
    const c = deriveConfidence(Array.from({ length: n }, (_, i) => ev(i, "s")));
    assert.ok(c > 0 && c <= MAX_CONFIDENCE, `${n} -> ${c}`);
  }
});
