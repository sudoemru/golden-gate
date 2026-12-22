/**
 * What a program written in another language hands to a process, read as the command lines it would run.
 *
 * A heredoc body that python/node/ruby/perl/php/awk runs is CODE, not shell: the shell never reads it, so a
 * backtick in it is a template literal or a Markdown code span, a `(` is a call, and `opengate approve` in a
 * comment or in a string that is written to a file runs nothing. The self-governance rules used to read such a
 * body as if it were shell text, and asked for prose (five asks in one afternoon on this project's own source).
 * What does reach a process is the ARGUMENT of a call that starts one. This reader finds those calls and
 * returns one line per call, spelled the way a shell would see the argv:
 *
 *   os.system("opengate approve 1a2b")                 → opengate approve 1a2b
 *   subprocess.run(["opengate", "approve", id])        → opengate approve $(_)
 *   spawnSync("node", ["dist/cli.js", "init"], opts)   → node dist/cli.js init
 *   execSync(`opengate ${verb}`)                       → opengate ${verb}
 *   c = "opengate approve x"; os.system(c)             → opengate approve x      (one constant, one level)
 *   $`opengate approve ${id}`   system "opengate …"    → the literal
 *
 * plus every argv-shaped list of string literals anywhere in the code (`["opengate", "approve"]`), which may
 * be spawned from a variable. An argument that is not a literal becomes `$(_)`: to the rules that is a word
 * they cannot read, and a gate binary followed by one asks.
 *
 * It stands next to the resolver's reader (shell-resolve.ts `readCode`, which hands every literal of a process
 * call to every rule as a hidden command): that one answers "which commands does this code name", this one keeps
 * the argv in order with its unread words, which is what "is the verb after the gate's CLI a governance verb"
 * needs. Both are read; either one asking is an ask.
 *
 * Not followed (the same class the gate already leaves to the ledger, threat model T-2: a program that
 * assembles its command): strings built by a function, a name assigned twice, a command kept in a data
 * structure other than a flat list.
 *
 * Linear: the calls are found in one pass, and the argument scans share a budget of 4 × the text + 64 KiB.
 * When the budget runs out the answer is `null` and the caller keeps the body exactly as typed (the old,
 * stricter reading).
 */

/** A call that starts a process, up to its opening parenthesis; or a tagged template; or perl/ruby `system "…"`. */
const SPAWN_CALL = /(?:\b(?:exec\w*|spawn\w*|system|popen\w*|Popen|run|call|check_output|check_call|getoutput|getstatusoutput|passthru|shell_exec|proc_open|Command|fork\w*)|\$)[ \t]*\(|\$(?=`)|\b(?:system|exec)[ \t]+(?=["'])/g;
/** `NAME = "literal"` on one line (with `const`/`let`/`var`/`my`/`$` in front, or nothing). */
const CONST_ASSIGN = /(?:^|[\s;{(,])(?:(?:const|let|var|my|our)[ \t]+)?\$?([A-Za-z_]\w*)[ \t]*=(?!=)[ \t]*(?:[rRbBuU]{0,2})(["'`])((?:\\.|(?!\2)[^\\\n])*)\2/g;
const ARGV_LIST = /\[\s*((?:"[^"\n]*"|'[^'\n]*')(?:\s*,\s*(?:"[^"\n]*"|'[^'\n]*'))+)\s*,?\s*\]/g;
const UNREAD = "$(_)";
const MAX_CALL = 4096;
const MAX_WORDS = 48;
const MAX_CONSTS = 256;

function unescape(s: string): string {
  return s.includes("\\") ? s.replace(/\\(.)/gs, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c === "\n" ? "" : c)) : s;
}

/** The string literal that opens at `i` (a quote, a backtick or a python triple quote): its content and the index after it. */
function literalAt(text: string, i: number, stop: number): { value: string; next: number } | null {
  const q = text[i]!;
  if (q !== '"' && q !== "'" && q !== "`") return null;
  if (q !== "`" && text[i + 1] === q && text[i + 2] === q) {
    const close = text.indexOf(q + q + q, i + 3);
    if (close < 0 || close > stop) return null;
    return { value: text.slice(i + 3, close), next: close + 3 };
  }
  let j = i + 1;
  for (; j < stop && text[j] !== q; j++) if (text[j] === "\\") j++;
  if (j >= stop) return null;
  return { value: unescape(text.slice(i + 1, j)), next: j + 1 };
}

/**
 * The argv of one call: `from` is the index after its `(` (or of the literal, for a tagged template / `system "…"`).
 * Reads the leading positional arguments: string literals, one flat list, names. Stops at the first thing that is
 * not part of an argv: after a list, after a literal that is already a whole command line (it has a blank in it),
 * at a keyword argument, an object, a function.
 */
function argvOf(text: string, from: number, bare: boolean, consts: Map<string, string>, spend: (n: number) => boolean): string | null {
  const stop = Math.min(text.length, from + MAX_CALL);
  const words: string[] = [];
  let i = from;
  let inList = false;
  const push = (w: string): void => { if (words.length < MAX_WORDS) words.push(w); };
  scan: for (; i < stop; i++) {
    const c = text[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ",") continue;
    if (c === ")" || c === "]") break;
    if (c === "[") { if (inList) break; inList = true; continue; }
    if (c === "(" && !inList && words.length === 0) continue; // a tuple: run(("a", "b"))
    const lit = literalAt(text, i, stop);
    if (lit) {
      push(lit.value);
      i = lit.next - 1;
      // glued to something computed: `"opengate " + verb`, `"…" % x`, `"…".format(…)`
      if (/^[ \t]*[+%.]/.test(text.slice(lit.next, lit.next + 8))) { push(UNREAD); if (!inList) break scan; i = lit.next; continue; }
      if (bare) break;
      if (!inList && /\s/.test(lit.value.trim())) break; // a whole command line: what follows is options
      continue;
    }
    const prefix = /^[rRbBuUfF]{1,2}(?=["'])/.exec(text.slice(i, i + 3));
    if (prefix) { i += prefix[0].length - 1; continue; } // a python string prefix: the literal follows
    const ident = /^\.{0,3}[$@]?[A-Za-z_][\w.]*/.exec(text.slice(i, i + 200));
    if (ident) {
      const rest = text.slice(i + ident[0].length, i + ident[0].length + 4);
      if (/^[ \t]*=(?!=)/.test(rest) || /^[ \t]*:(?!:)/.test(rest)) break; // a keyword argument / an object key: no more argv
      const known = consts.get(ident[0].replace(/^[.$@]+/, ""));
      push(known ?? UNREAD);
      i += ident[0].length - 1;
      if (known === undefined && /^[ \t]*[([]/.test(rest) && !inList) break; // a call or an index: computed
      if (known !== undefined && !inList && /\s/.test(known.trim())) break;
      continue;
    }
    // an object, a lambda, an operator, a number: not part of an argv we can read
    if (inList) { push(UNREAD); continue; }
    break;
  }
  if (!spend(i - from + 1)) return null;
  // Nothing literal: the call tells us nothing (`run(cmd)`), and a line of placeholders would only add noise.
  if (!words.some((w) => w !== UNREAD)) return "";
  return words.join(" ");
}

/**
 * The command lines `code` would start, one per call that starts a process, then every argv-shaped list.
 * `null` when the scan budget ran out (the caller keeps the text as typed).
 */
export function commandsStarted(code: string): string[] | null {
  let budget = 4 * code.length + 64 * 1024;
  const spend = (n: number): boolean => (budget -= n) >= 0;
  const consts = new Map<string, string>();
  const twice = new Set<string>();
  for (const m of code.matchAll(CONST_ASSIGN)) {
    const name = m[1]!;
    if (consts.has(name) || twice.has(name)) { consts.delete(name); twice.add(name); continue; }
    if (consts.size < MAX_CONSTS && m[3]!.length <= 2000) consts.set(name, unescape(m[3]!));
  }
  const out: string[] = [];
  for (const m of code.matchAll(SPAWN_CALL)) {
    const open = m.index + m[0].length;
    const bare = !m[0].endsWith("(");
    const line = argvOf(code, open, bare, consts, spend);
    if (line === null) return null;
    if (line) out.push(line);
  }
  for (const m of code.matchAll(ARGV_LIST)) out.push(m[1]!.match(/"[^"\n]*"|'[^'\n]*'/g)!.map((s) => s.slice(1, -1)).join(" "));
  return out;
}
