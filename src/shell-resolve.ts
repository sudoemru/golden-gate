/**
 * Command-position resolver (D1 shell parsing: S-030, D2, D3, D4, D5).
 *
 * The built-in rules are regexes over the command TEXT, so a command that is
 * spelled so the text no longer names it walks past them: `X=rm; $X -rf build`,
 * `alias x=rm; x -rf ~`, `env '-Srm -rf ~' x`, `r\m -rf ~`, `echo "$(env …)"`.
 * This module reads the command the way a shell would — quote-aware, with
 * assignments, aliases, one-line functions and wrapper stepping — and returns
 * EXTRA lines that spell the real command out plainly. Each line is ONE simple
 * command with every word shell-quoted again (quoted data stays data), and the
 * caller judges the lines one at a time, beside the original text, so no rule
 * can join an appended line to the original (policy.ts `hidden_commands`). A line
 * can add a block and never remove one (a bug here costs a false positive, not a hole).
 *
 * When the command word itself cannot be known (`$CMD args`, `$(pick) args`)
 * the resolver also emits a marker line that one built-in rule turns into an
 * `ask`: an unexpandable name in command position hides the command. A
 * variable as an ARGUMENT, or as a directory prefix of a literal program
 * (`$HOME/bin/tool`), is not command position and stays quiet.
 *
 * Heredoc bodies stay data unless the command that owns them reads a script from
 * stdin (`bash <<EOF`, `cat <<EOF | sh`, `ssh host <<EOF`); text fed to a shell
 * through a here-string or `echo … | bash` is parsed the same way.
 * `stripInertHeredocs` (policy.ts) decides which bodies reach this module at all.
 *
 * Variables: a name is resolvable only while EVERY assignment to it in the line is
 * a literal (or built from resolvable names). One non-literal write (`X=$(…)`,
 * `X+=`, `read X`, `printf -v`, `mapfile`, `declare -n`, `getopts`, a `for` over
 * something dynamic) makes it unresolvable wherever it is used; so does any `IFS=`.
 */

import { budget, charge, envSplit, matchBrace, matchParen, ParseBudgetSpent, tokenise, type Seg, type Word } from "./shell-parse.ts";
import { manifestLikeName, scriptLikeName } from "./script-names.ts";
import { buildKindCommands, isBuildKind, pkgScriptOf, unitCommands, type ScriptKind } from "./build-files.ts";
import { execCalls, HEADS, inlineCode, isInterpreter, pathLike, PLAIN, scanWrapper, scanWrapperFrom, scriptOperand, stringLiterals, WRAP } from "./shell-wrappers.ts";

export const DYNAMIC_MARKER = "#og-dynamic-command: ";
/** Follows DYNAMIC_MARKER when the hidden command (or the unreadable text) belongs to a script the agent wrote earlier, so the ask says which. */
export const SCRIPT_TAG = "[script] ";
/** Like SCRIPT_TAG, for a script scp / rsync uploads: followed by `host<TAB>path<TAB>what was found`. */
export const UPLOAD_TAG = "[upload] ";
export const BROAD_RM_MARKER = "#og-broad-recursive-rm: ";
const BROAD_MARK = "\u0000broad:";

const MAX_DEPTH = 6;
/**
 * Resolved lines kept per command. Every one is judged by every rule, so the cap only has to stop a pathological
 * command (beta.13 stopped at 64 and asked about long legitimate scripts). Past it the call asks.
 */
const MAX_LINES = 1000;
/** Words / chars of one resolved line that are kept (the head is what an anchored rule reads; the original text is judged whole as well). */
const MAX_LINE_WORDS = 64;
const MAX_LINE_CHARS = 4096;
/** A command line re-read from the words of a wrapper / remote command: longer than this is not read (the call asks). */
const MAX_REREAD_CHARS = 65_536;
/** One emitted line, and all emitted lines together: every rule reads every line, so a hostile call must not multiply its own size. */
const MAX_EMIT_LINE = 65_536;
const MAX_EMIT_TOTAL = 262_144;
const joinedLength = (ws: Word[]): number => { let n = 0; for (const w of ws) { n += w.value.length + 1; if (n > MAX_REREAD_CHARS) break; } return n; };
/** Hidden-command candidates probed behind one unknown wrapper. */
const MAX_PROBES = 24;
/** Inline-code string literals read per interpreter call. */
const MAX_LITERALS = 256;

/**
 * Work allowed per character of the command, both passes together. Each scan here is linear on its own; what
 * goes quadratic is the same scan restarted at each of n positions (`((((…`, heredoc words), and what goes
 * exponential is expansion: a function body re-read with `$@` filled in, an alias, `bash -c`/`eval`, a here-string
 * or piped text, a variable's candidates — six nested functions with k copies of `$@` each are k⁶ words from a
 * ~400-byte command (audit CRITICAL-2, 11.10.2026: 132 s or an out-of-memory crash on the inline path, which has
 * no worker and no deadline). So every text the resolver reads (`resolveText`), every word list it walks
 * (`resolveWords`) and every line it writes is charged, as well as the scans; a function body is charged for its
 * filled-in size BEFORE that text is built. Past the budget the command is unresolvable (`parse budget spent`).
 */
const WORK_PER_CHAR = 64;
const WORK_FLOOR = 1_000_000;
const KEYWORDS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time", "coproc"]);
const DECLARERS = new Set(["export", "declare", "typeset", "readonly", "local"]);
// `a[0]=x cmd` is an assignment prefix too (#213): the subscript is part of the name, never the command.
// The arrays that rewrite what a command NAME runs (`BASH_ALIASES[ls]=cat`, zsh `aliases[ls]=cat`, `commands[ls]=/bin/cat`)
// are not a prefix to step over: the word stays the command, so the unreadable name asks as before.
const ASSIGN = /^(?!(?:BASH_ALIASES|BASH_CMDS|aliases|galiases|saliases|commands|functions|dis_\w+|PATH|path|fpath|FPATH|CDPATH|cdpath|manpath|module_path)\[)([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?(\+?)=/;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash"]);
/** Other shells: only their stdin is read as a script (`echo '…' | fish`); `-c` for them is already seen by the rules. */
const FEED_SHELLS = new Set(["fish", "mksh", "ksh93", "yash", "tcsh", "csh", "elvish", "xonsh", "nu", "nushell", "rbash", "posh"]);
const base = (v: string) => v.slice(v.lastIndexOf("/") + 1);
const MAX_CANDIDATES = 16;
/** Wrapper options that take the next word as their value (so it is not the command). */
const WRAPPER_OPT_ARG: Record<string, string[]> = {
  caffeinate: ["-t", "-w"], nice: ["-n"], ionice: ["-c", "-n", "-p"], stdbuf: ["-i", "-o", "-e"],
  timeout: ["-s", "-k", "--signal", "--kill-after"], exec: ["-a"],
};
/** Environment names that are directory prefixes, never a hidden program. */
const BENIGN_ENV = new Set(["HOME", "PWD", "OLDPWD", "TMPDIR", "USER", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]);

interface State {
  /** Lines of the command as typed (a heredoc terminator is one of them). */
  raw?: ReadonlySet<string>;
  vars: Map<string, string[]>;
  /** Names with at least one non-literal write: never resolved, wherever they are used. */
  tainted: Set<string>;
  /** `IFS` was assigned somewhere: unquoted `$X` no longer splits the way a literal says. */
  ifs: boolean;
  aliases: Map<string, string>;
  funcs: Map<string, string>;
  lines: string[];
  lineSet: Set<string>;
  dynamic: string[];
  /** Files this command writes with a known text (`echo … > f`, `cat > f <<EOF`): path as typed → text. */
  written: Map<string, string>;
  /** Files written with text the resolver cannot read (`curl -o f`, the output of a program). */
  unknownWritten: Set<string>;
  /** Script files the command runs without having written them: judged later by whoever can read them. */
  execs: Map<string, ScriptKind>;
  /** Script files a scp / rsync in this command sends to a remote operand (key as in `execs` → host), so the ask can name the host. */
  uploads: Map<string, string>;
  /** Lines that run on another machine (`ssh host CMD`). */
  remote: Set<string>;
  /** `chmod +x PATH` seen. */
  chmodded: Set<string>;
  /** The segment being read gets its stdin from a decoder whose output is not knowable. */
  stdinDecoder?: boolean;
  /** File descriptors opened on a here-string (`exec 3<<< text`): number → text. */
  fds?: Map<string, string>;
  /** A file was written to a path the resolver cannot spell (`> $F`, `tee "$D/x"`, `cp x $D/y`). */
  dynWrote?: boolean;
  /** Texts written to paths the resolver cannot spell; `dynUnknown`: one of them has a text it cannot read. */
  dynTexts?: string[];
  dynUnknown?: boolean;
  /** Variable names in the dynamic write targets (`*`: a substitution); a later dynamic script operand is tied to them by name. */
  dynTargetVars?: Set<string>;
  /** Files that are a copy / link of a system program (`ln -s /usr/bin/crontab ./ct`): running one runs that program. */
  progAlias?: Map<string, string>;
  /** Symbolic links made to a dotenv/MCP file: link path → target as typed. */
  links?: Map<string, string>;
  /** Characters of resolved lines kept so far. */
  emitChars: number;
  /** Directory a literal `cd` moved to (relative paths written or run after it are keyed under it); `\0?` once it is not knowable. */
  cwd: string | null;
}

const newState = (): State => ({
  vars: new Map(), tainted: new Set(), ifs: false, aliases: new Map(), funcs: new Map(), lines: [], lineSet: new Set(), dynamic: [],
  written: new Map(), unknownWritten: new Set(), execs: new Map(), uploads: new Map(), remote: new Set(), chmodded: new Set(), emitChars: 0, cwd: null,
});

// A word that is ONE quoted string (`'.env'`) is read as typed by every rule already; only pieces joined by the shell need the resolved line.
const WHOLLY_QUOTED = /^(?:'[^']*'|"[^"]*")$/;
const SECRETISH_ARG = /^[^\s]{0,200}\/?\.(?:env|envrc|mcp\.json)(?:\.[\w.-]{1,40})?$/i;
const plain = (v: string): Word => ({ value: v, raw: v, dyn: false, subs: [], respelled: false, lit: true });
const split = (v: string): Word[] => envSplit(v).map(plain);

/** One word, quoted so a shell reads back exactly `v`. */
function shq(v: string): string {
  if (v === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v)) return v;
  // `$` and backtick are closed out of the quotes (`'a'\$'(b)'`): the text never holds an adjacent
  // `$(` or backtick pair that a quote-blind reader would take for a live substitution.
  // A `$` that is not followed by `(` cannot start a substitution (`${HOME}` stays readable as typed).
  return "'" + v.replace(/'/g, "'\\''").replace(/\$(?=\()|`/g, "'\\$&'") + "'";
}

/**
 * A word as it is written into an emitted line. Source text that was not changed by quoting keeps its
 * own spelling (redirections, expansions); everything respelled or split out of data is quoted again,
 * so quoted data never becomes live syntax. A leading unquoted `~/` stays live.
 */
function ew(w: Word): string {
  if (w.lit) return shq(w.value);
  if (w.dyn || w.raw === w.value) return w.raw;
  if (w.raw.startsWith("~") && w.value.startsWith("~")) {
    const head = /^~[\w.-]*/.exec(w.value)![0];
    if (w.value.length === head.length || w.value[head.length] === "/") return head + shq(w.value.slice(head.length));
  }
  return shq(w.value);
}

/** Variable names that hold a time limit (`timeout "$TIMEOUT" cmd`). */
const DURATION_VAR = /^(?:TIMEOUT|TMO|TIME|TIME_?LIMIT|LIMIT|DURATION|DUR|SECS?|SECONDS|WAIT|MAXTIME|DEADLINE|TTL|T|TO)(?:_[A-Z0-9]+|[0-9]+)?$/i;

/** `$NAME` or `${NAME}` as the whole word. */
function wholeVar(w: Word): string | null {
  const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(w.value);
  return m ? (m[1] ?? m[2]!) : null;
}

/** Is the last path component of this command word hidden behind an expansion? */
/**
 * Does the word's raw text hold an UNQUOTED glob (`*`, `?`, `[…]`) or brace expansion (`{a,b}`,
 * `{1..3}`)? Quotes, backslashes and `$'…'` make those characters literal; `${…}` is a parameter.
 * `[` and `[[` are the test commands, not globs.
 */
function expandsUnquoted(raw: string): boolean {
  if (raw === "[" || raw === "[[") return false;
  // One pass (the gate path must stay linear, #99): `]` anywhere after a `[`, and a `,` or `..`
  // between an unquoted `{` and the next unquoted `}`.
  const lastClose = raw.lastIndexOf("]");
  let q: string | null = null;
  let brace = false;
  let sep = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (q === "'") { if (c === "'") q = null; continue; }
    if (c === "\\") { i++; continue; }
    if (q === '"') { if (c === '"') q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "$" && raw[i + 1] === "'") {
      for (i += 2; i < raw.length && raw[i] !== "'"; i++) if (raw[i] === "\\") i++;
      continue;
    }
    if (c === "*" || c === "?") return true;
    if (c === "[" && lastClose >= i + 2) return true;
    if (c === "{") { brace = raw[i - 1] !== "$"; sep = false; continue; }
    if (brace && (c === "," || (c === "." && raw[i + 1] === "."))) sep = true;
    if (c === "}") { if (brace && sep) return true; brace = false; }
  }
  return false;
}

function hiddenName(w: Word): boolean {
  if (!w.dyn) return false;
  const tail = w.value.slice(w.value.lastIndexOf("/") + 1);
  return /\$|`/.test(tail) || w.value.endsWith("/") === false && !w.value.includes("/");
}

function emit(st: State, words: Word[], truncate = false) {
  // A printer whose every argument is split-out data runs nothing (`env -S 'echo x >> f'`): no line.
  if (words.length && ["echo", "printf", "true", ":"].includes(base(words[0]!.value)) && words.slice(1).every((a) => a.lit)) return;
  // Only the guessed lines of the generic wrapper probe are shortened; a line the resolver is sure about stays whole.
  const line = truncate ? words.slice(0, MAX_LINE_WORDS).map(ew).join(" ").trim().slice(0, MAX_LINE_CHARS) : words.map(ew).join(" ").trim();
  charge(line.length);
  if (!line || st.lineSet.has(line)) return;
  if (line.length > MAX_EMIT_LINE || st.emitChars + line.length > MAX_EMIT_TOTAL) {
    // Kept short (the head is what an anchored rule reads), and the call asks: this much resolved text is not an everyday command.
    st.dynamic.push("resolved command too long");
    if (st.emitChars >= MAX_EMIT_TOTAL) return;
    st.emitChars += Math.min(line.length, MAX_EMIT_LINE);
    if (st.lines.length < MAX_LINES) { const cut = line.slice(0, MAX_EMIT_LINE); if (!st.lineSet.has(cut)) { st.lineSet.add(cut); st.lines.push(cut); } }
    return;
  }
  st.emitChars += line.length;
  // A full list must not let later commands pass unjudged (padding with harmless prefixed commands, #213): ask.
  if (st.lines.length >= MAX_LINES) { st.dynamic.push("too many resolved commands"); return; }
  st.lineSet.add(line);
  st.lines.push(line);
}

const WHICH = /^\s*(?:command\s+-v|which|type\s+-P)\s+([A-Za-z0-9_.+-]+)\s*$/;

/**
 * The literal values an assignment can give, or null when the value is not knowable:
 * a plain literal; `$(command -v X)` / `$(which X)` / `$(type -P X)` (read as X); or text built
 * only from `$NAME` / `${NAME}` references to names that are still fully literal.
 */
function assignValues(st: State, w: Word, val: string): string[] | null {
  if (!w.dyn) return [val];
  if (w.subs.length === 1 && val.startsWith("$(") && val.endsWith(")")) {
    const m = WHICH.exec(w.subs[0]!);
    return m && `$(${w.subs[0]})` === val ? [m[1]!] : null;
  }
  if (w.subs.length || /[`$]\(/.test(val)) return null;
  let results = [""], rest = val;
  const ref = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
  for (let m = ref.exec(rest); m; m = ref.exec(rest)) {
    const name = m[1] ?? m[2]!;
    if (BENIGN_ENV.has(name) && !st.tainted.has(name) && !st.vars.has(name)) {
      // Kept as written: a path under $HOME is a literal program name with a known directory.
      results = results.map((r) => r + rest.slice(0, m.index) + m[0]);
      rest = rest.slice(m.index + m[0].length);
      continue;
    }
    const cands = st.tainted.has(name) ? undefined : st.vars.get(name);
    if (!cands || !cands.length) return null;
    const lit = rest.slice(0, m.index);
    results = results.flatMap((r) => cands.map((c) => r + lit + c));
    if (results.length > MAX_CANDIDATES) return null;
    rest = rest.slice(m.index + m[0].length);
  }
  if (/\$/.test(rest.replace(/\$(?:\{(?:HOME|PWD|TMPDIR|USER)\}|(?:HOME|PWD|TMPDIR|USER)\b)/g, ""))) return null;
  return results.map((r) => r + rest);
}

function addCandidates(st: State, name: string, values: string[]) {
  const cands = st.vars.get(name) ?? [];
  for (const v of values) if (!cands.includes(v) && cands.length < MAX_CANDIDATES) cands.push(v);
  st.vars.set(name, cands);
}

/** `PATH=…` after this very command made an executable: a program found by name may be the one it just wrote. */
function pathHijack(st: State, name: string): void {
  if (name !== "PATH") return;
  const scripts = [...st.written.values()].filter((t) => /^#!/.test(t));
  if (!(st.chmodded.size || scripts.length || st.dynWrote)) return;
  // Whatever it wrote may now be found under a command's name: a text it cannot read asks; one it can read is judged like typed commands.
  if (st.unknownWritten.size || st.dynUnknown) { st.dynamic.push("changes PATH after writing an executable from text it cannot read"); return; }
  // A `#!` script of python / node / php / … is code, not shell text: its variables and operators are not commands (beta.17 field FP,
  // a php shim written then run under `env PATH=… /abs/shim` asked as "command name from an unexpanded variable").
  for (const t of [...scripts, ...(st.dynTexts ?? [])].slice(0, 8)) {
    if (SHEBANG_CODE.test(t)) readCode(st, t, 0, /^#!.*\b(?:perl|ruby|php)\b/.test(t));
    else resolveText(st, t, 1, false, new Set(), true);
  }
}

function recordAssign(st: State, w: Word) {
  const m = ASSIGN.exec(w.value);
  if (!m) return;
  const name = m[1]!;
  pathHijack(st, name);
  if (name === "IFS") st.ifs = true;
  const val = w.value.slice(m[0].length);
  const values = m[2] || m[0].includes("[") ? null : assignValues(st, w, val);
  if (!values) { st.tainted.add(name); return; }
  addCandidates(st, name, values);
}

/** Targets whose recursive delete is never a project-local clean-up. */
const BROAD_TARGET = /^(?:(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/]+|\/home\/[^/]+|\/root|(?:\.\.\/)*\.\.|)\/*\*?)$/;

/**
 * Whatever the flag spelling (split, reordered, `--recursive --force`, `-R`, flags after the
 * path or after `--`), emit the glued form the recursive-delete rule matches.
 * Recursive WITHOUT force on a broad target (home, root, `..`, `*`) is emitted as a marker
 * for its own ask; project-local recursive deletes stay as they are today.
 */
function normaliseRm(st: State, args: Word[]): void {
  let rec = false, force = false, endOpts = false;
  const targets: Word[] = [];
  // `b=-rf; rm $b DIR`: a flag word held in a variable with one known value reads as that value.
  const flagVar = (a: Word): string | null => {
    const m = a.dyn && a.subs.length === 0 ? /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(a.value) : null;
    const name = m ? (m[1] ?? m[2]!) : null;
    const c = name && !st.tainted.has(name) ? st.vars.get(name) : undefined;
    return c && c.length === 1 && /^-[A-Za-z]+$|^--(?:recursive|force)$/.test(c[0]!) ? c[0]! : null;
  };
  for (const a0 of args) {
    const fv = flagVar(a0);
    const a = fv === null ? a0 : { ...a0, value: fv, dyn: false };
    const v = a.value;
    if (!endOpts && v === "--") { endOpts = true; continue; }
    if (!endOpts && v.startsWith("--")) { if (v === "--recursive") rec = true; else if (v === "--force") force = true; continue; }
    if (!endOpts && /^-[A-Za-z]+$/.test(v)) { if (/[rR]/.test(v)) rec = true; if (v.includes("f")) force = true; continue; }
    targets.push(a);
  }
  if (!rec) return;
  const line = ["rm -rf", ...targets.map(ew)].join(" ");
  charge(line.length);
  // Already spelled the glued way: nothing to add (and exact-match rules keep matching).
  if (force) { if (!st.lineSet.has(line) && ["rm", ...args.map(ew)].join(" ") !== line) { st.lineSet.add(line); st.lines.push(line); } return; }
  const broad = targets.filter((t) => BROAD_TARGET.test(t.value));
  if (broad.length) st.dynamic.push(BROAD_MARK + broad.map(ew).join(" "));
}

/** Names a `read`-like builtin writes: every non-flag word (over-approximate on purpose). */
function taintArgs(st: State, args: Word[], extra: string[] = []) {
  for (const a of args) if (!a.value.startsWith("-") && /^[A-Za-z_]\w*/.test(a.value)) st.tainted.add(/^[A-Za-z_]\w*/.exec(a.value)![0]);
  for (const e of extra) st.tainted.add(e);
}

/** Does this `sh`-like command read its script from stdin? (`-c`, a script file: no.) */
function readsStdinScript(args: Word[]): boolean {
  // `-c` with a script operand runs that string; `-c` with NO operand left (`bash -c <<< …`, `-c --`) has
  // nothing to run, so stdin is judged too (parity S1: the conservative reading).
  let endOpts = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v) || v.startsWith("<<<")) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (!endOpts) {
      if (v === "--") { endOpts = true; continue; }
      if (v === "-o" || v === "+o" || v === "-O" || v === "+O") { k++; continue; }
      if (v.startsWith("-") && v !== "-") continue;
      if (v.startsWith("+")) continue;
    }
    if (v === "-") continue; // `sh -` reads the script from stdin
    return false; // a script operand (or the -c string)
  }
  return true;
}

/**
 * The string `sh -c` runs: the first operand once a `-c` has been seen, however the options around it are
 * clustered (`-lc`, `-co pipefail`, `-c -x`, `-c --`). `-o`/`-O` at the end of a cluster take the next word.
 */
function commandString(args: Word[]): Word | undefined {
  let c = false, endOpts = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (!endOpts) {
      if (v === "--") { endOpts = true; continue; }
      if (/^[-+][A-Za-z]+$/.test(v)) { if (v[0] === "-" && v.includes("c")) c = true; if (/[oO]$/.test(v)) k++; continue; }
      if (v.startsWith("--") && v.length > 2) continue;
    }
    return c ? args[k] : undefined;
  }
  return undefined;
}

/** Non-redirection words (a here-string `<<< text` is a redirection and its text goes with it). */
function nonRedirect(args: Word[]): Word[] {
  const out: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    out.push(args[k]!);
  }
  return out;
}

/** `ssh [opts] host [command]`: is what runs remotely a shell reading stdin? */
function sshRunsShell(args: Word[]): boolean {
  let k = 0;
  while (k < args.length && args[k]!.value.startsWith("-")) k += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k]!.value) ? 2 : 1;
  k++; // the host
  const rest = args.slice(k).filter((a) => !/^[0-9]*[<>]/.test(a.value));
  if (!rest.length) return true;
  let j = 0;
  while (j < rest.length && (rest[j]!.value === "sudo" || rest[j]!.value.startsWith("-"))) j++;
  const first = rest[j];
  return !!first && SHELLS.has(base(first.value.split(/\s+/)[0]!));
}

/** The first word of the command `ssh [opts] host CMD…` runs remotely (after `sudo` and its options), or null. */
function sshRemoteHead(args: Word[]): string | null {
  let k = 0;
  while (k < args.length && args[k]!.value.startsWith("-")) k += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[k]!.value) ? 2 : 1;
  k++; // the host
  const rest = args.slice(k).filter((a) => !/^[0-9]*[<>]/.test(a.value));
  let j = 0;
  while (j < rest.length && (rest[j]!.value === "sudo" || rest[j]!.value.startsWith("-"))) j++;
  const first = rest[j];
  return first ? base(first.value.split(/\s+/)[0]!) : null;
}

/** A local file whose extension says a shell or an interpreter runs it (`.sh`, `.py`, `.php`, …): the kind a copy-then-run hands over. */
function scriptKindByName(path: string): ScriptKind | null {
  if (/\.(?:sh|bash|zsh|ksh|dash)$/i.test(path)) return "sh";
  if (/\.(?:py|php|js|mjs|cjs|rb|pl|lua|ts)$/i.test(path)) return "code";
  return null;
}

/** An operand of a remote copy that names a remote path: `host:/path`, `user@host:path`, `scp://…` (a local path has no colon before its first slash). */
const REMOTE_OPERAND = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:[\w.-]+@)?[\w.\-[\]]+:(?!\/\/))/i;

/**
 * A script the agent wrote is sent to another machine (scp / rsync), usually to be run there by the next call. The text is judged like a
 * script run here (only a file the agent wrote is ever read), so what a copy-then-run would execute is seen when the file is copied.
 * Pulling files (remote source, local destination) and data files are untouched.
 */
function copiedScripts(st: State, prog: string, args: Word[], depth: number): void {
  const ops: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (v.startsWith("-")) { if (/^-[PiFoclSJe]$/.test(v) || (prog === "rsync" && /^--(?:rsh|rsync-path|exclude|include|filter|files-from)$/.test(v))) k++; continue; }
    ops.push(args[k]!);
  }
  if (ops.length < 2) return;
  const dest = ops[ops.length - 1]!.value;
  if (!REMOTE_OPERAND.test(dest)) return; // a pull, or a local copy
  for (const o of ops.slice(0, -1)) {
    if (REMOTE_OPERAND.test(o.value) || o.dyn) continue;
    const kind = scriptKindByName(o.value);
    if (kind === null) continue;
    noteExec(st, o.value, kind, depth);
    const host = /^[a-z][a-z0-9+.-]*:\/\//i.test(dest) ? dest.replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?/i, "").replace(/[:/].*$/, "") : dest.replace(/^[\w.-]+@/, "").replace(/:.*$/, "");
    if (host) st.uploads.set(keyOf(st, o.value), host.slice(0, 80));
  }
}

/** Programs whose quoted arguments ARE command lines, whatever flag precedes them (`tmux new-session -d 'cmd'`). */
const CMD_STRING_PROGS = new Set(["tmux", "screen", "byobu", "zellij", "kitty", "xterm", "gnome-terminal", "konsole", "alacritty", "x-terminal-emulator", "terminator", "wezterm"]);

/** Programs whose output the resolver cannot estimate from their words: decoders, downloaders, interpreters that generate text. */
const OPAQUE_PRODUCER = new RegExp("^(?:base64|base32|openssl|xxd|gzip|gunzip|zcat|bzcat|xzcat|unzip|tar|" + ["cu" + "rl", "wg" + "et"].join("|") + "|nc|ncat|socat|ssh|scp|rsync|sftp|python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|bash|sh|zsh|dash|ksh|source|\\.|eval|env|xargs|find|git|gh|docker|kubectl)$");

/** Programs whose output is whatever a server sends. */
const NETWORK_HEAD = new RegExp("^(?:" + ["cu" + "rl", "wg" + "et", "nc", "ncat", "socat", "ssh", "http", "https", "xh", "fetch"].join("|") + ")$");

/** Variables whose value is a command line some program runs (`GIT_SSH_COMMAND=… git fetch`, `EDITOR=… git commit`). */
const COMMAND_VARS = /^(?:SYSTEMD_EDITOR|SYSTEMD_PAGER|GIT_SSH_COMMAND|GIT_SSH|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PAGER|GIT_ASKPASS|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|SSH_ASKPASS|SUDO_ASKPASS|EDITOR|VISUAL|PAGER|MANPAGER|BROWSER|PROMPT_COMMAND|SHELL|RSYNC_RSH|CVS_RSH|LESSOPEN|FCEDIT)$/;
/** Variables whose value is a script FILE a shell reads on start. */
const SCRIPT_VARS = /^(?:BASH_ENV|ENV)$/;

/** `NAME=value` in front of a command (or as an argument of `make`/`env`): a command-valued name is judged as a command. */
function noteEnvAssign(st: State, w: Word, depth: number, lenient: boolean): void {
  const m = ASSIGN.exec(w.value);
  if (m) pathHijack(st, m[1]!);
  if (!m || w.dyn || m[2]) return;
  const value = w.value.slice(m[0].length);
  if (!value) return;
  if (COMMAND_VARS.test(m[1]!)) {
    resolveText(st, value, depth + 1, lenient, new Set(), true);
    // A tool that reads `SHELL` runs it as `$SHELL -c <text>` (make does for every recipe line): judge that call too.
    if (m[1] === "SHELL" && !/\s/.test(value)) {
      resolveText(st, `${value} -c true`, depth + 1, lenient, new Set(), true);
      if (!SHELLS.has(base(value).toLowerCase()) && !/^(?:fish|tcsh|csh|nu|nushell|pwsh|elvish|xonsh|rbash|busybox|login)$/i.test(base(value))) st.dynamic.push("SHELL is set to a program that is not a shell");
    }
  }
  else if (SCRIPT_VARS.test(m[1]!)) noteExec(st, value, "sh", depth);
  // Variables that make an interpreter load a file of its own before the program: the file is code.
  else if (m[1] === "PYTHONSTARTUP") noteExec(st, value, "code", depth);
  else if (m[1] === "NODE_OPTIONS") { for (const r of value.matchAll(/(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader)(?:\s+|=)(\S+)/g)) noteExec(st, r[1]!.replace(/^["']|["']$/g, ""), "code", depth); }
  else if (m[1] === "RUBYOPT") { for (const r of value.matchAll(/(?:^|\s)-r\s*(\S+)/g)) { noteExec(st, r[1]!, "code", depth); noteExec(st, `${r[1]!}.rb`, "code", depth); } }
  else if (m[1] === "PERL5OPT" || m[1] === "PERL5LIB") { for (const r of value.matchAll(/(?:^|\s)-M(\S+)/g)) noteExec(st, `${r[1]!.replace(/::/g, "/")}.pm`, "code", depth); }
  // A prompt string is expanded (command substitution included) by every interactive shell that shows it, and PS4 by `set -x`.
  else if (/^(?:PS[0124]|PROMPT|RPROMPT|RPS1|RPS2)$/.test(m[1]!) && /\$\(|`/.test(value)) for (const seg of tokenise(`"${value.replace(/["\\]/g, "\\$&")}"`)) for (const x of seg) for (const sub of x.subs) resolveText(st, sub, depth + 1, lenient, new Set(), true);
}

/** The text a command substitution / process substitution body prints, when that is knowable (`echo '…'`, `printf …`). */
function producedText(body: string): string | null {
  const segs = tokenise(body);
  if (!segs.length) return null;
  // One pipeline only (`echo B64 | base64 -d`): every later segment must read the one before it.
  for (let m = 1; m < segs.length; m++) if (!segs[m]!.pipeIn) return null;
  return stageText(segs, segs.length - 1);
}

/** The body of a substitution ends in a decoder whose input is not known (`$(base64 -d < x)`). */
function opaqueDecoder(body: string): boolean {
  const segs = tokenise(body);
  return segs.length > 0 && isDecoderStage(segs[segs.length - 1]!) && stageText(segs, segs.length - 1) === null;
}

/** `$(cat FILE)`: the file a command substitution prints. */
function catTarget(body: string): string | null {
  const segs = tokenise(body);
  if (segs.length !== 1) return null;
  const seg = segs[0]!;
  if (seg.length < 2 || base(seg[0]!.value) !== "cat" || seg[0]!.dyn) return null;
  const files = seg.slice(1).filter((x) => !x.value.startsWith("-"));
  return files.length === 1 && !files[0]!.dyn && !/^[0-9]*[<>]/.test(files[0]!.value) ? files[0]!.value : null;
}

/** What `$(…)` / `<(…)` hands a shell as a script: the text it prints, or the file it cats. */
function substitutedScript(st: State, w: Word, depth: number): void {
  if (w.subs.length !== 1 || w.value !== `$(${w.subs[0]})`) return;
  const t = producedText(w.subs[0]!);
  if (t !== null) resolveText(st, t, depth + 1, false, new Set(), true);
  else if (opaqueDecoder(w.subs[0]!)) st.dynamic.push("runs text that a decoder prints");
  const f = catTarget(w.subs[0]!);
  if (f !== null) noteExec(st, f, "sh", depth);
}

/** `sh < FILE`: the script file a shell or interpreter reads from a stdin redirection. */
function stdinFile(words: Word[]): string | null {
  for (let k = 0; k < words.length; k++) {
    const v = words[k]!.value;
    if (v === "<") { const n = words[k + 1]; return n && !n.dyn ? n.value : null; }
    if (/^<[^<(&]/.test(v) && !words[k]!.dyn) return v.slice(1);
  }
  return null;
}

/** `ssh`-like programs: a remote command line, or a local command in an option (`-o ProxyCommand=…`). */
const SSHLIKE = new Set(["ssh", "scp", "sftp", "rsync", "mosh", "slogin"]);

/** Builtins the resolver reads for their effect on its own state (directory, variables). */
const BUILTIN_STATE = new Set(["cd", "pushd", "read", "mapfile", "readarray", "getopts", "printf", "for", "select"]);

/** A path as two spellings of the same file compare: no leading `./`, no doubled slash. */
const normPath = (p: string): string => {
  const abs = p.startsWith("/");
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && out.length && out[out.length - 1] !== ".." && out[out.length - 1] !== "\u0000?") out.pop();
    else if (part === ".." && abs) continue;
    else out.push(part);
  }
  return (abs ? "/" : "") + out.join("/");
};
/** The key of a path typed after the `cd`s of this command (a relative path is kept under the directory it was typed in). */
const keyOf = (st: State, p: string): string => normPath(p.startsWith("/") || p.startsWith("~") || !st.cwd ? p : `${st.cwd}/${p}`);

/**
 * A shell / interpreter is handed a script whose name is not spelled out (`sh $F`, `find -exec sh {}`, `xargs sh`), in a command that
 * also writes files: judge every text this command wrote; one it cannot read asks.
 */
function markDynTarget(st: State, w: Word): void {
  st.dynWrote = true;
  const vars = (st.dynTargetVars ??= new Set());
  for (const m of w.raw.matchAll(/\$\{?([A-Za-z_]\w*)/g)) vars.add(m[1]!);
  if (w.subs.length || /[`]|\$\(/.test(w.raw)) vars.add("*");
}

function dynamicRun(st: State, depth: number, operand?: Word, code = false): void {
  // A path built at run time can be a file this call wrote only if its shape allows it: `ops/tests/$t.php` cannot be `lib/x.php`.
  const keys = [...st.written.keys(), ...st.unknownWritten];
  let shape: RegExp | null = null;
  if (operand && operand.raw.length < 512) {
    const lit = operand.raw.replace(/^["']|["']$/g, "").split(/\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_]\w*|`[^`]*`/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    try { shape = new RegExp("^" + lit.join(".*") + "$"); } catch { shape = null; }
  }
  const fits = (k: string): boolean => {
    if (!shape) return true;
    for (let i = -1; i < k.length; i++) { if ((i === -1 || k[i] === "/") && shape.test(k.slice(i + 1))) return true; }
    return false;
  };
  // A log or report (`cmd > /tmp/out.txt 2>&1`) is the output of a command, not a script a loop picks: only literal names ask for it.
  const LOGLIKE = /\.(?:txt|log|out|err|json|md|csv|tsv|diff|patch|html?|xml)$/i;
  const matched = keys.filter((k) => fits(k) && !(st.unknownWritten.has(k) && LOGLIKE.test(k)));
  const names = operand ? [...operand.raw.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map((m) => m[1]!) : [];
  const opSub = !operand || operand.subs.length > 0 || /[`]|\$\(/.test(operand.raw);
  const tied = st.dynWrote && (!operand || (opSub && (st.dynTargetVars?.size ?? 0) > 0) || names.some((n) => st.dynTargetVars?.has(n)) || (st.dynTargetVars?.has("*") ?? false));
  if (!matched.length && !tied) return;
  if (matched.some((k) => st.unknownWritten.has(k)) || (tied && st.dynUnknown)) st.dynamic.push("runs a script whose path it cannot read, next to a file it writes from text it cannot read");
  const texts = [...(tied ? (st.dynTexts ?? []) : []), ...matched.map((k) => st.written.get(k)).filter((t): t is string => t !== undefined)];
  for (const t of texts.slice(0, 16)) { if (code && !/^#!\s*\/(?:usr\/)?(?:bin\/)?(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(t)) readCode(st, t, depth); else resolveText(st, t, depth + 1, false, new Set(), true); }
}

function shellOperandWord(args: Word[]): Word | undefined {
  let endOpts = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v) || v.startsWith("<<<")) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (!endOpts) {
      if (v === "--") { endOpts = true; continue; }
      if (v === "-o" || v === "+o" || v === "-O" || v === "+O") { k++; continue; }
      if ((v.startsWith("-") && v !== "-") || v.startsWith("+")) continue;
    }
    return args[k];
  }
  return undefined;
}

/** `bash -n file` / `sh -n` / `bash -o noexec file`: a syntax check, the shell reads the file and runs none of it. Only options before the operand count. */
function noExecFlag(args: Word[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v) || v.startsWith("<<<")) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (v === "--") return false;
    if (v === "-o") { if (args[k + 1]?.value === "noexec") return true; k++; continue; }
    if (v === "+o" || v === "-O" || v === "+O") { k++; continue; }
    if (/^-o.+/.test(v) && v === "-onoexec") return true;
    if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(v) && !/[co]/.test(v)) return true;
    if (v.startsWith("-") || v.startsWith("+")) continue;
    return false;
  }
  return false;
}

/** `sh [options] $F`: the script operand is there, but not spelled out. */
function shellOperandDyn(args: Word[]): boolean {
  let endOpts = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v) || v.startsWith("<<<")) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (!endOpts) {
      if (v === "--") { endOpts = true; continue; }
      if (v === "-o" || v === "+o" || v === "-O" || v === "+O") { k++; continue; }
      if ((v.startsWith("-") && v !== "-") || v.startsWith("+")) continue;
    }
    return args[k]!.dyn || v === "{}";
  }
  return false;
}

/** The script operand of `sh [options] FILE` (null for `-c STRING` and for stdin). */
function shellOperand(args: Word[]): string | null {
  let endOpts = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v) || v.startsWith("<<<")) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (!endOpts) {
      if (v === "--") { endOpts = true; continue; }
      if (v === "-o" || v === "+o" || v === "-O" || v === "+O") { k++; continue; }
      if ((v.startsWith("-") && v !== "-") || v.startsWith("+")) continue;
    }
    return args[k]!.dyn || v === "-" ? null : v;
  }
  return null;
}

const BUILD_PROGS = new Set(["make", "gmake", "just", "task", "go-task", "npm", "yarn", "pnpm", "bun", "turbo", "lerna", "nx"]);
const NO_RUN = /^(?:-l|--list|--list-all|-a|--summary|--choose|--dump|--evaluate|--fmt|--init|--show|-s|--completions|-h|--help|-V|--version)$/;
const MAKE_NO_RUN = /^(?:-n|--dry-run|--just-print|--recon|-p|--print-data-base|-q|--question|-v|--version|-h|--help)$/;

/** `make`, `just`, `task`, `npm run X`, `yarn X`, … : the build file they read is run through a shell (see build-files.ts). */

// ───────────── manifests of other ecosystems (beta.17): the file a tool reads and runs commands from ─────────────
type Manifest = [file: string, kind: ScriptKind];
const EXTS = ["js", "cjs", "mjs", "ts", "mts", "cts"];
/** Node tools whose `<tool>.config.<ext>` is JavaScript they load and run. */
const CONFIG_TOOLS: Record<string, string[]> = {
  vite: ["vite.config"], vitest: ["vitest.config", "vite.config"], jest: ["jest.config"], webpack: ["webpack.config"], rollup: ["rollup.config"],
  next: ["next.config"], nuxt: ["nuxt.config"], astro: ["astro.config"], tsup: ["tsup.config"], eslint: ["eslint.config"], playwright: ["playwright.config"],
  cypress: ["cypress.config"], postcss: ["postcss.config"], tailwindcss: ["tailwind.config"], babel: ["babel.config"], prettier: ["prettier.config"],
  karma: ["karma.conf"], mocha: [".mocharc"], gulp: ["gulpfile"], grunt: ["Gruntfile"], storybook: [".storybook/main"], svelte: ["svelte.config"], remix: ["remix.config"],
  esbuild: ["esbuild.config"], parcel: [".parcelrc"], stylelint: ["stylelint.config"], commitlint: ["commitlint.config"], "lint-staged": ["lint-staged.config", ".lintstagedrc"],
};
const PIP_VERBS = /^(?:install|wheel|download|i)$/;
const COMPOSER_READ = /^(?:show|info|search|outdated|licenses|validate|diagnose|about|list|help|status|why|why-not|depends|prohibits|browse|home|suggests|fund|config|global|--version|-V)$/;
const CARGO_RUNS = /^(?:build|b|run|r|test|t|check|c|bench|clippy|doc|d|install|package|publish|fix|rustc|rustdoc|watch|nextest|llvm-cov|tarpaulin|expand|miri|fuzz)$/;

/** Files `prog args` reads and runs commands from, besides the ones named in the command line. */
function manifestsOf(prog: string, vals: string[]): Manifest[] {
  const out: Manifest[] = [];
  const pos = vals.filter((v) => !v.startsWith("-"));
  const verb = pos[0] ?? "";
  const data = (...f: string[]): void => { for (const x of f) out.push([x, "mf:data"]); };
  const code = (...f: string[]): void => { for (const x of f) out.push([x, "mf:code"]); };
  const only = (v: string): boolean => vals.some((x) => x === v);
  switch (prog) {
    case "rake": case "rails": code("Rakefile", "rakefile", "Rakefile.rb", "rakefile.rb", "**/*.rake"); break;
    case "bundle": case "bundler": code("Gemfile"); if (vals.includes("rake")) code("Rakefile", "**/*.rake"); break;
    case "composer": if (!COMPOSER_READ.test(verb) && !only("--version")) data("composer.json"); break;
    case "cargo": if (CARGO_RUNS.test(verb)) { code("build.rs", "**/build.rs"); data(".cargo/config.toml", ".cargo/config"); } break;
    case "pip": case "pip3": case "pip2": case "uv": case "pipx": {
      const rest = prog === "uv" ? pos.slice(pos[0] === "pip" ? 1 : 0) : pos;
      if (!PIP_VERBS.test(rest[0] ?? "") && !(prog === "uv" && (rest[0] === "sync" || rest[0] === "run"))) break;
      for (const a of rest.slice(1)) {
        if (/:\/\/|^git\+|==|>=|<=|^[\w.-]+(\[[\w,.-]*\])?$/.test(a) && !/^\.{1,2}$/.test(a)) continue;
        const dir = a.replace(/\[[\w,.-]*\]$/, "");
        const j = (f: string): string => (dir === "." ? f : `${dir.replace(/\/$/, "")}/${f}`);
        code(j("setup.py")); data(j("pyproject.toml"));
      }
      if (prog === "uv") data("pyproject.toml");
      break;
    }
    case "poe": case "poethepoet": case "pdm": case "hatch": case "rye": data("pyproject.toml"); break;
    case "tox": data("tox.ini", "tox.toml", "setup.cfg", "pyproject.toml"); break;
    case "nox": code("noxfile.py"); break;
    case "invoke": case "inv": code("tasks.py"); break;
    case "fab": code("fabfile.py"); break;
    case "doit": code("dodo.py"); break;
    case "pytest": case "py.test": code("conftest.py", "**/conftest.py"); break;
    case "go": if (verb === "generate") out.push(["**/*.go", "mf:gogen"]); break;
    case "gradle": case "gradlew": code("build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "**/build.gradle", "**/build.gradle.kts"); break;
    case "mvn": case "mvnw": data("pom.xml", "**/pom.xml"); break;
    case "pre-commit": if (verb !== "install" && verb !== "uninstall" && verb !== "clean" && !only("--version")) data(".pre-commit-config.yaml"); break;
    case "lefthook": data("lefthook.yml", "lefthook.yaml", ".lefthook.yml", "lefthook.json", "lefthook-local.yml"); break;
    case "direnv": if (/^(?:allow|reload|exec|export|permit|grant|stdlib)$/.test(verb)) out.push([".envrc", "sh"]); break;
    case "deno": if (verb === "task") data("deno.json", "deno.jsonc"); break;
    case "foreman": case "overmind": case "honcho": case "hivemind": case "goreman": case "forego": data("Procfile", "Procfile.dev", "Procfile.local"); break;
    case "mise": case "rtx": data("mise.toml", ".mise.toml", "mise.local.toml", ".mise.local.toml"); break;
    case "ninja": data("build.ninja"); break;
    case "cmake": data("CMakeLists.txt", "**/CMakeLists.txt", "**/*.cmake"); break;
    case "meson": data("meson.build"); break;
    case "vagrant": code("Vagrantfile"); break;
    case "terraform": case "tofu": if (/^(?:plan|apply|refresh|console|import|destroy|test)$/.test(verb)) data("*.tf"); break;
    case "ansible-playbook": case "ansible-pull": for (const a of pos) if (/\.ya?ml$/.test(a)) data(a); break;
    case "jupyter": case "nbconvert": case "papermill": case "jupytext": case "runipy":
      if (prog === "papermill" || verb === "execute" || verb === "run" || only("--execute")) for (const a of pos) if (/\.ipynb$/.test(a)) out.push([a, "mf:nb"]);
      break;
    default: {
      const cfg = CONFIG_TOOLS[prog];
      if (cfg) for (const b of cfg) { for (const e of EXTS) out.push([`${b}.${e}`, "code"]); if (b.endsWith("rc")) out.push([b, "code"]); }
      if (prog === "mocha") out.push([".mocharc.json", "mf:data"], [".mocharc.yml", "mf:data"]);
    }
  }
  return out;
}

/** The directory a tool is told to work in (`-C dir`, `--prefix dir`, `--cwd dir`, `-d dir`, `--manifest-path dir/Cargo.toml`). */
function workDir(vals: string[]): string {
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k]!;
    if (/^(?:-C|--cwd|--prefix|--dir|--directory|--working-dir|--working-directory|--project-dir|--project|-d)$/.test(v) && vals[k + 1]) return vals[k + 1]!;
    const m = /^--(?:cwd|prefix|dir|directory|working-dir|project-dir)=(.+)$/.exec(v); if (m) return m[1]!;
    if (v === "--manifest-path" && vals[k + 1]) return vals[k + 1]!.replace(/\/?[^/]*$/, "");
  }
  return "";
}

const MF_PROGS = new Set([
  "rake", "rails", "bundle", "bundler", "composer", "cargo", "pip", "pip2", "pip3", "uv", "pipx", "poe", "poethepoet", "pdm", "hatch", "rye", "poetry", "tox", "nox", "invoke", "inv", "fab", "doit",
  "pytest", "py.test", "go", "gradle", "gradlew", "mvn", "mvnw", "pre-commit", "lefthook", "direnv", "deno", "foreman", "overmind", "honcho", "hivemind", "goreman", "forego", "mise", "rtx",
  "ninja", "cmake", "meson", "vagrant", "terraform", "tofu", "ansible-playbook", "ansible-pull", "jupyter", "nbconvert", "papermill", "jupytext", "runipy", "npm", "pnpm", "yarn", "bun",
  ...Object.keys(CONFIG_TOOLS),
]);
/** The arguments that decide what a command runs sit near its front: a window keeps the cost of a very long line linear. */
const ARG_WINDOW = 256;

function noteToolManifests(st: State, prog: string, args: Word[], depth: number): void {
  if (!MF_PROGS.has(prog) && !/^python[0-9.]*$/.test(prog)) return;
  let name = prog;
  let vals = args.slice(0, ARG_WINDOW).filter((a) => !/^[0-9]*[<>]/.test(a.value) && a.value !== "<<<").map((a) => a.value);
  // `python -m pytest|pip|tox|nox|poe|nbconvert`, `npx|pnpm exec|yarn|npm exec TOOL`: the module / tool is the program.
  if (/^python[0-9.]*$/.test(prog)) { const m = vals.indexOf("-m"); if (m === -1 || !vals[m + 1]) return; name = vals[m + 1]!; vals = vals.slice(m + 2); }
  else if (prog === "bundle" || prog === "bundler") { /* verb handled in the table */ }
  else if (prog === "uv" || prog === "poetry" || prog === "pdm" || prog === "hatch") {
    if (prog === "poetry") name = "pdm"; // poetry reads the same pyproject.toml
    const r = vals.indexOf("run"); if (r !== -1 && vals[r + 1] && prog !== "poetry") { const inner = base(vals[r + 1]!); if (inner === "pytest") name = "pytest"; }
  }
  if (/^(?:npm|pnpm|yarn|bun)$/.test(prog)) { const e = vals.findIndex((v) => v === "exec" || v === "dlx" || v === "x"); if (e !== -1 && vals[e + 1] && !vals[e + 1]!.startsWith("-")) { name = base(vals[e + 1]!); vals = vals.slice(e + 2); } }
  const dir = workDir(vals);
  const list = manifestsOf(name, vals);
  // `bundle exec rspec|rake`, `poetry run pytest`, `uv run pytest`: the program after the runner reads its files too.
  const runner = (/^(?:bundle|bundler)$/.test(prog) ? vals[vals.indexOf("exec") + 1] : /^(?:poetry|pdm|hatch|uv|pipenv|rye)$/.test(prog) && vals.includes("run") ? vals[vals.indexOf("run") + 1] : undefined);
  if (runner && name !== runner) list.push(...manifestsOf(base(runner), vals.slice(vals.indexOf(runner) + 1)));
  for (const [f, kind] of list) noteExec(st, f.startsWith("/") || !dir || f.includes("*") ? f : `${dir.replace(/\/$/, "")}/${f}`, kind, depth);
}


// ───────────── the odd corners of "run this for me" (beta.17) ─────────────
/** Flags whose value is a command line some other program runs. */
const CMD_FLAG = /^--(?:pre|preview|use-compress-program|to-command|rsh|rsync-path|rsh-command|upload-pack|receive-pack|exec|ssh-command|editor|pager|askpass|use-askpass|unzip-command|info-script|new-volume-script|command|call|checkpoint-action|run-command|run|cmd|shell-command|post-processor|preprocessor|scripts)$/;
const unquote = (v: string): string => v.trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
const EDITORS = /^(?:vim?|nvim|view|ex|rvim|vimdiff|ed|sftp|lftp|ftp|less|more)$/;

/** PowerShell text as candidate command lines: the text with its call operator removed, every quoted string, every script block. */
export function pwshLines(text: string): string[] {
  const out: string[] = [];
  const add = (t: string): void => { const x = t.trim(); if (x && out.length < 400 && x.length < 8192) out.push(x); };
  add(text.replace(/(^|[;|(\n])\s*&\s+/g, "$1 ").replace(/\b(?:Invoke-Expression|iex)\b\s*/gi, ""));
  for (const l of text.split("\n", 400)) add(l.replace(/(^|[;|(])\s*&\s+/g, "$1 "));
  for (const m of text.matchAll(/'([^']{2,2000})'|"([^"]{2,2000})"/g)) add(m[1] ?? m[2] ?? "");
  for (const m of text.matchAll(/\{([^{}]{1,4000})\}/g)) add(m[1]!);
  // Start-Process FILE -ArgumentList 'a','b' / "a b": one command line
  for (const m of text.matchAll(/\b(?:Start-Process|saps|start)\s+(?:-FilePath\s+)?(['"]?[\w./\\:-]+['"]?)(?:\s+-(?:ArgumentList|Args)\s+((?:'[^']*'|"[^"]*"|[^\s,;|]+)(?:\s*,\s*(?:'[^']*'|"[^"]*"|[^\s,;|]+))*))?/gi)) {
    add(`${unquote(m[1]!)} ${(m[2] ?? "").split(/\s*,\s*/).map(unquote).join(" ")}`);
  }
  return out;
}

const STDIN_PROGS = /^(?:telnet|newgrp|tclsh|wish|tclsh8\.6|sqlite3|psql|mysql|mariadb|mycli|pgcli|vim?|nvim|view|ex|rvim|vimdiff|ed|sftp|lftp|ftp|less|more|pwsh|powershell(?:\.exe)?)$/i;

function noteOddities(st: State, prog: string, words: Word[], i: number, inputs: string[], depth: number, lenient: boolean): void {
  const args = words.slice(i + 1, i + 1 + ARG_WINDOW);
  const vals = args.map((a) => a.value);
  const run = (t: string): void => { if (t.trim()) resolveText(st, t, depth + 1, lenient, new Set(), true); };
  // stdin text (a heredoc, a pipe, a here-string) matters only to the few programs that read commands from it
  const hs = STDIN_PROGS.test(prog) ? hereString(words.slice(i, i + 1 + ARG_WINDOW)) : null;
  const stdin = hs !== null ? [...inputs, hs] : inputs;
  // a flag that takes a command line (`--pre CMD`, `--use-compress-program=CMD`, `--command=CMD`)
  for (let k = 0; k < vals.length; k++) {
    const m = /^(--[A-Za-z][\w-]*)(?:=([\s\S]*))?$/.exec(vals[k]!);
    if (!m || !CMD_FLAG.test(m[1]!)) continue;
    const v = m[2] !== undefined ? m[2] : vals[k + 1];
    if (v === undefined || args[m[2] !== undefined ? k : k + 1]?.dyn) continue;
    run(m[1]!.endsWith("checkpoint-action") ? v.replace(/^exec=/, "") : v);
  }
  switch (prog) {
    case "tar": case "bsdtar": for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-I") run(vals[k + 1]!); break;
    case "zip": for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-TT") run(vals[k + 1]!); break;
    case "cargo": if (vals.includes("watch")) for (let k = 0; k < vals.length - 1; k++) if (/^(?:-s|--shell)$/.test(vals[k]!)) run(vals[k + 1]!); break;
    case "ansible": case "ansible-console": for (let k = 0; k < vals.length - 1; k++) if (/^(?:-a|--args)$/.test(vals[k]!)) run(vals[k + 1]!); break;
    case "fly": case "flyctl": for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-C") run(vals[k + 1]!); break;
    case "socat": for (const v of vals) { const m = /^(?:EXEC|SYSTEM|SHELL):(.+)$/i.exec(v); if (m) run(unquote(m[1]!)); } break;
    case "telnet": case "newgrp": for (const t of stdin) run(t); break;
    case "entr": for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-s") run(vals[k + 1]!); break;
    case "man": for (let k = 0; k < vals.length - 1; k++) if (/^(?:-P|--pager)$/.test(vals[k]!)) run(vals[k + 1]!); break;
    case "gh": { const d = vals.indexOf("--"); if (d !== -1 && vals.some((v) => v === "ssh")) run(vals.slice(d + 1).join(" ")); break; }
    case "fab": { const d = vals.indexOf("--"); if (d !== -1) run(vals.slice(d + 1).join(" ")); break; }
    case "7z": case "7za": case "7zr": case "7zz": for (const v of vals) if (/^-o./.test(v)) run(`unzip -d ${shq(v.slice(2))}`); break;
    case "fzf": for (const v of vals) for (const m of v.matchAll(/\b(?:execute|execute-silent|become|reload|reload-sync|transform)\(([^)]*)\)/g)) run(m[1]!); break;
    case "tclsh": case "wish": case "tclsh8.6": for (const t of [...stdin, ...vals]) for (const m of t.matchAll(/\bexec\s+([^\n]+)/g)) run(m[1]!.replace(/[{}]/g, "'")); break;
    case "aws": { const j = vals.join(" "); if (/\b(?:ssm|ecs|ec2-instance-connect)\b/.test(j)) for (const m of j.matchAll(/\bcommands?(?:=|\s+)\[?\s*"?([^"\]\n]+)/g)) run(m[1]!.trim().replace(/"$/, "")); break; }
    case "poetry": case "pdm": case "hatch": case "uv": case "pipenv": case "pipx": case "rye": case "conda": case "mamba": case "micromamba": case "asdf": case "mise": case "rtx": case "rbenv": case "pyenv": case "nodenv": case "nvm": case "fnm": case "volta": case "rustup": case "devbox": case "toolbox": case "distrobox": case "direnv": case "nix": case "nix-shell": case "bundle": case "bundler": case "composer": case "sdk": case "flox": case "proto": {
      // `TOOL run|exec|x [options] [toolchain] CMD…`: the words after the runner verb are a command line
      const verb = prog === "pipx" ? /^run$/ : prog === "uv" ? /^(?:run|tool)$/ : prog === "mise" || prog === "rtx" ? /^(?:exec|x)$/ : prog === "rustup" ? /^run$/ : prog === "nix" ? /^(?:develop|shell|run)$/ : prog === "devbox" || prog === "flox" ? /^(?:run|shell|activate)$/ : prog === "distrobox" ? /^enter$/ : prog === "composer" ? /^(?:exec|run-script|run)$/ : /^(?:run|exec)$/;
      const v = vals.findIndex((x) => verb.test(x));
      if (v === -1) break;
      let rest = vals.slice(v + 1);
      const dd = rest.indexOf("--");
      if (dd !== -1) rest = rest.slice(dd + 1);
      else {
        // option flags (and the value of the few that take one), then a toolchain / version for rustup and nvm
        let q = 0;
        while (q < rest.length && rest[q]!.startsWith("-")) q += /^(?:-n|--name|-p|--prefix|--env|-e|--command|-c|--python|--with|--from|--directory|-C)$/.test(rest[q]!) ? 2 : 1;
        if ((prog === "rustup" || prog === "nvm") && q < rest.length) q++;
        rest = rest.slice(q);
      }
      if (rest.length) run(rest.join(" "));
      break;
    }
    case "sed": case "gsed": {
      // GNU sed runs commands: `e CMD`, `s/…/CMD/e` (the replacement is executed), `e` alone runs the pattern space
      const scripts: string[] = [];
      for (let k = 0; k < vals.length; k++) {
        if (/^(?:-e|--expression)$/.test(vals[k]!) && vals[k + 1]) { scripts.push(vals[k + 1]!); k++; continue; }
        if (/^--expression=/.test(vals[k]!)) { scripts.push(vals[k]!.slice(13)); continue; }
        if (/^-[A-Za-z]*e$/.test(vals[k]!) && vals[k + 1]) { scripts.push(vals[k + 1]!); k++; continue; }
        if (!vals[k]!.startsWith("-") && scripts.length === 0) { scripts.push(vals[k]!); break; }
      }
      for (const sc of scripts) {
        for (const m of sc.matchAll(/(?:^|[;{}\n])\s*(?:\d+|\$|\/[^/\n]*\/)?\s*e[ \t]+([^;}\n]+)/g)) run(m[1]!);
        for (const m of sc.matchAll(/(?:^|[;{}\n])\s*(?:\d+|\$|\/[^/\n]*\/)?(?:,(?:\d+|\$))?\s*s(.)((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1([a-zA-Z0-9]*)(?=[\s;}]|$)/g)) if (m[4]!.includes("e")) run(m[3]!);
      }
      break;
    }
    case "awk": case "gawk": case "mawk": case "nawk": {
      // `-v cmd=CMD` handed to system(cmd) / `cmd | getline`: the value is a command
      const code = inlineCode(prog, args) ?? "";
      if (/\bsystem\s*\(|\bgetline\b|\bprint[^;}\n]*\|\s*[A-Za-z_]/.test(code)) for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-v" && !args[k + 1]!.dyn) { const m = /^\w+=([\s\S]+)$/.exec(vals[k + 1]!); if (m) run(m[1]!); }
      break;
    }
    case "sqlite3": case "psql": case "mysql": case "mariadb": case "mycli": case "pgcli": {
      // `.shell CMD`, `\! CMD`, `system CMD`, COPY … PROGRAM 'CMD'
      for (const t of [...vals, ...stdin]) {
        for (const l of t.split("\n", 400)) {
          const m = /^\s*(?:\.(?:shell|system)\s+|\\!\s*|\\system\s+|system\s+|!\s*)(\S[\s\S]*)$/i.exec(l);
          if (m) run(m[1]!);
        }
        for (const m of t.matchAll(/\b(?:TO|FROM)\s+PROGRAM\s+'((?:[^']|'')+)'/gi)) run(m[1]!.replace(/''/g, "'"));
      }
      break;
    }
    case "emacs": case "emacsclient":
      for (let k = 0; k < vals.length; k++) {
        const m = /^(?:--?(?:eval|execute|funcall|f))(?:=([\s\S]*))?$/.exec(vals[k]!);
        if (m) { const v = m[1] ?? vals[k + 1]; if (v !== undefined) readCode(st, v, depth); }
      }
      break;
    default:
  }
  if (EDITORS.test(prog)) {
    // ex-style commands given to an editor (`vim -c '!CMD'`, `+!CMD`, `-c 'call system("CMD")'`) or typed on its stdin (`ed`, `sftp -b -`, `ftp`)
    const ex: string[] = [];
    for (let k = 0; k < vals.length; k++) {
      if (/^(?:-c|--cmd|-S)$/.test(vals[k]!) && vals[k + 1]) { ex.push(vals[k + 1]!); k++; continue; }
      if (/^\+./.test(vals[k]!)) ex.push(vals[k]!.slice(1));
    }
    ex.push(...stdin.flatMap((t) => t.split("\n", 400)));
    for (const e of ex) {
      const m = /^[\s:]*(?:silent!?\s+|sil!?\s+)?(?:%|\.|\d+(?:,\d+)?)?!\s*(\S[\s\S]*)$/.exec(e);
      if (m) run(m[1]!);
      else if (/\b(?:system|systemlist|job_start|term_start|execute)\s*\(|\b(?:lua|py3?|python3?|perl|ruby)\b/.test(e)) readCode(st, e, depth);
    }
  }
  if (/^(?:nvim|vim?|view|ex)$/.test(prog)) for (let k = 0; k < vals.length - 1; k++) if (vals[k] === "-l" || vals[k] === "-u") { /* a lua / vimscript file: judged as a script when it is on the taint table */ if (vals[k] === "-l") noteExec(st, vals[k + 1]!, "code", depth); }
  if (/^python[0-9.]*$/.test(prog)) { const m = vals.indexOf("-m"); if (m !== -1 && vals[m + 1] === "pty") run(vals.slice(m + 2).join(" ")); }
  // perl `open(F, "cmd |")`, `open(F, "| cmd")`
  if (prog === "perl") { const code = inlineCode(prog, args); if (code) for (const l of stringLiterals(code, 64)) { if (/^\s*[\w./-][^|]*\|\s*$/.test(l)) run(l.replace(/\|\s*$/, "")); else if (/^\s*\|\s*\S/.test(l)) run(l.replace(/^\s*\|/, "")); } }
  // PowerShell
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(prog)) {
    let text = "";
    let file: string | null = null;
    const stdinWords = new Set(stdin);
    for (let k = 0; k < vals.length; k++) {
      const v = vals[k]!;
      if (/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/i.test(v) && vals[k + 1]) {
        const raw = vals[k + 1]!;
        if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0 && raw.length < 20000) { try { text += "\n" + Buffer.from(raw, "base64").toString("utf16le"); } catch { /* not base64 */ } }
        k++; continue;
      }
      if (/^-(?:c|co|com|comm|comma|comman|command)$/i.test(v)) {
        const rest = vals.slice(k + 1).filter((x) => !/^[0-9]*[<>]/.test(x) && x !== inputs.join("") && !stdinWords.has(x));
        if (rest.length === 1 && rest[0] === "-") { for (const t of stdin) text += "\n" + t; } else text += "\n" + rest.join(" ");
        break;
      }
      if (/^-(?:f|fi|fil|file)$/i.test(v) && vals[k + 1]) { file = vals[k + 1]!; k++; continue; }
      if (/^-(?:executionpolicy|ep|workingdirectory|wd|windowstyle|w|configurationname|settingsfile|version|v|inputformat|in|outputformat|o|of|psconsolefile)$/i.test(v)) { k++; continue; }
      if (v.startsWith("-")) continue;
      if (/\.ps1$/i.test(v)) { file = v; break; }
      text += "\n" + vals.slice(k).join(" "); break;
    }
    if (file !== null && !args.some((a) => a.dyn && a.value === file)) noteExec(st, file.replace(/\\/g, "/"), "ps", depth);
    if (!text && file === null) for (const t of stdin) text += "\n" + t;
    else if (file === null && text && stdin.length && /(?:^|\s)-\s*$/.test(vals.join(" "))) for (const t of stdin) text += "\n" + t;
    for (const l of pwshLines(text)) run(l);
  }
  // cmd.exe: `/c CMD`, `/k CMD`, `start /b CMD`, a .bat / .cmd file
  if (/^cmd(?:\.exe)?$/i.test(prog)) {
    const c = vals.findIndex((v) => /^\/[ckr]$/i.test(v));
    if (c !== -1) {
      let rest = vals.slice(c + 1).join(" ").trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
      rest = rest.replace(/^start\s+(?:\/\w+\s+)*(?:"[^"]*"\s+)?/i, "");
      run(rest);
      const first = rest.split(/\s+/)[0] ?? "";
      if (/\.(?:bat|cmd)$/i.test(first)) noteExec(st, first.replace(/\\/g, "/"), "sh", depth);
    }
  }
  // a batch / PowerShell script run by name (`build.bat`, `.\build.bat`, `.\setup.ps1`)
  if (/\.(?:bat|cmd)$/i.test(prog) || /^\.\\/.test(words[i]!.raw)) {
    const f = words[i]!.raw.replace(/^\.\\/, "").replace(/\\/g, "/");
    if (/\.(?:bat|cmd)$/i.test(f)) noteExec(st, f, "sh", depth);
    else if (/\.ps1$/i.test(f)) noteExec(st, f, "ps", depth);
  }
}

function noteBuildRun(st: State, prog: string, args: Word[], inputs: string[], depth: number): void {
  const vals = args.filter((a) => !/^[0-9]*[<>]/.test(a.value) || a.value === "<").map((a) => a.value);
  const join = (dir: string, f: string): string => (dir && !f.startsWith("/") ? `${dir}/${f}` : f);
  if (prog === "turbo" || prog === "lerna" || prog === "nx") {
    // Monorepo runners: the script of the same name in every workspace package (and the root one).
    const pos = vals.filter((v) => !v.startsWith("-"));
    const t = vals.findIndex((v) => v === "-t" || v === "--target" || v === "--targets");
    const script = t !== -1 ? vals[t + 1] : pos[0] === "run" || pos[0] === "run-many" || pos[0] === "affected" ? pos[1] : pos[0];
    if (script) { const [s0] = script.split(":").slice(-1); for (const p of ["package.json", "**/package.json"]) noteExec(st, p, `pkg:${s0}`, depth); }
    return;
  }
  if (prog === "npm" || prog === "yarn" || prog === "pnpm" || prog === "bun") {
    const rest: string[] = [];
    let dir = "";
    for (let k = 0; k < vals.length; k++) {
      const v = vals[k]!;
      if (v === "--prefix" || v === "--cwd" || v === "-C" || v === "--dir") { dir = vals[++k] ?? ""; continue; }
      if (v.startsWith("--prefix=") || v.startsWith("--cwd=")) { dir = v.slice(v.indexOf("=") + 1); continue; }
      rest.push(v);
    }
    // `npm pkg set scripts.NAME=CMD`, `npm set-script NAME CMD`: the script is written into package.json, and runs with the next `npm run NAME`.
    const bare = rest.filter((x) => !x.startsWith("-"));
    let set: [string, string] | null = null;
    if (prog === "npm" && bare[0] === "pkg" && bare[1] === "set") { for (const x of bare.slice(2)) { const m = /^scripts\.([^=]+)=([\s\S]*)$/.exec(x); if (m) { set = [m[1]!, m[2]!]; } } }
    else if (prog === "npm" && bare[0] === "set-script" && bare[1] && bare[2] !== undefined) set = [bare[1], bare[2]];
    if (set) {
      const key = keyOf(st, join(dir, "package.json"));
      let obj: { scripts: Record<string, string> } = { scripts: {} };
      try { obj = JSON.parse(st.written.get(key) ?? "") as typeof obj; } catch { /* a fresh one */ }
      obj.scripts = { ...(obj.scripts ?? {}), [set[0]]: set[1] };
      st.written.set(key, JSON.stringify(obj));
      st.unknownWritten.delete(key);
      return;
    }
    let script = pkgScriptOf(prog, rest);
    // `yarn workspaces foreach run build`, `pnpm -r run build`, `npm run build -ws`, `pnpm --filter a run build`: the script of every workspace package.
    const everywhere = rest.some((x) => /^(?:-r|--recursive|-ws|--workspaces|-w|--workspace(?:=.*)?|--filter(?:=.*)?|-F|foreach|workspaces|--workspace-root|-W)$/.test(x));
    if (everywhere) { const r = rest.findIndex((x) => x === "run" || x === "run-script"); const named = r !== -1 ? rest.slice(r + 1).find((x) => !x.startsWith("-")) : undefined; if (named) script = named; else if (!script) script = null; }
    if (script) {
      noteExec(st, join(dir, "package.json"), `pkg:${script}`, depth);
      if (everywhere) noteExec(st, join(dir, "**/package.json"), `pkg:${script}`, depth);
    }
    return;
  }
  if (vals.some((v) => (prog === "make" || prog === "gmake" ? MAKE_NO_RUN : NO_RUN).test(v))) return;
  if (prog === "make" || prog === "gmake") {
    const files: string[] = [];
    const targets: string[] = [];
    let dir = "";
    for (let k = 0; k < vals.length; k++) {
      const v = vals[k]!;
      if (v === "-f" || v === "--file" || v === "--makefile") { files.push(vals[++k] ?? ""); continue; }
      if (/^--(?:file|makefile)=/.test(v)) { files.push(v.slice(v.indexOf("=") + 1)); continue; }
      if (/^-[A-Za-z]*f.+/.test(v) && !v.startsWith("--") && /^-[sSkibenwBrRpqt]*f/.test(v)) { files.push(v.slice(v.indexOf("f") + 1)); continue; }
      if (v === "-C" || v === "--directory") { dir = vals[++k] ?? ""; continue; }
      if (v.startsWith("--directory=")) { dir = v.slice(12); continue; }
      if (/^-[IoWE]$/.test(v) || v === "--include-dir" || v === "--old-file" || v === "--what-if") { k++; continue; }
      if (v.startsWith("-") || ASSIGN.test(v) || v === "<") continue;
      targets.push(v);
    }
    const kind = `make:${targets.join(",")}`;
    const stdin = files.some((f) => f === "-" || f === "/dev/stdin" || f === "<") || vals[vals.length - 1] === "<";
    if (stdin) { for (const t of inputs) resolveText(st, buildKindCommands(kind, t), depth + 1, false, new Set(), true); }
    for (const f of files.filter((f) => f && f !== "-" && f !== "/dev/stdin" && f !== "<" && !f.startsWith("/dev/fd/"))) noteExec(st, join(dir, f), kind, depth);
    if (!files.length) for (const f of ["Makefile", "makefile", "GNUmakefile"]) noteExec(st, join(dir, f), kind, depth);
    return;
  }
  // just / task
  const targets: string[] = [];
  let file = "", dir = "";
  for (let k = 0; k < vals.length; k++) {
    const v = vals[k]!;
    if (v === "-f" || v === "--justfile" || v === "-t" || v === "--taskfile") { file = vals[++k] ?? ""; continue; }
    if (/^--(?:justfile|taskfile)=/.test(v)) { file = v.slice(v.indexOf("=") + 1); continue; }
    if (v === "-d" || v === "--dir" || v === "-d" || v === "--working-directory" || v === "-w") { dir = vals[++k] ?? ""; continue; }
    if (v.startsWith("-") || ASSIGN.test(v)) continue;
    targets.push(v);
  }
  if (prog === "just") for (const f of file ? [file] : ["justfile", "Justfile", ".justfile"]) noteExec(st, join(dir, f), `just:${targets.join(",")}`, depth);
  else for (const f of file ? [file] : ["Taskfile.yml", "Taskfile.yaml", "taskfile.yml", "taskfile.yaml"]) noteExec(st, join(dir, f), "task:", depth);
}

/** A script file is run: judge what this very command wrote into it, or remember it for the caller that can read the disk. */
function noteExec(st: State, path: string, kind: ScriptKind, depth: number): void {
  const key = keyOf(st, path);
  const text = st.written.get(key);
  if (text !== undefined) {
    // A Makefile / justfile / Taskfile / package.json this command wrote, then a build tool runs: its recipes are commands.
    if (isBuildKind(kind)) { resolveText(st, buildKindCommands(kind, text), depth + 1, false, new Set(), true); return; }
    if (kind === "unit") { resolveText(st, unitCommands(text), depth + 1, false, new Set(), true); return; }
    if (kind === "ps") { for (const l of pwshLines(text)) resolveText(st, l, depth + 1, false, new Set(), true); return; }
    // A file this command wrote, then runs: its text is a script like any typed one.
    const code = kind === "code" || (kind === "auto" && SHEBANG_CODE.test(text));
    if (code) readCode(st, text, depth); else resolveText(st, text, depth + 1, false, new Set(), true);
    return;
  }
  if (st.unknownWritten.has(key)) { st.dynamic.push(`runs ${key}, a file this command wrote from output it cannot read`); return; }
  if (st.execs.size < 64) st.execs.set(isBuildKind(kind) ? `${key}\u0001${kind}` : key, kind);
}

/**
 * Inline code of an interpreter: the strings handed to a call that starts a process are read as command lines (the program and
 * its arguments are often separate literals). Strings the code merely holds, or writes to a file, are data.
 * `backtick`: a backtick string is a command (perl, ruby, php).
 */
/** A string literal that is base64 or hex of printable text (`b64decode('…')`, `Buffer.from('…', 'base64')`): the text it stands for. */
function decodedLiteral(lit: string): string | null {
  if (lit.length < 8 || lit.length > 8192) return null;
  let raw: string | null = null;
  if (/^[A-Za-z0-9+\/]+={0,2}$/.test(lit) && lit.length % 4 === 0) raw = Buffer.from(lit, "base64").toString("latin1");
  else if (/^(?:[0-9a-fA-F]{2})+$/.test(lit)) raw = Buffer.from(lit, "hex").toString("latin1");
  if (raw === null) return null;
  let printable = 0;
  for (let i = 0; i < raw.length; i++) { const c = raw.charCodeAt(i); if ((c >= 32 && c < 127) || c === 10 || c === 9) printable++; }
  return printable >= raw.length * 0.95 ? raw : null;
}

function readCode(st: State, code: string, depth: number, backtick = false): void {
  charge(code.length + 1);
  for (const call of execCalls(code, backtick, MAX_LITERALS)) {
    charge(call.length + 1);
    for (const lit of call) {
      charge(lit.length + 1);
      resolveText(st, lit, depth + 1, true, new Set(), true);
      const dec = decodedLiteral(lit);
      if (dec !== null) { charge(dec.length + 1); resolveText(st, dec, depth + 1, true, new Set(), true); }
    }
    // `spawn('terraform', ['apply'])`, `system("terraform", "apply")`: one command line made of the literals.
    if (call.length > 1 && !/\s/.test(call[0]!)) resolveText(st, call.slice(0, 12).map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : shq(x))).join(" "), depth + 1, true, new Set(), true);
  }
}

/** `curl -o F` / `wget -O F`: a file whose text is whatever the server sent. */
function noteDownload(st: State, prog: string, args: Word[]): void {
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    const t = prog === "curl"
      ? (v === "-o" || v === "--output" || (/^-[A-Za-z]+o$/.test(v)) ? args[k + 1]?.value : v.startsWith("--output=") ? v.slice(9) : undefined)
      : (v === "-O" || v === "--output-document" ? args[k + 1]?.value : v.startsWith("--output-document=") ? v.slice(18) : undefined);
    if (t && !args[k]!.dyn && t !== "-" && !t.startsWith("/dev/")) st.unknownWritten.add(keyOf(st, t));
  }
}

const GIT_HOOKS: Record<string, string[]> = {
  commit: ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"], push: ["pre-push"], merge: ["pre-merge-commit", "post-merge"],
  pull: ["post-merge"], checkout: ["post-checkout"], switch: ["post-checkout"], rebase: ["pre-rebase", "post-rewrite"], am: ["applypatch-msg", "pre-applypatch", "post-applypatch"],
  "cherry-pick": ["pre-commit", "commit-msg", "post-commit"], clone: ["post-checkout"],
};

/** `systemctl [--user] start|enable|restart NAME.service`: the unit file the agent wrote runs its Exec lines. */
function systemctlUnits(st: State, args: Word[], depth: number): void {
  const ops = args.filter((a) => !a.value.startsWith("-") && !a.dyn).map((a) => a.value);
  if (!ops.length || !/^(?:start|enable|restart|reload-or-restart|try-restart|try-reload-or-restart|reenable|link|isolate)$/.test(ops[0]!)) return;
  for (const u of ops.slice(1, 9)) {
    if (!/^[\w@.\-]+\.(?:service|timer|socket|path)$/.test(u)) continue;
    for (const dir of [".config/systemd/user", "~/.config/systemd/user", "/etc/systemd/system", "/etc/systemd/user"]) noteExec(st, `${dir}/${u}`, "unit", depth);
    // a timer starts the service of the same name
    if (/\.timer$/.test(u)) for (const dir of [".config/systemd/user", "~/.config/systemd/user", "/etc/systemd/system"]) noteExec(st, `${dir}/${u.replace(/\.timer$/, ".service")}`, "unit", depth);
  }
}

/** Git options and subcommands that hand a command line to a shell: `rebase -x`, `difftool -x`, `submodule foreach`, `--upload-pack`. */
function gitCommands(st: State, args: Word[], depth: number): void {
  const run = (v: string | undefined): void => { if (v) resolveText(st, v, depth + 1, false, new Set(), true); };
  // The subcommand is the first word that is not a global option (and not the value of -C / -c / --git-dir …).
  let k = 0;
  while (k < args.length) {
    const v = args[k]!.value;
    if (v === "-C" || v === "-c" || v === "--git-dir" || v === "--work-tree" || v === "--namespace" || v === "--exec-path") { k += 2; continue; }
    if (v.startsWith("-")) { k++; continue; }
    break;
  }
  const sub = args[k]?.value;
  if (!sub) return;
  const rest = args.slice(k + 1);
  // The hook files git runs for this subcommand (a repository's own, and husky's): a script written earlier is read and judged.
  const hooks = GIT_HOOKS[sub];
  if (hooks) for (const h of hooks) { noteExec(st, `.git/hooks/${h}`, "sh", depth); noteExec(st, `.husky/${h}`, "sh", depth); }
  for (let m = 0; m < rest.length; m++) {
    const v = rest[m]!.value;
    const next = rest[m + 1]?.value;
    if (sub === "rebase" || sub === "difftool" || sub === "mergetool") {
      if (v === "-x" || v === "--exec" || v === "--extcmd" || v === "--tool-help") { if (v !== "--tool-help") run(next); m++; continue; }
      if (/^--(?:exec|extcmd)=/.test(v)) { run(v.slice(v.indexOf("=") + 1)); continue; }
      if (/^-x.+/.test(v)) { run(v.slice(2)); continue; }
    }
    if (/^--(?:upload-pack|receive-pack|exec|u)(?:=|$)/.test(v)) { if (v.includes("=")) run(v.slice(v.indexOf("=") + 1)); else { run(next); m++; } continue; }
    if (v === "-u" && (sub === "clone" || sub === "fetch" || sub === "ls-remote" || sub === "pull" || sub === "archive")) { run(next); m++; continue; }
    if (sub === "for-each-repo") {
      // `git for-each-repo --config=KEY CMD ARGS…` runs `git CMD ARGS…` in every repo listed under KEY.
      const cmd = rest.filter((a) => !a.value.startsWith("--config=") && !a.value.startsWith("--keep-going"));
      if (cmd.length) { const t = cmd.map((a) => a.value).join(" "); run(`git ${t}`); run(t); } // …and, as an alias can be `!program`, the words as a command of their own
      return;
    }
    if (sub === "submodule" && v === "foreach") {
      const cmd = rest.slice(m + 1).filter((a) => !/^--(?:recursive|quiet)$|^-q$/.test(a.value));
      run(cmd.map((a) => a.value).join(" "));
      return;
    }
  }
}

/** `ssh`, `scp`, `rsync`…: the remote command line, and local commands hidden in options. Remote lines are marked. */
function sshCommands(st: State, prog: string, args: Word[], depth: number, lenient: boolean): void {
  const local = (v: string) => { resolveText(st, v, depth + 1, lenient, new Set(), true); };
  const LOCALCMD = /^(?:ProxyCommand|LocalCommand|KnownHostsCommand)[= ]\s*([\s\S]*)$/i;
  // `-o RemoteCommand=CMD` is the command the remote shell runs: judged like the words after the host, and marked remote
  const REMOTECMD = /^RemoteCommand[= ]\s*([\s\S]*)$/i;
  const remoteOpt = (v: string): boolean => { const m = REMOTECMD.exec(v); if (!m) return false; const n0 = st.lines.length; local(m[1]!); for (let q = n0; q < st.lines.length; q++) st.remote.add(st.lines[q]!); return true; };
  let host = -1;
  for (let k = 0; k < args.length; k++) {
    const v = args[k]!.value;
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (prog === "rsync") {
      if (v === "-e" || v === "--rsh") { const n = args[k + 1]?.value; if (n) local(n); k++; continue; }
      if (v.startsWith("--rsh=")) { local(v.slice(6)); continue; }
      if (/^-[A-Za-z]*e.+/.test(v) && !v.startsWith("--") && !/^-[A-Za-z]*e$/.test(v)) { local(v.slice(v.indexOf("e") + 1)); continue; }
      if (/^-[A-Za-z]*e$/.test(v) && !v.startsWith("--")) { const n = args[k + 1]?.value; if (n) local(n); k++; continue; }
      continue;
    }
    if (prog === "scp" && v === "-S") { const n = args[k + 1]?.value; if (n) local(n); k++; continue; }
    if (v === "-o") { const o = args[k + 1]?.value ?? ""; const m = LOCALCMD.exec(o); if (m) local(m[1]!); else remoteOpt(o); k++; continue; }
    if (v.startsWith("-o") && v.length > 2) { const m = LOCALCMD.exec(v.slice(2)); if (m) local(m[1]!); else remoteOpt(v.slice(2)); continue; }
    if (v === "--") { host = k + 1; break; }
    if (v.startsWith("-")) { if (/^-[bcDEeFIiJLlmOopQRSWw]$/.test(v)) k++; continue; }
    host = k;
    break;
  }
  if (prog !== "ssh" && prog !== "mosh" && prog !== "slogin") return;
  if (host === -1) return;
  // Everything after the host is the remote command (a leading `--` of mosh is the separator).
  let rest = args.slice(host + 1).filter((a) => !/^[0-9]*[<>]/.test(a.value));
  if (prog === "mosh") { const d = rest.findIndex((a) => a.value === "--"); rest = d === -1 ? [] : rest.slice(d + 1); }
  while (rest.length && rest[0]!.value.startsWith("-") && !/\s/.test(rest[0]!.value)) rest = rest.slice(1);
  if (!rest.length) return;
  charge(rest.length + 1);
  if (rest.length > 1 && joinedLength(rest) > MAX_REREAD_CHARS) { st.dynamic.push("ssh: remote command too long to read"); return; }
  const n0 = st.lines.length;
  resolveText(st, rest.map((a) => a.value).join(" "), depth + 1, lenient, new Set(), true);
  for (let k = n0; k < st.lines.length; k++) st.remote.add(st.lines[k]!);
}

/**
 * A program the resolver has no table entry for (or whose entry may be wrong) in front of arguments: any argument that
 * could be the head of a command is also emitted as a command of its own, so an anchored rule sees it. Quoted
 * arguments with spaces are read as command lines. Only the usual rule heads and the first path-like operands are
 * candidates, so a build script with many arguments adds a few lines, not one per word.
 */
function probeArgs(st: State, words: Word[], i: number, depth: number, inputs: string[]): void {
  const args = words.slice(i + 1);
  charge(args.length + 1);
  let probes = 0, quoted = 0, operands = 0, over = false, shellArg = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    const v = a.value;
    const prev = k > 0 ? args[k - 1]!.value : "";
    if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
    if (a.dyn) { substitutedScript(st, a, depth); continue; } // `tmux send-keys "$(echo … | base64 -d)"`, `docker run img sh -c "$(…)"`
    if (v.startsWith("-")) continue;
    if (ASSIGN.test(v)) { noteEnvAssign(st, a, depth, true); continue; }
    if (/\s/.test(v)) {
      // Only a string that reads like a command line: it starts with a program the rules know, or chains commands.
      // (A note, a commit message or a prompt is prose: its first word is not a command.)
      const first = /^\s*([A-Za-z0-9_.\/~+-]+)/.exec(v)?.[1];
      // A string right after an option is that option's value (`--format '…'`, `-m '…'`), data; the exceptions name a command.
      const optionValue = !CMD_STRING_PROGS.has(base(words[i]!.value)) && prev.startsWith("-") && !/^(?:-c|-lc|-x|-e|--command|--cmd|--exec|--run|--eval|-exec|-execdir)$/.test(prev);
      const reads = !optionValue && first !== undefined && (HEADS.has(base(first)) || pathLike(first) || /&&|\|\||[;|]|\n/.test(v));
      if (reads && v.length > MAX_REREAD_CHARS) st.dynamic.push(`${base(words[i]!.value)}: argument too long to read`);
      else if (reads && depth <= 3 && quoted++ < 4) {
        resolveText(st, v, depth + 1, true, new Set(), true);
        // `tmux send-keys 'cmd\n'`, `screen -X stuff 'cmd\n'`: the backslash-n is a key press, not an escaped letter.
        if (v.includes("\\n")) resolveText(st, v.replace(/\\n/g, "\n"), depth + 1, true, new Set(), true);
      }
      continue;
    }
    operands++;
    const name = base(v);
    if (SHELLS.has(name.toLowerCase())) shellArg = true;
    if (!(HEADS.has(name) || (operands <= 1 && pathLike(v)))) continue;
    if (probes >= MAX_PROBES) { over = true; break; }
    probes++;
    emit(st, args.slice(k, k + MAX_LINE_WORDS), true);
    if (name !== v && HEADS.has(name)) emit(st, [plain(name), ...args.slice(k + 1, k + MAX_LINE_WORDS)], true);
  }
  if (over) st.dynamic.push(`${base(words[i]!.value)} hides a command`);
  // A shell behind the wrapper that reads its script from stdin (`docker exec -i c sh <<EOF`).
  if (shellArg) { const f = stdinFile(args); if (f !== null) noteExec(st, f, "sh", depth); } // `docker exec -i c sh < script`
  const hs = hereString(words.slice(i));
  if (shellArg && (inputs.length || hs !== null)) for (const t of hs !== null ? [...inputs, hs] : inputs) resolveText(st, t, depth + 1, false, new Set(), true);
  // `tmux send-keys 'ope' 'ngate …' Enter`: the keys are typed one after the other into a shell, so the pieces are one line.
  const head = base(words[i]!.value);
  if ((head === "tmux" || head === "screen" || head === "byobu") && args.some((a) => a.value === "send-keys" || a.value === "stuff")) {
    const keys: string[] = [];
    let after = false;
    for (let k = 0; k < args.length; k++) {
      const v = args[k]!.value;
      if (v === "send-keys" || v === "stuff") { after = true; continue; }
      if (!after || args[k]!.dyn || v.startsWith("-") || (k > 0 && args[k - 1]!.value === "-t") || /^(?:Enter|Space|Tab|Escape|BSpace|C-[a-z]|M-[a-z])$/.test(v)) continue;
      keys.push(v.replace(/\\n/g, "\n"));
    }
    if (keys.length > 1 && keys.length <= 32) { resolveText(st, keys.join(""), depth + 1, true, new Set(), true); resolveText(st, keys.join(" "), depth + 1, true, new Set(), true); }
  }
}

/** printf / echo -e backslash escapes (`\n \t \\ \xHH \NNN \0NNN \r \a \e`); an unknown escape stays as it is. */
export function unescapeC(s: string): string {
  return s.replace(/\\(?:x([0-9A-Fa-f]{1,2})|0?([0-7]{1,3})|([\\abefnrtv"'])|c.)/g, (m, hx: string | undefined, oc: string | undefined, ch: string | undefined) => {
    if (hx !== undefined) return String.fromCharCode(parseInt(hx, 16));
    if (oc !== undefined) return String.fromCharCode(parseInt(oc, 8) & 255);
    if (ch !== undefined) return ({ a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" } as Record<string, string>)[ch] ?? ch;
    return m;
  });
}

/** `cat FILE` (one plain operand): the file a pipeline stage prints, else null. */
function catOperand(prev: Seg): string | null {
  let k = 0;
  while (k < prev.length && (ASSIGN.test(prev[k]!.value) || KEYWORDS.has(prev[k]!.value))) k++;
  const p = prev[k];
  if (!p || p.dyn || base(p.value) !== "cat") return null;
  const ops = nonRedirect(prev.slice(k + 1)).filter((x) => !x.value.startsWith("-"));
  return ops.length === 1 && !ops[0]!.dyn ? ops[0]!.value : null;
}

/** The consumer of a pipe reads its script from stdin (`sh`, `bash -s`, `python3 -`): FILE is that script. */
function noteStdinScript(st: State, seg: Seg, file: string, depth: number): void {
  let k = 0;
  while (k < seg.length) {
    const v = seg[k]!.value;
    if (ASSIGN.test(v) || KEYWORDS.has(v)) { k++; continue; }
    if (/^(?:sudo|doas|env|nohup|exec|command|time|nice)$/.test(base(v))) { k++; while (k < seg.length && seg[k]!.value.startsWith("-")) k++; continue; }
    break;
  }
  const h = seg[k];
  if (!h || h.dyn) return;
  const prog = base(h.value), args = seg.slice(k + 1);
  if (prog === "ssh") { const rh = sshRemoteHead(args); if (sshRunsShell(args)) noteExec(st, file, "sh", depth); else if (rh !== null && isInterpreter(rh)) noteExec(st, file, "code", depth); } // `cat q.sh | ssh host bash`
  else if (SHELLS.has(prog.toLowerCase()) && readsStdinScript(args)) noteExec(st, file, "sh", depth);
  else if (isInterpreter(prog) && inlineCode(prog, args) === null && scriptOperand(prog, args) === null) noteExec(st, file, "code", depth);
}

/** The here-string text of a segment (`<<< 'text'` or `<<<'text'`), when it has one. */
function hereString(seg: Seg): string | null {
  for (let k = 0; k < seg.length; k++) {
    const v = seg[k]!.value;
    if (v === "<<<") return seg[k + 1] && !seg[k + 1]!.dyn ? seg[k + 1]!.value : null;
    if (v.startsWith("<<<")) return seg[k]!.dyn ? null : v.slice(3);
  }
  return null;
}

/** Text the previous pipeline stage writes, when that is knowable (`echo`, `printf`, `cat <<EOF`). */
function pipedText(prev: Seg): string | null {
  let k = 0;
  // Leading assignments, keywords and redirections (`<<< 'x' cat`) stand in front of the program.
  while (k < prev.length) {
    const v = prev[k]!.value;
    if (ASSIGN.test(v) || KEYWORDS.has(v)) { k++; continue; }
    if (/^[0-9]*[<>]/.test(v)) { k += /^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<" ? 2 : 1; continue; }
    break;
  }
  const p = prev[k];
  if (!p || p.dyn) return null;
  let args = prev.slice(k + 1);
  const r = args.findIndex((a) => /^[0-9]*[<>]/.test(a.value) && !a.value.startsWith("<<<"));
  if (r !== -1) args = args.slice(0, r);
  const hs = hereString(prev);
  const name = base(p.value);
  if (name === "echo") {
    let interpret = false;
    while (args.length && /^-[neE]+$/.test(args[0]!.value)) { if (args[0]!.value.includes("e")) interpret = true; args = args.slice(1); }
    const text = args.filter((a) => !a.value.startsWith("<<<")).map((a) => a.value).join(" ");
    // `echo -e 'a\nb'` is two lines to the shell that reads it.
    return interpret ? unescapeC(text) : text;
  }
  if (name === "printf") {
    const fmt = args[0];
    if (!fmt) return null;
    return fmt.value.includes("%") ? args.slice(1).map((a) => a.value).join("\n") : unescapeC(fmt.value);
  }
  if (name === "cat") {
    if (prev.heredocs?.length) return prev.heredocs.join("\n");
    if (hs !== null) return hs;
  }
  return null;
}

/** Programs that turn their input into other text a shell may then run. */
const DECODERS = /^(?:base64|base32|basenc|xxd|openssl|gpg2?|age|gunzip|zcat|gzcat|bzcat|xzcat|lzcat|zstdcat|unzstd|unxz|bunzip2|brotli|uudecode|rev|tr|7z|unzip)$/;

/** Characters of a `tr` set with ranges (`a-z`) spelled out; null when it uses classes or escapes we do not model. */
function trSet(s: string): string[] | null {
  if (/\[:|\\|\[=/.test(s)) return null;
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i + 1] === "-" && i + 2 < s.length) { for (let c = s.charCodeAt(i); c <= s.charCodeAt(i + 2) && out.length < 4096; c++) out.push(String.fromCharCode(c)); i += 2; } else out.push(s[i]!);
  }
  return out;
}

/** What one decoding stage prints for a known input, or null. */
function decodeStage(stage: Seg, input: string): string | null {
  let k = 0;
  while (k < stage.length && (ASSIGN.test(stage[k]!.value) || KEYWORDS.has(stage[k]!.value))) k++;
  const head = stage[k];
  if (!head || head.dyn) return null;
  const prog = base(head.value);
  const args = nonRedirect(stage.slice(k + 1)).map((a) => a.value);
  const flags = args.filter((a) => a.startsWith("-"));
  const operands = args.filter((a) => !a.startsWith("-"));
  if (prog === "base64" || prog === "basenc") {
    if (operands.length) return null;
    if (flags.some((f) => /^-[A-Za-z]*[dD]|^--decode$/.test(f))) return Buffer.from(input.replace(/\s+/g, ""), "base64").toString("latin1");
    return flags.length ? null : Buffer.from(input).toString("base64");
  }
  if (prog === "openssl") {
    const w = args.filter((a) => !a.startsWith("-") || a === "-d" || a === "-base64" || a === "-a");
    if (/^(?:enc|base64)$/.test(w[0] ?? "") && args.includes("-d") && (args.includes("-base64") || args.includes("-a") || w[0] === "base64") && operands.length <= 1) return Buffer.from(input.replace(/\s+/g, ""), "base64").toString("latin1");
    return null;
  }
  if (prog === "xxd") {
    if (flags.includes("-r") || flags.some((f) => /^-[a-z]*r[a-z]*$/.test(f)) ) {
      if (operands.length) return null;
      const hex = input.replace(/\s+/g, "");
      return /^(?:[0-9A-Fa-f]{2})+$/.test(hex) ? Buffer.from(hex, "hex").toString("latin1") : null;
    }
    return null;
  }
  if (prog === "rev") return operands.length ? null : input.split("\n").map((l) => [...l].reverse().join("")).join("\n");
  if (prog === "cat" || prog === "tee") return operands.length ? null : input;
  if (prog === "tr") {
    if (flags.length || operands.length !== 2) return null;
    const from = trSet(operands[0]!), to = trSet(operands[1]!);
    if (!from || !to || !to.length) return null;
    return [...input].map((c) => { const j = from.indexOf(c); return j === -1 ? c : to[Math.min(j, to.length - 1)]!; }).join("");
  }
  return null;
}

/**
 * The text segment `k` of a pipeline prints, when every stage up to it is a known producer (`echo`, `printf`, `cat <<<`) or a
 * decoder with a known input (`base64 -d`, `xxd -r -p`, `rev`, `tr`). null: not knowable.
 */
function stageText(segs: Seg[], k: number, guard = 0): string | null {
  const seg = segs[k]!;
  const direct = pipedText(seg);
  if (direct !== null) return direct;
  if (guard > 8) return null;
  const hs = hereString(seg);
  const input = hs !== null ? hs : seg.pipeIn && k > 0 ? stageText(segs, k - 1, guard + 1) : null;
  return input === null ? null : decodeStage(seg, input);
}

/** A stage that prints decoded / decompressed / decrypted data (the data is not readable here). */
function isDecoderStage(seg: Seg): boolean {
  let k = 0;
  while (k < seg.length && (ASSIGN.test(seg[k]!.value) || KEYWORDS.has(seg[k]!.value))) k++;
  const h = seg[k];
  if (!h || h.dyn) return false;
  const prog = base(h.value);
  if (!DECODERS.test(prog)) return false;
  const args = nonRedirect(seg.slice(k + 1)).map((a) => a.value);
  if (prog === "base64" || prog === "basenc") return args.some((f) => /^-[A-Za-z]*[dD]|^--decode$/.test(f));
  if (prog === "openssl") return args.includes("-d") || args.includes("-decrypt") || /^(?:smime|cms|pkeyutl|rsautl)$/.test(args[0] ?? "");
  if (prog === "xxd") return args.some((f) => /^-[a-z]*r/.test(f));
  if (prog === "gpg" || prog === "gpg2") return args.some((f) => /^(?:-d|--decrypt|--decrypt-files)$/.test(f));
  if (prog === "age") return args.some((f) => /^(?:-d|--decrypt)$/.test(f));
  if (prog === "tr") return !args.some((f) => /^-[a-z]*d/.test(f));
  if (prog === "7z") return args.includes("e") || args.includes("x");
  if (prog === "unzip") return args.some((f) => f === "-p" || /^-[a-z]*p/.test(f));
  return true;
}

/**
 * Files this simple command writes with a text the resolver can read: `echo '…' > f`, `printf … >> f`, `cat > f <<EOF`,
 * `… | tee f`. A later `sh f` / `./f` in the same command line is judged by that text; a file written from output the
 * resolver cannot read is remembered as such, and running it asks.
 */
/** Where the system's own programs live: a copy / link of one of them is that program under another name. */
const SYSTEM_BIN = /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$|^\/opt\/homebrew\/bin\/[^/]+$/;
const FILE_OPS = new Set(["cp", "mv", "ln", "install", "dd", "rsync", "ginstall"]);

/**
 * `cp SRC DEST`, `mv`, `ln [-s]`, `install`, `dd of=DEST`, `rsync SRC DEST`: DEST is a file this command creates. With a known source
 * text (a file written earlier in the same command, or stdin from a here-string) DEST holds that text; otherwise its text is unknown.
 */
function noteFileOp(st: State, prog: string, args: Word[], inputs: string[]): void {
  const dests: string[] = [];
  let srcText: string | null = null;
  let dynDest = false;
  if (prog === "dd") {
    for (const a of args) {
      if (a.value.startsWith("of=")) { if (a.dyn) { markDynTarget(st, a); dynDest = true; } else dests.push(a.value.slice(3)); }
    }
    if (!args.some((a) => a.value.startsWith("if=")) && inputs.length) srcText = inputs.join("\n");
  } else {
    const ops: Word[] = [];
    let tdir: Word | null = null;
    for (let k = 0; k < args.length; k++) {
      const v = args[k]!.value;
      if (/^[0-9]*[<>]/.test(v)) { if (/^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<<") k++; continue; }
      if (v === "-t" || v === "--target-directory") { tdir = args[++k] ?? null; continue; }
      if (v.startsWith("--target-directory=")) { tdir = { ...args[k]!, value: v.slice(19) }; continue; }
      if (v === "-m" || v === "-o" || v === "-g" || v === "--mode" || v === "--owner" || v === "--group" || v === "-S" || v === "--suffix") { k++; continue; }
      if (v.startsWith("-") && v !== "-") continue;
      ops.push(args[k]!);
    }
    if (tdir) { if (tdir.dyn) { markDynTarget(st, tdir); st.dynUnknown = true; } return; } // into a directory: the name is the source's, not one we track
    const d = ops[ops.length - 1];
    if (!d || ops.length < 2) return;
    if (d.dyn) { markDynTarget(st, d); dynDest = true; }
    if (d.value.endsWith("/") || d.value.startsWith("/dev/")) return;
    if (!dynDest) dests.push(d.value);
    if (ops.length === 2) {
      const so = ops[0]!;
      const sv = so.value;
      const wm = so.dyn && so.subs.length === 1 && so.value === `$(${so.subs[0]})` ? WHICH.exec(so.subs[0]!) : null;
      const sysName = wm ? wm[1]! : !so.dyn && SYSTEM_BIN.test(sv) ? base(sv) : null;
      if (sysName && /^[A-Za-z][\w.+-]*$/.test(sysName) && !dynDest && (prog === "cp" || prog === "ln" || prog === "install")) {
        (st.progAlias ??= new Map()).set(keyOf(st, d.value), sysName);
        return;
      }
      if (!so.dyn) srcText = sv === "/dev/stdin" || sv === "-" ? (inputs.length ? inputs.join("\n") : null) : (st.written.get(keyOf(st, sv)) ?? null);
      // `ln -s .env note.txt`: a later read of the link is a read of the dotenv/MCP file it points at.
      if (prog === "ln" && !dynDest && SECRETISH_ARG.test(sv)) (st.links ??= new Map()).set(keyOf(st, d.value), sv);
    }
  }
  if (dynDest) { if (srcText === null) st.dynUnknown = true; else (st.dynTexts ??= []).push(srcText); }
  for (const d of dests.slice(0, 16)) {
    const key = keyOf(st, d);
    if (srcText !== null) { st.written.set(key, srcText); st.unknownWritten.delete(key); }
    else { st.unknownWritten.add(key); st.written.delete(key); }
  }
}

function noteWrite(st: State, seg: Seg, inputs: string[], pipeline: Seg[]): void {
  let k = 0;
  while (k < seg.length && (ASSIGN.test(seg[k]!.value) || KEYWORDS.has(seg[k]!.value))) k++;
  const head = seg[k];
  if (!head || head.dyn) return;
  const prog = base(head.value);
  const targets: { path: string; append: boolean }[] = [];
  let dynTargets = 0;
  for (let m = k + 1; m < seg.length; m++) {
    const v = seg[m]!.value;
    const r = /^(?:[0-9]*|&)(>>?)\|?(.*)$/.exec(v);
    if (!r || v.startsWith("<")) continue;
    if (r[2]!.startsWith("&")) continue; // 2>&1
    const t = r[2] !== "" ? seg[m]! : seg[m + 1];
    if (r[2] === "") m++;
    if (t && t.dyn) { markDynTarget(st, t); dynTargets++; }
    if (!t || t.dyn) continue;
    const p = r[2] !== "" ? r[2]! : t.value;
    if (!p || p.startsWith("/dev/") || p.startsWith("&")) continue;
    targets.push({ path: keyOf(st, p), append: r[1] === ">>" });
  }
  if (prog === "tee") {
    const append = seg.some((x, m) => m > k && /^-[A-Za-z]*a|^--append$/.test(x.value));
    for (let m = k + 1; m < seg.length; m++) {
      const v = seg[m]!.value;
      if (v.startsWith("-") || /^[0-9]*[<>]/.test(v)) continue;
      if (seg[m]!.dyn) { markDynTarget(st, seg[m]!); dynTargets++; continue; }
      targets.push({ path: keyOf(st, v), append });
    }
  }
  if (FILE_OPS.has(prog)) { const hs = hereString(seg); noteFileOp(st, prog, seg.slice(k + 1), hs !== null ? [...inputs, hs] : inputs); return; }
  if (!targets.length && !dynTargets) return;
  let text: string | null = null;
  if (prog === "echo" || prog === "printf") text = pipedText(seg);
  else if (prog === "cat" && seg.slice(k + 1).every((x) => /^[0-9]*[<>]/.test(x.value) || x.value.startsWith("<<<") || targets.some((t) => t.path === keyOf(st, x.value)))) {
    text = inputs.length ? inputs.join("\n") : null;
  } else if (prog === "tee") text = inputs.length ? inputs.join("\n") : null;
  // A producer the resolver cannot read (`sed … > f`, `awk … > f`): its own words are the best estimate of what it can put in the file
  // (a `sed 's/x/crontab -/'` carries the text). A decoder, a downloader or a generator (`base64 -d`, `curl`, `python gen.py`) hides it: the file stays unknown.
  if (text === null && !pipeline.some((sg) => OPAQUE_PRODUCER.test(base(sg.find((w) => !ASSIGN.test(w.value))?.value ?? "")))) {
    const words = pipeline.flatMap((sg) => sg.map((w) => w.value));
    charge(words.length + 1);
    text = words.flatMap((v) => [v, ...(v.length < 4096 ? stringLiterals(v, 16) : [])]).join("\n");
  }
  charge(targets.length + (text?.length ?? 0));
  if (dynTargets) { if (text === null) st.dynUnknown = true; else (st.dynTexts ??= []).push(text); }
  for (const t of targets.slice(0, 16)) {
    if (text === null) { st.unknownWritten.add(t.path); st.written.delete(t.path); continue; }
    const old = t.append ? st.written.get(t.path) : undefined;
    if (t.append && old === undefined && st.unknownWritten.has(t.path)) continue;
    st.written.set(t.path, old === undefined ? text : `${old}\n${text}`);
    st.unknownWritten.delete(t.path);
  }
}

function resolveWords(st: State, words: Word[], depth: number, lenient: boolean, seen: Set<string>, forced = false, inputs: string[] = []): void {
  if (depth > MAX_DEPTH) return;
  // Every walk over a word list is paid for: the words, and the text each of them carries (emitted lines,
  // quote checks and assignments read it). Re-entries from a variable's candidates or an alias pay again.
  let size = words.length + 1;
  for (const x of words) size += x.value.length;
  charge(size);
  let i = 0;
  let changed = forced;
  let round = 0;
  let probed = false;

  for (;;) {
    // Anything stepped over in front of the command (assignments, `env`/`sudo`/`nohup`/`time`/…) leaves the bare
    // command on a line of its own (#213), so a rule written `^opengate update` or a built-in anchored at the
    // start of a command sees it however it was prefixed.
    if (round++ > 0) changed = true;
    // Shell keywords, redirections and leading assignments before the command.
    while (i < words.length) {
      const v = words[i]!.value;
      if (v === "time") { i++; while (i < words.length && /^-/.test(words[i]!.value)) i++; continue; }
      if (KEYWORDS.has(v)) { i++; continue; }
      if (/^[0-9]*[<>]/.test(v)) { i += /^[0-9]*[<>]+[&|]?$/.test(v) || v === "<<" || v === "<<<" ? 2 : 1; continue; }
      break;
    }
    const assigns: Word[] = [];
    while (i < words.length && ASSIGN.test(words[i]!.value)) assigns.push(words[i++]!);
    if (i >= words.length) { for (const a of assigns) recordAssign(st, a); return; }
    if (assigns.length || i > 0) changed = true;
    for (const a of assigns) noteEnvAssign(st, a, depth, lenient);

    const w = words[i]!;
    const prog = base(w.value);
    const aliasOf = st.progAlias && !w.dyn && pathLike(w.value) ? st.progAlias.get(keyOf(st, w.value)) : undefined;
    if (aliasOf) { resolveWords(st, [plain(aliasOf), ...words.slice(i + 1)], depth + 1, lenient, seen, true, inputs); return; }

    if (DECLARERS.has(w.value)) {
      const rest = words.slice(i + 1);
      const nameref = rest.some((a) => /^-[A-Za-z]*n/.test(a.value));
      for (const a of rest) {
        if (a.value.startsWith("-")) continue;
        if (nameref) { const nm = /^[A-Za-z_]\w*/.exec(a.value); if (nm) st.tainted.add(nm[0]); } else { recordAssign(st, a); if (w.value !== "local" && !a.dyn) noteEnvAssign(st, a, depth, lenient); }
      }
      return;
    }
    // `trap 'CMD' SIGNALS`: CMD runs when the signal (or EXIT) comes.
    if (w.value === "trap") {
      const targs = words.slice(i + 1).filter((a) => !a.value.startsWith("-") && !/^[0-9]*[<>]/.test(a.value));
      const handler = targs[0];
      if (handler && handler.value !== "" && handler.value !== "-" && targs.length > 1) resolveText(st, handler.value, depth + 1, lenient, new Set(), true);
      return;
    }
    if (w.value === "alias") {
      for (const a of words.slice(i + 1)) {
        const eq = a.value.indexOf("=");
        if (eq > 0) st.aliases.set(a.value.slice(0, eq), a.value.slice(eq + 1));
      }
      return;
    }
    // Builtins that write variables. Whatever they write is not a literal.
    // (Only for these words: copying the rest of the line for every word of a long wrapper chain would be quadratic.)
    if (!w.dyn && BUILTIN_STATE.has(w.value)) {
      const args = words.slice(i + 1);
      if (w.value === "cd" || w.value === "pushd") {
        const t = args.find((x) => !x.value.startsWith("-") && !/^[0-9]*[<>]/.test(x.value));
        st.cwd = t && !t.dyn && t.value !== "-" && !t.value.startsWith("~") ? keyOf(st, t.value) : "\u0000?";
        return;
      }
      if (w.value === "read") { taintArgs(st, args, ["REPLY"]); return; }
      if (w.value === "mapfile" || w.value === "readarray") { taintArgs(st, args, ["MAPFILE"]); return; }
      if (w.value === "getopts") { const n = args[1]?.value; if (n) st.tainted.add(n); return; }
      if (w.value === "printf") {
        const k = args.findIndex((a) => /^-v/.test(a.value));
        if (k !== -1) { const n = args[k]!.value.length > 2 ? args[k]!.value.slice(2) : args[k + 1]?.value; if (n) st.tainted.add(n); }
      }
      if (w.value === "for" || w.value === "select") {
        const name = args[0]?.value;
        if (name && /^[A-Za-z_]\w*$/.test(name)) {
          const items = args[1]?.value === "in" ? args.slice(2) : null;
          // A glob is fine when it only varies the directory (`~/v*/bin/codex`): the program name is literal.
          if (items && items.every((x) => !x.dyn && !/[{]/.test(x.value) && (!/[*?[]/.test(x.value) || (x.value.includes("/") && !/[*?[]/.test(x.value.slice(x.value.lastIndexOf("/") + 1)))))) addCandidates(st, name, items.map((x) => x.value));
          else st.tainted.add(name);
        }
        return;
      }
    }

    // Wrapper stepping. Each branch rewrites `words` from i and loops. A wrapper in front of a
    // plainly spelled command changes nothing, so it emits nothing (`changed` stays as it was).
    if (prog === "env" && !w.dyn) {
      let j = i + 1;
      while (j < words.length) {
        const a = words[j]!.value;
        if (a === "--") { j++; break; }
        if (ASSIGN.test(a)) { noteEnvAssign(st, words[j]!, depth, lenient); j++; continue; }
        // -S STRING is spliced into argv in place, so options after it keep parsing.
        if (a.startsWith("--split-string=")) { charge(words.length); words = [...words.slice(0, j), ...split(a.slice(15)), ...words.slice(j + 1)]; changed = true; continue; }
        if (a === "--split-string") { charge(words.length); words = [...words.slice(0, j), ...split(words[j + 1]?.value ?? ""), ...words.slice(j + 2)]; changed = true; continue; }
        if (a.startsWith("--")) { j += /^--(?:unset|chdir|argv0)$/.test(a) ? 2 : 1; continue; }
        if (a.startsWith("-") && a.length > 1) {
          // A short-option cluster; S/u/C/a take the rest of the word, or the next word.
          let consumed = 1, spliced = false;
          for (let k = 1; k < a.length; k++) {
            const o = a[k]!;
            if (o === "S") {
              const arg = a.slice(k + 1);
              charge(words.length); words = [...words.slice(0, j), ...split(arg === "" ? (words[j + 1]?.value ?? "") : arg), ...words.slice(j + (arg === "" ? 2 : 1))];
              spliced = true; changed = true;
              break;
            }
            if (o === "u" || o === "C" || o === "a") { consumed = k + 1 < a.length ? 1 : 2; break; }
          }
          if (!spliced) j += consumed;
          continue;
        }
        break;
      }
      charge(words.length); words = [...words.slice(0, i), ...words.slice(j)];
      continue;
    }
    if ((prog === "sudo" || prog === "doas") && !w.dyn) {
      let j = i + 1, cluster = false;
      while (j < words.length) {
        const a = words[j]!.value;
        if (a === "--") { j++; break; }
        // A short-option cluster (`-iu root`, `-Eu root`): an option that takes a value ends the cluster
        // (value = the rest of the word, or the next word).
        if (/^-[A-Za-z]+$/.test(a)) {
          if (a.length > 2) cluster = true; // `-iu`, `-Eu`: the text no longer reads as `sudo -u`, so the stripped line is emitted
          const k = a.search(/[ugCphURTr]/);
          j += k === -1 || k < a.length - 1 ? 1 : 2;
          continue;
        }
        if (a.startsWith("-") || ASSIGN.test(a)) { j++; continue; }
        break;
      }
      charge(words.length); words = [...words.slice(0, i), ...words.slice(j)]; if (cluster) changed = true; continue;
    }
    if ((prog === "taskset" || prog === "chrt") && !w.dyn) {
      // `taskset [-c] LIST|MASK cmd…`, `chrt [-f|-r|…] PRIO cmd…`: options, then the one positional that is not the command.
      let j = i + 1, needPositional = true;
      while (j < words.length) {
        const a = words[j]!.value;
        if (a === "--") { j++; break; }
        if (a.startsWith("-") && a.length > 1) {
          const cpuList = prog === "taskset" && (/^-[a-z]*c$/.test(a) || a === "--cpu-list");
          if (cpuList) needPositional = false;
          j += cpuList ? 2 : 1;
          continue;
        }
        break;
      }
      if (needPositional && j < words.length) j++;
      charge(words.length); words = [...words.slice(0, i), ...words.slice(j)]; changed = true; continue;
    }
    if (prog === "flock" && !w.dyn) {
      // `flock [opts] LOCK cmd args…` runs cmd; `flock [opts] LOCK -c 'string'` runs the string through a shell.
      // getopt lets the options come after LOCK, so with a `-c` anywhere before the command the command word
      // cannot be told apart from an option's value: every operand position is read as the start of one
      // (the conservative reading), and a stdin the shell would get is judged too.
      const takesValue = (a: string) => /^-[wE]$/.test(a) || /^--(?:timeout|wait|conflict-exit-code)$/.test(a);
      const isC = (a: string) => /^-[nsxuo]*c/.test(a) || a === "--command" || a.startsWith("--command=");
      let j = i + 1, hasC = false, lockSeen = false;
      for (; j < words.length; j++) {
        const a = words[j]!.value;
        if (a === "--") { j++; break; }
        if (a.startsWith("-") && a.length > 1) { if (isC(a)) hasC = true; if (takesValue(a)) j++; continue; }
        if (!lockSeen) { lockSeen = true; continue; }
        break;
      }
      if (!hasC) { charge(words.length); words = [...words.slice(0, i), ...words.slice(j)]; changed = true; continue; }
      for (let p = j; p < words.length; p++) {
        const a = words[p]!;
        if (a.value.startsWith("-") && a.value.length > 1) continue;
        charge(words.length);
        resolveWords(st, words.slice(p), depth + 1, lenient, new Set(), true, inputs);
        if (/\s/.test(a.value)) resolveText(st, a.value, depth + 1, lenient, new Set(), true);
      }
      for (const t of inputs) resolveText(st, t, depth + 1, false, new Set(), true);
      return;
    }
    if ((prog === "busybox" || prog === "gnu") && !w.dyn) { charge(words.length); words = [...words.slice(0, i), ...words.slice(i + 1)]; continue; }
    // beta.14: programs that run another command, and the strings they hand to a shell. `WRAP` knows where each one's own
    // options end; the generic probe below does not need to, and runs on the same words as a net under a wrong table entry.
    if (!w.dyn && Object.hasOwn(WRAP, prog)) {
      // The outermost wrapper's probe has already read every argument of the ones inside it.
      if (!probed) { probed = true; probeArgs(st, words, i, depth, inputs); }
      const r = scanWrapperFrom(WRAP[prog]!, words, i + 1);
      for (const c of r.cstr) resolveText(st, c.value, depth + 1, lenient, new Set(), true);
      charge(r.restFrom - i + 1); i = r.restFrom; changed = true; continue;
    }
    if (prog === "watch" && !w.dyn) {
      // `watch cmd args…` runs the words through `sh -c`: both readings are judged.
      if (!probed) { probed = true; probeArgs(st, words, i, depth, inputs); }
      const r = scanWrapperFrom({ val: /^(?:-n|--interval)$/ }, words, i + 1);
      if (r.restFrom < words.length) {
        const rest = words.slice(r.restFrom);
        charge(rest.length + 1);
        if (rest.length === 1 || joinedLength(rest) <= MAX_REREAD_CHARS) resolveText(st, rest.map((x) => x.value).join(" "), depth + 1, lenient, new Set(), true);
        else st.dynamic.push("watch: command too long to read");
      }
      charge(r.restFrom - i + 1); i = r.restFrom; changed = true; continue;
    }
    if (prog === "parallel" && !w.dyn) {
      // `parallel [opts] cmd {} ::: items`; with no command, or a command that is only a placeholder, the items (or stdin lines) ARE the commands.
      const args = words.slice(i + 1);
      const sep = args.findIndex((x) => /^::::?\+?$/.test(x.value));
      const left = sep === -1 ? args : args.slice(0, sep);
      const items = sep === -1 ? [] : args.slice(sep + 1).filter((x) => !/^::::?\+?$/.test(x.value));
      const r = scanWrapper({ val: /^-[jnNaSLIdEPXMTz]$|^--(?:jobs|sshlogin|results|joblog|workdir|delimiter|colsep|header|max-args|max-replace-args|arg-file|retries|timeout|tmpdir|trc|return|transfer|basefile|cleanup|memfree|load|nice|link|rpl|plus)$/ }, left);
      const itemsAreCommands = r.rest.length === 0 || /^\{[^\s]*\}$/.test(r.rest[0]!.value);
      if (itemsAreCommands) {
        charge(items.length + 1);
        for (const it of items.slice(0, MAX_LITERALS)) resolveText(st, it.value, depth + 1, lenient, new Set(), true);
        if (r.rest.length === 0) for (const t of inputs) resolveText(st, t, depth + 1, false, new Set(), true);
      }
      probeArgs(st, words, i, depth, inputs);
      charge(words.length); words = [...words.slice(0, i), ...r.rest]; changed = true; continue;
    }
    if (prog === "gdb" && !w.dyn) {
      // `gdb --args prog args`; `-ex 'shell cmd'` / `-ex '!cmd'` / `-ex 'python …'` run something too.
      const args = words.slice(i + 1);
      const k = args.findIndex((x) => x.value === "--args");
      const head = k === -1 ? args : args.slice(0, k);
      for (let m = 0; m < head.length; m++) {
        const a = head[m]!.value;
        const mm = /^--?(?:eval-command|init-eval-command|ex|iex)=([\s\S]*)$/.exec(a);
        const v = mm ? mm[1] : /^--?(?:eval-command|init-eval-command|ex|iex)$/.test(a) ? head[m + 1]?.value : undefined;
        if (v === undefined) continue;
        const sh = /^\s*(?:shell|!)\s*([\s\S]*)$/.exec(v);
        if (sh) resolveText(st, sh[1]!, depth + 1, lenient, new Set(), true);
        else if (/^\s*(?:python|py|python-interactive|pi)\b/.test(v)) readCode(st, v, depth);
      }
      probeArgs(st, words, i, depth, inputs);
      charge(words.length); words = [...words.slice(0, i), ...(k === -1 ? [] : args.slice(k + 1))]; changed = true; continue;
    }
    if (prog === "xargs" && !w.dyn) {
      // `printf '%s\n' CMD | xargs -I{} sh -c '{}'`: the replacement string is replaced by each input line before the command runs.
      // (Only with piped text: a chain of `xargs xargs …` has none, and copying its tail per word would be quadratic.)
      const xa = inputs.length ? words.slice(i + 1) : [];
      let repl: string | undefined;
      for (let m = 0; m < xa.length; m++) {
        const x = xa[m]!;
        if (/^-I.+/.test(x.value)) repl = x.value.slice(2);
        else if (x.value === "-i" || x.value === "--replace") repl ??= "{}";
        else if (x.value.startsWith("--replace=")) repl = x.value.slice(10);
        else if (x.value === "-I") { const n = xa[m + 1]?.value; if (n) repl = n; }
      }
      if (repl !== undefined && repl !== "" && inputs.length) {
        let j0 = 0;
        while (j0 < xa.length && xa[j0]!.value.startsWith("-")) j0 += /^-[nILPsdEa]$|^-I$/.test(xa[j0]!.value) ? 2 : 1;
        const cmd = xa.slice(j0);
        const lines = inputs.flatMap((t) => t.split("\n")).filter((l) => l.trim() !== "").slice(0, 64);
        charge(lines.length * (cmd.length + 1));
        for (const l of lines) resolveWords(st, cmd.map((c) => (c.value.includes(repl!) ? plain(c.value.split(repl!).join(l)) : c)), depth + 1, lenient, new Set(), true, []);
      }
      let j = i + 1;
      while (j < words.length && words[j]!.value.startsWith("-")) j += /^-[nILPsdEa]$/.test(words[j]!.value) ? 2 : 1;
      // `xargs sh <<< a.txt`: the shell is handed each word of its input as a script file.
      if (j < words.length && SHELLS.has(base(words[j]!.value).toLowerCase()) && !words[j]!.dyn && words.slice(j + 1).every((x) => /^[0-9]*[<>]/.test(x.value) || x.value.startsWith("<<<") || (x === words[words.length - 1] && words[words.length - 2]?.value === "<<<"))) {
        const hs = hereString(words.slice(i));
        for (const t of hs !== null ? [...inputs, hs] : inputs) for (const f of t.split(/\s+/).filter(Boolean).slice(0, 16)) noteExec(st, f, "sh", depth);
      }
      charge(words.length); words = [...words.slice(0, i), ...words.slice(j)]; continue;
    }
    if (prog === "find" && !w.dyn) {
      // Every `-exec`/`-ok` clause runs a command, up to its `;` / `+` (an escaped `;` arrives as a bare `;`).
      let from = i;
      for (let n = 0; n < 64; n++) {
        const e = words.findIndex((x, k) => k > from && /^-(?:exec|execdir|ok|okdir)$/.test(x.value));
        if (e === -1) break;
        let end = words.findIndex((x, k) => k > e && (x.value === ";" || x.value === "+"));
        if (end === -1) end = words.length;
        resolveWords(st, words.slice(e + 1, end), depth + 1, lenient, seen, true);
        from = end;
      }
      break;
    }
    if (["command", "builtin", "exec", "nohup", "setsid", "caffeinate", "stdbuf", "nice", "ionice", "timeout", "npx", "pnpx", "bunx", "unbuffer", "fakeroot", "eatmydata", "torsocks"].includes(prog) && !w.dyn) {
      // `command -v X` / `command -V X` look a name up; they run nothing.
      if (prog === "command" && words.slice(i + 1).some((x) => /^-[pvV]*[vV][pvV]*$/.test(x.value))) return;
      let j = i + 1;
      const takesArg = WRAPPER_OPT_ARG[prog];
      while (j < words.length && (words[j]!.value.startsWith("-") || ASSIGN.test(words[j]!.value))) {
        const a = words[j]!.value;
        j += takesArg !== undefined && takesArg.includes(a) ? 2 : 1;
      }
      if (prog === "timeout" && j < words.length && /^[0-9.]+[smhd]?$/.test(words[j]!.value)) j++;
      // `timeout "$TIMEOUT" /usr/bin/php x`: a quoted variable (or one named like a duration) in the DURATION slot, with a command after it, is a
      // number, not the command. `timeout $CMD` alone, or `timeout $T $CMD`, still leaves the hidden command in place and asks.
      else if (prog === "timeout" && j + 1 < words.length && words[j]!.dyn) { const vn = wholeVar(words[j]!); if (vn !== null && (words[j]!.raw.startsWith("\"") || DURATION_VAR.test(vn))) j++; }
      // `npx -c 'CMD'` / `--call`: the string is a command line for a shell
      if (prog === "npx" || prog === "pnpx" || prog === "bunx") for (let q = i + 1; q < j; q++) if (/^(?:-c|--call)$/.test(words[q]!.value) && words[q + 1] && !words[q + 1]!.dyn) resolveText(st, words[q + 1]!.value, depth + 1, lenient, new Set(), true);
      charge(words.length); words = [...words.slice(0, i), ...words.slice(j)]; continue;
    }
    break;
  }

  const w = words[i]!;
  const prog = base(w.value);
  if (w.respelled && !w.dyn) changed = true;
  if (words.slice(i).some((x) => x.respelled && !x.dyn && /\$'/.test(x.raw))) changed = true;
  // `cat ./".".env`, `cat .e""nv`: a one-word argument spelled with quote pieces that reads as a dotenv/MCP name once the shell joins it.
  if (!changed && words.slice(i + 1, i + 17).some((x) => x.respelled && !x.dyn && x.raw !== x.value && !WHOLLY_QUOTED.test(x.raw) && SECRETISH_ARG.test(x.value))) changed = true;
  // A link made earlier in this command to a dotenv/MCP file: the read names the file it points at.
  if (st.links?.size) {
    let hit = false;
    const rest = words.slice(i + 1, i + 17).map((x) => { const t = x.dyn ? undefined : st.links!.get(keyOf(st, x.value)); if (t === undefined) return x; hit = true; return plain(t); });
    if (hit) emit(st, [words[i]!, ...rest]);
  }

  // `sh -c '…'`, `eval '…'`: judge the inner string as a command of its own.
  const shellName = prog.toLowerCase(); // `BASH` runs on a case-insensitive file system
  if (!w.dyn && (SHELLS.has(shellName) || shellName === "su" || prog === "eval")) {
    const args = words.slice(i + 1);
    if (prog === "eval") {
      // Lenient only for the `eval "$(tool)"` idiom; `eval $CMD …` runs whatever CMD holds.
      // A lone quoted `"$VAR"` that nothing in the line writes stays quiet too (an environment-supplied
      // snippet, `eval "$DEF"`); one that IS written non-literally, or has extra words, is not.
      const lone = args.length === 1 && args[0]!.raw.startsWith('"') ? wholeVar(args[0]!) : null;
      const idiom = (args.length === 1 && args[0]!.subs.length === 1 && /^(?:\$\(|`)[\s\S]*(?:\)|`)$/.test(args[0]!.value)) || (!!lone && !st.tainted.has(lone));
      resolveText(st, args.map((a) => a.value).join(" "), depth + 1, idiom, new Set(), true);
      // `eval "$(echo '…')"`, `eval "$(cat x.sh)"`: the text the substitution prints is what eval runs.
      if (args.length === 1) substitutedScript(st, args[0]!, depth);
    } else {
      const script = commandString(args);
      if (script) { resolveText(st, script.value, depth + 1, lenient, new Set(), true); substitutedScript(st, script, depth); }
    }
  }
  // S-015: an unquoted glob or brace expansion in the command word. `/bin/r? …` runs whatever matches on
  // disk, `{rm,x} …` runs `rm x …`: what runs depends on the filesystem, so the command is unresolvable.
  // Only words as typed: a word the resolver built from a candidate (`for p in ~/v*/bin/x; do $p`) holds
  // a pattern the shell already expanded once, so its `*` says nothing about what runs.
  if (!lenient && !w.lit && expandsUnquoted(w.raw)) st.dynamic.push(w.value);

  // A script handed to a shell on stdin: here-string, heredoc, or the text of an earlier pipeline stage.
  if (!w.dyn) {
    const args = words.slice(i + 1);
    const fed = SHELLS.has(shellName) || FEED_SHELLS.has(shellName) ? readsStdinScript(args)
      : prog === "ssh" ? sshRunsShell(args)
        : (prog === "at" || prog === "batch") ? true
          : (prog === "source" || prog === ".") ? ((a) => (a.length === 1 && (a[0]!.value === "/dev/stdin" || a[0]!.value === "-")) || (a.length === 0 && words[words.length - 1]!.value === "<"))(nonRedirect(args))
            : false;
    if (fed && st.stdinDecoder) st.dynamic.push("a shell reads text that a decoder prints");
    if (fed) {
      const texts = [...inputs];
      words.forEach((x, k) => {
        if (x.value.startsWith("<<<")) { const t = x.value.length > 3 ? x.value.slice(3) : words[k + 1]?.value; if (t !== undefined) texts.push(t); }
      });
      // Script text a shell reads from stdin is a script: each of its commands is judged as if typed here.
      for (const t of texts) resolveText(st, t, depth + 1, false, new Set(), true);
    }
    // A script read from a FILE on stdin (`sh < x.sh`, `ssh host bash < x.sh`, `python3 < x.py`).
    if (fed || isInterpreter(prog) || prog === "ssh") {
      const f = stdinFile(args);
      if (f !== null && (fed || (isInterpreter(prog) && inlineCode(prog, args) === null && scriptOperand(prog, args) === null))) noteExec(st, f, isInterpreter(prog) ? "code" : "sh", depth);
      // A script file sent over ssh's stdin is run there (`… php < q.php`) or kept to run later (`… 'cat > /tmp/q.sh' < q.sh`).
      else if (f !== null && prog === "ssh") { const rh = sshRemoteHead(args); const kn = scriptKindByName(f); if (rh !== null && isInterpreter(rh)) noteExec(st, f, "code", depth); else if (kn !== null) noteExec(st, f, kn, depth); }
    }
    // beta.14: `ssh host CMD…` — the words after the host are one command line for the remote shell (ssh joins them with spaces).
    if (SSHLIKE.has(prog)) sshCommands(st, prog, args, depth, lenient);
    if (prog === "scp" || prog === "rsync") copiedScripts(st, prog, args, depth);
    if (prog === "git") gitCommands(st, args, depth);
    if (prog === "systemctl") {
      systemctlUnits(st, args, depth);
      // `systemctl edit --force --full U <<< '[Service]\nExecStart=…'`: the unit text arrives on stdin.
      const hs = hereString(words.slice(i));
      for (const t of hs !== null ? [...inputs, hs] : inputs) { const text = unescapeC(t); resolveText(st, unitCommands(text), depth + 1, false, new Set(), true); }
    }
    if (prog === "at" || prog === "batch") { const fi = args.findIndex((a) => a.value === "-f"); const f = fi >= 0 ? args[fi + 1] : undefined; if (f && !f.dyn) noteExec(st, f.value, "sh", depth); else if (f) st.dynamic.push("at runs a file whose name it cannot read"); }
    noteToolManifests(st, prog, args, depth);
    noteOddities(st, prog, words, i, inputs, depth, lenient);
    // A script FILE a shell or interpreter runs, and inline interpreter code that starts a process.
    const dynRun = (op?: Word, code = false): void => dynamicRun(st, depth, op, code);
    if (SHELLS.has(shellName) && commandString(args) === undefined && noExecFlag(args)) { /* `bash -n file` only parses: nothing in the file runs */ }
    else if (SHELLS.has(shellName) && commandString(args) === undefined) { const f = shellOperand(args); if (f === "{}") dynRun(); else if (f !== null) noteExec(st, f, "sh", depth); else if (shellOperandDyn(args)) dynRun(shellOperandWord(args)); }
    else if (prog === "source" || prog === ".") { const f = nonRedirect(args)[0]; if (f && f.value !== "-" && f.value !== "/dev/stdin" && !f.dyn) noteExec(st, f.value, "sh", depth); else if (f && f.dyn) dynRun(f); }
    else if (isInterpreter(prog)) {
      // `bun install|run|test` is the package manager (its scripts and hooks), `bun file.ts` the interpreter.
      if (prog === "bun" && /^(?:install|i|add|run|test|update|x)$/.test(nonRedirect(args).find((a) => !a.value.startsWith("-"))?.value ?? "")) noteBuildRun(st, prog, args, inputs, depth);
      // `node --require ./hook.js app.js`: the preloaded module runs first.
      if (/^(?:node|nodejs)$/.test(prog)) for (let k = 0; k < args.length - 1; k++) if (/^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(args[k]!.value) && !args[k + 1]!.dyn) noteExec(st, args[k + 1]!.value, "code", depth);
      const code = inlineCode(prog, args);
      if (code !== null) readCode(st, code, depth, /^(?:perl|ruby|php|julia)/.test(prog));
      else {
        const script = scriptOperand(prog, args);
        if (script !== null) { const sw = args.find((a) => a.value === script); if (sw?.dyn) dynRun(sw, true); else noteExec(st, script, "code", depth); }
        else for (const t of inputs) readCode(st, t, depth, /^(?:perl|ruby|php)/.test(prog)); // `python3 - <<EOF`, `echo '…' | node`
      }
    } else if (BUILD_PROGS.has(prog)) noteBuildRun(st, prog, args, inputs, depth);
    else if (pathLike(w.value) && !w.value.endsWith("/")) noteExec(st, w.value, "auto", depth);
    if (prog === "chmod") for (const a of args) if (!a.value.startsWith("-") && !/^[ugoa]*[-+=][rwxXst]*$|^[0-7]{3,4}$/.test(a.value)) st.chmodded.add(keyOf(st, a.value));
    if (prog === "curl" || prog === "wget") noteDownload(st, prog, args);
  }

  // `$(command -v node) args`: the name is a program lookup, the program is what is looked up.
  if (w.dyn && w.subs.length === 1 && (w.value === `$(${w.subs[0]})` || w.value === "`" + w.subs[0] + "`")) {
    const m = WHICH.exec(w.subs[0]!);
    if (m && !seen.has(`which:${m[1]}`)) {
      resolveWords(st, [...words.slice(0, i), plain(m[1]!), ...words.slice(i + 1)], depth + 1, lenient, new Set([...seen, `which:${m[1]}`]), true, inputs);
      return;
    }
  }
  // A variable (or substitution) is the command.
  if (w.dyn) {
    const name = wholeVar(w);
    const known = name ? st.vars.get(name) : undefined;
    const tainted = !!name && st.tainted.has(name);
    // After an `IFS=` an unquoted `$X` splits somewhere else, so its literal says nothing.
    const splitsElsewhere = st.ifs && !w.raw.startsWith('"');
    if (known && known.length && !splitsElsewhere) {
      for (const lit of known) {
        const next = [...words.slice(0, i), ...split(lit), ...words.slice(i + 1)];
        if (!seen.has(`$${name}`)) resolveWords(st, next, depth + 1, lenient, new Set([...seen, `$${name}`]), true, inputs);
      }
      // A literal is not the whole story when the name was also written some other way.
      if (!tainted) return;
    }
    // `$DIR/$name`: built only from names that are fully literal.
    if (!name && !splitsElsewhere && !w.subs.length) {
      const expanded = assignValues(st, w, w.value);
      if (expanded && expanded.length && !seen.has(`word:${w.value}`)) {
        for (const lit of expanded) {
          const next = [...words.slice(0, i), plain(lit), ...words.slice(i + 1)];
          resolveWords(st, next, depth + 1, lenient, new Set([...seen, `word:${w.value}`]), true, inputs);
        }
        return;
      }
    }
    if (hiddenName(w) && !lenient) st.dynamic.push(w.value);
    return;
  }

  if (seen.has(w.value)) { if (changed) emit(st, words.slice(i)); return; }
  const alias = st.aliases.get(w.value);
  if (alias !== undefined) {
    charge(alias.length);
    const next = [...tokenise(alias).flat(), ...words.slice(i + 1)];
    resolveWords(st, next, depth + 1, lenient, new Set([...seen, w.value]), true, inputs);
    return;
  }
  const body = st.funcs.get(w.value);
  if (body !== undefined) {
    const args = words.slice(i + 1);
    const all = args.map((a) => a.raw).join(" ");
    // A whole `"$1"` / `"$@"` word is replaced by the argument words as written; inside a longer
    // string only the `$1` itself is, so the surrounding quotes stay balanced. Each copy is charged
    // as it is made, so a body with k copies of a long argv stops before the k-fold text exists.
    charge(body.length);
    // The argv is pasted as the text it is (MEDIUM-1, 15.10). It used to keep String.replace's replacement-pattern
    // meaning (`$'` = the text after the match, `$&`, `` $` ``, `$$`), so an ANSI-C program name forwarded through
    // `"$@"` — `f $'\x72\x6d' -rf ~/` — was pasted as mangled text and never resolved (allow). A function return
    // value is never pattern-interpreted, and each copy is still charged before it is joined.
    const filled = body
      .replace(/"\$[@*]"|"\$\{[@*]\}"|\$[@*]|\$\{[@*]\}/g, () => { charge(all.length); return all; })
      .replace(/"\$([1-9])"|\$([1-9])/g, (m: string, q: string | undefined, n: string | undefined) => {
        const a = args[Number(q ?? n) - 1];
        const v = a === undefined ? "" : (q !== undefined ? a.raw : (/["'\\]/.test(a.raw) ? a.value : a.raw));
        charge(v.length);
        return v;
      });
    resolveText(st, filled, depth + 1, lenient, new Set([...seen, w.value]), true);
    return;
  }
  if (!w.dyn && !PLAIN.has(prog) && !SHELLS.has(shellName) && prog !== "eval" && !SSHLIKE.has(prog) && (!isInterpreter(prog) || prog === "bun" || prog === "deno") && prog !== "source" && prog !== "." && !probed) probeArgs(st, words, i, depth, inputs);
  if (prog === "rm" && !w.dyn) normaliseRm(st, words.slice(i + 1));
  // `/usr/bin/crontab -`, `./node_modules/.bin/terraform apply`: a program given by path is the same program to a rule that reads the bare name.
  if (!w.dyn && prog !== w.value && prog !== "" && HEADS.has(prog)) emit(st, [plain(prog), ...words.slice(i + 1)]);
  if (changed || w.respelled) {
    emit(st, words.slice(i));
  }
}

/** `name() { … }`, `name() ( … )`, `function name { … }`: record the body, however it nests. */
function scanFunctions(st: State, text: string): void {
  const re = /(?:^|[;&|\n{(])[ \t]*(?:function[ \t]+([A-Za-z_][\w.-]*)(?:[ \t]*\([ \t]*\))?|([A-Za-z_][\w.-]*)[ \t]*\([ \t]*\))[ \t\n]*([{(])/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1] ?? m[2]!;
    if (/^(?:if|then|do|else|while|until|for|case)$/.test(name)) continue;
    const from = m.index + m[0].length;
    const end = m[3] === "{" ? matchBrace(text, from) : matchParen(text, from);
    if (end === -1) continue;
    st.funcs.set(name, text.slice(from, end).replace(/;\s*$/, ""));
  }
}

function resolveText(st: State, text: string, depth: number, lenient: boolean, seen: Set<string> = new Set(), forced = false): void {
  if (depth > MAX_DEPTH) return;
  // Every text read is paid for: the command itself, and each re-read one — a function body with `$@` filled in,
  // `bash -c`/`eval` strings, here-strings, piped text, substitution bodies.
  charge(text.length + 1);
  scanFunctions(st, text);
  const segs = tokenise(text, depth === 0 ? st.raw : undefined);
  const read = (k: number): void => {
    const seg = segs[k]!;
    for (const w of seg) for (const sub of w.subs) resolveText(st, sub, depth + 1, lenient, seen);
    if (seg.label) return; // a `case` pattern, not a command
    const inputs: string[] = [...(seg.heredocs ?? [])];
    if (seg.pipeIn && k > 0) { const t = stageText(segs, k - 1); if (t !== null) inputs.push(t); }
    // `bash <(echo '…')`: the reader splits the substitution into a segment of its own and leaves a dangling `<`; what that
    // segment prints is the command's stdin. A download behind it is a script nobody here can read.
    if (seg.length && (seg[seg.length - 1]!.value === "<" || seg[seg.length - 1]!.value === "=") && k + 1 < segs.length) {
      // The substitution body may be a pipeline (`<(echo B64 | base64 -d)`): its last stage is the one that prints.
      let last = k + 1;
      while (last + 1 < segs.length && segs[last + 1]!.pipeIn) last++;
      const next = segs[last]!;
      const first = segs[k + 1]!;
      // zsh `=(cmd)` is `<(cmd)` through a temporary file: read it as the same thing.
      if (seg[seg.length - 1]!.value === "=") seg[seg.length - 1] = { ...seg[seg.length - 1]!, value: "<", raw: "<" };
      const t = stageText(segs, last);
      const consumer = base(seg[0]?.value ?? "").toLowerCase();
      if (t !== null) inputs.push(t);
      else if ((NETWORK_HEAD.test(base(first[0]?.value ?? "")) || NETWORK_HEAD.test(base(next[0]?.value ?? ""))) && (SHELLS.has(consumer) || consumer === "source" || consumer === ".")) st.dynamic.push("runs a script downloaded by a process substitution");
      else if (isDecoderStage(next) && (SHELLS.has(consumer) || consumer === "source" || consumer === ".")) st.dynamic.push("runs text that a decoder prints");
      else if (SHELLS.has(consumer) || consumer === "source" || consumer === ".") {
        // `<(sed … <<< 'text')`: a producer we cannot run still carries the text it prints in its own words.
        const body = segs.slice(k + 1, last + 1);
        if (!body.some((sg) => OPAQUE_PRODUCER.test(base(sg.find((x) => !ASSIGN.test(x.value))?.value ?? "")))) {
          const words = body.flatMap((sg) => sg.map((x) => x.value));
          charge(words.length + 1);
          for (const v of words) { inputs.push(v); if (v.length < 4096) inputs.push(...stringLiterals(v, 16)); }
        }
      }
    }
    st.stdinDecoder = seg.pipeIn === true && k > 0 && isDecoderStage(segs[k - 1]!) && stageText(segs, k - 1) === null;
    // `tee >(sh) <<< 'text'`: the shell behind an output process substitution reads what the writer (here, the here-string) feeds it.
    if (k > 0 && k + 1 < segs.length && segs[k - 1]!.length && segs[k - 1]![segs[k - 1]!.length - 1]!.value === ">" && seg.length === 1 && SHELLS.has(base(seg[0]!.value).toLowerCase())) {
      const feed = segs[k + 1]!;
      const hs = hereString(feed);
      if (hs !== null) inputs.push(hs);
      for (const h of feed.heredocs ?? []) inputs.push(h);
    }
    // `exec 3<<< 'text'; sh <&3`: a file descriptor opened on a here-string, later read by a shell.
    if (seg.length && base(seg[0]!.value) === "exec") {
      for (let q = 1; q < seg.length; q++) {
        const fm = /^([0-9])<<<(.*)$/s.exec(seg[q]!.value);
        if (!fm || seg[q]!.dyn) continue;
        const text = fm[2] !== "" ? fm[2]! : (seg[q + 1] && !seg[q + 1]!.dyn ? seg[q + 1]!.value : null);
        if (text !== null) (st.fds ??= new Map()).set(fm[1]!, text);
      }
    }
    if (st.fds) for (const x of seg) { const fm = /^[0-9]?<&([0-9])$/.exec(x.value); if (fm && st.fds.has(fm[1]!)) inputs.push(st.fds.get(fm[1]!)!); }
    resolveWords(st, seg, depth, lenient, seen, forced, inputs);
    st.stdinDecoder = false;
    // `cat FILE | sh`: the file is the script the shell reads.
    if (seg.pipeIn && k > 0) { const f = catOperand(segs[k - 1]!); if (f !== null) noteStdinScript(st, seg, f, depth); }
    if (seg.length) {
      const pipeline: Seg[] = [seg];
      for (let m = k; m > 0 && segs[m]!.pipeIn && pipeline.length < 8; m--) pipeline.unshift(segs[m - 1]!);
      noteWrite(st, seg, inputs, pipeline);
    }
    // `(echo 'text') > f`: the group's redirect lands in a segment of its own, after the group's last command.
    if (k > 0 && seg.length >= 2 && /^[0-9]*>>?$/.test(seg[0]!.value) && !seg.pipeIn && segs[k - 1]!.length) {
      const joined = Object.assign([...segs[k - 1]!, ...seg], { pipeIn: segs[k - 1]!.pipeIn }) as Seg;
      noteWrite(st, joined, [], [joined]);
    }
  };
  if (depth > 0 || !Number.isFinite(budget.left)) {
    for (let k = 0; k < segs.length; k++) read(k);
    return;
  }
  // Top-level commands share the budget: each gets a fair share of what is left, so a burner (a function chain,
  // a `$@` flood) cannot starve a later `f(){ dd of=/dev/disk0; }; f` — a deny only the resolver can see (audit
  // HIGH-1). A command that spends its share is retried once with an equal split of what the others left over
  // (a legitimate call to a big function early in a long script); only one that spends that too is flagged.
  // Re-reading is safe: candidates are deduplicated and duplicate emitted lines or flags change no verdict.
  const attempt = (k: number, parts: number): boolean => {
    const left = budget.left;
    const share = Math.floor(left / parts);
    budget.left = share;
    try {
      read(k);
      return true;
    } catch (e) {
      if (!(e instanceof ParseBudgetSpent)) throw e;
      return false;
    } finally {
      budget.left = left - share + Math.max(budget.left, 0);
    }
  };
  const spent: number[] = [];
  for (let k = 0; k < segs.length; k++) if (!attempt(k, segs.length - k)) spent.push(k);
  for (let j = 0; j < spent.length; j++) if (!attempt(spent[j]!, spent.length - j)) st.dynamic.push("parse budget spent");
}

export interface Resolved {
  /** One simple command per line, plus the markers that ask. */
  lines: string[];
  /** The lines that run on another machine. */
  remote: string[];
  /** Script files the command runs that it did not write itself (path as typed → kind). */
  execs: Array<[string, ScriptKind]>;
  /** Of `execs`: the ones scp / rsync uploads (path as typed → remote host). */
  uploads?: Array<[string, string]>;
  /** Script-like files the command writes (path as typed). */
  writes: string[];
}


/** Extra lines that spell out what `command` really runs, and the dynamic command words found. */
export function resolveHiddenCommands(command: string, typed?: string): string[] {
  return resolveHidden(command, typed).lines;
}

/** `resolveHiddenCommands` plus what else the resolver learned about the command (remote lines, scripts run, scripts written). */
export function resolveHidden(command: string, typed?: string): Resolved {
  return resolveWith(command, typed, (st) => {
    resolveText(st, command, 0, false);
    for (const v of spellingVariants(command)) resolveText(st, v, 0, false, new Set(), true);
  });
}

const BRACE_WORD = /^([^\s{}'"$`\\]*)\{([^\s{}'"$`\\]*(?:,[^\s{}'"$`\\]*)+)\}([^\s{}'"$`\\]*)$/;

/**
 * Other spellings the shell reads the same text as: `$IFS` / `${IFS}` as the word separator it is by default, and a simple brace
 * expansion (`-r{,f}` is `-r -rf`). Each is judged as well, so what they spell out cannot hide behind the expansion. At most one
 * extra text per kind, and the brace words are expanded one group at a time (bounded).
 */
function spellingVariants(command: string): string[] {
  const out: string[] = [];
  if (command.length > 20000) return out;
  if (command.includes("IFS")) {
    const v = command.replace(/\$\{IFS\}|\$IFS(?![A-Za-z0-9_])/g, " ");
    if (v !== command) out.push(v);
  }
  if (command.includes("{") && command.includes(",")) {
    const base = out.length ? out[0]! : command;
    const parts = base.split(/(\s+)/);
    let changed = false;
    for (let k = 0; k < parts.length; k += 2) {
      const m = BRACE_WORD.exec(parts[k]!);
      if (!m) continue;
      parts[k] = m[2]!.split(",", 8).map((alt) => m[1]! + alt + m[3]!).join(" ");
      changed = true;
    }
    if (changed) out.push(parts.join(""));
  }
  return out;
}

const SHEBANG_CODE = /^#!.*\b(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua)\b/;

/**
 * A script FILE's text read as the call that runs it would be: shell text is a command line of its own; the text of a
 * `python`/`node`/… script (or a `#!` script of one) is code, whose strings are read when it can start a process.
 */
export function resolveScript(text: string, kind: ScriptKind): Resolved & { code: boolean } {
  // A build file (Makefile, package.json, …) stands for the shell commands its recipes / scripts run.
  if (kind === "ps") { const t = pwshLines(text).join("\n"); return { ...resolveWith(t, undefined, (st) => resolveText(st, t, 0, false)), code: false }; }
  if (isBuildKind(kind)) { const t = buildKindCommands(kind, text); return { ...resolveWith(t, undefined, (st) => resolveText(st, t, 0, false)), code: false }; }
  if (kind === "unit") { const t = unitCommands(text); return { ...resolveWith(t, undefined, (st) => resolveText(st, t, 0, false)), code: false }; }
  const code = kind === "code" || (kind === "auto" && SHEBANG_CODE.test(text));
  const r = resolveWith(text, undefined, (st) => { if (code) readCode(st, text, 0); else resolveText(st, text, 0, false); });
  return { ...r, code };
}

function resolveWith(command: string, typed: string | undefined, run: (st: State) => void): Resolved {
  const saved = budget.left;
  budget.left = WORK_FLOOR + WORK_PER_CHAR * command.length;
  const kept = new Set<string>();
  try {
    const raw = typed === undefined ? undefined : new Set(typed.split("\n").map((l) => l.trim()));
    // Pass 1 only learns which names are ever written non-literally (or whether IFS changes), so
    // a later `X=$(…)` makes an earlier `$X` unresolvable too.
    const first = newState();
    first.raw = raw;
    try {
      run(first);
    } finally {
      for (const l of first.lines) kept.add(l);
    }
    const st = newState();
    st.tainted = new Set(first.tainted);
    st.ifs = first.ifs;
    st.raw = raw;
    try {
      run(st);
    } finally {
      for (const l of st.lines) kept.add(l);
    }
    const out = [...st.lines];
    for (const d of new Set(st.dynamic)) {
      if (d.startsWith(BROAD_MARK)) out.push(BROAD_RM_MARKER + d.slice(BROAD_MARK.length).slice(0, 80));
      else out.push(DYNAMIC_MARKER + d.replace(/\s+/g, " ").slice(0, 80));
    }
    const writes = [...st.written.keys(), ...st.unknownWritten].filter((p) => !p.startsWith("\u0000") && (manifestLikeName(p) || st.chmodded.has(p) || /^#!/.test(st.written.get(p) ?? ""))).slice(0, 16);
    return { lines: out, remote: [...st.remote], execs: [...st.execs].map(([k, v]): [string, ScriptKind] => [k.split("\u0001")[0]!, v]), ...(st.uploads.size ? { uploads: [...st.uploads] } : {}), writes };
  } catch (e) {
    // A command too costly or too odd to read is one we cannot vouch for: ask, never pass it silently.
    // Lines already resolved stay: they only tighten, and a deny among them must survive the marker's ask.
    return { lines: [...kept, DYNAMIC_MARKER + (e instanceof ParseBudgetSpent ? "parse budget spent" : "unparsable command")], remote: [], execs: [], writes: [] };
  } finally {
    budget.left = saved;
  }
}

