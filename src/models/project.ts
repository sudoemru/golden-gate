/**
 * Which directory is "the project" a model call is made from, and which project models.json governs a directory.
 *
 * The project root is the nearest directory at or above `dir` that holds a `.git` (a directory, or a worktree's /
 * submodule's file). The walk stops below the user's home directory and at the filesystem root: dotfiles kept in `~/.git`
 * must not make the whole home one project. With no marker the directory is its own project.
 *
 * The project file is the nearest `.opengate/models.json` from `dir` up to the project root, inclusive — so a call made
 * from `repo/src` is governed by `repo/.opengate/models.json` (a project file can only narrow, so walking up can only
 * narrow more). Without a `.git` marker only `dir` itself is looked at: a stranger's file in a shared parent such as
 * /tmp does not reach into directories below it.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ProjectDeps = { home?: string; exists?: (p: string) => boolean };
const MAX_UP = 64;

export function projectDir(dir: string, o: ProjectDeps = {}): { root: string; marker: boolean } {
  const start = resolve(dir), home = resolve(o.home ?? homedir());
  const exists = o.exists ?? existsSync;
  let d = start;
  for (let i = 0; i < MAX_UP && d !== home && dirname(d) !== d; i++, d = dirname(d)) {
    if (exists(join(d, ".git"))) return { root: d, marker: true };
  }
  return { root: start, marker: false };
}

/** The directories whose `.opengate/models.json` may govern `dir`, nearest first. */
export function projectFileDirs(dir: string, o: ProjectDeps = {}): string[] {
  const start = resolve(dir);
  const { root, marker } = projectDir(start, o);
  if (!marker) return [start];
  const out: string[] = [];
  for (let d = start, i = 0; i < MAX_UP; i++, d = dirname(d)) {
    out.push(d);
    if (d === root || dirname(d) === d) break;
  }
  return out;
}

/** The nearest project models.json governing `dir`, or null. `skip` is the home file (never read as a project file). */
export function findProjectFile(dir: string, fileName: string, skip: string, o: ProjectDeps = {}): string | null {
  for (const d of projectFileDirs(dir, o)) {
    const p = join(d, ".opengate", fileName);
    if (resolve(p) === resolve(skip)) continue;
    try { statSync(p); return p; } catch { /* not here */ }
  }
  return null;
}
