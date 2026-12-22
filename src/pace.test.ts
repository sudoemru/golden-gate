import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EFFORTS, PROVIDER_EFFORTS, ceilingWarning, nextReset, paceConfig, parseSchedule, plan, planSummary, topEffort, weightedHours, zonedToUtc, localParts,
  type Effort, type Mode, type ProviderConfig, type Snapshot,
} from "./pace.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// A fixed instant: Sunday 2026-12-20 00:00 UTC = 03:00 in Istanbul.
const NOW = Date.UTC(2026, 11, 20, 0, 0);

function cfg(over: Partial<ProviderConfig> = {}, provider: "claude" | "codex" = "claude"): ProviderConfig {
  return { ...paceConfig({}, "UTC").providers[provider], ...over };
}

function manual(usedPct: number, hoursLeft: number, at = NOW): Snapshot {
  return { ts: at, provider: "claude", source: "manual", weekly: { usedPct, resetAt: NOW + hoursLeft * HOUR }, fiveHour: null };
}

const idx = (e: Effort | null): number => EFFORTS.indexOf(e!);

// ───────────── time ─────────────

test("parseSchedule reads English and Turkish day names", () => {
  assert.deepEqual(parseSchedule("tue 03:00", "UTC"), { weekday: 2, hour: 3, minute: 0, tz: "UTC" });
  assert.deepEqual(parseSchedule("Tuesday 3:05", "UTC"), { weekday: 2, hour: 3, minute: 5, tz: "UTC" });
  assert.equal(parseSchedule("sal 03:00", "UTC")?.weekday, 2);
  assert.equal(parseSchedule("salı 03:00", "UTC")?.weekday, 2);
  assert.equal(parseSchedule("pazartesi 09:00", "UTC")?.weekday, 1);
  assert.equal(parseSchedule("pazar 09:00", "UTC")?.weekday, 0);
  assert.equal(parseSchedule("cumartesi 09:00", "UTC")?.weekday, 6);
  assert.equal(parseSchedule("tue 24:00", "UTC"), null);
  assert.equal(parseSchedule("someday 03:00", "UTC"), null);
  assert.equal(parseSchedule("03:00", "UTC"), null);
});

test("nextReset: the next Tuesday 03:00 in the schedule's own time zone, strictly in the future", () => {
  const s = parseSchedule("tue 03:00", "Europe/Istanbul")!;
  // Sunday 03:00 Istanbul → Tuesday 03:00 Istanbul is exactly two days on (00:00 UTC Tuesday).
  assert.equal(nextReset(NOW, s), Date.UTC(2026, 11, 22, 0, 0));
  // At the reset instant itself the answer is next week's, never "now".
  assert.equal(nextReset(Date.UTC(2026, 11, 22, 0, 0), s), Date.UTC(2026, 11, 29, 0, 0));
  // One minute before: the same day.
  assert.equal(nextReset(Date.UTC(2026, 11, 21, 23, 59), s), Date.UTC(2026, 11, 22, 0, 0));
});

test("nextReset and zonedToUtc hold across a daylight-saving change", () => {
  // New York leaves DST on Sunday 2026-11-01 at 02:00 local. Monday 09:00 local is 14:00 UTC (EST), not 13:00 (EDT).
  const s = parseSchedule("mon 09:00", "America/New_York")!;
  const saturdayNoonEdt = Date.UTC(2026, 9, 31, 16, 0);
  assert.equal(nextReset(saturdayNoonEdt, s), Date.UTC(2026, 10, 2, 14, 0));
  assert.equal(zonedToUtc(2026, 7, 6, 9, 0, "America/New_York"), Date.UTC(2026, 6, 6, 13, 0));
  const p = localParts(Date.UTC(2026, 10, 2, 14, 0), "America/New_York");
  assert.deepEqual([p.weekday, p.hour, p.minute], [1, 9, 0]);
});

test("weightedHours: plain hours without weights; working hours count 1, the rest offWeight", () => {
  assert.equal(weightedHours(NOW, NOW + 10 * HOUR, null), 10);
  assert.equal(weightedHours(NOW, NOW, null), 0);
  assert.equal(weightedHours(NOW + HOUR, NOW, null), 0);
  const work = { days: [1, 2, 3, 4, 5], fromMin: 9 * 60, toMin: 17 * 60, offWeight: 0.25, tz: "UTC" };
  // A whole week: 5 × 8 working hours + the other 128 at a quarter.
  assert.equal(weightedHours(NOW, NOW + 7 * DAY, work), 40 + 128 * 0.25);
  // Sunday 00:00 → Monday 12:00 UTC: 3 working hours, 33 off.
  assert.equal(weightedHours(NOW, NOW + 36 * HOUR, work), 3 + 33 * 0.25);
  // The same wall-clock hours in another zone move with the zone: 09–17 Istanbul is 06–14 UTC.
  const ist = { ...work, tz: "Europe/Istanbul" };
  assert.equal(weightedHours(Date.UTC(2026, 11, 21, 6, 0), Date.UTC(2026, 11, 21, 14, 0), ist), 8);
  // Hours that wrap midnight (22:00–06:00).
  const night = { days: [0, 1, 2, 3, 4, 5, 6], fromMin: 22 * 60, toMin: 6 * 60, offWeight: 0.5, tz: "UTC" };
  assert.equal(weightedHours(NOW, NOW + DAY, night), 8 + 16 * 0.5);
});

// ───────────── the owner's two examples ─────────────

test("golden: 80% used with two days left → conserve, effort stays at medium, and the ceiling date is warned", () => {
  const p = plan({ provider: "claude", config: cfg(), now: NOW, snapshots: [manual(80, 48)], tz: "UTC" });
  assert.equal(p.status, "ok");
  assert.equal(p.mode, "conserve");
  assert.equal(p.effort, "medium", "the default minimum: pace does not drop below medium on its own");
  assert.ok(p.affordable! < 1, "the budget cannot sustain medium…");
  assert.equal(p.remainingPct, 15);
  assert.ok(Math.abs(p.allowedRate! - 15 / 48) < 1e-9);
  assert.ok(Math.abs(p.projection!.planned - 95) < 1e-9, "the planned rate would end the window on 95%");
  assert.ok(p.projection!.atRecommended > 97, "…so medium is projected past the ceiling");
  assert.ok(p.projection!.atCurrent > p.projection!.atRecommended, "carrying on unchanged is worse still");
  assert.ok(p.projection!.exhaustsAt! > NOW && p.projection!.exhaustsAt! < NOW + 48 * HOUR);
  assert.match(p.warning!, /^tavana \d\d\.\d\d \d\d:\d\d varılır$/);
  assert.match(p.warning!, /^tavana 21\.12 /, "the date is the projected day (UTC here)");
  assert.match(planSummary(p), /effort medium .* — tavana \d\d\.\d\d \d\d:\d\d varılır$/);
  assert.equal(p.model, "sonnet");
  // Only an explicit lower minimum lets it go below medium.
  const low = plan({ provider: "claude", config: cfg({ minEffort: "low" }), now: NOW, snapshots: [manual(80, 48)] });
  assert.equal(low.effort, "low");
  assert.equal(low.warning, null);
});

test("the warning is dated in the configured time zone", () => {
  const utc = plan({ provider: "claude", config: cfg(), now: NOW, snapshots: [manual(80, 48)], tz: "UTC" });
  const ist = plan({ provider: "claude", config: cfg(), now: NOW, snapshots: [manual(80, 48)], tz: "Europe/Istanbul" });
  assert.equal(ist.projection!.exhaustsAt, utc.projection!.exhaustsAt);
  assert.notEqual(ist.warning, utc.warning, "three hours apart on the clock");
  assert.equal(ceilingWarning(Date.UTC(2026, 11, 21, 11, 5), "Europe/Istanbul"), "tavana 21.12 14:05 varılır");
});

test("golden: 30% used with three days left → push, higher effort, the plan reaches the target", () => {
  const p = plan({ provider: "claude", config: cfg(), now: NOW, snapshots: [manual(30, 72)] });
  assert.equal(p.status, "ok");
  assert.equal(p.mode, "push");
  assert.ok(idx(p.effort) > idx("high"), `effort ${p.effort} is above the baseline`);
  assert.ok(Math.abs(p.projection!.planned - 95) < 1e-9, "the planned rate uses the limit up to the target");
  assert.ok(p.projection!.atCurrent < 95, "unchanged, part of the limit would be left unused: that is why it pushes");
  assert.ok(p.projection!.atRecommended > p.projection!.atCurrent);
  assert.ok(p.projection!.atRecommended <= 97);
});

test("golden, with the owner's schedule: 'tue 03:00' Istanbul and a reading without a reset time", () => {
  const c = cfg({ reset: parseSchedule("tue 03:00", "Europe/Istanbul")! });
  const snap: Snapshot = { ts: NOW, provider: "claude", source: "manual", weekly: { usedPct: 80, resetAt: null }, fiveHour: null };
  const p = plan({ provider: "claude", config: c, now: NOW, snapshots: [snap] });
  assert.equal(p.resetFrom, "schedule");
  assert.equal(p.resetAt, Date.UTC(2026, 11, 22, 0, 0));
  assert.equal(p.hoursLeft, 48);
  assert.equal(p.mode, "conserve");
});

// ───────────── the sweep: any used%, any time left ─────────────

const USED = Array.from({ length: 41 }, (_, i) => i * 2.5);
const HOURS_LEFT = [0.5, 1, 3, 6, 12, 24, 36, 48, 72, 96, 120, 144, 160, 167];

test("sweep used% × hours left: the plan lands on the target, never past the ceiling", () => {
  const c = cfg();
  for (const used of USED) for (const h of HOURS_LEFT) {
    const p = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(used, h)] });
    assert.equal(p.status, "ok", `${used}% / ${h}h`);
    const planned = p.projection!.planned;
    if (used <= 95) assert.ok(Math.abs(planned - 95) < 1e-6, `${used}% / ${h}h lands on ${planned}`);
    else assert.equal(planned, used, "past the target nothing more is planned");
    if (used <= 97) assert.ok(planned <= 97 + 1e-9, `${used}% / ${h}h stays under the ceiling`);
    assert.ok(p.allowedRate! >= 0);
  }
});

test("sweep: the recommended effort is the highest level the budget affords — one step more would overshoot", () => {
  const c = cfg();
  const levels = PROVIDER_EFFORTS.claude.slice(idx(c.minEffort), idx(c.maxEffort) + 1);
  for (const used of USED) for (const h of HOURS_LEFT) {
    const p = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(used, h)] });
    const i = levels.indexOf(p.effort!);
    assert.ok(i >= 0, "inside the configured bounds");
    const fits = c.effortCost[p.effort!] <= p.affordable!;
    if (fits) {
      assert.ok(p.projection!.atRecommended <= p.targetPct + 1e-6, `${used}% / ${h}h: ${p.effort} is projected at ${p.projection!.atRecommended}`);
      assert.equal(p.projection!.exhaustsAt, null);
    } else {
      assert.equal(i, 0, "only the lowest allowed level may cost more than the budget affords");
      assert.ok(p.warning === null || /^tavana /.test(p.warning));
    }
    const next = levels[i + 1];
    if (next) assert.ok(c.effortCost[next] > p.affordable!, `${used}% / ${h}h: ${next} would not fit`);
  }
});

test("sweep: effort never falls as the budget per remaining hour rises (and the mode follows)", () => {
  const c = cfg();
  const rank: Record<Mode, number> = { conserve: 0, balanced: 1, push: 2 };
  const all = USED.flatMap((used) => HOURS_LEFT.map((h) => plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(used, h)] })));
  all.sort((a, b) => a.allowedRate! - b.allowedRate!);
  for (let i = 1; i < all.length; i++) {
    assert.ok(idx(all[i]!.effort) >= idx(all[i - 1]!.effort), `effort fell between ${all[i - 1]!.allowedRate} and ${all[i]!.allowedRate} points/h`);
    assert.ok(rank[all[i]!.mode!] >= rank[all[i - 1]!.mode!], "mode fell as the budget rose");
  }
  assert.equal(all[0]!.effort, c.minEffort);
  assert.equal(all[all.length - 1]!.effort, c.maxEffort);
});

test("sweep with a measured burn: the same guarantees hold when the rate comes from snapshots", () => {
  const c = cfg();
  for (const used of [10, 30, 50, 70, 80, 90]) for (const h of [12, 48, 96]) for (const burnPerHour of [0.2, 0.6, 1.5]) {
    const before = Math.max(0, used - burnPerHour * 10);
    const snaps = [manual(before, h, NOW - 10 * HOUR), manual(used, h)];
    const p = plan({ provider: "claude", config: c, now: NOW, snapshots: snaps });
    if (used - before < 1) { assert.equal(p.basis, "schedule"); continue; }
    assert.equal(p.basis, "burn");
    assert.ok(Math.abs(p.burnRate! - (used - before) / 10) < 1e-9);
    assert.ok(Math.abs(p.projection!.planned - 95) < 1e-6);
    // At the baseline the burn simply continues.
    assert.ok(Math.abs(p.projection!.atCurrent - Math.min(100, used + p.burnRate! * h)) < 1e-6);
    if (c.effortCost[p.effort!] <= p.affordable!) assert.ok(p.projection!.atRecommended <= 95 + 1e-6);
    else assert.equal(p.effort, c.minEffort);
  }
});

test("the same holds with working-hours weights and for Codex's levels", () => {
  const work = { days: [1, 2, 3, 4, 5], fromMin: 9 * 60, toMin: 24 * 60 % 1440, offWeight: 0.3, tz: "Europe/Istanbul" };
  for (const provider of ["claude", "codex"] as const) {
    const c = cfg({ work }, provider);
    for (const used of [0, 20, 45, 80, 96]) for (const h of [5, 30, 100, 165]) {
      const snap: Snapshot = { ...manual(used, h), provider };
      const p = plan({ provider, config: c, now: NOW, snapshots: [snap] });
      assert.equal(p.status, "ok");
      assert.ok(p.weightedHoursLeft! < h && p.weightedHoursLeft! > 0);
      if (used <= 95) assert.ok(Math.abs(p.projection!.planned - 95) < 1e-6);
      assert.ok((PROVIDER_EFFORTS[provider] as readonly string[]).includes(p.effort!));
    }
  }
});

// ───────────── a week lived under the planner ─────────────

/** Re-plan every `every` hours, burn at the recommended effort in between, and return where the window ends. */
function live(startUsed: number, hoursLeft: number, unitPerHour: number, every = 3): { end: number; efforts: Set<string> } {
  const c = cfg();
  const reset = NOW + hoursLeft * HOUR;
  let used = startUsed;
  let prev = null as { mode: Mode; effort: Effort; since: number; unitBurn?: number } | null;
  const snaps: Snapshot[] = [];
  const efforts = new Set<string>();
  for (let t = NOW; t < reset; t += HOUR) {
    snaps.push({ ts: t, provider: "claude", source: "codex-log", weekly: { usedPct: used, resetAt: reset }, fiveHour: null });
    if ((t - NOW) % (every * HOUR) === 0) {
      const p = plan({ provider: "claude", config: c, now: t, snapshots: snaps, prev });
      // What pace-cmd.ts keeps between ticks: when the effort took over, and the last measured unit burn.
      const unitBurn: number | undefined = p.basis === "burn" ? p.unitBurn! : prev?.unitBurn;
      prev = { mode: p.mode!, effort: p.effort!, since: prev && prev.effort === p.effort ? prev.since : t, ...(unitBurn !== undefined ? { unitBurn } : {}) };
      efforts.add(p.effort!);
    }
    used = Math.min(100, used + unitPerHour * c.effortCost[prev!.effort]);
  }
  return { end: used, efforts };
}

test("lived out, the owner's 80% example stays at medium and ends the week at or under the ceiling for a burn medium can hold", () => {
  // Someone who at `high` burns 0.45 points/h (0.3 at medium): unchanged, 80% + 48h would pass 100%; at medium it ends ~94%.
  const { end, efforts } = live(80, 48, 0.3);
  assert.ok(end <= 97, `ended at ${end.toFixed(1)}%, never past the ceiling`);
  assert.ok(end >= 91, `ended at ${end.toFixed(1)}%, close to the 95% target`);
  assert.ok(efforts.has("medium") && [...efforts].every((e) => idx(e as Effort) >= idx("medium")), `never below the default minimum (saw ${[...efforts].join(",")})`);
});

test("a burn from before the effort changed is not attributed to the new effort; the last measured unit is carried", () => {
  const c = cfg();
  // Ten hours at `low` burning 0.25 points/h, then pace moved to `medium` one hour ago.
  const snaps = [manual(80, 48, NOW - 10 * HOUR), manual(82.25, 48, NOW - HOUR), manual(82.5, 48)].map((s) => ({ ...s, weekly: { usedPct: s.weekly!.usedPct, resetAt: NOW + 48 * HOUR } }));
  const naive = plan({ provider: "claude", config: c, now: NOW, snapshots: snaps, prev: { mode: "conserve", effort: "medium" } });
  assert.equal(naive.basis, "burn", "without `since` the whole lookback is charged to medium");
  const careful = plan({ provider: "claude", config: c, now: NOW, snapshots: snaps, prev: { mode: "conserve", effort: "medium", since: NOW - HOUR, unitBurn: 0.5 } });
  assert.equal(careful.basis, "carried");
  assert.equal(careful.unitBurn, 0.5);
  assert.ok(careful.affordable! < naive.affordable!, "the carried unit does not make medium look cheaper than it is");
  // With neither a measurement nor a carried unit it falls back to the even-week assumption.
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: snaps, prev: { mode: "conserve", effort: "medium", since: NOW - HOUR } }).basis, "schedule");
});

test("lived out, the owner's 30% example is pushed up to what the highest allowed effort can spend", () => {
  // At `high` this person would end at 30 + 72 × 0.45 = 62%: pace raises the effort.
  const { end, efforts } = live(30, 72, 0.3);
  assert.ok(end > 62 + 10, `ended at ${end.toFixed(1)}%, well above the 62% of an unchanged week`);
  assert.ok(end <= 97);
  assert.ok(efforts.has("xhigh") || efforts.has("max"), "with no maxEffort set the top of the tool's range is open");
});

test("lived out over a grid of starts, the ceiling is never crossed when the minimum effort can fit", () => {
  const minCost = cfg().effortCost[cfg().minEffort];
  for (const used of [0, 25, 50, 75, 90]) for (const h of [24, 72, 150]) for (const unit of [0.2, 0.5, 1]) {
    const lowestPossible = used + unit * minCost * h;
    const { end } = live(used, h, unit);
    if (lowestPossible <= 95) assert.ok(end <= 97 + 1e-9, `${used}% / ${h}h / unit ${unit}: ended at ${end.toFixed(1)}%`);
    assert.ok(end >= Math.min(95, used + unit * minCost * h) - 6, `${used}% / ${h}h / unit ${unit}: ended at ${end.toFixed(1)}%`);
  }
});

// ───────────── hysteresis ─────────────

test("a ratio near a boundary does not flap between modes", () => {
  const c = cfg();
  // affordable = allowedRate ÷ (evenRate ÷ cost(high)); pick used so that ratio ≈ 0.88: inside the conserve exit band.
  const even = 95 / 168;
  const usedFor = (ratio: number): number => 95 - ratio * even * 48;
  const fresh = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(0.88), 48)] });
  assert.equal(fresh.mode, "balanced");
  const held = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(0.88), 48)], prev: { mode: "conserve", effort: "medium" } });
  assert.equal(held.mode, "conserve", "0.88 is not yet far enough above 0.85 to leave conserve");
  const left = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(0.93), 48)], prev: { mode: "conserve", effort: "medium" } });
  assert.equal(left.mode, "balanced");
  const push = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.12), 48)], prev: { mode: "push", effort: "high" } });
  assert.equal(push.mode, "push", "1.12 is not yet far enough below 1.15 to leave push");
});

test("effort steps up only with room to spare, and steps down at once when holding would cross the ceiling", () => {
  const c = cfg();
  const even = 95 / 168;
  const usedFor = (affordable: number): number => 95 - affordable * (even / 1.5) * 48;
  // 1.52 affords `high` (1.5) on a fresh start, but not yet with the 5% margin when coming from medium.
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.52), 48)] }).effort, "high");
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.52), 48)], prev: { mode: "balanced", effort: "medium" } }).effort, "medium");
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.6), 48)], prev: { mode: "balanced", effort: "medium" } }).effort, "high");
  // Just under `high`'s cost: held while the projection stays under the ceiling…
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.46), 48)], prev: { mode: "balanced", effort: "high" } }).effort, "high");
  // …and dropped when it is clearly unaffordable.
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(usedFor(1.2), 48)], prev: { mode: "balanced", effort: "high" } }).effort, "medium");
});

// ───────────── edges ─────────────

test("no data, stale data, a clock in the past, a passed reset and a missing reset give no recommendation", () => {
  const c = cfg();
  const none = plan({ provider: "claude", config: c, now: NOW, snapshots: [] });
  assert.equal(none.status, "no-data");
  assert.equal(none.effort, null);
  assert.equal(none.mode, null);
  assert.match(planSummary(none), /no recommendation/);

  // Another provider's readings are not this provider's data.
  const other: Snapshot = { ...manual(50, 48), provider: "codex" };
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [other] }).status, "no-data");

  const measured: Snapshot = { ...manual(50, 48, NOW - 7 * HOUR), source: "claude-statusline" };
  const stale = plan({ provider: "claude", config: c, now: NOW, snapshots: [measured] });
  assert.equal(stale.status, "stale");
  assert.equal(stale.effort, null);
  assert.equal(stale.usedPct, 50, "the old number is still shown, just not acted on");
  // A typed-in number is trusted for a day, not six hours.
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, 48, NOW - 7 * HOUR)] }).status, "ok");
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, 48, NOW - 25 * HOUR)] }).status, "stale");
  assert.equal(plan({ provider: "claude", config: cfg({ staleHours: 12 }), now: NOW, snapshots: [measured] }).status, "ok");

  const future = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, 48, NOW + HOUR)] });
  assert.equal(future.status, "clock");
  assert.equal(future.effort, null);
  // A minute or two of skew between machines is not a broken clock.
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, 48, NOW + 60_000)] }).status, "ok");

  const passed = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, -1, NOW - 2 * HOUR)] });
  assert.equal(passed.status, "reset-passed");
  assert.equal(passed.effort, null);

  const noReset: Snapshot = { ts: NOW, provider: "claude", source: "manual", weekly: { usedPct: 50, resetAt: null }, fiveHour: null };
  assert.equal(plan({ provider: "claude", config: c, now: NOW, snapshots: [noReset] }).status, "no-reset");

  // With a schedule, a reading from before the last scheduled reset belongs to the previous window.
  const sched = cfg({ reset: parseSchedule("sat 12:00", "UTC")!, manualStaleHours: 48 });
  const old: Snapshot = { ...noReset, ts: NOW - 20 * HOUR };
  assert.equal(plan({ provider: "claude", config: sched, now: NOW, snapshots: [old] }).status, "reset-passed");
  assert.equal(plan({ provider: "claude", config: sched, now: NOW, snapshots: [{ ...noReset, ts: NOW - 5 * HOUR }] }).status, "ok");
});

test("at the extremes: nothing used, everything used, past the ceiling, minutes left", () => {
  const c = cfg();
  const zero = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(0, 167)] });
  assert.equal(zero.mode, "balanced", "a fresh window on an even schedule needs no change");
  assert.equal(zero.effort, "high");
  const full = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(100, 48)] });
  assert.equal(full.mode, "conserve");
  assert.equal(full.effort, c.minEffort);
  assert.equal(full.remainingPct, 0);
  assert.equal(full.projection!.planned, 100);
  const over = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(96, 48)] });
  assert.equal(over.effort, c.minEffort, "between the target and the ceiling only the reserve is left");
  assert.match(over.reason, /target is reached/);
  const minutes = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(50, 0.1)] });
  assert.equal(minutes.mode, "push");
  assert.equal(minutes.effort, c.maxEffort);
  assert.ok(Number.isFinite(minutes.allowedRate!));
});

test("the target can never sit above the ceiling, and the bounds are respected", () => {
  const p = plan({ provider: "claude", config: cfg({ targetPct: 99, reservePct: 5 }), now: NOW, snapshots: [manual(40, 60)] });
  assert.equal(p.targetPct, 95);
  assert.equal(p.ceilingPct, 95);
  assert.ok(p.projection!.planned <= 95 + 1e-9);
  const bounded = cfg({ minEffort: "medium", maxEffort: "high" });
  assert.equal(plan({ provider: "claude", config: bounded, now: NOW, snapshots: [manual(94, 100)] }).effort, "medium");
  assert.equal(plan({ provider: "claude", config: bounded, now: NOW, snapshots: [manual(1, 20)] }).effort, "high");
  // When even the lowest allowed effort does not fit, the plan says when the ceiling is reached instead of pretending.
  const tight = plan({ provider: "claude", config: bounded, now: NOW, snapshots: [manual(90, 100)] });
  assert.equal(tight.effort, "medium");
  assert.ok(tight.projection!.atRecommended > 97);
  assert.ok(tight.projection!.exhaustsAt! > NOW && tight.projection!.exhaustsAt! < NOW + 100 * HOUR);
  assert.match(tight.reason, /hit the ceiling before the reset/);
  assert.match(tight.warning!, /^tavana \d\d\.\d\d \d\d:\d\d varılır$/);
});

test("5-hour window: used up → lowest effort; burning fast → caps the weekly answer; a rolled-over window is ignored", () => {
  const c = cfg();
  const base = manual(30, 72);
  const exhausted: Snapshot = { ...base, fiveHour: { usedPct: 98, resetAt: NOW + 2 * HOUR } };
  const p = plan({ provider: "claude", config: c, now: NOW, snapshots: [exhausted] });
  assert.equal(p.fiveHour!.exhausted, true);
  assert.equal(p.effort, c.minEffort);
  assert.equal(p.mode, "conserve");
  assert.match(p.reason, /5-hour window is used up/);

  // Not exhausted and no burn known: the weekly answer stands.
  const calm = plan({ provider: "claude", config: c, now: NOW, snapshots: [{ ...base, fiveHour: { usedPct: 40, resetAt: NOW + 2 * HOUR } }] });
  assert.equal(calm.fiveHour!.capped, false);
  assert.equal(calm.mode, "push");

  // 40 points of the short window in the last hour, 4 hours to go: the weekly push is capped.
  const earlier: Snapshot = { ...manual(29, 72, NOW - HOUR), fiveHour: { usedPct: 20, resetAt: NOW + 4 * HOUR } };
  const fast: Snapshot = { ...base, fiveHour: { usedPct: 60, resetAt: NOW + 4 * HOUR } };
  const capped = plan({ provider: "claude", config: c, now: NOW, snapshots: [earlier, fast] });
  assert.equal(capped.fiveHour!.capped, true);
  assert.ok(idx(capped.effort) < idx(calm.effort));
  assert.match(capped.reason, /capped by the 5-hour window/);

  // The short window already reset: its old number says nothing.
  const rolled = plan({ provider: "claude", config: c, now: NOW, snapshots: [{ ...base, fiveHour: { usedPct: 99, resetAt: NOW - HOUR } }] });
  assert.equal(rolled.fiveHour, null);
  assert.equal(rolled.mode, "push");
  // And with fiveHour off it is not looked at.
  assert.equal(plan({ provider: "claude", config: cfg({ fiveHour: false }), now: NOW, snapshots: [exhausted] }).fiveHour, null);
});

test("burn: a reading from the previous window, a falling number or too short a span is not a rate", () => {
  const c = cfg();
  const prevWindow: Snapshot = { ts: NOW - 5 * HOUR, provider: "claude", source: "claude-statusline", weekly: { usedPct: 99, resetAt: NOW - HOUR }, fiveHour: null };
  const a = plan({ provider: "claude", config: c, now: NOW, snapshots: [prevWindow, manual(3, 167)] });
  assert.equal(a.burnRate, null);
  assert.equal(a.basis, "schedule");
  const short = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(40, 48, NOW - 20 * 60_000), manual(45, 48)] });
  assert.equal(short.burnRate, null);
  const tiny = plan({ provider: "claude", config: c, now: NOW, snapshots: [manual(44.5, 48, NOW - 5 * HOUR), manual(45, 48)] });
  assert.equal(tiny.basis, "schedule", "half a point is below what the tools' whole percents can resolve");
  assert.ok(tiny.burnRate! > 0);
});

// ───────────── config ─────────────

test("paceConfig: off by default, documented defaults, malformed values keep the default and are named", () => {
  const d = paceConfig({}, "Europe/Istanbul");
  assert.equal(d.enabled, false);
  assert.equal(d.tz, "Europe/Istanbul");
  assert.deepEqual(d.problems, []);
  assert.equal(d.providers.claude.targetPct, 95);
  assert.equal(d.providers.claude.reservePct, 3);
  assert.equal(d.providers.claude.reset, null);
  assert.equal(d.providers.claude.fiveHour, true);
  assert.equal(d.providers.codex.maxEffort, "xhigh");
  assert.equal(d.providers.claude.minEffort, "medium", "default minimum");
  assert.equal(d.providers.codex.minEffort, "medium");
  assert.equal(d.providers.claude.maxEffort, "max", "no maxEffort set: the top of the tool's range");
  assert.equal(d.providers.claude.maxEffortSet, false);
  assert.equal(topEffort("claude"), "max");
  assert.equal(topEffort("codex"), "xhigh");
  assert.equal(paceConfig(null).enabled, false);
  assert.equal(paceConfig({ pace: { enabled: "yes" } }).enabled, false, "only the boolean true turns it on");
  assert.equal(paceConfig({ pace: { enabled: true } }).enabled, true);

  const c = paceConfig({
    pace: {
      enabled: true, timezone: "Europe/Istanbul", work: { days: ["mon", "sal", "wed"], hours: "09:00-24:00", offWeight: 0.3 },
      claude: { reset: "tue 03:00", target: 90, reserve: 5, minEffort: "medium", maxEffort: "high", baseline: "high", fiveHour: false, staleHours: 12, models: { conserve: "sonnet" } },
      codex: { reset: "auto", maxEffort: "max", target: 500, effortCost: { low: 2, medium: 1 }, apply: false, models: { push: "x; rm -rf" } },
    },
  });
  assert.equal(c.enabled, true);
  assert.deepEqual(c.providers.claude.reset, { weekday: 2, hour: 3, minute: 0, tz: "Europe/Istanbul" });
  assert.equal(c.providers.claude.targetPct, 90);
  assert.equal(c.providers.claude.reservePct, 5);
  assert.equal(c.providers.claude.minEffort, "medium");
  assert.equal(c.providers.claude.fiveHour, false);
  assert.deepEqual(c.providers.claude.work, { days: [1, 2, 3], fromMin: 540, toMin: 0, offWeight: 0.3, tz: "Europe/Istanbul" });
  assert.deepEqual(c.providers.claude.models, { conserve: "sonnet" });
  assert.equal(c.providers.codex.maxEffort, "xhigh", "Codex has no max level");
  assert.equal(c.providers.codex.targetPct, 95);
  assert.equal(c.providers.codex.apply, false);
  assert.deepEqual(c.providers.codex.models, {}, "a model name with shell syntax is refused");
  assert.equal(c.providers.codex.effortCost.low, 0.5, "a cost table that does not rise is refused whole");
  assert.equal(c.problems.length, 4);

  const flipped = paceConfig({ pace: { claude: { minEffort: "xhigh", maxEffort: "low" } } });
  assert.equal(flipped.providers.claude.minEffort, "low");
  assert.equal(flipped.providers.claude.maxEffort, "low");
  assert.equal(paceConfig({ pace: { timezone: "Mars/Olympus" } }, "UTC").tz, "UTC");
  assert.equal(paceConfig({ pace: [] }).problems.length, 1);
});

test("paceConfig: maxEffort is a hard cap only when the operator wrote it; a default minimum never beats it", () => {
  const set = paceConfig({ pace: { claude: { maxEffort: "high" }, codex: { maxEffort: "medium" } } });
  assert.equal(set.providers.claude.maxEffort, "high");
  assert.equal(set.providers.claude.maxEffortSet, true);
  assert.equal(set.providers.claude.minEffort, "medium");
  assert.equal(set.providers.codex.maxEffortSet, true);
  // maxEffort below the default minimum: the cap wins, quietly (the operator never wrote a minimum).
  const low = paceConfig({ pace: { claude: { maxEffort: "low" } } });
  assert.equal(low.providers.claude.maxEffort, "low");
  assert.equal(low.providers.claude.minEffort, "low");
  assert.deepEqual(low.problems, []);
  // An invalid maxEffort is not "set": the top level stays open.
  const bad = paceConfig({ pace: { codex: { maxEffort: "max" }, claude: { maxEffort: "turbo" } } });
  assert.equal(bad.providers.codex.maxEffort, "xhigh");
  assert.equal(bad.providers.codex.maxEffortSet, false);
  assert.equal(bad.providers.claude.maxEffortSet, false);
  assert.equal(bad.problems.length, 2);
  // The operator's own lower minimum is honoured.
  assert.equal(paceConfig({ pace: { claude: { minEffort: "low" } } }).providers.claude.minEffort, "low");
});

test("property: never below minEffort, never above a maxEffort the operator set, the top level open when none is set", () => {
  const settings: Array<{ min?: Effort; max?: Effort }> = [{}, { min: "low" }, { max: "high" }, { max: "low" }, { min: "high", max: "xhigh" }, { min: "low", max: "max" }];
  for (const provider of ["claude", "codex"] as const) for (const s of settings) {
    const raw = { ...(s.min ? { minEffort: s.min } : {}), ...(s.max ? { maxEffort: s.max } : {}) };
    const c = paceConfig({ pace: { [provider]: raw } }).providers[provider];
    const seen = new Set<Effort>();
    for (const used of USED) for (const h of HOURS_LEFT) {
      const snap: Snapshot = { ...manual(used, h), provider };
      const p = plan({ provider, config: c, now: NOW, snapshots: [snap] });
      assert.ok(idx(p.effort) >= idx(c.minEffort), `${provider} ${JSON.stringify(s)} ${used}%/${h}h: ${p.effort} is below ${c.minEffort}`);
      if (c.maxEffortSet) assert.ok(idx(p.effort) <= idx(c.maxEffort), `${provider} ${JSON.stringify(s)}: ${p.effort} is above the operator's cap ${c.maxEffort}`);
      assert.ok((PROVIDER_EFFORTS[provider] as readonly string[]).includes(p.effort!));
      seen.add(p.effort!);
    }
    if (!s.max) assert.ok(seen.has(topEffort(provider)), `${provider}: with no maxEffort the top level ${topEffort(provider)} is reachable (saw ${[...seen].join(",")})`);
    else assert.ok(seen.has(c.maxEffort) || idx(c.maxEffort) <= idx(c.minEffort), `${provider}: the cap itself is reachable`);
  }
});
