/**
 * Skill Forge quality: what makes a mined step sequence a workflow worth a skill, as opposed to the shell's own vocabulary.
 *
 *   - `isDomainToken`: a step is DOMAIN-SPECIFIC when it names a tool family beyond the generic Unix/VCS vocabulary (`systemctl`,
 *     `docker`, `npm`, an MCP tool, `gh`) or a project script (`python3 scripts/check.py`, `./deploy.sh`). `grep -> sed -> cat`
 *     names no workflow at all. A candidate needs at least one.
 *   - `generalisePaths`: personal paths become parameters, so the same routine from two checkouts is one candidate and the skill
 *     text carries no user name: the call's own cwd -> `{worktree}`, a project directory under work/projects/src/... -> `{repo}`,
 *     any other home -> `{home}`.
 *   - `collapseSimilar`: candidates whose step sets overlap (>= 0.6 Jaccard, or one almost contained in the other) are one family.
 *   - `rankScore`: measured, never projected: failed calls and repeats weigh most, calls between steps count at a discount and
 *     are capped per occurrence (a long idle detour is not a saving).
 */

/** Unix / shell / editor / VCS vocabulary: steps made only of these describe no particular workflow. */
const GENERIC_PROGRAMS = new Set([
  "grep", "egrep", "fgrep", "rg", "ag", "sed", "awk", "gawk", "cat", "head", "tail", "less", "more", "ls", "cd", "pwd", "echo", "printf",
  "wc", "sort", "uniq", "cut", "tr", "tee", "find", "xargs", "diff", "cmp", "cp", "mv", "rm", "mkdir", "rmdir", "touch", "chmod", "chown", "ln",
  "stat", "file", "which", "whereis", "type", "date", "sleep", "env", "printenv", "test", "true", "false", "jq", "tar", "zip", "unzip", "gzip", "gunzip",
  "ps", "pgrep", "pkill", "kill", "df", "du", "free", "uptime", "top", "ss", "netstat", "readlink", "realpath", "basename", "dirname", "xxd", "od",
  "base64", "sha256sum", "md5sum", "timeout", "nice", "time", "sudo", "curl", "wget", "ssh", "scp", "rsync",
  "python", "python3", "node", "bash", "sh", "zsh", "ruby", "perl", "php", "npx", "tsc",
  "git", "vim", "nano", "code", "man", "history", "clear", "ping", "dig", "nslookup", "host", "hostname", "whoami", "id", "uname",
  "open", "xdg-open", "mktemp", "column", "paste", "comm", "join", "split", "expand", "fold", "nl", "tac", "rev", "shuf", "seq",
]);
/** Tool names (non-shell) that frame work like the shell does. */
const GENERIC_TOOLS = new Set(["Bash", "terminal", "execute_code", "process", "todo", "TodoWrite", "Task", "Agent"]);
const GENERIC_PY_MODULES = new Set(["json.tool", "http.server", "venv", "timeit", "pip"]);

const SCRIPT_EXT = /\.(?:py|mjs|cjs|js|ts|mts|sh|bash|rb|pl|php)$/i;

/** Programs a command line hides behind: `sudo`, `nice`, `env A=b`, `timeout 30`, `systemd-run … --`. */
const WRAPPERS = new Set(["sudo", "doas", "nice", "ionice", "nohup", "time", "command", "exec", "env", "timeout", "stdbuf", "setsid"]);

const base = (w: string): string => w.split("/").pop() ?? w;

/** The words of one command segment with wrappers (`sudo`, `env -u X`, `timeout 30`, `systemd-run … --`) removed. */
export function unwrap(words: string[]): string[] {
  let w = words;
  for (let i = 0; i < 6 && w.length; i++) {
    const p = base(w[0]!);
    if (p === "systemd-run") { const dd = w.indexOf("--"); w = dd > 0 ? w.slice(dd + 1) : w.slice(1).filter((x) => !x.startsWith("-") || false); continue; }
    if (!WRAPPERS.has(p)) break;
    w = w.slice(1);
    while (w.length && (w[0]!.startsWith("-") || /^[A-Za-z_]\w*=/.test(w[0]!) || /^\d+(?:\.\d+)?[smhd]?$/.test(w[0]!))) {
      if (p === "env" && w[0] === "-u" && w.length > 1) w = w.slice(2); else w = w.slice(1);
    }
  }
  return w;
}

/** `sg docker -c "docker run …"` / `sudo -u x sh -c "npm test"`: what runs is the quoted command. */
export function unwrapGroup(words: string[]): string[] {
  const p = base(words[0] ?? "");
  const c = words.indexOf("-c");
  if ((p === "sg" || p === "sh" || p === "bash") && c > 0 && c < words.length - 1) {
    const inner = words.slice(c + 1).join(" ").replace(/^["']/, "").split(/\s+/).filter(Boolean);
    return inner.length ? unwrap(inner) : words;
  }
  return words;
}

/** `{worktree}` for the call's own directory, `{repo}` for a project directory under a work-like folder, `{home}` for any other home. */
export function generalisePaths(text: string, cwd?: string | null): string {
  let t = text;
  if (cwd && cwd.length > 4 && cwd !== "/") t = t.split(cwd).join("{worktree}");
  t = t.replace(/(?:\/home\/[\w.\-]{1,64}|\/Users\/[\w.\-]{1,64}|\/root)\/(?:work|projects|project|src|code|repos|dev|git)\/[\w.\-]{1,100}/g, "{repo}");
  t = t.replace(/(?:\/home\/[\w.\-]{1,64}|\/Users\/[\w.\-]{1,64}|\/root)(?=\/|\b)/g, "{home}");
  return t;
}

/** `python3 scripts/check.py` -> `python3 scripts/check.py`; `python3 -m pytest` -> `python3 -m pytest`; bare interpreter -> null. */
export function interpreterToken(prog: string, rest: string[], cwd?: string | null): string | null {
  if (!/^(?:python3?|node|nodejs|bash|sh|zsh|ruby|perl|php|bun|deno|tsx)$/.test(prog)) return null;
  const flags = rest.filter((a) => a.startsWith("-"));
  if (flags.includes("--test") || flags.includes("-c") || flags.includes("-e") || flags.includes("-p") || flags.includes("--eval")) return null;
  const m = rest.indexOf("-m");
  if (m >= 0 && rest[m + 1] && /^[A-Za-z][\w.]*$/.test(rest[m + 1]!)) return `${prog} -m ${rest[m + 1]}`;
  const script = rest.find((a) => !a.startsWith("-") && (SCRIPT_EXT.test(a)));
  if (!script) return null;
  const g = generalisePaths(script, cwd).replace(/^\{(?:worktree|repo)\}\//, "").replace(/^\.\//, "");
  return `${prog} ${g.startsWith("{home}") || g.startsWith("/") ? base(g) : g}`;
}

/** Is this step token a domain-specific one (see the header)? */
export function isDomainToken(tok: string): boolean {
  if (tok.startsWith("mcp__")) return true;
  const [first = "", second = ""] = tok.split(" ");
  // An agent's own built-in tools (`browser_exec`, `vision_analyze`, `process_manage:wait`, `Task`) are the harness's vocabulary,
  // like `grep` is the shell's: a sequence of them is not a workflow. (A program name has no `_word` tail; a script name has a dot.)
  if (!tok.includes(" ") && (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?::[\w-]+)?$/.test(tok) || /^[A-Z]/.test(tok) || (tok.includes(":") && !GENERIC_PROGRAMS.has(first)))) return false;
  if (GENERIC_TOOLS.has(tok)) return false;
  if (GENERIC_PROGRAMS.has(first)) {
    if (first === "git") return false;
    if (second === "-m") return !GENERIC_PY_MODULES.has(tok.split(" ")[2] ?? "");
    return SCRIPT_EXT.test(second); // a project script run through a generic interpreter
  }
  return true;
}

export const STEP_JACCARD = 0.6;

/** Two step lists are one family when their token sets overlap strongly (Jaccard) or one is nearly contained in the other. */
export function similarSteps(a: string[], b: string[]): boolean {
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  const union = A.size + B.size - inter;
  if (!union) return false;
  return inter / union >= STEP_JACCARD || (inter / Math.min(A.size, B.size) >= 0.99 && inter / union >= 0.5);
}

/** Measured benefit used for ranking: failures and repeats weigh most; between-step calls are discounted and capped per occurrence.
 *  A pair made of ONE domain step and one generic step is "a command with a preamble", not a workflow: it ranks at half; two or more domain steps get a bonus. */
export function rankScore(b: { failedCalls: number; retryCalls: number; detourCalls: number }, occurrences: number, sessions: number, domainSteps = 2, steps = 3): number {
  const detour = Math.min(b.detourCalls, occurrences * 6);
  const raw = b.failedCalls * 3 + b.retryCalls * 2 + detour * 0.5 + sessions * 0.25;
  const shape = domainSteps >= 2 ? 1.25 : domainSteps === 1 && steps <= 2 ? 0.5 : 1;
  return Math.round(raw * shape * 100) / 100;
}

/** callText() bounds a call at 400 characters and ends it with this marker. */
export const CUT_MARK = "...";

export type StepProblem = "heredoc" | "cut" | "quote" | "placeholder-in-pattern";

/**
 * Why a mined step cannot be pasted and run as written. A skill is read by an agent that will run its steps, so a step
 * that waits on stdin (a heredoc whose body is not kept), was cut at the call-text bound, has an unbalanced quote, or
 * whose parameter landed inside a sed/perl pattern (`'{branch}\.9\.0`) must say so instead of looking runnable.
 * Looks at the whole command; the renderer only prints its first line.
 */
export function stepProblems(cmd: string): StepProblem[] {
  const out: StepProblem[] = [];
  const first = cmd.split("\n")[0] ?? "";
  if (/<<-?\s*(?:'[^']*'|"[^"]*"|\\?[A-Za-z_]\w*)/.test(first)) out.push("heredoc");
  if (cmd.endsWith(CUT_MARK) && cmd.length >= 390) out.push("cut");
  const bare = first.replace(/\\./g, "").replace(/'[^']*'/g, "").replace(/"[^"]*"/g, "");
  if (/['"]/.test(bare) && !out.includes("heredoc")) out.push("quote");
  if (/\b(?:sed|perl|awk)\b/.test(first) && /['"]\{(?:branch|issue)\}|\{(?:branch|issue)\}\\[.\w]/.test(first)) out.push("placeholder-in-pattern");
  return out;
}

const PROBLEM_NOTE: Record<StepProblem, string> = {
  heredoc: "the heredoc body is not kept and the line alone waits on stdin; do not run it, see the receipted call",
  cut: "the command was cut at 400 characters; see the receipted call",
  quote: "the line has an unbalanced quote; see the receipted call",
  "placeholder-in-pattern": "a parameter sits inside a sed/perl pattern; check the pattern against the receipted call",
};

/** One numbered step line for a SKILL.md: the first line of the command, plus a note when it cannot be run as written. */
export function renderStep(n: number, cmd: string): string {
  const first = cmd.split("\n")[0]!;
  const problems = stepProblems(cmd);
  const notes: string[] = [];
  if (cmd.includes("\n") && !problems.includes("heredoc")) notes.push("multi-line; see the receipted call");
  for (const p of problems) notes.push(PROBLEM_NOTE[p]);
  return `${n}. \`${first}\`${notes.length ? ` (${notes.join("; ")})` : ""}`;
}
