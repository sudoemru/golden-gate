import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bundle,
  canonicalJson,
  exportBundle,
  importBundle,
  recordExportRun,
  signBundle,
  verifySignature,
} from "./bundle.ts";
import { AgentStore } from "./agents.ts";
import { GoalStore } from "./goals.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { supersedeFact } from "./fact-ops.ts";
import { NoteStore } from "./notes.ts";
import { TaskStore } from "./tasks.ts";
import { rmTree } from "./fs.testkit.ts";

const SCOPE = "/p";
const OTHER_SCOPE = "/other";

function fixture(prefix = "og-bundle-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const ledger = new Ledger(join(dir, "ledger.db"));
  return {
    dir,
    ledger,
    memories: new MemoryStore(ledger),
    notes: new NoteStore(ledger),
    tasks: new TaskStore(ledger),
    goals: new GoalStore(ledger),
    agents: new AgentStore(ledger),
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

function event(ledger: Ledger, sessionId: string, cwd: string, toolName = "Read", payload: unknown = { tool_input: { file_path: "/x" } }) {
  return ledger.append({ agent: "test", sessionId, eventType: "PostToolUse", toolName, cwd, payload });
}

test("canonicalJson is stable under key order, recursively", () => {
  const a = canonicalJson({ b: 1, a: { d: 2, c: [3, 2, 1] } });
  const b = canonicalJson({ a: { c: [3, 2, 1], d: 2 }, b: 1 });
  assert.equal(a, b);
});

test("signBundle / verifySignature round-trip, and reject tamper or wrong key", () => {
  const base = {
    version: 1, exportedAt: "2026-01-01T00:00:00.000Z",
    source: { host: "h", agent: "claude-code", opengate: "0.0.0" },
    scope: SCOPE, since: null, events: [], memories: [], notes: [], tasks: [], goals: [], agents: [],
    chain: { first: null, last: null, count: 0 }, signature: null,
  };
  const value = signBundle(base, "keyA");
  const signed = { ...base, signature: { alg: "hmac-sha256", value } };
  assert.equal(verifySignature(signed, "keyA"), true);
  assert.equal(verifySignature(signed, "keyB"), false);
  assert.equal(verifySignature({ ...signed, scope: "/tampered" }, "keyA"), false);
  assert.equal(verifySignature(base, "keyA"), false);
});

test("exportBundle only includes this scope's events and honours --since", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE, "Read", { tool_input: { file_path: "/a" } });
    const before = event(f.ledger, "s1", SCOPE, "Bash", { tool_input: { command: "echo hi" } });
    event(f.ledger, "s1", OTHER_SCOPE, "Read", { tool_input: { file_path: "/b" } });

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(counts.events, 2);
    assert.equal(bundle.events.length, 2);
    assert.ok(bundle.events.every((e) => e.cwd === SCOPE));

    const sinceCutoff = before.ts;
    const { bundle: sinceBundle, counts: sinceCounts } = exportBundle(f.ledger, { scope: SCOPE, since: sinceCutoff });
    assert.ok(sinceCounts.events <= 2);
    assert.ok(sinceBundle.events.every((e) => e.ts >= sinceCutoff));
  } finally {
    f.cleanup();
  }
});

test("exportBundle runs every event through redactValue", () => {
  const f = fixture();
  try {
    const digits = Array.from({ length: 20 }, (_, i) => (i * 7) % 10).join("");
    const marked = f.ledger.append({
      agent: "test", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: SCOPE,
      payload: { tool_input: { token: digits, note: "ordinary text stays as-is" } },
    });

    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    const found = bundle.events.find((e) => e.id === marked.id)!;
    const rendered = JSON.stringify(found.payload);
    assert.equal(rendered.includes(digits), false);
    assert.ok(rendered.includes("redacted"));
    assert.ok(rendered.includes("ordinary text stays as-is"));
  } finally {
    f.cleanup();
  }
});

test("exportBundle strict scope includes a fact only when every citation is inside the scope, and counts the rest as excluded", () => {
  const f = fixture();
  try {
    const e1 = event(f.ledger, "s1", SCOPE);
    const e2 = event(f.ledger, "s1", SCOPE);
    const other = event(f.ledger, "s1", OTHER_SCOPE);

    f.memories.add({ kind: "fact", content: "linked fact", scope: SCOPE, confidence: 0.9, sourceEventIds: [e1.id, e2.id] });
    f.memories.add({ kind: "fact", content: "cross-scope fact", scope: SCOPE, confidence: 0.9, sourceEventIds: [e1.id, other.id] });

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE, strictScope: true });
    assert.equal(counts.facts, 1);
    assert.equal(counts.factsExcluded, 1);
    assert.equal(bundle.memories.length, 1);
    assert.equal(bundle.memories[0]!.content, "linked fact");
  } finally {
    f.cleanup();
  }
});

test("exportBundle carries a fact by its own scope and imports its out-of-scope source as a receipt", () => {
  const f = fixture();
  try {
    const scoped = event(f.ledger, "s1", SCOPE);
    const digits = Array.from({ length: 20 }, (_, i) => (i * 3) % 10).join("");
    const receipt = event(f.ledger, "s2", OTHER_SCOPE, "Read", { tool_input: { token: digits } });
    f.memories.add({ kind: "fact", content: "scope and receipt can differ", scope: SCOPE, confidence: 0.9, sourceEventIds: [receipt.id] });
    f.memories.add({ kind: "fact", content: "another scope stays out", scope: OTHER_SCOPE, confidence: 0.9, sourceEventIds: [scoped.id] });

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(counts.events, 1);
    assert.equal(counts.facts, 1);
    assert.equal(counts.factsCarried, 1);
    assert.equal(counts.receiptEvents, 1);
    const carried = bundle.events.find((e) => e.id === receipt.id)!;
    assert.equal(carried.elided, false);
    assert.equal(carried.via, "receipt");
    assert.equal(JSON.stringify(carried).includes(digits), false);
    assert.equal(bundle.memories.some((memory) => memory.content === "another scope stays out"), false);

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.receiptEvents, 1);
      assert.equal(result.facts, 1);
      const imported = g.memories.all(SCOPE)[0]!;
      assert.equal(imported.content, "scope and receipt can differ");
      assert.equal(imported.sourceEventIds.length, 1);
      const source = g.ledger.scanAll().find((e) => e.id === imported.sourceEventIds[0]!)!;
      assert.equal(source.cwd, OTHER_SCOPE);
      assert.equal(g.ledger.verify().ok, true);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("exportBundle strict scope excludes a fact whose receipt is outside the scope", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const receipt = event(f.ledger, "s2", OTHER_SCOPE);
    f.memories.add({ kind: "fact", content: "strictly excluded", scope: SCOPE, confidence: 0.9, sourceEventIds: [receipt.id] });

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE, strictScope: true });
    assert.equal(counts.facts, 0);
    assert.equal(counts.factsExcluded, 1);
    assert.equal(counts.factsCarried, 0);
    assert.equal(counts.receiptEvents, 0);
    assert.equal(bundle.events.some((e) => e.id === receipt.id && !e.elided), false);
  } finally {
    f.cleanup();
  }
});

test("receipt events expand the verified chain slice while unrelated events remain stubs", () => {
  const f = fixture();
  try {
    const receipt = event(f.ledger, "s2", OTHER_SCOPE);
    const unrelated = event(f.ledger, "s3", OTHER_SCOPE);
    const scoped = event(f.ledger, "s1", SCOPE);
    f.memories.add({ kind: "fact", content: "wide receipt slice", scope: SCOPE, confidence: 0.9, sourceEventIds: [receipt.id] });

    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(bundle.chain.first?.id, receipt.id);
    assert.equal(bundle.chain.last?.id, scoped.id);
    assert.equal(bundle.chain.count, 2);
    assert.equal(bundle.chain.elided, 1);
    assert.deepEqual(bundle.events.map((e) => e.id), [receipt.id, unrelated.id, scoped.id]);
    assert.deepEqual(bundle.events.map((e) => e.elided), [false, true, false]);

    const g = fixture("og-bundle-dst-");
    try {
      assert.doesNotThrow(() => importBundle(g.ledger, bundle));
      assert.equal(g.ledger.verify().ok, true);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("a signature covers both receipt events and linkage stubs", () => {
  const f = fixture();
  try {
    const receipt = event(f.ledger, "s2", OTHER_SCOPE);
    event(f.ledger, "s3", OTHER_SCOPE);
    event(f.ledger, "s1", SCOPE);
    f.memories.add({ kind: "fact", content: "signed receipt slice", scope: SCOPE, confidence: 0.9, sourceEventIds: [receipt.id] });
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE, key: "bundle-key" });

    const changedReceipt = {
      ...bundle,
      events: bundle.events.map((e) => e.id === receipt.id && !e.elided ? { ...e, eventType: "changed" } : e),
    };
    const changedStub = {
      ...bundle,
      events: bundle.events.map((e) => e.elided ? { ...e, hash: "f".repeat(64) } : e),
    };
    for (const changed of [changedReceipt, changedStub]) {
      const g = fixture("og-bundle-dst-");
      try {
        assert.throws(() => importBundle(g.ledger, changed, { key: "bundle-key" }), /signature does not match/);
        assert.equal(g.ledger.scanAll().length, 0);
      } finally {
        g.cleanup();
      }
    }
  } finally {
    f.cleanup();
  }
});

test("receipt imports are idempotent and each import-bundle receipt reports their count", () => {
  const f = fixture();
  try {
    const receipt = event(f.ledger, "s2", OTHER_SCOPE);
    f.memories.add({ kind: "fact", content: "receipt idempotency", scope: SCOPE, confidence: 0.9, sourceEventIds: [receipt.id] });
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const first = importBundle(g.ledger, bundle);
      const second = importBundle(g.ledger, bundle);
      assert.equal(first.receiptEvents, 1);
      assert.equal(second.events, 0);
      assert.equal(second.facts, 0);
      const importReceipts = g.ledger.scanAll().filter((e) => e.eventType === "import-bundle");
      assert.equal(importReceipts.length, 2);
      const payload = JSON.parse(importReceipts[1]!.payload!) as { receiptEvents: number };
      assert.equal(payload.receiptEvents, 1);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("exportBundle's chain summary and empty scope", () => {
  const f = fixture();
  try {
    const { bundle: empty } = exportBundle(f.ledger, { scope: SCOPE });
    assert.deepEqual(empty.chain, { first: null, last: null, count: 0, elided: 0 });
    assert.deepEqual(empty.events, []);

    const a = event(f.ledger, "s1", SCOPE);
    const b = event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(bundle.chain.count, 2);
    assert.equal(bundle.chain.first?.id, a.id);
    assert.equal(bundle.chain.first?.prevHash, a.prevHash);
    assert.equal(bundle.chain.last?.id, b.id);
    assert.equal(bundle.chain.last?.hash, b.hash);
  } finally {
    f.cleanup();
  }
});

test("exportBundle signs when a key is given and leaves signature null otherwise", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle: unsigned } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(unsigned.signature, null);

    const { bundle: signed } = exportBundle(f.ledger, { scope: SCOPE, key: "k1" });
    assert.ok(signed.signature);
    assert.equal(verifySignature(signed, "k1"), true);
    assert.equal(verifySignature(signed, "k2"), false);
  } finally {
    f.cleanup();
  }
});

test("recordExportRun appends a counts-only export event and never throws", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE });
    recordExportRun(f.ledger, "s1", SCOPE, null, "/tmp/out.json", counts, !!bundle.signature);
    const last = f.ledger.scanAll().at(-1)!;
    assert.equal(last.eventType, "export");
    const payload = JSON.parse(last.payload!) as { events: number };
    assert.equal(payload.events, counts.events);
  } finally {
    f.cleanup();
  }
});

test("importBundle: unsigned warns and reports linkage-only", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.verified, "linkage-only");
      assert.ok(result.warnings.some((w) => w.includes("unsigned")));
      assert.equal(result.events, 1);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: signed + correct key verifies as 'signature'", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE, key: "sharedKeyA" });

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle, { key: "sharedKeyA" });
      assert.equal(result.verified, "signature");
      assert.deepEqual(result.warnings, []);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: signed but tampered is rejected, nothing written", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE, key: "sharedKeyA" });
    const tampered = { ...bundle, events: bundle.events.map((e, i) => (i === 0 ? { ...e, toolName: "Evil" } : e)) };

    const g = fixture("og-bundle-dst-");
    try {
      assert.throws(() => importBundle(g.ledger, tampered, { key: "sharedKeyA" }));
      assert.equal(g.ledger.scanAll().length, 0);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: signed but no key to verify with is rejected (fail-closed)", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE, key: "sharedKeyA" });

    const g = fixture("og-bundle-dst-");
    try {
      assert.throws(() => importBundle(g.ledger, bundle));
      assert.equal(g.ledger.scanAll().length, 0);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a broken chain is rejected", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    const broken = { ...bundle, events: bundle.events.map((e, i) => (i === 1 ? { ...e, prevHash: "0".repeat(64) } : e)) };

    const g = fixture("og-bundle-dst-");
    try {
      assert.throws(() => importBundle(g.ledger, broken));
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("export -> import across two OPENGATE_HOMEs: counts match, target verifies clean", () => {
  const f = fixture();
  try {
    const e1 = event(f.ledger, "s1", SCOPE, "Read", { tool_input: { file_path: "/a" } });
    const e2 = event(f.ledger, "s1", SCOPE, "Write", { tool_input: { file_path: "/a" } });
    f.memories.add({ kind: "fact", content: "tests run with node --test", scope: SCOPE, confidence: 0.9, sourceEventIds: [e1.id, e2.id] });
    f.notes.add({ kind: "friction", content: "flaky retry", sessionId: "s1" });
    const goal = f.goals.add({ content: "ship export", scope: SCOPE, sessionId: "s1" });
    f.tasks.add({ content: "write tests", scope: SCOPE, sessionId: "s1", goalId: goal.id });
    f.agents.register("claude-code", { harness: "claude-code", sessionId: "s1" });

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.events, counts.events);
      assert.equal(result.facts, counts.facts);
      assert.equal(result.notes, counts.notes);
      assert.equal(result.tasks, counts.tasks);
      assert.equal(result.goals, counts.goals);
      assert.equal(result.agents, counts.agents);
      assert.equal(g.ledger.verify().ok, true);

      const importedTasks = g.tasks.all();
      assert.equal(importedTasks.length, 1);
      assert.ok(importedTasks[0]!.goalId !== null, "task's goal id was remapped, not dropped");
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: the same bundle imported twice writes 0 new the second time", () => {
  const f = fixture();
  try {
    const e1 = event(f.ledger, "s1", SCOPE);
    const e2 = event(f.ledger, "s1", SCOPE);
    f.memories.add({ kind: "fact", content: "idempotent import", scope: SCOPE, confidence: 0.8, sourceEventIds: [e1.id, e2.id] });
    f.notes.add({ kind: "idea", content: "worth trying", sessionId: "s1" });
    f.tasks.add({ content: "follow up", scope: SCOPE, sessionId: "s1" });
    f.goals.add({ content: "the goal", scope: SCOPE, sessionId: "s1" });

    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    const g = fixture("og-bundle-dst-");
    try {
      const first = importBundle(g.ledger, bundle);
      assert.ok(first.events > 0);
      const second = importBundle(g.ledger, bundle);
      assert.equal(second.events, 0);
      assert.equal(second.facts, 0);
      assert.equal(second.notes, 0);
      assert.equal(second.tasks, 0);
      assert.equal(second.goals, 0);
      assert.equal(g.ledger.verify().ok, true);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a fact whose source events are not in this bundle is rejected and counted", () => {
  const f = fixture();
  try {
    const e1 = event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    const forged = {
      ...bundle,
      memories: [{ id: 999, kind: "fact", content: "phantom", scope: SCOPE, confidence: 0.5, createdAt: new Date().toISOString(), supersededBy: null, sourceEventIds: [e1.id + 999] }],
    };
    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, forged as typeof bundle);
      assert.equal(result.rejectedFacts, 1);
      assert.equal(result.facts, 0);
      assert.equal(g.memories.all().length, 0);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a fact matching an existing local one is skipped, and the supersede chain still remaps", () => {
  const f = fixture();
  try {
    const e1 = event(f.ledger, "s1", SCOPE);
    const e2 = event(f.ledger, "s1", SCOPE);
    const older = f.memories.add({ kind: "fact", content: "old answer", scope: SCOPE, confidence: 0.5, sourceEventIds: [e1.id] });
    const newer = f.memories.add({ kind: "fact", content: "new answer", scope: SCOPE, confidence: 0.9, sourceEventIds: [e2.id] });
    const sourceReceipt = f.ledger.append({ agent: "test", sessionId: "s1", eventType: "FactSuperseded", payload: { old: older.id, by: newer.id }, cwd: SCOPE });
    f.memories.supersede(older.id, newer.id, sourceReceipt.id);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const seedEvent = event(g.ledger, "s0", SCOPE);
      const seededOlder = g.memories.add({ kind: "fact", content: "old answer", scope: SCOPE, confidence: 0.5, sourceEventIds: [seedEvent.id] });

      const result = importBundle(g.ledger, bundle);
      assert.equal(result.skippedFacts, 1);
      assert.equal(result.facts, 1);

      const seededAfter = g.memories.get(seededOlder.id)!;
      assert.notEqual(seededAfter.supersededBy, null, "the skipped fact's supersede link was still applied");
      const receipt = g.ledger.scanAll().find((event) => event.eventType === "FactsSuperseded" && JSON.parse(event.payload ?? "{}").via === "bundle")!;
      assert.ok(receipt);
      assert.equal(seededAfter.invalidatedByEvent, receipt.id);
      assert.deepEqual(JSON.parse(receipt.payload!).pairs, [{ old: seededOlder.id, by: seededAfter.supersededBy }]);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

const OPERATOR = { agent: "test", sessionId: "s1", cwd: SCOPE };
const addFact = (f: ReturnType<typeof fixture>, content: string) =>
  f.memories.add({ kind: "fact", content, scope: SCOPE, confidence: 1, sourceEventIds: [event(f.ledger, "s1", SCOPE).id] });
const importReceipt = (g: ReturnType<typeof fixture>) =>
  JSON.parse(g.ledger.scanAll().filter((e) => e.eventType === "import-bundle").at(-1)!.payload!) as { supersessionsSkipped: number; goals: number };

test("importBundle: a chain whose successor has the lower id applies in dependency order, not bundle order", () => {
  const f = fixture();
  try {
    const one = addFact(f, "chain one");
    const two = addFact(f, "chain two");
    assert.deepEqual(supersedeFact(f.ledger, f.memories, two.id, one.id, OPERATOR), { ok: true });
    const three = addFact(f, "chain three");
    assert.deepEqual(supersedeFact(f.ledger, f.memories, one.id, three.id, OPERATOR), { ok: true });
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.supersessionsSkipped, 0);
      assert.deepEqual(g.memories.current(SCOPE).map((m) => m.content), ["chain three"]);
      const receipt = g.ledger.scanAll().find((e) => e.eventType === "FactsSuperseded")!;
      for (const m of g.memories.all(SCOPE).filter((x) => x.supersededBy !== null)) assert.equal(m.invalidatedByEvent, receipt.id);
      assert.equal(importReceipt(g).supersessionsSkipped, 0);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a successor that dedupes onto a locally retired fact is skipped and counted, and the import completes", () => {
  const f = fixture();
  try {
    const a = addFact(f, "bundle A");
    const b = addFact(f, "bundle B");
    assert.deepEqual(supersedeFact(f.ledger, f.memories, a.id, b.id, OPERATOR), { ok: true });
    f.goals.add({ content: "ship the thing", scope: SCOPE, sessionId: "s1" });
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const localB = addFact(g, "bundle B");
      const localC = addFact(g, "local C");
      assert.deepEqual(supersedeFact(g.ledger, g.memories, localB.id, localC.id, OPERATOR), { ok: true });
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.supersessionsSkipped, 1);
      assert.equal(result.goals, 1, "the rest of the bundle still imports");
      const importedA = g.memories.all(SCOPE).find((m) => m.content === "bundle A")!;
      assert.equal(importedA.supersededBy, null, "never superseded by a fact that no longer stands");
      assert.equal(importReceipt(g).supersessionsSkipped, 1);
      assert.doesNotThrow(() => importBundle(g.ledger, bundle), "a re-run is not stuck either");
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: two same-content facts retired by different facts apply once and count the other as skipped", () => {
  const f = fixture();
  try {
    const a1 = addFact(f, "dup");
    const a2 = addFact(f, "dup");
    const b = addFact(f, "dup successor B");
    const c = addFact(f, "dup successor C");
    assert.deepEqual(supersedeFact(f.ledger, f.memories, a1.id, b.id, OPERATOR), { ok: true });
    assert.deepEqual(supersedeFact(f.ledger, f.memories, a2.id, c.id, OPERATOR), { ok: true });
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.supersessionsSkipped, 1);
      const dup = g.memories.all(SCOPE).filter((m) => m.content === "dup");
      assert.equal(dup.length, 1);
      assert.equal(g.memories.get(dup[0]!.supersededBy!)!.content, "dup successor B");
      const receipt = g.ledger.scanAll().find((e) => e.eventType === "FactsSuperseded")!;
      assert.deepEqual(JSON.parse(receipt.payload!).pairs, [{ old: dup[0]!.id, by: dup[0]!.supersededBy }], "the receipt names only what it applied");
      assert.doesNotThrow(() => importBundle(g.ledger, bundle));
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("exportBundle elides interleaved out-of-scope events as linkage stubs; importBundle writes only the in-scope ones", () => {
  const f = fixture();
  try {
    // A, B, A, B, A — the measured defect: the ledger interleaves two
    // projects, and a naive scope filter drops the B events entirely,
    // leaving the A events' prevHash pointing at a hash the bundle no
    // longer carries.
    const a1 = event(f.ledger, "s1", SCOPE);
    const b1 = event(f.ledger, "s1", OTHER_SCOPE);
    const a2 = event(f.ledger, "s1", SCOPE);
    const b2 = event(f.ledger, "s1", OTHER_SCOPE);
    const a3 = event(f.ledger, "s1", SCOPE);

    const { bundle, counts } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(counts.events, 3);
    assert.equal(bundle.chain.count, 3);
    assert.equal(bundle.chain.elided, 2);
    assert.equal(bundle.events.length, 5);
    assert.deepEqual(bundle.events.map((e) => e.elided), [false, true, false, true, false]);
    assert.deepEqual(bundle.events.map((e) => e.id), [a1.id, b1.id, a2.id, b2.id, a3.id]);

    // A stub is `{ id, prevHash, hash, elided: true }` — nothing else.
    const stub = bundle.events[1]!;
    assert.deepEqual(Object.keys(stub).sort(), ["elided", "hash", "id", "prevHash"]);

    const g = fixture("og-bundle-dst-");
    try {
      const result = importBundle(g.ledger, bundle);
      assert.equal(result.events, 3);
      assert.equal(result.elided, 2);
      // 3 imported events + 1 import-bundle receipt — no stub ever lands here.
      assert.equal(g.ledger.scanAll().filter((e) => e.eventType !== "import-bundle").length, 3, "stubs are never written to the ledger");
      assert.equal(g.ledger.verify().ok, true);

      const again = importBundle(g.ledger, bundle);
      assert.equal(again.events, 0, "re-import writes 0 new events");
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a bundle with a stub deleted is refused — the gap breaks linkage", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    event(f.ledger, "s1", OTHER_SCOPE);
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    assert.equal(bundle.chain.elided, 1);
    const gapped = { ...bundle, events: bundle.events.filter((e) => !e.elided) };

    const g = fixture("og-bundle-dst-");
    try {
      assert.throws(() => importBundle(g.ledger, gapped), /chain is broken|elided count/);
      assert.equal(g.ledger.scanAll().length, 0);
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle: a bundle with a stub's hash altered is refused — signature fails first when signed, linkage otherwise", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    event(f.ledger, "s1", OTHER_SCOPE);
    event(f.ledger, "s1", SCOPE);

    const { bundle: unsigned } = exportBundle(f.ledger, { scope: SCOPE });
    const tamperedUnsigned = {
      ...unsigned,
      events: unsigned.events.map((e) => (e.elided ? { ...e, hash: "f".repeat(64) } : e)),
    };
    const g1 = fixture("og-bundle-dst-1-");
    try {
      assert.throws(() => importBundle(g1.ledger, tamperedUnsigned), /chain is broken/);
      assert.equal(g1.ledger.scanAll().length, 0);
    } finally {
      g1.cleanup();
    }

    const { bundle: signed } = exportBundle(f.ledger, { scope: SCOPE, key: "k1" });
    const tamperedSigned = {
      ...signed,
      events: signed.events.map((e) => (e.elided ? { ...e, hash: "f".repeat(64) } : e)),
    };
    const g2 = fixture("og-bundle-dst-2-");
    try {
      assert.throws(() => importBundle(g2.ledger, tamperedSigned, { key: "k1" }), /signature does not match/);
      assert.equal(g2.ledger.scanAll().length, 0);
    } finally {
      g2.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("importBundle records an import-bundle receipt event with counts", () => {
  const f = fixture();
  try {
    event(f.ledger, "s1", SCOPE);
    const { bundle } = exportBundle(f.ledger, { scope: SCOPE });
    const g = fixture("og-bundle-dst-");
    try {
      importBundle(g.ledger, bundle);
      const receipt = g.ledger.scanAll().find((e) => e.eventType === "import-bundle");
      assert.ok(receipt);
      const payload = JSON.parse(receipt!.payload!) as { file: string; events: number; verified: string };
      assert.equal(typeof payload.file, "string");
      assert.equal(payload.events, 1);
      assert.equal(payload.verified, "linkage-only");
    } finally {
      g.cleanup();
    }
  } finally {
    f.cleanup();
  }
});
