import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore, type NewMemory } from "./memory.ts";
import type { Stamp } from "./provenance.ts";
import { rmTree } from "./fs.testkit.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-mem-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const e1 = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
    payload: { tool_input: { file_path: "/p/a.ts" } },
  });
  const e2 = ledger.append({
    agent: "claude-code", sessionId: "s", eventType: "PostToolUse", toolName: "Read",
    payload: { tool_input: { file_path: "/p/b.ts" } },
  });
  return {
    ledger, e1, e2,
    store: new MemoryStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

const draft = (over: Partial<NewMemory> = {}): NewMemory => ({
  kind: "fact",
  content: "runs tests with node --test",
  scope: "/p",
  confidence: 0.8,
  sourceEventIds: [],
  ...over,
});

test("a memory with sources is stored and reads back with them", () => {
  const f = fixture();
  const m = f.store.add(draft({ sourceEventIds: [f.e1.id, f.e2.id] }));
  assert.ok(m.id > 0);
  assert.equal(m.content, "runs tests with node --test");
  assert.deepEqual(f.store.sourcesOf(m.id).sort(), [f.e1.id, f.e2.id].sort());
  f.cleanup();
});

test("a memory with NO sources cannot be written — this is the product's thesis", () => {
  const f = fixture();
  assert.throws(() => f.store.add(draft({ sourceEventIds: [] })), /source/i);
  assert.equal(f.store.all().length, 0);
  f.cleanup();
});

test("a source that is not a real ledger event is rejected", () => {
  // A model that invents an id must not be able to launder it into a citation.
  const f = fixture();
  assert.throws(() => f.store.add(draft({ sourceEventIds: [999999] })), /source/i);
  assert.equal(f.store.all().length, 0);
  f.cleanup();
});

test("a partly-invented citation list is rejected whole, not silently trimmed", () => {
  const f = fixture();
  assert.throws(() => f.store.add(draft({ sourceEventIds: [f.e1.id, 999999] })), /source/i);
  assert.equal(f.store.all().length, 0);
  f.cleanup();
});

test("a rejected write leaves nothing behind — no orphan memory row", () => {
  const f = fixture();
  try {
    f.store.add(draft({ sourceEventIds: [f.e1.id, 999999] }));
  } catch { /* expected */ }
  assert.equal(f.store.all().length, 0);
  // …and no dangling source rows either.
  assert.equal(f.store.sourcesOf(1).length, 0);
  f.cleanup();
});

test("duplicate source ids collapse rather than failing the write", () => {
  const f = fixture();
  const m = f.store.add(draft({ sourceEventIds: [f.e1.id, f.e1.id] }));
  assert.deepEqual(f.store.sourcesOf(m.id), [f.e1.id]);
  f.cleanup();
});

test("superseding keeps history rather than deleting it", () => {
  const f = fixture();
  const old = f.store.add(draft({ sourceEventIds: [f.e1.id] }));
  const fresh = f.store.add(draft({ content: "runs tests with vitest", sourceEventIds: [f.e2.id] }));
  const receipt = f.ledger.append({ agent: "opengate", sessionId: "s", eventType: "FactSuperseded" });
  f.store.supersede(old.id, fresh.id, receipt.id);
  assert.equal(f.store.get(old.id)!.supersededBy, fresh.id);
  assert.equal(f.store.get(fresh.id)!.supersededBy, null);
  assert.equal(f.store.all().length, 2); // the old fact is still readable
  assert.equal(f.store.current().length, 1); // …but only the live one is current
  f.cleanup();
});

test("scope separates projects", () => {
  const f = fixture();
  f.store.add(draft({ scope: "/p", sourceEventIds: [f.e1.id] }));
  f.store.add(draft({ scope: "/other", content: "uses pnpm", sourceEventIds: [f.e2.id] }));
  assert.equal(f.store.all("/p").length, 1);
  assert.equal(f.store.all().length, 2);
  f.cleanup();
});

test("confidence is stored as given, and every kind round-trips", () => {
  const f = fixture();
  for (const kind of ["fact", "structure", "preference", "open_thread"] as const) {
    const m = f.store.add(draft({ kind, content: `c-${kind}`, confidence: 0.42, sourceEventIds: [f.e1.id] }));
    assert.equal(f.store.get(m.id)!.kind, kind);
    assert.equal(f.store.get(m.id)!.confidence, 0.42);
  }
  f.cleanup();
});

test("get returns null for an id that was never written", () => {
  const f = fixture();
  assert.equal(f.store.get(4242), null);
  f.cleanup();
});

test("the v3 migration leaves the event chain untouched", () => {
  const f = fixture();
  f.store.add(draft({ sourceEventIds: [f.e1.id] }));
  assert.equal(f.ledger.verify().ok, true);
  f.cleanup();
});

test("a ledger written before v3 gains the memory tables on open", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mem-up-"));
  const path = join(dir, "ledger.db");
  const first = new Ledger(path);
  const e = first.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read", payload: { tool_input: { file_path: "/p/a.ts" } } });
  first.close();
  const second = new Ledger(path); // migration runs again, idempotently
  const store = new MemoryStore(second);
  const m = store.add(draft({ sourceEventIds: [e.id] }));
  assert.ok(m.id > 0);
  assert.equal(second.verify().ok, true);
  second.close();
  rmTree(dir);
});

test("validFromEvent is the newest source Stamp, not the largest event id", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mem-stamp-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const newerStamp = ledger.append(
    { agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" },
    { ts: "2026-02-02T00:00:00.000Z" },
  );
  const largerId = ledger.append(
    { agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" },
    { ts: "2026-02-01T00:00:00.000Z" },
  );
  const store = new MemoryStore(ledger);
  const memory = store.add(draft({ sourceEventIds: [largerId.id, newerStamp.id] }));
  assert.equal(memory.validFromEvent, newerStamp.id);
  assert.equal(store.get(memory.id)!.validFromEvent, newerStamp.id);
  ledger.close();
  rmTree(dir);
});

test("at uses inclusive valid start and exclusive invalidation boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mem-at-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const sourceOld = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-03-01T00:00:01.000Z" });
  const sourceNew = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-03-01T00:00:02.000Z" });
  const invalidation = ledger.append({ agent: "a", sessionId: "s", eventType: "FactSuperseded" }, { ts: "2026-03-01T00:00:03.000Z" });
  const store = new MemoryStore(ledger);
  const old = store.add(draft({ content: "old boundary fact", sourceEventIds: [sourceOld.id] }));
  const fresh = store.add(draft({ content: "new boundary fact", sourceEventIds: [sourceNew.id] }));
  store.supersede(old.id, fresh.id, invalidation.id);

  const hasOld = (cutoff: Stamp) => store.at(cutoff).some((memory) => memory.id === old.id);
  assert.equal(hasOld({ ts: "2026-03-01T00:00:00.999Z", id: Number.MAX_SAFE_INTEGER }), false);
  assert.equal(hasOld({ ts: sourceOld.ts, id: sourceOld.id }), true);
  assert.equal(hasOld({ ts: "2026-03-01T00:00:02.999Z", id: Number.MAX_SAFE_INTEGER }), true);
  assert.equal(hasOld({ ts: invalidation.ts, id: invalidation.id }), false);
  assert.equal(hasOld({ ts: "2026-03-01T00:00:04.000Z", id: 0 }), false);
  ledger.close();
  rmTree(dir);
});

test("an invalidation at or before the valid start is an empty interval: accepted, and at() never returns it", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-mem-empty-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  // A future-dated source, as an import from a machine whose clock runs ahead leaves it.
  const invalidation = ledger.append({ agent: "a", sessionId: "s", eventType: "FactSuperseded" }, { ts: "2026-04-01T00:00:03.000Z" });
  const sourceLate = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-04-01T00:00:05.000Z" });
  const sourceFresh = ledger.append({ agent: "a", sessionId: "s", eventType: "PostToolUse", toolName: "Read" }, { ts: "2026-04-01T00:00:01.000Z" });
  const store = new MemoryStore(ledger);
  const old = store.add(draft({ content: "empty interval fact", sourceEventIds: [sourceLate.id] }));
  const fresh = store.add(draft({ content: "its replacement", sourceEventIds: [sourceFresh.id] }));
  assert.doesNotThrow(() => store.supersede(old.id, fresh.id, invalidation.id));
  assert.equal(store.get(old.id)!.invalidatedByEvent, invalidation.id);

  const hasOld = (cutoff: Stamp) => store.at(cutoff).some((memory) => memory.id === old.id);
  for (const cutoff of [
    { ts: "2026-04-01T00:00:00.000Z", id: Number.MAX_SAFE_INTEGER },
    { ts: invalidation.ts, id: invalidation.id },
    { ts: "2026-04-01T00:00:04.000Z", id: Number.MAX_SAFE_INTEGER },
    { ts: sourceLate.ts, id: sourceLate.id },
    { ts: "2026-04-01T00:00:09.000Z", id: Number.MAX_SAFE_INTEGER },
  ]) assert.equal(hasOld(cutoff), false, `stood at ${cutoff.ts}`);
  assert.equal(store.at({ ts: "2026-04-01T00:00:09.000Z", id: Number.MAX_SAFE_INTEGER }).some((m) => m.id === fresh.id), true);
  ledger.close();
  rmTree(dir);
});
