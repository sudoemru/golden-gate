/**
 * Process trees under a governed session, so `opengate halt` can stop what is already running — not only deny new calls.
 *
 * The recorder (`opengate hook`, cold path) notes the HARNESS process that spawned it: the nearest ancestor that is not a
 * shell wrapper (`$OPENGATE_HOME/pids.json`, 0600: pid, start-time stamp, session, agent, time). `halt` then walks the
 * descendants of every recorded harness that is still the same process (pid + start stamp must match, so a reused pid is
 * never touched) and sends SIGTERM, then SIGKILL after a grace period to survivors. The harness itself is NOT killed: it
 * keeps running, and the gate denies its next call ("halted by operator"). The halting process, its ancestors and the gate's
 * own `gate`/`hook` children are never targets.
 *
 * Limits (said in the docs and on the halt output): a descendant that detached from its parent (a daemon, `nohup … &` after
 * its shell exited, a double fork) is re-parented to init and is no longer in the tree; Windows has no /proc and is not
 * covered; killing is local to this device (the halt record syncs, the kill does not).
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeFileAtomic } from "./sync-policy.ts";

export type PidEntry = { pid: number; start: string | null; session: string; agent: string; at: string };

/** A view of the process table; the real one reads /proc (Linux) or `ps` (macOS/BSD). Injected in tests. */
export interface ProcView {
  /** Every live process as pid → parent pid. */
  table(): Map<number, number>;
  /** Stable start stamp of one process (changes when the pid is reused), or null when it is gone. */
  start(pid: number): string | null;
  /** Short program name (argv0 basename), or null. */
  comm(pid: number): string | null;
  /** Full command line, or "". */
  cmdline(pid: number): string;
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "fish", "ash", "csh", "tcsh", "env", "timeout", "nohup", "sudo", "setsid", "stdbuf", "script"]);

export const pidsPath = (home: string): string => join(home, "pids.json");

export function realProcView(): ProcView {
  const linux = existsSync("/proc/self/stat");
  const psTable = (): Map<number, number> => {
    const m = new Map<number, number>();
    try {
      for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 }).split("\n")) {
        const [a, b] = line.trim().split(/\s+/).map(Number);
        if (Number.isInteger(a) && Number.isInteger(b)) m.set(a!, b!);
      }
    } catch { /* no ps: nothing to walk */ }
    return m;
  };
  const statOf = (pid: number): { ppid: number; start: string; comm: string } | null => {
    try {
      const t = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = t.lastIndexOf(")");
      const f = t.slice(close + 2).split(" ");
      return { comm: t.slice(t.indexOf("(") + 1, close), ppid: Number(f[1]), start: f[19] ?? "" };
    } catch { return null; }
  };
  return {
    table: () => {
      if (!linux) return psTable();
      const m = new Map<number, number>();
      try { for (const d of readdirSync("/proc")) if (/^\d+$/.test(d)) { const s = statOf(Number(d)); if (s) m.set(Number(d), s.ppid); } } catch { /* */ }
      return m;
    },
    start: (pid) => {
      if (linux) return statOf(pid)?.start ?? null;
      try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim() || null; } catch { return null; }
    },
    comm: (pid) => {
      if (linux) return statOf(pid)?.comm ?? null;
      try { return execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim().split("/").pop() || null; } catch { return null; }
    },
    cmdline: (pid) => {
      if (linux) { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { return ""; } }
      try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }).trim(); } catch { return ""; }
    },
  };
}

/** The harness behind a hook process: the nearest ancestor that is not a shell/launcher wrapper. Null when none can be named. */
export function harnessPid(from: number, proc: ProcView, tableOf: () => Map<number, number> = () => proc.table()): number | null {
  let pid = from;
  let table: Map<number, number> | null = null;
  for (let i = 0; i < 8 && pid > 1; i++) {
    const comm = (proc.comm(pid) ?? "").toLowerCase();
    if (!comm) return null;
    if (!SHELLS.has(comm)) return pid;
    const up = (table ??= tableOf()).get(pid);
    if (!up || up <= 1) return null;
    pid = up;
  }
  return null;
}

export function readPids(home: string): PidEntry[] {
  try {
    const v = JSON.parse(readFileSync(pidsPath(home), "utf8")) as { pids?: unknown };
    if (!Array.isArray(v.pids)) return [];
    return v.pids.filter((e): e is PidEntry => !!e && typeof e === "object" && Number.isInteger((e as PidEntry).pid) && typeof (e as PidEntry).session === "string");
  } catch { return []; }
}

/**
 * Note the harness process of this hook call. One small file read in the common case (already recorded → no write);
 * entries whose process is gone or was replaced are dropped on the way. Never throws: the recorder is fail-open.
 */
export function recordHarnessPid(home: string, o: { session: string; agent: string; ppid?: number; proc?: ProcView; now?: number }): PidEntry | null {
  try {
    const proc = o.proc ?? realProcView();
    const pid = harnessPid(o.ppid ?? process.ppid, proc);
    if (pid === null) return null;
    const start = proc.start(pid);
    if (start === null) return null;
    const session = o.session.slice(0, 120);
    const existing = readPids(home);
    const same = existing.find((e) => e.pid === pid && e.start === start && e.session === session);
    if (same) return same;
    const entry: PidEntry = { pid, start, session, agent: o.agent.slice(0, 80), at: new Date(o.now ?? Date.now()).toISOString() };
    const live = existing.filter((e) => e.start !== null && proc.start(e.pid) === e.start && !(e.pid === pid && e.session === session));
    writeFileAtomic(pidsPath(home), `${JSON.stringify({ v: 1, pids: [...live, entry].slice(-64) })}\n`);
    return entry;
  } catch { return null; }
}

/** Every descendant of `roots` (not the roots themselves), breadth-first, bounded. */
export function descendants(roots: readonly number[], table: Map<number, number>, cap = 5000): number[] {
  const kids = new Map<number, number[]>();
  for (const [pid, ppid] of table) { const l = kids.get(ppid); if (l) l.push(pid); else kids.set(ppid, [pid]); }
  const seen = new Set<number>(roots), out: number[] = [];
  const queue = [...roots];
  while (queue.length && out.length < cap) {
    const p = queue.shift()!;
    for (const c of kids.get(p) ?? []) { if (out.length >= cap) break; if (!seen.has(c)) { seen.add(c); out.push(c); queue.push(c); } }
  }
  return out;
}

/** Our own gate/hook helpers are not "work": leave them to finish their receipts. */
const OWN_HELPER = /(?:opengate|open-gate)\S*(?:\/dist)?(?:\/cli\.js)?\s+(?:gate|hook)\b|cli\.js\s+(?:gate|hook)\b/;

export type KillReport = { harnesses: Array<{ pid: number; session: string; agent: string }>; killed: Array<{ pid: number; comm: string }>; survivors: number[]; skippedOwn: number };

export type KillDeps = { proc?: ProcView; kill?: (pid: number, sig: NodeJS.Signals) => void; sleep?: (ms: number) => Promise<void>; self?: number; graceMs?: number };

/** SIGTERM, wait, SIGKILL the survivors, for the process trees under every recorded harness that is still alive. */
export async function killSessionTrees(home: string, deps: KillDeps = {}): Promise<KillReport> {
  const proc = deps.proc ?? realProcView();
  const kill = deps.kill ?? ((pid, sig) => { process.kill(pid, sig); });
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const self = deps.self ?? process.pid;
  const report: KillReport = { harnesses: [], killed: [], survivors: [], skippedOwn: 0 };
  const table = proc.table();
  // The halting process and everything above it are never targets (an operator who halts from inside a harness-launched shell stays alive).
  const protectedPids = new Set<number>();
  for (let p = self; p > 1 && !protectedPids.has(p); p = table.get(p) ?? 0) protectedPids.add(p);
  const roots: number[] = [];
  for (const e of readPids(home)) {
    if (e.start === null || proc.start(e.pid) !== e.start) continue; // gone, or the pid now belongs to something else
    roots.push(e.pid);
    report.harnesses.push({ pid: e.pid, session: e.session, agent: e.agent });
  }
  if (!roots.length) return report;
  const targets: number[] = [];
  for (const pid of descendants(roots, table)) {
    if (protectedPids.has(pid) || roots.includes(pid)) continue;
    if (OWN_HELPER.test(proc.cmdline(pid))) { report.skippedOwn++; continue; }
    targets.push(pid);
  }
  // Deepest first: children go before the parents that would respawn or wait on them.
  const depth = (pid: number): number => { let d = 0; for (let p = table.get(pid); p && d < 64; p = table.get(p)) d++; return d; };
  targets.sort((a, b) => depth(b) - depth(a));
  const sent = new Map<number, string>();
  for (const pid of targets) {
    const comm = proc.comm(pid) ?? "?";
    try { kill(pid, "SIGTERM"); sent.set(pid, comm); } catch { /* already gone, or not ours */ }
  }
  if (sent.size) await sleep(deps.graceMs ?? 1500);
  const after = proc.table();
  for (const [pid, comm] of sent) {
    if (after.has(pid)) { try { kill(pid, "SIGKILL"); } catch { /* gone */ } }
    report.killed.push({ pid, comm });
  }
  if (sent.size) {
    await sleep(100);
    const last = proc.table();
    report.survivors = [...sent.keys()].filter((p) => last.has(p));
  }
  return report;
}

/** One line for the halt output. */
export function killLine(r: KillReport): string {
  if (!r.harnesses.length) return "No running governed session is known on this device, so no process was stopped.";
  if (!r.killed.length) return `${r.harnesses.length} governed session(s) known; no child process was running under them.`;
  const names = [...new Set(r.killed.map((k) => k.comm))].slice(0, 6).join(", ");
  return `Stopped ${r.killed.length} child process(es) under ${r.harnesses.length} governed session(s) (${names}${new Set(r.killed.map((k) => k.comm)).size > 6 ? ", …" : ""}); the agents themselves keep running and are denied. A process that detached from its parent is out of reach.`;
}
