/**
 * `opengate lanes report` — read-only waste report for git worktrees ("lanes", decision #591 / todo 27.3).
 *
 * Parallel agent lanes leave worktrees behind (113 of them were counted on one host). For each repo this lists every
 * worktree with its branch, age, last activity, size, whether its work is merged into the base branch, and — as TEXT
 * only — the commands that would clean it up. Nothing is deleted, pruned or changed: the report runs `git` read-only
 * (`--no-optional-locks`, no shell) and prints suggestions for the operator to run himself.
 *
 *   opengate lanes report [--repo <dir>]… [--scan <dir>]… [--base <ref>] [--stale-days 14] [--json]
 *
 * Without --repo/--scan the repo of the current directory is used. --scan <dir> looks one level down for repos.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { redact } from "./redact.ts";

export type Lane = {
  path: string; branch: string | null; head: string; main: boolean; missing: boolean; locked: boolean; detached: boolean;
  /** Days since the last commit on HEAD. */
  ageDays: number | null;
  /** Days since the newest of: last commit, the worktree's index/HEAD files. */
  idleDays: number | null;
  lastActivity: string | null;
  sizeBytes: number | null;
  dirty: number | null;
  /** HEAD is an ancestor of the base ref (all of its commits are in the base). null = no base to compare with. */
  merged: boolean | null;
  ahead: number | null;
  stale: boolean;
  suggestions: string[];
};
export type RepoReport = { repo: string; base: string | null; lanes: Lane[]; error?: string };
export type ReportOpts = { staleDays?: number; base?: string; now?: number; git?: GitRun; sizeOf?: (dir: string) => number | null };
export type GitRun = (cwd: string, args: string[]) => string;

export const DEFAULT_STALE_DAYS = 14;

export const realGit: GitRun = (cwd, args) =>
  execFileSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } });

const tryGit = (git: GitRun, cwd: string, args: string[]): string | null => { try { return git(cwd, args); } catch { return null; } };

/** Pure: `git worktree list --porcelain` → entries. */
export function parseWorktrees(text: string): Array<{ path: string; head: string; branch: string | null; detached: boolean; bare: boolean; locked: boolean; prunable: boolean }> {
  const out: ReturnType<typeof parseWorktrees> = [];
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split("\n").filter(Boolean);
    const p = lines.find((l) => l.startsWith("worktree "));
    if (!p) continue;
    const branchLine = lines.find((l) => l.startsWith("branch "));
    out.push({
      path: p.slice(9), head: (lines.find((l) => l.startsWith("HEAD ")) ?? "").slice(5, 12),
      branch: branchLine ? branchLine.slice(7).replace(/^refs\/heads\//, "") : null,
      detached: lines.includes("detached"), bare: lines.includes("bare"),
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")), prunable: lines.some((l) => l === "prunable" || l.startsWith("prunable ")),
    });
  }
  return out;
}

/** Bytes on disk of a tree, skipping `node_modules` and symlinks (a symlinked node_modules belongs to another tree). Bounded: gives up after `cap` entries and reports null. */
export function treeSize(dir: string, cap = 200_000): number | null {
  let total = 0, seen = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let names: string[];
    try { names = readdirSync(d); } catch { continue; }
    for (const n of names) {
      if (n === "node_modules") continue;
      if (++seen > cap) return null;
      const f = join(d, n);
      let st;
      try { st = lstatSync(f); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(f); else total += st.blocks ? st.blocks * 512 : st.size;
    }
  }
  return total;
}

const q = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The base branch lanes are compared with: --base, else origin's default, else main / master. */
export function baseRef(git: GitRun, repo: string, want?: string): string | null {
  const ok = (r: string): boolean => tryGit(git, repo, ["rev-parse", "--verify", "--quiet", `${r}^{commit}`]) !== null;
  if (want) return ok(want) ? want : null;
  const sym = tryGit(git, repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])?.trim();
  if (sym && ok(sym)) return sym.replace(/^refs\/remotes\//, "");
  for (const c of ["origin/main", "origin/master", "main", "master"]) if (ok(c)) return c;
  return null;
}

export function reportRepo(repo: string, opts: ReportOpts = {}): RepoReport {
  const git = opts.git ?? realGit;
  const now = opts.now ?? Date.now();
  const staleDays = opts.staleDays ?? DEFAULT_STALE_DAYS;
  const listed = tryGit(git, repo, ["worktree", "list", "--porcelain"]);
  if (listed === null) return { repo, base: null, lanes: [], error: "not a git repository (or git is unavailable)" };
  const base = baseRef(git, repo, opts.base);
  const lanes: Lane[] = [];
  const entries = parseWorktrees(listed);
  for (const [i, w] of entries.entries()) {
    if (w.bare) continue;
    const missing = w.prunable || !existsSync(w.path);
    const lane: Lane = { path: w.path, branch: w.branch, head: w.head, main: i === 0, missing, locked: w.locked, detached: w.detached, ageDays: null, idleDays: null, lastActivity: null, sizeBytes: null, dirty: null, merged: null, ahead: null, stale: false, suggestions: [] };
    if (!missing) {
      const ct = tryGit(git, w.path, ["log", "-1", "--format=%ct", "HEAD"])?.trim();
      let last = ct && /^\d+$/.test(ct) ? Number(ct) * 1000 : null;
      if (last !== null) lane.ageDays = Math.max(0, Math.floor((now - last) / 86_400_000));
      const gitdir = tryGit(git, w.path, ["rev-parse", "--absolute-git-dir"])?.trim();
      for (const f of gitdir ? [join(gitdir, "index"), join(gitdir, "HEAD")] : []) { try { last = Math.max(last ?? 0, statSync(f).mtimeMs); } catch { /* no such file */ } }
      if (last !== null) { lane.idleDays = Math.max(0, Math.floor((now - last) / 86_400_000)); lane.lastActivity = new Date(last).toISOString().slice(0, 16).replace("T", " ") + "Z"; }
      lane.sizeBytes = (opts.sizeOf ?? treeSize)(w.path);
      const st = tryGit(git, w.path, ["status", "--porcelain", "--untracked-files=normal"]);
      lane.dirty = st === null ? null : st.split("\n").filter(Boolean).length;
      if (base) {
        const anc = (() => { try { git(w.path, ["merge-base", "--is-ancestor", "HEAD", base]); return true; } catch (e) { return (e as { status?: number }).status === 1 ? false : null; } })();
        lane.merged = anc;
        const n = tryGit(git, w.path, ["rev-list", "--count", `${base}..HEAD`])?.trim();
        lane.ahead = n && /^\d+$/.test(n) ? Number(n) : null;
      }
      lane.stale = (lane.idleDays ?? 0) >= staleDays;
    }
    lane.suggestions = suggest(lane, repo, staleDays);
    lanes.push(lane);
  }
  return { repo, base, lanes };
}

/** Text only. The main worktree is never a candidate; anything with uncommitted work or unmerged commits is flagged for review, not for removal. */
export function suggest(l: Lane, repo: string, staleDays: number): string[] {
  if (l.main) return [];
  const r = q(repo);
  if (l.missing) return [`git -C ${r} worktree prune        # the directory is gone`];
  if (l.locked) return [`# locked worktree: git -C ${r} worktree unlock ${q(l.path)} first (someone locked it on purpose)`];
  const out: string[] = [];
  if (l.merged === true && l.dirty === 0 && !l.stale) return []; // fresh lane (even one with no commits yet): in use, not waste
  if (l.merged === true && l.dirty === 0) {
    out.push(`git -C ${r} worktree remove ${q(l.path)}`);
    if (l.branch) out.push(`git -C ${r} branch -d ${q(l.branch)}        # refuses unless merged`);
  } else if (l.merged === true && (l.dirty ?? 1) > 0) {
    out.push(`# merged, but ${l.dirty ?? "some"} uncommitted file(s): look first — git -C ${q(l.path)} status`);
  } else if (l.stale && l.merged === false) {
    out.push(`# idle ${l.idleDays}d (>= ${staleDays}) with ${l.ahead ?? "?"} commit(s) not in the base: push or PR it, or review before removing — git -C ${q(l.path)} log --oneline -5`);
  }
  return out;
}

/** One level below `dir`: directories that hold a `.git` entry. */
export function scanRepos(dir: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  if (existsSync(join(dir, ".git"))) out.push(dir);
  for (const n of names.sort()) {
    const f = join(dir, n);
    try { if (statSync(f).isDirectory() && existsSync(join(f, ".git")) && lstatSync(join(f, ".git")).isDirectory()) out.push(f); } catch { /* unreadable */ }
  }
  return out;
}

const fmtSize = (b: number | null): string => (b === null ? "?" : b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)}G` : b >= 1 << 20 ? `${Math.round(b / (1 << 20))}M` : `${Math.max(1, Math.round(b / 1024))}K`);

export function renderReport(reports: RepoReport[], staleDays = DEFAULT_STALE_DAYS): string {
  const out: string[] = [];
  let total = 0, removable = 0, bytes = 0;
  for (const r of reports) {
    out.push(`${r.repo}  (base ${r.base ?? "none found — merged state unknown"})`);
    if (r.error) { out.push(`  ${r.error}`); out.push(""); continue; }
    for (const l of r.lanes) {
      total++;
      if (l.suggestions.some((s) => s.includes("worktree remove") || s.includes("worktree prune"))) { removable++; bytes += l.sizeBytes ?? 0; }
      const state = l.missing ? "MISSING" : l.main ? "main" : l.merged === true ? "merged" : l.merged === false ? `unmerged(+${l.ahead ?? "?"})` : "merged?";
      out.push(`  ${l.main ? "*" : " "} ${redact(l.path)}  ${l.branch ?? (l.detached ? "(detached)" : "-")}  age ${l.ageDays ?? "?"}d  idle ${l.idleDays ?? "?"}d${l.stale && !l.main ? " STALE" : ""}  ${fmtSize(l.sizeBytes)}  ${state}  dirty ${l.dirty ?? "?"}${l.locked ? "  locked" : ""}`);
      for (const s of l.suggestions) out.push(`        ${redact(s)}`);
    }
    out.push("");
  }
  out.push(`${total} worktree(s) in ${reports.length} repo(s); ${removable} look removable (~${fmtSize(bytes)} without node_modules). Stale = idle ≥ ${staleDays} days.`);
  out.push("Read-only: nothing was removed. The commands above are suggestions for you to run.");
  return out.join("\n");
}

const USAGE = "Usage: opengate lanes report [--repo <dir>]… [--scan <dir>]… [--base <ref>] [--stale-days N] [--json]";

export function cmdLanes(args: string[], ctx: { cwd: string; now?: number; git?: GitRun }): number {
  const sub = args[0];
  if (sub !== "report") { console.error(`opengate: ${USAGE}`); return 2; }
  const repos: string[] = [], scans: string[] = [];
  let base: string | undefined, staleDays = DEFAULT_STALE_DAYS, json = false;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const val = (): string | undefined => { const v = rest[++i]; return v === undefined || v.startsWith("--") ? undefined : v; };
    if (a === "--json") json = true;
    else if (a === "--repo" || a === "--scan" || a === "--base" || a === "--stale-days") {
      const v = val();
      if (v === undefined) { console.error(`opengate: ${a} needs a value\n${USAGE}`); return 2; }
      if (a === "--repo") repos.push(resolve(ctx.cwd, v)); else if (a === "--scan") scans.push(resolve(ctx.cwd, v)); else if (a === "--base") base = v;
      else { if (!/^\d{1,4}$/.test(v) || Number(v) < 1) { console.error("opengate: --stale-days takes a number of days (>= 1)"); return 2; } staleDays = Number(v); }
    } else { console.error(`opengate: unknown argument '${a}'\n${USAGE}`); return 2; }
  }
  const git = ctx.git ?? realGit;
  const found = new Set<string>(repos);
  for (const s of scans) for (const r of scanRepos(s)) found.add(r);
  if (!found.size) {
    // Normalise to the main worktree's root when started inside a linked one.
    const top = tryGit(git, ctx.cwd, ["rev-parse", "--show-toplevel"])?.trim();
    if (!top) { console.error("opengate: not inside a git repository; give --repo <dir> or --scan <dir>"); return 1; }
    found.add(top);
  }
  const reports = [...found].map((r) => reportRepo(r, { staleDays, ...(base ? { base } : {}), ...(ctx.now !== undefined ? { now: ctx.now } : {}), git }));
  if (json) console.log(JSON.stringify({ staleDays, repos: reports }, null, 2));
  else console.log(renderReport(reports, staleDays));
  return 0;
}
