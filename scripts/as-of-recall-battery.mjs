#!/usr/bin/env node
/**
 * Deterministic fixture and measurement battery for bi-temporal recall.
 *
 * `--write-golden` is intentionally usable by the pre-PR source tree. It
 * captures current recall through stable, public operation boundaries; the
 * temporal checks are added after those boundaries gain validity intervals.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportBundle, importBundle } from "../src/bundle.ts";
import { distill } from "../src/distill.ts";
import { correctFact, supersedeFact } from "../src/fact-ops.ts";
import { Ledger } from "../src/ledger.ts";
import { MemoryStore } from "../src/memory.ts";
import { recall } from "../src/recall.ts";
import { redact } from "../src/redact.ts";

export const SEED = "as-of-recall-v1";
export const SCOPE = "/fixture/as-of-recall";
const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(HERE, "fixtures", "as-of-recall-current.golden.json");
const WHO = { agent: "battery", sessionId: "battery", cwd: SCOPE, because: "deterministic temporal fixture" };

const eventInput = (label) => ({
  agent: "battery",
  sessionId: "battery",
  eventType: "PostToolUse",
  toolName: "Read",
  cwd: SCOPE,
  payload: { tool_input: { file_path: `${SCOPE}/${label}.txt` }, tool_response: label },
});

function appendAt(ledger, label, second) {
  const sourceUuid = `${SEED}:${label}`;
  ledger.appendMany([{ event: eventInput(label), ts: `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`, sourceUuid }]);
  const found = ledger.scanAll().find((event) => event.sessionId === "battery" && event.payload?.includes(`/${label}.txt`));
  if (!found) throw new Error(`fixture event ${label} was not written`);
  return found;
}

/** Build through operation-level APIs whose call shapes this PR preserves. */
export async function buildFixture(root = mkdtempSync(join(tmpdir(), "og-as-of-battery-"))) {
  const ledger = new Ledger(join(root, "ledger.db"));
  const store = new MemoryStore(ledger);

  const baselineSource = appendAt(ledger, "baseline", 1);
  store.add({
    kind: "fact", content: "temporal battery baseline remains directly stored", scope: SCOPE,
    confidence: 0.7, sourceEventIds: [baselineSource.id],
  });

  const correctionSource = appendAt(ledger, "correction", 2);
  const correctionOld = store.add({
    kind: "fact", content: "temporal battery correction starts old", scope: SCOPE,
    confidence: 0.5, sourceEventIds: [correctionSource.id],
  });
  const corrected = correctFact(ledger, store, correctionOld.id, "temporal battery correction is current", WHO);
  if (!corrected.ok) throw new Error(corrected.why);

  const operatorOldSource = appendAt(ledger, "operator-old", 3);
  const operatorNewSource = appendAt(ledger, "operator-new", 4);
  const operatorOld = store.add({
    kind: "fact", content: "temporal battery operator supersession starts old", scope: SCOPE,
    confidence: 0.4, sourceEventIds: [operatorOldSource.id],
  });
  const operatorNew = store.add({
    kind: "fact", content: "temporal battery operator supersession is current", scope: SCOPE,
    confidence: 0.9, sourceEventIds: [operatorNewSource.id],
  });
  const superseded = supersedeFact(ledger, store, operatorOld.id, operatorNew.id, WHO);
  if (!superseded.ok) throw new Error(superseded.why);

  const relearnSource = appendAt(ledger, "relearn", 5);
  store.add({
    kind: "fact", content: "temporal battery relearn starts thin", scope: SCOPE,
    confidence: 0.3, sourceEventIds: [relearnSource.id],
  });
  const learned = JSON.stringify([{
    kind: "fact", content: "temporal battery relearn is current", confidence: 0.8,
    sourceEventIds: [relearnSource.id],
  }]);
  const distilled = await distill(ledger.scanAll(), store, async () => learned, { relearn: true, scope: SCOPE });
  if (distilled.accepted !== 1) throw new Error(`fixture relearn accepted ${distilled.accepted}, expected 1`);

  const sourceRoot = join(root, "bundle-source");
  const sourceLedger = new Ledger(join(sourceRoot, "ledger.db"));
  try {
    const sourceStore = new MemoryStore(sourceLedger);
    const bundleOldSource = appendAt(sourceLedger, "bundle-old", 6);
    const bundleNewSource = appendAt(sourceLedger, "bundle-new", 7);
    const bundleOld = sourceStore.add({
      kind: "fact", content: "temporal battery bundle starts old", scope: SCOPE,
      confidence: 0.2, sourceEventIds: [bundleOldSource.id],
    });
    const bundleNew = sourceStore.add({
      kind: "fact", content: "temporal battery bundle is current", scope: SCOPE,
      confidence: 0.85, sourceEventIds: [bundleNewSource.id],
    });
    const linked = supersedeFact(sourceLedger, sourceStore, bundleOld.id, bundleNew.id, WHO);
    if (!linked.ok) throw new Error(linked.why);
    importBundle(ledger, exportBundle(sourceLedger, { scope: SCOPE }).bundle);
  } finally {
    sourceLedger.close();
  }

  return {
    root, ledger, store,
    close() { ledger.close(); rmSync(root, { recursive: true, force: true }); },
  };
}

export const CURRENT_QUERIES = [
  "temporal battery baseline",
  "temporal battery correction",
  "temporal battery operator supersession",
  "temporal battery relearn",
  "temporal battery bundle",
  "temporal battery",
  "unknown quasar",
];

function rendered(rows, events) {
  // PR 3 must add retirement receipts, so later source rows naturally receive
  // higher local ids even though recall itself is unchanged. Compare the
  // pre-PR rendering in its original logical id space by omitting only the new
  // receipt type from the ordinal. Fact ids, order, stale flags and all text
  // remain unnormalised.
  const legacyId = new Map();
  let ordinal = 0;
  for (const event of events) {
    if (event.eventType === "FactsSuperseded") continue;
    legacyId.set(event.id, ++ordinal);
  }
  return rows.flatMap((row) => [
    redact(`${row.stale ? "[stale] " : ""}${row.content}`),
    redact(`         ${row.kind} · confidence ${row.confidence} · from receipts ${row.sources.map((id) => legacyId.get(id) ?? id).join(", ")}`),
  ]).join("\n");
}

export async function currentSnapshot() {
  const fixture = await buildFixture();
  try {
    const events = fixture.ledger.scanAll();
    return {
      seed: SEED,
      queries: CURRENT_QUERIES.map((query) => {
        const rows = recall(fixture.store, events, query, { scope: SCOPE, includeStale: true, cwd: SCOPE });
        return {
          query,
          ids: rows.map((row) => row.id),
          order: rows.map((row) => row.id),
          stale: rows.map((row) => ({ id: row.id, stale: row.stale })),
          rendered: rendered(rows, events),
        };
      }),
    };
  } finally {
    fixture.close();
  }
}

const stampBefore = (event) => ({ ts: event.ts, id: Math.max(0, event.id - 1) });
const stampAt = (event) => ({ ts: event.ts, id: event.id });
const stampAfter = (event) => ({ ts: event.ts, id: event.id + 1 });
const sorted = (ids) => [...ids].sort((a, b) => a - b);

function sourceAt(ledger, label, minute, second) {
  const ts = `2026-01-01T00:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
  ledger.appendMany([{ event: eventInput(label), ts, sourceUuid: `${SEED}:temporal:${label}` }]);
  const found = ledger.scanAll().find((event) => event.payload?.includes(`/${label}.txt`));
  if (!found) throw new Error(`temporal fixture event ${label} was not written`);
  return found;
}

function recordChange(changes, kind, query, oldId, newId, boundary, beforeIds) {
  changes.push({
    kind, query, boundary: boundary.id,
    checks: [
      { when: "before", cutoff: stampBefore(boundary), expected: sorted(beforeIds) },
      { when: "at", cutoff: stampAt(boundary), expected: [newId] },
      { when: "after", cutoff: stampAfter(boundary), expected: [newId] },
    ],
    oldId, newId,
  });
}

/** Forty transitions plus a separate oracle; no temporal store method builds expectations. */
async function buildTemporalFixture() {
  const root = mkdtempSync(join(tmpdir(), "og-as-of-temporal-"));
  const ledger = new Ledger(join(root, "ledger.db"));
  const store = new MemoryStore(ledger);
  const changes = [];

  // 10 corrections: the replacement cites the correction receipt, so exactly
  // the old fact stands immediately before and the new one starts at it.
  for (let i = 0; i < 10; i++) {
    const tag = `case${String(i).padStart(2, "0")}`;
    const source = sourceAt(ledger, `correction-${tag}`, 1, i);
    const old = store.add({ kind: "fact", content: `${tag} correction old`, scope: SCOPE, confidence: 0.4, sourceEventIds: [source.id] });
    const result = correctFact(ledger, store, old.id, `${tag} correction current`, WHO);
    if (!result.ok) throw new Error(result.why);
    const boundaryId = store.get(old.id).invalidatedByEvent;
    const boundary = ledger.scanAll().find((event) => event.id === boundaryId);
    recordChange(changes, "correction", tag, old.id, result.newId, boundary, [old.id]);
  }

  // 10 operator supersessions. Both evidence events in each pair share a
  // timestamp; their ids are the tie-breaker. The replacement already stands
  // before the retirement receipt, so the oracle deliberately expects both.
  for (let i = 10; i < 20; i++) {
    const tag = `case${String(i).padStart(2, "0")}`;
    const second = i - 10;
    const oldSource = sourceAt(ledger, `operator-old-${tag}`, 2, second);
    const newSource = sourceAt(ledger, `operator-new-${tag}`, 2, second);
    const old = store.add({ kind: "fact", content: `${tag} operator old`, scope: SCOPE, confidence: 0.4, sourceEventIds: [oldSource.id] });
    const fresh = store.add({ kind: "fact", content: `${tag} operator current`, scope: SCOPE, confidence: 0.9, sourceEventIds: [newSource.id] });
    const result = supersedeFact(ledger, store, old.id, fresh.id, WHO);
    if (!result.ok) throw new Error(result.why);
    const boundaryId = store.get(old.id).invalidatedByEvent;
    const boundary = ledger.scanAll().find((event) => event.id === boundaryId);
    recordChange(changes, "operator-equal-ts", tag, old.id, fresh.id, boundary, [old.id, fresh.id]);
  }

  // 10 relearn replacements share one counts-only retirement receipt.
  const relearn = [];
  for (let i = 20; i < 30; i++) {
    const tag = `case${String(i).padStart(2, "0")}`;
    const source = sourceAt(ledger, `relearn-${tag}`, 3, i - 20);
    const old = store.add({ kind: "fact", content: `${tag} relearn old`, scope: SCOPE, confidence: 0.3, sourceEventIds: [source.id] });
    relearn.push({ tag, source, old });
  }
  const learned = relearn.map(({ tag, source }) => ({ kind: "fact", content: `${tag} relearn current`, confidence: 0.8, sourceEventIds: [source.id] }));
  const distilled = await distill(ledger.scanAll(), store, async () => JSON.stringify(learned), { relearn: true, scope: SCOPE });
  if (distilled.accepted !== relearn.length) throw new Error(`temporal relearn accepted ${distilled.accepted}, expected ${relearn.length}`);
  for (const item of relearn) {
    const oldAfter = store.get(item.old.id);
    const fresh = store.get(oldAfter.supersededBy);
    const boundary = ledger.scanAll().find((event) => event.id === oldAfter.invalidatedByEvent);
    recordChange(changes, "relearn", item.tag, item.old.id, fresh.id, boundary, [item.old.id, fresh.id]);
  }

  // 10 imported chains. The source ledger inserts events whose timestamps run
  // backwards, proving local event ids are not chronology; import remaps both
  // facts and closes them with one local bundle receipt.
  const sourceRoot = join(root, "import-source");
  const sourceLedger = new Ledger(join(sourceRoot, "ledger.db"));
  try {
    const sourceStore = new MemoryStore(sourceLedger);
    for (let i = 30; i < 40; i++) {
      const tag = `case${String(i).padStart(2, "0")}`;
      const n = i - 30;
      const oldSource = sourceAt(sourceLedger, `bundle-old-${tag}`, 5, 50 - n);
      const newSource = sourceAt(sourceLedger, `bundle-new-${tag}`, 4, 40 - n);
      const old = sourceStore.add({ kind: "fact", content: `${tag} bundle old`, scope: SCOPE, confidence: 0.2, sourceEventIds: [oldSource.id] });
      const fresh = sourceStore.add({ kind: "fact", content: `${tag} bundle current`, scope: SCOPE, confidence: 0.85, sourceEventIds: [newSource.id] });
      const result = supersedeFact(sourceLedger, sourceStore, old.id, fresh.id, WHO);
      if (!result.ok) throw new Error(result.why);
    }
    importBundle(ledger, exportBundle(sourceLedger, { scope: SCOPE }).bundle);
  } finally {
    sourceLedger.close();
  }
  const bundleBoundary = ledger.scanAll().filter((event) => event.eventType === "FactsSuperseded")
    .find((event) => JSON.parse(event.payload ?? "{}").via === "bundle");
  if (!bundleBoundary) throw new Error("bundle validity receipt missing");
  for (let i = 30; i < 40; i++) {
    const tag = `case${String(i).padStart(2, "0")}`;
    const old = store.all(SCOPE).find((fact) => fact.content === `${tag} bundle old`);
    const fresh = store.all(SCOPE).find((fact) => fact.content === `${tag} bundle current`);
    if (!old || !fresh) throw new Error(`imported ${tag} chain missing`);
    recordChange(changes, "bundle-out-of-order", tag, old.id, fresh.id, bundleBoundary, [old.id, fresh.id]);
  }

  return { root, ledger, store, changes, close() { ledger.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function temporalComparisons() {
  const fixture = await buildTemporalFixture();
  const mismatches = [];
  let passed = 0;
  try {
    const events = fixture.ledger.scanAll();
    for (const change of fixture.changes) {
      for (const check of change.checks) {
        const actual = sorted(recall(fixture.store, events, change.query, { scope: SCOPE, includeStale: true, asOf: check.cutoff }).map((fact) => fact.id));
        if (JSON.stringify(actual) === JSON.stringify(check.expected)) passed++;
        else mismatches.push({ kind: change.kind, query: change.query, boundary: change.boundary, when: check.when, cutoff: check.cutoff, expected: check.expected, actual });
      }
    }
    return { passed, total: fixture.changes.length * 3, mismatches, facts: fixture.store.all(SCOPE).length, events: events.length, changes: fixture.changes.length };
  } finally {
    fixture.close();
  }
}

function diffGolden(actual, expected) {
  const diffs = [];
  if (actual.seed !== expected.seed) diffs.push(`seed: expected ${expected.seed}, got ${actual.seed}`);
  const want = new Map(expected.queries.map((entry) => [entry.query, entry]));
  for (const got of actual.queries) {
    const entry = want.get(got.query);
    if (!entry) { diffs.push(`${got.query}: missing from golden`); continue; }
    for (const field of ["ids", "order", "stale", "rendered"]) {
      if (JSON.stringify(got[field]) !== JSON.stringify(entry[field])) diffs.push(`${got.query}: ${field} changed`);
    }
    want.delete(got.query);
  }
  for (const query of want.keys()) diffs.push(`${query}: missing from actual snapshot`);
  return diffs;
}

async function main() {
  const snapshot = await currentSnapshot();
  if (process.argv.includes("--write-golden")) {
    mkdirSync(dirname(GOLDEN), { recursive: true });
    writeFileSync(GOLDEN, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(`seed ${SEED}`);
    console.log(`current recall golden written: ${snapshot.queries.length} queries`);
    return;
  }
  const expected = JSON.parse(readFileSync(GOLDEN, "utf8"));
  const diffs = diffGolden(snapshot, expected);
  const temporal = await temporalComparisons();
  console.log(`seed ${SEED}`);
  console.log(`fixture: ${temporal.changes} changes, ${temporal.facts} facts, ${temporal.events} events`);
  console.log(`point-in-time comparisons: ${temporal.passed}/${temporal.total}`);
  for (const mismatch of temporal.mismatches) console.error(`temporal mismatch: ${JSON.stringify(mismatch)}`);
  console.log(`current recall golden diffs: ${diffs.length}`);
  for (const diff of diffs) console.error(`golden mismatch: ${diff}`);
  if (diffs.length || temporal.mismatches.length || temporal.total !== 120) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
