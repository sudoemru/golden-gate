/**
 * Where a model provider may be used: directory scope matching (ADR-036 §4).
 *
 * A provider lists the directories it may be called from. The match is
 *   - on the REAL path: every segment that exists is resolved the way the filesystem resolves it (a symlink is judged by its
 *     target, `..` steps out of the real directory); the part not on disk is appended as text;
 *   - by SEGMENT, never by string prefix: `~/work/myproject` does not cover `~/work/myproject-old`;
 *   - case-folded only where the filesystem folds (macOS, Windows);
 *   - closed by default: an empty list matches nothing. `"*"` (the whole entry) is how "anywhere" is written.
 *
 * Pure but for realpath/lstat (injectable); never throws — a path it cannot place matches nothing.
 */
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";

export type ScopeOptions = {
  /** Home directory for `~`. Default: os.homedir(). */
  home?: string;
  /** Default: process.platform. Decides separators (`\` only on win32) and the case-folding default. */
  platform?: NodeJS.Platform;
  /** Default: true on darwin and win32. */
  caseInsensitive?: boolean;
  /** Default: fs.realpathSync. Must throw for a path that does not exist. */
  realpath?: (path: string) => string;
  /** Default: fs.lstatSync-based. */
  exists?: (path: string) => boolean;
};

/** Deeper paths are not walked: each segment is a syscall, and no project lives this deep. */
const MAX_SEGMENTS = 128;
const MAX_ENTRY_CHARS = 1024;
export const SCOPE_ANYWHERE = "*";

const isWin = (o: ScopeOptions): boolean => (o.platform ?? process.platform) === "win32";
const folds = (o: ScopeOptions): boolean => o.caseInsensitive ?? ["darwin", "win32"].includes(o.platform ?? process.platform);

/** `{ root, segs }` of an absolute path as text (no filesystem), or null when it is not absolute. */
function split(path: string, o: ScopeOptions): { root: string; segs: string[] } | null {
  if (isWin(o)) {
    const m = /^([A-Za-z]:)[\\/]/.exec(path) ?? /^([\\/]{2}[^\\/]+[\\/][^\\/]+)(?:[\\/]|$)/.exec(path);
    if (!m) return null;
    return { root: m[1]!.replace(/\//g, "\\").toUpperCase() + "\\", segs: path.slice(m[0].length).split(/[\\/]/) };
  }
  if (!path.startsWith("/")) return null;
  return { root: "/", segs: path.slice(1).split("/") };
}

const join2 = (base: string, seg: string, o: ScopeOptions): string => (base.endsWith(isWin(o) ? "\\" : "/") ? base + seg : base + (isWin(o) ? "\\" : "/") + seg);

function expandHome(path: string, o: ScopeOptions): string {
  if (path === "~") return o.home ?? homedir();
  if (path.startsWith("~/") || (isWin(o) && path.startsWith("~\\"))) return join2(o.home ?? homedir(), path.slice(2), o);
  return path;
}

/** Why a scope ENTRY is not acceptable as written, or null. Syntax only; the directory need not exist. */
export function scopeProblem(entry: unknown, o: ScopeOptions = {}): string | null {
  if (typeof entry !== "string" || !entry) return "a scope entry must be a non-empty string";
  if (entry === SCOPE_ANYWHERE) return null;
  if (entry.length > MAX_ENTRY_CHARS) return "a scope entry is too long";
  if (/[\u0000-\u001f\u007f]/.test(entry)) return "a scope entry holds a control character";
  if (/[*?]/.test(entry)) return `a scope entry is a directory, not a pattern ("${SCOPE_ANYWHERE}" alone means anywhere)`;
  const parts = split(expandHome(entry, o), o);
  if (!parts) return "a scope entry must be an absolute path or start with ~/";
  const segs = parts.segs.at(-1) === "" ? parts.segs.slice(0, -1) : parts.segs; // one trailing separator is fine
  if (segs.length > MAX_SEGMENTS) return "a scope entry is too deep";
  for (const s of segs) {
    if (s === "") return "a scope entry holds an empty path segment";
    if (s === "." || s === "..") return "a scope entry holds a . or .. segment";
  }
  return null;
}

/**
 * The real, canonical segments of a directory: `[root, seg, seg, …]`, case-folded where the filesystem folds, or null when
 * the path cannot be placed (relative, too deep, an unreadable link). Segments that exist are resolved one by one; `..`
 * steps out of the REAL directory; the remainder that is not on disk is taken as text (where `..` is refused: nothing real
 * says where it leads).
 */
export function canonicalDir(path: string, o: ScopeOptions = {}): string[] | null {
  if (typeof path !== "string" || !path || path.length > 8192 || path.includes("\u0000")) return null;
  const real = o.realpath ?? ((p: string) => realpathSync(p));
  const exists = o.exists ?? ((p: string) => { try { lstatSync(p); return true; } catch { return false; } });
  try {
    const first = split(expandHome(path, o), o);
    if (!first) return null;
    const segs = first.segs.filter((s) => s !== "" && s !== ".");
    if (segs.length > MAX_SEGMENTS) return null;
    let cur = exists(first.root) ? real(first.root) : first.root;
    let onDisk = true;
    const tail: string[] = [];
    for (const s of segs) {
      if (onDisk) {
        if (s === "..") { const up = split(cur, o); if (!up) return null; const kept = up.segs.filter(Boolean).slice(0, -1); cur = kept.reduce((b, x) => join2(b, x, o), up.root); continue; }
        const next = join2(cur, s, o);
        if (exists(next)) { cur = real(next); continue; }
        onDisk = false;
      }
      if (s === "..") return null;
      tail.push(s);
    }
    const base = split(cur, o);
    if (!base) return null;
    const out = [base.root, ...base.segs.filter(Boolean), ...tail];
    return folds(o) ? out.map((s) => s.toLowerCase()) : out;
  } catch { return null; }
}

export type ScopeMatch = { ok: true; matched: string } | { ok: false; why: "no-cwd" | "empty-scope" | "unplaceable-cwd" | "no-match" };

/** Is `cwd` inside one of `scopes`? Invalid entries match nothing; an empty list matches nothing; `"*"` matches any placeable cwd. */
export function inScope(cwd: string | null | undefined, scopes: readonly string[], o: ScopeOptions = {}): ScopeMatch {
  if (!cwd) return { ok: false, why: "no-cwd" };
  if (!scopes.length) return { ok: false, why: "empty-scope" };
  const where = canonicalDir(cwd, o);
  if (!where) return { ok: false, why: "unplaceable-cwd" };
  for (const entry of scopes) {
    if (scopeProblem(entry, o) !== null) continue;
    if (entry === SCOPE_ANYWHERE) return { ok: true, matched: entry };
    const scope = canonicalDir(entry, o);
    if (!scope || scope.length > where.length) continue;
    if (scope.every((seg, i) => seg === where[i])) return { ok: true, matched: entry };
  }
  return { ok: false, why: "no-match" };
}
