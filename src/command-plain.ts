/**
 * A second reading of a shell command for the self-governance rules: the words as the shell will hand them to the
 * program, for the simple cases. Quotes and backslash escapes inside words are removed (`ex'ec'`, `e\xec`,
 * `--rev"eal"`), a `$` in front of a quote is dropped (`$"exec"`), backslash-newline is joined, and a plain
 * `NAME=value` assignment earlier in the command (the value may be several quoted and bare pieces) substitutes a later
 * `$NAME` / `${NAME}`, twice over so `A=ex; B=${A}ec` resolves.
 *
 * It is only ever matched by rules that ASK, next to the text as typed: a miss costs nothing, a hit adds an ask.
 * It never produces a view for anything it cannot read as a constant (`$(…)`, backticks are left as they are; the
 * policy's unresolved-expansion rule asks for those).
 * Linear: one pass for the assignments (twice), one for the quotes; the variable table is bounded.
 */

const MAX_VARS = 64;
const MAX_VALUE = 256;
// value = adjacent pieces: "…", '…', $'…' or bare characters. The lookahead flags a value that runs on into something
// the pattern cannot read (`$…`, an unbalanced quote, a backslash): such a name is forgotten, not set to a stub.
const ASSIGN_OR_REF = /(?<![\w$])([A-Za-z_]\w*)=((?:"[^"$`\n]*"|\$?'[^'\n]*'|[^\s;&|()`$<>'"\\])*)(?=([$"'\\])?)|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g;
const PIECE = /"([^"]*)"|\$?'([^']*)'/g;

function substituteVars(text: string): string {
  if (!text.includes("$") || !text.includes("=")) return text;
  const vars = new Map<string, string>();
  return text.replace(ASSIGN_OR_REF, (all, name: string | undefined, value: string | undefined, open: string | undefined, braced: string | undefined, bare: string | undefined) => {
    if (name !== undefined) {
      const raw = value ?? "";
      if (open !== undefined || raw.length > MAX_VALUE * 2) vars.delete(name);
      else {
        const v = raw.replace(PIECE, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? "");
        if (v.length <= MAX_VALUE && (vars.size < MAX_VARS || vars.has(name))) vars.set(name, v);
        else vars.delete(name);
      }
      return all;
    }
    const ref = (braced ?? bare)!;
    return vars.has(ref) ? vars.get(ref)! : all;
  });
}

/** Remove the quote characters and backslash escapes a shell strips from a word (and the `$` of `$"…"` / `$'…'`). */
function unquote(text: string): string {
  return text.replace(/\$(?=["'])/g, "").replace(/\\([\s\S])/g, "$1").replace(/["']/g, "");
}

/** The simple-shell-words view of `command`; `undefined` when it reads exactly like the text it came from. */
export function plainCommandView(command: string): string | undefined {
  if (!command || !/["'\\$]/.test(command)) return undefined;
  const joined = command.replace(/\\\r?\n/g, "");
  const plain = unquote(substituteVars(substituteVars(joined)));
  return plain === command ? undefined : plain;
}
