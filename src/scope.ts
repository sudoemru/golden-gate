/**
 * Which project did this event actually happen in?
 *
 * The recorded `cwd` is where the SESSION started, not where the command ran.
 * A chained shell call moves: `cd ~/.claude && ... && cd ~/opengate && npm run
 * build` is recorded under `~/.claude` while the build happened elsewhere. One
 * distilled fact was filed against the wrong project because of exactly that.
 *
 * MEASURED before deciding anything, on 13,410 real shell events:
 *   7,078 (53%) contain a `cd`
 *   2,354 (18%) have a `cd` target that differs from the recorded cwd
 * and of those 2,354, only some should be believed:
 *      977  point at a temp or scratch directory
 *      411  point somewhere that does not exist locally — a remote host over
 *           ssh, or a path since deleted
 *      966  point at a real local project directory
 *
 * So the rule is deliberately conservative: a derived scope must be a directory
 * that EXISTS ON THIS MACHINE and is not temporary. A scratch directory is not
 * a project, and filing facts under a remote server's path would be a new wrong
 * answer rather than a fix for the old one. Everything that fails either test
 * keeps the recorded cwd, which is what we have always done.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { LedgerEvent } from "./ledger.ts";

/** Scratch space. Real work happens there, but it is not a project. */
const TEMP = /^(\/tmp|\/private\/tmp|\/var\/folders|\/private\/var\/folders)(\/|$)/;

/**
 * The target of the LAST `cd` in a command chain.
 *
 * The last one, because that is where the command ended up. Handles quoting and
 * the usual separators; anything it cannot parse yields null, which means the
 * recorded cwd stands.
 */
export function lastCdTarget(command: string, home = homedir(), platform: NodeJS.Platform = process.platform): string | null {
  let target: string | null = null;
  for (const seg of commandSegments(command)) {
    const m = /^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(seg.trim());
    if (!m) continue;
    target = m[1] ?? m[2] ?? m[3] ?? null;
  }
  if (!target) return null;
  let expanded = target.startsWith("~") ? home + target.slice(1) : target;
  // Git Bash on Windows spells C:\x as /c/x; the ledger's cwd is the Windows form.
  if (platform === "win32") expanded = expanded.replace(/^\/([a-zA-Z])(?=\/|$)/, (_m, d: string) => `${d.toUpperCase()}:`);
  // A relative cd cannot be resolved without knowing the shell's state, and
  // guessing would produce a path that looks authoritative and is not.
  if (!expanded.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(expanded)) return null;
  // The platform argument picks the path rules — node:path alone follows the host, which turned an
  // explicit "darwin" into backslashes on Windows and left "A:\\b\\" with its trailing separator (04.10 CI).
  const rules = platform === "win32" ? win32 : posix;
  const trimmed = rules.normalize(expanded).replace(platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
  if (!trimmed) return "/";
  return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

/**
 * The command positions in a shell string: what a `cd` would have to sit at
 * the front of to actually change directory.
 *
 * Quoted text and heredoc bodies are DATA and are skipped. Measured: a commit
 * message containing a path, and a heredoc body containing one, both overrode
 * the real `cd` — so a fact derived from that event was filed against a
 * project the work never touched. The same class of mistake opened ten holes
 * in the gate's own parser; this is the same lesson applied here.
 */
export function commandSegments(command: string): string[] {
  const out: string[] = [];
  let buf = "";
  let single = false, double = false;
  let i = 0;
  while (i < command.length) {
    const c = command[i]!;
    if (c === "\\" && !single) { buf += c + (command[i + 1] ?? ""); i += 2; continue; }
    if (c === "'" && !double) { single = !single; buf += c; i++; continue; }
    if (c === '"' && !single) { double = !double; buf += c; i++; continue; }
    // Quoted text is KEPT — `cd "/a b/c"` is a real cd whose argument has a
    // space. What quoting suppresses is SEPARATION: a `;` inside a string does
    // not start a new command, so `git commit -m "; cd /elsewhere"` stays one
    // segment and never matches the cd at its front.
    if (single || double) { buf += c; i++; continue; }
    // A heredoc body is data: skip from the marker to its terminator line.
    const h = /^<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(command.slice(i));
    if (h) {
      const lineEnd = command.indexOf("\n", i);
      if (lineEnd === -1) break;
      const rest = command.slice(lineEnd + 1).split("\n");
      const term = rest.findIndex((l) => l.trim() === h[2]!);
      if (term === -1) break;                  // unterminated: nothing after is trustworthy
      out.push(buf.trim()); buf = "";
      i = lineEnd + 1 + rest.slice(0, term + 1).join("\n").length;
      continue;
    }
    if (c === ";" || c === "\n" || c === "&" || c === "|" || c === "(" || c === ")") {
      out.push(buf.trim()); buf = ""; i++; continue;
    }
    buf += c; i++;
  }
  out.push(buf.trim());
  return out.filter(Boolean);
}

// stat is a syscall and this runs over every event in the ledger.
const dirCache = new Map<string, boolean>();
function isRealDir(path: string): boolean {
  const hit = dirCache.get(path);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    ok = statSync(path).isDirectory();
  } catch {
    ok = false;
  }
  dirCache.set(path, ok);
  return ok;
}

/** Only for tests: the cache would otherwise outlive a temp directory. */
export function clearScopeCache(): void {
  dirCache.clear();
}

/**
 * The project this event belongs to. Falls back to the recorded cwd whenever
 * the derived answer would not be an improvement.
 */
export function effectiveCwd(e: LedgerEvent, home = homedir()): string | null {
  if (e.toolName !== "Bash" || !e.payload) return e.cwd;
  let command: unknown;
  try {
    command = (JSON.parse(e.payload) as { tool_input?: { command?: unknown } }).tool_input?.command;
  } catch {
    return e.cwd;
  }
  if (typeof command !== "string") return e.cwd;

  const target = lastCdTarget(command, home);
  if (!target) return e.cwd;
  if (TEMP.test(target)) return e.cwd;
  if (!isRealDir(target)) return e.cwd;
  return target;
}
