/**
 * The operator's hand on the brain: supersede, correct, rescope.
 *
 * Distillation is the only thing that writes facts, and until now the only
 * thing that retired them — and only when a newer fact cited the SAME events
 * (src/distill.ts `retireReplaced`). Measured 20.09.2026, that leaves three
 * things standing that nobody could remove: a fact its own receipt contradicts
 * ("1138 passing tests"; the receipt says 1128), a correction learned from
 * different events beside the claim it corrects, and the same sentence filed
 * under seven worktree directories.
 *
 * Nothing here deletes. A retired fact stays readable and citable (`opengate
 * history fact`), and every operation leaves one ledger event naming the ids it
 * touched — so "who decided this fact was wrong, and when" has an answer. The
 * chain is kept a chain: a fact is superseded once, never by itself, and never
 * by a fact that has itself been retired.
 *
 * These are CLI commands, deliberately absent from the MCP surface. An agent
 * that shares the user's shell can still run them (CLAUDE.md #3: tamper-evident,
 * not tamper-proof) — the receipt records which agent did.
 */
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { critical, findings } from "./redact.ts";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import type { MemoryStore } from "./memory.ts";
import { planHash } from "./plan-hash.ts";

export type Who = { agent: string; sessionId: string; cwd: string; because?: string };
type Refused = { ok: false; why: string };

function standing(store: MemoryStore, id: number, role: string, inCycle = false): Refused | null {
  const m = store.get(id);
  if (!m) return { ok: false, why: `no fact #${id}` };
  if (m.supersededBy !== null && !inCycle) {
    return { ok: false, why: role === "old" ? `#${id} is already superseded by #${m.supersededBy}` : `#${id} no longer stands (superseded by #${m.supersededBy}); supersede by a standing fact` };
  }
  return null;
}

export function supersedeFact(ledger: Ledger, store: MemoryStore, oldId: number, newId: number, who: Who): { ok: true } | Refused {
  if (oldId === newId) return { ok: false, why: "a fact cannot supersede itself" };
  const refused = standing(store, oldId, "old") ?? standing(store, newId, "new");
  if (refused) return refused;
  ledger.appendDerived({
    agent: who.agent, sessionId: who.sessionId, eventType: "FactSuperseded", cwd: who.cwd,
    payload: { old: oldId, by: newId, because: who.because ?? null, via: "operator" },
  }, (_db, receipt) => store.supersedeInTransaction(oldId, newId, receipt.id));
  return { ok: true };
}

/**
 * Replace a wrong fact with a right one. The new fact cites everything the old
 * one did — the receipts are usually right, it is the reading of them that was
 * wrong — plus the correction event itself, which is where the operator's
 * reason lives.
 */
export function correctFact(ledger: Ledger, store: MemoryStore, id: number, statement: string, who: Who): { ok: true; newId: number } | Refused {
  const content = statement.trim();
  if (!content) return { ok: false, why: "the corrected statement is empty" };
  // A fact is recalled into every future session: a secret must never become one.
  if (critical(findings(content))) return { ok: false, why: "the corrected statement contains a critical finding (a secret?)" };
  // A member of a supersession cycle is what the sync hint tells the operator to correct, so it
  // may be: the new fact stands, but no retired pointer moves (30.09 review 3, finding 3).
  const inCycle = store.cycles().some((members) => members.includes(id));
  const refused = standing(store, id, "old", inCycle);
  if (refused) return refused;
  const old = store.get(id)!;
  const { value: fresh } = ledger.appendDerived({
    agent: who.agent, sessionId: who.sessionId, eventType: "FactCorrected", cwd: who.cwd,
    payload: { old: id, because: who.because ?? null, via: "operator" },
  }, (_db, receipt) => {
    const replacement = store.addInTransaction({
      kind: old.kind, content, scope: old.scope,
      // Asserted by a person who read the receipt, not inferred by a model.
      confidence: 1,
      sourceEventIds: [...old.sourceEventIds, receipt.id],
    });
    if (!inCycle) store.supersedeInTransaction(id, replacement.id, receipt.id);
    return replacement;
  });
  return { ok: true, newId: fresh.id };
}

const WORKTREES = "/.claude/worktrees/";
const rootCache = new Map<string, string>();

/**
 * The project a directory belongs to. A harness worktree (`<repo>/.claude/
 * worktrees/<name>`) is recognised by its path alone, so it resolves long after
 * the directory is gone. Otherwise the nearest `.git` at or above the directory
 * decides, read directly, no git process: a DIRECTORY is the repository itself,
 * a FILE pointing into `<repo>/.git/worktrees/` is a sibling worktree of
 * `<repo>`. Measured 20.09.2026: a chained `cd` into a subdirectory filed 8
 * facts under it, out of reach of same-project recall. The walk stops
 * below the home directory — dotfiles kept in `~/.git` must not fold every
 * project into one. No marker above: it stays its own project.
 */
export function projectRoot(dir: string): string {
  const hit = rootCache.get(dir);
  if (hit !== undefined) return hit;
  let root = dir;
  // Separators normalised for the worktree marker: Windows paths use `\`.
  const at = dir.replace(/\\/g, "/").indexOf(WORKTREES);
  if (at > 0) root = dir.slice(0, at);
  else if (isAbsolute(dir)) {
    const home = homedir();
    for (let d = dir; d !== home && dirname(d) !== d; d = dirname(d)) {
      const marker = gitMarker(d);
      if (marker === null) continue;
      root = marker === "dir" ? d : marker;
      break;
    }
  }
  rootCache.set(dir, root);
  return root;
}

/** `"dir"` for a repository, the main repo's path for a sibling worktree, null for neither. */
function gitMarker(dir: string): "dir" | string | null {
  const path = join(dir, ".git");
  try {
    if (statSync(path).isDirectory()) return "dir";
    // Git for Windows writes `gitdir: C:/…`, other tools `C:\\…`: either separator, and the answer in this
    // platform's own form, or it never equals the cwd it is compared with (04.10 Windows CI).
    const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/\s]+\s*$/m.exec(readFileSync(path, "utf8"));
    // A submodule's `.git` file points elsewhere: it is its own project.
    return m?.[1] ? normalize(m[1]) : "dir";
  } catch {
    return null;
  }
}

export type RescopePlan = { moves: { from: string; to: string; facts: number }[] };

/** Plan lock hash (`--expect-plan`): the moves are sorted by scope, so their order carries no meaning. */
export function rescopeHash(plan: RescopePlan): string {
  return planHash(plan, { unordered: ["moves"] });
}

/** What an apply returns: `refused` is set (and nothing was written) when `expect` no longer matches the plan. */
export type PlanApplied = { facts: number; plan: string; refused?: { expected: string; current: string } };

/**
 * Where every fact's scope SHOULD be. `map` is for what cannot be derived — a
 * sibling worktree that was deleted leaves no marker to read, only the
 * operator knows where it belonged.
 */
export function planRescope(store: MemoryStore, opts: { map?: Record<string, string> }): RescopePlan {
  const counts = new Map<string, number>();
  for (const m of store.all()) counts.set(m.scope, (counts.get(m.scope) ?? 0) + 1);
  const moves: RescopePlan["moves"] = [];
  for (const [from, facts] of counts) {
    const to = opts.map?.[from] ?? projectRoot(from);
    if (to !== from) moves.push({ from, to, facts });
  }
  moves.sort((a, b) => a.from.localeCompare(b.from));
  return { moves };
}

/** Superseded facts move too: a history chain that changes project halfway is a broken chain. */
export function applyRescope(ledger: Ledger, store: MemoryStore, plan: RescopePlan, who: Who, expect?: string): PlanApplied {
  const hash = rescopeHash(plan);
  if (expect !== undefined && expect !== hash) return { facts: 0, plan: hash, refused: { expected: expect, current: hash } };
  if (!plan.moves.length) return { facts: 0, plan: hash };
  const db = ledger.database;
  let facts = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const update = db.prepare("UPDATE memories SET scope = ? WHERE scope = ?");
    for (const move of plan.moves) facts += Number(update.run(move.to, move.from).changes);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  ledger.append({
    agent: who.agent, sessionId: who.sessionId, eventType: "FactsRescoped", cwd: who.cwd,
    payload: { moves: plan.moves, facts, plan: hash, via: "operator" },
  });
  return { facts, plan: hash };
}

export type RecitePlan = {
  moves: { fact: number; from: number[]; to: number[] }[];
  /** Facts left alone: at least one gate citation has no call behind it (a denied call never ran). */
  unmapped: { fact: number; gates: number[] }[];
};

/** Plan lock hash (`--expect-plan`): facts and their citations are sets of ids, order is not meaningful. */
export function reciteHash(plan: RecitePlan): string {
  return planHash(plan, { unordered: ["moves", "unmapped", "from", "to", "gates"] });
}

/** How far past a gate decision its call is looked for, in ledger ids. A call lands right after its decision; parallel sessions interleave. */
const RECITE_WINDOW = 200;

/**
 * A fact that cites ONLY the gate's decision cites no evidence: since c1228a1
 * a GateDecision is not shown to the distiller, so neither `judge facts` nor a
 * relearn can reach it (measured 20.09.2026: 40 standing facts in one project;
 * `retireReplaced` leaves a fact alone when none of its events were read). The
 * evidence exists — it is the call the gate decided, recorded right after it.
 *
 * Model-free and exact: a decision maps to the first later PostToolUse of the
 * same session and tool whose input summarises to the decision's own `summary`
 * (`sameCall` is the gate's `summarize`). A fact moves only when EVERY citation
 * maps; one with any real evidence is not this function's business.
 */
export function planRecite(store: MemoryStore, events: LedgerEvent[], sameCall: (toolName: string, toolInput: unknown) => string): RecitePlan {
  const byId = new Map(events.map((e) => [e.id, e]));
  const posts = new Map<string, LedgerEvent[]>();
  for (const e of events) {
    if (e.eventType !== "PostToolUse" || !e.toolName) continue;
    const k = `${e.sessionId}\n${e.toolName}`;
    (posts.get(k) ?? posts.set(k, []).get(k)!).push(e);
  }
  const callOf = (gate: LedgerEvent): number | null => {
    let summary: unknown;
    try { summary = (JSON.parse(gate.payload ?? "") as { summary?: unknown }).summary; } catch { return null; }
    if (typeof summary !== "string" || !gate.toolName) return null;
    for (const p of posts.get(`${gate.sessionId}\n${gate.toolName}`) ?? []) {
      if (p.id <= gate.id) continue;
      if (p.id > gate.id + RECITE_WINDOW) break;
      try {
        if (sameCall(gate.toolName, (JSON.parse(p.payload ?? "") as { tool_input?: unknown }).tool_input) === summary) return p.id;
      } catch { /* an unreadable payload is not a match */ }
    }
    return null;
  };

  const plan: RecitePlan = { moves: [], unmapped: [] };
  for (const m of store.current()) {
    const cited = store.sourcesOf(m.id).map((id) => byId.get(id));
    if (!cited.length || !cited.every((e) => e?.eventType === "GateDecision")) continue;
    const gates = cited as LedgerEvent[];
    const to = gates.map(callOf);
    const missing = gates.filter((_, i) => to[i] === null).map((g) => g.id);
    if (missing.length) plan.unmapped.push({ fact: m.id, gates: missing });
    else plan.moves.push({ fact: m.id, from: gates.map((g) => g.id), to: [...new Set(to as number[])] });
  }
  return plan;
}

/** Nothing is deleted: each fact is superseded by one with the same words, citing the calls plus the one receipt that says why. */
export function applyRecite(ledger: Ledger, store: MemoryStore, plan: RecitePlan, who: Who, expect?: string): PlanApplied {
  const hash = reciteHash(plan);
  if (expect !== undefined && expect !== hash) return { facts: 0, plan: hash, refused: { expected: expect, current: hash } };
  if (!plan.moves.length) return { facts: 0, plan: hash };
  const { value: facts } = ledger.appendDerived({
    agent: who.agent, sessionId: who.sessionId, eventType: "FactsRecited", cwd: who.cwd,
    payload: { facts: plan.moves, because: who.because ?? "a gate decision is not evidence; the call it decided is", plan: hash, via: "operator" },
  }, (_db, receipt) => {
    let changed = 0;
    for (const move of plan.moves) {
      const old = store.get(move.fact);
      if (!old || old.supersededBy !== null) continue;
      const fresh = store.addInTransaction({ kind: old.kind, content: old.content, scope: old.scope, confidence: old.confidence, sourceEventIds: [...move.to, receipt.id] });
      store.supersedeInTransaction(old.id, fresh.id, receipt.id);
      changed++;
    }
    return changed;
  });
  return { facts, plan: hash };
}
