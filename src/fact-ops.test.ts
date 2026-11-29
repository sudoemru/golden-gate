import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { applyRecite, correctFact, planRecite, planRescope, applyRescope, projectRoot, reciteHash, rescopeHash, supersedeFact } from "./fact-ops.ts";
import { summarize } from "./gate.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-factops-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const e = ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "npm test" } }, cwd: "/repo" });
  const store = new MemoryStore(ledger);
  const add = (content: string, scope = "/repo") => store.add({ kind: "fact", content, scope, confidence: 0.5, sourceEventIds: [e.id] });
  return { dir, ledger, store, add, eventId: e.id };
}
const who = { agent: "test", sessionId: "s", cwd: "/repo" };

test("supersede retires the old fact, leaves a receipt, and the receipt names both ids and the reason", () => {
  const { ledger, store, add } = fixture();
  const a = add("Seven adapters."), b = add("Eight adapters.");
  const r = supersedeFact(ledger, store, a.id, b.id, { ...who, because: "count was corrected" });
  assert.equal(r.ok, true);
  assert.equal(store.get(a.id)!.supersededBy, b.id);
  const receipt = ledger.scanAll().find((e) => e.eventType === "FactSuperseded")!;
  assert.deepEqual(JSON.parse(receipt.payload!), { old: a.id, by: b.id, because: "count was corrected", via: "operator" });
  assert.equal(store.get(a.id)!.invalidatedByEvent, receipt.id);
  ledger.close();
});

test("a failed supersession projection rolls its receipt back too", () => {
  const { ledger, store, add } = fixture();
  const a = add("old"), b = add("new");
  const original = store.supersedeInTransaction.bind(store);
  store.supersedeInTransaction = () => { throw new Error("forced projection failure"); };
  assert.throws(() => supersedeFact(ledger, store, a.id, b.id, who), /forced projection failure/);
  store.supersedeInTransaction = original;
  assert.equal(store.get(a.id)!.supersededBy, null);
  assert.equal(store.get(a.id)!.invalidatedByEvent, null);
  assert.equal(ledger.scanAll().filter((event) => event.eventType === "FactSuperseded").length, 0);
  ledger.close();
});

test("supersede refuses what would corrupt the chain, and writes nothing when it refuses", () => {
  const { ledger, store, add } = fixture();
  const a = add("A"), b = add("B"), c = add("C");
  supersedeFact(ledger, store, a.id, b.id, who);
  const before = ledger.scanAll().length;
  assert.match((supersedeFact(ledger, store, a.id, c.id, who) as { why: string }).why, /already superseded/);
  assert.match((supersedeFact(ledger, store, b.id, b.id, who) as { why: string }).why, /itself/);
  assert.match((supersedeFact(ledger, store, c.id, a.id, who) as { why: string }).why, /no longer stands/);
  assert.match((supersedeFact(ledger, store, c.id, 9999, who) as { why: string }).why, /no fact #9999/);
  assert.equal(ledger.scanAll().length, before);
  ledger.close();
});

test("correct writes a new fact that cites the old receipts AND the correction, then retires the old one", () => {
  const { ledger, store, add, eventId } = fixture();
  const wrong = add("The project has 1138 passing tests.");
  const r = correctFact(ledger, store, wrong.id, "The project had 1128 passing tests.", { ...who, because: "receipt says 1128" });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const fresh = store.get(r.newId)!;
  assert.equal(fresh.content, "The project had 1128 passing tests.");
  assert.equal(fresh.scope, "/repo");
  assert.ok(fresh.sourceEventIds.includes(eventId));
  const receipt = ledger.scanAll().find((e) => e.eventType === "FactCorrected")!;
  assert.ok(fresh.sourceEventIds.includes(receipt.id));
  assert.equal(store.get(wrong.id)!.supersededBy, r.newId);
  assert.equal(store.get(wrong.id)!.invalidatedByEvent, receipt.id);
  assert.deepEqual(store.current("/repo").map((m) => m.id), [r.newId]);
  ledger.close();
});

test("correct refuses an empty statement, a secret, and a fact that no longer stands", () => {
  const { ledger, store, add } = fixture();
  const a = add("A"), b = add("B");
  supersedeFact(ledger, store, a.id, b.id, who);
  assert.equal(correctFact(ledger, store, b.id, "   ", who).ok, false);
  assert.equal(correctFact(ledger, store, b.id, "key is sk-" + "A1".repeat(12), who).ok, false);
  assert.equal(correctFact(ledger, store, a.id, "new", who).ok, false);
  assert.equal(store.current().length, 1);
  ledger.close();
});

test("a worktree is its project: by structure for .claude/worktrees, by the .git file for a sibling worktree", () => {
  const { dir } = fixture();
  assert.equal(projectRoot("/repo/.claude/worktrees/agent-a1"), "/repo");
  assert.equal(projectRoot("/repo/.claude/worktrees/agent-a1/src/deep"), "/repo");
  assert.equal(projectRoot("/repo"), "/repo");
  assert.equal(projectRoot("global"), "global");
  const main = join(dir, "main"), wt = join(dir, "main-wt-x");
  mkdirSync(join(main, ".git", "worktrees", "x"), { recursive: true });
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "x")}\n`);
  assert.equal(projectRoot(wt), main);
  assert.equal(projectRoot(join(dir, "gone-wt")), join(dir, "gone-wt"));
  // Git for Windows spells the gitdir with forward slashes; the answer comes back in this platform's form.
  const wt2 = join(dir, "main-wt-fwd");
  mkdirSync(join(main, ".git", "worktrees", "fwd"), { recursive: true });
  mkdirSync(wt2);
  writeFileSync(join(wt2, ".git"), `gitdir: ${join(main, ".git", "worktrees", "fwd").replace(/\\/g, "/")}\n`);
  assert.equal(projectRoot(wt2), main);
});

test("a subdirectory is its repository: the nearest .git above wins, a worktree's subdirectory folds to the main repo, no repo above stays itself", () => {
  const { dir } = fixture();
  const repo = join(dir, "sub-repo"), wt = join(dir, "sub-repo-wt");
  mkdirSync(join(repo, ".git", "worktrees", "y"), { recursive: true });
  mkdirSync(join(repo, "docs", "plans"), { recursive: true });
  mkdirSync(join(wt, "src"), { recursive: true });
  writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "y")}\n`);
  assert.equal(projectRoot(join(repo, "docs", "plans")), repo);
  // A directory that is gone still folds, as long as an ancestor holds the marker.
  assert.equal(projectRoot(join(repo, "docs", "deleted", "deeper")), repo);
  assert.equal(projectRoot(join(wt, "src")), repo);
  // A nested repository is its own project, not its parent's.
  mkdirSync(join(repo, "vendor", "lib", ".git"), { recursive: true });
  assert.equal(projectRoot(join(repo, "vendor", "lib", "src")), join(repo, "vendor", "lib"));
  assert.equal(projectRoot(join(dir, "no-repo", "deep")), join(dir, "no-repo", "deep"));
});

test("rescope is a plan first; applying it moves standing AND superseded facts and leaves one receipt", () => {
  const { ledger, store, add } = fixture();
  add("in main");
  const w1 = add("in worktree", "/repo/.claude/worktrees/agent-a1");
  const w2 = add("in dead sibling", "/gone/repo-wt-3");
  const plan = planRescope(store, { map: { "/gone/repo-wt-3": "/repo" } });
  assert.deepEqual(plan.moves, [
    { from: "/gone/repo-wt-3", to: "/repo", facts: 1 },
    { from: "/repo/.claude/worktrees/agent-a1", to: "/repo", facts: 1 },
  ]);
  assert.equal(store.get(w1.id)!.scope, "/repo/.claude/worktrees/agent-a1");
  const done = applyRescope(ledger, store, plan, who);
  assert.equal(done.facts, 2);
  assert.equal(store.get(w1.id)!.scope, "/repo");
  assert.equal(store.get(w2.id)!.scope, "/repo");
  const receipt = ledger.scanAll().filter((e) => e.eventType === "FactsRescoped");
  assert.equal(receipt.length, 1);
  assert.deepEqual(JSON.parse(receipt[0]!.payload!).moves, plan.moves);
  assert.equal(planRescope(store, {}).moves.length, 0);
  ledger.close();
});

test("distillation files a worktree's facts under the project, not the worktree", async () => {
  const { scopeOfSources } = await import("./distill.ts");
  const ev = (id: number, cwd: string) => ({
    id, ts: "2026-09-20T00:00:00.000Z", agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
    payload: "{}", payloadBytes: 2, cwd, prevHash: "0", hash: String(id),
  });
  assert.equal(scopeOfSources([ev(1, "/repo/.claude/worktrees/agent-a1"), ev(2, "/repo/.claude/worktrees/agent-b2")], "(mixed)"), "/repo");
  assert.equal(scopeOfSources([ev(1, "/repo/.claude/worktrees/agent-a1"), ev(2, "/repo")], "(mixed)"), "/repo");
  assert.equal(scopeOfSources([ev(1, "/other")], "(mixed)"), "/other");
});

// ── recite: a fact that cites only the gate's decision is moved onto the call the gate decided ──

function gated() {
  const f = fixture();
  const call = (sessionId: string, command: string) => ({
    gate: f.ledger.append({ agent: "test", sessionId, eventType: "GateDecision", toolName: "Bash", payload: { decision: "allow", summary: summarize("Bash", { command }) }, cwd: "/repo" }),
    input: { agent: "test", sessionId, eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command }, tool_response: "ok" }, cwd: "/repo" },
  });
  const cite = (content: string, ids: number[]) => f.store.add({ kind: "fact", content, scope: "/repo", confidence: 0.5, sourceEventIds: ids });
  return { ...f, call, cite };
}

test("recite maps a gate citation to the call it decided — matched by what was called, so parallel calls do not cross", () => {
  const f = gated();
  // Two calls in flight at once: gate A, gate B, then the results arrive B first.
  const a = f.call("s", "npm test"), b = f.call("s", "git status");
  const postB = f.ledger.append(b.input), postA = f.ledger.append(a.input);
  const other = f.call("other-session", "npm test");
  f.ledger.append(other.input);
  const fact = f.cite("Tests run with npm test", [a.gate.id]);
  const mixed = f.cite("Cites real evidence too", [b.gate.id, f.eventId]);
  const plan = planRecite(f.store, f.ledger.scanAll(), summarize);
  assert.deepEqual(plan.moves, [{ fact: fact.id, from: [a.gate.id], to: [postA.id] }]);
  assert.deepEqual(plan.unmapped, []);
  assert.ok(postB.id < postA.id && !plan.moves.some((m) => m.fact === mixed.id), "a fact with any real evidence is not touched");
  f.ledger.close();
});

test("recite leaves a fact alone unless EVERY gate citation maps; applying is one receipt, a new fact with the same words, the old one retired", () => {
  const f = gated();
  const a = f.call("s", "npm test"), lost = f.call("s", "rm -rf build");
  const postA = f.ledger.append(a.input); // the second call was denied: it never ran
  const whole = f.cite("Tests run with npm test", [a.gate.id]);
  const partial = f.cite("The build directory is removed before tests", [a.gate.id, lost.gate.id]);
  const plan = planRecite(f.store, f.ledger.scanAll(), summarize);
  assert.deepEqual(plan.moves.map((m) => m.fact), [whole.id]);
  assert.deepEqual(plan.unmapped, [{ fact: partial.id, gates: [lost.gate.id] }]);

  const done = applyRecite(f.ledger, f.store, plan, who);
  assert.equal(done.facts, 1);
  const receipts = f.ledger.scanAll().filter((e) => e.eventType === "FactsRecited");
  assert.equal(receipts.length, 1);
  const fresh = f.store.get(f.store.get(whole.id)!.supersededBy!)!;
  assert.equal(fresh.content, "Tests run with npm test");
  assert.equal(fresh.scope, "/repo");
  assert.deepEqual(f.store.sourcesOf(fresh.id).sort((x, y) => x - y), [postA.id, receipts[0]!.id]);
  assert.equal(f.store.get(whole.id)!.invalidatedByEvent, receipts[0]!.id);
  assert.equal(f.store.get(partial.id)!.supersededBy, null);
  assert.deepEqual(planRecite(f.store, f.ledger.scanAll(), summarize).moves, [], "a second run finds nothing to do");
  assert.equal(applyRecite(f.ledger, f.store, { moves: [], unmapped: [] }, who).facts, 0);
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "FactsRecited").length, 1, "an empty plan writes nothing");
  f.ledger.close();
});

test("a fact citing a future-dated event can still be superseded and corrected — its interval is empty, not an error", () => {
  const { ledger, store } = fixture();
  const ahead = ledger.append({ agent: "remote", sessionId: "r", eventType: "PostToolUse", toolName: "Read", cwd: "/repo" }, { ts: new Date(Date.now() + 3_600_000).toISOString() });
  const a = store.add({ kind: "fact", content: "from a clock that runs ahead", scope: "/repo", confidence: 0.5, sourceEventIds: [ahead.id] });
  const b = store.add({ kind: "fact", content: "its replacement", scope: "/repo", confidence: 0.5, sourceEventIds: [ahead.id] });
  assert.deepEqual(supersedeFact(ledger, store, a.id, b.id, who), { ok: true });
  const corrected = correctFact(ledger, store, b.id, "the corrected claim", who);
  assert.equal(corrected.ok, true);
  assert.equal(store.current("/repo").some((m) => m.id === a.id || m.id === b.id), false);
});

test("a member of a supersession cycle can be corrected: the new fact stands, the cycle stays retired; an ordinary superseded fact still refuses (30.09 review 3, finding 3)", () => {
  const { ledger, store, add } = fixture();
  const [a, b, c] = [add("A"), add("B"), add("C")];
  const ordinary = add("O"), by = add("P");
  supersedeFact(ledger, store, ordinary.id, by.id, who);
  for (const [o, n] of [[a, b], [b, c], [c, a]] as const) store.supersedeFromPeerInTransaction(o.id, n.id, ledger.append({ agent: "t", sessionId: "s", eventType: "SyncFactSuperseded", payload: {} }).id);
  assert.equal(store.cycles().length, 1);
  const done = correctFact(ledger, store, a.id, "fixed", who);
  assert.equal(done.ok, true);
  assert.deepEqual(store.current().map((m) => m.content).sort(), ["P", "fixed"]);
  assert.equal(store.get(a.id)!.supersededBy, b.id);
  assert.equal(store.cycles().length, 1);
  assert.equal(correctFact(ledger, store, ordinary.id, "x", who).ok, false);
  ledger.close();
});

test("rescope plan lock: the hash is stable, a matching --expect-plan applies, a changed state refuses and writes nothing, no flag still applies", () => {
  const { ledger, store, add } = fixture();
  add("in worktree", "/repo/.claude/worktrees/agent-a1");
  const plan = planRescope(store, {});
  const hash = rescopeHash(plan);
  assert.match(hash, /^[0-9a-f]{12}$/);
  assert.equal(rescopeHash(planRescope(store, {})), hash);
  // Another device syncs a fact in a new scope between preview and apply.
  add("synced in", "/repo/.claude/worktrees/agent-b2");
  const changed = planRescope(store, {});
  const refused = applyRescope(ledger, store, changed, who, hash);
  assert.equal(refused.facts, 0);
  assert.deepEqual(refused.refused, { expected: hash, current: rescopeHash(changed) });
  assert.equal(ledger.scanAll().filter((e) => e.eventType === "FactsRescoped").length, 0, "a refusal writes no receipt");
  assert.equal(planRescope(store, {}).moves.length, 2, "and moves nothing");
  const ok = applyRescope(ledger, store, changed, who, rescopeHash(changed));
  assert.equal(ok.facts, 2);
  assert.equal(ok.refused, undefined);
  assert.equal(JSON.parse(ledger.scanAll().find((e) => e.eventType === "FactsRescoped")!.payload!).plan, rescopeHash(changed));
  ledger.close();
});

test("rescope without --expect-plan keeps working and its receipt carries the plan hash", () => {
  const { ledger, store, add } = fixture();
  add("in worktree", "/repo/.claude/worktrees/agent-a1");
  const plan = planRescope(store, {});
  const done = applyRescope(ledger, store, plan, who);
  assert.equal(done.facts, 1);
  assert.equal(done.plan, rescopeHash(plan));
  assert.equal(JSON.parse(ledger.scanAll().find((e) => e.eventType === "FactsRescoped")!.payload!).plan, done.plan);
  ledger.close();
});

test("recite plan lock: matching hash applies, a state that changed refuses and writes nothing, the receipt carries the hash", () => {
  const f = gated();
  const a = f.call("s", "npm test");
  f.ledger.append(a.input);
  f.cite("Tests run with npm test", [a.gate.id]);
  const hash = reciteHash(planRecite(f.store, f.ledger.scanAll(), summarize));
  const b = f.call("s", "git status");
  f.ledger.append(b.input);
  f.cite("Status is read with git status", [b.gate.id]);
  const changed = planRecite(f.store, f.ledger.scanAll(), summarize);
  const refused = applyRecite(f.ledger, f.store, changed, who, hash);
  assert.equal(refused.facts, 0);
  assert.deepEqual(refused.refused, { expected: hash, current: reciteHash(changed) });
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "FactsRecited").length, 0);
  assert.equal(planRecite(f.store, f.ledger.scanAll(), summarize).moves.length, 2, "nothing moved");
  const ok = applyRecite(f.ledger, f.store, changed, who, reciteHash(changed));
  assert.equal(ok.facts, 2);
  assert.equal(JSON.parse(f.ledger.scanAll().find((e) => e.eventType === "FactsRecited")!.payload!).plan, reciteHash(changed));
  f.ledger.close();
});

test("recite without --expect-plan keeps working and reports the hash it applied", () => {
  const f = gated();
  const a = f.call("s", "npm test");
  f.ledger.append(a.input);
  f.cite("Tests run with npm test", [a.gate.id]);
  const plan = planRecite(f.store, f.ledger.scanAll(), summarize);
  const done = applyRecite(f.ledger, f.store, plan, who);
  assert.equal(done.facts, 1);
  assert.equal(done.plan, reciteHash(plan));
  f.ledger.close();
});
