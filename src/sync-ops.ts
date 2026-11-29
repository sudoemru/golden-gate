import type { Ledger, LedgerEvent } from "./ledger.ts";
import { MemoryStore, type MemoryKind } from "./memory.ts";
import { NoteStore, type Kind } from "./notes.ts";
import { TaskStore } from "./tasks.ts";
import { GoalStore } from "./goals.ts";
import { redact, redactValue } from "./redact.ts";
import { AGENT_NAME } from "./agents.ts";
import { addMember, fingerprintOf, parsePublicKey, roster } from "./team.ts";

export type OriginRef = { device: string; id: number };

type FactAdded = { type: "FactAdded"; ref: OriginRef; kind: MemoryKind; content: string; scope: string; confidence: number; citations: OriginRef[]; createdAt: string };
type FactSuperseded = { type: "FactSuperseded"; old: OriginRef; by: OriginRef; at: string };
type NoteAdded = { type: "NoteAdded"; ref: OriginRef; kind: Kind; content: string; area: string | null; sessionId: string; createdAt: string };
type TaskOpened = { type: "TaskOpened"; ref: OriginRef; content: string; area: string | null; scope: string | null; sessionId: string; goal: OriginRef | null; createdAt: string };
type TaskClosed = { type: "TaskClosed"; task: OriginRef; closedAt: string };
type GoalOpened = { type: "GoalOpened"; ref: OriginRef; content: string; scope: string | null; sessionId: string; createdAt: string };
type GoalClosed = { type: "GoalClosed"; goal: OriginRef; closedAt: string };
type DeviceIntroduced = { type: "DeviceIntroduced"; name: string; publicKey: string };
export type BrainOp = DeviceIntroduced | FactAdded | FactSuperseded | NoteAdded | TaskOpened | TaskClosed | GoalOpened | GoalClosed;

export type SyncEvent = {
  ref: OriginRef;
  ts: string;
  agent: string;
  sessionId: string;
  eventType: string;
  toolName: string | null;
  payload: unknown;
  cwd: string | null;
};

export type BrainState = {
  localDevice: string | null;
  refs: {
    events: Record<string, number>;
    facts: Record<string, number>;
    notes: Record<string, number>;
    tasks: Record<string, number>;
    goals: Record<string, number>;
  };
  published: { facts: number[]; notes: number[]; tasks: number[]; goals: number[] };
  observed: { factSuperseded: Record<string, number | null>; taskClosed: Record<string, string | null>; goalClosed: Record<string, string | null>; introduced: string[] };
};

export function emptyBrainState(): BrainState {
  return {
    localDevice: null,
    refs: { events: {}, facts: {}, notes: {}, tasks: {}, goals: {} },
    published: { facts: [], notes: [], tasks: [], goals: [] },
    observed: { factSuperseded: {}, taskClosed: {}, goalClosed: {}, introduced: [] },
  };
}

const refKey = (ref: OriginRef): string => `${ref.device}:${ref.id}`;
const cloneState = (state: BrainState): BrainState => JSON.parse(JSON.stringify(state)) as BrainState;

function reverse(refs: Record<string, number>): Map<number, OriginRef> {
  const out = new Map<number, OriginRef>();
  for (const [key, local] of Object.entries(refs)) {
    const match = /^([a-f0-9]{8}):(\d+)$/.exec(key);
    if (match) out.set(local, { device: match[1]!, id: Number(match[2]) });
  }
  return out;
}

function entityRef(localId: number, own: string, imported: Map<number, OriginRef>): OriginRef {
  return imported.get(localId) ?? { device: own, id: localId };
}

function parsedPayload(event: LedgerEvent): unknown {
  if (event.encrypted) return "[encrypted]";
  if (event.payload === null) return null;
  try { return JSON.parse(event.payload) as unknown; } catch { return event.payload; }
}

/** One local event as it travels: every string redacted, a sealed payload as `[encrypted]`. Also the ledger layer's unit (sync-layers.ts). */
export function wireEvent(event: LedgerEvent, device: string): SyncEvent {
  return {
    ref: { device, id: event.id }, ts: event.ts,
    agent: redact(event.agent), sessionId: redact(event.sessionId), eventType: redact(event.eventType),
    toolName: event.toolName === null ? null : redact(event.toolName),
    payload: redactValue(parsedPayload(event)), cwd: event.cwd === null ? null : redact(event.cwd),
  };
}

/** Snapshot newly-originated brain changes. Imported local ids are excluded, which is the G2 echo boundary. */
export function collectBrainOps(ledger: Ledger, device: string, state: BrainState): { ops: BrainOp[]; events: SyncEvent[]; state: BrainState } {
  if (!/^[a-f0-9]{8}$/.test(device)) throw new Error("invalid device fingerprint");
  const next = cloneState(state);
  next.localDevice = device;
  const factImported = reverse(next.refs.facts);
  const taskImported = reverse(next.refs.tasks);
  const goalImported = reverse(next.refs.goals);
  const published = {
    facts: new Set(next.published.facts), notes: new Set(next.published.notes),
    tasks: new Set(next.published.tasks), goals: new Set(next.published.goals),
  };
  const ops: BrainOp[] = [];
  // Introduce every device this one trusts, once, so a device paired later
  // still learns the others (30.09 review 2, finding 1). Devices learned by
  // introduction are in the roster too, so they are passed on.
  const introduced = new Set(next.observed.introduced ?? []);
  for (const member of roster(ledger).members) {
    const id = member.fingerprint.replaceAll(":", "").slice(0, 8);
    if (!member.roles.includes("device") || id === device || introduced.has(id)) continue;
    ops.push({ type: "DeviceIntroduced", name: member.name, publicKey: member.publicKey });
    introduced.add(id);
  }
  next.observed.introduced = [...introduced];
  const eventIds = new Set<number>();
  const facts = new MemoryStore(ledger).all();
  const notes = new NoteStore(ledger).all(1_000_000).sort((a, b) => a.id - b.id);
  const tasks = new TaskStore(ledger).all(1_000_000).sort((a, b) => a.id - b.id);
  const goals = new GoalStore(ledger).all().sort((a, b) => a.id - b.id);

  for (const fact of facts) {
    if (factImported.has(fact.id) || published.facts.has(fact.id)) continue;
    const citations: OriginRef[] = [];
    let complete = true;
    for (const id of fact.sourceEventIds) {
      const row = ledger.database.prepare("SELECT source_uuid FROM events WHERE id = ?").get(id) as { source_uuid: string | null } | undefined;
      if (row?.source_uuid === null) { citations.push({ device, id }); eventIds.add(id); continue; }
      // An event a peer sent keeps its origin in its source_uuid, so the citation
      // survives a lost state.json (29.09 review, finding 3).
      const origin = importedEventOrigin(row?.source_uuid ?? null);
      if (!origin) { complete = false; break; }
      citations.push(origin);
    }
    if (!complete || !citations.length) continue;
    ops.push({ type: "FactAdded", ref: { device, id: fact.id }, kind: fact.kind, content: redact(fact.content), scope: redact(fact.scope), confidence: fact.confidence, citations, createdAt: fact.createdAt });
    published.facts.add(fact.id);
  }
  const noteImported = reverse(next.refs.notes);
  for (const note of notes) {
    if (noteImported.has(note.id) || published.notes.has(note.id)) continue;
    ops.push({ type: "NoteAdded", ref: { device, id: note.id }, kind: note.kind, content: redact(note.content), area: note.area === null ? null : redact(note.area), sessionId: redact(note.sessionId), createdAt: note.createdAt });
    published.notes.add(note.id);
  }
  for (const goal of goals) {
    if (goalImported.has(goal.id) || published.goals.has(goal.id)) continue;
    ops.push({ type: "GoalOpened", ref: { device, id: goal.id }, content: redact(goal.content), scope: goal.scope === null ? null : redact(goal.scope), sessionId: redact(goal.sessionId), createdAt: goal.createdAt });
    published.goals.add(goal.id);
  }
  for (const task of tasks) {
    if (taskImported.has(task.id) || published.tasks.has(task.id)) continue;
    ops.push({ type: "TaskOpened", ref: { device, id: task.id }, content: redact(task.content), area: task.area === null ? null : redact(task.area), scope: task.scope === null ? null : redact(task.scope), sessionId: redact(task.sessionId), goal: task.goalId === null ? null : entityRef(task.goalId, device, goalImported), createdAt: task.createdAt });
    published.tasks.add(task.id);
  }
  const shared = (id: number): boolean => factImported.has(id) || published.facts.has(id);
  for (const fact of facts) {
    const seen = next.observed.factSuperseded[String(fact.id)];
    if (seen === undefined && factImported.has(fact.id)) continue;
    if ((seen ?? null) !== fact.supersededBy && fact.supersededBy !== null) {
      // Name only facts every peer can resolve; a fact still waiting to be
      // published would stall each reader on this record. Retried next run.
      if (!shared(fact.id) || !shared(fact.supersededBy)) continue;
      // The origin's retirement time travels with the op, so as-of recall on a
      // peer matches this device instead of using the import time (30.09 review 2, finding 3).
      const at = fact.invalidatedByEvent === null ? undefined : ledger.getMany([fact.invalidatedByEvent])[0]?.ts;
      if (at === undefined) continue;
      ops.push({ type: "FactSuperseded", old: entityRef(fact.id, device, factImported), by: entityRef(fact.supersededBy, device, factImported), at });
    }
    next.observed.factSuperseded[String(fact.id)] = fact.supersededBy;
  }
  for (const task of tasks) {
    const seen = next.observed.taskClosed[String(task.id)];
    if (seen === undefined && taskImported.has(task.id)) continue;
    if ((seen ?? null) !== task.closedAt && task.closedAt !== null) ops.push({ type: "TaskClosed", task: entityRef(task.id, device, taskImported), closedAt: task.closedAt });
    next.observed.taskClosed[String(task.id)] = task.closedAt;
  }
  for (const goal of goals) {
    const seen = next.observed.goalClosed[String(goal.id)];
    if (seen === undefined && goalImported.has(goal.id)) continue;
    if ((seen ?? null) !== goal.closedAt && goal.closedAt !== null) ops.push({ type: "GoalClosed", goal: entityRef(goal.id, device, goalImported), closedAt: goal.closedAt });
    next.observed.goalClosed[String(goal.id)] = goal.closedAt;
  }
  next.published = { facts: [...published.facts], notes: [...published.notes], tasks: [...published.tasks], goals: [...published.goals] };
  const events = ledger.getMany([...eventIds]).map((event) => wireEvent(event, device));
  return { ops, events, state: next };
}

/** Commit only the operations carried by one brain record. The collector's
 * full snapshot cannot be committed when its output is split: doing so would
 * silently mark later batches published (29.10, oversized first record). */
export function brainStateAfter(state: BrainState, device: string, ops: readonly BrainOp[]): BrainState {
  const next = cloneState(state);
  next.localDevice = device;
  const add = (kind: keyof BrainState["published"], id: number): void => {
    if (!next.published[kind].includes(id)) next.published[kind].push(id);
  };
  const local = (kind: "facts" | "tasks" | "goals", ref: OriginRef): number | undefined =>
    ref.device === device ? ref.id : next.refs[kind][refKey(ref)];
  for (const op of ops) {
    if (op.type === "DeviceIntroduced") {
      const id = fingerprintOf(op.publicKey).replaceAll(":", "").slice(0, 8);
      next.observed.introduced ??= [];
      if (!next.observed.introduced.includes(id)) next.observed.introduced.push(id);
    } else if (op.type === "FactAdded") {
      add("facts", op.ref.id);
      next.observed.factSuperseded[String(op.ref.id)] ??= null;
    } else if (op.type === "NoteAdded") add("notes", op.ref.id);
    else if (op.type === "GoalOpened") {
      add("goals", op.ref.id);
      next.observed.goalClosed[String(op.ref.id)] ??= null;
    } else if (op.type === "TaskOpened") {
      add("tasks", op.ref.id);
      next.observed.taskClosed[String(op.ref.id)] ??= null;
    } else if (op.type === "FactSuperseded") {
      const old = local("facts", op.old);
      const by = local("facts", op.by);
      if (old !== undefined && by !== undefined) next.observed.factSuperseded[String(old)] = by;
    } else if (op.type === "TaskClosed") {
      const id = local("tasks", op.task);
      if (id !== undefined) next.observed.taskClosed[String(id)] = op.closedAt;
    } else if (op.type === "GoalClosed") {
      const id = local("goals", op.goal);
      if (id !== undefined) next.observed.goalClosed[String(id)] = op.closedAt;
    }
  }
  return next;
}

/** The only type an imported event is stored under. Readers that grant or
 * count anything (roster, approvals, budget counters, distill) select by
 * event_type, so a peer's `TeamMemberAdded` lands inert; the original type
 * stays inside the payload for `why`/history (29.09 review, finding 2). */
export const IMPORTED_EVENT_TYPE = "SyncEvent";

export type ApplyFailure = "unresolved" | "refused";
/** `unresolved`: names something whose record has not arrived yet — retried.
 * `refused`: breaks a sync rule — the record is never applied. */
export class SyncApplyError extends Error {
  readonly kind: ApplyFailure;
  constructor(kind: ApplyFailure, message: string) {
    super(message);
    this.name = "SyncApplyError";
    this.kind = kind;
  }
}

type EntityKind = "facts" | "notes" | "tasks" | "goals";
const TABLES: Record<EntityKind, string> = { facts: "memories", notes: "notes", tasks: "tasks", goals: "goals" };
const CREATES: Record<string, EntityKind> = { FactAdded: "facts", NoteAdded: "notes", TaskOpened: "tasks", GoalOpened: "goals" };
const FP8 = /^[a-f0-9]{8}$/;

type ApplyInput = { device: string; seq: number; name: string; self?: string | null; events: SyncEvent[]; ops: BrainOp[] };

const refused = (message: string): SyncApplyError => new SyncApplyError("refused", message);

function isRef(value: unknown): value is OriginRef {
  const ref = value as OriginRef | null;
  return typeof ref === "object" && ref !== null && typeof ref.device === "string" && FP8.test(ref.device) && Number.isSafeInteger(ref.id) && ref.id > 0;
}

function text(value: unknown, what: string, optional = false): void {
  if (optional && value === null) return;
  if (typeof value !== "string" || (!optional && !value.trim())) throw refused(`${what} is malformed`);
}

/** A close or supersession time must be a canonical ISO instant: it is compared
 * as text, so anything else would order wrongly (30.09 review 2, findings 3 and 4). */
function isoTime(value: unknown, what: string): void {
  text(value, what);
  // Only the four-digit-year form: `+275760-…` and `-000001-…` round-trip through Date but
  // either wins or loses every comparison forever (30.09 review 3, finding 2).
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value as string)) throw refused(`${what} is malformed`);
  const time = Date.parse(value as string);
  if (Number.isNaN(time) || new Date(time).toISOString() !== value) throw refused(`${what} is malformed`);
}

function importedEventOrigin(sourceUuid: string | null): OriginRef | null {
  const match = sourceUuid === null ? null : /^sync:event:([a-f0-9]{8}):(\d+)$/.exec(sourceUuid);
  return match ? { device: match[1]!, id: Number(match[2]) } : null;
}

function rowBySource(ledger: Ledger, sourceUuid: string): number | null {
  const row = ledger.database.prepare("SELECT id FROM events WHERE source_uuid = ?").get(sourceUuid) as { id: number } | undefined;
  return row?.id ?? null;
}

function receipt(ledger: Ledger, sourceUuid: string, agent: string, type: string, payload: unknown): void {
  ledger.append({ agent, sessionId: sourceUuid, eventType: type, payload: redactValue(payload) }, { sourceUuid });
}

function receiptLocalId(ledger: Ledger, receiptId: number): number {
  const [row] = ledger.getMany([receiptId]);
  const localId = row?.payload ? (JSON.parse(row.payload) as { localId?: unknown }).localId : undefined;
  if (typeof localId !== "number" || !Number.isSafeInteger(localId)) throw new Error("receipt is unreadable");
  return localId;
}

function column(ledger: Ledger, kind: "facts" | "tasks" | "goals", id: number): number | string | null {
  const name = kind === "facts" ? "superseded_by" : "closed_at";
  const row = ledger.database.prepare(`SELECT ${name} AS value FROM ${TABLES[kind]} WHERE id = ?`).get(id) as { value: number | string | null } | undefined;
  return row?.value ?? null;
}

/**
 * Map an origin ref to a local id. Our own entities keep their id — we never
 * re-key rows we originated — so a peer closing or citing them resolves here
 * instead of stalling (29.09 review, finding 3). A ref to the sending device
 * must already exist (its log is applied in order); a ref to a third device may
 * simply not have arrived yet.
 */
function resolveEntity(ledger: Ledger, state: BrainState, input: ApplyInput, self: string | null, kind: EntityKind, ref: unknown, what: string): number {
  if (!isRef(ref)) throw refused(`${what} reference is malformed`);
  const key = refKey(ref);
  if (self !== null && ref.device === self) {
    const exists = ledger.database.prepare(`SELECT 1 FROM ${TABLES[kind]} WHERE id = ?`).get(ref.id) !== undefined;
    if (!exists || Object.values(state.refs[kind]).includes(ref.id)) throw refused(`${what} ${key} was never originated on this device`);
    return ref.id;
  }
  const id = state.refs[kind][key];
  if (id !== undefined) return id;
  if (ref.device === input.device) throw refused(`${what} ${key} was never published by its own device`);
  throw new SyncApplyError("unresolved", `${what} ${key} has not arrived from its device yet`);
}

function resolveEvent(ledger: Ledger, state: BrainState, input: ApplyInput, self: string | null, ref: unknown): number {
  if (!isRef(ref)) throw refused("citation reference is malformed");
  const key = refKey(ref);
  if (self !== null && ref.device === self) {
    const row = ledger.database.prepare("SELECT source_uuid FROM events WHERE id = ?").get(ref.id) as { source_uuid: string | null } | undefined;
    if (row?.source_uuid !== null) throw refused(`citation ${key} is not an event this device originated`);
    return ref.id;
  }
  const id = state.refs.events[key] ?? rowBySource(ledger, `sync:event:${key}`);
  if (id !== null) return id;
  if (ref.device === input.device) throw refused(`citation ${key} was never sent by its own device`);
  throw new SyncApplyError("unresolved", `citation ${key} has not arrived from its device yet`);
}

/** A record creates entities only under its own device and never re-points a ref (29.09 review, finding 5). */
function created(state: BrainState, input: ApplyInput, kind: EntityKind, ref: unknown, what: string): string {
  if (!isRef(ref)) throw refused(`${what} reference is malformed`);
  if (ref.device !== input.device) throw refused(`a record from ${input.device} cannot create a ${what} born on ${ref.device}`);
  const key = refKey(ref);
  if (state.refs[kind][key] !== undefined) throw refused(`${what} ${key} already exists here; a ref is never re-pointed`);
  return key;
}

/** The op already landed, but the state that remembers it may not have been
 * saved. Rebuild the cache entries its apply would have left — refs from the
 * receipt, observed values from the store — so later ops resolve and nothing
 * imported is republished as local (29.09 review, finding 3). */
function restore(ledger: Ledger, state: BrainState, op: BrainOp, receiptId: number, entity: (kind: EntityKind, ref: unknown, what: string) => number): void {
  try {
    const kind = CREATES[op.type];
    if (kind && "ref" in op) {
      const localId = receiptLocalId(ledger, receiptId);
      state.refs[kind][refKey(op.ref)] ??= localId;
      if (kind === "facts") state.observed.factSuperseded[String(localId)] ??= null;
      if (kind === "tasks") state.observed.taskClosed[String(localId)] ??= null;
      if (kind === "goals") state.observed.goalClosed[String(localId)] ??= null;
    } else if (op.type === "FactSuperseded") {
      const id = entity("facts", op.old, "fact");
      state.observed.factSuperseded[String(id)] ??= column(ledger, "facts", id) as number | null;
    } else if (op.type === "TaskClosed") {
      const id = entity("tasks", op.task, "task");
      state.observed.taskClosed[String(id)] ??= column(ledger, "tasks", id) as string | null;
    } else if (op.type === "GoalClosed") {
      const id = entity("goals", op.goal, "goal");
      state.observed.goalClosed[String(id)] ??= column(ledger, "goals", id) as string | null;
    }
  } catch { /* only a cache entry is missing; the op itself is already in the ledger */ }
}

type Known = { name: string; fingerprint: string };
/** What an introduced key becomes here. A known fingerprint is never touched; a taken name gets the
 * record id appended; a record-id collision with another key is refused, not added (30.09 review 2, finding 1).
 * A fingerprint in `revoked` is refused too: a peer's introduction must never undo a removal
 * (30.09 review 3, finding 1). Pairing passes none — it is an explicit operator action with the
 * fingerprint confirmed, so it may re-pair a revoked device. */
export function planIntroduction(known: readonly Known[], name: string, publicKey: string, revoked: readonly { fingerprint: string }[] = []):
  { kind: "known" } | { kind: "revoked"; fingerprint: string; reason: string } | { kind: "clash"; fingerprint: string; reason: string } | { kind: "add"; name: string; fingerprint: string } {
  const fingerprint = fingerprintOf(publicKey);
  if (known.some((member) => member.fingerprint === fingerprint)) return { kind: "known" };
  if (revoked.some((member) => member.fingerprint === fingerprint)) return { kind: "revoked", fingerprint, reason: "revoked on this device" };
  const id = fingerprint.replaceAll(":", "").slice(0, 8);
  const clash = known.find((member) => member.fingerprint.replaceAll(":", "").slice(0, 8) === id);
  if (clash) return { kind: "clash", fingerprint, reason: `record id ${id} is already held by ${clash.name}` };
  const taken = (candidate: string): boolean => known.some((member) => member.name === candidate);
  const chosen = taken(name) ? `${name.slice(0, 31)}-${id}` : name;
  // A fallback name that is also taken would make addMember throw mid-record; refuse it like a clash.
  if (taken(chosen)) return { kind: "clash", fingerprint, reason: `names ${name} and ${chosen} are both taken` };
  return { kind: "add", name: chosen, fingerprint };
}

type ApplyResult = { applied: number; skipped: number; cycles?: string[] };

const brief = (text: string): string => { const one = redact(text).replace(/\s+/g, " ").trim(); return one.length > 60 ? `${one.slice(0, 57)}...` : one; };

/**
 * A supersession cycle is convergent (every device applies the same edges), so
 * it is not refused — refusal would depend on arrival order. It is made loud
 * instead: walk `superseded_by` from the new successor; if it comes back to the
 * retired fact, one `SyncFactCycle` receipt (deduped by the sorted origin refs)
 * and a message for the engine (30.09 review 2, finding 5).
 */
function reportCycle(ledger: Ledger, state: BrainState, store: MemoryStore, oldId: number, byId: number, self: string, agent: string): string | null {
  const members = [oldId];
  let at: number | null = byId;
  // `members` stops a chain that loops without passing oldId, so no count bound is needed.
  while (at !== null) {
    if (at === oldId) {
      const imported = reverse(state.refs.facts);
      const refs = members.map((id) => refKey(entityRef(id, self, imported))).sort();
      const sourceUuid = `sync:cycle:${refs.join(",")}`;
      if (rowBySource(ledger, sourceUuid) !== null) return null;
      receipt(ledger, sourceUuid, agent, "SyncFactCycle", { facts: refs });
      const names = members.map((id) => `"${brief(store.get(id)?.content ?? "?")}"`).join(" -> ");
      return `facts ${refs.join(", ")} supersede each other (${names}) and none stands; resolve it with \`opengate fact correct <id> \"<what is true>\"\` (e.g. #${oldId})`;
    }
    if (members.includes(at)) return null;
    members.push(at);
    at = store.get(at)?.supersededBy ?? null;
  }
  return null;
}

function run(ledger: Ledger, state: BrainState, input: ApplyInput, dry: boolean): ApplyResult {
  const self = input.self ?? state.localDevice;
  const agent = `device:${redact(input.name)}@${input.device}`;
  const entity = (kind: EntityKind, ref: unknown, what: string): number => resolveEntity(ledger, state, input, self, kind, ref, what);
  const event = (ref: unknown): number => resolveEvent(ledger, state, input, self, ref);
  let placeholder = 0; // dry run: entities this record will create resolve to negative stand-ins

  for (const item of input.events) {
    if (!item || !isRef(item.ref) || item.ref.device !== input.device) throw refused(`a record from ${input.device} may carry only its own events`);
    if (typeof item.ts !== "string") throw refused("event timestamp is malformed");
    const key = refKey(item.ref);
    const sourceUuid = `sync:event:${key}`;
    const existing = rowBySource(ledger, sourceUuid);
    if (existing !== null) { state.refs.events[key] ??= existing; continue; }
    if (dry) { state.refs.events[key] = --placeholder; continue; }
    const row = ledger.append({
      agent, sessionId: sourceUuid, eventType: IMPORTED_EVENT_TYPE,
      payload: redactValue({ origin: item.ref, eventType: item.eventType, toolName: item.toolName, sessionId: item.sessionId, cwd: item.cwd, payload: item.payload }),
    }, { ts: item.ts, sourceUuid });
    state.refs.events[key] = row.id;
  }

  let count = 0;
  let skipped = 0;
  const cycles: string[] = [];
  for (let index = 0; index < input.ops.length; index++) {
    const op = input.ops[index]!;
    if (!op || typeof op !== "object") throw refused(`op ${index} is malformed`);
    const sourceUuid = `sync:op:${input.device}:${input.seq}:${index}`;
    const receiptId = rowBySource(ledger, sourceUuid);
    if (receiptId !== null) { restore(ledger, state, op, receiptId, entity); skipped++; continue; }
    if (op.type === "DeviceIntroduced") {
      text(op.name, "introduced device name"); text(op.publicKey, "introduced device key");
      if (!AGENT_NAME.test(op.name)) throw refused("introduced device name is malformed");
      let publicKey: string;
      try { publicKey = parsePublicKey(op.publicKey); } catch { throw refused("introduced device key is malformed"); }
      if (dry) continue;
      // The only way a record adds a roster member: a `device`-only one. An
      // existing fingerprint is never touched — no role, name or removal change.
      const current = roster(ledger);
      const plan = planIntroduction(current.members, op.name, publicKey, current.revoked);
      if (plan.kind === "known") continue;
      if (plan.kind === "clash" || plan.kind === "revoked") receipt(ledger, sourceUuid, agent, "DeviceIntroductionRefused", { by: input.device, name: op.name, fingerprint: plan.fingerprint, reason: plan.reason });
      else {
        addMember(ledger, { name: plan.name, publicKey, roles: ["device"] }, sourceUuid);
        receipt(ledger, sourceUuid, agent, "DeviceIntroduced", { by: input.device, name: plan.name, fingerprint: plan.fingerprint });
      }
    } else if (op.type === "FactAdded") {
      const key = created(state, input, "facts", op.ref, "fact");
      text(op.kind, "fact kind"); text(op.content, "fact content"); text(op.scope, "fact scope"); text(op.createdAt, "fact time");
      if (typeof op.confidence !== "number" || !Number.isFinite(op.confidence)) throw refused("fact confidence is malformed");
      if (!Array.isArray(op.citations) || !op.citations.length) throw refused("a fact needs at least one citation");
      const sources = op.citations.map(event);
      if (dry) { state.refs.facts[key] = --placeholder; continue; }
      const fact = new MemoryStore(ledger).add({ kind: op.kind, content: op.content, scope: op.scope, confidence: op.confidence, sourceEventIds: sources }, { createdAt: op.createdAt });
      state.refs.facts[key] = fact.id;
      state.observed.factSuperseded[String(fact.id)] = null;
      receipt(ledger, sourceUuid, agent, "SyncFactAdded", { origin: op.ref, localId: fact.id });
    } else if (op.type === "FactSuperseded") {
      const oldId = entity("facts", op.old, "fact");
      const byId = entity("facts", op.by, "fact");
      if (oldId === byId) throw refused("a fact cannot supersede itself");
      try { isoTime(op.at, "supersession time"); } catch { throw refused("supersession time is malformed"); }
      if (dry) continue;
      const store = new MemoryStore(ledger);
      // A fact cannot stop standing before it started: an `at` at or before the old fact's
      // valid_from event time is raised to 1 ms after it (a zero-length interval would never
      // stand at any cutoff). The receipt carries the raised time, so every device records the
      // same instant (30.09 review 3, finding 2).
      const startTs = (ledger.database.prepare("SELECT e.ts FROM memories m JOIN events e ON e.id = m.valid_from_event WHERE m.id = ?").get(oldId) as { ts: string } | undefined)?.ts ?? null;
      const at = startTs !== null && op.at <= startTs ? new Date(Date.parse(startTs) + 1).toISOString() : op.at;
      const current = store.get(oldId)?.supersededBy ?? null;
      const currentRef = current === null ? null : entityRef(current, self ?? input.device, reverse(state.refs.facts));
      if (currentRef === null || refKey(op.by).localeCompare(refKey(currentRef)) > 0) {
        ledger.appendDerived(
          { agent, sessionId: sourceUuid, eventType: "SyncFactSuperseded", payload: redactValue({ old: op.old, by: op.by }) },
          (_db, row) => store.supersedeFromPeerInTransaction(oldId, byId, row.id),
          { sourceUuid, ts: at },
        );
        const cycle = reportCycle(ledger, state, store, oldId, byId, self ?? input.device, agent);
        if (cycle) cycles.push(cycle);
      } else {
        // The loser keeps the pointer but may still be the earliest retirement.
        ledger.appendDerived(
          { agent, sessionId: sourceUuid, eventType: "SyncFactSuperseded", payload: redactValue({ old: op.old, by: op.by }) },
          (_db, row) => store.supersedeFromPeerInTransaction(oldId, null, row.id),
          { sourceUuid, ts: at },
        );
      }
      state.observed.factSuperseded[String(oldId)] = store.get(oldId)?.supersededBy ?? null;
    } else if (op.type === "NoteAdded") {
      const key = created(state, input, "notes", op.ref, "note");
      text(op.kind, "note kind"); text(op.content, "note content"); text(op.area, "note area", true); text(op.createdAt, "note time");
      if (dry) { state.refs.notes[key] = --placeholder; continue; }
      const note = new NoteStore(ledger).add({ kind: op.kind, content: op.content, area: op.area, sessionId: `sync:${key}`, createdAt: op.createdAt });
      state.refs.notes[key] = note.id;
      receipt(ledger, sourceUuid, agent, "SyncNoteAdded", { origin: op.ref, localId: note.id });
    } else if (op.type === "GoalOpened") {
      const key = created(state, input, "goals", op.ref, "goal");
      text(op.content, "goal content"); text(op.scope, "goal scope", true); text(op.createdAt, "goal time");
      if (dry) { state.refs.goals[key] = --placeholder; continue; }
      const goal = new GoalStore(ledger).add({ content: op.content, scope: op.scope, sessionId: `sync:${key}`, createdAt: op.createdAt });
      state.refs.goals[key] = goal.id;
      state.observed.goalClosed[String(goal.id)] = null;
      receipt(ledger, sourceUuid, agent, "SyncGoalOpened", { origin: op.ref, localId: goal.id });
    } else if (op.type === "TaskOpened") {
      const key = created(state, input, "tasks", op.ref, "task");
      text(op.content, "task content"); text(op.area, "task area", true); text(op.scope, "task scope", true); text(op.createdAt, "task time");
      const goalId = op.goal === null ? null : entity("goals", op.goal, "goal");
      if (dry) { state.refs.tasks[key] = --placeholder; continue; }
      const task = new TaskStore(ledger).add({ content: op.content, area: op.area, scope: op.scope, sessionId: `sync:${key}`, goalId, createdAt: op.createdAt });
      state.refs.tasks[key] = task.id;
      state.observed.taskClosed[String(task.id)] = null;
      receipt(ledger, sourceUuid, agent, "SyncTaskOpened", { origin: op.ref, localId: task.id });
    } else if (op.type === "TaskClosed") {
      const taskId = entity("tasks", op.task, "task");
      isoTime(op.closedAt, "task close time");
      if (dry) continue;
      // Earliest close wins on every device (30.09 review 2, finding 4).
      new TaskStore(ledger).closeFromPeer(taskId, op.closedAt);
      // Observe what the store holds, not what the op said: when our own
      // earlier close wins, re-publishing the loser would ping-pong forever.
      state.observed.taskClosed[String(taskId)] = column(ledger, "tasks", taskId) as string | null;
      receipt(ledger, sourceUuid, agent, "SyncTaskClosed", { task: op.task });
    } else if (op.type === "GoalClosed") {
      const goalId = entity("goals", op.goal, "goal");
      isoTime(op.closedAt, "goal close time");
      if (dry) continue;
      new GoalStore(ledger).closeFromPeer(goalId, op.closedAt);
      state.observed.goalClosed[String(goalId)] = column(ledger, "goals", goalId) as string | null;
      receipt(ledger, sourceUuid, agent, "SyncGoalClosed", { goal: op.goal });
    } else {
      throw refused(`op ${index} has an unknown type`);
    }
    count++;
  }
  return cycles.length ? { applied: count, skipped, cycles } : { applied: count, skipped };
}

/**
 * Apply one verified record, all or nothing as far as the record itself can
 * decide: a dry pass resolves and validates every op against a scratch copy of
 * the state first, so an unresolvable or refused record writes nothing
 * (29.09 review: a throw at op k used to leave ops 0..k-1 applied with their
 * refs unsaved). `source_uuid` makes a repeated record a no-op; a crash between
 * two ops is healed by `restore` on the next run.
 */
export function applyBrainOps(ledger: Ledger, state: BrainState, input: ApplyInput): ApplyResult {
  run(ledger, cloneState(state), input, true);
  return run(ledger, state, input, false);
}
