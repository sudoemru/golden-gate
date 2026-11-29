/**
 * Project build artefacts: `rm -rf node_modules` (and dist, build, .next, coverage, target, __pycache__) inside the
 * project the agent is working in is routine, regenerable work — asking about it every time is friction, and friction
 * teaches people to approve without reading. This module recognises that ONE shape, strictly, so the gate can allow it
 * with the reason "project build artefact".
 *
 * Everything not provably that shape is left alone (the ask stays):
 *  - the whole command must be nothing but `rm` calls joined by `&&` / `;` — no quotes, substitutions, pipes,
 *    redirections, variables, globs, `~`, `..`, or any other command (so no rule that would have fired on the rest of
 *    the line can be hidden behind the softened one);
 *  - every target's final name is one of the artefact names, and its resolved path lies strictly under the real path of
 *    the command's cwd, with the real path of its parent also under it (a symlinked parent cannot lead out);
 *  - a target that is itself a symlink is softened only when the link lies inside the project and is spelled without a trailing
 *    slash, `/.` or glob (`rm -rf node_modules` unlinks it; `node_modules/` or `node_modules/*` would follow it: ask);
 *  - the cwd is a project (a manifest or .git at or above it, below the home directory) and is neither the home
 *    directory, nor an ancestor of it, nor the filesystem root.
 */
import { lstatSync, realpathSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export const BUILD_ARTEFACTS: ReadonlySet<string> = new Set(["node_modules", "dist", "build", ".next", "coverage", "target", "__pycache__"]);
const PROJECT_MARKERS = [".git", "package.json", "Cargo.toml", "pyproject.toml", "setup.py", "requirements.txt", "go.mod", "pom.xml", "build.gradle", "Makefile", "tsconfig.json"];
export const BUILD_ARTEFACT_REASON = "project build artefact";

const SAFE_LINE = /^[A-Za-z0-9_.\/@+=,: ;&-]+$/;
const FLAG = /^-[rRfv]+$/;
const LONG_FLAG = new Set(["--recursive", "--force", "--verbose"]);

const under = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

function isProjectDir(rc: string): boolean {
  let home = "";
  try { home = realpathSync(homedir()); } catch { /* no home */ }
  if (rc === sep || rc === home || (home && under(rc, home))) return false; // root, home, or an ancestor of home
  for (let d = rc; d !== sep && d !== home && d !== dirname(d); d = dirname(d)) {
    if (PROJECT_MARKERS.some((m) => existsSync(join(d, m)))) return true;
  }
  return false;
}

/** True only when `command` is nothing but recursive removals of build-artefact directories inside the project at `cwd`. */
export function isProjectArtefactRm(command: unknown, cwd: string | null | undefined): boolean {
  try {
    if (typeof command !== "string" || !cwd || !isAbsolute(cwd) || command.length > 2000) return false;
    const line = command.trim();
    if (!line || !SAFE_LINE.test(line)) return false;
    const rc = realpathSync(cwd);
    if (!isProjectDir(rc)) return false;
    const calls = line.split(/&&|;/).map((s) => s.trim());
    if (calls.some((c) => !c || /&/.test(c))) return false; // a lone `&` (background) or an empty step
    for (const call of calls) {
      const tok = call.split(/\s+/);
      if (tok[0] !== "rm") return false;
      let recursive = false, endOpts = false;
      const targets: string[] = [];
      for (const t of tok.slice(1)) {
        if (!endOpts && t === "--") { endOpts = true; continue; }
        if (!endOpts && t.startsWith("-")) {
          if (LONG_FLAG.has(t)) { recursive ||= t === "--recursive"; continue; }
          if (!FLAG.test(t)) return false;
          recursive ||= /[rR]/.test(t);
          continue;
        }
        targets.push(t);
      }
      if (!recursive || !targets.length) return false;
      for (const t of targets) {
        if (t.split("/").includes("..")) return false;
        const full = resolve(rc, t.replace(/\/+$/, "") || "/");
        if (full === rc || !under(rc, full) || !BUILD_ARTEFACTS.has(basename(full))) return false;
        const parent = realpathSync(dirname(full)); // throws when the parent does not exist → not softened
        if (!under(rc, parent)) return false; // a symlinked directory on the way leads out of the project
        let link = false;
        try { link = lstatSync(full).isSymbolicLink(); } catch { /* dangling or absent: handled below */ }
        // The worktree pattern: `node_modules` is a symlink to another checkout's. `rm -rf <name>` removes the LINK, never what it
        // points at, so it is routine too — but only in exactly that spelling: a trailing slash, `/.`, `/./` or a glob makes rm
        // (or the shell) walk INTO the target, and those stay asks.
        if (link && (/\/$/.test(t) || /(?:^|\/)\.(?:\/|$)/.test(t.replace(/^\.\//, "")))) return false;
      }
    }
    return true;
  } catch { return false; }
}
