/**
 * Dir-wide reads and environment dumps for the secret lockdown (round 2). Pure text over parsed words, plus the bounded
 * directory walk in secret-paths.ts. Kept apart from secret-shell.ts so the verb tables stay readable.
 */
import { credentialsOnly, dirHoldsSecret, globAdmitsSecretName } from "./secret-paths.ts";

export type W = { v: string; multi: boolean };
type Target = { v: string; cwd?: string };

const isFlag = (a: W): boolean => !a.multi && a.v.length > 1 && a.v.startsWith("-");
const shortLetters = (args: W[]): string => args.filter((a) => isFlag(a) && !a.v.startsWith("--")).map((a) => a.v.slice(1)).join("");
const longFlags = (args: W[]): string[] => args.filter((a) => isFlag(a) && a.v.startsWith("--")).map((a) => a.v.toLowerCase());
const plain = (args: W[]): W[] => args.filter((a) => a.multi || !a.v.startsWith("-") || a.v === "-");

const TARS = new Set(["tar", "gtar", "bsdtar"]);
const SEVENZ = new Set(["7z", "7za", "7zr", "7zz", "rar"]);
const GREP_SLOW = new Set(["grep", "egrep", "fgrep", "zgrep"]);
const GREP_FAST = new Set(["rg", "ag"]);
const COPIERS = new Set(["cp"]);
const REMOTE_COPIERS = new Set(["rsync", "scp"]);

/** Indices of the file operands of a grep/rg: not flags, not flag values, not the pattern. */
export function grepOperands(args: W[]): number[] {
  let patGiven = false;
  for (const a of args) if (/^-(?:e|f)$|^--(?:regexp|file|expression)(?:=|$)/.test(a.v) || /^-[A-Za-z]*[ef]$/.test(a.v)) patGiven = true;
  const valued = new Set<number>();
  let patIdx = -1;
  const out: number[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.v.startsWith("-") && !a.multi) {
      if (/^-[A-Za-z]*[efmgtdABCT]$/.test(a.v) || /^--(?:glob|iglob|type|include|exclude|exclude-dir|max-count|file|regexp|expression|context|type-add|directories|devices)$/.test(a.v)) valued.add(k + 1);
      continue;
    }
    if (valued.has(k)) continue;
    if (!patGiven && patIdx < 0) { patIdx = k; continue; }
    out.push(k);
  }
  return out;
}

/** Name filters that narrow a recursive search to some files: `--include=*.md`, `rg -g '*.ts'`, `rg -t php`. null = no filter. */
function searchFilters(args: W[]): string[] | null {
  const globs: string[] = [];
  let typed = false;
  for (let k = 0; k < args.length; k++) {
    const v = args[k].v;
    let m: RegExpExecArray | null;
    if ((m = /^--(?:include|glob)=(.*)$/.exec(v))) globs.push(m[1]);
    else if (/^(?:--include|--glob|-g)$/.test(v) && args[k + 1]) globs.push(args[++k].v);
    else if ((m = /^-g(.+)$/.exec(v))) globs.push(m[1]);
    else if (/^(?:-t|--type)$/.test(v) && args[k + 1] && args[k + 1].v !== "all") { typed = true; k++; }
    else if (/^--type=(?!all$)/.test(v)) typed = true;
  }
  const positive = globs.filter((g) => !g.startsWith("!"));
  if (typed && !positive.length) return []; // a language type (php, ts, md …) never selects a dotenv
  return positive.length ? positive : null;
}
const narrowed = (args: W[]): boolean => { const f = searchFilters(args); return f !== null && !f.some(globAdmitsSecretName); };

/**
 * A search that prints only the NAMES of the files that match (`grep -l/-L`, `rg -l`, `ag -l`, `--files-with-matches`,
 * `--files-without-match`): no line of any file reaches the agent, and `-o`/`-A`/`-B`/`-n` are ignored when -l is given. A
 * flag is read only where it is a flag (not the value of `-e`/`-f`/`-m`/`-A` …). `rg -L` follows symlinks, and `-c`
 * prints counts (a per-pattern oracle), so neither counts. The names themselves are not a secret. Only the default ask view
 * (credentials-only) takes this exemption; the opt-in secret lockdown keeps denying every directory-wide walk.
 */
function namesOnly(verb: string, args: W[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.multi || !a.v.startsWith("-")) continue;
    if (/^--(?:files-with-matches|files-without-match)$/.test(a.v)) return true;
    if (a.v.startsWith("--")) { if (/^--(?:glob|iglob|type|include|exclude|exclude-dir|max-count|file|regexp|expression|context|type-add|directories|devices)$/.test(a.v)) k++; continue; }
    if (/^-[A-Za-z]/.test(a.v)) {
      for (const ch of a.v.slice(1)) {
        if (ch === "l" || (ch === "L" && GREP_SLOW.has(verb))) return true;
        if (/[efmgtdABCT]/.test(ch)) { k++; break; } // the rest of the cluster, or the next word, is that flag's value
        if (!/[A-Za-z]/.test(ch)) break;
      }
    }
  }
  return false;
}

/** Directory words a recursive verb would walk (with their own base when `tar -C` moved it); null when the call is not a recursive read. */
export function dirWideTargets(verb: string, args: W[]): Target[] | null {
  const sl = shortLetters(args);
  const lf = longFlags(args);
  const dot: Target[] = [{ v: "." }];
  const words = (ws: W[]): Target[] => ws.filter((w) => !w.multi).map((w) => ({ v: w.v }));
  if (TARS.has(verb)) {
    const first = args[0] && !args[0].multi && /^[A-Za-z]+$/.test(args[0].v) ? args[0].v : "";
    const creates = /[cru]/.test(sl) || lf.some((f) => /^--(?:create|append|update)$/.test(f)) || /[cru]/.test(first);
    if (!creates) return null;
    const out: Target[] = [];
    let base: string | undefined;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (!a.multi && (a.v === "-C" || a.v === "--directory")) { base = args[k + 1]?.v; k++; continue; }
      if (!a.multi && /^--directory=/.test(a.v)) { base = a.v.slice(12); continue; }
      if (isFlag(a)) { if (/^-[A-Za-z]*[fTXN]$/.test(a.v) || /^--(?:file|files-from|exclude-from|newer)$/.test(a.v)) k++; continue; }
      if (a.multi) continue;
      out.push({ v: a.v, cwd: base });
    }
    return out;
  }
  if (verb === "zip") return /[rR]/.test(sl) || lf.includes("--recurse-paths") ? words(plain(args).slice(1)) : null;
  if (SEVENZ.has(verb)) { const p = plain(args); return /^(?:a|u)$/.test(p[0]?.v ?? "") ? words(p.slice(2)) : null; }
  if (GREP_SLOW.has(verb)) {
    const rec = /[rR]/.test(sl) || lf.some((f) => /^--(?:recursive|dereference-recursive)$/.test(f)) || args.some((a, k) => (a.v === "recurse" && /^-[A-Za-z]*d$/.test(args[k - 1]?.v ?? "")) || a.v === "--directories=recurse");
    if (!rec || narrowed(args) || (credentialsOnly() && namesOnly(verb, args))) return null;
    const ops = grepOperands(args).map((k) => args[k]);
    return ops.length ? words(ops) : dot;
  }
  if (GREP_FAST.has(verb)) {
    // ripgrep/ag skip dotfiles unless told otherwise: only the flags that unhide them read a .env
    const uCount = (sl.match(/u/g) ?? []).length + lf.filter((f) => f === "--unrestricted").length;
    const hidden = lf.includes("--hidden") || sl.includes(".") || uCount >= (verb === "ag" ? 1 : 2);
    if (!hidden || narrowed(args) || (credentialsOnly() && namesOnly(verb, args))) return null;
    const ops = grepOperands(args).map((k) => args[k]);
    return ops.length ? words(ops) : dot;
  }
  if (COPIERS.has(verb) || REMOTE_COPIERS.has(verb)) {
    const rec = /[rRa]/.test(sl) || lf.some((f) => /^--(?:recursive|archive)$/.test(f));
    if (!rec) return null;
    const ops = plain(args).filter((w) => !w.multi);
    return ops.length >= 2 ? words(ops.slice(0, -1)) : null;
  }
  if (verb === "diff") {
    if (!(/[rR]/.test(sl) || lf.includes("--recursive"))) return null;
    return words(plain(args));
  }
  return null;
}

/** `find <roots> … -exec <reader> …`: the roots, when a command that is not known-harmless runs on what find found. */
export function findExecRoots(args: W[], harmless: (verb: string) => boolean, base: (s: string) => string): Target[] | null {
  let runs = false;
  for (let k = 0; k < args.length; k++) {
    if (!args[k].multi && /^-(?:exec|execdir|ok|okdir)$/.test(args[k].v) && args[k + 1] && !harmless(base(args[k + 1].v))) runs = true;
  }
  if (!runs) return null;
  const roots: Target[] = [];
  for (const a of args) {
    if (a.multi || /^[-!(]/.test(a.v)) break;
    roots.push({ v: a.v });
  }
  return roots.length ? roots : [{ v: "." }];
}

export function anyDirHoldsSecret(targets: Target[], home: string, cwd: string): boolean {
  for (const t of targets) {
    const c = t.cwd ? (t.cwd.startsWith("/") ? t.cwd : `${cwd}/${t.cwd}`) : cwd;
    if (dirHoldsSecret(t.v, home, c)) return true;
  }
  return false;
}

// ── environment dumps ───────────────────────────────────────────────────

/** A variable name that probably holds a credential. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|CRED|AUTH|COOKIE|PRIVATE|DSN|CERT|SIGNATURE/i;

/** `env` with options/assignments only and no command: prints the environment. */
export function envHasNoCommand(words: W[], from: number): boolean {
  let help = false;
  let k = from;
  for (; k < words.length; k++) {
    const a = words[k];
    if (a.multi) return false;
    if (/^--(?:help|version)$/.test(a.v)) help = true;
    if (a.v === "-u" || a.v === "-C" || a.v === "-S" || a.v === "--unset" || a.v === "--chdir" || a.v === "--split-string") { k++; continue; }
    if (/^-/.test(a.v) || /^[A-Za-z_]\w*=/.test(a.v)) continue;
    return false; // a command
  }
  return !help;
}

/** printenv/set/export/declare/ps: does this builtin or tool print variable values? (`env` is handled with the wrappers.) */
export function dumpsEnvironment(verb: string, args: W[]): boolean {
  const ops = plain(args).filter((w) => !w.multi);
  const sl = shortLetters(args);
  const lf = longFlags(args);
  if (lf.includes("--help") || lf.includes("--version")) return false;
  switch (verb) {
    case "printenv": return ops.length === 0 || ops.some((o) => SECRET_NAME.test(o.v));
    case "set": return args.length === 0;
    case "export": return plain(args).length === 0; // `export X="…$(cmd)…"` is an assignment (a quoted word), not a dump
    case "declare": case "typeset": case "readonly": return plain(args).length === 0 || (/p/.test(sl) && ops.some((o) => !o.v.includes("=") && SECRET_NAME.test(o.v)));
    case "ps": { const f = args[0]; return !!f && !f.multi && /^[A-Za-z]+$/.test(f.v) && /e/.test(f.v); } // BSD `ps e…` appends each process's environment
    default: return false;
  }
}

/** Program text that prints the whole environment (a named lookup like os.environ.get("HOME") does not). */
const ENV_DUMP = [
  /\bos\.environ\b(?!\s*(?:\.(?:get|setdefault|pop|update|__getitem__)\b|\[))/,
  /\bprocess\.env\b(?!\s*(?:\.\w|\[))/,
  /\b(?:Bun|import\.meta)\.env\b(?!\s*(?:\.\w|\[))/,
  /\bDeno\.env\.toObject\b/,
  /%ENV\b/,
  /\bENV\.(?:to_h|to_hash|to_a|each\w*|inspect|keys|values|map|select|filter|reject|sort\w*)\b/,
  /\$_ENV\b(?!\s*\[)/,
  /\bgetenv\(\s*\)/,
  /\bos\.Environ\(\)/,
];
export function textDumpsEnvironment(text: string): boolean {
  if (text.length > 20_000) text = text.slice(0, 20_000);
  text = text.replace(/\u0001/g, "*").replace(/\u0002/g, "?").replace(/\u0003/g, "["); // the tokenizer masks quoted glob characters
  return ENV_DUMP.some((re) => re.test(text));
}
