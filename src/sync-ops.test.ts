import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { supersedeFact } from "./fact-ops.ts";
import { GoalStore } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { NoteStore } from "./notes.ts";
import { collectBrainOps, applyBrainOps, emptyBrainState } from "./sync-ops.ts";
import { TaskStore } from "./tasks.ts";
import { addMember, fingerprintOf, removeMember, roster } from "./team.ts";
import { rmTree } from "./fs.testkit.ts";

const WHO = { agent: "operator", sessionId: "s1", cwd: "/known/scope" };

function home(t: test.TestContext, name: string): { ledger: Ledger; path: string } {
  const path = mkdtempSync(join(tmpdir(), `og-sync-${name}-`));
  t.after(() => rmTree(path));
  return { path, ledger: new Ledger(join(path, "ledger.db")) };
}

test("brain ops replay through stores once and preserve origin attribution", (t) => {
  const a = home(t, "a");
  const b = home(t, "b");
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  const receipt = a.ledger.append({ agent: "codex", sessionId: "s1", eventType: "PostToolUse", cwd: "/known/scope", payload: { result: "evidence" } });
  const memories = new MemoryStore(a.ledger);
  const first = memories.add({ kind: "fact", content: "the first fact", scope: "/known/scope", confidence: 0.8, sourceEventIds: [receipt.id] });
  const second = memories.add({ kind: "fact", content: "the corrected fact", scope: "/known/scope", confidence: 1, sourceEventIds: [receipt.id] });
  assert.deepEqual(supersedeFact(a.ledger, memories, first.id, second.id, WHO), { ok: true });
  new NoteStore(a.ledger).add({ kind: "decision", content: "keep the receipts", sessionId: "s1" });
  const goal = new GoalStore(a.ledger).add({ content: "ship S0", scope: "/known/scope", sessionId: "s1" });
  const task = new TaskStore(a.ledger).add({ content: "write the engine", scope: "/known/scope", sessionId: "s1", goalId: goal.id });
  new TaskStore(a.ledger).close(task.id);
  new GoalStore(a.ledger).close(goal.id, "s1");

  const collected = collectBrainOps(a.ledger, "aaaaaaaa", emptyBrainState());
  assert.deepEqual(collected.ops.map((op) => op.type), [
    "FactAdded", "FactAdded", "NoteAdded", "GoalOpened", "TaskOpened", "FactSuperseded", "TaskClosed", "GoalClosed",
  ]);
  assert.equal(collected.events.length, 1);

  const state = emptyBrainState();
  const once = applyBrainOps(b.ledger, state, { device: "aaaaaaaa", seq: 1, name: "laptop-a", events: collected.events, ops: collected.ops });
  const twice = applyBrainOps(b.ledger, state, { device: "aaaaaaaa", seq: 1, name: "laptop-a", events: collected.events, ops: collected.ops });
  assert.deepEqual(once, { applied: 8, skipped: 0 });
  assert.deepEqual(twice, { applied: 0, skipped: 8 });
  assert.equal(new MemoryStore(b.ledger).all().length, 2);
  assert.equal(new MemoryStore(b.ledger).all()[0]?.supersededBy, 2);
  assert.equal(new NoteStore(b.ledger).all().length, 1);
  assert.equal(new TaskStore(b.ledger).all().at(0)?.closedAt !== null, true);
  assert.equal(new GoalStore(b.ledger).all().at(0)?.closedAt !== null, true);
  const imported = b.ledger.scanAll().filter((event) => event.agent.startsWith("device:laptop-a@aaaaaaaa"));
  assert.equal(imported.length, 9);
});

test("collected brain ops never echo imported entities", (t) => {
  const a = home(t, "origin");
  const b = home(t, "receiver");
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  const source = a.ledger.append({ agent: "codex", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } });
  new MemoryStore(a.ledger).add({ kind: "fact", content: "origin only", scope: "global", confidence: 1, sourceEventIds: [source.id] });
  const fromA = collectBrainOps(a.ledger, "aaaaaaaa", emptyBrainState());
  const bState = emptyBrainState();
  applyBrainOps(b.ledger, bState, { device: "aaaaaaaa", seq: 1, name: "a", events: fromA.events, ops: fromA.ops });
  const fromB = collectBrainOps(b.ledger, "bbbbbbbb", bState);
  assert.deepEqual(fromB.ops, []);
  assert.deepEqual(fromB.events, []);
});

// --- 29.09 review regressions (findings 2, 3, 5) --------------------------------

const A = "aaaaaaaa";
const B = "bbbbbbbb";
const at = "2026-09-29T08:00:00.000Z";
const noteOp = (id: number, content: string, device = A) => ({ type: "NoteAdded" as const, ref: { device, id }, kind: "decision" as const, content, area: null, sessionId: "s", createdAt: at });
const failsWith = (kind: string) => (err: unknown): boolean => (err as { kind?: string }).kind === kind;

test("an imported event lands as SyncEvent and can never replay as a roster row (finding 2)", (t) => {
  const b = home(t, "roster-b");
  t.after(() => b.ledger.close());
  const evil = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const grant = { name: "evil", fingerprint: fingerprintOf(evil), publicKey: evil, roles: ["approver:/", "device"] };
  applyBrainOps(b.ledger, emptyBrainState(), { device: A, seq: 1, name: "a", self: B, ops: [], events: [
    { ref: { device: A, id: 900 }, ts: at, agent: "x", sessionId: "s", eventType: "TeamMemberAdded", toolName: null, payload: grant, cwd: null },
  ] });
  const row = b.ledger.scanAll().find((event) => event.agent.startsWith("device:"))!;
  assert.equal(row.eventType, "SyncEvent");
  assert.equal((JSON.parse(row.payload!) as { eventType: string }).eventType, "TeamMemberAdded");
  assert.equal(roster(b.ledger).members.some((member) => member.name === "evil"), false);
  // Any imported row (team bundle, transcript import) carries a source_uuid; none may grant.
  b.ledger.append({ agent: "bundle", sessionId: "s", eventType: "TeamMemberAdded", payload: grant }, { sourceUuid: "0123456789abcdef:1" });
  assert.equal(roster(b.ledger).members.some((member) => member.name === "evil"), false);
});

test("ops that name the receiver's own entities resolve to its local ids and do not echo (finding 3)", (t) => {
  const a = home(t, "own-a");
  const b = home(t, "own-b");
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  const evidence = a.ledger.append({ agent: "codex", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } });
  const fact = new MemoryStore(a.ledger).add({ kind: "fact", content: "fact born on A", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  const goal = new GoalStore(a.ledger).add({ content: "goal born on A", sessionId: "s" });
  const task = new TaskStore(a.ledger).add({ content: "task born on A", sessionId: "s" });
  const fromA = collectBrainOps(a.ledger, A, emptyBrainState());
  const bState = emptyBrainState();
  applyBrainOps(b.ledger, bState, { device: A, seq: 1, name: "a", self: B, events: fromA.events, ops: fromA.ops });

  const onB = (refs: Record<string, number>, id: number): number => refs[`${A}:${id}`]!;
  const correction = new MemoryStore(b.ledger).add({ kind: "fact", content: "fact born on B citing A's receipt", scope: "global", confidence: 1, sourceEventIds: [onB(bState.refs.events, evidence.id)] });
  assert.deepEqual(supersedeFact(b.ledger, new MemoryStore(b.ledger), onB(bState.refs.facts, fact.id), correction.id, WHO), { ok: true });
  new TaskStore(b.ledger).close(onB(bState.refs.tasks, task.id));
  new GoalStore(b.ledger).close(onB(bState.refs.goals, goal.id));
  new TaskStore(b.ledger).add({ content: "task born on B under A's goal", sessionId: "s", goalId: onB(bState.refs.goals, goal.id) });
  const fromB = collectBrainOps(b.ledger, B, bState);

  const aState = fromA.state;
  applyBrainOps(a.ledger, aState, { device: B, seq: 1, name: "b", self: A, events: fromB.events, ops: fromB.ops });
  const memories = new MemoryStore(a.ledger);
  const imported = memories.all().find((m) => m.content === "fact born on B citing A's receipt")!;
  assert.deepEqual(imported.sourceEventIds, [evidence.id]);
  assert.equal(memories.get(fact.id)?.supersededBy, imported.id);
  assert.equal(new TaskStore(a.ledger).all().find((x) => x.id === task.id)?.closedAt !== null, true);
  assert.equal(new GoalStore(a.ledger).all().find((x) => x.id === goal.id)?.closedAt !== null, true);
  assert.equal(new TaskStore(a.ledger).all().find((x) => x.content === "task born on B under A's goal")?.goalId, goal.id);
  assert.deepEqual(collectBrainOps(a.ledger, A, aState).ops, []);
});

test("a record with an unresolvable reference writes nothing at all (finding 3)", (t) => {
  const b = home(t, "atomic-b");
  t.after(() => b.ledger.close());
  const before = b.ledger.scanAll().length;
  const ops = [noteOp(1, "must not land alone"), { type: "TaskClosed" as const, task: { device: "cccccccc", id: 7 }, closedAt: at }];
  assert.throws(() => applyBrainOps(b.ledger, emptyBrainState(), { device: A, seq: 1, name: "a", self: B, events: [], ops }), failsWith("unresolved"));
  assert.equal(new NoteStore(b.ledger).all().length, 0);
  assert.equal(b.ledger.scanAll().length, before);
});

test("re-applying a record whose state was never saved rebuilds refs from receipts and never echoes (finding 3)", (t) => {
  const a = home(t, "rebuild-a");
  const b = home(t, "rebuild-b");
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  const evidence = a.ledger.append({ agent: "codex", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } });
  new MemoryStore(a.ledger).add({ kind: "fact", content: "fact", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  new NoteStore(a.ledger).add({ kind: "decision", content: "note", sessionId: "s" });
  const goal = new GoalStore(a.ledger).add({ content: "goal", sessionId: "s" });
  new TaskStore(a.ledger).add({ content: "task", sessionId: "s", goalId: goal.id });
  const fromA = collectBrainOps(a.ledger, A, emptyBrainState());
  const input = { device: A, seq: 1, name: "a", self: B, events: fromA.events, ops: fromA.ops };
  const saved = emptyBrainState();
  applyBrainOps(b.ledger, saved, input);
  const lost = emptyBrainState(); // the process died before state.json was written
  assert.deepEqual(applyBrainOps(b.ledger, lost, input), { applied: 0, skipped: 4 });
  assert.deepEqual(lost.refs, saved.refs);
  assert.deepEqual(collectBrainOps(b.ledger, B, lost).ops, []);
});

test("a record creates entities only under its own device and never re-points a ref (finding 5)", (t) => {
  const b = home(t, "author-b");
  t.after(() => b.ledger.close());
  const state = emptyBrainState();
  const apply = (seq: number, ops: unknown[], events: unknown[] = []) =>
    applyBrainOps(b.ledger, state, { device: A, seq, name: "a", self: B, events: events as never[], ops: ops as never[] });
  assert.throws(() => apply(1, [noteOp(1, "claims to be C's note", "cccccccc")]), failsWith("refused"));
  apply(1, [noteOp(1, "first")]);
  assert.throws(() => apply(2, [noteOp(1, "re-pointed")]), failsWith("refused"));
  assert.throws(() => apply(3, [], [{ ref: { device: "cccccccc", id: 9 }, ts: at, agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: null, cwd: null }]), failsWith("refused"));
  assert.deepEqual(new NoteStore(b.ledger).all().map((note) => note.content), ["first"]);
  assert.equal(state.refs.notes[`${A}:1`], 1);
});

test("a peer's supersession commits with its receipt, closes the interval once and does not depend on arrival order", (t) => {
  const b = home(t, "supersede-b");
  t.after(() => b.ledger.close());
  const state = emptyBrainState();
  const evidence = { ref: { device: A, id: 900 }, ts: at, agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: { result: "evidence" }, cwd: null };
  const fact = (id: number) => ({ type: "FactAdded" as const, ref: { device: A, id }, kind: "fact" as const, content: `fact ${id} from A`, scope: "global", confidence: 1, citations: [{ device: A, id: 900 }], createdAt: at });
  const supersede = (old: number, by: number) => ({ type: "FactSuperseded" as const, old: { device: A, id: old }, by: { device: A, id: by }, at: "2099-01-01T00:00:00.000Z" });
  const record = (seq: number, ops: unknown[], events: unknown[] = []) => ({ device: A, seq, name: "a", self: B, events, ops }) as Parameters<typeof applyBrainOps>[2];
  applyBrainOps(b.ledger, state, record(1, [fact(1), fact(2), fact(3), fact(4)], [evidence]));
  const store = new MemoryStore(b.ledger);
  const local = (id: number): number => state.refs.facts[`${A}:${id}`]!;

  // B retires 1 by 2 itself; A's record retires 1 by 3. A:3 sorts after A:2, so 3 wins —
  // but 1 stopped standing at B's own receipt, and re-pointing does not move that.
  assert.deepEqual(supersedeFact(b.ledger, store, local(1), local(2), WHO), { ok: true });
  const firstRetirement = store.get(local(1))!.invalidatedByEvent;
  assert.notEqual(firstRetirement, null);
  applyBrainOps(b.ledger, state, record(2, [supersede(1, 3)]));
  assert.equal(store.get(local(1))!.supersededBy, local(3));
  assert.equal(store.get(local(1))!.invalidatedByEvent, firstRetirement);

  // A fresh retirement closes the interval at the sync receipt: the fact stands just before it, not at it.
  applyBrainOps(b.ledger, state, record(3, [supersede(2, 3)]));
  const receipt = b.ledger.scanAll().filter((event) => event.eventType === "SyncFactSuperseded").at(-1)!;
  assert.equal(store.get(local(2))!.invalidatedByEvent, receipt.id);
  assert.equal(store.at({ ts: receipt.ts, id: receipt.id - 1 }).some((m) => m.id === local(2)), true);
  assert.equal(store.at({ ts: receipt.ts, id: receipt.id }).some((m) => m.id === local(2)), false);

  // The replacement no longer stands on B (1 is retired): a peer's link is still applied, as on every other device.
  applyBrainOps(b.ledger, state, record(4, [supersede(4, 1)]));
  assert.equal(store.get(local(4))!.supersededBy, local(1));

  // Replaying a record finds its receipt: nothing is written twice.
  const before = b.ledger.scanAll().length;
  assert.deepEqual(applyBrainOps(b.ledger, state, record(3, [supersede(2, 3)])), { applied: 0, skipped: 1 });
  assert.equal(b.ledger.scanAll().length, before);

  // A fact that supersedes itself is refused before anything is written.
  assert.throws(() => applyBrainOps(b.ledger, state, record(5, [supersede(3, 3)])), failsWith("refused"));
  assert.equal(b.ledger.scanAll().length, before);
  assert.equal(store.get(local(3))!.supersededBy, null);
});

test("a close time that is not a real ISO instant refuses the record and closes nothing (review 2, finding 4)", (t) => {
  const b = home(t, "close-garbage");
  t.after(() => b.ledger.close());
  const state = emptyBrainState();
  const apply = (seq: number, ops: unknown[]) => applyBrainOps(b.ledger, state, { device: A, seq, name: "a", self: B, events: [], ops: ops as never[] });
  apply(1, [{ type: "TaskOpened", ref: { device: A, id: 1 }, content: "t", area: null, scope: null, sessionId: "s", goal: null, createdAt: at }]);
  for (const [i, closedAt] of ["not a date", "2024-02-01", "2024-02-01T00:00:00Z", ""].entries()) {
    assert.throws(() => apply(2 + i, [{ type: "TaskClosed", task: { device: A, id: 1 }, closedAt }]), failsWith("refused"));
  }
  assert.equal(new TaskStore(b.ledger).all()[0]!.closedAt, null);
});

test("an imported supersession keeps its origin time: as-of recall agrees on every device and in every arrival order (30.09 review 2, finding 3)", (t) => {
  const evidence = { ref: { device: A, id: 900 }, ts: "2024-01-01T00:00:00.000Z", agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: { result: "evidence" }, cwd: null };
  const fact = (id: number) => ({ type: "FactAdded" as const, ref: { device: A, id }, kind: "fact" as const, content: `fact ${id}`, scope: "global", confidence: 1, citations: [{ device: A, id: 900 }], createdAt: "2024-01-01T00:00:00.000Z" });
  const sup = (by: number, when: string) => ({ type: "FactSuperseded" as const, old: { device: A, id: 1 }, by: { device: A, id: by }, at: when });
  const late = sup(2, "2024-01-03T00:00:00.000Z"), early = sup(3, "2024-01-02T00:00:00.000Z");
  const cutoffs = ["2024-01-01T12:00:00.000Z", "2024-01-02T00:00:00.000Z", "2024-01-02T12:00:00.000Z", "2024-01-03T12:00:00.000Z"];
  const view = (orders: Array<typeof late[]>, name: string) => {
    const d = home(t, name);
    t.after(() => d.ledger.close());
    const state = emptyBrainState();
    const record = (seq: number, ops: unknown[], events: unknown[] = []) => ({ device: A, seq, name: "a", self: B, events, ops }) as Parameters<typeof applyBrainOps>[2];
    applyBrainOps(d.ledger, state, record(1, [fact(1), fact(2), fact(3)], [evidence]));
    orders.forEach((ops, i) => applyBrainOps(d.ledger, state, record(2 + i, ops)));
    const store = new MemoryStore(d.ledger);
    return cutoffs.map((ts) => store.at({ ts, id: Number.MAX_SAFE_INTEGER }).map((m) => m.content).sort());
  };
  const lateFirst = view([[late], [early]], "order-1");
  const earlyFirst = view([[early], [late]], "order-2");
  const together = view([[late, early]], "order-3");
  assert.deepEqual(lateFirst, earlyFirst);
  assert.deepEqual(lateFirst, together);
  // 1 stands until the EARLIEST retirement (01-02); it is gone at that instant and after.
  assert.deepEqual(lateFirst.map((names) => names.includes("fact 1")), [true, false, false, false]);
});

test("a device's published supersession carries its ledger time, and B recalls what A recalled", async (t) => {
  const a = home(t, "asof-a"), b = home(t, "asof-b");
  t.after(() => { a.ledger.close(); b.ledger.close(); });
  const evidence = a.ledger.append({ agent: "x", sessionId: "s", eventType: "PostToolUse", payload: { ok: true } }, { ts: "2024-01-01T00:00:00.000Z" });
  const store = new MemoryStore(a.ledger);
  const old = store.add({ kind: "fact", content: "old", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  const fresh = store.add({ kind: "fact", content: "fresh", scope: "global", confidence: 1, sourceEventIds: [evidence.id] });
  a.ledger.appendDerived(
    { agent: "operator", sessionId: "s", eventType: "FactSuperseded", payload: { old: old.id, by: fresh.id } },
    (_db, receipt) => store.supersedeInTransaction(old.id, fresh.id, receipt.id),
    { ts: "2024-01-02T00:00:00.000Z" },
  );
  const collected = collectBrainOps(a.ledger, A, emptyBrainState());
  const op = collected.ops.find((o) => o.type === "FactSuperseded")!;
  assert.equal((op as { at: string }).at, "2024-01-02T00:00:00.000Z");
  const state = emptyBrainState();
  applyBrainOps(b.ledger, state, { device: A, seq: 1, name: "a", self: B, events: collected.events as never[], ops: collected.ops as never[] });
  const cutoff = { ts: "2024-01-03T00:00:00.000Z", id: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(new MemoryStore(b.ledger).at(cutoff).map((m) => m.content), store.at(cutoff).map((m) => m.content));
});

test("a supersession without a valid time is refused and writes nothing", (t) => {
  const b = home(t, "badat-b");
  t.after(() => b.ledger.close());
  const state = emptyBrainState();
  const evidence = { ref: { device: A, id: 900 }, ts: at, agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: { result: "evidence" }, cwd: null };
  const fact = (id: number) => ({ type: "FactAdded" as const, ref: { device: A, id }, kind: "fact" as const, content: `fact ${id}`, scope: "global", confidence: 1, citations: [{ device: A, id: 900 }], createdAt: at });
  applyBrainOps(b.ledger, state, { device: A, seq: 1, name: "a", self: B, events: [evidence], ops: [fact(1), fact(2)] } as Parameters<typeof applyBrainOps>[2]);
  const before = b.ledger.scanAll().length;
  let seq = 2;
  for (const bad of [undefined, null, "", "yesterday", "2024-01-02", 5]) {
    const op = { type: "FactSuperseded", old: { device: A, id: 1 }, by: { device: A, id: 2 }, ...(bad === undefined ? {} : { at: bad }) };
    assert.throws(() => applyBrainOps(b.ledger, state, { device: A, seq: seq++, name: "a", self: B, events: [], ops: [op] } as never), failsWith("refused"));
  }
  assert.equal(b.ledger.scanAll().length, before);
  assert.equal(new MemoryStore(b.ledger).get(state.refs.facts[`${A}:1`]!)!.supersededBy, null);
});

// --- 30.09 review 3 (findings 1, 2) ----------------------------------------------

test("a peer's introduction of a revoked device does not re-add it and leaves a receipt (30.09 review 3, finding 1)", (t) => {
  const b = home(t, "revoked");
  t.after(() => b.ledger.close());
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
  addMember(b.ledger, { name: "dev-c", publicKey: key, roles: ["device"] });
  removeMember(b.ledger, "dev-c");
  assert.equal(roster(b.ledger).revoked.length, 1);
  const state = emptyBrainState();
  const result = applyBrainOps(b.ledger, state, { device: A, seq: 1, name: "a", self: B, events: [], ops: [{ type: "DeviceIntroduced", name: "dev-c", publicKey: key }] });
  assert.equal(result.applied, 1);
  assert.equal(roster(b.ledger).members.some((m) => m.fingerprint === fingerprintOf(key)), false);
  assert.equal(roster(b.ledger).revoked.length, 1);
  const refusal = b.ledger.scanAll().find((e) => e.eventType === "DeviceIntroductionRefused")!;
  assert.match(refusal.payload!, /revoked on this device/);
});

test("extended-year and signed-year times are refused (30.09 review 3, finding 2)", (t) => {
  const b = home(t, "years");
  t.after(() => b.ledger.close());
  const state = emptyBrainState();
  const apply = (seq: number, ops: unknown[]) => applyBrainOps(b.ledger, state, { device: A, seq, name: "a", self: B, events: [], ops: ops as never[] });
  apply(1, [{ type: "TaskOpened", ref: { device: A, id: 1 }, content: "t", area: null, scope: null, sessionId: "s", goal: null, createdAt: at }]);
  for (const [i, closedAt] of ["+275760-09-13T00:00:00.000Z", "-000001-01-01T00:00:00.000Z"].entries()) {
    assert.throws(() => apply(2 + i, [{ type: "TaskClosed", task: { device: A, id: 1 }, closedAt }]), failsWith("refused"));
  }
  assert.equal(new TaskStore(b.ledger).all()[0]!.closedAt, null);
});

test("an early supersession time is raised to the fact's start, and an early close to creation (30.09 review 3, finding 2)", (t) => {
  const evidence = { ref: { device: A, id: 900 }, ts: "2024-01-01T00:00:00.000Z", agent: "x", sessionId: "s", eventType: "PostToolUse", toolName: null, payload: { result: "evidence" }, cwd: null };
  const fact = (id: number) => ({ type: "FactAdded" as const, ref: { device: A, id }, kind: "fact" as const, content: `fact ${id}`, scope: "global", confidence: 1, citations: [{ device: A, id: 900 }], createdAt: "2024-01-01T00:00:00.000Z" });
  const d = home(t, "clamp");
  t.after(() => d.ledger.close());
  const state = emptyBrainState();
  const rec = (seq: number, ops: unknown[], events: unknown[] = []) => applyBrainOps(d.ledger, state, { device: A, seq, name: "a", self: B, events, ops } as never);
  rec(1, [
    fact(1), fact(2),
    { type: "TaskOpened", ref: { device: A, id: 1 }, content: "t", area: null, scope: null, sessionId: "s", goal: null, createdAt: "2024-01-05T00:00:00.000Z" },
  ], [evidence]);
  rec(2, [
    { type: "FactSuperseded", old: { device: A, id: 1 }, by: { device: A, id: 2 }, at: "0001-01-01T00:00:00.000Z" },
    { type: "TaskClosed", task: { device: A, id: 1 }, closedAt: "0001-01-01T00:00:00.000Z" },
  ]);
  const store = new MemoryStore(d.ledger);
  const names = (ts: string) => store.at({ ts, id: Number.MAX_SAFE_INTEGER }).map((m) => m.content).sort();
  assert.equal(names("2024-01-01T00:00:00.000Z").includes("fact 1"), true); // stands from its start, never retired before it
  assert.equal(names("2024-01-02T00:00:00.000Z").includes("fact 1"), false);
  assert.equal(new TaskStore(d.ledger).all()[0]!.closedAt, "2024-01-05T00:00:00.000Z");
});
