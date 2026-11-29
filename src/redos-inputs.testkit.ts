/**
 * Hostile inputs for the ReDoS battery (redos-battery.test.ts, #99): a token repeated to 200 KB, each with and
 * without a trailing byte that defeats an early exit, over the fields a gate call carries. Built by
 * concatenation so no scanner (the operator's own gate included) reads this file as carrying the real thing.
 */
export const SIZE = 200_000;
const repeat = (t: string, n: number) => t.repeat(Math.ceil(n / t.length)).slice(0, n);
const R = "r" + "m";
export const TOKENS: Record<string, string> = {
  dollarparen: "$(", gt: ">", nl: "\n", sp: " ", sq: "'", dq: '"', bs: "\\", semi: ";", pipe: "|", amp: "&",
  lparen: "(", lbrace: "{", heredoc: "<<", heredocEOF: "<<EOF\n", heredocq: "<<'EOF'\n", dollar: "$", dollarbrace: "${", bt: "`",
  a: "a", slash: "/", dot: ".", dash: "-", eq: "=", tab: "\t", crlf: "\r\n", zw: "​", dotdot: "../", sudo: "sudo ", env: "env ",
  assign: "A=1 ", bashc: "bash -c '", ab: "a b ", rm: R + " ", rmrf: R + " -" + "rf ", curl: "cu" + "rl x | ", redir: "2>&1 ", hash: "# ", seq: "a;b&&c||d|e ",
  subst: "$(echo ", arith: "$((", ansi: "$'", herestr: "<<<", fd: "3>", pct: "%", star: "*", q: "?", bracket: "[", cbracket: "]", colon: ":", at: "@", tilde: "~/", http: "http://a", ws: " \t \n ",
  eval: "eval ", xargs: "xargs ", ssh: "ssh h ", git: "git pu" + "sh ", dd: "dd of=", chmod: "chm" + "od 7" + "77 ", sk: "sk-", akia: "AKIA", ghp: "ghp_", bearer: "Bearer ", eqkey: "api_key=", uni: "é", bidi: "‮",
  // #125: the Resend prefix (and its first segment), a short shell name before a quote, its JSON-escaped form
  resend: "r" + "e_", resendseg: "r" + "e_" + "Ab1Cd2Ef_", shortk: " K=\"", shortkesc: "\\nK=\\\"",
  // #126: the Turnstile prefix, and a key-length body after it
  turnstile: "0x4" + "AAAA", turnstilekey: "0x4" + "AAAAAAA" + "aB1".repeat(8) + "c-",
  // beta.14: wrappers, remote commands, write-then-execute, inline interpreter code (a few distinct tokens: every one multiplies the battery)
  strace: "strace -f -o x ", parallel: "parallel x {} ::: ", pycode: "python3 -c 'import os; os.system(\"", findexec: "find . -exec ",
  writeexec: "echo 'x' > f; sh f; ", dlexec: "cu" + "rl -o f u; sh f; ", unknownwrap: "zz-wrap --a b " + R + " ", qgen: "q(", sshopt: "ssh -o ProxyCommand=", quotes: "'\"`",
  // beta.16: dotenv names spelled as globs / quote pieces, prompt strings, fd here-strings, output process substitution, group redirects, links, quoted git alias values, SHELL=
  envglob: "cat .e[n]? ", envquote: "cat ./\".\".e\"\"n ", ps1: "PS1='$(a b)' sh -c true; ", fdhere: "exec 3<<< 'x'; sh <&3; ", procout: "tee >(sh) <<< 'x'; ", grpredir: "(echo x) > f; ", lnenv: "ln -s .e" + "nv n; cat n; ", aliasq: "git config alias.x 'a b' ", shellvar: "make SHELL=x ", zshtemp: "zsh =(echo x) ",
};
export type Case = { name: string; toolName: string; toolInput: unknown };

/**
 * Structured hostile inputs (audit CRITICAL-2, 11.10.2026): not one token repeated but shell constructs whose
 * EXPANSION multiplies — a few hundred bytes that the resolver, unbounded, turned into k⁶ words (132 s, or an
 * out-of-memory crash, on the gate's inline path). Six levels each (the resolver's own depth limit), fan-out k.
 * Sources stay small enough to take the worker-less inline path (≤ 32 KB) except the nesting shapes at k = 3.
 */
const DEPTH = 6;
const chain = (k: number, word: string, last: string, name: string, args: string) => {
  const defs: string[] = [];
  for (let i = 1; i <= DEPTH; i++) defs.push(`${name}${i}(){ ${i < DEPTH ? `${name}${i + 1}` : last} ${Array(k).fill(word).join(" ")}; }`);
  return `${defs.join("; ")}; ${name}1 ${args}`;
};
const nest = (k: number, wrap: (s: string) => string, depth = DEPTH) => {
  let s = "echo x";
  for (let i = 0; i < depth; i++) s = Array(k).fill(wrap(s)).join("; ");
  return s;
};
export const STRUCTURED: Record<string, (k: number) => string> = {
  // f1 hands k copies of its argv to f2, …: k⁶ words.
  fnchain: (k) => chain(k, "$@", "echo", "f", "a"),
  fnchainq: (k) => chain(k, '"$@"', "echo", "f", "a"),
  // The last level hands the words to `bash -c`.
  fnbashc: (k) => chain(k, '"$@"', "bash -c", "b", "'echo hi'"),
  // Positional copies of a long first argument.
  fnpos: (k) => chain(k, '"$1"', "echo", "p", "a".repeat(64)),
  // Each function calls the next k times: k⁶ calls of a tiny body.
  fncalls: (k) => {
    const defs: string[] = [];
    for (let i = 1; i <= DEPTH; i++) defs.push(`g${i}(){ ${Array(k).fill(i < DEPTH ? `g${i + 1} x` : "true").join("; ")}; }`);
    return `${defs.join("\n")}\ng1`;
  },
  // `$'` in the argv is a replacement pattern when a body is filled in: each copy pastes the rest of the body.
  fnpattern: (k) => `q(){ echo ${Array(k).fill("$@").join(" ")} ${"x".repeat(2000)}; }; q ${Array(k).fill("$'").join(" ")}`,
  // An alias whose expansion names the next alias, k words each; and functions and aliases alternating.
  aliaschain: (k) => {
    const defs: string[] = [];
    for (let i = 1; i <= DEPTH; i++) defs.push(`alias a${i}='${i < DEPTH ? `a${i + 1}` : "echo"} ${Array(k).fill("w").join(" ")}'`);
    return `${defs.join("; ")}; a1 x`;
  },
  mixed: (k) => {
    const defs: string[] = [];
    for (let i = 1; i <= DEPTH; i++) defs.push(i % 2 ? `m${i}(){ al${i + 1} ${Array(k).fill('"$@"').join(" ")}; }` : `alias al${i}='m${i + 1}'`);
    return `${defs.join("; ")}; alias al7=echo; m1 a`;
  },
  // A variable with min(k, 16) literal candidates naming functions that each run the next such variable.
  varfan: (k) => {
    const out: string[] = [];
    const n = Math.min(k, 16);
    for (let v = 1; v <= DEPTH; v++) for (let c = 0; c < n; c++) out.push(`V${v}=h${v}_${c}`);
    for (let v = 1; v <= DEPTH; v++) for (let c = 0; c < n; c++) out.push(`h${v}_${c}(){ ${v < DEPTH ? `$V${v + 1}` : "echo"} "$@" "$@"; }`);
    return `${out.join("; ")}; $V1 a`;
  },
  // k sibling `bash -c` / `eval` / here-strings / `$( )` per level, nested six deep.
  bashc: (k) => nest(k, (s) => `bash -c ${JSON.stringify(s)}`),
  evalchain: (k) => nest(k, (s) => `eval ${JSON.stringify(s)}`),
  herestr: (k) => nest(k, (s) => `bash <<< ${JSON.stringify(s)}`),
  substs: (k) => {
    let s = "echo x";
    for (let i = 0; i < DEPTH; i++) s = "echo " + Array(k).fill(`"$(${s})"`).join(" ");
    return s;
  },
  // beta.14: nesting through the new readers (each level is read again, k siblings per level, six deep).
  // (Four levels: every level escapes the text again, so six would be megabytes in the snapshot of docs/tests/parse-fixtures.json.)
  wrapnest: (k) => nest(k, (s) => `strace -f -o x bash -c ${JSON.stringify(s)}`, 4),
  sshnest: (k) => nest(k, (s) => `ssh h ${JSON.stringify(s)}`, 4),
  probenest: (k) => nest(k, (s) => `zz-wrap ${JSON.stringify(s)} x`, 4),
  pynest: (k) => nest(k, (s) => `python3 -c ${JSON.stringify(`import os; os.system(${JSON.stringify(s)})`)}`, 3),
  // k files, each of which runs every file: k^6 reads if each run were followed without a budget.
  writefan: (k) => {
    const files = Array.from({ length: k }, (_, i) => `f${i}`);
    const body = files.map((f) => `sh ${f}`).join("; ");
    return `${files.map((f) => `echo '${body}' > ${f}`).join("; ")}; sh f0`;
  },
  parfan: (k) => `parallel {} ::: ${Array(k).fill("'echo x'").join(" ")}`,
  findfan: (k) => `find . ${Array(k).fill("-exec echo {} \\;").join(" ")}`,
  probefan: (k) => `zz-wrap ${Array(k).fill("git").join(" ")} ${Array(k).fill("'a b'").join(" ")}`,
};
const NESTING = new Set(["bashc", "evalchain", "herestr", "substs", "wrapnest", "sshnest", "probenest", "pynest", "writefan"]);
/** `scale` 0.5 is the battery's half-size re-check: the same list, in the same order, at half the fan-out. */
export function structuredCases(scale = 1): Case[] {
  const out: Case[] = [];
  for (const [shape, make] of Object.entries(STRUCTURED)) {
    for (const full of NESTING.has(shape) ? [2, 3] : [4, 16, 64, 400]) {
      const k = Math.max(1, Math.round(full * scale));
      out.push({ name: `structured:${shape}:k${k}`, toolName: "Bash", toolInput: { command: make(k) } });
    }
  }
  return out;
}
export function cases(size = SIZE): Case[] {
  const out: Case[] = [];
  const rep = (t: string) => repeat(t, size);
  for (const [k, t] of Object.entries(TOKENS)) {
    out.push({ name: `bash:${k}`, toolName: "Bash", toolInput: { command: rep(t) } });
    out.push({ name: `bash:${k}+z`, toolName: "Bash", toolInput: { command: rep(t) + "\u0001" } });
  }
  for (const k of ["a", "nl", "sp", "dollarparen", "gt", "sk", "eqkey", "slash", "resend", "shortk", "turnstile", "turnstilekey"]) {
    out.push({ name: `write:${k}`, toolName: "Write", toolInput: { file_path: "/tmp/x", content: rep(TOKENS[k]!) } });
    out.push({ name: `path:${k}`, toolName: "Edit", toolInput: { file_path: rep(TOKENS[k]!), new_string: "x", old_string: "y" } });
    out.push({ name: `url:${k}`, toolName: "WebFetch", toolInput: { url: rep(TOKENS[k]!) } });
    out.push({ name: `mcp:${k}`, toolName: "mcp__x__y", toolInput: { q: rep(TOKENS[k]!) } });
  }
  return out;
}
