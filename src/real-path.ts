/**
 * Where a file tool's write really lands (S-014).
 *
 * The path guards (path-guard.ts) judge the path as written, canonicalised as text. A symlink
 * makes the text lie: with `proj/cfg -> ~/.claude`, a Write to `proj/cfg/settings.json` edits the
 * harness's own hooks, and `cfg/../x` is not `x` on disk but the link target's parent's `x`.
 * `realPathAlias` walks the path segment by segment the way the filesystem does — every segment
 * that exists is resolved with `realpath` before the next one, `..` steps out of the REAL
 * directory — and the part not on disk yet is appended as text. When that differs from the path
 * as written, it returns the tool input with the real path in its place; the gate judges that
 * too and keeps the stricter verdict, so the real path can only tighten (gate.ts).
 *
 * Read-only on the filesystem, and never throws: a path it cannot place yields no alias, which
 * leaves the decision exactly what the written path earns.
 */
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

/** The field each writing file tool names its target in. */
const TARGET_FIELD: Readonly<Record<string, string>> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

/** Deeper paths are not walked: a legitimate write is never this deep, and each segment is a syscall. */
const MAX_SEGMENTS = 256;

function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function realOf(path: string): string | null {
  const { root } = parse(path);
  const segs = path.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (segs.length > MAX_SEGMENTS) return null;
  let cur = realpathSync(root);
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    if (s === ".") continue;
    if (s === "..") { cur = dirname(cur); continue; }
    const next = join(cur, s);
    if (!exists(next)) return resolve(next, ...segs.slice(i + 1));
    cur = realpathSync(next);
  }
  return cur;
}

/** The tool input with its write target replaced by the real path, or null when they agree. */
export function realPathAlias(toolName: string, toolInput: unknown, cwd: string | null): Record<string, unknown> | null {
  const field = TARGET_FIELD[toolName];
  if (!field || !toolInput || typeof toolInput !== "object") return null;
  const input = toolInput as Record<string, unknown>;
  const raw = input[field];
  if (typeof raw !== "string" || !raw) return null;
  try {
    let path = raw === "~" || raw.startsWith("~/") ? homedir() + raw.slice(1) : raw;
    if (!isAbsolute(path)) {
      if (!cwd) return null;
      path = cwd + sep + path; // joined, not resolved: `..` must be stepped on disk, not in text
    }
    const real = realOf(path);
    if (!real || real === resolve(path)) return null;
    return { ...input, [field]: real };
  } catch {
    return null;
  }
}
