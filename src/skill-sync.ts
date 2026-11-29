/**
 * Skill sync: an approved skill candidate, written into every agent harness's own skill/rules
 * location — only on an explicit human command, with one `SkillPromoted` receipt per target.
 *
 *   opengate skills promote <id> --to-agents claude,codex,hermes,cursor
 *   opengate skills sync --check        drift report: written / modified by hand / missing / retired-but-present
 *   opengate skills retire <id|name>    removes what we wrote (never a file someone edited, without --force)
 *   opengate skills usage [id|name]     did the agents use it; calls and failures before vs after
 *
 * WHY A HUMAN COMMAND. Harness config dirs (~/.claude, ~/.codex, ~/.hermes, .cursor) are the gate's own
 * self-protection territory: an agent that could write a skill there could write instructions every
 * future session obeys. So this is an authority verb: `agentRefusal` (actor.ts) lets only an
 * interactive terminal with no agent environment through. An agent that tries is refused AND the attempt is
 * written to the ledger (`SkillPromoteRefused`) — an alarm, not a cage (CLAUDE.md rule 3).
 *
 * LOCAL-FIRST, NO DEPS. Targets (all overridable; tests pass a temp `home`):
 *   claude  <home>/.claude/skills/<name>/SKILL.md
 *   codex   $CODEX_HOME|<home>/.codex: skills/<name>/SKILL.md when that dir exists, else a marked block in AGENTS.md
 *   hermes  $HERMES_HOME|<home>/.hermes/skills/opengate/<name>/SKILL.md
 *   cursor  <project>/.cursor/rules/<name>.mdc
 * A harness whose config dir does not exist is SKIPPED, never created: no config dir means the harness is not installed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { agentRefusal, actorFromEnv } from "./actor.ts";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { redact } from "./redact.ts";
import { buildRuns, renderSkill, type SkillCandidate } from "./skill-forge.ts";

export const SKILL_AGENTS = ["claude", "codex", "hermes", "cursor"] as const;
export type SkillAgent = (typeof SKILL_AGENTS)[number];
export type TargetMode = "skill-dir" | "agents-block" | "cursor-rule";

export type Target = { agent: SkillAgent; mode: TargetMode; path: string; detected: boolean; why?: string };

export type Env = Record<string, string | undefined>;
export type Where = { home: string; project: string; env?: Env };

const sha = (t: string): string => createHash("sha256").update(t).digest("hex");
const isDir = (p: string): boolean => { try { return readdirSync(p) !== undefined; } catch { return false; } };

export function parseAgents(raw: string): SkillAgent[] | { error: string } {
  const names = raw === "all" ? [...SKILL_AGENTS] : raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.length) return { error: "--to-agents needs a list: claude,codex,hermes,cursor (or all)" };
  const bad = names.filter((n) => !(SKILL_AGENTS as readonly string[]).includes(n));
  if (bad.length) return { error: `unknown agent(s): ${bad.map((b) => redact(b)).join(", ")} — known: ${SKILL_AGENTS.join(", ")}` };
  return [...new Set(names)] as SkillAgent[];
}

/** Where each harness keeps skills/rules for skill `name`. Pure: looks at the directory tree, writes nothing. */
export function resolveTarget(agent: SkillAgent, name: string, w: Where): Target {
  const env = w.env ?? process.env;
  if (agent === "claude") {
    const root = join(w.home, ".claude");
    return { agent, mode: "skill-dir", path: join(root, "skills", name, "SKILL.md"), detected: isDir(root), ...(isDir(root) ? {} : { why: `${root} does not exist` }) };
  }
  if (agent === "codex") {
    const root = env.CODEX_HOME?.trim() || join(w.home, ".codex");
    if (isDir(join(root, "skills"))) return { agent, mode: "skill-dir", path: join(root, "skills", name, "SKILL.md"), detected: true };
    if (isDir(root)) return { agent, mode: "agents-block", path: join(root, "AGENTS.md"), detected: true };
    return { agent, mode: "agents-block", path: join(root, "AGENTS.md"), detected: false, why: `${root} does not exist` };
  }
  if (agent === "hermes") {
    const root = env.HERMES_HOME?.trim() || join(w.home, ".hermes");
    const skills = join(root, "skills");
    return { agent, mode: "skill-dir", path: join(skills, "opengate", name, "SKILL.md"), detected: isDir(skills), ...(isDir(skills) ? {} : { why: `${skills} does not exist` }) };
  }
  const root = join(w.project, ".cursor");
  return { agent, mode: "cursor-rule", path: join(root, "rules", `${name}.mdc`), detected: isDir(root), ...(isDir(root) ? {} : { why: `${root} does not exist (run from the project, or pass --project)` }) };
}

const bodyOf = (skillMd: string): string => skillMd.replace(/^---[\s\S]*?\n---\n/, "").trim();
const startMark = (name: string): string => `<!-- opengate-skill:${name}:start — written by \`opengate skills promote\`; \`skills retire\` removes it -->`;
const endMark = (name: string): string => `<!-- opengate-skill:${name}:end -->`;
export const blockOf = (name: string, skillMd: string): string => `${startMark(name)}\n${bodyOf(skillMd)}\n${endMark(name)}`;

/** The text a target holds for this skill. For a block target it is the block (what the hash covers), not the whole file. */
export function contentFor(t: Target, name: string, description: string, skillMd: string): string {
  if (t.mode === "agents-block") return blockOf(name, skillMd);
  if (t.mode === "cursor-rule") return `---\ndescription: ${description.replace(/\n/g, " ")}\nalwaysApply: false\n---\n\n${bodyOf(skillMd)}\n`;
  return skillMd;
}

function extractBlock(file: string, name: string): string | null {
  const i = file.indexOf(startMark(name));
  const e = endMark(name);
  const j = file.indexOf(e, i + 1);
  return i >= 0 && j > i ? file.slice(i, j + e.length) : null;
}

/** What is on disk now for this receipt (null = nothing). */
export function currentContent(t: { mode: TargetMode; path: string }, name: string): string | null {
  try {
    const text = readFileSync(t.path, "utf8");
    return t.mode === "agents-block" ? extractBlock(text, name) : text;
  } catch { return null; }
}

export type WriteResult = { action: "written" | "unchanged" | "replaced"; sha256: string };

/** Writes one target. Never overwrites a different file without `force`. Never touches text outside our block. */
export function writeTarget(t: Target, name: string, content: string, force: boolean): WriteResult {
  const digest = sha(content);
  const cur = currentContent(t, name);
  if (cur !== null && sha(cur) === digest) return { action: "unchanged", sha256: digest };
  if (t.mode === "agents-block") {
    let file = "";
    try { file = readFileSync(t.path, "utf8"); } catch { /* new file */ }
    const i = file.indexOf(startMark(name));
    const e = endMark(name);
    const j = file.indexOf(e, i + 1);
    let next: string;
    if (i >= 0 && j > i) {
      if (!force && cur !== null && sha(cur) !== digest && !wasOurs(cur)) throw new Error(`${t.path} has a block for '${name}' we did not write (use --force)`);
      next = `${file.slice(0, i)}${content}${file.slice(j + e.length)}`;
    } else {
      const trimmed = file.replace(/\s+$/, "");
      next = trimmed ? `${trimmed}\n\n${content}\n` : `${content}\n`;
    }
    mkdirSync(dirname(t.path), { recursive: true });
    writeFileSync(t.path, next);
    return { action: cur !== null ? "replaced" : "written", sha256: digest };
  }
  if (cur !== null && !force) throw new Error(`${t.path} already exists and differs (use --force to overwrite)`);
  mkdirSync(dirname(t.path), { recursive: true });
  writeFileSync(t.path, content, { mode: 0o644 });
  return { action: cur !== null ? "replaced" : "written", sha256: digest };
}
const wasOurs = (block: string): boolean => block.includes("written by `opengate skills promote`");

// ── promote ──────────────────────────────────────────────────────────────────

export type Who = { sessionId: string; cwd: string };
export type PromoteOptions = { agents: SkillAgent[]; where: Where; force?: boolean; env?: Env; tty?: boolean; allowOutsideHome?: boolean; announce?: (targets: Target[]) => void };
export type PromoteLine = { agent: SkillAgent; status: "written" | "unchanged" | "replaced" | "skipped" | "failed"; path: string; sha256?: string; detail?: string };
export type PromoteOutcome = { ok: true; lines: PromoteLine[] } | { ok: false; refused: string };

const eventEnv = (o: { env?: Env }): Env => o.env ?? process.env;

/**
 * Writes the skill into each requested harness. HUMAN ONLY: anything but an interactive terminal with no agent
 * environment is refused before a single path is looked at, and the refusal is a receipt.
 */
export function promoteToAgents(c: SkillCandidate, ledger: Ledger, who: Who, o: PromoteOptions): PromoteOutcome {
  const env = eventEnv(o);
  const tty = o.tty ?? !!process.stdin.isTTY;
  const refusal = agentRefusal("`skills promote --to-agents` (it writes into harness config dirs)", env, tty);
  if (refusal) {
    ledger.append({ agent: "opengate", sessionId: who.sessionId, eventType: "SkillPromoteRefused", cwd: who.cwd, payload: { id: c.id, name: c.name, actor: actorFromEnv(env, tty), agents: o.agents } });
    return { ok: false, refused: refusal };
  }
  const skillMd = renderSkill(c);
  const lines: PromoteLine[] = [];
  const targets = o.agents.map((agent) => resolveTarget(agent, c.name, o.where));
  o.announce?.(targets);
  if (!o.allowOutsideHome) {
    const home = resolve(o.where.home);
    const outside = targets.filter((t) => t.agent !== "cursor" && (() => { const r = relative(home, resolve(t.path)); return r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r); })());
    if (outside.length) {
      return { ok: false, refused: `refusing to write outside HOME (${home}): ${outside.map((t) => `${t.agent} → ${t.path}`).join("; ")}. A *_HOME variable (CODEX_HOME, HERMES_HOME) points elsewhere. Nothing was written; pass --allow-outside-home if that is intended. (cursor rules live in the project and are not checked.)` };
    }
  }
  for (const t of targets) {
    const agent = t.agent;
    if (!t.detected) { lines.push({ agent, status: "skipped", path: t.path, detail: t.why ?? "not installed" }); continue; }
    try {
      const r = writeTarget(t, c.name, contentFor(t, c.name, c.description, skillMd), o.force === true);
      lines.push({ agent, status: r.action, path: t.path, sha256: r.sha256 });
      ledger.append({
        agent: "opengate", sessionId: who.sessionId, eventType: "SkillPromoted", cwd: who.cwd,
        payload: { id: c.id, name: c.name, agent, mode: t.mode, path: t.path, sha256: r.sha256, action: r.action, steps: c.steps, receipts: c.receipts, by: "operator" },
      });
    } catch (err) {
      lines.push({ agent, status: "failed", path: t.path, detail: redact(String((err as Error).message)) });
    }
  }
  return { ok: true, lines };
}

// ── state from receipts: drift + retire ──────────────────────────────────────

export type Placed = { id: string; name: string; agent: SkillAgent; mode: TargetMode; path: string; sha256: string; at: string; eventId: number; steps: string[] };

const payloadOf = (e: LedgerEvent): Record<string, unknown> => { try { return JSON.parse(e.payload ?? "{}") as Record<string, unknown>; } catch { return {}; } };
const isAgent = (v: unknown): v is SkillAgent => typeof v === "string" && (SKILL_AGENTS as readonly string[]).includes(v);

/** Latest receipt per (skill id, agent, path): still placed, or retired. Receipts without an `agent` (plain `--to <dir>`) are not ours to police. */
export function placements(events: LedgerEvent[]): { active: Placed[]; retired: Placed[] } {
  const latest = new Map<string, { kind: "placed" | "retired"; p: Placed }>();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.eventType !== "SkillPromoted" && e.eventType !== "SkillRetired") continue;
    const p = payloadOf(e);
    if (!isAgent(p.agent) || typeof p.path !== "string" || typeof p.id !== "string" || typeof p.name !== "string") continue;
    const placed: Placed = {
      id: p.id, name: p.name, agent: p.agent, mode: (p.mode as TargetMode) ?? "skill-dir", path: p.path, sha256: String(p.sha256 ?? ""), at: e.ts, eventId: e.id,
      steps: Array.isArray(p.steps) ? p.steps.filter((s): s is string => typeof s === "string") : [],
    };
    latest.set(`${p.id}\0${p.agent}\0${p.path}`, { kind: e.eventType === "SkillPromoted" ? "placed" : "retired", p: placed });
  }
  const all = [...latest.values()];
  return { active: all.filter((x) => x.kind === "placed").map((x) => x.p), retired: all.filter((x) => x.kind === "retired").map((x) => x.p) };
}

export type DriftState = "ok" | "modified" | "missing" | "retired-but-present";
export type DriftRow = { id: string; name: string; agent: SkillAgent; path: string; state: DriftState };

/** Compares disk with what the receipts say we wrote. Reads only. */
export function driftReport(events: LedgerEvent[]): DriftRow[] {
  const { active, retired } = placements(events);
  const rows: DriftRow[] = [];
  for (const p of active) {
    const cur = currentContent(p, p.name);
    rows.push({ id: p.id, name: p.name, agent: p.agent, path: p.path, state: cur === null ? "missing" : sha(cur) === p.sha256 ? "ok" : "modified" });
  }
  for (const p of retired) if (currentContent(p, p.name) !== null) rows.push({ id: p.id, name: p.name, agent: p.agent, path: p.path, state: "retired-but-present" });
  return rows.sort((a, b) => a.id.localeCompare(b.id) || a.agent.localeCompare(b.agent));
}

export function renderDrift(rows: DriftRow[]): string {
  if (!rows.length) return "No skills placed into agents by `skills promote --to-agents` yet.";
  const bad = rows.filter((r) => r.state !== "ok").length;
  return [
    ...rows.map((r) => `${r.state === "ok" ? "ok      " : r.state.padEnd(8).slice(0, 8)} ${r.id}  ${r.name}  ${r.agent}  ${r.path}`),
    "",
    bad ? `${bad} of ${rows.length} placements drifted from their receipt. Re-run \`skills promote <id> --to-agents … --force\` to restore, or \`skills retire\`.` : `${rows.length} placement(s), all match their receipt.`,
  ].join("\n");
}

export type RetireLine = { agent: SkillAgent; path: string; status: "removed" | "already-gone" | "refused"; detail?: string };

/** Removes what we wrote. A file whose hash no longer matches the receipt was edited by someone: refused without `force`. Human only. */
export function retireSkill(ref: string, ledger: Ledger, who: Who, o: { agents?: SkillAgent[]; force?: boolean; env?: Env; tty?: boolean }): { ok: true; lines: RetireLine[] } | { ok: false; refused: string } {
  const env = o.env ?? process.env;
  const tty = o.tty ?? !!process.stdin.isTTY;
  const refusal = agentRefusal("`skills retire` (it deletes files in harness config dirs)", env, tty);
  if (refusal) {
    ledger.append({ agent: "opengate", sessionId: who.sessionId, eventType: "SkillPromoteRefused", cwd: who.cwd, payload: { op: "retire", ref: redact(ref), actor: actorFromEnv(env, tty) } });
    return { ok: false, refused: refusal };
  }
  const { active } = placements(ledger.scanAll());
  const mine = active.filter((p) => (p.id === ref || p.name === ref || p.id.startsWith(ref.startsWith("sk-") ? ref : `sk-${ref}`)) && (!o.agents || o.agents.includes(p.agent)));
  const lines: RetireLine[] = [];
  for (const p of mine) {
    const cur = currentContent(p, p.name);
    if (cur === null) {
      lines.push({ agent: p.agent, path: p.path, status: "already-gone" });
    } else if (sha(cur) !== p.sha256 && !o.force) {
      lines.push({ agent: p.agent, path: p.path, status: "refused", detail: "edited since it was written (hash differs from the receipt); --force removes it anyway" });
      continue;
    } else removeTarget(p);
    ledger.append({ agent: "opengate", sessionId: who.sessionId, eventType: "SkillRetired", cwd: who.cwd, payload: { id: p.id, name: p.name, agent: p.agent, mode: p.mode, path: p.path, sha256: p.sha256, removed: cur !== null, by: "operator" } });
    if (cur !== null) lines.push({ agent: p.agent, path: p.path, status: "removed" });
  }
  return { ok: true, lines };
}

function removeTarget(p: { mode: TargetMode; path: string; name: string }): void {
  if (p.mode === "agents-block") {
    const file = readFileSync(p.path, "utf8");
    const i = file.indexOf(startMark(p.name));
    const e = endMark(p.name);
    const j = file.indexOf(e, i + 1);
    if (i >= 0 && j > i) writeFileSync(p.path, `${file.slice(0, i).replace(/\s+$/, "")}${file.slice(j + e.length)}`.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\s*$/, "\n"));
    return;
  }
  rmSync(p.path, { force: true });
  if (p.mode === "skill-dir") { try { rmdirSync(dirname(p.path)); } catch { /* the folder holds more than SKILL.md: leave it */ } }
}

// ── usage: did the agents use it, did it help ────────────────────────────────

export type SeqStats = { occurrences: number; failedCalls: number; retryCalls: number; detourCalls: number; days: number };
export type Usage = {
  id: string; name: string; promotedAt: string; agents: SkillAgent[]; daysSince: number;
  /** Skill-tool loads by that name since the first placement, per agent that logged them. */
  loads: number; loadSessions: number; byAgent: Record<string, number>;
  before: SeqStats; after: SeqStats; note: string;
};

const matchesName = (invoked: string, name: string): boolean => invoked === name || invoked.endsWith(`:${name}`);

/** Occurrences of the exact step sequence inside the runs of these events, and what each cost (failures, retries, detours). */
export function sequenceStats(events: LedgerEvent[], steps: string[]): Omit<SeqStats, "days"> {
  const out = { occurrences: 0, failedCalls: 0, retryCalls: 0, detourCalls: 0 };
  if (!steps.length) return out;
  for (const run of buildRuns(events)) {
    for (let i = 0; i + steps.length <= run.steps.length; i++) {
      const seg = run.steps.slice(i, i + steps.length);
      if (!seg.every((s, k) => s.token === steps[k])) continue;
      out.occurrences++;
      const lo = run.calls.indexOf(seg[0]!.first);
      const hi = run.calls.indexOf(seg[seg.length - 1]!.last);
      const inStep = seg.reduce((n, s) => n + s.attempts, 0);
      if (lo >= 0 && hi >= lo) out.detourCalls += Math.max(0, hi - lo + 1 - inStep);
      for (const s of seg) { out.failedCalls += s.failedAttempts; out.retryCalls += s.attempts - 1; }
      i += steps.length - 1;
    }
  }
  return out;
}

/** Associations, not causes: the window before and after the first placement, equal length. Small n is not a signal. */
export function skillUsage(events: LedgerEvent[], opts: { now?: number; ref?: string } = {}): Usage[] {
  const now = opts.now ?? Date.now();
  const { active } = placements(events);
  const byId = new Map<string, Placed[]>();
  for (const p of active) (byId.get(p.id) ?? byId.set(p.id, []).get(p.id)!).push(p);
  const out: Usage[] = [];
  for (const [id, ps] of byId) {
    const first = ps.reduce((a, b) => (a.at <= b.at ? a : b));
    if (opts.ref && !(id === opts.ref || first.name === opts.ref || id.startsWith(opts.ref.startsWith("sk-") ? opts.ref : `sk-${opts.ref}`))) continue;
    const t0 = Date.parse(first.at);
    const spanMs = Math.max(86_400_000, now - t0);
    const afterEv = events.filter((e) => Date.parse(e.ts) >= t0);
    const beforeEv = events.filter((e) => Date.parse(e.ts) < t0 && Date.parse(e.ts) >= t0 - spanMs);
    const byAgent: Record<string, number> = {};
    const sessions = new Set<string>();
    let loads = 0;
    for (const e of afterEv) {
      if (e.toolName !== "Skill" || e.eventType !== "PostToolUse") continue;
      const s = (payloadOf(e).tool_input as { skill?: unknown } | undefined)?.skill;
      if (typeof s !== "string" || !matchesName(s, first.name)) continue;
      loads++; sessions.add(e.sessionId); byAgent[e.agent] = (byAgent[e.agent] ?? 0) + 1;
    }
    const days = Math.round((spanMs / 86_400_000) * 10) / 10;
    const steps = first.steps;
    const b = sequenceStats(beforeEv, steps), a = sequenceStats(afterEv, steps);
    out.push({
      id, name: first.name, promotedAt: first.at, agents: ps.map((p) => p.agent).sort(), daysSince: Math.floor((now - t0) / 86_400_000),
      loads, loadSessions: sessions.size, byAgent,
      before: { ...b, days }, after: { ...a, days },
      note: !steps.length ? "no step sequence on the receipt: only loads are measured"
        : a.occurrences + b.occurrences < 5 ? "fewer than 5 occurrences in total: not a signal yet" : "association over equal windows, not a cause",
    });
  }
  return out.sort((x, y) => x.id.localeCompare(y.id));
}

export function renderUsage(rows: Usage[]): string {
  if (!rows.length) return "No placed skills to measure (promote one with `skills promote <id> --to-agents …`).";
  return rows.map((u) => {
    const per = (s: SeqStats): string => `${s.occurrences}x, ${s.failedCalls} failed, ${s.retryCalls} retries, ${s.detourCalls} detour calls`;
    const ag = Object.keys(u.byAgent).length ? Object.entries(u.byAgent).map(([k, v]) => `${k} ${v}`).join(", ") : "none logged";
    return [
      `${u.id}  ${u.name}  placed ${u.promotedAt.slice(0, 10)} (${u.daysSince}d ago) in ${u.agents.join(", ")}`,
      `  loaded: ${u.loads}x in ${u.loadSessions} session(s) [${ag}]${u.loads === 0 ? "  <- never loaded since promotion" : ""}`,
      `  workflow before (${u.before.days}d): ${per(u.before)}`,
      `  workflow after  (${u.after.days}d): ${per(u.after)}`,
      `  ${u.note}`,
    ].join("\n");
  }).join("\n\n");
}
