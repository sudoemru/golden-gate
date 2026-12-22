/**
 * The command with the TEXT of data-only arguments blanked out (#216): what the self-governance rules read.
 *
 * `opengate note bug "… opengate update …"`, `git commit -m 'a; opengate update b'` and `echo "x && opengate
 * approve"` carry the governance words as data, but a quote does not stop a regex from seeing `;`, `&&`, `|`, `(`
 * or a backtick in front of them, and in auto mode every false ask is a deny. This reader walks the command the
 * way a shell splits it (quotes, backslashes, comments, `; & | \n`) and, for a simple command that only PRINTS
 * or RECORDS its arguments (`opengate note|todo|decide|handoff|recall|search`, `git commit`, `echo`, `printf`),
 * replaces the inside of its quoted arguments with `_`. Everything else is returned as written.
 *
 * It only ever REMOVES text a shell would not run, and it gives up (returns the rest unchanged) the moment it
 * meets anything that makes "this quote is data" uncertain, so a miss costs a false ask, never a hole:
 *  - a quote inside `$( )`, `${ }`, backticks, `$'…'`, a heredoc, `(`/`)`: from there on the text is untouched;
 *  - a data command whose output goes somewhere (`|`, `>`, `<`, `&>`): not masked (`echo '…' | sh`, `echo '…' > x.sh`);
 *  - an unterminated quote: not masked.
 * Real chained commands stay visible: only the CONTENT of quotes belonging to a data command is replaced, never
 * an unquoted `; opengate update` after it. Linear: every character is visited a bounded number of times; the
 * data-command test looks at the first 300 characters of a command only.
 */

const DATA_COMMAND = new RegExp(
  "^(?:[A-Za-z_]\\w*=[^\\s;&|()`'\"$]*[ \\t]+)*"
  + "(?:(?:sudo|env|command|exec|nohup|time)[ \\t]+(?:-[^\\s;&|]+[ \\t]+|\\w+=[^\\s;&|()`'\"$]*[ \\t]+)*)?"
  + "(?:[\\w.~/-]*/)?"
  + "(?:(?:opengate|open-gate)[ \\t]+(?:note|notes|todo|decide|handoff|recall|search)(?![\\w-])|git[ \\t]+commit(?![\\w-])|echo(?![\\w-])|printf(?![\\w-]))",
);

const PEEK = 300;
const QUIET_REDIRECT = /^>{1,2}[ \t]*(?:\/dev\/null|&[12])(?![\w/.-])/;

/**
 * The QUIET extension (the caller's `quiet` proof: nothing in the command can execute text — no shell, evaluator,
 * remote shell or `xargs` outside multi-word quotes, and no file the command writes and then runs; `quietRunner` in
 * policy.ts). In a quiet command three more shapes are data, each with its own proof:
 *
 *  - `sed` whose quoted scripts are plain substitutions (`s/a/b/g`, flags g p I i M m 0-9 only: GNU's `e` flag and `e`
 *    command run a program, `w` writes a file) and, with `-i`, whose file operands are not run by the
 *    command (see `runs`): `sed -i 's/x/…`opengate sealed run`…/' docs/guide.md` edits a document, it runs nothing;
 *  - `grep`/`egrep`/`fgrep`: a pattern is never run (`grep -n "a\|opengate init" src/x.ts`);
 *  - a data command whose output goes to a FILE the command does not run (`echo "… && opengate approve"
 *    >> notes.md`), or through a pipeline of plain text filters only (`| head -5 | cut -c1-200`).
 *
 * A file written here and run by a LATER call is the write-then-run taint's (shell-resolve.ts), not this reader's.
 */
const QUIET_DATA_COMMAND = new RegExp(
  "^(?:[A-Za-z_]\\w*=[^\\s;&|()`'\"$]*[ \\t]+)*(?:[\\w.~/-]*/)?(sed|grep|egrep|fgrep)(?![\\w-])",
);
const SAFE_FILTER = "(?:head|tail|cut|sort|uniq|wc|grep|egrep|fgrep|cat|tr|nl|column|tac)(?![\\w-])[^|;&\\n<>()`$'\"\\\\]*";
const SAFE_PIPELINE = new RegExp(`^[ \\t]*${SAFE_FILTER}(?:\\|[ \\t]*${SAFE_FILTER})*(?:$|[;\\n&]|\\|\\|)`);
const FILE_REDIRECT = /^>{1,2}[ \t]*([\w./~+,:@%=-]+)(?=$|[\s;&|])/;
/**
 * A redirect target that is, by its name, something a shell runs later: a shell script, or a file with no extension
 * (`bin/deploy`, `hooks/pre-push`, `Makefile`). Text written there keeps being read as written, as before the quiet
 * extension existed: a later call runs it, and this call is the one that is asked.
 */
const SCRIPT_NAME = /(?:\.(?:sh|bash|zsh|ksh|fish|command|envrc|profile|bashrc|zshrc)|(?:^|\/)[^./]+)$/i;

/**
 * A sed script that only substitutes: `s<d>…<d>…<d>[flags]` commands separated by `;` or newlines. Anything else (an
 * address, `e`, `w`, `r`, a block) is not "plain", which only means its text stays visible.
 */
export function plainSedScript(script: string): boolean {
  const n = script.length;
  let i = 0;
  let any = false;
  while (i < n) {
    while (i < n && (script[i] === ";" || script[i] === " " || script[i] === "\t" || script[i] === "\n")) i++;
    if (i >= n) break;
    if (script[i] !== "s") return false;
    const d = script[i + 1];
    if (d === undefined || /[\s\w\\]/.test(d)) return false;
    i += 2;
    for (let part = 0; part < 2; part++) {
      while (i < n && script[i] !== d) i += script[i] === "\\" ? 2 : 1;
      if (i >= n) return false;
      i++;
    }
    while (i < n && /[gpIiMm0-9]/.test(script[i]!)) i++;
    if (i < n && script[i] !== ";" && script[i] !== "\n" && script[i] !== " " && script[i] !== "\t") return false;
    any = true;
  }
  return any;
}

/**
 * `command` with the inside of every quoted string that contains a blank replaced by `_`: the text in which an
 * executor's NAME can still be found (`bash`, `"sh"`, `'eval'`, `X=sh`) while prose inside a quoted argument cannot
 * pass for one. `null` when a quote never closes.
 */
export function proseBlanked(command: string, singleOnly = false): string | null {
  if (!/['"]/.test(command)) return command;
  let out: string[] | null = null;
  const n = command.length;
  for (let i = 0; i < n; i++) {
    const c = command[i]!;
    if (c === "\\") { i++; continue; }
    if (c !== "'" && c !== '"') continue;
    let j = i + 1;
    let blank = false;
    for (; j < n && command[j] !== c; j++) {
      if (c === '"' && command[j] === "\\") { j++; continue; }
      if (command[j] === " " || command[j] === "\t" || command[j] === "\n") blank = true;
    }
    if (j >= n) return null;
    // `singleOnly`: everything inside '…' (where the shell expands nothing), nothing inside "…" (where it does).
    if (singleOnly ? c === "'" : blank) {
      out ??= command.split("");
      for (let k = i + 1; k < j; k++) out[k] = out[k] === "\n" ? "\n" : "_";
    }
    i = j;
  }
  return out ? out.join("") : command;
}

/**
 * `quiet` is the caller's proof that nothing in the command can execute text (asked at most once, and only when a
 * command could use it): it returns `undefined` when that cannot be shown, else the answer to "may this command run or
 * evaluate that file" (handed to an interpreter, named at a command position, read inside a substitution). Absent: the
 * plain reader.
 */
export function maskDataArguments(command: string, quiet?: () => ((file: string) => boolean) | undefined): string {
  let asked: ((file: string) => boolean) | undefined | null = null;
  const runner = (): ((file: string) => boolean) | undefined => (asked === null ? (asked = quiet ? quiet() : undefined) : asked);
  const n = command.length;
  if (n === 0 || !/['"]/.test(command)) return command;
  let out: string[] | null = null; // copy-on-write: most commands have nothing to mask
  const blank = (from: number, to: number): void => {
    if (to <= from) return;
    out ??= command.split("");
    for (let k = from; k < to; k++) out[k] = "_";
  };
  let pos = 0;
  while (pos < n) {
    // `pos` is at the start of a simple command (or of whitespace before it).
    while (pos < n && (command[pos] === " " || command[pos] === "\t")) pos++;
    if (pos >= n) break;
    const head = command.slice(pos, pos + PEEK);
    const isData = DATA_COMMAND.test(head);
    const quietKind = quiet !== undefined && !isData ? QUIET_DATA_COMMAND.exec(head)?.[1] : undefined;
    // Walk to the end of this simple command, collecting the quoted regions.
    const regions: Array<[number, number]> = [];
    let uncertain = false, redirected = false;
    let i = pos;
    let end = n;
    let sep = "";
    scan: for (; i < n; i++) {
      const c = command[i]!;
      if (c === "\\") { i++; continue; }
      if (c === "#" && (i === pos || /[\s;&|]/.test(command[i - 1]!))) {
        // A comment runs to the end of the line: nothing in it is quoted, and nothing in it runs.
        const nl = command.indexOf("\n", i);
        i = nl === -1 ? n : nl - 1;
        continue;
      }
      if (c === "'") {
        const j = command.indexOf("'", i + 1);
        if (j === -1) { uncertain = true; break; }
        regions.push([i + 1, j]);
        i = j;
        continue;
      }
      if (c === '"') {
        let j = i + 1;
        for (; j < n && command[j] !== '"'; j++) {
          const d = command[j]!;
          if (d === "\\") { j++; continue; }
          if (d === "`" || (d === "$" && (command[j + 1] === "(" || command[j + 1] === "{"))) { uncertain = true; break scan; }
        }
        if (j >= n) { uncertain = true; break; }
        regions.push([i + 1, j]);
        i = j;
        continue;
      }
      if (c === "`" || c === "(" || c === ")" || (c === "$" && command[i + 1] === "'") || (c === "<" && command[i + 1] === "<")) { uncertain = true; break; }
      if (c === ">" || c === "<") {
        // `>/dev/null`, `2>&1`: output that goes nowhere a shell could read it back
        const silent = QUIET_REDIRECT.exec(command.slice(i, i + 24));
        if (silent) { i += silent[0].length - 1; continue; }
        // In a quiet command, a plain file the command does not run: written, never read back as a command here.
        const file = (isData || quietKind !== undefined) && c === ">" ? FILE_REDIRECT.exec(command.slice(i, i + PEEK)) : null;
        if (file && !file[1]!.startsWith("/dev/") && !file[1]!.startsWith("/proc/") && !SCRIPT_NAME.test(file[1]!) && runner()?.(file[1]!) === false) { i += file[0].length - 1; continue; }
        redirected = true;
        continue;
      }
      if (c === ";" || c === "\n") { end = i; sep = c; break; }
      if (c === "&") { end = i; sep = c; if (command[i - 1] === ">" || command[i - 1] === "<" ) { sep = ""; continue; } break; }
      if (c === "|") { end = i; sep = "|"; break; }
    }
    if (uncertain) break; // the rest is returned as written
    // A pipeline of plain text filters prints the text; nothing in it can run it (quiet commands only).
    const dataLike = (isData || quietKind !== undefined) && regions.length > 0;
    const filtered = dataLike && sep === "|" && command[end + 1] !== "|" && !redirected && SAFE_PIPELINE.test(command.slice(end + 1, end + 1 + PEEK)) && runner() !== undefined;
    if ((sep === "|" && !filtered) || redirected) { pos = end + 1; if (sep === "") break; continue; }
    if (isData) for (const [a, b] of regions) blank(a, b);
    else if (dataLike && runner() !== undefined && quietData(command, quietKind!, pos, end, regions, runner()!)) for (const [a, b] of regions) blank(a, b);
    if (end >= n) break;
    pos = end + 1;
    // `&&`, `||`: the second character belongs to the separator
    if ((sep === "&" || sep === "|") && command[pos] === sep) pos++;
  }
  return out ? (out as string[]).join("") : command;
}

/** The quoted arguments of this `sed` / `grep` (from `pos` to `end`) are data: see the QUIET extension above. */
function quietData(command: string, kind: string, pos: number, end: number, regions: ReadonlyArray<[number, number]>, runs: (file: string) => boolean): boolean {
  if (kind !== "sed") return true; // grep: a pattern is never run
  for (const [a, b] of regions) if (!plainSedScript(command.slice(a, b))) return false;
  // The words outside the quotes: options and file operands. `-f` reads a script this reader cannot see.
  let bare = "";
  let cursor = pos;
  for (const [a, b] of regions) { bare += command.slice(cursor, a - 1) + " "; cursor = b + 1; }
  bare += command.slice(cursor, end);
  const all = bare.split(/\s+/).filter(Boolean);
  const words = all.slice(all.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w)) + 1);
  if (words.some((w) => /^-[A-Za-z]*f/.test(w) || w === "--file" || w.startsWith("--file="))) return false;
  const inPlace = words.some((w) => /^-[A-Za-z]*i/.test(w) || w.startsWith("--in-place"));
  if (!inPlace) return true;
  // An edited file that the same command may run: keep the script visible.
  return words.filter((w) => !w.startsWith("-")).every((w) => /^[\w./~+,:@%=-]+$/.test(w) && !runs(w));
}
