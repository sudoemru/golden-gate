/**
 * The kill switch (`opengate halt` / `opengate resume`).
 *
 * While halted, the gate DENIES every tool call except a read of the project's own files
 * (HALT_ALLOW_DEFAULT; the home policy's `haltAllow` replaces it) with the reason
 * "halted by operator". It is checked before the policy runs, so no rule, mode or approver can
 * answer it: an `ask` that an approver could say yes to is still a deny here. The normal decision
 * still runs on the calls that pass, so a halt only ever tightens.
 *
 * State is `$OPENGATE_HOME/halt.json`. Resume does not delete it: it writes `halted:false` with a
 * newer `at`, so "who resumed, when" survives and the sync layer can order the two (last by origin
 * time, then device — the same rule as the policy layer). A halt with `until` ends by itself; a
 * halt file the gate cannot read is a halt (fail-closed: an unreadable kill switch is not "off").
 *
 * Tamper-evident, not tamper-proof (CLAUDE.md rule 3): an agent that can write the file can clear
 * it, so writes to it are governance (policy.ts GOV_STATE) and both verbs refuse an agent identity.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { redact } from "./redact.ts";
import { writeFileAtomic } from "./sync-policy.ts";

/** Tools that only read, and name what they read. Anything else is denied while halted unless the operator lists it. */
export const HALT_ALLOW_DEFAULT: readonly string[] = ["Read", "Glob", "Grep"];
export const HALT_REASON = "halted by operator";

export type HaltState = {
  v: 1;
  /** Random id of this state change; the sync receipt names it. */
  id: string;
  halted: boolean;
  /** ISO time of this change (origin time, the sync ordering key). */
  at: string;
  /** ISO time the halt ends by itself, or null. */
  until: string | null;
  reason: string | null;
  by: string;
  device: string | null;
};

/** What the gate sees: a halt in force. `corrupt` = the file exists but is unreadable (treated as halted). */
export type ActiveHalt = { state: HaltState | null; corrupt: boolean; until: string | null; reason: string | null };

export const haltPath = (home: string): string => join(home, "halt.json");

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Parsed state, null when there is no file, `"corrupt"` when there is one the gate cannot trust. */
export function readHalt(home: string): HaltState | null | "corrupt" {
  let text: string;
  try { text = readFileSync(haltPath(home), "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "corrupt"; }
  try {
    const v = JSON.parse(text) as Partial<HaltState>;
    if (!v || typeof v !== "object" || typeof v.halted !== "boolean" || typeof v.at !== "string" || !ISO.test(v.at)) return "corrupt";
    if (v.until != null && (typeof v.until !== "string" || !ISO.test(v.until))) return "corrupt";
    return {
      v: 1, id: typeof v.id === "string" ? v.id : "", halted: v.halted, at: v.at, until: v.until ?? null,
      reason: typeof v.reason === "string" ? v.reason : null, by: typeof v.by === "string" ? v.by : "unknown", device: typeof v.device === "string" ? v.device : null,
    };
  } catch { return "corrupt"; }
}

/** The halt in force right now, or null. Cheap: one failed `readFileSync` when there is none. */
export function activeHalt(home: string, now: number = Date.now()): ActiveHalt | null {
  const s = readHalt(home);
  if (s === null) return null;
  if (s === "corrupt") return { state: null, corrupt: true, until: null, reason: null };
  if (!s.halted) return null;
  if (s.until !== null && now >= Date.parse(s.until)) return null;
  return { state: s, corrupt: false, until: s.until, reason: s.reason };
}

export function writeHalt(home: string, state: HaltState): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileAtomic(haltPath(home), `${JSON.stringify(state)}\n`);
}

const newId = (): string => Array.from({ length: 8 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

export function setHalt(home: string, o: { reason?: string | null; forMs?: number | null; by: string; device?: string | null; now?: number }): HaltState {
  const now = o.now ?? Date.now();
  const state: HaltState = {
    v: 1, id: newId(), halted: true, at: new Date(now).toISOString(),
    until: o.forMs ? new Date(now + o.forMs).toISOString() : null,
    reason: o.reason ? redact(o.reason).slice(0, 300) : null, by: o.by, device: o.device ?? null,
  };
  writeHalt(home, state);
  return state;
}

export function clearHalt(home: string, o: { by: string; device?: string | null; now?: number }): HaltState {
  const now = o.now ?? Date.now();
  // Never earlier than the state it replaces, or a sync peer would order the resume before the halt.
  const prev = readHalt(home);
  const floor = prev && prev !== "corrupt" ? Date.parse(prev.at) + 1 : 0;
  const state: HaltState = { v: 1, id: newId(), halted: false, at: new Date(Math.max(now, floor)).toISOString(), until: null, reason: null, by: o.by, device: o.device ?? null };
  writeHalt(home, state);
  return state;
}

/** One line for status surfaces (doctor, MCP status, panel, `halt status`). Null when not halted. */
export function haltLine(h: ActiveHalt | null): string | null {
  if (!h) return null;
  if (h.corrupt) return "HALTED — halt.json is unreadable, so the gate treats it as a halt (fix or `opengate resume`)";
  const s = h.state!;
  const until = s.until ? `until ${s.until.slice(0, 16).replace("T", " ")}Z` : "until `opengate resume`";
  return redact(`HALTED by ${s.by} since ${s.at.slice(0, 16).replace("T", " ")}Z ${until}${s.reason ? ` — ${s.reason}` : ""}`);
}

// --- the gate's side ---------------------------------------------------------------------

const PATH_FIELDS = ["file_path", "path", "notebook_path", "directory"] as const;
const PATH_KEY = /path|file|dir/i;

function canon(p: string): string {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch { return abs; }
}
const inside = (root: string, p: string): boolean => {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Why a call is refused while halted, or null when it may go on to the normal decision.
 * Allowed: a tool on the allowlist whose every path argument lies inside the project (`cwd`).
 * A tool with no path argument (Glob/Grep search the cwd by default) is judged on its cwd; with no cwd
 * nothing is "in the project", so it is refused.
 */
export function haltDenial(h: ActiveHalt, toolName: string, toolInput: unknown, cwd: string | null | undefined, allow: readonly string[] = HALT_ALLOW_DEFAULT): string | null {
  const why = (extra: string): string => `${HALT_REASON}${h.reason ? ` (${redact(h.reason).slice(0, 120)})` : ""} — ${extra}`;
  if (!allow.includes(toolName)) return why(`${toolName} is not allowed while halted; \`opengate resume\` in your own terminal ends it`);
  if (!cwd) return why("no project directory known, so no read is known to be inside it");
  const root = canon(cwd);
  const input = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  for (const field of Object.keys(input)) {
    const known = (PATH_FIELDS as readonly string[]).includes(field);
    // Audit round 2: other harnesses spell the path `filePath`, `TargetFile`, `SearchPath`, `absolute_path`…: any key
    // that names a path/file/dir is read as one, so an aliased key cannot walk a read out of the project.
    if (!known && !PATH_KEY.test(field)) continue;
    const v = input[field];
    if (v === undefined) continue;
    if (typeof v !== "string" || !v) {
      if (known) return why("an unreadable path argument");
      if (v === null || typeof v === "boolean" || typeof v === "number") continue;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x)) return why("an unreadable path argument");
      for (const x of v as string[]) if (!inside(root, canon(isAbsolute(x) ? x : join(root, x)))) return why("only files inside the project may be read");
      continue;
    }
    if (!inside(root, canon(isAbsolute(v) ? v : join(root, v)))) return why("only files inside the project may be read");
  }
  // A glob pattern can name a place of its own: an absolute pattern or a `..` leaves the project.
  const pattern = input.pattern;
  if (toolName === "Glob" && typeof pattern === "string" && (isAbsolute(pattern) || pattern.split(/[\\/]/).includes(".."))) {
    if (!(isAbsolute(pattern) && inside(root, canon(pattern.replace(/[*?[{].*$/, ""))))) return why("only files inside the project may be read");
  }
  return null;
}
