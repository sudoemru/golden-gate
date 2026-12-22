/**
 * The per-day call budget: Ledger.reserveUnder (count + append in one write transaction) and its fail-closed wrapper.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../ledger.ts";
import { MAX_CLOCK_BEHIND_MS, RELEASED, RESERVED, modelCallsToday, releaseModelCall, reserveModelCall, utcDay } from "./budget.ts";
import { rmTree } from "../fs.testkit.ts";

const base = { agent: "t", sessionId: "s", toolName: "ask", cwd: null };
function withLedger(fn: (l: Ledger, path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "og-budget-"));
  const path = join(dir, "ledger.db");
  const l = new Ledger(path);
  try { fn(l, path); } finally { l.close(); rmTree(dir); }
}

test("utcDay: a half-open UTC window; 23:59:59.999 and 00:00:00.000 are different days", () => {
  assert.deepEqual(utcDay(new Date("2026-12-17T23:59:59.999Z")), { day: "2026-12-17", since: "2026-12-17T00:00:00.000Z", until: "2026-12-18T00:00:00.000Z" });
  assert.equal(utcDay(new Date("2026-12-18T00:00:00.000Z")).day, "2026-12-18");
  assert.equal(utcDay(new Date("2026-12-17T02:30:00+03:00")).day, "2026-12-16", "the window is UTC, whatever the local zone");
});

test("reserve: under the cap it writes ONE receipt; at the cap it writes nothing; cap 0 never reserves", () => {
  withLedger((l) => {
    const now = new Date("2026-12-17T10:00:00.000Z");
    const first = reserveModelCall(l, 2, { ...base, payload: { n: 1 } }, now);
    assert.ok(first.ok && first.used === 1 && first.cap === 2 && first.day === "2026-12-17");
    const second = reserveModelCall(l, 2, { ...base, payload: { n: 2 } }, now);
    assert.ok(second.ok && second.used === 2);
    const third = reserveModelCall(l, 2, { ...base, payload: { n: 3 } }, now);
    assert.deepEqual([third.ok, !third.ok && third.why, !third.ok && third.used], [false, "cap", 2]);
    assert.match(!third.ok ? third.message : "", /2 of 2 calls used today \(UTC\); it resets at 00:00 UTC/);
    assert.equal(l.scanAll().length, 2, "a refused reservation writes nothing");
    assert.deepEqual(l.scanAll().map((e) => e.eventType), [RESERVED, RESERVED]);
    assert.equal(modelCallsToday(l, now), 2);
    assert.equal(l.verify().ok, true);
  });
  withLedger((l) => {
    const zero = reserveModelCall(l, 0, { ...base, payload: {} });
    assert.ok(!zero.ok && zero.why === "cap");
    assert.equal(l.scanAll().length, 0);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const r = reserveModelCall(l, bad, { ...base, payload: {} });
      assert.ok(!r.ok && r.why === "ledger", String(bad));
    }
    assert.equal(l.scanAll().length, 0);
  });
});

test("fail-closed: no ledger, a closed ledger, a clock behind the newest event → no reservation", () => {
  const none = reserveModelCall(null, 5, { ...base, payload: {} });
  assert.ok(!none.ok && none.why === "ledger" && /cannot be opened/.test(none.message));
  const dir = mkdtempSync(join(tmpdir(), "og-budget-"));
  try {
    const closed = new Ledger(join(dir, "l.db"));
    closed.close();
    const r = reserveModelCall(closed, 5, { ...base, payload: {} });
    assert.ok(!r.ok && r.why === "ledger" && /could not be counted/.test(r.message));
  } finally { rmTree(dir); }
  withLedger((l) => {
    const t = new Date("2026-12-17T10:00:00.000Z");
    assert.ok(reserveModelCall(l, 5, { ...base, payload: {} }, t).ok);
    // Normal drift between two processes is fine…
    assert.ok(reserveModelCall(l, 5, { ...base, payload: {} }, new Date(t.getTime() - MAX_CLOCK_BEHIND_MS + 1000)).ok);
    // …a clock set back past it is not: yesterday's window would be open again.
    const back = reserveModelCall(l, 5, { ...base, payload: {} }, new Date(t.getTime() - 86_400_000));
    assert.ok(!back.ok && back.why === "clock");
    assert.equal(l.scanAll().length, 2);
    // The newest event by TIME decides, not the last one written.
    l.append({ ...base, eventType: "Other", payload: {} }, { ts: new Date(t.getTime() - 3_600_000).toISOString() });
    assert.ok(!reserveModelCall(l, 5, { ...base, payload: {} }, new Date(t.getTime() - 86_400_000)).ok);
  });
});

test("release: gives the call back on the same UTC day only, and never below zero", () => {
  withLedger((l) => {
    const now = new Date("2026-12-17T23:59:00.000Z");
    const r = reserveModelCall(l, 1, { ...base, payload: {} }, now);
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.ok(!reserveModelCall(l, 1, { ...base, payload: {} }, now).ok);
    assert.equal(releaseModelCall(l, r, "endpoint", base, new Date("2026-12-18T00:00:30.000Z")), false, "after midnight the reservation stays counted on its own day");
    assert.equal(modelCallsToday(l, now), 1);
    assert.equal(releaseModelCall(l, r, "endpoint", base, now), true);
    assert.equal(modelCallsToday(l, now), 0);
    assert.ok(reserveModelCall(l, 1, { ...base, payload: {} }, now).ok, "the released call can be used");
    // A stray extra release cannot make room that was never reserved.
    l.append({ ...base, eventType: RELEASED, payload: {} }, { ts: now.toISOString() });
    l.append({ ...base, eventType: RELEASED, payload: {} }, { ts: now.toISOString() });
    assert.equal(modelCallsToday(l, now), 0, "never negative");
    assert.equal(modelCallsToday(l, new Date("2026-12-18T00:00:30.000Z")), 0, "a new day starts at zero");
  });
});

test("race: two connections to one ledger file, cap 3, 20 interleaved attempts → exactly 3", () => {
  withLedger((a, path) => {
    const b = new Ledger(path);
    try {
      const now = new Date("2026-12-17T10:00:00.000Z");
      let ok = 0;
      for (let i = 0; i < 20; i++) if (reserveModelCall(i % 2 ? a : b, 3, { ...base, payload: { i } }, now).ok) ok++;
      assert.equal(ok, 3);
      assert.equal(a.scanAll().length, 3);
      assert.equal(a.verify().ok, true);
    } finally { b.close(); }
  });
});
