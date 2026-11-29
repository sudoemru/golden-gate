/** Secret-file path logic for the opt-in lockdown (secret-lockdown.ts): what names a secret, globs, symlinks. Pure text plus bounded lstat/realpath. */
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";


const TEMPLATE_SUFFIX = new Set(["example", "sample", "template", "dist", "default", "defaults"]);
const isTemplate = (base: string): boolean => TEMPLATE_SUFFIX.has(base.slice(base.lastIndexOf(".") + 1));

/** Lower-case, `\`→`/`, `//`→`/`, `./` and `..` folded. Pure text; no filesystem. */
export function canonSecretPath(raw: string): string {
  let s = raw.replace(/\\/g, "/").toLowerCase().replace(/(?<=.)\/+$/, "");
  s = s.replace(/%2e/g, ".");
  if (!s.includes("/") && !s.startsWith(".") ) return s;
  const abs = s.startsWith("/");
  const n = posix.normalize(s.replace(/\/+/g, "/"));
  return abs && !n.startsWith("/") ? `/${n}` : n;
}

const SSH_PRIVATE = /^(?:id_[^/]*|[^/]*_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.pem|[^/]*\.ppk|identity)$/;

// ── credential-only view (default ask rule, owner decision) ──────────────────────────────────
// The same path/glob/walk logic answers a narrower question: "is this a credential file that holds a login to somewhere else?"
// (ssh private keys, cloud/registry/forge tokens). Dotenv, MCP configs and /proc/*/environ are NOT in it (K1 and the opt-in lockdown
// own those). The mode is a synchronous module flag set around one call, never held across an await.
let CRED_ONLY: string | null = null; // the (lower-cased) home directory while the credential-only view is on

/** Run `fn` with every secret-path question answered for credential files only. */
export function withCredentialsOnly<T>(home: string, fn: () => T): T {
  const prev = CRED_ONLY;
  CRED_ONLY = home.replace(/\/+$/, "").toLowerCase() || "/";
  try { return fn(); } finally { CRED_ONLY = prev; }
}
export const credentialsOnly = (): boolean => CRED_ONLY !== null;

const GCLOUD_FILES = new Set(["credentials.db", "access_tokens.db", "application_default_credentials.json", "adc.json", "refresh_token"]);

function isCredentialPath(p: string, segs: string[]): boolean {
  const base = segs[segs.length - 1] ?? "";
  const parent = segs[segs.length - 2] ?? "";
  const grand = segs[segs.length - 3] ?? "";
  const dir = segs.slice(0, -1).join("/") || "/";
  if (base === ".netrc" || base === "_netrc" || base === ".git-credentials") return true;
  // a project .npmrc / .pypirc is routine to read; the one in the home directory is the user's login
  if ((base === ".npmrc" || base === ".pypirc") && dir === CRED_ONLY) return true;
  if (base === "credentials" && parent === ".aws") return true;
  if (parent === "cache" && grand === "sso" && segs[segs.length - 4] === ".aws") return true;
  if (base === "hosts.yml" && parent === "gh" && grand === ".config") return true;
  if (base === "config.json" && parent === ".docker") return true;
  if (base === "config" && parent === ".kube") return true;
  if (parent === "gcloud" && grand === ".config" && (GCLOUD_FILES.has(base) || base.endsWith(".db") || base.includes("credential"))) return true;
  if (grand === "legacy_credentials" && segs[segs.length - 4] === "gcloud") return true;
  if (parent === ".ssh" && !base.endsWith(".pub") && SSH_PRIVATE.test(base)) return true;
  return false;
}

/** Is this (already literal, no glob) path a secret-bearing file? */
export function isSecretPath(raw: string): boolean {
  const p = canonSecretPath(raw);
  if (!p) return false;
  const segs = p.split("/");
  const base = segs[segs.length - 1] ?? "";
  const parent = segs[segs.length - 2] ?? "";
  const grand = segs[segs.length - 3] ?? "";
  if (!base) return false;
  if (CRED_ONLY !== null) return isCredentialPath(p, segs);
  if (base === ".env" || base.startsWith(".env.")) return !isTemplate(base);
  if (base === ".envrc" || base.startsWith(".envrc.")) return !isTemplate(base);
  if (base === ".mcp.json" || base === ".claude.json") return true;
  if (base === "mcp.json" && [".cursor", ".vscode", ".windsurf", ".gemini", ".kiro", ".roo"].includes(parent)) return true;
  if (base === "credentials" && parent === ".aws") return true;
  if (parent === "cache" && grand === "sso" && segs[segs.length - 4] === ".aws") return true;
  if (base === "hosts.yml" && parent === "gh" && grand === ".config") return true;
  if (base === "config.json" && parent === ".docker") return true;
  if (base === ".netrc" || base === "_netrc" || base === ".git-credentials") return true;
  if (parent === ".ssh" && !base.endsWith(".pub") && SSH_PRIVATE.test(base)) return true;
  // /proc/<pid>|self|thread-self[/task/<tid>]/environ, and the shell's own spellings of a pid (`$$`, `${$}`, `$PPID`, `$!`)
  if (base === "environ" && /^\/proc\/(?:self|thread-self|\d+|\$\$|\$\{\$\}|\$ppid|\$\{ppid\}|\$!)(?:\/task\/(?:\d+|\$\w+|\$\{\w+\}))?\/environ$/.test(p)) return true;
  return false;
}

/** Representative names a glob is tried against. */
const CANDIDATES = [
  ".env", ".env.local", ".env.production", ".env.development", ".envrc", ".mcp.json", ".claude.json",
  ".cursor/mcp.json", ".vscode/mcp.json", ".aws/credentials", ".aws/sso/cache/token.json", ".config/gh/hosts.yml",
  ".docker/config.json", ".netrc", ".git-credentials",
  ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa"
].map((c) => c.split("/"));
const CRED_CANDIDATES = [
  ".aws/credentials", ".aws/sso/cache/token.json", ".config/gh/hosts.yml", ".docker/config.json", ".netrc", ".git-credentials", ".npmrc", ".pypirc",
  ".kube/config", ".config/gcloud/credentials.db", ".config/gcloud/access_tokens.db", ".config/gcloud/application_default_credentials.json",
  ".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/id_ecdsa", ".ssh/id_dsa"
].map((c) => c.split("/"));

/** Brace expansion, capped: `.{env,envrc}` -> two words. */
export function expandBraces(word: string, cap = 64): string[] {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!m) return [word];
  const out: string[] = [];
  for (const alt of m[1].split(",")) {
    for (const e of expandBraces(word.slice(0, m.index) + alt + word.slice(m.index + m[0].length), cap)) {
      out.push(e);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

function segRegex(seg: string): RegExp | null {
  let re = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = seg.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else { re += `[${seg.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`; i = end; }
    } else re += c.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  try { return new RegExp(`^${re}$`); } catch { return null; }
}
const segCache = new Map<string, RegExp | null>();
function segRe(seg: string): RegExp | null {
  if (!segCache.has(seg)) { if (segCache.size > 512) segCache.clear(); segCache.set(seg, segRegex(seg)); }
  return segCache.get(seg) ?? null;
}

/** Right-aligned segment match: the pattern's tail must cover the whole candidate; its leading segments are free. */
function tailMatches(pat: string[], cand: string[]): boolean {
  const go = (pi: number, ci: number): boolean => {
    if (ci < 0) return true; // candidate consumed; any leading pattern segments are a directory prefix
    if (pi < 0) return false;
    const ps = pat[pi];
    if (ps === "**") return go(pi - 1, ci) || (!cand[ci].startsWith(".") && go(pi, ci - 1)); // `**` skips dot-directories too
    const c = cand[ci];
    if (c.startsWith(".") && !ps.startsWith(".") && !ps.startsWith("[.]")) return false; // the shell's `*` never matches a dotfile
    if (ps === c) return go(pi - 1, ci - 1);
    const re = segRe(ps);
    return !!re && re.test(c) && go(pi - 1, ci - 1);
  };
  return go(pat.length - 1, cand.length - 1);
}

/** Could this glob name a secret file? */
export function globHitsSecret(glob: string): boolean {
  for (const g of expandBraces(canonSecretPath(glob))) {
    const segs = g.split("/").filter((s, i, a) => s !== "" || i === 0 || i === a.length - 1);
    if (segs.length === 0) continue;
    if ((CRED_ONLY !== null ? CRED_CANDIDATES : CANDIDATES).some((c) => tailMatches(segs, c))) return true;
    if (CRED_ONLY !== null) continue; // /proc/*/environ is not a credential file
    // /proc/<pid>/environ: anchored at /proc (a floating `**/*` must not match it)
    if (segs.length === 4 && segs[0] === "" && segs[1] === "proc" && (segRe(segs[2])?.test("self") || segRe(segs[2])?.test("1")) && segRe(segs[3])?.test("environ")) return true;
    // …and the longer spellings: thread-self, self/task/<tid>/environ
    if (segs.length >= 4 && segs[0] === "" && segs[1] === "proc" && segRe(segs[segs.length - 1]!)?.test("environ")
      && (segRe(segs[2]!)?.test("thread-self") || segRe(segs[2]!)?.test("self") || segRe(segs[2]!)?.test("1"))
      && (segs.length === 4 || (segs.length === 6 && segRe(segs[3]!)?.test("task")))) return true;
  }
  return false;
}

const GLOB_CHARS = /[*?[]/;

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return home + p.slice(1);
  return p.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
}

/** A literal or glob path word: does it name a secret, or a symlink that leads to one? */
export function pathHitsSecret(word: string, home: string = homedir(), cwd: string = process.cwd(), probe = { n: 0 }): boolean {
  if (!word) return false;
  for (const w of expandBraces(word)) {
    // A relative name is also what it is under the working directory (`cd ~/.ssh && cat id_rsa`): the directory is
    // part of what makes it a secret.
    const rel = (x: string): string | null => (x.startsWith("/") || x.startsWith("~") || x.startsWith("$") || x.startsWith("-") || !cwd ? null : posix.join(cwd, x));
    if (GLOB_CHARS.test(w)) {
      if (globHitsSecret(expandHome(w, home))) return true;
      const r = rel(w);
      if (r !== null && globHitsSecret(r)) return true;
      continue;
    }
    const p = expandHome(w, home);
    if (isSecretPath(p)) return true;
    const r = rel(p);
    if (r !== null && isSecretPath(r)) return true;
    // a symlink whose target is secret: resolve, bounded
    if (probe.n < 40 && /[./~]/.test(w) && !/^-/.test(w)) {
      probe.n++;
      try {
        const abs = p.startsWith("/") ? p : posix.join(cwd, p);
        if (lstatSync(abs).isSymbolicLink() || realpathSync(abs) !== abs) {
          if (isSecretPath(realpathSync(abs))) return true;
        }
      } catch { /* absent or unreadable: nothing to resolve */ }
    }
  }
  return false;
}


// ── directory-wide reads: does walking this directory reach a secret file? ───────────────────────

const WALK_SKIP = new Set(["node_modules", ".git", ".cache", ".npm", ".pnpm-store", ".yarn", "__pycache__", ".venv", "venv", ".tox", ".gradle", ".m2"]);
const WALK_MAX_ENTRIES = 4000;
const WALK_MAX_DEPTH = 8;
/** Home sub-directories that hold credentials: an ancestor walk (`/`, `/home`, `~`) checks them directly, so the entry cap cannot hide them. */
const HOME_SECRET_DIRS_ALL = [".ssh", ".aws", ".docker", ".config/gh", ".aws/sso/cache"];
const HOME_SECRET_FILES_ALL = [".netrc", ".git-credentials", ".claude.json", ".mcp.json", ".envrc", ".env"];
const HOME_CRED_DIRS = [".ssh", ".aws", ".docker", ".config/gh", ".aws/sso/cache", ".kube", ".config/gcloud"];
const HOME_CRED_FILES = [".netrc", ".git-credentials", ".npmrc", ".pypirc"];
const dirCache = new Map<string, { t: number; hit: boolean }>();
const homeDirs = (): string[] => (CRED_ONLY !== null ? HOME_CRED_DIRS : HOME_SECRET_DIRS_ALL);
const homeFiles = (): string[] => (CRED_ONLY !== null ? HOME_CRED_FILES : HOME_SECRET_FILES_ALL);

function walkHoldsSecret(top: string): boolean {
  let seen = 0;
  let level: string[] = [top];
  for (let depth = 0; level.length && depth <= WALK_MAX_DEPTH; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let ents;
      try { ents = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (++seen > WALK_MAX_ENTRIES) return false;
        if (e.isDirectory()) { if (!WALK_SKIP.has(e.name)) next.push(posix.join(dir, e.name)); continue; }
        if (isSecretPath(posix.join(dir, e.name))) return true;
      }
    }
    level = next;
  }
  return false;
}

function expandDirWord(raw: string, home: string, cwd: string): string {
  let p = raw.replace(/^\$\{?PWD\}?(?=\/|$)/, cwd);
  p = expandHome(p, home);
  return posix.resolve(p.startsWith("/") ? p : posix.join(cwd, p));
}

/**
 * A directory a recursive verb would read: does it (or anything under it, bounded: 4000 entries, 8 levels,
 * `node_modules`/`.git`/caches skipped) hold a secret-bearing file? A walk that starts above the home directory
 * also checks the home credential locations directly. Absent or not a directory: false.
 */
export function dirHoldsSecret(word: string, home: string = homedir(), cwd: string = process.cwd()): boolean {
  if (!word || word.length > 4096 || /[*?[{]/.test(word)) return false; // globs are pathHitsSecret's
  const abs = expandDirWord(word, home, cwd);
  const key = `${abs}\u0000${home}\u0000${CRED_ONLY !== null ? "c" : ""}`;
  const now = Date.now();
  const hit = dirCache.get(key);
  if (hit && now - hit.t < 1500) return hit.hit;
  let out = false;
  try {
    if (statSync(abs).isDirectory()) {
      out = walkHoldsSecret(abs);
      if (!out) {
        const h = posix.resolve(home);
        const under = (p: string): boolean => p === abs || p.startsWith(abs === "/" ? "/" : `${abs}/`);
        if (under(h) || abs === h) {
          out = homeFiles().some((f) => existsSync(posix.join(h, f))) || homeDirs().some((d) => under(posix.join(h, d)) && walkHoldsSecret(posix.join(h, d)));
        }
      }
    }
  } catch { out = false; }
  if (dirCache.size > 256) dirCache.clear();
  dirCache.set(key, { t: now, hit: out });
  return out;
}

/**
 * A directory a search tool would read file CONTENT from that is, or lies inside, one of the home credential
 * directories and holds a secret file there (`~/.ssh` with `id_rsa`). Unlike dirHoldsSecret this is about the
 * directory named, not a tree walk from above it: a project root with a dotenv is not it (ripgrep skips dotfiles).
 */
export function dirHoldsVisibleSecret(word: string, home: string = homedir(), cwd: string = process.cwd()): boolean {
  if (!word || word.length > 4096) return false;
  try {
    const abs = expandDirWord(word, home, cwd);
    const h = posix.resolve(home);
    const inside = homeDirs().some((d) => { const top = posix.join(h, d); return abs === top || abs.startsWith(`${top}/`); });
    return inside && statSync(abs).isDirectory() && walkHoldsSecret(abs);
  } catch { return false; }
}

const CRED_BASENAMES = ["credentials", "hosts.yml", "config.json", "config", ".netrc", "_netrc", ".git-credentials", ".npmrc", ".pypirc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credentials.db", "access_tokens.db", "application_default_credentials.json"];
const SECRET_BASENAMES_ALL = [".env", ".env.local", ".env.production", ".envrc", ".mcp.json", ".claude.json", "mcp.json", "credentials", "hosts.yml", "config.json", ".netrc", "_netrc", ".git-credentials", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "key.pem", "environ"];

/** Could a file-name filter (`grep --include=GLOB`, `rg -g GLOB`) let a secret-bearing file through? Case-insensitive, dots are plain characters (fnmatch without FNM_PERIOD, as grep and rg use). */
export function globAdmitsSecretName(glob: string): boolean {
  const last = canonSecretPath(glob.replace(/\u0001/g, "*").replace(/\u0002/g, "?").replace(/\u0003/g, "[")).split("/").pop() ?? "";
  if (!last) return true;
  for (const g of expandBraces(last)) {
    const re = segRe(g);
    if (!re || (CRED_ONLY !== null ? CRED_BASENAMES : SECRET_BASENAMES_ALL).some((n) => re.test(n))) return true;
  }
  return false;
}
