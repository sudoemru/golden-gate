/**
 * The shell half of the secret lockdown (secret-lockdown.ts): does this command text put the content
 * of a secret file in front of the agent?
 *
 * Quote-aware parse -> segments (`; | & ( )` newline, `$(…)`, backticks) -> words. A segment that names
 * a secret file is judged by its VERB, default-deny: only verbs that cannot show content pass (ls, rm,
 * chmod, `git add`, cp/mv with the secret as DESTINATION, `ssh -i key`, `--env-file`, output redirects,
 * `source`). A quoted string is data (`grep "cat .env" x`, `git commit -m "…"`) unless the verb runs
 * it (`bash -c`, `eval`, `python -c`) or it holds `$(…)`/backticks — then its inside is judged too.
 */
import { homedir } from "node:os";
import { posix } from "node:path";
import { credentialsOnly, pathHitsSecret } from "./secret-paths.ts";
import { anyDirHoldsSecret, dirWideTargets, dumpsEnvironment, envHasNoCommand, findExecRoots, textDumpsEnvironment } from "./secret-dirwide.ts";

type Word = { v: string; /** quoted text holding whitespace/separators/substitution: the word is data or a nested command */ multi: boolean; sub: boolean };
type Seg = { words: Word[]; sub: boolean };
type Probe = { n: number };

const HARMLESS = new Set([
  "ls", "ll", "la", "stat", "test", "[", "[[", "rm", "unlink", "shred", "chmod", "chown", "chgrp", "touch", "mkdir", "rmdir",
  "echo", "printf", "cd", "pushd", "popd", "pwd", "realpath", "readlink", "dirname", "basename", "wc", "du", "df", "which", "type",
  "true", "false", ":", "source", ".", "direnv", "tee", "sleep", "unset", "set", "ssh-add", "ssh-keygen", "ssh-keyscan",
]);
const SHELL_KEYWORDS = new Set(["{", "!", "then", "do", "else", "elif", "if", "while", "until"]);
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "builtin", "nohup", "time", "nice", "exec", "stdbuf", "timeout", "xargs", "setsid", "ionice"]);
/** Verbs that run a string as a command line. */
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "eval", "watch", "su"]);
/** Verbs that run a string as a program: any secret name inside is a read waiting to happen. */
const INTERPRETERS = new Set(["python", "python3", "node", "nodejs", "deno", "bun", "ruby", "perl", "php", "lua", "osascript", "pwsh", "powershell"]);
const GIT_HARMLESS = new Set(["add", "rm", "status", "check-ignore", "ls-files", "commit", "push", "pull", "fetch", "mv", "restore", "checkout", "branch", "rev-parse", "config", "remote", "clone", "init", "tag", "stash", "switch", "merge", "rebase", "reset", "clean", "ls-tree", "update-index"]);
const GREPS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "zgrep"]);
/** Verbs whose quoted argument is a program that can read a file itself (`.read`, `readfile()`, `getline`). */
const QUERY_RUNNERS = new Set(["sqlite3", "sqlite", "duckdb", "litecli", "usql"]);
const AWKS = new Set(["awk", "gawk", "mawk", "nawk"]);
const SEDS = new Set(["sed", "gsed", "awk", "gawk", "mawk"]);
const DESTINATION_ONLY = new Set(["cp", "mv", "install", "ln", "rsync", "scp", "dd"]);
const SSH_LIKE = new Set(["ssh", "scp", "sftp", "rsync"]);
const EMITTERS = new Set(["echo", "printf", "realpath", "readlink", "dirname", "basename"]);
const GLOB_MASK: Record<string, string> = { "*": "\u0001", "?": "\u0002", "[": "\u0003" };

/** Quote-aware tokenizer: segments of words. Glob characters inside quotes are masked (the shell does not expand them). */
export function parseShell(cmd: string): Seg[] {
  const segs: Seg[] = [];
  let words: Word[] = [];
  let cur = "";
  let has = false; // a word is open (an empty quoted string still counts)
  let multi = false;
  let sub = false;
  let depth = 0;
  let tick = false;
  const endWord = (): void => { if (has) words.push({ v: cur, multi, sub }); cur = ""; has = false; multi = false; sub = false; };
  const endSeg = (): void => { endWord(); if (words.length) segs.push({ words, sub: depth > 0 || tick }); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const n = cmd[i + 1];
    if (c === "\\") { if (n !== undefined) { cur += n; has = true; i++; } continue; }
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      const body = end < 0 ? cmd.slice(i + 1) : cmd.slice(i + 1, end);
      cur += body.replace(/[*?[]/g, (m) => GLOB_MASK[m]); has = true;
      if (/[\s;|&()`$<>]/.test(body)) multi = true;
      i = end < 0 ? cmd.length : end;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let body = "";
      while (j < cmd.length && cmd[j] !== '"') {
        if (cmd[j] === "\\" && j + 1 < cmd.length) { body += cmd[j + 1]; j += 2; continue; }
        body += cmd[j++];
      }
      cur += body.replace(/[*?[]/g, (m) => GLOB_MASK[m]); has = true;
      if (/[\s;|&()`<>]|\$\(/.test(body)) multi = true;
      if (/\$\(|`/.test(body)) sub = true;
      i = j;
      continue;
    }
    if (c === "`") { endSeg(); tick = !tick; continue; }
    if (c === "$" && n === "(") { endSeg(); depth++; i++; continue; }
    if ((c === "<" || c === ">") && n === "(") { endSeg(); depth++; i++; continue; }
    if (c === "(") { endSeg(); depth++; continue; }
    if (c === ")") { endSeg(); if (depth > 0) depth--; continue; }
    if (c === ";" || c === "\n" || c === "|" || (c === "&" && n !== ">" && cmd[i - 1] !== ">" && cmd[i - 1] !== "<")) { endSeg(); continue; }
    if (c === " " || c === "\t" || c === "\r") { endWord(); continue; }
    cur += c; has = true;
  }
  endSeg();
  return segs;
}

const OUT_REDIRECT = /^(?:\d*|&)>>?\|?$/;
const IN_REDIRECT = /^\d*<(?![<(])(.*)$/;

function wordHits(w: string, home: string, cwd: string, probe: Probe): boolean {
  if (pathHitsSecret(w, home, cwd, probe)) return true;
  // `--env-file=.env`, `HEAD:.env`, `a,b`
  for (const p of w.split(/[=:,]/)) if (p && p !== w && pathHitsSecret(p, home, cwd, probe)) return true;
  return false;
}

/** Tokens of program text (python -c "…open('.env')…"): any of them naming a secret. */
function textHits(text: string, home: string, cwd: string, probe: Probe): boolean {
  return text.split(/[\s'"()[\]{},;=:<>|&`]+/).some((t) => t && pathHitsSecret(t, home, cwd, probe));
}

function segmentExposes(seg: Seg, home: string, cwd: string, probe: Probe, depthLeft: number): boolean {
  // redirects: an output target is a write; an input target is a read
  const body: Word[] = [];
  for (let i = 0; i < seg.words.length; i++) {
    const w = seg.words[i];
    if (!w.multi && OUT_REDIRECT.test(w.v)) { i++; continue; }
    if (!w.multi && /^(?:\d*|&)>>?\|?.+$/.test(w.v) && !w.v.startsWith("<")) continue;
    const im = !w.multi ? IN_REDIRECT.exec(w.v) : null;
    if (im) {
      const target = im[1] || seg.words[i + 1]?.v || "";
      if (!im[1]) i++;
      if (wordHits(target, home, cwd, probe)) return true;
      continue;
    }
    body.push(w);
  }
  // nested command lines inside double quotes: "$(cat .env)", "`cat .env`"
  for (const w of body) if (w.sub && depthLeft > 0 && parseShell(w.v.replace(/^[^$`]*/, "")).some((s) => judged(s, home, cwd, probe, depthLeft - 1))) return true;

  let i = 0;
  while (i < body.length && !body[i].multi && /^[A-Za-z_]\w*\+?=/.test(body[i].v)) {
    // `x=.env` on its own parks the path where no later check can follow it
    if (i === body.length - 1 && wordHits(body[i].v.slice(body[i].v.indexOf("=") + 1), home, cwd, probe)) return true;
    i++;
  }
  if (i >= body.length) return false;
  while (i < body.length && !body[i].multi && SHELL_KEYWORDS.has(body[i].v)) i++; // `{ env; }`, `! env`, `then env`
  while (i < body.length && WRAPPERS.has(posix.basename(body[i].v).toLowerCase())) {
    if (posix.basename(body[i].v).toLowerCase() === "env" && envHasNoCommand(body, i + 1) && !credentialsOnly()) return true; // `env`, `sudo env`, `env -i`: dumps the environment
    i++;
    while (i < body.length && (/^-/.test(body[i].v) || /^[A-Za-z_]\w*=/.test(body[i].v) || /^\d+[smhd]?$/.test(body[i].v))) i++;
  }
  if (i >= body.length) return false;
  const verb = posix.basename(body[i].v.replace(/^\\/, "")).toLowerCase();
  const args = body.slice(i + 1);

  // a string the verb RUNS: judged as a command line (shells) or as program text (interpreters)
  if (SHELLS.has(verb) && depthLeft > 0) {
    const c = args.findIndex((a) => !a.multi && /^-[A-Za-z]*c[A-Za-z]*$/.test(a.v));
    const lines = args.filter((a, k) => a.multi || k === c + 1).map((a) => a.v);
    if (verb === "eval" && args.length) lines.push(args.map((a) => a.v).join(" "));
    for (const l of lines) if (parseShell(l).some((s) => judged(s, home, cwd, probe, depthLeft - 1))) return true;
  }
  if (INTERPRETERS.has(verb)) {
    for (const a of args) if (a.multi && textHits(a.v, home, cwd, probe)) return true;
    if (!credentialsOnly() && textDumpsEnvironment(args.map((a) => a.v).join(" "))) return true; // prints the whole environment
  }
  // sqlite3 '.read FILE' / readfile('FILE'), awk 'getline < "FILE"': the file is named inside the program text
  if (QUERY_RUNNERS.has(verb)) for (const a of args) if (a.multi && textHits(a.v, home, cwd, probe)) return true;
  if (AWKS.has(verb)) for (const a of args) if (a.multi && /getline|system\s*\(|\|\s*"|>\s*"/.test(a.v) && textHits(a.v, home, cwd, probe)) return true;
  // environment dumps and directory-wide reads: judged by verb, whether or not a secret file is named
  if (!credentialsOnly() && dumpsEnvironment(verb, args)) return true;
  const walked = verb === "find" ? findExecRoots(args, (v) => HARMLESS.has(v), (v) => posix.basename(v).toLowerCase()) : dirWideTargets(verb, args);
  if (walked && anyDirHoldsSecret(walked, home, cwd)) return true;

  const hitIdx: number[] = [];
  args.forEach((a, k) => { if (!a.multi && wordHits(a.v, home, cwd, probe)) hitIdx.push(k); });
  // loading is not showing: `--env-file .env`, `ssh -i ~/.ssh/id_x`
  const prev = (k: number): string => (k > 0 ? args[k - 1].v : "");
  const loads = hitIdx.filter((k) => {
    const a = args[k].v;
    if (/^--?env-?file(=|$)/i.test(a) || /^--?env-?file$/i.test(prev(k))) return false;
    if (SSH_LIKE.has(verb) && (prev(k) === "-i" || /^-[iF]/.test(a) || /identityfile=/i.test(a))) return false;
    return true;
  });
  if (!loads.length) return false;

  if (verb === "git") {
    let k = 0;
    while (k < args.length && /^-/.test(args[k].v)) k += /^-[Cc]$|^--(?:git-dir|work-tree)$/.test(args[k].v) ? 2 : 1;
    return !GIT_HARMLESS.has(args[k]?.v ?? "");
  }
  if (DESTINATION_ONLY.has(verb)) {
    const last = args.length - 1;
    return loads.some((k) => k !== last || args.filter((a) => !a.v.startsWith("-")).length < 2);
  }
  if (verb === "find") return args.some((a) => /^-(?:exec|execdir|ok|okdir|fprint\w*|fls)$/.test(a.v));
  if (GREPS.has(verb) || SEDS.has(verb)) {
    // the first positional is the pattern/script unless -e/-f gave it
    let patGiven = false;
    let patIdx = -1;
    const isFlag = new Set<number>();
    for (let k = 0; k < args.length; k++) {
      const a = args[k].v;
      if (/^-(?:e|f)$|^--(?:regexp|file|expression)(?:=|$)/.test(a) || /^-[A-Za-z]*[ef]$/.test(a)) patGiven = true;
    }
    for (let k = 0; k < args.length; k++) {
      const a = args[k].v;
      if (a.startsWith("-") && !args[k].multi) {
        isFlag.add(k);
        if (/^-[A-Za-z]*[efmgtdABCT]$/.test(a) || /^--(?:glob|iglob|type|include|exclude|exclude-dir|max-count|file|regexp|expression|context|type-add)$/.test(a)) isFlag.add(k + 1);
      } else if (!patGiven && patIdx < 0 && !isFlag.has(k)) patIdx = k;
    }
    return loads.some((k) => k !== patIdx && !isFlag.has(k));
  }
  // inside $(…)/`…` the output becomes part of another command: a verb that merely prints the path still smuggles it
  if (HARMLESS.has(verb)) return seg.sub && EMITTERS.has(verb);
  return true; // default-deny: any other verb that names a secret file
}

/** Where a `cd`/`pushd` segment goes, as typed (`~/.ssh`, `.ssh`); null when the segment is not one or the target is not text. */
function cdTarget(seg: Seg): string | null {
  const w = seg.words;
  if (!w.length || !/^(?:cd|pushd)$/.test(w[0]!.v)) return null;
  const rest = w.slice(1).filter((x) => !(x.v.startsWith("-") && x.v.length > 1));
  if (!rest.length) return "~";
  const t = rest[0]!.v;
  return t === "-" || /[`$]\(/.test(t) ? null : t;
}

function cdResolve(target: string, from: string, home: string): string {
  const t = target === "~" ? home : target.startsWith("~/") ? home + target.slice(1) : target.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  return posix.normalize(t.startsWith("/") ? t : posix.join(from, t));
}

/**
 * The command with the constants it assigns substituted (`d=.ssh; cat ~/$d/id_rsa` -> `cat ~/.ssh/id_rsa`), so the
 * segment structure survives. An assignment anywhere counts (approximate on purpose: it only ever ADDS a text to
 * judge). Values that run something are skipped.
 */
export function substituteConstants(command: string): string | null {
  if (!command.includes("$") || !command.includes("=")) return null;
  const vars = new Map<string, string>();
  const expand = (v: string): string => v.replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a?: string, b?: string) => vars.get((a ?? b)!) ?? m);
  const ASSIGN = /(?:^|[;&|\n(])[ \t]*(?:export[ \t]+|declare[ \t]+(?:-x[ \t]+)?|local[ \t]+)?([A-Za-z_]\w*)(\+?)=("[^"`\\\n]*"|'[^'\n]*'|[^\s;&|()`"'\\]*)/g;
  let n = 0;
  for (const m of command.matchAll(ASSIGN)) {
    if (++n > 64) break;
    const raw = m[3]!;
    const val = expand(raw.startsWith('"') || raw.startsWith("'") ? raw.slice(1, -1) : raw);
    if (/\$\(|`/.test(val) || val.length > 4096) { vars.delete(m[1]!); continue; }
    vars.set(m[1]!, (m[2] ? vars.get(m[1]!) ?? "" : "") + val);
  }
  if (!vars.size) return null;
  let out = command;
  for (let round = 0; round < 3; round++) { const next = expand(out); if (next === out) break; out = next; }
  return out === command ? null : out;
}

/** The first segment that exposes a secret (for explain/test output), else null. */
export function exposingSegment(command: string, extra: string[] = [], home: string = homedir(), cwd: string = process.cwd()): string | null {
  const probe: Probe = { n: 0 };
  const texts = [command, ...extra];
  const subst = typeof command === "string" ? substituteConstants(command) : null;
  if (subst) texts.push(subst);
  for (const text of texts) {
    if (typeof text !== "string" || !text) continue;
    // `cd ~/.ssh && cat id_rsa`: a relative name is judged against every directory the command may have moved to
    // (all of them, not the last: a subshell's `cd` ends with it, and `cd -` is unknowable).
    const cwds = [cwd];
    for (const seg of parseShell(text.replace(/\\\r?\n/g, ""))) {
      for (const c of cwds) if (judged(seg, home, c, probe, 3)) return seg.words.map((w) => w.v).join(" ");
      const to = cdTarget(seg);
      if (to !== null) for (const c of [...cwds]) { const nx = cdResolve(to, c, home); if (!cwds.includes(nx) && cwds.length < 8) cwds.push(nx); }
    }
  }
  return null;
}

export function commandExposesSecret(command: string, extra: string[] = [], home: string = homedir(), cwd: string = process.cwd()): boolean {
  return exposingSegment(command, extra, home, cwd) !== null;
}

/** A segment judged on its own; `sub` segments (inside $(…)/backticks) also fail for verbs that merely print the path. */
function judged(seg: Seg, home: string, cwd: string, probe: Probe, depthLeft: number): boolean {
  if (segmentExposes(seg, home, cwd, probe, depthLeft)) return true;
  return false;
}
