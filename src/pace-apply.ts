/**
 * How a pace recommendation reaches a NEW session (docs/pace.md "What pace changes"). Only documented, reversible places,
 * every one of them listed in `$OPENGATE_HOME/pace/state.json` so `opengate pace revert` can undo exactly what was done:
 *
 *   1. `$OPENGATE_HOME/pace/env.sh` — `export CLAUDE_CODE_EFFORT_LEVEL=<level>` (the variable Claude Code documents) plus
 *      `OPENGATE_PACE_*` variables for the operator's own launch lines. opengate's own directory; a shell reads it only if the
 *      operator sources it. pace never edits a shell profile.
 *   2. An EXISTING project-local `<project>/.claude/settings.local.json`: the one key `env.CLAUDE_CODE_EFFORT_LEVEL`
 *      (the settings `env` block Claude Code documents). Never created, never under the home directory's own `.claude`,
 *      never over a value pace did not write itself.
 *   3. Codex has no documented environment variable for reasoning effort; the documented one-off override is
 *      `-c model_reasoning_effort="<level>"`. `opengate pace args codex` prints it. Nothing in `~/.codex` or a project's
 *      `.codex/` is written: for sessions started without that flag Codex stays advise-only.
 *
 * The model tier is advice only: nothing here sets a model.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { paceHome } from "./pace-data.ts";
import { PROVIDER_EFFORTS, type Effort, type Mode, type Plan, type Provider } from "./pace.ts";

export const CLAUDE_EFFORT_ENV = "CLAUDE_CODE_EFFORT_LEVEL";

export type Recommendation = { mode: Mode; effort: Effort; model: string | null };
export type ProjectEntry = { set: string; previous: string | null; at: string };
export type PaceState = {
  version: 1;
  /** What pace last recommended per provider (hysteresis; the "from" of a PaceChanged receipt). `effortSince` and `unitBurn` let the planner attribute a measured burn to the effort that produced it. */
  last: Partial<Record<Provider, Recommendation & { at: string; effortSince?: string; unitBurn?: number }>>;
  /** `opengate pace revert` sets this: nothing is applied again until `opengate pace apply`. */
  hold: boolean;
  applied: { env: boolean; projects: Record<string, ProjectEntry> };
};

export function statePath(home?: string): string {
  return join(paceHome(home), "state.json");
}

export function envPath(home?: string): string {
  return join(paceHome(home), "env.sh");
}

export function emptyState(): PaceState {
  return { version: 1, last: {}, hold: false, applied: { env: false, projects: {} } };
}

export function readState(home?: string): PaceState {
  try {
    const raw = JSON.parse(readFileSync(statePath(home), "utf8")) as Partial<PaceState>;
    const s = emptyState();
    if (raw && typeof raw === "object") {
      if (raw.last && typeof raw.last === "object") {
        for (const p of ["claude", "codex"] as const) {
          const l = raw.last[p];
          if (l && (l.mode === "conserve" || l.mode === "balanced" || l.mode === "push") && (PROVIDER_EFFORTS[p] as readonly string[]).includes(l.effort)) s.last[p] = l;
        }
      }
      s.hold = raw.hold === true;
      if (raw.applied && typeof raw.applied === "object") {
        s.applied.env = raw.applied.env === true;
        for (const [path, e] of Object.entries(raw.applied.projects ?? {})) {
          if (e && typeof e.set === "string" && (e.previous === null || typeof e.previous === "string")) s.applied.projects[path] = e;
        }
      }
    }
    return s;
  } catch { return emptyState(); }
}

function writeAtomic(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, path);
}

export function writeState(state: PaceState, home?: string): void {
  mkdirSync(paceHome(home), { recursive: true, mode: 0o700 });
  writeAtomic(statePath(home), JSON.stringify(state, null, 2) + "\n", 0o600);
}

/** The recommendation a plan carries, or null when it gives none (stale, no data, …): then nothing is set for that provider. */
export function recommendation(p: Plan): Recommendation | null {
  return p.status === "ok" && p.mode && p.effort ? { mode: p.mode, effort: p.effort, model: p.model } : null;
}

/**
 * The text of env.sh. Every value is one of a fixed set of words (an effort level, a mode) or a model name the config parser
 * already limited to `[A-Za-z0-9._:/[\]-]`, so nothing here can carry shell syntax; values are single-quoted all the same.
 */
export function envFileText(recs: Partial<Record<Provider, Recommendation | null>>): string {
  const lines = ["# Written by `opengate pace` (docs/pace.md). Overwritten on every change; `opengate pace revert` removes it."];
  const claude = recs.claude;
  if (claude) {
    lines.push(`export ${CLAUDE_EFFORT_ENV}='${claude.effort}'`);
    lines.push(`export OPENGATE_PACE_CLAUDE_MODE='${claude.mode}'`);
    if (claude.model) lines.push(`export OPENGATE_PACE_CLAUDE_MODEL='${claude.model}'`);
  }
  const codex = recs.codex;
  if (codex) {
    lines.push(`export OPENGATE_PACE_CODEX_EFFORT='${codex.effort}'`);
    lines.push(`export OPENGATE_PACE_CODEX_MODE='${codex.mode}'`);
    if (codex.model) lines.push(`export OPENGATE_PACE_CODEX_MODEL='${codex.model}'`);
  }
  return lines.join("\n") + "\n";
}

/** The arguments that carry the recommendation on a tool's own command line: `codex $(opengate pace args codex) exec …`. */
export function toolArgs(provider: Provider, rec: Recommendation | null): string[] {
  if (!rec) return [];
  if (provider === "codex") return ["-c", `model_reasoning_effort="${rec.effort}"`];
  return []; // Claude Code takes the level from CLAUDE_CODE_EFFORT_LEVEL (env.sh / settings.local.json), not from a flag pace sets
}

function underHomeClaude(path: string, userHome: string): boolean {
  const global = resolve(userHome, ".claude") + sep;
  return (resolve(path) + sep).startsWith(global);
}

export type ProjectResult = { path: string; action: "set" | "cleared" | "unchanged" | "skipped"; why?: string };

/**
 * Set (or with `effort` null, take back) `env.CLAUDE_CODE_EFFORT_LEVEL` in a project's existing settings.local.json.
 * Skips, with the reason, when: the file does not exist or is not a JSON object; it is the home directory's own `.claude`;
 * or the key holds a value pace did not write (the operator's own choice wins, and pace forgets the file).
 */
export function applyProject(cwd: string, effort: Effort | null, state: PaceState, nowIso: string, userHome: string = homedir()): ProjectResult {
  const path = resolve(cwd, ".claude", "settings.local.json");
  if (underHomeClaude(path, userHome)) return { path, action: "skipped", why: "the home directory's own .claude is never written" };
  if (!existsSync(path)) return { path, action: "skipped", why: "no .claude/settings.local.json here (pace never creates one)" };
  try {
    if (underHomeClaude(realpathSync(path), realpathSync(userHome))) return { path, action: "skipped", why: "it resolves into the home directory's own .claude" };
  } catch { return { path, action: "skipped", why: "unreadable" }; }
  let json: Record<string, unknown>;
  let fileMode = 0o600;
  try {
    fileMode = statSync(path).mode & 0o777;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { path, action: "skipped", why: "not a JSON object" };
    json = parsed as Record<string, unknown>;
  } catch { return { path, action: "skipped", why: "unreadable or not JSON" }; }
  const envBlock = json.env;
  if (envBlock !== undefined && (typeof envBlock !== "object" || envBlock === null || Array.isArray(envBlock))) return { path, action: "skipped", why: "its env block is not an object" };
  const env = (envBlock ?? {}) as Record<string, unknown>;
  const current = typeof env[CLAUDE_EFFORT_ENV] === "string" ? (env[CLAUDE_EFFORT_ENV] as string) : env[CLAUDE_EFFORT_ENV] === undefined ? null : String(env[CLAUDE_EFFORT_ENV]);
  const entry = state.applied.projects[path];
  if (entry && current !== entry.set) {
    // Someone changed or removed what pace wrote: theirs now.
    delete state.applied.projects[path];
    return { path, action: "skipped", why: "the value pace wrote was changed here; left as it is" };
  }
  if (!entry && current !== null) return { path, action: "skipped", why: `${CLAUDE_EFFORT_ENV} is already set here by someone else` };
  if (effort === null) {
    if (!entry) return { path, action: "unchanged" };
    restore(json, env, entry.previous);
    writeAtomic(path, JSON.stringify(json, null, 2) + "\n", fileMode);
    delete state.applied.projects[path];
    return { path, action: "cleared" };
  }
  if (current === effort) return { path, action: "unchanged" };
  env[CLAUDE_EFFORT_ENV] = effort;
  json.env = env;
  writeAtomic(path, JSON.stringify(json, null, 2) + "\n", fileMode);
  state.applied.projects[path] = { set: effort, previous: entry ? entry.previous : null, at: nowIso };
  return { path, action: "set" };
}

function restore(json: Record<string, unknown>, env: Record<string, unknown>, previous: string | null): void {
  if (previous === null) delete env[CLAUDE_EFFORT_ENV]; else env[CLAUDE_EFFORT_ENV] = previous;
  if (Object.keys(env).length) json.env = env; else delete json.env;
}

/** Write env.sh for the current recommendations (only the providers whose `apply` is on reach here). */
export function applyEnv(recs: Partial<Record<Provider, Recommendation | null>>, state: PaceState, home?: string): boolean {
  const text = envFileText(recs);
  const path = envPath(home);
  let current: string | null = null;
  try { current = readFileSync(path, "utf8"); } catch { /* not there yet */ }
  state.applied.env = true;
  if (current === text) return false;
  mkdirSync(paceHome(home), { recursive: true, mode: 0o700 });
  writeAtomic(path, text, 0o600);
  return true;
}

export type RevertResult = { env: boolean; projects: ProjectResult[] };

/** Undo everything listed in the state: remove env.sh, take the key back out of each project file that still holds pace's value. */
export function revertAll(state: PaceState, home?: string): RevertResult {
  const out: RevertResult = { env: false, projects: [] };
  const path = envPath(home);
  if (existsSync(path)) { rmSync(path, { force: true }); out.env = true; }
  state.applied.env = false;
  for (const file of Object.keys(state.applied.projects)) {
    // applyProject(null) wants the project directory: the file is <project>/.claude/settings.local.json.
    out.projects.push(applyProject(dirname(dirname(file)), null, state, new Date(0).toISOString()));
    delete state.applied.projects[file];
  }
  return out;
}
