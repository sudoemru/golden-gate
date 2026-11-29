import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCandidates } from "./distill-parse.ts";

const allowed = new Set([1, 2, 3]);
const ok = (over: Record<string, unknown> = {}) => ({
  kind: "fact", content: "runs tests with node --test", confidence: 0.8, sourceEventIds: [1], ...over,
});

test("a well-formed candidate citing a real event is accepted", () => {
  const r = parseCandidates(JSON.stringify([ok()]), allowed);
  assert.equal(r.accepted.length, 1);
  assert.deepEqual(r.accepted[0]!.sourceEventIds, [1]);
  assert.equal(r.accepted[0]!.kind, "fact");
});

test("a candidate with no sources is rejected, not stored on faith", () => {
  const r = parseCandidates(JSON.stringify([ok({ sourceEventIds: [] })]), allowed);
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0]!.reason, /source/i);
});

test("an invented event id is rejected — a citation must point at something", () => {
  const r = parseCandidates(JSON.stringify([ok({ sourceEventIds: [999] })]), allowed);
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0]!.reason, /not in this batch|unknown/i);
});

test("a partly-invented citation list is rejected whole, not silently trimmed", () => {
  // Keeping the real half would turn a half-hallucinated claim into a cited
  // one, which is worse than dropping it.
  const r = parseCandidates(JSON.stringify([ok({ sourceEventIds: [1, 999] })]), allowed);
  assert.equal(r.accepted.length, 0);
});

test("an unknown kind is rejected rather than demoted to 'fact'", () => {
  const r = parseCandidates(JSON.stringify([ok({ kind: "vibes" })]), allowed);
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0]!.reason, /kind/i);
});

test("an out-of-range confidence is clamped, because a scale slip is not a lie", () => {
  assert.equal(parseCandidates(JSON.stringify([ok({ confidence: 42 })]), allowed).accepted[0]!.confidence, 0.5);
  assert.equal(parseCandidates(JSON.stringify([ok({ confidence: -3 })]), allowed).accepted[0]!.confidence, 0.5);
  assert.equal(parseCandidates(JSON.stringify([ok({ confidence: "high" })]), allowed).accepted[0]!.confidence, 0.5);
});

test("empty or novel-length content is rejected", () => {
  assert.equal(parseCandidates(JSON.stringify([ok({ content: "" })]), allowed).accepted.length, 0);
  assert.equal(parseCandidates(JSON.stringify([ok({ content: "   " })]), allowed).accepted.length, 0);
  assert.equal(parseCandidates(JSON.stringify([ok({ content: "x".repeat(600) })]), allowed).accepted.length, 0);
});

test("content is trimmed but otherwise kept verbatim", () => {
  const r = parseCandidates(JSON.stringify([ok({ content: "  uses pnpm  " })]), allowed);
  assert.equal(r.accepted[0]!.content, "uses pnpm");
});

test("malformed JSON rejects everything and says why", () => {
  const r = parseCandidates("I think the repo uses pnpm!", allowed);
  assert.equal(r.accepted.length, 0);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0]!.reason, /json/i);
});

test("a model that fences its JSON is still understood", () => {
  const r = parseCandidates("```json\n" + JSON.stringify([ok()]) + "\n```", allowed);
  assert.equal(r.accepted.length, 1);
});

test("a thinking model's reasoning preamble does not cost us the answer", () => {
  // Measured against a real local model: qwen3 emits a <think> block — in
  // whatever language it likes — and only then the JSON. Parsing the whole
  // response threw every well-formed, correctly-cited fact away.
  const raw = "<think>\nLet me consider each event…\n</think>\n\n" + JSON.stringify([ok()]);
  assert.equal(parseCandidates(raw, allowed).accepted.length, 1);
});

test("prose before the array is skipped, not treated as failure", () => {
  const raw = "Here are the durable facts I found:\n" + JSON.stringify([ok()]) + "\nHope that helps.";
  assert.equal(parseCandidates(raw, allowed).accepted.length, 1);
});

test("prose with no array at all is still a clean rejection", () => {
  const r = parseCandidates("I could not find anything durable in this log.", allowed);
  assert.equal(r.accepted.length, 0);
  assert.match(r.rejected[0]!.reason, /json/i);
});

test("a model that wraps its array in an object is still understood", () => {
  const r = parseCandidates(JSON.stringify({ facts: [ok()] }), allowed);
  assert.equal(r.accepted.length, 1);
});

test("good and bad candidates in one response are separated, not all-or-nothing", () => {
  const r = parseCandidates(JSON.stringify([ok(), ok({ sourceEventIds: [] })]), allowed);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected.length, 1);
});

test("a duplicated citation collapses rather than rejecting the candidate", () => {
  const r = parseCandidates(JSON.stringify([ok({ sourceEventIds: [1, 1, 2] })]), allowed);
  assert.deepEqual(r.accepted[0]!.sourceEventIds, [1, 2]);
});

test("a non-integer source id is rejected", () => {
  assert.equal(parseCandidates(JSON.stringify([ok({ sourceEventIds: ["1"] })]), allowed).accepted.length, 0);
  assert.equal(parseCandidates(JSON.stringify([ok({ sourceEventIds: [1.5] })]), allowed).accepted.length, 0);
});

test("an empty batch of allowed ids accepts nothing", () => {
  // Nothing can be cited, so nothing can be learned. Silence, not invention.
  const r = parseCandidates(JSON.stringify([ok()]), new Set<number>());
  assert.equal(r.accepted.length, 0);
});
