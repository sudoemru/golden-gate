import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { NoteStore, closeoutDecision, isKind, KINDS, MIN_EVENTS_TO_OWE, RECEIPT_WINDOW } from "./notes.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture(events = 0, sessionId = "s1") {
  const dir = mkdtempSync(join(tmpdir(), "og-note-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (let i = 0; i < events; i++) {
    ledger.append({ agent: "claude-code", sessionId, eventType: "PostToolUse", toolName: "Read", payload: { i } });
  }
  return { ledger, store: new NoteStore(ledger), cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a note carries the events that produced it", () => {
  // This is the whole difference from a plain scratchpad. "I had trouble here"
  // is a claim; the same sentence with the six tool calls behind it is evidence.
  const f = fixture(10);
  const n = f.store.add({ kind: "friction", content: "the build had to be run three times", sessionId: "s1" });
  assert.equal(n.sourceEventIds.length, RECEIPT_WINDOW);
  assert.deepEqual(n.sourceEventIds, [...n.sourceEventIds].sort((a, b) => a - b));
  // The tail of the session, because friction is noticed after it happens.
  assert.equal(n.sourceEventIds.at(-1), 10);
  f.cleanup();
});

test("a session with fewer events than the window cites all of them", () => {
  const f = fixture(3);
  assert.equal(f.store.add({ kind: "bug", content: "x", sessionId: "s1" }).sourceEventIds.length, 3);
  f.cleanup();
});

test("a note in a session with no events is still recorded", () => {
  // A note with no receipt is weaker, not invalid. Refusing it would lose the
  // note; memories are different because a memory asserts a fact about the world.
  const f = fixture(0);
  const n = f.store.add({ kind: "idea", content: "distil nightly", sessionId: "fresh" });
  assert.deepEqual(n.sourceEventIds, []);
  f.cleanup();
});

test("an empty note is refused", () => {
  const f = fixture(10);
  assert.throws(() => f.store.add({ kind: "friction", content: "   ", sessionId: "s1" }), /something in it/);
  f.cleanup();
});

test("notes come back newest first, with their sources", () => {
  const f = fixture(10);
  f.store.add({ kind: "friction", content: "first", sessionId: "s1" });
  f.store.add({ kind: "praise", content: "second", area: "distill", sessionId: "s1" });
  const all = f.store.all();
  assert.equal(all[0]!.content, "second");
  assert.equal(all[0]!.area, "distill");
  assert.equal(all[1]!.sourceEventIds.length, RECEIPT_WINDOW);
  f.cleanup();
});

test("every documented kind is accepted and nothing else is", () => {
  for (const k of KINDS) assert.ok(isKind(k));
  assert.equal(isKind("annoyance"), false);
  assert.equal(isKind(""), false);
});

// ── the closeout ─────────────────────────────────────────────────────────────

test("a substantial session with no note is held open", () => {
  const d = closeoutDecision({ sessionId: "s1", events: 40, alreadyNoted: false });
  assert.equal(d.block, true);
  assert.match(d.block ? d.message : "", /rougher than it should have been/);
  // The way out must be in the message. A block with no instruction is a wall.
  assert.match(d.block ? d.message : "", /opengate note friction/);
});

test("it asks once per session, not forever", () => {
  const d = closeoutDecision({ sessionId: "s1", events: 40, alreadyNoted: true });
  assert.equal(d.block, false);
});

test("a trivial session owes nothing", () => {
  // Blocking someone who ran one command teaches them the block is noise.
  const d = closeoutDecision({ sessionId: "s1", events: MIN_EVENTS_TO_OWE - 1, alreadyNoted: false });
  assert.equal(d.block, false);
  assert.equal(d.block === false ? d.reason : "", "too small");
});

test("no session id never blocks", () => {
  // The recorder is fail-open by contract. A closeout that cannot identify the
  // session must not take the operator's turn hostage over it.
  assert.equal(closeoutDecision({ sessionId: null, events: 999, alreadyNoted: false }).block, false);
});

test("hasNote and eventCount answer per session, not globally", () => {
  const f = fixture(10, "s1");
  f.ledger.append({ agent: "claude-code", sessionId: "s2", eventType: "PostToolUse", toolName: "Read" });
  f.store.add({ kind: "praise", content: "good", sessionId: "s1" });
  assert.equal(f.store.hasNote("s1"), true);
  assert.equal(f.store.hasNote("s2"), false);
  assert.equal(f.store.eventCount("s1"), 10);
  assert.equal(f.store.eventCount("s2"), 1);
  f.cleanup();
});

test("recording unfinished work discharges the closeout too", () => {
  // Two independent blocks would teach people to resent both. The mechanism
  // survives only while it is cheap to satisfy, and unfinished work is the
  // thing most worth keeping anyway.
  const d = closeoutDecision({ sessionId: "s1", events: 40, alreadyNoted: false, leftTask: true });
  assert.equal(d.block, false);
});

test("the closeout offers the todo route, not only the note route", () => {
  const d = closeoutDecision({ sessionId: "s1", events: 40, alreadyNoted: false });
  assert.match(d.block ? d.message : "", /opengate todo/);
});


// ── decisions ────────────────────────────────────────────────────────────────

test("a decision is a note kind, and its content carries the because", async () => {
  // The operator's `is ret` productised: what was decided, and why, so that
  // six months on nobody reopens the same argument from zero.
  const { isKind, KINDS, decisionContent } = await import("./notes.ts");
  assert.equal(isKind("decision"), true);
  assert.ok((KINDS as readonly string[]).includes("decision"));
  const c = decisionContent("use FTS5 for search", "no key, no network, and embeddings erased distinct facts");
  assert.match(c, /use FTS5 for search/);
  assert.match(c, /because/i);
  assert.match(c, /no key, no network/);
});
