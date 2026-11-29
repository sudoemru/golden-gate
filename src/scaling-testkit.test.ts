/**
 * The scaling check itself (todo #117): load on a shared runner must not read as super-linear growth, and
 * super-linear growth must never pass. Clocks here are scripted, so the test is exact on any machine.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { scalesLinearly } from "./scaling.testkit.ts";

/** A side whose first `slow` calls (counted across both sides) take `factor` times as long — a burst of load. */
function machine(slowCalls: number, factor: number) {
  let calls = 0;
  const side = (ms: number) => () => (++calls <= slowCalls ? ms * factor : ms);
  return side;
}

test("a burst of load that lands on the full-size side does not fail a linear path", () => {
  // The old order (full ×3, then half ×3) under this burst: full 300 ms, half 15 ms → 20×, a red CI.
  const side = machine(3, 10);
  assert.doesNotThrow(() => scalesLinearly("linear under load", side(30), side(15), { ceiling: 1000 }));
});

test("a burst that outlasts a whole interleaved measurement is measured again, not reported", () => {
  const side = machine(6, 10);
  assert.doesNotThrow(() => scalesLinearly("long burst", side(30), side(15), { ceiling: 1000 }));
});

test("a quadratic path fails every attempt, with or without load", () => {
  assert.throws(() => scalesLinearly("quadratic", () => 400, () => 100, { ceiling: 10_000 }), /4\.0× the half-size input/);
  const side = machine(3, 10);
  assert.throws(() => scalesLinearly("quadratic under load", side(400), side(100), { ceiling: 10_000 }), /on 2 interleaved measurements/);
});

test("the ceiling still holds for a path that is linear but too slow", () => {
  assert.throws(() => scalesLinearly("slow", () => 1200, () => 600, { ceiling: 1000 }), /1200 ms/);
});
