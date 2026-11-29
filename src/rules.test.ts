import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { PROMOTE_AT, RuleStore } from "./rules.ts";
import { rmTree } from "./fs.testkit.ts";

/** A memory backed by evidence from N distinct sessions. */
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-rule-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const memories = new MemoryStore(ledger);
  const rules = new RuleStore(ledger);
  const evidence = (sessions: string[]) =>
    sessions.map((s) =>
      ledger.append({ agent: "claude-code", sessionId: s, eventType: "PostToolUse", toolName: "Bash",
        cwd: "/p", payload: { tool_input: { command: "npm test" } } }).id,
    );
  const remember = (content: string, sessions: string[], scope = "/p") =>
    memories.add({ kind: "fact", content, scope, confidence: 0.8, sourceEventIds: evidence(sessions) });
  return { ledger, memories, rules, remember, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a fact seen in enough INDEPENDENT sessions becomes a candidate", () => {
  const f = fixture();
  const m = f.remember("tests run with node --test", ["s1", "s2", "s3"]);
  const c = f.rules.candidates();
  assert.equal(c.length, 1);
  assert.equal(c[0]!.memory.id, m.id);
  assert.equal(c[0]!.sessions, 3);
  f.cleanup();
});

test("one session repeating itself is repetition, not evidence", () => {
  // Three events from the same session do not make a candidate. Independence
  // is the whole signal.
  const f = fixture();
  f.remember("tests run with node --test", ["s1", "s1", "s1"]);
  assert.equal(f.rules.candidates().length, 0);
  f.cleanup();
});

test("the threshold is exactly PROMOTE_AT sessions", () => {
  const f = fixture();
  f.remember("below", Array.from({ length: PROMOTE_AT - 1 }, (_, i) => `s${i}`));
  f.remember("at", Array.from({ length: PROMOTE_AT }, (_, i) => `t${i}`));
  const names = f.rules.candidates().map((c) => c.memory.content);
  assert.deepEqual(names, ["at"]);
  f.cleanup();
});

test("promotion is explicit, and a promoted memory stops being a candidate", () => {
  const f = fixture();
  const m = f.remember("prefers zsh", ["a", "b", "c"]);
  assert.equal(f.rules.candidates().length, 1);
  const g = f.rules.promote(m.id, "confirmed by hand");
  assert.equal(g.memory.id, m.id);
  assert.equal(g.note, "confirmed by hand");
  assert.equal(f.rules.candidates().length, 0, "promoted rules leave the candidate list");
  assert.deepEqual([...f.rules.goldenIds()], [m.id]);
  f.cleanup();
});

test("a memory below the threshold can still be promoted by a human", () => {
  // The threshold gates what the tool PROPOSES, not what the operator may
  // decide. A rule the operator knows to be true from one session is theirs
  // to promote.
  const f = fixture();
  const m = f.remember("never deploy on Friday", ["only-once"]);
  assert.equal(f.rules.candidates().length, 0);
  f.rules.promote(m.id);
  assert.equal(f.rules.all().length, 1);
  f.cleanup();
});

test("promoting a memory that does not exist is refused", () => {
  const f = fixture();
  assert.throws(() => f.rules.promote(9999), /no memory #9999/);
  f.cleanup();
});

test("a superseded memory cannot be promoted, and a promoted one that gets superseded drops out", () => {
  // A rule that has been replaced is not a rule.
  const f = fixture();
  const old = f.remember("uses npm", ["a", "b", "c"]);
  const fresh = f.remember("uses pnpm", ["d", "e", "f"]);
  f.rules.promote(old.id);
  const receipt = f.ledger.append({ agent: "test", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } });
  f.memories.supersede(old.id, fresh.id, receipt.id);
  assert.equal(f.rules.all().length, 0, "the superseded golden rule no longer stands");
  assert.throws(() => f.rules.promote(old.id), /superseded by/);
  f.cleanup();
});

test("demote removes the tier and reports honestly when there was nothing", () => {
  const f = fixture();
  const m = f.remember("x", ["a", "b", "c"]);
  f.rules.promote(m.id);
  assert.equal(f.rules.demote(m.id), true);
  assert.equal(f.rules.demote(m.id), false);
  assert.equal(f.rules.all().length, 0);
  f.cleanup();
});

test("promoting again updates the note instead of duplicating", () => {
  const f = fixture();
  const m = f.remember("x", ["a", "b", "c"]);
  f.rules.promote(m.id, "first");
  f.rules.promote(m.id, "second");
  const all = f.rules.all();
  assert.equal(all.length, 1);
  assert.equal(all[0]!.note, "second");
  f.cleanup();
});

test("candidates and golden rules can be scoped to a project", () => {
  const f = fixture();
  f.remember("in A", ["a", "b", "c"], "/A");
  const inB = f.remember("in B", ["d", "e", "f"], "/B");
  assert.equal(f.rules.candidates("/A").length, 1);
  assert.equal(f.rules.candidates("/B").length, 1);
  f.rules.promote(inB.id);
  assert.equal(f.rules.all("/A").length, 0);
  assert.equal(f.rules.all("/B").length, 1);
  f.cleanup();
});

test("sessionsOf counts independent sessions for any memory", () => {
  const f = fixture();
  const m = f.remember("x", ["a", "a", "b"]);
  assert.equal(f.rules.sessionsOf(m.id), 2);
  f.cleanup();
});
