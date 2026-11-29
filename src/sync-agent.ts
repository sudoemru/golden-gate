/**
 * `opengate sync agent` — one long-running loop per device (sync plan §5.6, D3):
 * holds `watch` on hubs that offer it (the server hub's long-poll), polls the
 * others (60 s by default, `sync.json` → `agent.pollSeconds`), applies records
 * as they land, backs off on errors, and runs once per home (`sync/agent.json`
 * is both its lock and its status).
 *
 * `opengate sync agent install|remove|status` writes a launchd agent (macOS),
 * a systemd user unit (Linux) or a Task Scheduler task (Windows), the way
 * `opengate telegram service` does; every OS call goes through an injected
 * executor, so tests never touch a real service manager.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join, posix } from "node:path";
import type { Ledger } from "./ledger.ts";
import { redact } from "./redact.ts";
import { syncNow, syncStatus, type SyncResult } from "./sync-engine.ts";
import { hubFromAddress, type SyncHub } from "./sync-hub.ts";
import type { SyncKeyStore } from "./sync-pair.ts";
import { HUB_CALL_TIMEOUT_MS, guardHub, runCovering, runPush } from "./sync-runtime.ts";
import { readSyncSettings, settingsPath } from "./sync-state.ts";

export const AGENT_DEFAULT_POLL_MS = 60_000;
/** The server hub answers a long-poll after 25 s at most (sync plan §5.5). */
export const AGENT_WATCH_MS = 25_000;
export const AGENT_MAX_BACKOFF_MS = 5 * 60_000;
/**
 * Pacing against a hub that answers every watch at once (broken or hostile):
 * at most one watch per hub every 250 ms, and a run woken by watch starts no
 * sooner than 500 ms after the previous run started. A real long-poll never
 * meets either limit; a flood costs ≤ 2 sync runs a second, not a spin.
 */
export const WATCH_MIN_INTERVAL_MS = 250;
export const RUN_MIN_GAP_MS = 500;
const message = (err: unknown): string => redact(err instanceof Error ? err.message : String(err));

// ── settings ────────────────────────────────────────────────────────────────

/** `sync.json` → `{"agent": {"pollSeconds": 60}}`; 5–3600, anything else falls back to 60 s. */
export function readAgentSettings(home: string): { pollMs: number } {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(home), "utf8")) as { agent?: { pollSeconds?: unknown } };
    const seconds = raw.agent?.pollSeconds;
    if (typeof seconds === "number" && Number.isInteger(seconds) && seconds >= 5 && seconds <= 3600) return { pollMs: seconds * 1000 };
  } catch { /* defaults */ }
  return { pollMs: AGENT_DEFAULT_POLL_MS };
}

// ── single instance: sync/agent.json ────────────────────────────────────────

export type AgentRecord = {
  pid: number; startedAt: number; beat: number;
  lastRun?: { at: number; ms: number; reason: string; pushed: number; pulled: number; applied: number; problems: number; busy?: boolean };
  lastError?: { at: number; detail: string }; backoffMs?: number;
};
export const agentPath = (home: string): string => join(home, "sync", "agent.json");

function readAgent(home: string): AgentRecord | null {
  try {
    const value = JSON.parse(readFileSync(agentPath(home), "utf8")) as AgentRecord;
    return Number.isSafeInteger(value.pid) && typeof value.startedAt === "number" ? value : null;
  } catch { return null; }
}

/** Alive = the pid answers and it started after this boot (a reused pid from before a reboot is not us). */
export function agentAlive(record: AgentRecord | null, deps: { bootedAt?: number; kill?: (pid: number) => void } = {}): boolean {
  if (!record) return false;
  const bootedAt = deps.bootedAt ?? Date.now() - uptime() * 1000;
  if (record.startedAt < bootedAt - 60_000) return false;
  try { (deps.kill ?? ((pid) => process.kill(pid, 0)))(record.pid); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** For doctor: is this home's sync agent running right now. */
export function agentState(home: string): { running: boolean; pid: number | null } {
  const record = readAgent(home);
  return { running: agentAlive(record), pid: record?.pid ?? null };
}

function writeAgent(home: string, record: AgentRecord): void {
  const path = agentPath(home);
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Take the agent slot; null when a live agent already holds it. */
export function acquireAgent(home: string, now: () => number = Date.now): AgentRecord | null {
  mkdirSync(join(home, "sync"), { recursive: true, mode: 0o700 });
  const mine: AgentRecord = { pid: process.pid, startedAt: now(), beat: now() };
  try { writeFileSync(agentPath(home), JSON.stringify(mine), { flag: "wx", mode: 0o600 }); return mine; } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const held = readAgent(home);
  if (held && held.pid !== process.pid && agentAlive(held)) return null;
  try { unlinkSync(agentPath(home)); } catch { /* raced */ }
  try { writeFileSync(agentPath(home), JSON.stringify(mine), { flag: "wx", mode: 0o600 }); return mine; } catch { return null; }
}

export function releaseAgent(home: string): void {
  if (readAgent(home)?.pid === process.pid) { try { unlinkSync(agentPath(home)); } catch { /* gone */ } }
}

// ── the loop ────────────────────────────────────────────────────────────────

export type AgentRun = { reason: "start" | "watch" | "poll" | "retry"; ms: number; result: SyncResult | null; error?: string };
export type AgentDeps = {
  home: string; ledger: Ledger; signal: AbortSignal;
  keys?: SyncKeyStore;
  /** Raw hubs (tests); default: sync.json. Each run gets fresh guards. */
  hubs?: SyncHub[];
  pollMs?: number; watchMs?: number; callTimeoutMs?: number; baseBackoffMs?: number; maxBackoffMs?: number; runGapMs?: number;
  onRun?: (run: AgentRun) => void;
};

/** Resolves after `ms`, or at once when `signal` aborts; `cancel` frees the timer when something else won. */
function pause(ms: number, signal: AbortSignal): { done: Promise<void>; cancel: () => void } {
  let finish = () => undefined as void;
  const done = new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => finish(), ms);
    finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    signal.addEventListener("abort", finish, { once: true });
  });
  return { done, cancel: () => finish() };
}

type Watcher = { hub: SyncHub; cursor: string | null; pending: Promise<void> | null; retryAt: number; failures: number };

/** Every hub failed to answer (or the run threw): the agent backs off instead of hammering. */
function failing(result: SyncResult | null, hubs: number): boolean {
  if (!result) return true;
  const down = new Set(result.problems.filter((p) => p.kind === "unreachable").map((p) => p.hub));
  return hubs > 0 && down.size >= hubs;
}

/**
 * Run until `signal` aborts. Each round: one full sync (push + pull, serving
 * Stop push requests that landed meanwhile), then wait for the first of: a
 * watched hub reporting a change, the poll interval, or the backoff after a
 * failing round (1 s doubling to 5 min). Never throws for a hub or sync error.
 */
export async function runSyncAgent(deps: AgentDeps): Promise<{ runs: number; errors: number }> {
  const raw = deps.hubs ?? readSyncSettings(deps.home).hubs.map((address) => hubFromAddress(address, undefined, { home: deps.home }));
  const pollMs = deps.pollMs ?? readAgentSettings(deps.home).pollMs;
  const watchMs = deps.watchMs ?? AGENT_WATCH_MS;
  const callTimeoutMs = deps.callTimeoutMs ?? HUB_CALL_TIMEOUT_MS;
  const maxBackoffMs = deps.maxBackoffMs ?? AGENT_MAX_BACKOFF_MS;
  const baseBackoffMs = deps.baseBackoffMs ?? 1000;
  const watchers: Watcher[] = raw.filter((hub) => typeof hub.watch === "function").map((hub) => ({ hub: guardHub(hub, callTimeoutMs, undefined, deps.signal), cursor: null, pending: null, retryAt: 0, failures: 0 }));
  let changed = false;
  let runs = 0;
  let errors = 0;
  let backoff = 0;
  let reason: AgentRun["reason"] = "start";

  // A cursor taken BEFORE the first sync: anything that lands during it still wakes the first watch.
  await Promise.all(watchers.map(async (w) => {
    try { w.cursor = (await w.hub.watch!(null, 0)).cursor; } catch { w.failures = 1; }
  }));

  const arm = (w: Watcher): void => {
    if (w.pending || Date.now() < w.retryAt || deps.signal.aborted) return;
    const armedAt = Date.now();
    w.pending = w.hub.watch!(w.cursor, watchMs).then(
      (answer) => { w.cursor = answer.cursor; w.failures = 0; if (answer.changed) changed = true; },
      () => { w.failures++; w.retryAt = Date.now() + Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(w.failures, 16)); },
    ).finally(() => { w.pending = null; w.retryAt = Math.max(w.retryAt, armedAt + WATCH_MIN_INTERVAL_MS); });
  };
  const runGapMs = deps.runGapMs ?? RUN_MIN_GAP_MS;
  let lastStart = 0;

  while (!deps.signal.aborted) {
    if (reason === "watch" && Date.now() - lastStart < runGapMs) {
      const nap = pause(lastStart + runGapMs - Date.now(), deps.signal);
      await nap.done;
      if (deps.signal.aborted) break;
    }
    changed = false;
    lastStart = Date.now();
    const started = performance.now();
    let result: SyncResult | null = null;
    let error: string | undefined;
    try {
      // Fresh guards per run: a hub cut in one run is not written off for good.
      const hubs = raw.map((hub) => guardHub(hub, callTimeoutMs, undefined, deps.signal));
      const covered = await runCovering(deps.home, () => syncNow({ home: deps.home, ledger: deps.ledger, keys: deps.keys, hubs, receipt: "on-change" }));
      result = covered.result;
    } catch (err) {
      error = message(err);
    }
    runs++;
    const bad = error !== undefined || failing(result, raw.length);
    if (bad) errors++;
    backoff = bad ? Math.min(maxBackoffMs, backoff ? backoff * 2 : baseBackoffMs) : 0;
    deps.onRun?.({ reason, ms: Math.round(performance.now() - started), result, ...(error ? { error } : {}) });
    if (deps.signal.aborted) break;
    // Wait for a change, the poll, or the end of the backoff.
    const until = Date.now() + (backoff || pollMs);
    reason = backoff ? "retry" : "poll";
    while (!deps.signal.aborted && Date.now() < until && !changed) {
      watchers.forEach(arm);
      const pending = watchers.map((w) => w.pending).filter((p): p is Promise<void> => p !== null);
      const nextRetry = Math.min(...watchers.filter((w) => !w.pending).map((w) => w.retryAt), Infinity);
      const wake = Math.min(until, nextRetry) - Date.now();
      const nap = pause(Math.max(wake, 10), deps.signal);
      await Promise.race([...pending, nap.done]);
      nap.cancel();
    }
    if (changed) reason = "watch";
  }
  return { runs, errors };
}

/**
 * The foreground command: take the agent slot, run until SIGINT/SIGTERM, keep
 * `sync/agent.json` current (beat, last run, last error) for `status`.
 */
export async function agentMain(input: { home: string; ledger: Ledger; keys?: SyncKeyStore; log?: (line: string) => void }): Promise<number> {
  const log = input.log ?? ((line: string) => console.log(line));
  const slot = acquireAgent(input.home);
  if (!slot) { log("A sync agent is already running for this home."); return 0; }
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const record: AgentRecord = slot;
  try {
    input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncAgentStarted", payload: { pid: process.pid, pollMs: readAgentSettings(input.home).pollMs } });
    log(`Sync agent running (pid ${process.pid}). Ctrl-C stops it.`);
    const done = await runSyncAgent({
      home: input.home, ledger: input.ledger, keys: input.keys, signal: stop.signal,
      onRun: (run) => {
        record.beat = Date.now();
        const r = run.result;
        record.lastRun = { at: Date.now(), ms: run.ms, reason: run.reason, pushed: r?.pushed ?? 0, pulled: r?.pulled ?? 0, applied: r?.applied ?? 0, problems: r?.problems.length ?? 0, ...(r?.problems.some((p) => p.kind === "busy") ? { busy: true } : {}) };
        if (run.error || (r && r.problems.length)) record.lastError = { at: Date.now(), detail: redact(run.error ?? r!.problems.map((p) => `${p.kind}: ${p.detail}`).join("; ").slice(0, 400)) };
        try { writeAgent(input.home, record); } catch { /* status is a courtesy */ }
        if (r && (r.pushed || r.applied)) log(redact(`${new Date().toISOString()} ${run.reason}: ${r.pushed} pushed, ${r.pulled} pulled, ${r.applied} applied`));
        if (run.error) log(redact(`${new Date().toISOString()} error: ${run.error}`));
      },
    });
    input.ledger.append({ agent: "opengate", sessionId: "sync", eventType: "SyncAgentStopped", payload: { pid: process.pid, runs: done.runs, errors: done.errors } });
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    releaseAgent(input.home);
  }
}

// ── the OS service ──────────────────────────────────────────────────────────

export type ServicePlatform = "darwin" | "linux" | "win32";
export const AGENT_LABEL = "com.opengate.sync-agent";
export const AGENT_UNIT = "opengate-sync-agent.service";
export const AGENT_TASK = "opengate-sync-agent";

export type ServicePlan = {
  platform: ServicePlatform;
  /** The file written (plist, unit, task XML). */
  path: string;
  content: string | Buffer;
  install: string[][];
  remove: string[][];
  /** Commands whose exit 0 means "loaded". */
  query: string[][];
  note?: string;
};

export type ServiceEnv = { userHome: string; opengateHome: string; node: string; script: string; uid?: number; envHome?: string };

const xml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// systemd: double-quoted words, `\` and `"` escaped, `%` doubled (specifiers), `$` doubled (no expansion).
const unitWord = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
// PowerShell single-quoted literal.
const psWord = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/** What `sync agent install` writes and runs on each OS. Pure: no file, no process. */
export function planAgentService(platform: ServicePlatform, env: ServiceEnv): ServicePlan {
  const logs = join(env.opengateHome, "logs");
  const argv = [env.node, env.script, "sync", "agent"];
  if (platform === "darwin") {
    const path = posix.join(env.userHome, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);
    const domain = `gui/${env.uid ?? 0}`;
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>${env.envHome ? `
  <key>EnvironmentVariables</key>
  <dict>
    <key>OPENGATE_HOME</key>
    <string>${xml(env.envHome)}</string>
  </dict>` : ""}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(join(logs, "sync-agent.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logs, "sync-agent.err.log"))}</string>
</dict>
</plist>
`;
    return {
      platform, path, content,
      install: [["launchctl", "bootout", domain, path], ["launchctl", "bootstrap", domain, path]],
      remove: [["launchctl", "bootout", domain, path]],
      query: [["launchctl", "print", `${domain}/${AGENT_LABEL}`]],
    };
  }
  if (platform === "linux") {
    const path = posix.join(env.userHome, ".config", "systemd", "user", AGENT_UNIT);
    const content = `[Unit]
Description=Golden Gate sync agent (opengate sync agent)
After=network-online.target

[Service]
ExecStart=${argv.map(unitWord).join(" ")}
${env.envHome ? `Environment=${unitWord(`OPENGATE_HOME=${env.envHome}`)}\n` : ""}Restart=always
RestartSec=30

[Install]
WantedBy=default.target
`;
    return {
      platform, path, content,
      install: [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", AGENT_UNIT]],
      remove: [["systemctl", "--user", "disable", "--now", AGENT_UNIT]],
      query: [["systemctl", "--user", "is-active", "--quiet", AGENT_UNIT]],
      note: "A systemd user service stops when you log out unless lingering is on: `loginctl enable-linger $USER`.",
    };
  }
  // Windows: Task Scheduler from an XML definition, because only XML can say
  // "keep running on battery" and "no 72-hour limit" (schtasks flags cannot).
  // A five-minute repeating trigger is the keep-alive (a logon trigger needs an
  // administrator); IgnoreNew + the agent's own lock keep it to one instance.
  // PowerShell -WindowStyle Hidden keeps a console window from staying open.
  const path = join(env.opengateHome, "sync", "agent-task.xml");
  const command = `& ${argv.map(psWord).join(" ")}`;
  const setHome = env.envHome ? `$env:OPENGATE_HOME=${psWord(env.envHome)}; ` : "";
  const args = `-NoProfile -NonInteractive -WindowStyle Hidden -Command "${(setHome + command).replace(/"/g, '\\"')}"`;
  const text = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Golden Gate sync agent (opengate sync agent)</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>powershell.exe</Command>
      <Arguments>${xml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
  // schtasks /XML reads UTF-16 with a byte-order mark.
  const content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  return {
    platform, path, content,
    install: [["schtasks", "/Create", "/TN", AGENT_TASK, "/XML", path, "/F"], ["schtasks", "/Run", "/TN", AGENT_TASK]],
    remove: [["schtasks", "/End", "/TN", AGENT_TASK], ["schtasks", "/Delete", "/TN", AGENT_TASK, "/F"]],
    query: [["schtasks", "/Query", "/TN", AGENT_TASK]],
    note: "Windows has no keychain backend yet: the agent needs OPENGATE_SYNC_KEY in your user environment.",
  };
}

export type ServiceDeps = {
  /** Runs one command; throws on a non-zero exit. */
  exec: (argv: string[]) => void;
  write: (path: string, content: string | Buffer) => void;
  remove: (path: string) => void;
  exists: (path: string) => boolean;
};

export const realServiceDeps: ServiceDeps = {
  exec: (argv) => { execFileSync(argv[0]!, argv.slice(1), { stdio: "pipe", windowsHide: true }); },
  write: (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content, { mode: 0o600 }); },
  remove: (path) => { try { unlinkSync(path); } catch { /* gone */ } },
  exists: (path) => existsSync(path),
};

/** Write the definition, then load it. The first command of a launchd install (bootout) may fail: nothing was loaded yet. */
export function installAgentService(plan: ServicePlan, deps: ServiceDeps): void {
  deps.write(plan.path, plan.content);
  plan.install.forEach((argv, index) => {
    try { deps.exec(argv); } catch (err) {
      if (plan.platform === "darwin" && index === 0) return;
      throw err;
    }
  });
}

export function removeAgentService(plan: ServicePlan, deps: ServiceDeps): void {
  for (const argv of plan.remove) { try { deps.exec(argv); } catch { /* not loaded / not running */ } }
  if (deps.exists(plan.path)) deps.remove(plan.path);
}

export type ServiceState = { written: boolean; loaded: boolean; running: boolean; agent: AgentRecord | null };

export function agentServiceState(plan: ServicePlan, home: string, deps: ServiceDeps): ServiceState {
  let loaded = false;
  try { plan.query.forEach((argv) => deps.exec(argv)); loaded = plan.query.length > 0; } catch { loaded = false; }
  const agent = readAgent(home);
  return { written: deps.exists(plan.path), loaded, running: agentAlive(agent), agent };
}

const ago = (ms: number): string => ms < 90_000 ? `${Math.round(ms / 1000)} s ago` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : `${Math.round(ms / 3_600_000)} h ago`;

export function renderAgentState(state: ServiceState, now = Date.now()): string {
  const lines = [`service  ${state.written ? "installed" : "not installed"}${state.written ? ` · ${state.loaded ? "loaded" : "not loaded"}` : ""}`];
  const a = state.agent;
  lines.push(`agent    ${state.running && a ? `running (pid ${a.pid}, up ${ago(now - a.startedAt).replace(" ago", "")}, last beat ${ago(now - a.beat)})` : "not running"}`);
  if (a?.lastRun) lines.push(`last run ${ago(now - a.lastRun.at)} (${a.lastRun.reason}, ${a.lastRun.ms} ms): ${a.lastRun.pushed} pushed, ${a.lastRun.pulled} pulled, ${a.lastRun.applied} applied${a.lastRun.problems ? `, ${a.lastRun.problems} problem(s)` : ""}`);
  if (a?.lastError) lines.push(`last err ${ago(now - a.lastError.at)}: ${a.lastError.detail}`);
  return redact(lines.join("\n"));
}

// ── the CLI bodies (cli.ts only dispatches) ─────────────────────────────────

export const SYNC_RUNTIME_USAGE = "Usage: opengate sync push [--quiet] | agent [--once] | agent install|remove|status";

/** `opengate sync push|agent …`. Returns the exit code. */
export async function syncRuntimeCli(args: string[], input: { home: string; ledger: Ledger; keys?: SyncKeyStore; service?: ServiceDeps; platform?: NodeJS.Platform; log?: (line: string) => void; error?: (line: string) => void }): Promise<number> {
  const log = input.log ?? ((line: string) => console.log(line));
  const error = input.error ?? ((line: string) => console.error(line));
  const [sub, action] = args;
  const has = (flag: string) => args.includes(`--${flag}`);
  if (sub === "push") {
    const quiet = has("quiet");
    try {
      const out = await runPush({ home: input.home, ledger: input.ledger, keys: input.keys });
      if (!quiet) {
        if (out.servedBy === "waiter") log("Another push is already waiting for the running sync; it will push this too.");
        else if (out.result) {
          log(redact(`Pushed ${out.result.pushed}, ${out.result.queued} queued${out.rounds > 1 ? ` (${out.rounds} rounds)` : ""}.`));
          for (const p of out.result.problems) log(redact(`  ${p.kind}: ${p.device ?? p.hub}${p.seq ? `/${p.seq}` : ""} — ${p.detail}`));
        } else log("A sync run held the lock the whole time; the request stays for the next run.");
      }
      return 0;
    } catch (err) {
      // Detached from a hook: the log is the only place this can surface.
      if (!quiet) error(message(err));
      return quiet ? 0 : 1;
    }
  }
  if (sub !== "agent") { error(SYNC_RUNTIME_USAGE); return 2; }
  if (action === undefined || action.startsWith("--")) {
    if (has("once")) {
      const result = await syncNow({ home: input.home, ledger: input.ledger, keys: input.keys, hubs: readSyncSettings(input.home).hubs.map((a) => guardHub(hubFromAddress(a, undefined, { home: input.home }), HUB_CALL_TIMEOUT_MS)) });
      log(redact(`Sync: ${result.pushed} pushed, ${result.pulled} pulled, ${result.applied} applied, ${result.queued} queued.`));
      return 0;
    }
    return agentMain({ home: input.home, ledger: input.ledger, keys: input.keys, log });
  }
  const platform = input.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") { error(`No service manager support on ${platform}; run \`opengate sync agent\` under your own supervisor.`); return 1; }
  const envHome = process.env.OPENGATE_HOME;
  const plan = planAgentService(platform, {
    userHome: homedir(), opengateHome: input.home, node: process.execPath, script: realpathSync(process.argv[1]!),
    uid: process.getuid?.(), ...(envHome ? { envHome } : {}),
  });
  const deps = input.service ?? realServiceDeps;
  if (action === "status") {
    log(renderAgentState(agentServiceState(plan, input.home, deps)));
    try {
      const status = await syncStatus({ home: input.home, ledger: input.ledger });
      for (const hub of status.hubs) log(redact(`hub      ${hub.address}  ${hub.reachable ? `reachable ${hub.ms} ms · lag ${hub.lag ?? "?"}` : `unreachable — ${hub.error ?? "no answer"}`}`));
    } catch (err) { log(redact(`hub      ${message(err)}`)); }
    return 0;
  }
  if (action === "remove") {
    removeAgentService(plan, deps);
    input.ledger.append({ agent: "opengate", sessionId: "cli", eventType: "SyncAgentServiceRemoved", payload: { platform } });
    log("Removed. Records still push at the end of every turn; pulls happen at session start and on `opengate sync now`.");
    return 0;
  }
  if (action === "install") {
    try { readSyncSettings(input.home); } catch (err) { error(message(err)); return 1; }
    mkdirSync(join(input.home, "logs"), { recursive: true, mode: 0o700 });
    try { installAgentService(plan, deps); } catch (err) { error(`Service install failed: ${message(err)}`); return 1; }
    input.ledger.append({ agent: "opengate", sessionId: "cli", eventType: "SyncAgentServiceInstalled", payload: { platform, path: redact(plan.path) } });
    log(redact(`Installed and started (${plan.path}). It keeps this device in sync while no session runs. Remove with: opengate sync agent remove`));
    if (plan.note) log(plan.note);
    return 0;
  }
  error(SYNC_RUNTIME_USAGE);
  return 2;
}
