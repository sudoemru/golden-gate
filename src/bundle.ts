/**
 * Moving knowledge between machines — `opengate export` / `opengate import-bundle`.
 *
 * A ledger is local by design (ADR — the operator's own SQLite file). But an
 * operator with two machines, or a team sharing one project's brain, needs a
 * way to move a slice of it across without standing up a server. This is that
 * slice: one scope's events and facts, plus any events those facts cite as
 * receipts, together with notes/tasks/goals/agents linked to the scope's own
 * events, as one signed JSON file.
 *
 * REDACTED, NOT RE-HASHABLE. Rule 4 (never ship an unredacted string) means
 * every payload in the file has already been through `redactValue()` — and a
 * redacted payload no longer reproduces the original event hash (hash
 * material is the plaintext). So a bundle is verified two ways that do not
 * require recomputing content hashes: LINKAGE (does every event's `prevHash`
 * match its predecessor's `hash`, inside the bundle's own slice) and
 * SIGNATURE (does the bundle's canonical JSON match an HMAC made with a key
 * only the exporter's operator has). Neither claims the payload is byte-for-
 * byte what was recorded; both claim the sequence has not been edited since
 * export.
 *
 * IMPORTED EVENTS ARE NEW LOCAL EVENTS, not a foreign chain grafted on. They
 * get their own hash, computed from the importing ledger's own tail, exactly
 * like a live hook event. `source_uuid` (already used by `import.ts` for
 * transcript replay) is what makes re-importing the same file a no-op: it is
 * built from the bundle's own content hash, so the same bytes always produce
 * the same ids and `INSERT OR IGNORE` does the rest.
 *
 * MEMORIES NEED EXPLICIT CITATIONS; NOTES/TASKS/GOALS DO NOT. `MemoryStore.add`
 * takes `sourceEventIds` directly, so importing a fact means remapping every
 * cited id through the newly-created local events — and refusing the fact
 * outright if even one citation cannot be remapped (an uncited memory is not
 * a memory, see memory.ts). Notes, tasks and goals work differently: their
 * stores derive receipts themselves from `sessionId` at write time. Since
 * imported events keep their ORIGINAL sessionId, calling `add({ sessionId:
 * <original> })` after the events are in finds exactly that session's local
 * tail and attaches it — no separate remapping path needed. The trade-off:
 * the re-derived tail is "that session's last few imported events *now*",
 * which coincides with the original receipt whenever the bundle carries that
 * session's events in full, but can drift if only part of a session's
 * activity was in scope. Acceptable — it never produces a false citation,
 * only a possibly different true one.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "./canonical-json.ts";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentName, AgentStore, type Agent } from "./agents.ts";
import { GoalStore, type Goal } from "./goals.ts";
import { Ledger, type EventInput, type LedgerEvent } from "./ledger.ts";
import { attachCold } from "./ledger-cold.ts";
import { MemoryStore, type Memory } from "./memory.ts";
import { NoteStore, type Note } from "./notes.ts";
import { redactValue } from "./redact.ts";
import { TaskStore, type Task } from "./tasks.ts";

export const BUNDLE_VERSION = 1 as const;

/** No store here exposes an unbounded `all()` — a generous cap stands in for one. */
const EXPORT_ALL_LIMIT = 1_000_000;

export type BundleEvent = {
  id: number;
  ts: string;
  agent: string;
  sessionId: string;
  eventType: string;
  toolName: string | null;
  /** Parsed JSON (or the raw string if it did not parse), already redacted.
   * The literal string `"[encrypted]"` when `encrypted` is true — a sealed
   * row this ledger could not open never ships as ciphertext or as null. */
  payload: unknown;
  payloadBytes: number | null;
  cwd: string | null;
  prevHash: string;
  hash: string;
  /** True when the source row was sealed (`OPENGATE_KEY`) and could not be
   * opened at export time — no key, wrong key, or a corrupt envelope. */
  encrypted: boolean;
  /** Present only when this full event is outside the requested event scope
   * and is carried because a fact in that scope cites it. */
  via?: "receipt";
  elided: false;
};

/**
 * A placeholder for an event that is outside the export scope but sits
 * between two in-scope events in the global chain. The exporter must not
 * silently drop it — a gap there is indistinguishable from a broken chain —
 * but it must also carry no payload, tool name, cwd, or anything else about
 * another project's activity. Only enough to verify linkage.
 */
export type BundleStub = {
  id: number;
  prevHash: string;
  hash: string;
  elided: true;
};

export type BundleEntry = BundleEvent | BundleStub;

export type BundleChain = {
  first: { id: number; prevHash: string } | null;
  last: { id: number; hash: string } | null;
  /** All full events, both scoped and receipts (matches non-elided entries). */
  count: number;
  /** Out-of-scope events carried only as linkage stubs between first and last. */
  elided: number;
};

export type BundleSignature = { alg: "hmac-sha256"; value: string };

export type Bundle = {
  version: typeof BUNDLE_VERSION;
  exportedAt: string;
  source: { host: string; agent: string; opengate: string };
  scope: string;
  since: string | null;
  /** Id-ordered; full (redacted) scoped/receipt events interleaved with
   * elided stubs for unrelated events that fall between them. */
  events: BundleEntry[];
  memories: Memory[];
  notes: Note[];
  tasks: Task[];
  goals: Goal[];
  agents: Agent[];
  chain: BundleChain;
  signature: BundleSignature | null;
};

// ── canonical JSON + signature ──────────────────────────────────────────────

export { canonicalJson } from "./canonical-json.ts";

/** HMAC-SHA256 over the bundle's canonical JSON, excluding `signature` itself. */
export function signBundle(bundle: Bundle, key: string): string {
  const { signature: _drop, ...rest } = bundle;
  return createHmac("sha256", key).update(canonicalJson(rest)).digest("hex");
}

/** `false` for a missing signature, a wrong key, or content that changed since signing. */
export function verifySignature(bundle: Bundle, key: string): boolean {
  if (!bundle.signature) return false;
  let expected: string;
  try {
    expected = signBundle(bundle, key);
  } catch {
    return false;
  }
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(bundle.signature.value, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readPkgVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0"; // a missing/unreadable package.json must not block an export
  }
}

function toBundleEvent(e: LedgerEvent, via?: "receipt"): BundleEvent {
  // scanAll() already decrypted this row through the Ledger's own OPENGATE_KEY
  // (if any); a row it could not open comes back as payload: null, encrypted:
  // true. That is never exported as null (indistinguishable from "no
  // payload") or as ciphertext — a plain, honest marker instead.
  if (e.encrypted) {
    return {
      id: e.id, ts: e.ts, agent: e.agent, sessionId: e.sessionId, eventType: e.eventType,
      toolName: e.toolName, payload: "[encrypted]", payloadBytes: e.payloadBytes, cwd: e.cwd,
      prevHash: e.prevHash, hash: e.hash, encrypted: true, ...(via ? { via } : {}), elided: false,
    };
  }
  let payload: unknown = null;
  if (e.payload !== null) {
    try {
      payload = JSON.parse(e.payload);
    } catch {
      payload = e.payload; // not JSON we wrote; carry the text as-is
    }
  }
  return {
    id: e.id, ts: e.ts, agent: e.agent, sessionId: e.sessionId, eventType: e.eventType,
    toolName: e.toolName, payload, payloadBytes: e.payloadBytes, cwd: e.cwd,
    prevHash: e.prevHash, hash: e.hash, encrypted: false, ...(via ? { via } : {}), elided: false,
  };
}

/** `{ id, prevHash, hash, elided: true }` — nothing else. */
function toBundleStub(e: LedgerEvent): BundleStub {
  return { id: e.id, prevHash: e.prevHash, hash: e.hash, elided: true };
}

/** An item counts as "linked to this scope" only if EVERY citation is inside it — a
 * partly-linked item cannot have all its citations remapped on the far end either. */
function linked<T extends { sourceEventIds: number[] }>(items: T[], scopedIds: Set<number>): T[] {
  return items.filter((item) => item.sourceEventIds.length > 0 && item.sourceEventIds.every((id) => scopedIds.has(id)));
}

/** Goals carry a second receipt array for closure — both must be fully inside
 * the scope (an empty `closeSourceEventIds` on an open, or receipt-less
 * closed, goal passes trivially). */
function linkedGoals(goals: Goal[], scopedIds: Set<number>): Goal[] {
  return goals.filter(
    (g) =>
      g.sourceEventIds.length > 0 &&
      g.sourceEventIds.every((id) => scopedIds.has(id)) &&
      g.closeSourceEventIds.every((id) => scopedIds.has(id)),
  );
}

/**
 * The session that produced a closed goal's first closing receipt, once that
 * event has a local id — `GoalStore.close(id, sessionId)` derives its own
 * closing receipts from that session's local tail, so this is how a closed
 * goal's closure gets re-attached to real (remapped) local events rather than
 * the importing CLI's own session.
 */
function closingSessionOf(ledger: Ledger, idMap: Map<number, number>, closeSourceEventIds: number[]): string | undefined {
  const firstOrig = closeSourceEventIds[0];
  if (firstOrig === undefined) return undefined;
  const localId = idMap.get(firstOrig);
  if (localId === undefined) return undefined;
  const row = ledger.database.prepare("SELECT session_id FROM events WHERE id = ?").get(localId) as { session_id: string } | undefined;
  return row?.session_id;
}

// ── export ───────────────────────────────────────────────────────────────

export type ExportOptions = {
  /** Project directory — matches `LedgerEvent.cwd`, the same "scope" goals/tasks/memories use. */
  scope: string;
  since?: string;
  /** `OPENGATE_BUNDLE_KEY`. Omit to export unsigned. */
  key?: string;
  /** Preserve the old behaviour: facts need every receipt inside the event scope. */
  strictScope?: boolean;
};

export type ExportCounts = {
  events: number;
  facts: number;
  /** Facts selected by their own scope that need at least one external receipt. */
  factsCarried: number;
  /** Unique full events added because a selected fact cites them. */
  receiptEvents: number;
  /** Facts that exist but were not (fully) receipted to this scope's events — not in the bundle. */
  factsExcluded: number;
  notes: number;
  tasks: number;
  goals: number;
  agents: number;
};

export function exportBundle(ledger: Ledger, opts: ExportOptions): { bundle: Bundle; counts: ExportCounts } {
  attachCold(ledger); // ADR-037: a tiered payload is exported from its cold segment, never as null
  const sinceMs = opts.since ? Date.parse(opts.since) : null;
  const all = ledger.scanAll();
  const scoped = all.filter((e) => e.cwd === opts.scope && (sinceMs === null || Number.isNaN(sinceMs) || Date.parse(e.ts) >= sinceMs));
  const scopedIds = new Set(scoped.map((e) => e.id));

  const memoryStore = new MemoryStore(ledger);
  const noteStore = new NoteStore(ledger);
  const taskStore = new TaskStore(ledger);
  const goalStore = new GoalStore(ledger);
  const agentStore = new AgentStore(ledger);

  const allMemories = memoryStore.all();
  const scopedMemories = allMemories.filter((memory) => memory.scope === opts.scope);
  const memories = opts.strictScope
    ? linked(scopedMemories, scopedIds)
    : scopedMemories.filter((memory) => memory.sourceEventIds.length > 0);
  const receiptIds = new Set<number>();
  if (!opts.strictScope) {
    for (const memory of memories) {
      for (const id of memory.sourceEventIds) {
        if (!scopedIds.has(id)) receiptIds.add(id);
      }
    }
  }
  const factsCarried = memories.filter((memory) => memory.sourceEventIds.some((id) => receiptIds.has(id))).length;
  const notes = linked(noteStore.all(EXPORT_ALL_LIMIT), scopedIds);
  const tasks = linked(taskStore.all(EXPORT_ALL_LIMIT), scopedIds);
  const goals = linkedGoals(goalStore.all(), scopedIds);

  const agentNames = new Set(scoped.map((e) => e.agent));
  const agents = [...agentNames]
    .map((name) => agentStore.get(name))
    .filter((a): a is Agent => a !== null);

  const fullIds = new Set([...scopedIds, ...receiptIds]);
  const full = all.filter((event) => fullIds.has(event.id));
  const first = full[0];
  const last = full.at(-1);

  // Id-ordered: scoped events and out-of-scope fact receipts stay full;
  // every unrelated event between the first and last full event becomes an
  // elided stub. Dropping those rows would leave a later full event's
  // prevHash pointing at a hash the bundle no longer carries. Nothing before
  // `first` or after `last` is touched: `chain.first.prevHash` still links to
  // the local predecessor, which is never itself included.
  const entries: BundleEntry[] = [];
  let elided = 0;
  if (first && last) {
    for (const e of all) {
      if (e.id < first.id || e.id > last.id) continue;
      if (fullIds.has(e.id)) {
        entries.push(toBundleEvent(e, receiptIds.has(e.id) ? "receipt" : undefined));
      } else {
        entries.push(toBundleStub(e));
        elided++;
      }
    }
  }

  const unsigned: Bundle = {
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    source: { host: hostname(), agent: agentName(), opengate: readPkgVersion() },
    scope: opts.scope,
    since: opts.since ?? null,
    events: entries,
    memories,
    notes,
    tasks,
    goals,
    agents,
    chain: {
      first: first ? { id: first.id, prevHash: first.prevHash } : null,
      last: last ? { id: last.id, hash: last.hash } : null,
      count: full.length,
      elided,
    },
    signature: null,
  };

  // Redact BEFORE signing: the signature attests to what the file actually ships.
  const bundle = redactValue(unsigned) as Bundle;
  if (opts.key) {
    bundle.signature = { alg: "hmac-sha256", value: signBundle(bundle, opts.key) };
  }

  return {
    bundle,
    counts: {
      events: scoped.length,
      facts: memories.length,
      factsCarried,
      receiptEvents: receiptIds.size,
      factsExcluded: scopedMemories.length - memories.length,
      notes: notes.length,
      tasks: tasks.length,
      goals: goals.length,
      agents: agents.length,
    },
  };
}

/** Recording an export is telemetry, never a reason to fail the command. */
export function recordExportRun(
  ledger: Ledger,
  sessionId: string,
  scope: string,
  since: string | null,
  outPath: string,
  counts: ExportCounts,
  signed: boolean,
): void {
  try {
    ledger.append({
      agent: "opengate",
      sessionId,
      eventType: "export",
      cwd: scope,
      payload: { scope, since, out: outPath, signed, ...counts },
    });
  } catch {
    /* the export already happened; a failed receipt must not undo it */
  }
}

// ── import ───────────────────────────────────────────────────────────────

export type ImportOptions = {
  /** `OPENGATE_BUNDLE_KEY`, needed only to verify a signed bundle. */
  key?: string;
};

export type ImportResult = {
  verified: "signature" | "linkage-only";
  fileSha256: string;
  events: number;
  /** Out-of-scope stubs the bundle carried for linkage only — never written. */
  elided: number;
  /** Full events carried solely as fact receipts in the exported bundle. */
  receiptEvents: number;
  facts: number;
  rejectedFacts: number;
  skippedFacts: number;
  /** Supersede links not applied: the old fact was already retired, or its replacement no longer stands. */
  supersessionsSkipped: number;
  notes: number;
  tasks: number;
  goals: number;
  agents: number;
  warnings: string[];
};

const standsNow = (store: MemoryStore, id: number): boolean => store.get(id)?.supersededBy === null;

/**
 * Which remapped supersede links to apply, in an order that can succeed.
 *
 * Bundle order is id order, and ids are not chain order: a fact can be
 * replaced by an older one that is itself replaced later (2 -> 1 -> 3). A link
 * therefore waits until no remaining link retires its `old` as someone's `by`.
 * Dedupe can also point a link at a fact this ledger already retired, or aim
 * two links at one local fact. Such links are skipped and counted, never
 * thrown: the events and facts are already imported, and a chain is never
 * extended through a fact that no longer stands.
 */
export function planSupersessions(
  candidates: Array<{ old: number; by: number }>,
  store: MemoryStore,
): { apply: Array<{ old: number; by: number }>; skipped: number } {
  const remaining = [...candidates];
  const ordered: Array<{ old: number; by: number }> = [];
  while (remaining.length) {
    const next = remaining.findIndex((pair) => !remaining.some((other) => other !== pair && other.by === pair.old));
    // A cycle (only dedupe can make one) has no safe first link: take bundle order and let the check below skip.
    ordered.push(remaining.splice(next === -1 ? 0 : next, 1)[0]!);
  }
  const retired = new Set<number>();
  const stands = (id: number) => !retired.has(id) && standsNow(store, id);
  const apply: Array<{ old: number; by: number }> = [];
  for (const pair of ordered) {
    if (!stands(pair.old) || !stands(pair.by)) continue;
    apply.push(pair);
    retired.add(pair.old);
  }
  return { apply, skipped: candidates.length - apply.length };
}

export function importBundle(ledger: Ledger, bundle: Bundle, opts: ImportOptions = {}): ImportResult {
  const warnings: string[] = [];
  let verified: "signature" | "linkage-only";

  // (1) signature: verify if present, refuse if unverifiable, warn-and-trust if absent.
  if (bundle.signature) {
    if (!opts.key) {
      throw new Error("bundle is signed but no OPENGATE_BUNDLE_KEY was provided to verify it — refusing to import unverified");
    }
    if (!verifySignature(bundle, opts.key)) {
      throw new Error("bundle signature does not match its content — refusing to import a tampered or mis-keyed bundle");
    }
    verified = "signature";
  } else {
    warnings.push("unsigned — importing on trust");
    verified = "linkage-only";
  }

  // (2) linkage: the bundle's own FULL sequence — elided stubs included —
  // must be unbroken. Checking only the full events would repeat the
  // measured defect from the other end: an exporter that silently dropped an
  // out-of-scope event must not be able to produce a bundle that still
  // "verifies" here just because the remaining full events happen to be
  // internally consistent.
  const fullEvents = bundle.events.filter((e): e is BundleEvent => !e.elided);
  const elidedEntries = bundle.events.filter((e): e is BundleStub => e.elided);
  const receiptEvents = fullEvents.filter((e) => e.via === "receipt").length;
  for (let i = 1; i < bundle.events.length; i++) {
    const prev = bundle.events[i - 1]!;
    const cur = bundle.events[i]!;
    if (cur.prevHash !== prev.hash) {
      throw new Error(`bundle chain is broken between event ${prev.id} and ${cur.id} — refusing to import`);
    }
  }
  if (bundle.chain.count !== fullEvents.length) {
    throw new Error("bundle chain count does not match its event list — refusing to import");
  }
  if (bundle.chain.elided !== elidedEntries.length) {
    throw new Error("bundle chain elided count does not match its event list — refusing to import");
  }

  const fileSha256 = createHash("sha256").update(canonicalJson(bundle)).digest("hex");
  const prefix = fileSha256.slice(0, 16);
  const remoteAgent = `${bundle.source.agent}@${bundle.source.host}`;

  // (3) events: only the full (non-elided) ones are ever written to the
  // local ledger — a stub carries no payload/tool/cwd and exists purely to
  // let (2) verify linkage across another project's events.
  const items = fullEvents.map((be) => ({
    event: {
      agent: remoteAgent,
      sessionId: be.sessionId,
      eventType: be.eventType,
      toolName: be.toolName,
      payload: be.payload,
      cwd: be.cwd,
    } satisfies EventInput,
    ts: be.ts,
    sourceUuid: `${prefix}:${be.id}`,
  }));
  const eventsWritten = ledger.appendMany(items);

  // Map original bundle event id -> local ledger id, via source_uuid. This works
  // whether the row was just written or already existed from a prior import.
  const idMap = new Map<number, number>();
  if (items.length) {
    const uuids = items.map((it) => it.sourceUuid);
    const placeholders = uuids.map(() => "?").join(",");
    const rows = ledger.database
      .prepare(`SELECT id, source_uuid FROM events WHERE source_uuid IN (${placeholders})`)
      .all(...uuids) as Array<{ id: number; source_uuid: string }>;
    const bySourceUuid = new Map(rows.map((r) => [r.source_uuid, r.id]));
    for (const be of fullEvents) {
      const local = bySourceUuid.get(`${prefix}:${be.id}`);
      if (local !== undefined) idMap.set(be.id, local);
    }
  }

  // (4) + (5) facts: explicit citation remap, reject if unmappable, dedupe by (kind, scope, content).
  const memoryStore = new MemoryStore(ledger);
  const memoryIdMap = new Map<number, number>();
  let facts = 0;
  let rejectedFacts = 0;
  let skippedFacts = 0;
  for (const m of bundle.memories) {
    const mapped: number[] = [];
    let unmappable = m.sourceEventIds.length === 0;
    for (const origId of m.sourceEventIds) {
      const local = idMap.get(origId);
      if (local === undefined) {
        unmappable = true;
        break;
      }
      mapped.push(local);
    }
    if (unmappable) {
      rejectedFacts++;
      continue;
    }
    const existing = memoryStore.all(m.scope).find((x) => x.kind === m.kind && x.content === m.content);
    if (existing) {
      skippedFacts++;
      memoryIdMap.set(m.id, existing.id);
      continue;
    }
    const created = memoryStore.add({ kind: m.kind, content: m.content, scope: m.scope, confidence: m.confidence, sourceEventIds: mapped });
    memoryIdMap.set(m.id, created.id);
    facts++;
  }
  // Supersede chain, remapped — second pass so both ends of every link already exist.
  const candidates: Array<{ old: number; by: number }> = [];
  for (const m of bundle.memories) {
    if (m.supersededBy === null) continue;
    const oldLocal = memoryIdMap.get(m.id);
    const newLocal = memoryIdMap.get(m.supersededBy);
    if (oldLocal !== undefined && newLocal !== undefined && oldLocal !== newLocal) {
      // Already linked exactly this way (a re-import): nothing to apply, nothing skipped.
      if (memoryStore.get(oldLocal)?.supersededBy !== newLocal) candidates.push({ old: oldLocal, by: newLocal });
    }
  }
  const { apply: supersessionPairs, skipped: supersessionsSkipped } = planSupersessions(candidates, memoryStore);
  if (supersessionPairs.length) {
    ledger.appendDerived({
      agent: "opengate", sessionId: "manual", eventType: "FactsSuperseded", cwd: bundle.scope,
      payload: { pairs: supersessionPairs, via: "bundle" },
    }, (_db, receipt) => {
      for (const pair of supersessionPairs) {
        // Re-checked under the write lock. Only a concurrent writer can make a
        // planned pair inapplicable here; skipping it beats aborting an import
        // whose events and facts are already in.
        if (!standsNow(memoryStore, pair.old) || !standsNow(memoryStore, pair.by)) continue;
        memoryStore.supersedeInTransaction(pair.old, pair.by, receipt.id);
      }
    });
  }

  // (6a) goals first — tasks may reference a goal id and need the remap ready.
  const goalStore = new GoalStore(ledger);
  const goalIdMap = new Map<number, number>();
  let goals = 0;
  for (const g of bundle.goals) {
    const existing = goalStore.all().find((x) => x.content === g.content && x.scope === g.scope);
    if (existing) {
      goalIdMap.set(g.id, existing.id);
      continue;
    }
    const created = goalStore.add({ content: g.content, scope: g.scope, sessionId: g.sessionId });
    if (g.closedAt !== null) goalStore.close(created.id, closingSessionOf(ledger, idMap, g.closeSourceEventIds));
    goalIdMap.set(g.id, created.id);
    goals++;
  }

  // (6b) notes
  const noteStore = new NoteStore(ledger);
  let notes = 0;
  for (const n of bundle.notes) {
    const existing = noteStore.all(EXPORT_ALL_LIMIT).find((x) => x.kind === n.kind && x.content === n.content && x.area === n.area);
    if (existing) continue;
    noteStore.add({ kind: n.kind, content: n.content, area: n.area, sessionId: n.sessionId });
    notes++;
  }

  // (6c) tasks
  const taskStore = new TaskStore(ledger);
  let tasks = 0;
  for (const t of bundle.tasks) {
    const existing = taskStore.all(EXPORT_ALL_LIMIT).find((x) => x.content === t.content && x.scope === t.scope);
    if (existing) continue;
    const goalId = t.goalId !== null ? goalIdMap.get(t.goalId) ?? null : null;
    const created = taskStore.add({ content: t.content, area: t.area, scope: t.scope, sessionId: t.sessionId, goalId });
    if (t.closedAt !== null) taskStore.close(created.id);
    tasks++;
  }

  // (6d) agents — register() already upserts by name, so this is naturally idempotent.
  const agentStore = new AgentStore(ledger);
  let agents = 0;
  for (const a of bundle.agents) {
    const isNew = agentStore.get(a.name) === null;
    try {
      agentStore.register(a.name, { harness: a.harness, persona: a.persona, sessionId: a.sessionId });
      if (isNew) agents++;
    } catch {
      /* an agent record this install does not recognise (e.g. an unknown harness)
         must not abort the rest of the import */
    }
  }

  // (7) the receipt.
  const result: ImportResult = {
    verified, fileSha256, events: eventsWritten, elided: elidedEntries.length, receiptEvents, facts, rejectedFacts, skippedFacts,
    supersessionsSkipped, notes, tasks, goals, agents, warnings,
  };
  try {
    ledger.append({
      agent: "opengate",
      sessionId: "manual",
      eventType: "import-bundle",
      cwd: bundle.scope,
      payload: { file: fileSha256, source: bundle.source, ...result },
    });
  } catch {
    /* the import already happened; a failed receipt must not undo it */
  }
  return result;
}
