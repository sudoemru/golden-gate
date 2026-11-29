/**
 * NA-005: which opengate processes are running, which are orphans, and which run old code.
 *
 * Two leaks, measured on this machine 27.10: stdio children (`mcp`, `mcp-proxy`, `acp-proxy`) live as long
 * as the agent session that started them — sessions open for 13 days kept running the gate code of the day
 * they started, after six live rebuilds (a `mcp-proxy` gates every tool call with the rules it loaded).
 * And a stdio child whose parent is gone (re-parented to launchd/init, ppid 1) talks to nobody.
 *
 * Census reads `ps` (POSIX only; null elsewhere). Daemons by design (`sync agent`, `serve`, `hub serve`,
 * `telegram chat`, `approvals --watch`) are listed but never reap candidates: launchd parents them too.
 * Only an orphaned stdio child is reapable, and only after a second, independent `ps` read at signal time
 * agrees on pid, parent and command. SIGTERM only, never SIGKILL.
 */
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";

export type Role = "mcp" | "mcp-proxy" | "acp-proxy" | "sync-agent" | "serve" | "hub" | "telegram" | "approvals" | "other";
export type OurProcess = { pid: number; ppid: number; startedAt: number; role: Role; script: string; command: string };
export type CensusRow = OurProcess & { orphan: boolean; stale: boolean; builtAt: number | null };

/** Stdio children: useless without the parent that holds their pipes. */
const STDIO: ReadonlySet<Role> = new Set(["mcp", "mcp-proxy", "acp-proxy"]);
/** Children that enforce the gate: running old code here means old rules. */
export const GATING: ReadonlySet<Role> = new Set(["mcp-proxy", "acp-proxy"]);

/** `ps` etime: [[dd-]hh:]mm:ss → seconds. */
export function etimeSeconds(s: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

function roleOf(args: string): Role {
  const a = ` ${args} `;
  if (/ mcp-proxy /.test(a)) return "mcp-proxy";
  if (/ acp-proxy /.test(a)) return "acp-proxy";
  if (/ mcp /.test(a)) return "mcp";
  if (/ sync agent /.test(a)) return "sync-agent";
  if (/ hub serve /.test(a)) return "hub";
  if (/ serve /.test(a)) return "serve";
  if (/ telegram chat /.test(a)) return "telegram";
  if (/ approvals .*--watch /.test(a)) return "approvals";
  return "other";
}

/**
 * Our processes from `ps -axo pid=,ppid=,etime=,command=` text. Ours = a node process whose script is
 * opengate's own `cli.js`/`cli.ts` (the `opengate` bin resolves to it), so a grep or an editor holding
 * the word is not counted.
 */
export function parseCensus(ps: string, now: number, isOurs: (script: string) => boolean): OurProcess[] {
  const out: OurProcess[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const words = m[4]!.split(/\s+/);
    const at = words.findIndex((w) => /(?:^|\/)cli\.(?:js|ts)$/.test(w));
    if (at < 0 || !/(?:^|\/)node(?:\.exe)?$/.test(words[0]!) || !isOurs(words[at]!)) continue;
    const secs = etimeSeconds(m[3]!);
    if (secs === null) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), startedAt: now - secs * 1000, role: roleOf(words.slice(at + 1).join(" ")), script: words[at]!, command: m[4]! });
  }
  return out;
}

/** Orphan: a stdio child re-parented to init. Stale: started before its own script file was last written. */
export function classify(ps: OurProcess[], builtAt: (script: string) => number | null, self = process.pid): CensusRow[] {
  return ps.filter((p) => p.pid !== self).map((p) => {
    const b = builtAt(p.script);
    // etime has one-second resolution: allow it before calling a process older than its file.
    return { ...p, builtAt: b, orphan: p.ppid === 1 && STDIO.has(p.role), stale: b !== null && p.startedAt + 2000 < b };
  });
}

const psText = (): string | null => {
  if (process.platform === "win32") return null;
  try { return execFileSync("ps", ["-axo", "pid=,ppid=,etime=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, env: { ...process.env, LC_ALL: "C" } }); } catch { return null; }
};

/** The live census; `ourScript` is the realpath of this install's cli entry. Null where `ps` is unavailable. */
export function census(ourScript: string, now = Date.now()): CensusRow[] | null {
  const text = psText();
  if (text === null) return null;
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  const mine = real(ourScript);
  const rows = parseCensus(text, now, (s) => real(s) === mine);
  return classify(rows, (s) => { try { return statSync(real(s)).mtimeMs; } catch { return null; } });
}

export type ReapOutcome = { pid: number; role: Role; result: "terminated" | "skipped"; why: string };

/**
 * SIGTERM each orphan only if a fresh `ps` read, taken right before the signal, still shows the same pid
 * with parent 1 and the same command (a reused pid is a different process). Never SIGKILL.
 */
export function reap(candidates: CensusRow[], deps: { read?: () => string | null; kill?: (pid: number) => void } = {}): ReapOutcome[] {
  const read = deps.read ?? psText;
  const kill = deps.kill ?? ((pid: number) => process.kill(pid, "SIGTERM"));
  const out: ReapOutcome[] = [];
  for (const c of candidates.filter((x) => x.orphan)) {
    const again = read();
    const line = again?.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(l)).find((m) => m && Number(m[1]) === c.pid);
    if (!line) { out.push({ pid: c.pid, role: c.role, result: "skipped", why: "gone before the signal" }); continue; }
    if (Number(line[2]) !== 1) { out.push({ pid: c.pid, role: c.role, result: "skipped", why: `parent is ${line[2]} now, not 1` }); continue; }
    if (line[4] !== c.command) { out.push({ pid: c.pid, role: c.role, result: "skipped", why: "pid now runs another command" }); continue; }
    try { kill(c.pid); out.push({ pid: c.pid, role: c.role, result: "terminated", why: "orphaned stdio child, SIGTERM" }); } catch (err) {
      out.push({ pid: c.pid, role: c.role, result: "skipped", why: `signal failed: ${(err as NodeJS.ErrnoException).code ?? String(err)}` });
    }
  }
  return out;
}

/**
 * The exact command that restarts a long-running service of ours, for `doctor` to print next to "on older code".
 * Names match what the installers write: `sync agent install` (opengate-sync-agent.service / com.opengate.sync-agent),
 * `hub install` (opengate-hub.service / com.opengate.hub) and the telegram unit `telegram service install` prints
 * (opengate-telegram.service / com.opengate.telegram-chat). A process nobody supervises is stopped by pid.
 */
export function restartCommand(row: Pick<OurProcess, "pid" | "role">, platform: NodeJS.Platform, uid: number = process.getuid?.() ?? 0): string {
  const unit: Partial<Record<Role, { unit: string; label: string }>> = {
    "sync-agent": { unit: "opengate-sync-agent.service", label: "com.opengate.sync-agent" },
    hub: { unit: "opengate-hub.service", label: "com.opengate.hub" },
    telegram: { unit: "opengate-telegram.service", label: "com.opengate.telegram-chat" },
  };
  const u = unit[row.role];
  if (!u) return `stop pid ${row.pid} (kill ${row.pid}), then start it again the way you started it`;
  const service = platform === "darwin" ? `launchctl kickstart -k gui/${uid}/${u.label}` : `systemctl --user restart ${u.unit}`;
  return `${service}   (not run as a service: kill ${row.pid}, then start it again)`;
}
