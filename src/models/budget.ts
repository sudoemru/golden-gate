/**
 * The model layer's budget (ADR-036 §10) — in this slice a CALL COUNT per UTC day.
 *
 * It is a VOLUME cap. It does not bound money, tokens or a subscription's quota, and nothing here says it does; the dollar
 * budget (worst-case reservation) arrives with the first remote provider.
 *
 * Receipts:
 *   ModelCallStarted   the reservation — written only while today's count is under the cap, in one BEGIN IMMEDIATE
 *                      (Ledger.reserveUnder), so six racing callers with a cap of two get exactly two.
 *   ModelCallReleased  the reservation is given back: the call was refused before anything was sent.
 *   (ModelCall         the outcome, written by ask.ts — it does not change the count.)
 * A caller that dies between Started and its outcome leaves the reservation COUNTED: the safe direction.
 *
 * Fail-closed (K12): no ledger, an unreadable count, or a clock behind the ledger → no call.
 */
import type { EventInput, Ledger } from "../ledger.ts";

export const RESERVED = "ModelCallStarted";
export const RELEASED = "ModelCallReleased";
/** The newest ledger event may be at most this far ahead of the wall clock (clock drift between processes is normal; a day is not). */
export const MAX_CLOCK_BEHIND_MS = 5 * 60_000;

/** `[since, until)` of the UTC day `now` falls in, as ISO strings comparable with `events.ts`. */
export function utcDay(now: Date): { day: string; since: string; until: string } {
  const day = now.toISOString().slice(0, 10);
  const start = Date.parse(`${day}T00:00:00.000Z`);
  return { day, since: new Date(start).toISOString(), until: new Date(start + 86_400_000).toISOString() };
}

export type Reservation =
  | { ok: true; id: number; day: string; used: number; cap: number }
  | { ok: false; why: "cap" | "clock" | "ledger"; used: number | null; cap: number; message: string };

/** Reserve one call of today's `cap`. `event` is the ModelCallStarted receipt to write (no prompt or answer text in it). */
export function reserveModelCall(ledger: Ledger | null, cap: number, event: Omit<EventInput, "eventType">, now: Date = new Date()): Reservation {
  if (!Number.isInteger(cap) || cap < 0) return { ok: false, why: "ledger", used: null, cap, message: "the call limit is not a whole number — no call" };
  if (!ledger) return { ok: false, why: "ledger", used: null, cap, message: "the ledger cannot be opened, so the call cannot be counted — no call" };
  const { day, since, until } = utcDay(now);
  try {
    const r = ledger.reserveUnder({ event: { ...event, eventType: RESERVED }, count: RESERVED, release: RELEASED, since, until, cap, now, maxAheadMs: MAX_CLOCK_BEHIND_MS });
    if (r.ok) return { ok: true, id: r.event.id, day, used: r.used, cap };
    if (r.why === "clock") return { ok: false, why: "clock", used: r.used, cap, message: "this machine's clock is behind the ledger's newest event — the daily count cannot be trusted, no call" };
    return { ok: false, why: "cap", used: r.used, cap, message: `the daily call limit is reached: ${r.used} of ${cap} calls used today (UTC); it resets at 00:00 UTC (limits.perDayCalls in models.json)` };
  } catch {
    return { ok: false, why: "ledger", used: null, cap, message: "the call could not be counted in the ledger — no call" };
  }
}

/**
 * Give a reservation back: nothing was sent for it. Not across midnight — a release written on the next UTC day would
 * lower THAT day's count, so the reservation simply stays counted on its own day. Never throws; a release that cannot be
 * written leaves the call counted.
 */
export function releaseModelCall(ledger: Ledger, r: { id: number; day: string }, why: string, base: Omit<EventInput, "eventType" | "payload">, now: Date = new Date()): boolean {
  if (utcDay(now).day !== r.day) return false;
  try { ledger.append({ ...base, eventType: RELEASED, payload: { reservation: r.id, why: why.slice(0, 40) } }, { ts: now.toISOString() }); return true; } catch { return false; }
}

/** Calls counted today (reservations minus releases), or null when the ledger cannot say. Read-only. */
export function modelCallsToday(ledger: Ledger, now: Date = new Date()): number | null {
  try {
    const { since, until } = utcDay(now);
    const inDay = (type: string): number => ledger.ofTypeAfter(type, 0).filter((e) => e.ts >= since && e.ts < until).length;
    return Math.max(0, inDay(RESERVED) - inDay(RELEASED));
  } catch { return null; }
}

// ── money: the worst-case reservation of a remote call (ADR-036 §10) ────────────────────────────────────────────────
//
//   inputTokens~ = ceil(requestBytes / 4 × 1.25)                  an ESTIMATE (bytes÷4 plus a quarter), written with "~"
//   worst        = inputTokens~ × in/1M + max_tokens × out/1M      max_tokens is sent with every request: the hard cap
//   accepted  ⇔  worst ≤ perCallUsd
//             ∧  charged(this session, last 24 h) + worst ≤ perSessionUsd
//             ∧  charged(this UTC day)            + worst ≤ perDayUsd
//             ∧  calls today < perDayCalls                           — all in ONE BEGIN IMMEDIATE (Ledger.appendIf)
//
// What a reservation is CHARGED at, read back from the receipts:
//   released (nothing was sent)                         0
//   outcome with a known cost (ModelCall.costUsd ≥ 0)   that cost — a provider's 4xx refusal is a known 0
//   anything else                                       the full reservation: still running, the caller died, the answer
//                                                       broke off, the provider reported no usage. Unknown is never 0.
//
// The promise is the ADR's: no call is ACCEPTED past the ceilings known at that moment. It is not "the bill never exceeds
// the ceiling": the input side is an estimate, and a provider's invoice is the provider's.

/** A day and a session window are both read from this far back. */
const SESSION_WINDOW_MS = 24 * 3_600_000;
const OUTCOME = "ModelCall";

export type Price = { in: number; out: number };
export type UsdCaps = { perCallUsd: number; perSessionUsd: number; perDayUsd: number };

/** The most this request can cost under `price`, and the input-token estimate behind it. */
export function worstCaseUsd(requestBytes: number, maxTokens: number, price: Price): { inputTokensEstimate: number; worstUsd: number } {
  const inputTokensEstimate = Math.ceil((requestBytes / 4) * 1.25);
  return { inputTokensEstimate, worstUsd: (inputTokensEstimate * price.in + maxTokens * price.out) / 1_000_000 };
}

/** What a call that reported its tokens cost under `price`. */
export const costUsd = (inputTokens: number, outputTokens: number, price: Price): number => (inputTokens * price.in + outputTokens * price.out) / 1_000_000;

type Reader = { ofTypeSince: (eventType: string, sinceIso: string) => Array<{ id: number; ts: string; sessionId: string; payload: string | null }> };
const parsePayload = (p: string | null): Record<string, unknown> => { try { return p ? JSON.parse(p) as Record<string, unknown> : {}; } catch { return {}; } };
const amount = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);

export type SpendView = { dayUsd: number; sessionUsd: number; /** Of `dayUsd`, the part that is a reservation and not a known cost (running, abandoned or unknown). */ dayReservedUsd: number; callsToday: number };

/** What is charged right now, from the receipts. Pure over `read`; used inside the reservation's transaction and for display. */
export function spendFrom(read: Reader, sessionId: string, now: Date): SpendView {
  const { since: dayStart, until: dayEnd } = utcDay(now);
  const windowStart = new Date(now.getTime() - SESSION_WINDOW_MS).toISOString();
  const from = dayStart < windowStart ? dayStart : windowStart;
  const released = new Set<number>();
  for (const e of read.ofTypeSince(RELEASED, from)) { const r = parsePayload(e.payload).reservation; if (typeof r === "number") released.add(r); }
  const known = new Map<number, number>();
  for (const e of read.ofTypeSince(OUTCOME, from)) { const p = parsePayload(e.payload); const c = amount(p.costUsd); if (typeof p.reservation === "number" && c !== null) known.set(p.reservation, c); }
  const started = read.ofTypeSince(RESERVED, from);
  let dayUsd = 0, sessionUsd = 0, dayReservedUsd = 0, callsToday = 0, releasedToday = 0;
  for (const e of started) {
    const inDay = e.ts >= dayStart && e.ts < dayEnd;
    if (inDay) { callsToday++; if (released.has(e.id)) releasedToday++; }
    const reserved = amount(parsePayload(e.payload).reservedUsd);
    if (reserved === null || released.has(e.id)) continue; // a local call reserves no money; a released one charges none
    const cost = known.get(e.id);
    const charged = cost ?? reserved;
    if (inDay) { dayUsd += charged; if (cost === undefined) dayReservedUsd += reserved; }
    if (e.sessionId === sessionId && e.ts >= windowStart) sessionUsd += charged;
  }
  return { dayUsd, sessionUsd, dayReservedUsd, callsToday: Math.max(0, callsToday - releasedToday) };
}

export type SpendReservation =
  | { ok: true; id: number; day: string; used: number; cap: number; reservedUsd: number; dayUsd: number; sessionUsd: number }
  | { ok: false; why: "cap" | "clock" | "ledger" | "usd-call" | "usd-session" | "usd-day"; used: number | null; cap: number; message: string; worstUsd: number; dayUsd?: number; sessionUsd?: number };

const usd = (n: number): string => `$${n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2)}`;
/** Float sums of cents: a hair of slack so 0.1 + 0.2 ≤ 0.3 holds. */
const EPS = 1e-9;

/**
 * Reserve one REMOTE call: its worst case against the three money ceilings and one call of the daily call cap, decided
 * and written in one write transaction. `event` is the ModelCallStarted receipt (no prompt or answer text in it); the
 * reservation's amount and the price date are added to its payload here.
 */
export function reserveModelSpend(ledger: Ledger | null, q: { caps: UsdCaps; callCap: number; worstUsd: number; priceAsOf: string; sessionId: string; event: Omit<EventInput, "eventType"> }, now: Date = new Date()): SpendReservation {
  const { caps, callCap, worstUsd } = q;
  const base = { cap: callCap, worstUsd };
  const sane = (n: number): boolean => typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!sane(caps.perCallUsd) || !sane(caps.perSessionUsd) || !sane(caps.perDayUsd) || !Number.isInteger(callCap) || callCap < 0) return { ok: false, why: "ledger", used: null, ...base, message: "the limits are not readable numbers — no call" };
  if (!Number.isFinite(worstUsd) || worstUsd <= 0) return { ok: false, why: "ledger", used: null, ...base, message: "the call's worst-case cost could not be computed (no usable price) — no call" };
  if (!ledger) return { ok: false, why: "ledger", used: null, ...base, message: "the ledger cannot be opened, so the call can be neither counted nor budgeted — no call" };
  // The one check that needs no ledger: a single call bigger than the per-call ceiling.
  if (worstUsd > caps.perCallUsd + EPS) return { ok: false, why: "usd-call", used: null, ...base, message: `this call could cost up to ~${usd(worstUsd)}; the per-call limit is ${usd(caps.perCallUsd)} (limits.perCallUsd) — not sent. A shorter prompt or a lower --max-tokens lowers the worst case` };
  const { day } = utcDay(now);
  let seen: SpendView | null = null;
  try {
    const payload = { ...(q.event.payload as Record<string, unknown>), reservedUsd: worstUsd, priceAsOf: q.priceAsOf };
    const r = ledger.appendIf<"cap" | "usd-session" | "usd-day">({
      event: { ...q.event, payload, eventType: RESERVED }, now, maxAheadMs: MAX_CLOCK_BEHIND_MS,
      allow: (read) => {
        seen = spendFrom(read, q.sessionId, now);
        if (!(seen.callsToday < callCap)) return { ok: false, why: "cap" };
        if (seen.sessionUsd + worstUsd > caps.perSessionUsd + EPS) return { ok: false, why: "usd-session" };
        if (seen.dayUsd + worstUsd > caps.perDayUsd + EPS) return { ok: false, why: "usd-day" };
        return { ok: true };
      },
    });
    const s = seen as SpendView | null;
    if (r.ok) return { ok: true, id: r.event.id, day, used: (s?.callsToday ?? 0) + 1, cap: callCap, reservedUsd: worstUsd, dayUsd: (s?.dayUsd ?? 0) + worstUsd, sessionUsd: (s?.sessionUsd ?? 0) + worstUsd };
    const view = { used: s?.callsToday ?? null, ...base, ...(s ? { dayUsd: s.dayUsd, sessionUsd: s.sessionUsd } : {}) };
    if (r.why === "clock") return { ok: false, why: "clock", ...view, message: "this machine's clock is behind the ledger's newest event — the day's spend cannot be trusted, no call" };
    if (r.why === "cap") return { ok: false, why: "cap", ...view, message: `the daily call limit is reached: ${s?.callsToday ?? "?"} of ${callCap} calls used today (UTC); it resets at 00:00 UTC (limits.perDayCalls in models.json)` };
    if (r.why === "usd-session") return { ok: false, why: "usd-session", ...view, message: `this session has ${usd(s?.sessionUsd ?? 0)} charged or reserved in the last 24 hours; this call could add up to ~${usd(worstUsd)}, over the per-session limit of ${usd(caps.perSessionUsd)} (limits.perSessionUsd) — not sent` };
    return { ok: false, why: "usd-day", ...view, message: `today (UTC) has ${usd(s?.dayUsd ?? 0)} charged or reserved; this call could add up to ~${usd(worstUsd)}, over the daily limit of ${usd(caps.perDayUsd)} (limits.perDayUsd) — not sent. It resets at 00:00 UTC` };
  } catch {
    return { ok: false, why: "ledger", used: null, ...base, message: "the call could not be budgeted in the ledger — no call" };
  }
}

/** Today's and this session's charged spend, for display. Null when the ledger cannot say. Read-only. */
export function modelSpend(ledger: Ledger, sessionId: string, now: Date = new Date()): SpendView | null {
  try {
    const read: Reader = { ofTypeSince: (type, since) => ledger.ofTypeAfter(type, 0).filter((e) => e.ts >= since) };
    return spendFrom(read, sessionId, now);
  } catch { return null; }
}
