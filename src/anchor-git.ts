/**
 * Scheduled external anchor to a git remote (plan v3 row 48, ADR-037: git remote first).
 *
 * `opengate anchor push --git <remote> [--dry-run]` puts the signed chain-head anchor (anchor.ts: head hash, count,
 * timestamp, Ed25519 signature) into ONE COMMIT on a dedicated branch (`opengate-anchors`) of a git repo the operator
 * names, and pushes that branch. The remote is where the ledger's writer cannot also rewrite history: `git push`
 * here never forces, so a remote that already holds a different history refuses us instead of being replaced.
 *
 *  - Never writes into the operator's own repos: the commit is built in a throw-away repository under TMPDIR.
 *  - The commit is "signed" by the anchor's Ed25519 signature inside it (checked by `verify`); `--sign` additionally
 *    asks git for its own commit signature (gpg/ssh as configured) and fails if git cannot.
 *  - The remote is remembered in `<home>/anchor/git-remote.json` after a successful real push, so a cron line
 *    `opengate anchor push` needs no argument and `opengate verify` knows which remote to read. A URL that carries
 *    a password is refused, never stored.
 *  - `verify` reads the branch (fetch only) and reports: the latest anchor's head still in the chain = OK; a head that
 *    is gone or different = TAMPERED (exit 1); a remote that cannot be reached = a warning, not a verdict.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { anchorMaxAgeDays, checkAnchor, parseAnchor, type Anchor } from "./anchor.ts";
import type { Ledger } from "./ledger.ts";

export const ANCHOR_BRANCH = "opengate-anchors";
const GIT_TIMEOUT_MS = 60_000;

export class AnchorGitError extends Error {
  constructor(message: string) { super(message); this.name = "AnchorGitError"; }
}

/** A remote is a local directory or a URL; never an option, a transport helper (`ext::`) or a URL holding a password. */
export function normalizeRemote(remote: string, cwd: string = process.cwd()): string {
  const r = remote.trim();
  if (!r) throw new AnchorGitError("a git remote (directory or URL) is required");
  if (r.startsWith("-")) throw new AnchorGitError("a remote that starts with '-' would be read as an option");
  for (const ch of r) { const c = ch.codePointAt(0)!; if (c < 32 || c === 127) throw new AnchorGitError("the remote holds control characters"); }
  if (r.includes("::")) throw new AnchorGitError("transport-helper remotes (`ext::`, `fd::`) are refused");
  const scheme = r.indexOf("://");
  if (scheme > 0) {
    if (!["https", "ssh", "git", "file"].includes(r.slice(0, scheme).toLowerCase())) throw new AnchorGitError("only https://, ssh://, git:// and file:// remotes (or a directory) are accepted");
    let url: URL;
    try { url = new URL(r); } catch { throw new AnchorGitError("the remote URL does not parse"); }
    if (url.password) throw new AnchorGitError("the remote URL carries a password; use an ssh key or a credential helper, not a secret in the URL");
    return r;
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:/.test(r)) return r; // scp-like git@host:path
  return resolve(cwd, r);
}

/** The remote as it may appear in a receipt or a message: no user part. */
export function publicRemote(remote: string): string {
  const scheme = remote.indexOf("://");
  if (scheme > 0) { try { const u = new URL(remote); u.username = ""; u.password = ""; return u.toString(); } catch { return "(unparseable)"; } }
  const at = remote.indexOf("@");
  return at > 0 && at < remote.indexOf(":") ? remote.slice(at + 1) : remote;
}

/** A plain branch name: what the CLI already demanded of `--branch`, now also what the saved config and the library calls must satisfy. */
export const isPlainBranch = (b: unknown): b is string =>
  typeof b === "string" && /^[A-Za-z0-9._\/-]{1,100}$/.test(b) && !b.startsWith("-") && !b.includes("..");

function git(cwd: string, args: string[]): string {
  try {
    // No hook ever runs in the throw-away repo: not a template's (`init.templateDir`), not the operator's global `core.hooksPath` (#367).
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:https:ssh:git", GIT_ASKPASS: "echo" },
    });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? String(err);
    throw new AnchorGitError(stderr.trim().split("\n").slice(-3).join(" / ") || "git failed");
  }
}

function scratch(): string {
  return mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "og-anchor-git-"));
}

/** Fetch the anchor branch into a throw-away repo. null = the remote answers and has no such branch yet. */
function fetchBranch(dir: string, remote: string, branch: string): boolean {
  if (!isPlainBranch(branch)) throw new AnchorGitError("the anchor branch name is not a plain branch name");
  git(dir, ["init", "-q", "--template="]);
  if (!git(dir, ["ls-remote", "--heads", "--", remote, `refs/heads/${branch}`]).trim()) return false;
  git(dir, ["fetch", "-q", "--depth=1", "--", remote, `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  return true;
}

const commitMessage = (a: Anchor): string =>
  `anchor #${a.lastId} ${a.head.slice(0, 12)}\n\nhead: ${a.head}\nlastId: ${a.lastId}\ncount: ${a.count}\nts: ${a.ts}\nkeyId: ${a.keyId}\n`;

export type PushResult = { status: "pushed" | "dry-run" | "unchanged"; branch: string; remote: string; commit: string | null; created: boolean; anchor: Anchor };

/** Build (and unless `dryRun`, push) the anchor commit. Throws AnchorGitError; never forces; never touches `cwd` repos. */
export function pushAnchorToGit(a: Anchor, opts: { remote: string; branch?: string; dryRun?: boolean; sign?: boolean }): PushResult {
  const branch = opts.branch ?? ANCHOR_BRANCH;
  if (!isPlainBranch(branch)) throw new AnchorGitError("the anchor branch name is not a plain branch name");
  const dir = scratch();
  try {
    const existed = fetchBranch(dir, opts.remote, branch);
    if (existed) git(dir, ["checkout", "-q", "-b", branch, `origin/${branch}`]);
    else git(dir, ["checkout", "-q", "--orphan", branch]);
    if (existed) {
      try {
        const prev = parseAnchor(git(dir, ["show", `HEAD:anchor.json`]));
        if (prev.head === a.head && prev.lastId === a.lastId) return { status: "unchanged", branch, remote: opts.remote, commit: git(dir, ["rev-parse", "HEAD"]).trim(), created: false, anchor: a };
      } catch { /* an unreadable previous anchor does not block a new one */ }
    }
    const text = `${JSON.stringify(a, null, 2)}\n`;
    mkdirSync(join(dir, "anchors"), { recursive: true });
    writeFileSync(join(dir, "anchor.json"), text);
    writeFileSync(join(dir, "anchors", `anchor-${a.lastId}.json`), text);
    git(dir, ["add", "--", "anchor.json", "anchors"]);
    git(dir, [
      "-c", "user.name=opengate anchor", "-c", "user.email=anchor@opengate.invalid", "-c", `commit.gpgsign=${opts.sign ? "true" : "false"}`, "-c", "core.hooksPath=/dev/null",
      "commit", "-q", ...(opts.sign ? ["-S"] : []), "-m", commitMessage(a),
    ]);
    const commit = git(dir, ["rev-parse", "HEAD"]).trim();
    if (opts.dryRun) return { status: "dry-run", branch, remote: opts.remote, commit, created: !existed, anchor: a };
    git(dir, ["push", "-q", "--", opts.remote, `refs/heads/${branch}:refs/heads/${branch}`]); // no --force, ever
    return { status: "pushed", branch, remote: opts.remote, commit, created: !existed, anchor: a };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The newest anchor on the remote's anchor branch, or null when the branch does not exist. */
export function readLatestGitAnchor(remote: string, branch: string = ANCHOR_BRANCH): Anchor | null {
  const dir = scratch();
  try {
    if (!fetchBranch(dir, remote, branch)) return null;
    return parseAnchor(git(dir, ["show", `refs/remotes/origin/${branch}:anchor.json`]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export type GitAnchorConfig = { remote: string; branch: string; setAt: string };
const configPath = (home: string): string => join(home, "anchor", "git-remote.json");

export function readGitAnchorConfig(home: string): GitAnchorConfig | null {
  try {
    const raw = JSON.parse(readFileSync(configPath(home), "utf8")) as Partial<GitAnchorConfig>;
    if (typeof raw.remote !== "string" || !raw.remote) return null;
    // A branch that is not a plain name (a hand-edited file) reads as no configuration, like any other broken file.
    const branch = raw.branch === undefined || raw.branch === "" ? ANCHOR_BRANCH : raw.branch;
    if (!isPlainBranch(branch)) return null;
    return { remote: normalizeRemote(raw.remote), branch, setAt: typeof raw.setAt === "string" ? raw.setAt : "" };
  } catch { return null; }
}

export function writeGitAnchorConfig(home: string, cfg: GitAnchorConfig): void {
  mkdirSync(join(home, "anchor"), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(home), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
}

export type GitVerify = { configured: boolean; ok: boolean; warn: boolean; lines: string[] };

/**
 * `opengate verify` step: when a git anchor remote is configured, is its latest anchor still in this chain?
 * Unconfigured = silent. Unreachable / no anchor yet / stale = warning (`warn`), not a verdict; a bad signature, a
 * different hash or a shorter ledger = `ok: false`.
 */
export function verifyConfiguredGitAnchor(ledger: Ledger, home: string, now: number = Date.now()): GitVerify {
  const cfg = readGitAnchorConfig(home);
  if (!cfg) return { configured: false, ok: true, warn: false, lines: [] };
  const where = publicRemote(cfg.remote);
  let a: Anchor | null;
  try { a = readLatestGitAnchor(cfg.remote, cfg.branch); } catch (err) {
    return { configured: true, ok: true, warn: true, lines: [`external anchor: cannot read ${where} (${err instanceof Error ? err.message : String(err)}); nothing was verified against it`] };
  }
  if (!a) return { configured: true, ok: true, warn: true, lines: [`external anchor: ${where} has no '${cfg.branch}' branch yet; run \`opengate anchor push\``] };
  const r = checkAnchor(ledger, a, { home });
  if (!r.ok) return { configured: true, ok: false, warn: false, lines: [`EXTERNAL ANCHOR CHECK FAILED (${where}) — ${r.problems.join("; ")}.`] };
  const lines = [`external anchor OK (${where}) — ${r.lines.join("; ")}.`];
  const age = now - Date.parse(a.ts);
  const limit = anchorMaxAgeDays() * 86_400_000;
  const warn = Number.isFinite(age) && age > limit;
  if (warn) lines.push(`external anchor is ${Math.round(age / 86_400_000)} d old (limit ${anchorMaxAgeDays()} d): is the scheduled \`opengate anchor push\` still running?`);
  return { configured: true, ok: true, warn, lines };
}
