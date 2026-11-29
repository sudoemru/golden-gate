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

export function maskDataArguments(command: string): string {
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
    const isData = DATA_COMMAND.test(command.slice(pos, pos + PEEK));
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
        const quiet = QUIET_REDIRECT.exec(command.slice(i, i + 24));
        if (quiet) { i += quiet[0].length - 1; continue; }
        redirected = true;
        continue;
      }
      if (c === ";" || c === "\n") { end = i; sep = c; break; }
      if (c === "&") { end = i; sep = c; if (command[i - 1] === ">" || command[i - 1] === "<" ) { sep = ""; continue; } break; }
      if (c === "|") { end = i; sep = "|"; break; }
    }
    if (uncertain) break; // the rest is returned as written
    if (sep === "|" || redirected) { pos = end + 1; if (sep === "") break; continue; }
    if (isData) for (const [a, b] of regions) blank(a, b);
    if (end >= n) break;
    pos = end + 1;
    // `&&`, `||`: the second character belongs to the separator
    if ((sep === "&" || sep === "|") && command[pos] === sep) pos++;
  }
  return out ? (out as string[]).join("") : command;
}
