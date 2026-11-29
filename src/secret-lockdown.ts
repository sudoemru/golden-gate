/**
 * Secret-vector lockdown (opt-in: policy `"secrets": "lockdown"` or OPENGATE_SECRETS=lockdown).
 *
 * The harness's own deny rules do not reliably cover the files that hold live credentials
 * (anthropics/claude-code#24846, #8961), and the always-on K1 rules only ASK for a dotenv read
 * through a handful of shell readers. This is the strict mode: a call that would put the CONTENT
 * of a secret-bearing file in front of the agent is denied, whichever tool carries it.
 *
 *   files      dotenv (.env*, .envrc), MCP configs (.mcp.json, .cursor/mcp.json, ~/.claude.json),
 *              ~/.aws/credentials, ~/.config/gh/hosts.yml, ~/.docker/config.json, ~/.netrc,
 *              ssh private keys, ~/.git-credentials, /proc/<pid>/environ.
 *   templates  `.env.example` / `.sample` / `.template` / `.dist` / `.defaults` (LAST suffix) are not secrets.
 *   tools      Read, NotebookRead, Grep (path, glob), Glob (pattern, path), and any other tool's
 *              path-like arguments (an MCP filesystem server's `read_file`).
 *   shell      a DEFAULT-DENY verb check: when a command segment names a secret file, it passes
 *              only if its verb cannot show the content (ls, rm, chmod, touch, test, git add …, cp/mv
 *              with the secret as the DESTINATION, output redirects, `source`, `--env-file`);
 *              cat/less/head/tail/grep/rg/sed/awk/base64/xxd/strings/cp/tar/zip/python -c … all fall
 *              to deny without being listed.
 *   tricks     `./`, `//`, `..`, `$HOME`/`~`, quote splitting (`.e''nv`), backslashes, brace
 *              expansion, globs (`.en*`, `.e?v`, a `.ss*` dir with `id_*` inside — dotfiles only match a pattern
 *              segment that starts with a literal dot, as in the shell), case (macOS), symlinks
 *              (the target is resolved), `$(…)`/backticks, `< file`, a path parked in a variable.
 *
 * Directory-wide reads (round 2): a recursive reader that walks a directory holding a secret file is denied
 * even though it never names the file: `tar c… .`, `zip -r`, `7z a`, `grep -r`/`rg --hidden`/`ag --hidden` (no path
 * = the cwd), `cp -r`/`rsync -a`/`scp -r` sources, `diff -r`, `find … -exec <reader>`. The walk is bounded (4000
 * entries, 8 levels; node_modules/.git/caches skipped; an ancestor of $HOME also checks the home credential dirs),
 * a clean directory keeps its old answer, and a name filter that cannot admit a dotenv (`--include=*.php`,
 * `rg -t php`) lets the search through. Environment dumps: bare `env`/`printenv`/`set`/`export`/`declare -p`,
 * `printenv <SECRET-SHAPED NAME>`, BSD `ps e…`, `python -c`/`node -e`/`perl`/`ruby`/`php` text that prints the whole
 * environment, `/proc/<pid>/environ`. Named, non-secret lookups (`printenv PATH`, `os.environ.get("HOME")`) stay allow.
 *
 * Not covered, said plainly: a symlink created and read in the SAME command line is only caught by the `ln` rule
 * (the link target does not exist yet); a file list piped into a reader (`find . | xargs cat`, `git ls-files | xargs
 * cat`) never puts the secret's name in a segment that reads it; `tar --exclude` is not credited (it is denied); a
 * `echo $OPENAI_API_KEY` and other single-variable expansions are shell
 * semantics, not a dump; a directory above the entry cap with a secret deeper than the cap; uploads that are not
 * reads by the agent (`aws s3 sync .`, `docker build .`).
 * This is a gate on what the agent says, not a sandbox (docs/threat-model.md).
 */
import { homedir } from "node:os";
import { commandExposesSecret } from "./secret-shell.ts";
import { dirHoldsVisibleSecret, pathHitsSecret, withCredentialsOnly } from "./secret-paths.ts";

export { isSecretPath, globHitsSecret, pathHitsSecret } from "./secret-paths.ts";
export { commandExposesSecret, exposingSegment } from "./secret-shell.ts";

export const LOCKDOWN_MODE = "lockdown";
export const LOCKDOWN_REASON = "Secret lockdown: would expose the content of a secret/credential file";

// ── the file-tool half ──────────────────────────────────────────────────

const PATH_KEY = /(?:^|_)(?:path|paths|file|files|filepath|file_path|notebook_path|glob|pattern|uri|url|filename|target|source|src)$/i;
const FILE_TOOLS: Record<string, string[]> = {
  Read: ["file_path", "path"], NotebookRead: ["notebook_path", "file_path"], Grep: ["path", "glob"], Glob: ["pattern", "path"],
  LS: ["path"], View: ["file_path"],
};

function stringsOf(v: unknown, out: string[], depth = 0): void {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v) && depth < 3) for (const x of v.slice(0, 50)) stringsOf(x, out, depth + 1);
}

/** A reason when the call would expose a secret, else null. `input` is the (normalised) tool input. */
export function secretLockdown(toolName: string, input: unknown, home: string = homedir(), cwd: string = process.cwd()): string | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  if (toolName === "Bash") {
    const cmd = typeof o.command === "string" ? o.command : "";
    // Lines that run on another machine (`ssh host 'cat ~/.netrc'`) name that machine's files: this lockdown guards the local ones.
    // (The ordinary dotenv / credential rules still judge them, with the same text, and ask.)
    const remote = new Set((input as { hidden_remote?: string[] }).hidden_remote ?? []);
    const hidden = ((input as { hidden_commands?: string[] }).hidden_commands ?? []).filter((l) => !remote.has(l));
    return commandExposesSecret(cmd, hidden, home, cwd) ? LOCKDOWN_REASON : null;
  }
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(toolName)) return null; // writing is path-guard's, not a read
  const probe = { n: 0 };
  const values: string[] = [];
  const known = FILE_TOOLS[toolName];
  if (known) for (const k of known) stringsOf(o[k], values);
  // Audit of beta.7: the known tools are also read under the other names a harness gives the same argument
  // (`filePath`, `absolute_path`, ...); the table alone left `Read {filePath}` unexamined.
  for (const [k, v] of Object.entries(o)) if (PATH_KEY.test(k) && !(known && known.includes(k))) stringsOf(v, values);
  for (let v of values) {
    if (v.startsWith("file://")) v = decodeURIComponent(v.slice(7));
    if (pathHitsSecret(v.trim(), home, cwd, probe)) return LOCKDOWN_REASON;
  }
  // A search tool pointed at a directory that holds private keys prints their lines (ripgrep skips dot-NAMED
  // entries below the root, not the root itself: `~/.ssh` is searched, `id_rsa` inside it is not hidden).
  if (toolName === "Grep") for (const v of values) if (!/[*?[{]/.test(v) && dirHoldsVisibleSecret(v.trim(), home, cwd)) return LOCKDOWN_REASON;
  return null;
}

/**
 * Default ask (owner decision): would this call put the CONTENT of a credential file (ssh private key, ~/.aws/credentials,
 * ~/.netrc, ~/.npmrc, ~/.pypirc, ~/.docker/config.json, ~/.config/gh/hosts.yml, ~/.kube/config, ~/.git-credentials, gcloud
 * credential files) in front of the agent? Same detector as the lockdown, narrowed to those files: dotenv/MCP files and
 * environment dumps are not asked here. Running a tool that reads its own credentials (`ssh`, `git push`, `aws`) names no file and passes.
 */
export function readsCredentialFile(toolName: string, input: unknown, home: string = homedir(), cwd: string = process.cwd()): boolean {
  if (toolName === "Bash" && input && typeof input === "object") {
    // Cheap cue test first (hostile 200 KB lines are judged on every call): a command that holds none of the credential names and none of
    // the characters a name can be built from (glob, brace, variable, substitution, quote, backslash, `~`) cannot name one.
    const o = input as { command?: unknown; hidden_commands?: unknown };
    const text = `${typeof o.command === "string" ? o.command : ""}\n${Array.isArray(o.hidden_commands) ? o.hidden_commands.join("\n") : ""}`;
    if (!CRED_CUE.test(text)) return false;
  }
  return withCredentialsOnly(home, () => secretLockdown(toolName, input, home, cwd) !== null);
}
const CRED_CUE = /ssh|id_|config|token|aws|cred|netrc|npmrc|pypirc|docker|hosts|kube|gcloud|[*?[{$`'"\\~]|%2e/i;
