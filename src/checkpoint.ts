/**
 * A restore point, taken by the gate just before a destructive shell command.
 *
 * Claude Code's own checkpoints rewind the edits its file tools made; they do
 * not cover what a shell command changed. A governed tool call deserves an
 * automatic checkpoint before a destructive call. This is ours,
 * for the shell: when the gate lets a destructive command through (allow, or
 * ask), the working tree is snapshotted first — into the repository's own
 * object store, under `refs/opengate/checkpoints/<id>`, without touching the
 * index, HEAD, the stash or any branch.
 *
 * HOW. A copy of the real index takes `git add -A` (so .gitignore is honoured
 * and unchanged files are not re-read), `write-tree`, `commit-tree` — the
 * snapshot is a commit nobody's branch points at. Files the command names that
 * git cannot see (ignored, like `.env`, or outside the repository) are copied
 * aside when small.
 *
 * THE RULES. It never changes a decision: any failure, timeout or missing git
 * is recorded as "skipped" and the call proceeds exactly as the gate decided.
 * It is bounded: one time budget for all git work, a size budget for copies,
 * and the oldest restore points in a repository are dropped past KEEP.
 * Restoring is an operator command (`opengate checkpoint restore`), dry-run
 * unless `--yes`, and leaves its own receipt.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { commandSegments, lastCdTarget } from "./scope.ts";
import { normaliseInput } from "./policy.ts";
import { BROAD_RM_MARKER, DYNAMIC_MARKER } from "./shell-resolve.ts";

export const CHECKPOINT_REF = "refs/opengate/checkpoints";
/** All git work for one restore point shares this budget; past it, no checkpoint. */
export const CHECKPOINT_BUDGET_MS = 2_500;
export const KEEP = 50;
const COPY_FILE_MAX = 2 * 1024 * 1024;
const COPY_TOTAL_MAX = 10 * 1024 * 1024;

const WRAPPERS = new Set(["sudo", "command", "builtin", "exec", "time", "nice", "nohup", "env", "xargs"]);

/** The words of one shell segment, env assignments and wrappers stripped. */
function wordsOf(segment: string): string[] {
  const words = segment.trim().match(/'[^']*'|"[^"]*"|\S+/g) ?? [];
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || WRAPPERS.has(words[i]!))) i++;
  return words.slice(i).map((w) => w.replace(/^['"]|['"]$/g, ""));
}

const WORD_END = /[\s;&|<>()]/;

/**
 * One shell word from `j`, as the shell reads it: quoted parts joined (`"a""b"` is `ab`), escapes undone.
 * Stops at unquoted blank or operator; an unclosed quote runs to the end. Linear in the word.
 */
function readWord(s: string, j: number): { value: string; end: number } {
  let value = "";
  while (j < s.length && !WORD_END.test(s[j]!)) {
    const c = s[j]!;
    if (c === "'") {
      const end = s.indexOf("'", j + 1);
      value += s.slice(j + 1, end < 0 ? s.length : end);
      j = end < 0 ? s.length : end + 1;
    } else if (c === '"') {
      j++;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length && '"\\$`'.includes(s[j + 1]!)) j++;
        value += s[j++];
      }
      j++;
    } else if (c === "\\") {
      value += s[j + 1] ?? "";
      j += 2;
    } else {
      value += c;
      j++;
    }
  }
  return { value, end: Math.min(j, s.length) };
}

/**
 * The words of one line the resolver spelled out. Its words are shell-quoted again (`'it'\''s'`),
 * so they are read back with the quotes joined; env assignments and wrappers stripped as in wordsOf.
 */
function lineWords(line: string): string[] {
  const words: string[] = [];
  for (let j = 0; j < line.length;) {
    if (/\s/.test(line[j]!)) { j++; continue; }
    if (WORD_END.test(line[j]!)) {
      const start = j;
      while (j < line.length && WORD_END.test(line[j]!) && !/\s/.test(line[j]!)) j++;
      words.push(line.slice(start, j));
      continue;
    }
    const w = readWord(line, j);
    words.push(w.value);
    j = w.end;
  }
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) || WRAPPERS.has(words[i]!))) i++;
  return words.slice(i);
}

/**
 * Files a segment truncates with `>` (also `2>`, `&>`) — never `>>`, a dup to a
 * descriptor, or a `>` inside quotes. Measured 26.09 on 7 days of real shell
 * calls: a quote-blind regex flagged 596 "relative targets", nearly all of them
 * `awk 'NR>=98'`, `->` arrows and commit-message text. The target is one whole
 * word (`> "a""b"` truncates `ab`, not `a`).
 */
export function overwriteTargets(seg: string): string[] {
  const out: string[] = [];
  let q: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (q) {
      if (c === "\\" && q === '"') i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "\\") { i++; continue; }
    if (c !== ">") continue;
    const prev = seg[i - 1] ?? "";
    const next = seg[i + 1] ?? "";
    // `>|` is a clobbering truncate (noclobber off), not a pipe: read its target like `>`'s.
    const clobber = next === "|" && prev !== ">";
    if (!clobber && (next === ">" || next === "&" || next === "|" || next === "=")) { i++; continue; }
    if (prev === ">" || prev === "<" || prev === "-" || prev === "=") continue;
    let j = i + (clobber ? 2 : 1);
    while (seg[j] === " " || seg[j] === "\t") j++;
    const target = readWord(seg, j).value;
    if (target) out.push(target);
  }
  return out;
}

/** Scratch space and devices: overwriting them is not losing work. */
const SCRATCH = /^(?:\/dev\/|\/(?:private\/)?tmp\/|\/var\/folders\/|\$\{?TMPDIR)/;

/** Interpreters whose one-liner can delete a file without any `rm` word. */
const INTERPRETER = /^(?:python[\d.]*|perl|node|nodejs|ruby|php|deno|bun)$/;
const INTERPRETER_DELETE = /\b(?:unlink|rmtree|rmSync|rmdirSync|unlinkSync|removedirs|remove_tree|rm_rf|rm_r|rmdir)\b|\bos\.(?:remove|unlink|rmdir)\b|\bFile\.delete\b|\bfs\.(?:rm|unlink|rmdir)\b|\.unlink\(/;

/** Why one simple command (its words, and its text for redirects) can destroy something, or null. */
function segmentKind(w: string[], seg: string): string | null {
  const prog = (w[0] ?? "").split("/").pop() ?? "";
  const args = w.slice(1);
  if (["rm", "rmdir", "unlink", "shred", "truncate"].includes(prog)) return prog;
  if (prog === "mv") return "mv";
  // #128: a delete that is not spelled rm. rsync removes at the destination or the source, dd overwrites
  // its `of=` target, and an interpreter one-liner calls the language's own unlink.
  if (prog === "rsync" && args.some((a) => /^--(?:del|delete(?:-[a-z]+)*|remove-source-files)$/.test(a))) return "rsync --delete";
  if (prog === "dd" && args.some((a) => a.startsWith("of=") && !SCRATCH.test(a.slice(3)) && !a.startsWith("of=$"))) return "dd";
  if (INTERPRETER.test(prog) && INTERPRETER_DELETE.test(seg.slice(0, 4096))) return `${prog} delete`;
  if ((prog === "sed" || prog === "perl") && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === "--in-place" || a.startsWith("--in-place="))) return `${prog} -i`;
  if (prog === "find" && args.some((a) => a === "-delete" || a === "-exec" || a === "-execdir")) return "find";
  if (prog === "git") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub === "reset" && args.includes("--hard")) return "git reset --hard";
    if (sub === "checkout" && (args.includes("--") || args.includes(".") || args.includes("-f") || args.includes("--force"))) return "git checkout";
    if (sub === "restore" || sub === "clean" || sub === "rm") return `git ${sub}`;
    if (sub === "switch" && (args.includes("-f") || args.includes("--discard-changes"))) return "git switch";
    if (sub === "stash" && args.includes("-u")) return "git stash";
  }
  // A `$VAR` target could be anywhere; the ones in real calls were scratch
  // files, and a restore point per scratch write would be noise.
  if (overwriteTargets(seg).some((t) => !SCRATCH.test(t) && !t.startsWith("$"))) return ">";
  return null;
}

/** The kind given to a command whose command word nothing can resolve (see destructiveKind). */
export const DYNAMIC_KIND = "dynamic command";
/** The kind given to a command too long to hand the resolver (see RESOLVE_MAX). */
export const LONG_KIND = "long command";
/**
 * The resolver is asked about at most this much text. The checkpoint runs on the gate path, so what it
 * adds must stay linear whatever the resolver costs; past this a command the text does not flag counts
 * anyway (a padded command never skips its restore point). Real calls: none over ~30 KB in 30 days.
 */
export const RESOLVE_MAX = 16 * 1024;

let lastHidden: { command: string; lines: string[] | null } | null = null;

/**
 * The simple commands the shell would really run that the text does not spell out — the resolver's
 * lines (shell-resolve.ts), read through normaliseInput() so they are exactly the lines the gate
 * judged (inert heredoc bodies stay data). Markers stay in; null when the resolver could not read
 * the command, or was not asked (over RESOLVE_MAX). One pass per command: destructiveKind and
 * namedPaths share it.
 */
function hiddenLines(command: string): string[] | null {
  if (command.length > RESOLVE_MAX) return null;
  if (lastHidden?.command === command) return lastHidden.lines;
  let lines: string[] | null;
  try {
    lines = (normaliseInput({ command }) as { hidden_commands?: string[] }).hidden_commands ?? [];
  } catch {
    lines = null;
  }
  lastHidden = { command, lines };
  return lines;
}

/**
 * Why this command can destroy something, or null. Deliberately broad: a
 * false positive costs one snapshot; a false negative costs the file.
 *
 * The text is read first, as it always was. When it names nothing, the
 * resolver's lines are asked the same question: the gate asks on `r""m x`,
 * `alias z='rm x'; z`, `f(){ rm x; }; f`, `env -S 'rm x'`, `cat <(r""m x)`
 * because it sees through them, and an approved one deserves its restore
 * point (todo #128). A command word nothing can resolve (the gate's
 * `#og-dynamic-command:` line: `$CMD x`, a spent parse budget) is the gate's
 * `ask` too and could be a delete — it counts, as does a resolver that could
 * not read the command and one too long to ask (RESOLVE_MAX).
 */
export function destructiveKind(command: string): string | null {
  for (const seg of commandSegments(command)) {
    const kind = segmentKind(wordsOf(seg), seg);
    if (kind) return kind;
  }
  // `>|` is split at its pipe by commandSegments, so a clobbering redirect is read from the whole text.
  if (command.length <= RESOLVE_MAX && command.includes(">|") && overwriteTargets(command).some((t) => !SCRATCH.test(t) && !t.startsWith("$"))) return ">";
  if (command.length > RESOLVE_MAX) return LONG_KIND;
  const lines = hiddenLines(command);
  if (!lines) return DYNAMIC_KIND;
  let dynamic = false;
  for (const line of lines) {
    if (line.startsWith(BROAD_RM_MARKER)) return "rm";
    if (line.startsWith(DYNAMIC_MARKER)) { dynamic = true; continue; }
    const kind = segmentKind(lineWords(line), line);
    if (kind) return kind;
  }
  return dynamic ? DYNAMIC_KIND : null;
}

/** Plain path arguments of rm/mv/truncate/shred — no globs, no flags. */
function pathsOf(w: string[], cwd: string, out: string[]): void {
  const prog = (w[0] ?? "").split("/").pop() ?? "";
  if (!["rm", "mv", "truncate", "shred", "unlink"].includes(prog)) return;
  let args = w.slice(1).filter((a) => !a.startsWith("-") && !/[*?[\]{}$`~]/.test(a));
  if (prog === "mv") args = args.slice(0, -1); // the destination is not destroyed…
  for (const a of args) out.push(isAbsolute(a) ? a : resolve(cwd, a));
  if (prog === "mv") {
    // …unless it already exists and is about to be overwritten.
    const dest = w.slice(1).filter((a) => !a.startsWith("-")).pop();
    if (dest && !/[*?[\]{}$`~]/.test(dest)) out.push(isAbsolute(dest) ? dest : resolve(cwd, dest));
  }
}

/** Plain path arguments of rm/mv/truncate/shred — no globs, no flags — in the text and in the resolver's lines. */
export function namedPaths(command: string, cwd: string): string[] {
  const out: string[] = [];
  for (const seg of commandSegments(command)) pathsOf(wordsOf(seg), cwd, out);
  for (const line of hiddenLines(command) ?? []) {
    if (!line.startsWith("#og-")) pathsOf(lineWords(line), cwd, out);
  }
  return [...new Set(out)];
}

/** A relative `cd dir` in the chain — resolved against the session's directory by the caller. */
function lastRelativeCd(command: string): string | null {
  let target: string | null = null;
  for (const seg of commandSegments(command)) {
    const m = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(seg.trim());
    if (m) target = m[1] ?? m[2] ?? m[3] ?? null;
  }
  return target && !target.startsWith("/") && !target.startsWith("~") && !target.startsWith("$") && target !== "-" ? target : null;
}

export type Checkpoint =
  | { id: string; kind: string; root: string; ref: string; commit: string; copied: number; ms: number }
  | { skipped: string; kind: string; ms: number };

type Git = (args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeout: number }) => string;
const realGit: Git = (args, opts) => execFileSync("git", args, { cwd: opts.cwd, env: opts.env ?? process.env, timeout: opts.timeout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

export type CheckpointDeps = { git?: Git; home: string; now?: () => number };

/** Take a restore point for `command` run in `cwd`, or say why not. Never throws. */
export function takeCheckpoint(command: string, cwd: string | null, deps: CheckpointDeps): Checkpoint | null {
  const kind = destructiveKind(command);
  // Where the command will actually run: `cd repo && mv …` runs in repo, not
  // in the session's directory (measured on the first live try, 26.09).
  cwd = lastCdTarget(command) ?? (cwd ? resolve(cwd, lastRelativeCd(command) ?? ".") : cwd);
  if (!kind || !cwd) return null;
  const git = deps.git ?? realGit;
  const t0 = Date.now();
  const left = () => Math.max(1, CHECKPOINT_BUDGET_MS - (Date.now() - t0));
  const skipped = (why: string): Checkpoint => ({ skipped: why, kind, ms: Date.now() - t0 });
  let root: string;
  try {
    root = git(["rev-parse", "--show-toplevel"], { cwd, timeout: left() });
  } catch {
    return skipped("not a git repository");
  }
  let tmp: string | null = null;
  try {
    const index = git(["rev-parse", "--path-format=absolute", "--git-path", "index"], { cwd: root, timeout: left() });
    tmp = mkdtempSync(join(tmpdir(), "og-cp-"));
    const tmpIndex = join(tmp, "index");
    if (existsSync(index)) copyFileSync(index, tmpIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    git(["add", "-A"], { cwd: root, env, timeout: left() });
    const tree = git(["write-tree"], { cwd: root, env, timeout: left() });
    let parent: string | null = null;
    try { parent = git(["rev-parse", "--verify", "-q", "HEAD"], { cwd: root, timeout: left() }); } catch { /* an unborn branch has no parent */ }
    const id = `${new Date(deps.now?.() ?? Date.now()).toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(2).toString("hex")}`;
    const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `opengate checkpoint ${id}: before ${kind}`], {
      cwd: root, timeout: left(),
      env: { ...process.env, GIT_AUTHOR_NAME: "opengate", GIT_AUTHOR_EMAIL: "opengate@localhost", GIT_COMMITTER_NAME: "opengate", GIT_COMMITTER_EMAIL: "opengate@localhost" },
    });
    const ref = `${CHECKPOINT_REF}/${id}`;
    git(["update-ref", ref, commit], { cwd: root, timeout: left() });
    // Resolve through symlinks first: git reports the real root (macOS /var is /private/var).
    let real = cwd;
    try { real = realpathSync(cwd); } catch { /* a vanished cwd resolves nothing */ }
    const copied = copyAside(command, real, root, join(deps.home, "checkpoints", id));
    prune(git, root, left);
    return { id, kind, root, ref, commit, copied, ms: Date.now() - t0 };
  } catch (err) {
    const timedOut = (err as { code?: string; signal?: string }).code === "ETIMEDOUT" || (err as { signal?: string }).signal === "SIGTERM";
    return skipped(timedOut ? `over the ${CHECKPOINT_BUDGET_MS} ms budget` : "git could not snapshot the tree");
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Where a copy is kept under files/: its absolute path, a Windows drive "D:"
 * stored as "D" — a colon cannot sit inside a path there, so mkdir threw and
 * the copy was skipped without a word (04.10 Windows CI: `.env` not kept).
 */
const storedPath = (abs: string): string => abs.replace(/^([A-Za-z]):/, "$1");

/** The absolute path a stored copy came from: the inverse of storedPath. */
const originalPath = (rel: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" && /^[A-Za-z][\\/]/.test(rel) ? `${rel[0]}:${rel.slice(1)}` : `/${rel}`;

/** Named files git cannot restore (outside the repo, or ignored) — copied aside when small. */
function copyAside(command: string, cwd: string, root: string, dir: string): number {
  let total = 0;
  let n = 0;
  // Compare real paths: git names the root by its long path, while a Windows temp dir arrives
  // as an 8.3 short name (C:\\Users\\RUNNER~1\\…) — relative() then put every file outside the
  // repository and copied all three instead of the one git cannot see (04.10 Windows CI).
  const real = (p: string): string => { try { return realpathSync.native(p); } catch { return p; } };
  const rootReal = real(root);
  for (const path of namedPaths(command, cwd)) {
    try {
      const rel = relative(rootReal, real(path));
      const inside = !rel.startsWith("..") && !isAbsolute(rel);
      if (inside && !ignored(root, path)) continue; // the snapshot has it
      const st = statSync(path);
      if (!st.isFile() || st.size > COPY_FILE_MAX || total + st.size > COPY_TOTAL_MAX) continue;
      const to = join(dir, "files", storedPath(path));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(path, to);
      total += st.size;
      n++;
    } catch { /* a file that is not there cannot be lost */ }
  }
  return n;
}

function ignored(root: string, path: string): boolean {
  try {
    // Starting git is slow on Windows; a timeout reads as "not ignored" and the copy is skipped.
    execFileSync("git", ["check-ignore", "-q", path], { cwd: root, stdio: "ignore", timeout: process.platform === "win32" ? 3_000 : 500 });
    return true;
  } catch {
    return false;
  }
}

/** Keep the newest KEEP restore points in this repository. */
function prune(git: Git, root: string, left: () => number): void {
  try {
    const refs = git(["for-each-ref", "--sort=-refname", "--format=%(refname)", CHECKPOINT_REF], { cwd: root, timeout: left() }).split("\n").filter(Boolean);
    for (const old of refs.slice(KEEP)) git(["update-ref", "-d", old], { cwd: root, timeout: left() });
  } catch { /* pruning is housekeeping; the new restore point stands */ }
}

export type RestorePlan = { root: string; commit: string; changed: string[]; copies: string[] };

/** What restoring would change — files whose content differs from the snapshot, and the copies to put back. */
export function planRestore(root: string, ref: string, home: string, id: string, paths: string[] = [], git: Git = realGit): RestorePlan {
  const commit = git(["rev-parse", "--verify", ref], { cwd: root, timeout: 5_000 });
  // Modified, deleted or retyped since the snapshot — never "added": a file
  // created after the restore point is newer work, and restoring must not
  // remove it (`git restore` deletes a path its source does not have).
  const diff = git(["diff", "--name-only", "--diff-filter=MDT", commit, "--", ...(paths.length ? paths : ["."])], { cwd: root, timeout: 10_000 });
  const changed = diff.split("\n").filter(Boolean);
  const copyDir = join(home, "checkpoints", id, "files");
  const copies = existsSync(copyDir) ? listFiles(copyDir).map((f) => originalPath(relative(copyDir, f))) : [];
  return { root, commit, changed, copies };
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p); else out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** Put the snapshot's content back for `plan.changed` (or the given paths), and the copies. */
export function applyRestore(plan: RestorePlan, home: string, id: string, git: Git = realGit): { restored: number; copiesBack: number } {
  if (plan.changed.length) git(["restore", `--source=${plan.commit}`, "--worktree", "--", ...plan.changed], { cwd: plan.root, timeout: 30_000 });
  let copiesBack = 0;
  for (const path of plan.copies) {
    const from = join(home, "checkpoints", id, "files", storedPath(path));
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(from, path);
    copiesBack++;
  }
  return { restored: plan.changed.length, copiesBack };
}

export type CheckpointPoint = { event: number; ts: string; cwd: string | null; summary: string; cp: { id: string; kind: string; root?: string; ref: string; copied: number } };

/**
 * The restore points the gate took, found from the GateDecision receipts that carry them, newest first.
 * Shared by `opengate checkpoint` and the live panel so both list the same thing.
 */
export function checkpointPoints(ledger: { database: { prepare(sql: string): { all(...a: unknown[]): unknown[] } }; getMany(ids: number[]): Array<{ payload: string | null }> }, limit = 200): CheckpointPoint[] {
  const rows = ledger.database.prepare(
    "SELECT id, ts, cwd, payload FROM events WHERE event_type = 'GateDecision' AND payload LIKE '%\"checkpoint\":{\"id\"%' ORDER BY id DESC LIMIT ?",
  ).all(limit) as Array<{ id: number; ts: string; cwd: string | null; payload: string }>;
  const out: CheckpointPoint[] = [];
  for (const r of rows) {
    try {
      const p = JSON.parse(ledger.getMany([r.id])[0]?.payload ?? r.payload) as { summary?: string; checkpoint?: CheckpointPoint["cp"] };
      if (p.checkpoint?.id) out.push({ event: r.id, ts: r.ts, cwd: r.cwd, summary: p.summary ?? "", cp: p.checkpoint });
    } catch { /* a sealed or truncated receipt is not a restore point we can show */ }
  }
  return out;
}
