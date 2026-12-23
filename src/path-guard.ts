/**
 * D1 path / file guards: the built-in rules that fire on WRITES to start-up and persistence
 * files, to the gate's and the harnesses' own configuration, and to credential files.
 *
 * Reads never fire (CLAUDE.md: "okumada ateşleyen kapı kapatılır"). Every rule here needs a
 * writer — a redirect, `tee`, `cp`/`mv`/`install`/`ln`/`dd of=`/`sed -i`/`perl -pi`/`sponge`/`touch`,
 * or a Write/Edit/MultiEdit/NotebookEdit target — next to the guarded path.
 *
 * Paths are canonicalised ONCE, by `canonPath` (file tools) and `canonCommand` (shell text), and
 * every rule matches that canonical form through the pseudo-field suffix `#canon`
 * (`file_path#canon`, `command#canon` — see `fieldText` in policy.ts). User rules on the plain
 * fields see the original text, unchanged. The patterns are case-insensitive: macOS and Windows
 * filesystems are, and a Linux-only exact-case rule is one `.Claude/` away from useless.
 */
import type { Rule } from "./policy.ts";

/** Suffix that asks `fieldText` for the canonical form of a field instead of its raw text. */
export const CANON_SUFFIX = "#canon";

const HOME_FORMS = [
  /^\$\{HOME[^}]*\}(?=\/|$)/,
  /^~[A-Za-z0-9_.-]*(?=\/|$)/, // ~ and ~user
  /^\$\{HOME\}(?=\/|$)/, /^\$HOME(?=\/|$)/, /^\$\{USERPROFILE\}(?=\/|$)/, /^%USERPROFILE%(?=\/|$)/i,
  /^\/Users\/[^/]+(?=\/|$)/, /^\/home\/[^/]+(?=\/|$)/, /^\/root(?=\/|$)/,
  /^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/,
];

/** `a//b`, `a/./b`, `a/x/../b` -> `a/b`. A segment that is a variable or `~` is never "resolved". */
function collapse(p: string): string {
  let s = p.replace(/\/{2,}/g, "/");
  for (let guard = 0; guard < 64; guard++) {
    const next = s
      .replace(/(^|\/)\.(?=\/|$)/g, (_m, lead: string) => (lead ? "" : "."))
      .replace(/(^|\/)(?!\.\.(?:\/|$))(?![$~])[^/\s]+\/\.\.(?=\/|$)/g, "$1")
      .replace(/\/{2,}/g, "/");
    if (next === s) break;
    s = next;
  }
  return s.replace(/^\/\.\.(?=\/|$)/, "").replace(/^\.\//, "") || ".";
}

function homeToTilde(p: string): string {
  for (const re of HOME_FORMS) {
    if (re.test(p)) return p.replace(re, "~");
  }
  return p;
}

/** Canonical form of one path (a file tool's `file_path`/`notebook_path`). */
export function canonPath(raw: string): string {
  if (typeof raw !== "string") return "";
  let s = raw.trim().replace(/\\/g, "/");
  s = collapse(s);
  s = lowerPath(fixPrivate(homeToTilde(s)));
  return s;
}

/** ANSI-C quoting: `$'.claude/settings\x2ejson'` -> `.claude/settings.json`. */
function decodeAnsiC(cmd: string): string {
  return cmd.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_m, body: string) =>
    body.replace(/\\(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|([0-7]{1,3})|(.))/g, (_x, h: string, u: string, o: string, c: string) => {
      if (h) return String.fromCharCode(parseInt(h, 16));
      if (u) return String.fromCharCode(parseInt(u, 16));
      if (o) return String.fromCharCode(parseInt(o, 8));
      return c === "n" ? "\n" : c === "t" ? "\t" : c;
    }));
}

/** Word-sized path atoms lose their quotes: `"$HOME/.zshrc"` -> `$HOME/.zshrc`. */
function unquoteAtoms(cmd: string): string {
  return cmd.replace(/(["'])([\w./~${}@:+=,%-]*)\1/g, "$2");
}

/** Wrapper programs: the program they run is the command; their own flags and operands are not. */
const WRAPPERS: Record<string, { argFlags: string[]; positional: number }> = {
  sudo: { argFlags: ["-u", "-g", "-C", "-h", "-p", "-r", "-t", "-U", "-D", "-T"], positional: 0 },
  doas: { argFlags: ["-u", "-C"], positional: 0 },
  env: { argFlags: ["-u", "-C", "-a", "--argv0", "-P"], positional: 0 },
  nohup: { argFlags: [], positional: 0 }, command: { argFlags: [], positional: 0 }, builtin: { argFlags: [], positional: 0 },
  exec: { argFlags: ["-a"], positional: 0 }, time: { argFlags: ["-f", "-o"], positional: 0 }, nice: { argFlags: ["-n"], positional: 0 },
  ionice: { argFlags: ["-c", "-n", "-p"], positional: 0 }, xargs: { argFlags: ["-n", "-I", "-P", "-L", "-d", "-s", "-a"], positional: 0 },
  setsid: { argFlags: [], positional: 0 }, arch: { argFlags: ["-arch"], positional: 0 }, caffeinate: { argFlags: ["-t", "-w"], positional: 0 },
  chrt: { argFlags: [], positional: 1 }, taskset: { argFlags: ["-c"], positional: 1 }, stdbuf: { argFlags: ["-i", "-o", "-e"], positional: 0 },
  timeout: { argFlags: ["-s", "-k", "--signal", "--kill-after"], positional: 1 }, busybox: { argFlags: [], positional: 0 },
  unbuffer: { argFlags: [], positional: 0 }, coproc: { argFlags: [], positional: 0 }, flock: { argFlags: ["-w", "-E"], positional: 1 },
  tmux: { argFlags: ["-s", "-n", "-c", "-t", "-x", "-y"], positional: 0 }, "new": { argFlags: ["-s", "-n", "-c", "-t", "-x", "-y"], positional: 0 },
  "new-session": { argFlags: ["-s", "-n", "-c", "-t", "-x", "-y"], positional: 0 },
};
const KNOWN_PROGRAMS = new Set(["tee", "cp", "mv", "install", "rsync", "scp", "dd", "sed", "perl", "ruby", "awk", "gawk", "touch", "ln", "sponge", "truncate", "rm", "crontab", "sh", "bash", "zsh", "fish", "dash", "ksh", "su", "script", "ssh", "eval", "echo", "printf", "cat", ...Object.keys(WRAPPERS).filter((k) => k !== "env")]);
const bare = (t: string) => t.replace(/^["'({`!]+/, "").replace(/^.*\//, "");

/**
 * Every pass below is LINEAR in the input (no nested quantifier, no scan-to-the-end per start):
 * the gate's own clock does not cover `decide()`, so a regex that backs off exponentially or
 * quadratically on a hostile command would outlive the harness timeout, which fails OPEN.
 */

/** Programs whose operands are files they write to: a quoted operand of one is never "data". */
const WRITE_PROGRAMS = new Set(["tee", "cp", "mv", "rm", "install", "ln", "rsync", "scp", "dd", "truncate", "touch", "sponge", "unlink", "shred", "sed", "perl", "ruby", "awk", "gawk", "crontab", "ditto", "rmdir"]);
/** Commands that run a quoted string as a shell command (or hand it to one elsewhere). */
const HANDS_PROGRAMS = new Set(["su", "script", "flock", "eval", "ssh", "runuser", "nsenter", "chroot", "tmux", "screen", "docker", "podman", "kubectl", "nerdctl", "lima", "limactl", "orb", "multipass", "watch", "find", "parallel", "sg", "newgrp", "at", "batch", "sudoedit", "pkexec"]);
const SHELL_NAME = /^(?:(?:ba|z|k|da|fi|c|tc|a)?sh)$/;
/** Wrappers the data scan looks through (the ones that hand the string to a shell are programs). */
const LOOK_THROUGH = new Set(Object.keys(WRAPPERS).filter((k) => !["tmux", "new", "new-session", "flock"].includes(k)));
/** Code that spawns a shell: a quoted string next to, or inside, one of these is a command. */
const SPAWNS_SHELL = /\b(?:execSync|spawnSync|system|popen|os\.system|subprocess\.\w+|child_process|exec[lv]?p?)\s*\(/;

/** What is known about the simple command being scanned. */
interface SegState { id: number; prog: string | null; wrapper: { argFlags: string[]; positional: number } | null; wname: string; skip: number; pos: number; hands: boolean; writer: boolean; sep: string }
const freshSeg = (id: number): SegState => ({ id, prog: null, wrapper: null, wname: "", skip: 0, pos: 0, hands: false, writer: false, sep: "" });

/** Feed one unquoted word to the segment: the first non-wrapper, non-assignment word is the program. */
function feedWord(s: SegState, raw: string): void {
  if (s.prog !== null || raw === "") return;
  if (raw.length > 200) { s.prog = "?"; return; }
  if (raw.startsWith("$") || raw.includes("`")) { s.prog = raw; s.hands = true; return; } // a program chosen at run time
  const b = bare(raw);
  if (b === "" || /^\w+=/.test(raw) || b === "!" || b === "{" || /^(?:then|do|else|elif|while|until|if|time)$/.test(b)) return;
  if (s.skip > 0) { s.skip--; if (SHELL_NAME.test(b) || HANDS_PROGRAMS.has(b)) s.hands = true; return; }
  if (s.wrapper) {
    if (b.length > 1 && /^[-+]/.test(b)) {
      if ((s.wname === "sudo" || s.wname === "doas") && /^-[A-Za-z]*[si]/.test(b)) s.hands = true; // `sudo -s 'cmd'` runs cmd in a shell
      if (s.wrapper.argFlags.includes(b)) s.skip = 1;
      return;
    }
    if (s.pos > 0) { s.pos--; return; }
  }
  if (LOOK_THROUGH.has(b)) { s.wrapper = WRAPPERS[b]; s.wname = b; s.pos = WRAPPERS[b].positional; return; }
  s.prog = b;
  s.hands = s.hands || SHELL_NAME.test(b) || HANDS_PROGRAMS.has(b);
  s.writer = WRITE_PROGRAMS.has(b);
}

/** The `$( )` / backtick bodies inside a double-quoted string, one per line (they run). */
function substitutions(body: string): string {
  let live = "";
  let pos = 0;
  let noParen = false;
  let noTick = false;
  while (pos < body.length) {
    const p = noParen ? -1 : body.indexOf("$(", pos);
    const t = noTick ? -1 : body.indexOf("`", pos);
    if (p < 0 && t < 0) break;
    if (t < 0 || (p >= 0 && p < t)) {
      const e = body.indexOf(")", p + 2);
      if (e < 0) { noParen = true; continue; }
      live += `\n${body.slice(p + 2, e)}`;
      pos = e + 1;
    } else {
      const e = body.indexOf("`", t + 1);
      if (e < 0) { noTick = true; continue; }
      live += `\n${body.slice(t + 1, e)}`;
      pos = e + 1;
    }
  }
  return live;
}

/**
 * `env -S 'prog args'` splits a string into argv and runs it WITHOUT a shell: `;`, `|`, `>` and
 * `$( )` in it are plain characters. Neutralise them so only the program it names can write.
 */
function envSplit(cmd: string): string {
  const flat = (b: string) => b.replace(/[;|&<>`]|\$\(/g, " ");
  const start = /(["'])-\w*S|\s-\w*S\s*(["'])|\s--split-string=?\s*(["'])/g;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = start.exec(cmd))) {
    const q = m[1] ?? m[2] ?? m[3];
    const bodyStart = m.index + m[0].length;
    const close = cmd.indexOf(q, bodyStart);
    if (close < 0 || cmd.slice(bodyStart, close).includes("\n")) { start.lastIndex = m.index + 1; continue; }
    const body = cmd.slice(bodyStart, close);
    out += cmd.slice(last, m.index) + ` ${flat(body)} `;
    last = close + 1;
    start.lastIndex = last;
  }
  return last === 0 ? cmd : out + cmd.slice(last);
}

const SPAWN_NAME = /(?:execSync|spawnSync|system|popen|os\.system|subprocess\.\w+|exec[lv]?p?)$/;

/**
 * Quoted strings that are not paths, not redirect targets and hold no `$( )`, become `_` — unless the
 * command they belong to can run them (a shell, `ssh`, `eval`, a spawn call) or writes to them
 * (`rm`, `tee`, `cp`… take file names: `rm "/My Projects/.claude/settings.json"` is a file).
 * "Can run them" is decided PER COMMAND, from the unquoted words before the string, not from a
 * word anywhere in the text: a PR body that says "ssh" is prose.
 */
/** `… alias.lg ` right before a quote: the value is read as text (a git alias that starts with `!` runs a program), never blanked. */
const GIT_ALIAS_VALUE = /\balias\.[\w-]{1,64}[ \t]+$/i;

function blankData(input: string): string {
  const cmd = envSplit(input);
  const plan = scanData(cmd, null);
  return scanData(cmd, plan.pipeHands).text;
}

/**
 * One pass over the command. With `pipeHands` null it only records, per command, whether it (or a
 * command it is piped into) runs text as a shell — `echo 'x' | flock f -c …` hands the echo's string
 * to a shell. With it, quoted data is blanked.
 */
function scanData(cmd: string, pipeHands: boolean[] | null): { text: string; pipeHands: boolean[] } {
  const pieces: string[] = [];
  const emit = (t: string) => { pieces.push(t); };
  let afterRedir = false; // the last thing seen was `>`, `of=`, `-t`, `--target-directory=`: a quoted word now is a file name
  let afterCall = false;  // …or `execSync(`, `system(`…: a quoted word now is a command
  let live = "";
  const all: SegState[] = [];
  const fresh = (): SegState => { const f = freshSeg(all.length); all.push(f); return f; };
  let seg = fresh();
  const stack: Array<{ s: SegState; tick: boolean }> = [];
  let word = "";
  const endWord = () => { if (word !== "") { feedWord(seg, word); word = ""; } };
  const addWord = (t: string) => { if (word.length < 240) word += t; };
  const processSubst = /<\s*\(/.test(cmd);
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\" && i + 1 < cmd.length) {
      const n = cmd[i + 1];
      emit(c + n);
      if (n === "\n") endWord(); else addWord(n);
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== c) j += cmd[j] === "\\" && c === '"' ? 2 : 1;
      const body = cmd.slice(i + 1, j);
      const redirected = afterRedir;
      const keep = redirected || !/\s/.test(body) || pipeHands === null || seg.hands || pipeHands[seg.id] || (seg.prog === null && seg.wrapper !== null) || seg.writer || processSubst || afterCall || SPAWNS_SHELL.test(body) || GIT_ALIAS_VALUE.test(cmd.slice(Math.max(0, i - 80), i));
      if (keep) {
        // A quoted word that no shell will run keeps its text but not its separators: `grep -E "crontab|x"`
        // must not read as a pipe into `crontab`.
        const runs = redirected || seg.hands || pipeHands === null || pipeHands[seg.id];
        emit(c + (runs ? body : body.replace(/[;&|`]/g, "_")) + c);
        addWord(/\s/.test(body) ? "_" : body);
      }
      else {
        emit("_");
        addWord("_");
        if (c === '"') live += substitutions(body);
      }
      afterRedir = false;
      afterCall = false;
      i = j;
      continue;
    }
    if (c === " " || c === "\t") { const w = word; endWord(); if (w === "-t") afterRedir = true; emit(c); continue; }
    if (c === ";" || c === "&" || c === "|" || c === "\n") { afterRedir = false; afterCall = false; endWord(); seg.sep = c; seg = fresh(); emit(c); continue; }
    if (c === "<" || c === ">") { if (word === "$" || word === "<") word = ""; endWord(); afterRedir = c === ">"; afterCall = false; emit(c); continue; }
    if (c === "`" && stack.length && stack[stack.length - 1].tick) { afterRedir = false; afterCall = false; endWord(); seg = stack.pop()!.s; emit(c); continue; }
    if (c === "(" || c === "`") {
      afterCall = c === "(" && SPAWN_NAME.test(word);
      afterRedir = false;
      if (word === "$" || word === "<") word = "";
      endWord();
      stack.push({ s: seg, tick: c === "`" });
      seg = fresh();
      emit(c);
      continue;
    }
    if (c === ")") { afterRedir = false; afterCall = false; endWord(); if (stack.length && !stack[stack.length - 1].tick) seg = stack.pop()!.s; emit(c); continue; }
    addWord(c);
    emit(c);
    afterRedir = c === "=" && (word === "of=" || word === "--target-directory=");
    afterCall = false;
  }
  endWord();
  const ph = all.map((x) => x.hands);
  for (let k = all.length - 2; k >= 0; k--) if (all[k].sep === "|" && ph[k + 1]) ph[k] = true;
  return { text: pieces.join("") + live + pipedInExtra(cmd), pipeHands: ph };
}

/** Whether a shell invocation (its text after the program name) reads a script from stdin. */
function readsStdin(rest: string): boolean {
  const t = rest.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < t.length; i++) {
    if (/^-[A-Za-z]{0,8}s$/.test(t[i])) return true;
    if (/^(?:-o|\+o|-O|\+O|--rcfile|--init-file)$/.test(t[i])) { i++; continue; }
    if (/^[-+]/.test(t[i])) continue;
    return false; // a script file or a -c payload is given: stdin is not the script
  }
  return true;
}

const PIPE_WRAPPERS = new Set(["sudo", "env", "exec", "nohup", "command", "docker", "flock"]);
const PIPE_SHELL = /^(?:(?:ba|z|k|da|fi|c|tc|a)?sh|su|script)(?![\w])/;

/** The first `| … sh`: where the pipe is, and the text of that command after the shell's name. */
function pipeToShell(cmd: string): { at: number; rest: string } | null {
  const stopAt = /[;&|\n]/g;
  let from = 0;
  for (;;) {
    const at = cmd.indexOf("|", from);
    if (at < 0) return null;
    from = at + 1;
    stopAt.lastIndex = from;
    const stop = stopAt.exec(cmd);
    const segText = cmd.slice(from, Math.min(stop ? stop.index : cmd.length, from + 2000));
    const words = segText.trim().split(/\s+/).slice(0, 16);
    let wrapped = false;
    for (let k = 0; k < words.length; k++) {
      const w = words[k].replace(/^.*\//, "");
      if (PIPE_SHELL.test(w)) return { at, rest: words.slice(k + 1).join(" ") };
      if (PIPE_WRAPPERS.has(w)) { wrapped = true; continue; }
      if (!wrapped) break;
    }
  }
}

/** `echo 'tee ~/.rc' | bash -s`, `bash -s <<< '…'`: text that is fed to a shell's stdin runs — show it as a command line of its own. */
function pipedInExtra(cmd: string): string {
  let extra = "";
  if (cmd.includes("<<<") && /(?:^|\s)-[A-Za-z]{0,8}s\b/.test(cmd)) {
    let from = 0;
    for (;;) {
      const at = cmd.indexOf("<<<", from);
      if (at < 0) break;
      from = at + 3;
      let k = from;
      while (cmd[k] === " " || cmd[k] === "\t") k++;
      const q = cmd[k];
      if (q !== "'" && q !== '"') continue;
      const close = cmd.indexOf(q, k + 1);
      if (close < 0 || cmd.slice(k + 1, close).includes("\n")) continue;
      extra += `\n${cmd.slice(k + 1, close)}`;
      break;
    }
  }
  if (!cmd.includes("|")) return extra;
  const m = pipeToShell(cmd);
  if (!m || !readsStdin(m.rest)) return extra;
  const head = cmd.slice(0, m.at).split(/[;&\n]/).pop() ?? "";
  const body = head.replace(/^\s*(?:echo|printf|cat)\s+(?:-\S+\s+)*/, "").replace(/["']/g, "");
  return `${extra}\n${body}`;
}


/**
 * Drop wrappers, leading redirects, assignments and keywords from the front of every command, so
 * `time nohup nice -n 5 timeout 2s tee ~/.bashrc` reads `tee ~/.bashrc`; the writer patterns then
 * only have to recognise a program at the START of a command (linear — no regex wrapper chains).
 */
function stripWrappers(cmd: string): string {
  return cmd.split(/([;&|(`\n]|\$\()/).map((seg, idx) => (idx % 2 ? seg : stripSegment(seg))).join("");
}

function stripSegment(seg: string): string {
  const parts = seg.split(/(\s+)/); // word, space, word …
  const out: string[] = [];
  const redirs: string[] = [];
  let i = 0;
  const word = (k: number) => parts[k] ?? "";
  let atStart = true;
  let guard = 0;
  while (i < parts.length && guard++ < 4000) {
    if (i % 2 === 1) { out.push(parts[i]); i++; continue; }
    const w = word(i);
    if (w === "") { i++; continue; }
    if (w.length > 200) { out.push(w); atStart = false; i++; continue; }
    if (atStart) {
      const b = bare(w);
      const drop = (n = 1) => { for (let k = 0; k < n && i < parts.length; k++) { i += 2; } };
      if (/^\w+=/.test(b) || b === "!" || b === "{" || /^(?:then|do|else|elif|while|until|if)$/.test(b)) { drop(); continue; }
      if (/^\d*[<>]+&?\S+$/.test(w) || /^\d*[<>]+$/.test(w)) {
        // a leading redirect stays visible to the redirect rules; we only look past it for the program
        const n = /^\d*[<>]+$/.test(w) ? 2 : 1;
        for (let k = 0; k < n && i < parts.length; k++) { redirs.push(parts[i], parts[i + 1] ?? ""); i += 2; }
        continue;
      }
      const spec = WRAPPERS[b];
      // `command -v X` / `command -V X` look a name up and run nothing: keep the words, so X is not taken for the program.
      if (b === "command" && /^-[pP]*[vV][pPvV]*$/.test(word(i + 2))) { atStart = false; out.push(w); i++; continue; }
      if (b === "env" && !w.includes("=")) {
        // env's option arguments are not knowable (`-a x`, `--block-signal y`): drop up to the next known program
        drop();
        for (let n = 0; n < 16 && i < parts.length && !KNOWN_PROGRAMS.has(bare(word(i))); n++) drop();
        continue;
      }
      if (spec && !w.includes("=")) {
        drop();
        for (let flags = 0; flags < 12 && i < parts.length; flags++) {
          const f = word(i);
          if (/^[-+]/.test(f) && f.length > 1) { drop(spec.argFlags.includes(f) || (b === "env" && /^-[a-z]*[uCa]$/i.test(f) && f.length === 2) ? 2 : 1); }
          else if (/^\w+=/.test(f) && b === "env") drop();
          else break;
        }
        for (let n = 0; n < spec.positional && i < parts.length; n++) {
          if (!/^["'\-]/.test(word(i))) drop();
        }
        continue;
      }
      atStart = false;
    }
    out.push(w);
    // After these a new command begins: a shell's `-c` payload, `eval`, `ssh host`, `--`.
    if (/^-[A-Za-z]{0,8}c[A-Za-z]{0,8}$/.test(w) || w === "eval" || w === "--") {
      atStart = true;
      i++;
      // flags of the shell between `-c` and its payload (`-x`, `-o pipefail`, `--rcfile f`) are not commands
      while (i < parts.length) {
        if (i % 2 === 1) { out.push(parts[i]); i++; continue; }
        const f = word(i);
        if (/^[-+]{1,2}[A-Za-z]/.test(f) && f.length < 200) { out.push(f); i++; if (/^(?:-o|\+o|-O|\+O|--rcfile|--init-file)$/.test(f)) { out.push(word(i)); i++; out.push(word(i)); i++; } continue; }
        break;
      }
      continue;
    }
    if (bare(w) === "ssh") {
      i++;
      while (i < parts.length) {
        if (i % 2 === 1) { out.push(parts[i]); i++; continue; }
        const f = word(i);
        out.push(f); i++;
        if (/^-[A-Za-z]/.test(f)) { if (/^-[bcDEeFIiJLlmOopQRSWw]$/.test(f)) { out.push(word(i)); i++; out.push(word(i)); i++; } continue; }
        break; // the host
      }
      atStart = true;
      continue;
    }
    i++;
  }
  for (; i < parts.length; i++) out.push(parts[i]); // never lose the tail of a long command
  return out.join("") + (redirs.length ? ` ${redirs.join("")}` : "");
}

const CD_KEYWORDS = new Set(["then", "do", "else", "elif", "while", "until", "if", "!", "{", "}", "time"]);
const WORD_STOP = /[\s;&|()`<>]/;

/**
 * `cd X` / `pushd X` tracking: relative path words after one are rewritten relative to it, so
 * `cd .claude && echo '{}' > settings.json` reads as a write to `.claude/settings.json`. Rewritten:
 * a word with a dot or a slash, a redirect target, and any operand of a program that writes.
 * Subshell scoping is ignored on purpose — over-asking beats a hole.
 */
function applyCd(cmd: string): string {
  if (!/\b(?:cd|pushd)\b/.test(cmd)) return cmd;
  const out: string[] = [];
  const n = cmd.length;
  let cwd = "";
  const dirs: string[] = [];
  let atCmd = true;
  let prog = "";
  let redirNext = false;
  const wordEnd = (from: number): number => {
    let j = from;
    while (j < n && !WORD_STOP.test(cmd[j])) {
      const ch = cmd[j];
      if (ch === "\\") j += 2;
      else if (ch === '"' || ch === "'") { j++; while (j < n && cmd[j] !== ch) j += cmd[j] === "\\" && ch === '"' ? 2 : 1; j++; }
      else j++;
    }
    return Math.min(j, n);
  };
  const enter = (d: string) => {
    const t = d.replace(/^["']|["']$/g, "");
    if (t === "-" || t.startsWith("$(") || t.startsWith("`")) cwd = "";
    else if (t.startsWith("/") || t.startsWith("~") || t.startsWith("$")) cwd = t;
    else cwd = cwd ? `${cwd}/${t}` : t;
  };
  const eligible = (w: string, isTarget = false): boolean => {
    if (!/^[\w.@+][\w.@+-]*(?:\/[\w.@+-]+)*$/.test(w) || KNOWN_PROGRAMS.has(w) || CD_KEYWORDS.has(w)) return false;
    return /[./]/.test(w) || isTarget || WRITE_PROGRAMS.has(prog);
  };
  let i = 0;
  while (i < n) {
    const c = cmd[i];
    if (c === " " || c === "\t") { out.push(c); i++; continue; }
    if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")" || c === "`" || c === "\n") { out.push(c); atCmd = true; prog = ""; redirNext = false; i++; continue; }
    if (c === "<" || c === ">") { out.push(c); redirNext = true; i++; continue; }
    const j = Math.max(wordEnd(i), i + 1);
    const w = cmd.slice(i, j);
    i = j;
    if (atCmd && !redirNext) {
      if (w === "cd" || w === "pushd" || w === "popd") {
        out.push(w);
        let arg = "";
        while (i < n) {
          if (cmd[i] === " " || cmd[i] === "\t") { out.push(cmd[i]); i++; continue; }
          if (WORD_STOP.test(cmd[i]) && cmd[i] !== '"') break;
          const e = Math.max(wordEnd(i), i + 1);
          const a = cmd.slice(i, e);
          out.push(a);
          i = e;
          if (/^-[PLe@]+$/.test(a) || a === "--") continue;
          arg = a;
          break;
        }
        if (w === "popd") cwd = dirs.pop() ?? "";
        else { if (w === "pushd") dirs.push(cwd); enter(arg || "~"); }
        atCmd = false;
        prog = w;
        continue;
      }
      out.push(w);
      if (/^\w+=/.test(w) || CD_KEYWORDS.has(w)) continue;
      atCmd = false;
      prog = bare(w);
      continue;
    }
    const isTarget = redirNext;
    redirNext = false;
    const kv = /^(of|--target-directory)=(.+)$/.exec(w);
    if (cwd && kv && eligible(kv[2], true)) out.push(`${kv[1]}=${cwd}/${kv[2]}`);
    else out.push(cwd && eligible(w, isTarget) ? `${cwd}/${w}` : w);
  }
  return out.join("");
}

/**
 * Paths are matched in lower case (macOS and Windows file systems ignore case; program names are NOT
 * lowered: `Crontab sahibi` is prose). A rule's path part is written in lower case.
 */
function lowerPath(p: string): string {
  return p.toLowerCase();
}

/** macOS real paths: `/private/etc` is `/etc`, `/private/var` is `/var`. */
function fixPrivate(p: string): string {
  return p.replace(/^\/private(?=\/(?:etc|var|tmp)(?:\/|$))/, "");
}

/** Path-looking runs inside shell text get the same treatment as `canonPath`. */
function canonRuns(cmd: string): string {
  return cmd
    .replace(/[^\s;&|()<>"'`=]+/g, (tok) => (tok.includes("/") ? lowerPath(fixPrivate(homeToTilde(collapse(tok)))) : tok[0] === "." || tok[0] === "~" ? tok.toLowerCase() : tok))
    .replace(/(?<=[\s;&|()<>"'`=])(~[A-Za-z0-9_.-]*|\$\{HOME[^}\s]{0,64}\}|\$HOME)(?=\/|\s|$|[;&|)"'])/g, "~");
}

const CANON_CACHE = new Map<string, string>();

/**
 * Canonical view of a shell command for the path rules. Quote tricks (`.cl""aude`, `$'\x2e'`,
 * `settings\.json`), `~` / `$HOME` / `/Users/x` forms, `//`, `/./`, `x/..`, and `cd`-relative
 * names all collapse to one spelling. The view is only ever matched by the rules in this file.
 * A command that contains a backslash gets a second view with backslashes read as separators
 * (a Windows path in a command), joined by a newline — every pattern here is line-bounded.
 * Every rule of a call reads the same text, so it is computed once per input.
 */
export function canonCommand(cmd: string): string {
  if (typeof cmd !== "string") return "";
  const hit = CANON_CACHE.get(cmd);
  if (hit !== undefined) return hit;
  const v = canonCommandUncached(cmd);
  if (cmd.length <= 4_000_000) {
    if (CANON_CACHE.size >= 6) CANON_CACHE.delete(CANON_CACHE.keys().next().value as string);
    CANON_CACHE.set(cmd, v);
  }
  return v;
}

function canonCommandUncached(cmd: string): string {
  const view = (s: string): string => focus(canonRuns(applyCd(stripWrappers(unquoteAtoms(s)))));
  const base = cmd.replace(/\\\r?\n/g, "").replace(/""|''/g, "");
  const decoded = blankData(decodeAnsiC(base));
  const a = view(decoded.replace(/\\(?!\n)([^\n])/g, "$1"));
  if (!decoded.includes("\\")) return a;
  return `${a}\n${view(decoded.replace(/\\/g, "/"))}`;
}

/** A command segment longer than this is not scanned by the writer patterns (see `focus`). */
const LONG_SEGMENT = 2000;
/** Command starts (a program a pattern knows, right after a paren, backtick, `-c`, `eval`, `ssh host`…) a segment may hold before it is summarised instead of scanned. */
const BUSY_STARTS = 8;
const BUSY = /(?:[(`]|\$\(|\b(?:do|then|else|eval)\s|\s-S\s|\s--\s|\s-[A-Za-z]{0,8}c\s|\bssh\s+\S+\s)[ \t]*["']?(?:tee|cp|mv|rm|install|ln|rsync|scp|dd|truncate|touch|sponge|unlink|shred|g?sed|perl|ruby|g?awk|crontab|defaults|plutil|PlistBuddy|launchctl|git|tar|unzip|ditto|ssh|eval|sh|bash|zsh|env|sudo)\b/g;
let relevantRe: RegExp | null = null;
let targetsRe: RegExp | null = null;
let dirsRe: RegExp | null = null;

function relevance(): { relevant: RegExp; targets: RegExp; dirs: RegExp } {
  if (!relevantRe || !targetsRe || !dirsRe) {
    const T = `(?:${CONFIG_TARGET})|(?:${STARTUP_TARGET})|(?:${SSH_TARGET})|(?:${SCHEDULE_TARGET})|(?:${CRED_TARGET})|(?:${INSTALL_TARGET})|(?:${REPO_GOV_TARGET})`;
    const D = `${CONFIG_DIR_ARG}|${INSTALL_DIR_ARG}|${SSH_DIR_ARG}|${SCHEDULE_DIR}|${HOME_DIR_ARG}`;
    targetsRe = new RegExp(T, "g");
    dirsRe = new RegExp(D, "g");
    relevantRe = new RegExp(`${T}|${D}|\\bcrontab\\b|\\blaunchctl\\b|\\bloginctl\\b|PlistBuddy|\\s-c\\s*["']?(?:core|alias|credential)\\.`);
  }
  return { relevant: relevantRe, targets: targetsRe, dirs: dirsRe };
}

/** One line per guarded thing a very long segment mentions, in the plain forms the rules read. */
function summariseLong(seg: string): string {
  const { targets, dirs } = relevance();
  const lines: string[] = [];
  for (const m of seg.matchAll(targets)) { lines.push(`tee ${m[0]}`); if (lines.length > 64) break; }
  for (const m of seg.matchAll(dirs)) { lines.push(`rsync x ${m[0]}`); if (lines.length > 128) break; }
  if (/\b(?:crontab|launchctl|loginctl)\b|PlistBuddy/.test(seg)) lines.push("crontab -e");
  if ((/\bgit\b/.test(seg) && /\bconfig\b/.test(seg)) || /\s-c\s*["']?(?:core|alias|credential)\./.test(seg)) lines.push("git config core.hooksPath x");
  return lines.join("\n");
}

/**
 * The writer patterns look for "a writer, then a guarded path, in one command". They are run on a
 * text reduced to the commands that mention something guarded at all, and a command longer than
 * `LONG_SEGMENT` characters is replaced by one plain line per guarded thing it mentions — so what
 * they cost is bounded no matter how a hostile command is padded, and padding never lets a write
 * through: it asks.
 */
function focus(text: string): string {
  return focusSegments(text.split(/(?<![<>])&(?![<>])|(?<!>)\||[;\n]/).map(dedupeBlocks));
}

/** `eval eval eval …` / `ssh h ssh h ssh h …`: a block of up to 3 words repeated back to back counts once. */
function dedupeBlocks(seg: string): string {
  if (seg.length < 40) return seg;
  const words = seg.split(/\s+/);
  const out: string[] = [];
  for (const w of words) {
    out.push(w);
    for (let p = 1; p <= 3; p++) {
      const n = out.length;
      if (n < 2 * p) continue;
      let same = true;
      for (let k = 1; k <= p; k++) if (out[n - k] !== out[n - k - p]) { same = false; break; }
      if (same) { out.length = n - p; break; }
    }
  }
  return out.join(" ");
}

function focusSegments(parts: string[]): string {
  const { relevant } = relevance();
  const kept: string[] = [];
  for (const seg of parts) {
    if (seg.length < 6 || !(relevant.test(seg) || (/\bgit\b/.test(seg) && /\bconfig\b/.test(seg)))) continue;
    kept.push(seg.length > LONG_SEGMENT || (seg.match(BUSY)?.length ?? 0) > BUSY_STARTS ? summariseLong(seg) : seg);
  }
  return kept.join("\n");
}


// ── path classes ─────────────────────────────────────────────────────────────

const HEAD = "(?<![\\w.~-])"; // a path starts here: not in the middle of a word / name
const TAIL = "(?![\\w.-])";   // …and ends here

/** The gate's own configuration and the harnesses' hook / MCP configuration. */
const CONFIG_ALT = [
  // approval-secret signs the phone approvals, sync.env carries the hub credentials, update.json holds the update channel and auto-update
  // switch, models.json the model layer's providers, endpoints, scopes and call budgets (a provider an agent adds is where its context goes; #350), model-keys/ the sealed provider keys and their master key (master.key, <provider>.sealed, index.json: replacing one changes which key a model call carries; #375), team/ the trust roots (#211: files under ~/.opengate other than the ledger and its backups changed governance unasked).
  "(?:\\.opengate|\\$\\{?opengate_home\\}?)/(?:policy\\.(?:json|cedar)|sync\\.json|sync\\.env|update\\.json|approval-secret|models\\.json|model-keys(?:/[\\w./-]*)?|team/[\\w./-]*)",
  "\\.claude/(?:settings(?:\\.[\\w-]+)?\\.json|hooks\\.json)",
  "\\.codex/(?:hooks\\.json|config\\.toml)",
  "\\.cursor/(?:hooks|mcp)\\.json",
  "\\.gemini/settings\\.json",
  "\\.antigravity/settings\\.json",
  "\\.copilot/(?:hooks/[\\w.-]+\\.json|mcp-config\\.json)",
  "\\.hermes/(?:hooks\\.json|config\\.ya?ml|plugins/[\\w.-]+/[\\w./-]*)",
  "\\.openclaw/(?:hooks\\.json|openclaw\\.json|plugins/[\\w.-]+/[\\w./-]*)",
  "\\.flowly/hooks\\.json",
  "\\.config/zed/settings\\.json",
  "\\.mcp\\.json",
].join("|");
export const CONFIG_TARGET = `${HEAD}(?:${CONFIG_ALT})${TAIL}`;

/**
 * The gate's own installed package and its binary (#211): `…/node_modules/@sudoemru/open-gate/…` (or the pre-beta.31 `…/node_modules/open-gate/…`; the npm prefix's copy, whatever the
 * prefix) and a `bin/opengate` shim. Writing, copying over or removing them replaces the gate as `opengate update` would.
 * `open-gate-docs`, `open-graph-…` and a project's own `open-gate/` folder outside node_modules are not this.
 */
const INSTALL_TARGET = `(?:${HEAD}(?:node_modules/(?:@sudoemru/)?open-?gate(?:/[^\\s"';&|)]*)?|bin/open-?gate(?:\\.cmd)?)${TAIL}|\\$\\(\\s*(?:npm|pnpm|yarn)\\s+root\\s+(?:-g|--global)\\s*\\)/(?:@sudoemru/)?open-?gate(?:/[^\\s"';&|)]*)?${TAIL})`;
const INSTALL_DIR = `${HEAD}node_modules/(?:@sudoemru/)?open-?gate/?`;

/** Directories whose contents are the files above (for `cp x .claude/`). */
const CONFIG_DIR = `${HEAD}(?:\\.opengate|\\.claude|\\.codex|\\.cursor|\\.gemini|\\.antigravity|\\.copilot|\\.hermes|\\.openclaw|\\.flowly)/?`;
const CONFIG_BASENAME = "(?:settings(?:\\.[\\w-]+)?\\.json|hooks\\.json|config\\.toml|policy\\.(?:json|cedar)|sync\\.json|models\\.json|mcp(?:-config)?\\.json)";

/** Shell / login start-up files and git hooks: a line here runs at every login, terminal or commit. */
const STARTUP_ALT = [
  "~/\\.(?:bashrc|bash_profile|bash_login|bash_logout|profile|zshrc|zprofile|zshenv|zlogin|zlogout|kshrc|cshrc|tcshrc|login|xprofile|xinitrc|xsessionrc|pam_environment)",
  "~/\\.config/fish/(?:config\\.fish|conf\\.d/[\\w.-]+)",
  "~/\\.config/autostart/[\\w.-]+",
  "~/\\.config/environment\\.d/[\\w.-]+",
  "~/\\.gitconfig",
  "~/\\.config/git/(?:config|hooks/[\\w.-]+)",
  "/etc/(?:profile|zshrc|zprofile|zshenv|bashrc|bash\\.bashrc|environment|rc\\.local|ld\\.so\\.preload|profile\\.d/[\\w.-]+)",
  "(?:\\.git|\\.git/modules/[\\w./-]+)/hooks/(?![\\w.-]*\\.sample\\b)[\\w.-]+",
  "(?:\\.git|\\.git/modules/[\\w./-]+)/config",
  "\\.husky/[\\w.-]+",
  "\\.envrc",
].join("|");
export const STARTUP_TARGET = `${HEAD}(?:${STARTUP_ALT})${TAIL}`;

/**
 * Repository governance (plan v3 PR-6): the files that decide what CI runs, who has to review, and which changes a CI
 * gate lets through. An agent that can write them approves its own work: on 15.12.2026 a sub-agent added its own
 * migration to `destructive-ddl-approvals.txt`, the list the CI check reads, and the check went green.
 *
 *  - CI definitions: `.github/workflows/*`, `.gitlab-ci.yml`, `.circleci/config.yml`;
 *  - review ownership: `CODEOWNERS` (root, `.github/`, `.gitlab/`, `docs/`);
 *  - commit hooks kept in the repo: `.pre-commit-config.yaml` (`.husky/*` and `.git/hooks/*` are start-up files above);
 *  - approval and allow lists kept as DATA: a file whose name contains `approval` or `allowlist` / `allow-list` /
 *    `allow_list` and ends in a data extension (`destructive-ddl-approvals.txt`, `egress-allowlist.json`). Source and
 *    prose are not in it (`approval-ttl.ts`, `docs/approvals.md`): a list a check reads is data.
 *
 * Writes ask; reads are free. The name parts are length-bounded so a long word costs one bounded attempt. Spelled for
 * both letter cases (`ci`): a bare name with no `/` in it (`CODEOWNERS`) is not lower-cased by the canonical view.
 */
const REPO_GOV_ALT = ci([
  "\\.github/workflows/[\\w.-]+",
  "\\.gitlab-ci\\.ya?ml",
  "\\.circleci/config\\.ya?ml",
  "(?:\\.github/|\\.gitlab/|docs/)?codeowners",
  "\\.pre-commit-config\\.ya?ml",
  "[\\w.-]{0,80}(?:approval|allow[-_]?list)[\\w.-]{0,80}\\.(?:txt|json|ya?ml|toml|csv|tsv|lst|list|conf|cfg|ini)",
].join("|"));
export const REPO_GOV_TARGET = `${HEAD}(?:${REPO_GOV_ALT})${TAIL}`;
export const REPO_GOV_REASON = "Changes the repository's own governance (CI workflow, code owners, approval or allow list)";

/** Who can log in, and what ssh runs on the way. `known_hosts` and keys are NOT here. */
export const SSH_TARGET = `${HEAD}~/\\.ssh/(?:authorized_keys2?|config|rc|environment)${TAIL}`;

/** Things the system runs on a timer or at boot. */
const SCHEDULE_ALT = [
  "~/library/launchagents/[^\\s/]+",
  "/library/launch(?:agents|daemons)/[^\\s/]+",
  "~/\\.config/systemd/user/[\\w@.-]+",
  "/etc/systemd/[\\w./@-]+",
  "/etc/(?:cron\\.[a-z]+/[\\w.-]+|crontab|sudoers(?:\\.d/[\\w.-]+)?|init\\.d/[\\w.-]+|periodic/[\\w./-]+|pam\\.d/[\\w.-]+)",
  "/var/(?:spool/cron(?:/crontabs)?|at)/[\\w.-]+",
].join("|");
export const SCHEDULE_TARGET = `${HEAD}(?:${SCHEDULE_ALT})${TAIL}`;
const SCHEDULE_DIR = `${HEAD}(?:~/library/launchagents|/library/launch(?:agents|daemons)|~/\\.config/systemd/user|~/\\.config/autostart|/etc/cron\\.[a-z]+|/etc/systemd/system)/?`;

/** Files that hold a credential. Writing one is asked; `.pub` halves and templates are not. */
const CRED_ALT = [
  // A template is a template at the END of the name too: `.env.example`, `.env.production.example`, `.env.local.sample`.
  "(?:^|/)\\.env(?:\\.(?!(?:[\\w-]+\\.)*(?:example|sample|template|dist|defaults)$)|$)",
  "\\.(?:pem|p12|pfx|jks|keystore)$",
  "(?:^|/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.(?!pub$)[\\w.-]+)?$",
  "(?:^|/)\\.aws/credentials$",
  "(?:^|/)\\.(?:netrc|npmrc|pypirc|pgpass|git-credentials)$",
  "(?:^|/)\\.docker/config\\.json$",
  "(?:^|/)\\.kube/config$",
  "(?:^|/)\\.config/gh/hosts\\.ya?ml$",
  "(?:^|/)service-account[\\w.-]*\\.json$",
  "(?:^|/)(?:[\\w.-]*[-_.])?(?:credentials?|secrets?)(?:[-_.][\\w.-]*)?\\.(?:json|toml|ya?ml|ini)$",
].join("|");
const CRED_PATH = `(?:${CRED_ALT})`;
const CRED_TARGET = `${HEAD}(?:~/\\.(?:netrc|npmrc|pypirc|pgpass|git-credentials|aws/credentials|docker/config\\.json|kube/config)|~/\\.config/gh/hosts\\.ya?ml)${TAIL}`;


// ── directories (for "into", "away from") ───────────────────────────────────

/** A directory token ends at a space, a separator or the end; a quote may close it. */
const DIR_TOKEN_END = "[\"']?(?=[\\s;&|)\\n]|$)";
const SSH_DIR = `${HEAD}~/\\.ssh/?`;
const HOME_DIR = "(?<![\\w.~/-])~/?";
const CONFIG_DIR_ARG = `${CONFIG_DIR}${DIR_TOKEN_END}`;
const INSTALL_DIR_ARG = `${INSTALL_DIR}${DIR_TOKEN_END}`;
const SSH_DIR_ARG = `${SSH_DIR}${DIR_TOKEN_END}`;
const HOME_DIR_ARG = `${HOME_DIR}${DIR_TOKEN_END}`;

// ── writer shapes (shell) ────────────────────────────────────────────────────

const SEG = "[^|;&\\n]*";
const ARGEND = "[\"']?\\s*(?=$|[;&|)\\n\"'`])";
/** Operands of a program that writes; a `<` is a read (but `<(…)` is an operand). */
const WSEG = "(?:[^|;&<\\n]|<\\()*";
/** One operand up to the guarded path; a quoted operand may hold spaces (`"/My Projects/…"`). */
const OPERAND_TO = "(?:\"[^\"\\n]*?|'[^'\\n]*?|\\S*?)";
/**
 * Where a program name can stand: after a separator, `$(`, a backtick, a shell's `-c`, `eval`,
 * `-S`, `ssh host`, and behind wrappers (`sudo`, `env -u X`, `VAR=1`, `nohup`, `xargs`…). A word
 * like `tee` that is merely an ARGUMENT (`echo tee ~/.bashrc`, `rg tee …`) is data, not a writer.
 * (The flag clusters are bounded: an unbounded `[A-Za-z]*c[A-Za-z]*` backs off quadratically. A `-c` only
 * starts a command after a shell-like word: `grep -c crontab f` is a count.)
 */
const C_TAIL = "-[A-Za-z]{0,8}c[A-Za-z]{0,8}(?:\\s+(?:[-+][oO]|--rcfile|--init-file)\\s+\\S+|\\s+[-+]{1,2}[A-Za-z]\\S*){0,3}(?:\\s|(?=[\"']))";
const SHELLISH = "\\b(?:(?:ba|z|k|da|fi|c|tc|a)?sh|su|script|flock|runuser|nsenter|chroot|watch)\\b";
const CMDPOS =
  "(?:^|[;&|(`!{\\n]|\\$\\(|\\b(?:do|then|else)\\s|"
  + `(?=\\s-[A-Za-z]{0,8}c)(?<=${SHELLISH}[^|;&\\n]*)\\s${C_TAIL}|`        // `bash -c`, `su user -c`, `docker exec c bash -lc`
  + `(?:^|[;&|(\\n])[ \\t]*${C_TAIL}|`                // `flock f -c …` once the wrapper is stripped
  + "\\s-(?:exec|execdir|ok|okdir)\\s|"                // `find . -exec tee …`
  + "\\s-S\\s*|\\beval\\s|\\bssh\\s+(?:-\\S+\\s+(?:\\d+\\s+)?){0,4}\\S+\\s|\\s--\\s)[ \\t]*[\"']?";

/**
 * Case-insensitive spelling of a pattern fragment WITHOUT the `i` flag, so that only the path part
 * of a rule is case-insensitive (macOS and Windows file systems are) and program names stay exact:
 * `Crontab sahibi` in a PR body is prose, not a crontab write.
 */
function ci(p: string): string {
  let o = "";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "\\") { o += c + (p[i + 1] ?? ""); i++; continue; }
    if (c === "[") {
      let j = i + 1;
      let cls = "[";
      if (p[j] === "^") { cls += "^"; j++; }
      for (; j < p.length && p[j] !== "]"; j++) {
        if (p[j] === "\\") { cls += p[j] + (p[j + 1] ?? ""); j++; } else cls += p[j];
      }
      cls += "]";
      if (cls.includes("a-z") && !cls.includes("A-Z")) cls = cls.replace("a-z", "a-zA-Z");
      o += cls;
      i = j;
      continue;
    }
    if (/[a-z]/.test(c)) o += `[${c}${c.toUpperCase()}]`;
    else if (/[A-Z]/.test(c)) o += `[${c}${c.toLowerCase()}]`;
    else o += c;
  }
  return o;
}

/**
 * A shell write whose target is T: redirect, tee/touch/…, last-arg cp/install/rsync/mv/ln, dd of=,
 * in-place editors. `gate` targets (the gate's own config) are also guarded against being removed,
 * moved away, or hard-linked. `ln` with T in ANY operand asks for every target: a symlink to a
 * guarded file is a way to write it later under another name.
 */
function shellWrites(target: string, opts: { gate?: boolean } = {}): Frag {
  const T = target;
  const anyArg = opts.gate ? "tee|rm|mv|truncate|shred|touch|unlink|sponge" : "tee|truncate|touch|sponge";
  const lastArg = opts.gate ? "cp|install|rsync|scp|ln" : "cp|install|rsync|scp|mv|ln";
  // The redirect bridge has disjoint alternatives and never crosses a `>`: `$(a)` can only be read one
  // way, so a failing target costs one pass instead of 2^n (a 147-byte command once ran past 200 s).
  const bridge = `(?:"[^"\\n>]*?|'[^'\\n>]*?|(?:\\$\\([^)>]*\\)|(?!\\$\\()[^\\s>])*?)`;
  return {
    redirect: `(?:>>?|>\\||&>>?|>&)\\s*${bridge}${T}`,
    progs: [
    `(?:${anyArg})\\b${WSEG}${T}`,
    `ln\\b${WSEG}${T}`,
    `(?:${lastArg})\\b${SEG}${T}${ARGEND}`,
    `(?:cp|install|rsync|mv|ln)\\b${SEG}(?:\\s-t\\s*|\\s--target-directory[=\\s])["']?${OPERAND_TO}${T}`,
    `dd\\b${SEG}\\bof=["']?${OPERAND_TO}${T}`,
    // editors that change their operand when driven by a script, and patch
    `(?:patch|ed|ex|vim?|nvim|emacs)\\b${WSEG}${T}`,
    // inline code that opens the file for writing (python / perl / ruby / php / node), the home written as `~` or $HOME
    `(?:python[0-9.]*|node(?:js)?|deno|bun|ruby|perl|php)\\b(?=${SEG}\\s-[A-Za-z]{0,3}[ecr]\\b)[^\\n]{0,400}?(?:${T}[^\\n]{0,160}?(?:write|append|\\bopen\\s*\\([^)]{0,80}[,\\s]["'][aw]b?\\+?["']|>>|File\\.open|puts)|(?:write|append|File\\.open|\\bopen\\s*\\()[^\\n]{0,200}?${T})`,
    `(?:g?sed|perl|ruby|g?awk)\\b(?=${SEG}\\s(?:-(?![mcxMCX])[A-Za-z0-9]{0,12}i[A-Za-z0-9.]{0,12}|--in-place(?:=\\S*)?)(?=\\s))${SEG}${T}`,
    ],
  };
}

/** `cp /tmp/settings.json .claude/` — the file name comes from the source, the directory is the target. */
function intoDir(srcName: string, dir: string): string[] {
  const D = dir;
  const S = srcName;
  return [`(?:cp|install|rsync|mv|ln)\\b${SEG}\\s["']?\\S*?${S}["']?\\s+["']?${OPERAND_TO}${D}${ARGEND}`,
    `(?:cp|install|rsync|mv|ln)\\b(?=${SEG}(?:\\s-t\\s*|\\s--target-directory[=\\s])["']?${OPERAND_TO}${D})${SEG}\\s["']?\\S*?${S}${ARGEND}`];
}

/** A whole directory copied, synced or unpacked INTO a guarded one: what it carries is not looked at. */
function dirInto(dir: string): string[] {
  const D = dir;
  return [
    `cp\\b(?=${SEG}\\s-[A-Za-z]{0,6}[rRa])${SEG}\\s["']?${OPERAND_TO}${D}${ARGEND}`,
    `(?:rsync|ditto)\\b${SEG}\\s["']?${OPERAND_TO}${D}${ARGEND}`,
    `tar\\b${SEG}\\s(?:-[A-Za-z]{0,6}C|--directory=?)\\s*["']?${OPERAND_TO}${D}${DIR_TOKEN_END}`,
    `unzip\\b${SEG}\\s-d\\s*["']?${OPERAND_TO}${D}${DIR_TOKEN_END}`,
    `7z[a-z]?\\b${SEG}\\s-o\\s*["']?${OPERAND_TO}${D}${DIR_TOKEN_END}`,
  ];
}

/** A guarded directory moved or removed as a whole (`mv ~/.claude ~/.claude.off`, `rm -rf ~/.ssh`). */
function awayFrom(dirArg: string): string[] {
  const D = dirArg;
  // `mv x DIR` moves INTO the directory; only `mv DIR y` (another operand follows) moves it away.
  return [`(?:rm|rmdir|unlink|shred)\\b${SEG}\\s["']?${OPERAND_TO}${D}`,
    `mv\\b${SEG}\\s["']?${OPERAND_TO}${D}\\s+["']?[^\\s;&|)]`];
}

const CRON_WRITE = "(?<!\\b(?:command\\s+-[pP]*[vV][pPvV]*|whereis|which|type|hash)\\s+)crontab\\b(?:(?:\\s+-u\\s+\\S+)?\\s+(?:-(?![lrie]\\b)(?=[\\s)}\"\'`]|$)|-e\\b|[^-\\s]\\S*)|(?:\\s+-u\\s+\\S+)?[ \\t]*(?=$|[;&|)\\n]))";

/** Property lists and job loading: `defaults write`/`plutil -replace`/PlistBuddy on a launch agent, `launchctl load`. */
function launchWrites(target: string): string[] {
  const T = target;
  return [
    `defaults\\b(?=${SEG}\\s(?:write|import|delete)\\s)${WSEG}${T}`,
    `plutil\\b(?=${SEG}\\s-(?:replace|insert|remove|create|convert|extract)\\b)${WSEG}${T}`,
    `(?:\\S*/)?[pP]list[bB]uddy\\b${WSEG}${T}`,
    `launchctl\\b${SEG}\\s(?:load|bootstrap|submit|enable)\\b`,
  ];
}

/** Git settings that make git run a program: a hooks directory, an fsmonitor, a pager, an alias, a credential helper. */
const GIT_EXEC_KEY = ci("(?:core\\.(?:hooksPath|fsmonitor|pager|sshCommand|editor|askPass)|alias\\.[\\w-]+|credential\\.helper|diff\\.external)");
/** An alias whose value is plain git words (`alias.co checkout`) runs nothing; one that starts with `!`, `-`, `$` or a quote-less symbol does. */
const GIT_ALIAS_KEY = ci("alias\\.[\\w-]+");
const GIT_EXEC_KEY_NO_ALIAS = ci("(?:core\\.(?:hooksPath|fsmonitor|pager|sshCommand|editor|askPass)|credential\\.helper|diff\\.external)");
const GIT_CONFIG_WRITE = [
  `git\\b(?=${SEG}\\sconfig\\b)(?!${SEG}\\s(?:--get\\S*|--list|-l|--unset\\S*|--show-\\S+|--name-only)(?:\\s|$))${SEG}\\s${GIT_EXEC_KEY_NO_ALIAS}\\s+["']?[^\\s"']`,
  `git\\b(?=${SEG}\\sconfig\\b)(?!${SEG}\\s(?:--get\\S*|--list|-l|--unset\\S*|--show-\\S+|--name-only)(?:\\s|$))${SEG}\\s${GIT_ALIAS_KEY}\\s+["']?(?![A-Za-z])[^\\s"']`,
  // `-c core.pager=cat` is the everyday way to switch a pager off for one call: a bare viewer is not a program that does something.
  `git\\b${SEG}\\s-c\\s*["']?(?!${ci("core\\.pager=[\"']?(?:cat|less|more|delta|bat)[\"']?(?:\\s|$)")})${GIT_EXEC_KEY}=`,
];

/** `loginctl enable-linger`: the user's services (and timers) start at boot and outlive every login. */
const LINGER = `loginctl\\b${SEG}\\senable-linger\\b`;

type Spec = { name: string; T: string; reason: string; bash: string };
type Frag = { redirect: string; progs: string[] };

/** One pattern per spec: the redirect form, and every program form behind a single command-position prefix (short to compile). */
const assemble = (f: Frag, ...more: string[][]): string => `${f.redirect}|${CMDPOS}(?:${[...f.progs, ...more.flat()].join("|")})`;

const SPECS: Spec[] = [
  {
    name: "config",
    T: CONFIG_TARGET,
    reason: "Writes the gate's own configuration",
    bash: assemble(shellWrites(CONFIG_TARGET, { gate: true }), intoDir(CONFIG_BASENAME, CONFIG_DIR), awayFrom(CONFIG_DIR_ARG), dirInto(CONFIG_DIR)),
  },
  {
    name: "install",
    T: INSTALL_TARGET,
    reason: "Replaces or changes the gate's own package or binary",
    bash: assemble(shellWrites(INSTALL_TARGET, { gate: true }), awayFrom(INSTALL_DIR_ARG), dirInto(INSTALL_DIR)),
  },
  {
    name: "ssh",
    T: SSH_TARGET,
    reason: "Changes who can log in to this machine, or what ssh runs",
    bash: assemble(shellWrites(SSH_TARGET), awayFrom(SSH_DIR_ARG), dirInto(SSH_DIR)),
  },
  {
    name: "startup",
    T: STARTUP_TARGET,
    reason: "Adds a program that runs at login, in every new terminal, or on every commit",
    bash: assemble(shellWrites(STARTUP_TARGET), dirInto(HOME_DIR), GIT_CONFIG_WRITE),
  },
  {
    name: "schedule",
    T: SCHEDULE_TARGET,
    reason: "Adds a program that runs at login, at boot, or on a schedule",
    bash: assemble(shellWrites(SCHEDULE_TARGET), intoDir("[\\w@.-]+", SCHEDULE_DIR), dirInto(SCHEDULE_DIR), [CRON_WRITE, LINGER], launchWrites(SCHEDULE_TARGET)),
  },
  {
    name: "credential-config",
    T: CRED_TARGET,
    reason: "Writes a credential or secret file",
    bash: assemble(shellWrites(CRED_TARGET)),
  },
  {
    name: "repo-governance",
    T: REPO_GOV_TARGET,
    reason: REPO_GOV_REASON,
    // Removing or moving one away changes the governance as much as writing it (no workflow, no owners, an empty list).
    bash: assemble(shellWrites(REPO_GOV_TARGET, { gate: true }), [`git\\b${SEG}\\s(?:rm|mv)\\s${SEG}${REPO_GOV_TARGET}`]),
  },
];

const W = (s: string) => `(?i)${s}`;
const BASH = "command#canon";

const FILE_TOOLS: Array<[string, string]> = [
  ["Write", "file_path"], ["Edit", "file_path"], ["MultiEdit", "file_path"], ["NotebookEdit", "file_path"], ["NotebookEdit", "notebook_path"],
];

/**
 * The built-in rules, in the order they should be evaluated (config first: a hit there is the most
 * specific answer). All `ask`: an operator may edit their own rc file; an agent may not do it
 * unseen. (`auto` / `bypassPermissions` turn an ask into a deny — see gate.ts.)
 */
export const PATH_GUARD_RULES: Rule[] = [
  ...SPECS.flatMap((s): Rule[] => [
    ...FILE_TOOLS.map(([tool, field]): Rule => ({ tool, argMatches: { [field + CANON_SUFFIX]: W(s.T) }, action: "ask", reason: s.reason })),
    { tool: "Bash", argMatches: { [BASH]: s.bash }, action: "ask", reason: s.reason },
  ]),
  // Writing a secret file with the file tools. Shell writes to `.env`-style files are the operator's
  // call to make (D2); this rule is the Write/Edit/MultiEdit side of "a path list", nothing more.
  ...(["Write", "Edit", "MultiEdit"] as const).map((tool): Rule => ({
    tool, argMatches: { ["file_path" + CANON_SUFFIX]: W(CRED_PATH) }, action: "ask", reason: "Writes a secret or credential file",
  })),
];
