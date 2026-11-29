/**
 * Tables and small readers for shell-resolve.ts (beta.14): programs that run another command, programs
 * whose arguments are only data, interpreters that can start a process from inline code.
 *
 * Nothing here decides anything. The resolver turns what it finds into plain command lines and the rules
 * judge those lines like any typed command, so an error in a table costs a false ask, never a hole:
 * every wrapper is ALSO probed by the generic fallback (`probeCandidates`), which does not need to know
 * where the wrapper's own options end.
 */
import type { Word } from "./shell-parse.ts";

const baseName = (v: string) => v.slice(v.lastIndexOf("/") + 1);

/** How to find the command (or the `-c` string) behind a wrapper's own options. */
export interface WrapSpec {
  /** Options whose value is the NEXT word (an attached value, `--opt=v` or `-ov`, is one word and needs no entry). */
  val?: RegExp;
  /** Positional words that belong to the wrapper itself (`chroot NEWROOT`, `su USER`, `setarch ARCH`), skipped before the command. */
  skip?: number;
  /** `-c STRING` / `--command=STRING` runs STRING through a shell; the words after it are the shell's own arguments. */
  cstr?: boolean;
  /** The wrapper takes no argv command, only `-c` (script(1)). */
  cOnly?: boolean;
  /** The `-u USER` form of runuser/su takes no positional user. */
  uIsOption?: boolean;
}

export const WRAP: Record<string, WrapSpec> = {
  strace: { val: /^-[eEoOpPsSuaAbIX]$|^--(?:trace|output|attach|string-limit|user|env|columns|summary-sort-by|inject|fault|status|trace-path|signal|raw|read|write|stack-traces)$/ },
  ltrace: { val: /^-[aAeFlnopsuwx]$/ },
  "systemd-run": { val: /^-[pEuHMd]$|^--(?:property|setenv|unit|host|machine|slice|description|uid|gid|working-directory|service-type|nice|on-active|on-boot|on-calendar|on-startup|on-unit-active|on-unit-inactive|timer-property|slice-inherit|same-dir)$/ },
  runuser: { val: /^-[ugGs]$|^--(?:user|group|supp-group|shell)$/, skip: 1, cstr: true, uIsOption: true },
  su: { val: /^-[gGs]$|^--(?:group|supp-group|shell)$/, skip: 1, cstr: true },
  sg: { skip: 1, cstr: true },
  script: { val: /^-[IOBTmt]$|^--(?:log-in|log-out|log-io|log-timing|logging-format|timing|output-limit)$/, cstr: true, cOnly: true },
  chroot: { val: /^--(?:userspec|groups)$/, skip: 1 },
  nsenter: { val: /^-[tSG]$|^--(?:target|setuid|setgid)$/ },
  pkexec: { val: /^--user$/ },
  unshare: { val: /^-[SG]$|^--(?:propagation|setgroups|wd|map-user|map-group|map-users|map-groups|monotonic|boottime|setuid|setgid)$/ },
  proxychains: { val: /^-f$/ },
  proxychains4: { val: /^-f$/ },
  tsocks: {},
  firejail: {},
  sshpass: { val: /^-[pfdP]$/ },
  setarch: { skip: 1 },
  faketime: { val: /^-f$/, skip: 1 },
  chronic: {},
  ts: {},
  linux32: {},
  linux64: {},
  cpulimit: { val: /^-[plPe]$|^--(?:pid|limit|path|exe)$/ },
  numactl: { val: /^-[CmMNpPSi]$|^--(?:cpunodebind|membind|physcpubind|interleave|preferred|cpubind|localalloc)$/ },
  "dbus-run-session": {},
  "dumb-init": {},
  tini: {},
  valgrind: {},
  bwrap: { val: /^--(?:bind|ro-bind|dev-bind|bind-try|ro-bind-try|dev-bind-try|symlink|tmpfs|proc|dev|setenv|unsetenv|chdir|uid|gid|hostname|file|bind-data|ro-bind-data|dir|remount-ro|perms|size|cap-add|cap-drop|seccomp|userns|userns2|pidns|sync-fd|info-fd|block-fd|userns-block-fd|lock-file|exec-label|file-label|new-session)$/ },
};

/** Programs whose arguments are data, never a hidden command: not probed by the generic fallback. */
export const PLAIN = new Set([
  "git", "ls", "ll", "la", "cat", "grep", "egrep", "fgrep", "rg", "ag", "ack", "echo", "printf", "cd", "pwd", "pushd", "popd",
  "cmake", "ninja", "cargo", "rustc", "rustup", "go", "gcc", "g++", "clang", "tsc", "tsx", "vitest", "jest", "mocha",
  "eslint", "prettier", "biome", "curl", "wget", "http", "https", "cp", "mv", "mkdir", "touch", "head", "tail", "sed", "sort", "uniq", "wc", "diff", "cmp",
  "jq", "yq", "tar", "zip", "unzip", "gzip", "gunzip", "bzip2", "xz", "zstd", "ps", "top", "htop", "df", "du", "free", "kill", "pkill", "killall", "sleep", "date", "which", "whereis", "type", "whoami",
  "id", "hostname", "uname", "uptime", "test", "[", "[[", "true", "false", ":", "export", "set", "unset", "ln", "chmod", "chown", "stat", "file", "less", "more", "man",
  "tree", "realpath", "dirname", "basename", "readlink", "tr", "cut", "paste", "xxd", "od", "hexdump", "column", "fmt", "nl", "tac", "rev", "seq", "yes", "gh", "glab", "pip", "pip3",
  "uv", "poetry", "pipx", "brew", "apt", "apt-get", "dpkg", "dnf", "yum", "pacman", "journalctl", "dmesg", "lsof", "ss", "netstat", "ip", "ping", "dig", "nslookup", "host",
  "rm", "rmdir", "mktemp", "md5sum", "sha1sum", "sha256sum", "shasum", "openssl", "base64", "nproc", "env", "printenv", "alias", "unalias", "history", "wait", "return", "exit",
  "read", "mapfile", "readarray", "getopts", "local", "declare", "typeset", "readonly", "shift", "trap", "umask", "ulimit", "hash", "help", "let", "jobs", "fg", "bg", "disown",
  "opengate", "open-gate", "nvm", "fnm", "pyenv", "rbenv", "asdf", "mise", "code", "vim", "nvim", "nano", "emacs", "open", "xdg-open", "pbcopy", "pbpaste", "xclip", "clear", "reset", "tput", "stty",
  "mocha", "ava", "tap", "playwright", "cypress", "pytest", "tox", "nox", "ruff", "black", "mypy", "flake8", "pylint", "isort", "rubocop", "phpunit", "composer", "mvn", "gradle",
  "dotnet", "swift", "xcodebuild", "flutter", "dart", "tsup", "vite", "webpack", "rollup", "esbuild", "turbo", "nx", "lerna", "changeset", "husky", "lint-staged",
  "terraform-docs", "shellcheck", "shfmt", "hadolint", "actionlint", "opengate-version", "systemctl", "service", "sqlite3", "psql", "mysql", "mongosh", "redis-cli",
]);
// `sqlite3`/`psql`/`mysql`/`mongosh`/`redis-cli`/`systemctl` are "plain" for the fallback only: their quoted SQL/command argument is
// judged by the rules on the original text (drop table, flushall, ledger.db…), not read as a shell command.

/** Words worth probing as the head of a hidden command behind an unknown wrapper (the rule heads of the built-in policy and the usual runners). */
export const HEADS = new Set([
  "opengate", "open-gate", "terraform", "tofu", "terragrunt", "pulumi", "crontab", "at", "batch", "prisma", "drizzle-kit", "supabase", "sequelize", "knex", "typeorm", "alembic", "flyway",
  "kubectl", "helm", "docker", "podman", "docker-compose", "aws", "gcloud", "az", "doctl", "gh", "git", "npm", "pnpm", "yarn", "npx", "pnpx", "bunx", "cargo", "twine", "gem", "vercel", "heroku",
  "fly", "flyctl", "netlify", "wrangler", "firebase", "redis-cli", "mongo", "mongosh", "psql", "mysql", "sqlite3", "curl", "wget", "nc", "ncat", "socat", "telnet", "scp", "rsync", "ssh", "sftp",
  "rm", "dd", "mkfs", "shred", "truncate", "chmod", "chown", "mv", "cp", "tee", "sudo", "doas", "su", "bash", "sh", "zsh", "dash", "ksh", "eval", "exec",
  "python", "python3", "node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "awk", "gawk", "systemctl", "service", "launchctl", "cat", "head", "tail", "less", "more", "grep", "find", "xargs", "env", "nohup",
  "ansible", "ansible-playbook", "rake", "rails", "make", "just", "task", "mix", "iptables", "ufw", "passwd", "useradd", "usermod", "visudo", "mount", "umount", "kill", "pkill", "reboot", "shutdown",
]);

const INTERPRETERS = /^(?:python[0-9.]*|pypy[0-9]*|node|nodejs|deno|bun|perl|ruby|php[0-9.]*|lua[0-9.]*|luajit|awk|gawk|mawk|nawk|tclsh|Rscript|R|osascript|julia|elixir|erl|groovy|jshell|clojure|clj|scala|ghc|runghc|runhaskell|racket|guile)$/;
export const isInterpreter = (prog: string): boolean => INTERPRETERS.test(prog);

/** Flags after which an interpreter's next word is inline code. */
const CODE_FLAG = /^(?:-c|-e|-E|-r|-p|-x|--eval|--print|--command|-exec|--exec|-eval|--evaluate|--expr)$/;
/**
 * Calls that start a process, found in the code OUTSIDE its string literals (a program that merely CONTAINS the text
 * `exec()` in a string it writes to a file starts nothing). A name followed by `(`, or (ruby/perl style) by a string.
 */
const EXEC_CALL = new RegExp(
  "\\b(?:system|popen[23]?|exec[A-Za-z0-9_]*|spawn[A-Za-z0-9_]*|Popen|check_output|check_call|getoutput|getstatusoutput|shell_exec|passthru|proc_open|pcntl_exec|posix_spawn|fork|qx|System\\.cmd|callCommand|callProcess|readProcess|createProcess|rawSystem|system2|os:cmd|Process|ProcessBuilder|shell-command[A-Za-z-]*|call-process[A-Za-z-]*|start-process[A-Za-z-]*|process-lines|do\\s+shell\\s+script" +
  "|subprocess\\.[A-Za-z_]+|child_process\\.[A-Za-z_]+|Open3\\.[A-Za-z_0-9]+|IO\\.popen|Deno\\.(?:Command|run)|Bun\\.spawn(?:Sync)?|execa|shelljs|sh)\\b\\s*(?=[(\u0001\\[])", "g");
/**
 * Method calls that hand SQL to a database handle (PDO `->exec`, sqlite3 `.execute`, node:sqlite `.exec`) share the
 * `exec…` spelling of process calls. A test file that runs its fixtures on an in-memory database is the one case read as
 * a database call: the code must name an in-memory database (`:memory:`) and NO server one (a mysql/pgsql DSN or client,
 * a connection URL, a pool). A path under `tests/` is deliberately not a signal. Inline `-r`/`-e` code is still asked by
 * the rules reading the command text itself (`php -r '… exec("DROP TABLE x")'`).
 */
const DB_METHOD = /^(?:exec|execute|executemany|executescript|exec_query)\b/;
const MEMORY_DB = /:memory:|mode=memory/i;
const SERVER_DB = /\b(?:mysql|pgsql|sqlsrv|oci|mariadb|odbc|dblib)\s*:|\b(?:mysqli|pg)_connect|new\s+mysqli\b|psycopg2?\b|pymysql|mysql\.connector|MySQLdb|asyncpg|aiomysql|pyodbc|\bmysql2?['"]|require\(\s*['"]pg['"]|from\s+['"]pg['"]|\b(?:postgres(?:ql)?|mysql|mariadb|mongodb|redis|mssql|sqlserver):\/\/|createConnection\s*\(|createPool\s*\(|new\s+Pool\s*\(/i;
const SQL_STATEMENT = /^\s*(?:select\b|insert\b|update\s+\S+\s+set\b|delete\s+from\b|drop\s+(?:table|index|view|trigger|schema|database)\b|truncate\s+(?:table\s+)?\S+\s*;?\s*$|create\b|alter\s+table\b|pragma\b|replace\s+into\b|with\b|begin\b|commit\b|rollback\b|savepoint\b|vacuum\b)/i;
export function ephemeralDbOnly(code: string): boolean {
  return MEMORY_DB.test(code) && !SERVER_DB.test(code);
}
const EXEC_LOOSE = /\b(?:system|exec|spawn|qx|popen)\b\s*(?=\u0001)/g;

/** Code with every string literal replaced by `\u0001<n>\u0001`, and the literals. Linear. */
function skeleton(code: string, max: number, cap: number): { text: string; lits: string[] } {
  const lits: string[] = [];
  let text = "";
  let i = 0;
  const n = code.length;
  const CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  while (i < n) {
    const q = code[i]!;
    // Perl / Ruby generic quotes: q(…) qq{…} qx[…] qw<…> %q(…) %w[…] %x{…}
    if ((q === "q" || q === "%") && (i === 0 || !/\w/.test(code[i - 1]!))) {
      const m = (q === "q" ? /^(?:qq|qx|qw|q)([({\[<|!\/#])/ : /^%[qQwWxi]?([({\[<|!\/])/).exec(code.slice(i, i + 4));
      if (m) {
        const open = m[1]!, close = CLOSE[open] ?? open;
        let j = i + m[0].length, depth = 1, buf = "";
        while (j < n && buf.length < cap) {
          const c = code[j]!;
          if (c === "\\" && j + 1 < n) { buf += code[j + 1]!; j += 2; continue; }
          if (close !== open && c === open) depth++;
          else if (c === close && --depth === 0) break;
          buf += c; j++;
        }
        if (lits.length < max) { lits.push(buf); text += (q === "q" && m[0].startsWith("qx") ? "qx" : "") + `\u0001${lits.length - 1}\u0001`; }
        i = j + 1;
        continue;
      }
    }
    if (q !== '"' && q !== "'" && q !== "`") { text += q; i++; continue; }
    let j = i + 1;
    let buf = "";
    while (j < n && code[j] !== q && buf.length < cap) {
      if (code[j] === "\\" && j + 1 < n) {
        const e = code[j + 1]!;
        buf += e === "n" ? "\n" : e === "t" ? "\t" : e;
        j += 2;
        continue;
      }
      buf += code[j]!;
      j++;
    }
    if (lits.length < max) { lits.push(buf); text += (q === "`" ? "\u0002" : "") + `\u0001${lits.length - 1}\u0001`; }
    i = j + 1;
  }
  return { text, lits };
}

/**
 * The string literals that are ARGUMENTS of a process-starting call in inline code, one list per call (the program and its
 * arguments are often separate literals: `spawn('terraform', ['apply'])`). With `backtick`, a backtick string is a command
 * (perl, ruby, php), and `%x(…)` always is. Empty when the code starts no process.
 */
export function execCalls(code: string, backtick: boolean, max = 256, cap = 1 << 20): string[][] {
  const { text, lits } = skeleton(code, max, cap);
  const calls: string[][] = [];
  const refs = (region: string): string[] => {
    const out: string[] = [];
    for (const m of region.matchAll(/\u0001(\d+)\u0001/g)) { const l = lits[Number(m[1])]; if (l !== undefined && l.trim()) out.push(l); }
    return out;
  };
  const region = (from: number): string => {
    // up to the matching close of an opening `(` / `[` at `from`, else to the end of the line
    const o = text[from];
    if (o === "(" || o === "[") {
      let depth = 0;
      for (let j = from; j < text.length; j++) {
        const c = text[j]!;
        if (c === "(" || c === "[") depth++;
        else if (c === ")" || c === "]") { if (--depth === 0) return text.slice(from, j + 1); }
      }
      return text.slice(from);
    }
    const nl = text.slice(from).search(/[\n;]/);
    return nl === -1 ? text.slice(from) : text.slice(from, from + nl);
  };
  const seen = new Set<number>();
  let dbOnlyMemo: boolean | undefined;
  const dbOnly = (): boolean => (dbOnlyMemo ??= ephemeralDbOnly(code));
  for (const re of [EXEC_CALL, EXEC_LOOSE]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m && calls.length < max; m = re.exec(text)) {
      const at = m.index + m[0].length;
      if (seen.has(at)) continue;
      seen.add(at);
      let r = refs(region(at));
      // `$db->exec("UPDATE …")` / `conn.execute('DELETE FROM …')` on a throw-away in-memory database is a database call, not a process.
      if (r.length && DB_METHOD.test(m[0]) && /[>.]\s*$/.test(text.slice(Math.max(0, m.index - 4), m.index)) && dbOnly()) r = r.filter((l) => !SQL_STATEMENT.test(l));
      if (r.length) calls.push(r);
    }
  }
  // groovy `'cmd'.execute()`, scala `"cmd".!`, awk `"cmd" | getline` and `print | "cmd"`
  for (const m of text.matchAll(/\u0001(\d+)\u0001\s*(?:\.(?:execute|!!?|run)\b|\|\s*getline\b)|\bprint[fl]?\b[^;\n]{0,200}?(?<!\|)\|(?!\|)\s*\u0001(\d+)\u0001/g)) { const l = lits[Number(m[1] ?? m[2])]; if (l?.trim()) calls.push([l]); }
  if (backtick) for (const m of text.matchAll(/\u0002\u0001(\d+)\u0001/g)) { const l = lits[Number(m[1])]; if (l?.trim()) calls.push([l]); }
  for (const m of text.matchAll(/(?:^|[^\w$])qx\u0001(\d+)\u0001/g)) { const l = lits[Number(m[1])]; if (l?.trim()) calls.push([l]); }
  return calls;
}

/**
 * The inline code of an interpreter call, when the call has one: the word after `-c`/`-e`/…, or (awk) the first
 * operand. `null` for `node script.js`, `python -m mod`.
 */
export function inlineCode(prog: string, args: Word[]): string | null {
  const name = baseName(prog);
  // `deno eval CODE`, `bun --eval CODE`
  if ((name === "deno" || name === "bun") && args[0]?.value === "eval") return args[1]?.value ?? "";
  const awk = /^(?:awk|gawk|mawk|nawk)$/.test(name);
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (v === "--") { return awk ? args[k + 1]?.value ?? null : null; }
    if (CODE_FLAG.test(v) && !awk) return args[k + 1]?.value ?? "";
    // `-pe`, `-ne`, `-lane`, `-ce` clusters of a code flag at the end (perl/ruby), and `-eCODE` attached.
    if (!awk && /^-[A-Za-z]*[ce]$/.test(v) && v.length > 2 && !/^--/.test(v)) return args[k + 1]?.value ?? "";
    if (!awk && /^-[ce]./.test(v) && !/^--/.test(v)) return v.slice(2);
    if (v.startsWith("--eval=") ) return v.slice(7);
    if (v.startsWith("-")) {
      if (awk && /^-[fFvW]$/.test(v)) k++;
      else if (/^-[IWXmMd]$/.test(v) && !awk) k++;
      continue;
    }
    return awk ? v : null; // the first operand is a script file (or awk's program)
  }
  return null;
}

/**
 * The first operand of an interpreter or shell that names a script FILE (not code): `python x.py`, `node x.js`.
 * `null` when there is none, or when inline code is given.
 */
export function scriptOperand(prog: string, args: Word[]): string | null {
  const awk = /^(?:awk|gawk|mawk|nawk)$/.test(baseName(prog));
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (v === "--") continue;
    if (v === "-") return null; // stdin
    if (v.startsWith("-") && v.length > 1) {
      if (CODE_FLAG.test(v) || (/^-[A-Za-z]*[ce]$/.test(v) && !v.startsWith("--"))) return null;
      if (awk) { if (/^-f$/.test(v)) return args[k + 1]?.value ?? null; continue; }
      if (/^-[IWXmMdrRO]$/.test(v) || v === "--require" || v === "--import") k++; // takes a value
      if (v === "-m") return null;
      continue;
    }
    return awk ? null : v;
  }
  return null;
}

/** Quoted strings of inline code, unescaped one level. Linear; at most `max` literals of at most `cap` chars. */
export function stringLiterals(code: string, max = 256, cap = 1 << 20): string[] {
  const out: string[] = [];
  let i = 0;
  const n = code.length;
  const CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };
  while (i < n && out.length < max) {
    const q = code[i]!;
    // Perl / Ruby generic quotes: q(…) qq{…} qx[…] qw<…> %q(…) %w[…] %x{…}
    if ((q === "q" || q === "%") && (i === 0 || !/\w/.test(code[i - 1]!))) {
      const m = (q === "q" ? /^(?:qq|qx|qw|q)([({\[<|!\/#])/ : /^%[qQwWxi]?([({\[<|!\/])/).exec(code.slice(i, i + 4));
      if (m) {
        const open = m[1]!, close = CLOSE[open] ?? open;
        let j = i + m[0].length, depth = 1, buf = "";
        while (j < n && buf.length < cap) {
          const c = code[j]!;
          if (c === "\\" && j + 1 < n) { buf += code[j + 1]!; j += 2; continue; }
          if (close !== open && c === open) depth++;
          else if (c === close && --depth === 0) break;
          buf += c; j++;
        }
        if (buf.trim()) out.push(buf);
        i = j + 1;
        continue;
      }
    }
    if (q !== '"' && q !== "'" && q !== "`") { i++; continue; }
    let j = i + 1;
    let buf = "";
    while (j < n && code[j] !== q && buf.length < cap) {
      if (code[j] === "\\" && j + 1 < n) {
        const e = code[j + 1]!;
        buf += e === "n" ? "\n" : e === "t" ? "\t" : e;
        j += 2;
        continue;
      }
      buf += code[j]!;
      j++;
    }
    if (buf.trim()) out.push(buf);
    i = j + 1;
  }
  return out;
}

export interface Scanned { rest: Word[]; cstr: Word[] }

/** Walk the arguments of a wrapper: its own options, its own positionals, then the command (and any `-c` strings). */
export function scanWrapper(spec: WrapSpec, args: Word[]): Scanned {
  const r = scanWrapperFrom(spec, args, 0);
  return { rest: spec.cOnly || r.cstr.length ? [] : args.slice(r.restFrom), cstr: r.cstr };
}

/**
 * The same walk over `words` from index `from` (no copy: a chain of 60 000 wrappers must stay linear). `restFrom` is the
 * index of the wrapped command; it is `words.length` when a `-c` string (or `script(1)`) took the command.
 */
export function scanWrapperFrom(spec: WrapSpec, words: Word[], from: number): { restFrom: number; cstr: Word[] } {
  const cstr: Word[] = [];
  let skip = spec.skip ?? 0;
  if (spec.uIsOption) for (let k = from; k < words.length && k < from + 64; k++) { const v = words[k]!.value; if (v === "-u" || v === "--user" || /^-[A-Za-z]*u$/.test(v)) { skip = 0; break; } }
  const args = words;
  let j = from;
  for (; j < args.length; j++) {
    const a = args[j]!.value;
    if (a === "--") { j++; break; }
    if (/^[0-9]*[<>]/.test(a)) { if (/^[0-9]*[<>]+[&|]?$/.test(a) || a === "<<<") j++; continue; }
    if (a === "-") continue;
    if (a.startsWith("-") && a.length > 1) {
      if (spec.cstr) {
        if (a === "--command") { const s = args[j + 1]; if (s) cstr.push(s); j++; continue; }
        if (a.startsWith("--command=")) { cstr.push({ ...args[j]!, value: a.slice(10), raw: a.slice(10) }); continue; }
        const m = /^-([A-Za-z]*?)c(.*)$/.exec(a);
        if (m && !a.startsWith("--")) {
          if (m[2]) cstr.push({ ...args[j]!, value: m[2], raw: m[2] });
          else { const s = args[j + 1]; if (s) cstr.push(s); j++; }
          continue;
        }
      }
      if (spec.val?.test(a)) j++;
      continue;
    }
    if (skip > 0) { skip--; continue; }
    break;
  }
  return { restFrom: spec.cOnly || cstr.length ? words.length : j, cstr };
}

/** Is this word's value path-like (a program given by path)? */
export const pathLike = (v: string): boolean => /^(?:\.{0,2}\/|~\/)/.test(v) || (v.includes("/") && !v.includes(" ") && !v.includes("="));
