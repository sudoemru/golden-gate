/**
 * The `resume` layer (sync plan 5.7) and the resume block (5.9).
 *
 * At Stop-time a session becomes a small handoff, built model-free from the
 * ledger: the last prompts, files touched, commands, failures, open threads and
 * the commits the events show as made but not pushed. Handoffs travel as ops on
 * the `resume` layer, sealed and pushed by the engine like brain ops. On the
 * receiving device they are stored as inert `SyncHandoff` events and read back
 * by `resumeBlock` at session start, for THIS project only.
 *
 * Everything here is fail-open on the read side (a courtesy at session start)
 * and treats a peer's ops as untrusted input: shape-checked, re-redacted and
 * clipped before anything is stored.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { projectRoot } from "./fact-ops.ts";
import { estTokens } from "./recall.ts";
import { redact } from "./redact.ts";
import { TaskStore } from "./tasks.ts";
import { SyncApplyError } from "./sync-ops.ts";
import { queuedRecords, settingsPath } from "./sync-state.ts";

export const HANDOFF_MAX_BYTES = 3000;
export const RESUME_TOKENS = 160;
/** A handoff older than this is history, not a hand-off. */
export const RESUME_MAX_AGE_DAYS = 14;
const SESSIONS_PER_RECORD = 6;
const EVENTS_PER_SESSION = 400;
const WINDOW_DAYS = 14;
const REPO_WINDOW_DAYS = 30;
/** Inlined into the read query in resumeBlock (a literal is what lets the partial index idx_events_sync_handoff answer it), so keep it a plain word. */
export const HANDOFF_EVENT_TYPE = "SyncHandoff";

export type ProjectId = { name: string; remote: string | null };
export type GitState = { unpushed: number; last: string | null };
export type SessionHandoff = {
  type: "SessionHandoff";
  session: string;
  startedAt: string;
  endedAt: string;
  project: ProjectId;
  events: number;
  prompts: string[];
  files: string[];
  fileCount: number;
  commands: string[];
  commandCount: number;
  failures: string[];
  failureCount: number;
  threads: string[];
  git: GitState;
};
export type ResumeState = { sessions: Record<string, number> };

const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, n - 1).trimEnd()}…`;
};
const safe = (s: string, n: number): string => clip(redact(s), n);
const sha8 = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 8);

/** Stable across devices: the origin remote when the checkout has one, else the folder name. No git process. */
export function projectId(cwd: string): ProjectId {
  const root = projectRoot(cwd);
  let remote: string | null = null;
  try {
    const config = join(root, ".git", "config");
    if (existsSync(config)) {
      const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(readFileSync(config, "utf8"));
      if (m) {
        const norm = redact(m[1]!).replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]*@/, "").replace(":", "/").replace(/\.git$/, "").replace(/\/+$/, "").toLowerCase();
        remote = sha8(norm);
      }
    }
  } catch { /* no remote is a fine answer */ }
  return { name: basename(root.replace(/\\/g, "/")), remote };
}

export const sameProject = (a: ProjectId, b: ProjectId): boolean =>
  a.remote !== null && b.remote !== null ? a.remote === b.remote : a.name === b.name;

function parsed(event: LedgerEvent): Record<string, unknown> {
  if (!event.payload) return {};
  try {
    const value = JSON.parse(event.payload) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

const text = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return [o.stdout, o.stderr, o.output, o.head].filter((x) => typeof x === "string").join("\n");
  }
  return "";
};
const commandOf = (p: Record<string, unknown>): string => {
  const input = p.tool_input as Record<string, unknown> | undefined;
  return typeof input?.command === "string" ? input.command : "";
};

const COMMIT = /(^|[\s;&|(])git\s+(?:-[Cc]\s+\S+\s+)*commit(\s|$)/;
const PUSH = /(^|[\s;&|(])git\s+(?:-[Cc]\s+\S+\s+)*push(\s|$)/;
const COMMIT_FAILED = /nothing (added )?to commit|no changes added|^error:|^fatal:/im;
const PUSH_FAILED = /! \[rejected\]|^error:|^fatal:|failed to push/im;

/**
 * Commits the events show as made and not yet pushed in one repo: a commit
 * counts unless it failed or only amended, a successful push clears the count.
 * Events are the only source; a commit made through another tool is not seen.
 */
export function unpushedFromEvents(events: LedgerEvent[]): GitState {
  let unpushed = 0;
  let last: string | null = null;
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.eventType !== "PostToolUse" || e.toolName !== "Bash") continue;
    const p = parsed(e);
    const command = commandOf(p);
    const out = text(p.tool_response);
    if (COMMIT.test(command) && !/--amend/.test(command) && !COMMIT_FAILED.test(out)) {
      unpushed++;
      const m = /\[[^\]\n]+ ([0-9a-f]{7,40})\]\s*([^\n]*)/.exec(out);
      last = m ? safe(`${m[1]!.slice(0, 7)} ${m[2]!}`, 70) : last;
    } else if (PUSH.test(command) && !/--dry-run|\s-n(\s|$)/.test(command) && !PUSH_FAILED.test(out)) {
      unpushed = 0;
      last = null;
    }
  }
  return { unpushed, last };
}

function eventsOf(ledger: Ledger, sql: string, ...args: Array<string | number>): LedgerEvent[] {
  const ids = (ledger.database.prepare(sql).all(...args) as Array<{ id: number }>).map((r) => r.id);
  return ledger.getMany(ids);
}

function buildHandoff(ledger: Ledger, session: string, events: LedgerEvent[], tasks: TaskStore, now: Date): SessionHandoff | null {
  const cwd = [...events].reverse().find((e) => e.cwd)?.cwd;
  if (!cwd || !events.length) return null;
  const root = projectRoot(cwd);
  const rel = (path: string): string => {
    const r = relative(root, path);
    return r && !r.startsWith("..") ? r.replace(/\\/g, "/") : path.replace(/\\/g, "/").split("/").slice(-2).join("/");
  };
  const prompts: string[] = [];
  const files: string[] = [];
  const commands: string[] = [];
  const failures: string[] = [];
  let commandCount = 0;
  let failureCount = 0;
  for (const e of events) {
    const p = parsed(e);
    if (e.eventType === "UserPromptSubmit" && typeof p.prompt === "string" && p.prompt.trim()) prompts.push(safe(p.prompt, 100));
    const input = p.tool_input as Record<string, unknown> | undefined;
    if (e.eventType === "PostToolUse" && (e.toolName === "Edit" || e.toolName === "Write" || e.toolName === "MultiEdit" || e.toolName === "NotebookEdit")) {
      const path = input?.file_path ?? input?.notebook_path;
      if (typeof path === "string") { const r = safe(rel(path), 60); const at = files.indexOf(r); if (at >= 0) files.splice(at, 1); files.push(r); }
    } else if (e.eventType === "PostToolUse" && e.toolName === "Bash") {
      const c = commandOf(p);
      if (c && !COMMIT.test(c) && !PUSH.test(c)) { commandCount++; commands.push(safe(c, 70)); }
    } else if (e.eventType === "PostToolUseFailure") {
      failureCount++;
      const why = typeof p.error === "string" ? p.error : text(p.tool_response);
      failures.push(safe(`${e.toolName ?? "tool"}: ${why.split("\n")[0] ?? ""}`, 80));
    }
  }
  if (!prompts.length && !files.length && !commands.length && !failures.length) return null;
  // Open threads: tasks this session opened that are still open.
  const threads = tasks.all(1_000_000).filter((t) => t.sessionId === session && t.closedAt === null).slice(0, 3).map((t) => safe(t.content, 70));
  const since = new Date(now.getTime() - REPO_WINDOW_DAYS * 86_400_000).toISOString();
  const git = unpushedFromEvents(eventsOf(ledger,
    "SELECT id FROM events WHERE source_uuid IS NULL AND tool_name = 'Bash' AND event_type = 'PostToolUse' AND ts >= ? AND substr(cwd, 1, ?) = ? ORDER BY id DESC LIMIT 2000",
    since, root.length, root));
  const unique = (list: string[]): string[] => [...new Set(list)];
  const handoff: SessionHandoff = {
    type: "SessionHandoff",
    session: sha8(session),
    startedAt: events[0]!.ts,
    endedAt: events[events.length - 1]!.ts,
    project: projectId(cwd),
    events: events.length,
    prompts: prompts.slice(-3),
    files: files.slice(-6).reverse(),
    fileCount: files.length,
    commands: unique(commands.slice(-6)).slice(-4),
    commandCount,
    failures: unique(failures.slice(-3)),
    failureCount,
    threads,
    git,
  };
  // Hard size ceiling: shed the least useful lists first.
  for (const key of ["commands", "failures", "files", "threads", "prompts"] as const) {
    while (Buffer.byteLength(JSON.stringify(handoff)) > HANDOFF_MAX_BYTES && handoff[key].length > 1) handoff[key].pop();
  }
  return handoff;
}

/**
 * Handoffs for the sessions that changed since they were last published.
 * `state.sessions` maps a session's hash to the last event id published, so an
 * idle session costs nothing and a resumed one is published again.
 */
export function collectResumeOps(ledger: Ledger, state: ResumeState | undefined, now: Date = new Date()): { ops: SessionHandoff[]; state: ResumeState } {
  const next: ResumeState = { sessions: { ...(state?.sessions ?? {}) } };
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const rows = ledger.database.prepare(
    `SELECT session_id AS session, MAX(id) AS last FROM events
      WHERE source_uuid IS NULL AND agent != 'opengate' AND ts >= ? AND session_id != 'unknown'
      GROUP BY session_id ORDER BY last DESC LIMIT 40`,
  ).all(since) as Array<{ session: string; last: number }>;
  const tasks = new TaskStore(ledger);
  const ops: SessionHandoff[] = [];
  for (const row of rows) {
    if (ops.length >= SESSIONS_PER_RECORD) break;
    const key = sha8(row.session);
    if ((next.sessions[key] ?? 0) >= row.last) continue;
    const events = eventsOf(ledger,
      "SELECT id FROM events WHERE session_id = ? AND source_uuid IS NULL AND event_type IN ('UserPromptSubmit','PostToolUse','PostToolUseFailure') ORDER BY id DESC LIMIT ?",
      row.session, EVENTS_PER_SESSION);
    next.sessions[key] = row.last;
    const handoff = buildHandoff(ledger, row.session, events, tasks, now);
    if (handoff) ops.push(handoff);
  }
  return { ops, state: next };
}

const strings = (v: unknown, n: number, len: number): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, n).map((x) => safe(x, len)) : [];
const count = (v: unknown): number => (Number.isSafeInteger(v) && Number(v) >= 0 ? Math.min(Number(v), 1_000_000) : 0);
const stamp = (v: unknown): string | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

/** A peer's op is data: rebuilt field by field, never stored as received. */
export function cleanHandoff(op: unknown): SessionHandoff | null {
  if (!op || typeof op !== "object") return null;
  const o = op as Record<string, unknown>;
  const project = o.project as Record<string, unknown> | undefined;
  const git = o.git as Record<string, unknown> | undefined;
  const startedAt = stamp(o.startedAt);
  const endedAt = stamp(o.endedAt);
  if (o.type !== "SessionHandoff" || typeof o.session !== "string" || !/^[a-f0-9]{8}$/.test(o.session) || !startedAt || !endedAt || typeof project?.name !== "string") return null;
  return {
    type: "SessionHandoff", session: o.session, startedAt, endedAt,
    project: { name: safe(project.name, 60), remote: typeof project.remote === "string" && /^[a-f0-9]{8}$/.test(project.remote) ? project.remote : null },
    events: count(o.events),
    prompts: strings(o.prompts, 3, 100), files: strings(o.files, 6, 60), fileCount: count(o.fileCount),
    commands: strings(o.commands, 4, 70), commandCount: count(o.commandCount),
    failures: strings(o.failures, 3, 80), failureCount: count(o.failureCount), threads: strings(o.threads, 3, 70),
    git: { unpushed: count(git?.unpushed), last: typeof git?.last === "string" ? safe(git.last, 70) : null },
  };
}

/** Store a peer's handoffs as inert events (one per session version). Idempotent. Returns how many were new. */
export function applyResumeOps(ledger: Ledger, input: { device: string; seq: number; name: string; ops: unknown[] }): number {
  let stored = 0;
  for (const op of input.ops) {
    const clean = cleanHandoff(op);
    if (!clean) throw new SyncApplyError("refused", `resume record ${input.device}/${input.seq} holds an op that is not a session handoff`);
    const uuid = `sync:handoff:${input.device}:${clean.session}:${clean.endedAt}`;
    if (ledger.database.prepare("SELECT 1 FROM events WHERE source_uuid = ?").get(uuid)) continue;
    ledger.append({ agent: "opengate", sessionId: "sync", eventType: HANDOFF_EVENT_TYPE, payload: { device: input.device, name: safe(input.name, 40), seq: input.seq, ...clean } }, { sourceUuid: uuid });
    stored++;
  }
  return stored;
}

export type ResumeBlock = { text: string; tokens: number; handoff: number; device: string };

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * The block at session start: the last OTHER device that worked in THIS project.
 * Silent when there is none, when it is stale, or when this exact handoff was
 * already shown here (a receipt per handoff, so a second start stays quiet).
 */
export function resumeBlock(ledger: Ledger, cwd: string | undefined, opts: { now?: Date; decision?: string | null } = {}): ResumeBlock | null {
  if (!cwd) return null;
  const now = opts.now ?? new Date();
  const here = projectId(cwd);
  const rows = ledger.database.prepare(`SELECT id FROM events INDEXED BY idx_events_sync_handoff WHERE event_type = '${HANDOFF_EVENT_TYPE}' ORDER BY id DESC LIMIT 200`).all() as Array<{ id: number }>;
  let best: { id: number; p: Record<string, unknown>; h: SessionHandoff } | null = null;
  for (const event of ledger.getMany(rows.map((r) => r.id))) {
    const p = parsed(event);
    const h = cleanHandoff(p);
    if (!h || !sameProject(h.project, here) || typeof p.device !== "string") continue;
    if (!best || Date.parse(h.endedAt) > Date.parse(best.h.endedAt)) best = { id: event.id, p, h };
  }
  if (!best) return null;
  const age = now.getTime() - Date.parse(best.h.endedAt);
  if (age > RESUME_MAX_AGE_DAYS * 86_400_000) return null;
  const shown = ledger.database.prepare("SELECT 1 FROM events WHERE event_type = 'SessionHint' AND cwd IS NOT NULL AND json_extract(payload, '$.resume') = ? LIMIT 1").get(best.id);
  if (shown) return null;
  const name = safe(String(best.p.name ?? best.p.device), 24);
  const { h } = best;
  // Segments in the order they are dropped from the end when the ceiling is hit.
  const head = `Resume: ${name} worked here ${ago(age)} ago`;
  const tail = h.git.unpushed ? ` ${name} has ${h.git.unpushed} commit${h.git.unpushed === 1 ? "" : "s"} in this repo not pushed${h.git.last ? ` (${h.git.last})` : ""}.` : "";
  const parts = [
    h.prompts.length ? `last asked "${h.prompts[h.prompts.length - 1]}"` : "",
    h.files.length ? `edited ${h.files.slice(0, 3).join(", ")}${h.fileCount > 3 ? ` +${h.fileCount - 3}` : ""}` : "",
    h.failureCount ? `${h.failureCount} failure${h.failureCount === 1 ? "" : "s"}${h.failures[0] ? ` (${clip(h.failures[0], 40)})` : ""}` : "",
    h.threads.length ? `open: ${h.threads.slice(0, 2).map((t) => clip(t, 45)).join("; ")}` : "",
    opts.decision ? `last decision: ${clip(opts.decision, 60)}` : "",
  ].filter(Boolean);
  const render = (list: string[]): string => `${head}${list.length ? `: ${list.join("; ")}` : ""}.${tail}`;
  let list = parts;
  let out = render(list);
  while (list.length && estTokens(out) > RESUME_TOKENS) { list = list.slice(0, -1); out = render(list); }
  if (estTokens(out) > RESUME_TOKENS) out = `${head}.${tail}`;
  if (estTokens(out) > RESUME_TOKENS) out = clip(out, RESUME_TOKENS * 4);
  return { text: out, tokens: estTokens(out), handoff: best.id, device: String(best.p.device) };
}

/** Story 5: a device that is offline says so instead of looking synced. Null when nothing waits. */
export function unpushedNotice(ledger: Ledger, queued: Array<{ device: string; seq: number }>): string | null {
  if (!queued.length) return null;
  let changes = 0;
  for (const q of queued) {
    const row = ledger.database.prepare("SELECT payload FROM events WHERE source_uuid = ?").get(`sync:queued:${q.device}:${q.seq}`) as { payload: string | null } | undefined;
    try { const p = JSON.parse(row?.payload ?? "{}") as { ops?: number; events?: number }; changes += (p.ops ?? 0) + (p.events ?? 0); } catch { /* unknown size */ }
  }
  const n = changes || queued.length;
  return `Sync: ${n} ${changes ? "change" : "record"}${n === 1 ? "" : "s"} not pushed yet (${queued.length} record${queued.length === 1 ? "" : "s"} queued; hub unreachable or sync not run).`;
}

/**
 * What the session hint adds for sync, in one call so cli.ts stays thin: the
 * resume block (receipted, so a handoff is named once per project) and the
 * offline notice. Both fail-open: a courtesy never costs the session.
 */
export function syncHintLines(ledger: Ledger, input: { cwd?: string; sessionId?: string }, home: string, opts: { decision?: string | null } = {}): string[] {
  const lines: string[] = [];
  try {
    const block = resumeBlock(ledger, input.cwd, opts);
    if (block) {
      ledger.append({ agent: "opengate", sessionId: input.sessionId ?? "unknown", eventType: "SessionHint", cwd: input.cwd ?? null, payload: { resume: block.handoff, device: block.device, tokens: block.tokens } });
      lines.push(block.text);
    }
  } catch { /* same courtesy rule */ }
  try {
    if (existsSync(settingsPath(home))) {
      const notice = unpushedNotice(ledger, queuedRecords(home));
      if (notice) lines.push(notice);
    }
  } catch { /* same courtesy rule */ }
  return lines;
}
