/**
 * Starting a lane's command on Windows without a shell.
 *
 * The runner spawns lane commands (`codex`, `omp`, `claude`) without a shell,
 * on purpose: the step's brief travels as an argument, and a shell would
 * parse it. On Windows that meant no lane could start (04.10 Windows CI):
 * CreateProcess finds `.exe` but not the `.cmd` shims npm installs, and Node
 * refuses to spawn a `.cmd` without a shell at all. So, on win32 only:
 *   - a bare name is looked up on PATH as `.exe`, then `.cmd`;
 *   - an `.exe` starts as it is;
 *   - an npm cmd-shim is unwrapped into `node <the script it names> …args` —
 *     the same exec form the hooks and the MCP entry already use (adapters.ts);
 *   - any other `.cmd`/`.bat` is refused with a reason, never handed to cmd.exe.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export type Launch = { argv: string[] } | { refused: string };

/** The script an npm cmd-shim runs (`"%dp0%\…\x.js"` or `"%~dp0\…\x.mjs"`), relative to the shim's directory, or null. */
export function shimTarget(shim: string): string | null {
  const m = /"%~?dp0%?\\([^"]+?\.[cm]?js)"/i.exec(shim);
  return m ? m[1]! : null;
}

function onPath(name: string, env: Record<string, string | undefined>): string | null {
  for (const dir of (env.PATH ?? env.Path ?? "").split(";").filter(Boolean)) {
    for (const ext of [".exe", ".cmd", ".bat"]) {
      const p = join(dir, name + ext);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export function launchArgv(argv: string[], env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform, node: string = process.execPath): Launch {
  if (platform !== "win32" || !argv.length) return { argv };
  const [cmd, ...rest] = argv as [string, ...string[]];
  const explicit = isAbsolute(cmd) || /[\\/]/.test(cmd);
  const hasExt = /\.(exe|cmd|bat|com)$/i.test(cmd);
  const path = explicit || hasExt ? (existsSync(cmd) ? cmd : explicit ? null : onPath(cmd.replace(/\.(exe|cmd|bat|com)$/i, ""), env)) : onPath(cmd, env);
  if (!path) return { refused: `${cmd}: not found on PATH (looked for .exe, .cmd, .bat)` };
  if (/\.(exe|com)$/i.test(path)) return { argv: [path, ...rest] };
  let target: string | null = null;
  try { target = shimTarget(readFileSync(path, "utf8")); } catch { /* unreadable: refused below */ }
  if (!target) return { refused: `${path}: not an npm shim — a .cmd/.bat would have to run through cmd.exe, which would parse the brief; install a .exe or an npm package` };
  return { argv: [node, join(dirname(path), target), ...rest] };
}
