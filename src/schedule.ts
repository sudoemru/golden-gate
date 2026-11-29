/** OS-owned timers for opengate commands. There is deliberately no daemon. */
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, posix } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Ledger } from "./ledger.ts";
import { RECEIPT_WINDOW } from "./tasks.ts";
import { redact } from "./redact.ts";

export type SchedulePlatform = "darwin" | "linux";
export type ScheduleSpec = { name: string; spec: string; argv: string[]; logHome?: string };
export type SchedulePlan = { path: string; content: string; install: string[] };
export type Schedule = ScheduleSpec & {
  path: string;
  sessionId: string;
  createdAt: string;
  sourceEventIds: number[];
};

export class ScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleError";
  }
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SUBCOMMANDS = new Set([
  "hook", "init", "log", "waste", "import", "rule", "panel", "maintain", "doctor", "schedule",
  "gate", "policy", "skill-value", "friction", "coach", "continuity", "report", "ack", "todo", "goal",
  "agent", "note", "notes", "closeout", "distill", "recall", "context", "search", "why", "history",
  "redact", "decide", "mcp", "session-hint", "verify", "stats", "path", "update",
]);
const DAILY = /^daily@(\d{2}):(\d{2})$/;
const WEEKLY = /^weekly@([0-6]):(\d{2}):(\d{2})$/;

type Parsed = { kind: "hourly" } | { kind: "daily"; hour: number; minute: number } |
  { kind: "weekly"; dow: number; hour: number; minute: number };

export function parseScheduleSpec(value: string): Parsed {
  if (value === "hourly") return { kind: "hourly" };
  const daily = DAILY.exec(value);
  if (daily) {
    const hour = Number(daily[1]), minute = Number(daily[2]);
    if (hour < 24 && minute < 60) return { kind: "daily", hour, minute };
  }
  const weekly = WEEKLY.exec(value);
  if (weekly) {
    const dow = Number(weekly[1]), hour = Number(weekly[2]), minute = Number(weekly[3]);
    if (hour < 24 && minute < 60) return { kind: "weekly", dow, hour, minute };
  }
  throw new ScheduleError("Invalid schedule. Use hourly, daily@HH:MM, or weekly@DOW:HH:MM (DOW 0-6, Sunday-Saturday).");
}

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function unxml(value: string): string {
  return value.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&");
}

function shell(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function cronTime(parsed: Parsed): string {
  if (parsed.kind === "hourly") return "0 * * * *";
  if (parsed.kind === "daily") return `${parsed.minute} ${parsed.hour} * * *`;
  return `${parsed.minute} ${parsed.hour} * * ${parsed.dow}`;
}

function calendarXml(parsed: Parsed): string {
  if (parsed.kind === "hourly") return "      <key>Minute</key>\n      <integer>0</integer>";
  const weekday = parsed.kind === "weekly"
    ? `\n      <key>Weekday</key>\n      <integer>${parsed.dow + 1}</integer>`
    : "";
  return `      <key>Hour</key>\n      <integer>${parsed.hour}</integer>\n      <key>Minute</key>\n      <integer>${parsed.minute}</integer>${weekday}`;
}

/** Pure description of the file and OS registration commands. */
/**
 * The runtime is written as an absolute path, never looked up. Measured
 * 17.09.2026: the first scheduled run (launchd, 03:44) died with
 * `env: node: No such file or directory` — launchd's PATH has no fnm/nvm
 * node, so the `#!/usr/bin/env node` shim cannot start. process.execPath
 * is the node that is running right now; the entry it writes runs it directly.
 */
export function planSchedule(spec: ScheduleSpec, platform: SchedulePlatform, home: string, bin: string, node: string = process.execPath): SchedulePlan {
  if (!NAME.test(spec.name)) throw new ScheduleError("Invalid schedule name. Use lowercase letters, numbers, dots, underscores, or dashes.");
  if (spec.argv[0] !== bin) throw new ScheduleError("Schedules can only run opengate through the resolved opengate binary.");
  if (spec.argv.length < 2 || !SUBCOMMANDS.has(spec.argv[1]!)) throw new ScheduleError("An opengate subcommand is required after --; external programs are refused.");
  const parsed = parseScheduleSpec(spec.spec);
  if (platform === "linux") {
    const path = `crontab:# opengate:${spec.name}`;
    const content = `${cronTime(parsed)} ${[node, ...spec.argv].map(shell).join(" ")}`;
    return { path, content, install: ["crontab -"] };
  }
  // launchd and cron paths are POSIX whatever host plans them (04.10 Windows CI).
  const path = posix.join(home, "Library", "LaunchAgents", `com.opengate.${spec.name}.plist`);
  // Two files, not one: launchd opens StandardOutPath and StandardErrorPath as
  // separate descriptors without O_APPEND, so pointed at the same file they
  // overwrite each other — measured 22.09: a distill's whole report (stdout)
  // vanished under its own per-fact progress lines (stderr).
  const log = posix.join(spec.logHome ?? posix.join(home, ".opengate"), "logs", `schedule-${spec.name}.log`);
  const errLog = posix.join(spec.logHome ?? posix.join(home, ".opengate"), "logs", `schedule-${spec.name}.err.log`);
  const args = [node, ...spec.argv].map((arg) => `      <string>${xml(arg)}</string>`).join("\n");
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.opengate.${xml(spec.name)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
${calendarXml(parsed)}
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(errLog)}</string>
</dict>
</plist>
`;
  return {
    path,
    content,
    install: [
      `launchctl bootout gui/$UID ${shell(path)}`,
      `launchctl bootstrap gui/$UID ${shell(path)}`,
    ],
  };
}

/** Replace the tagged entry and its following cron line, preserving everything else. */
export function mergeCrontab(existing: string, name: string, cronLine: string): string {
  const tag = `# opengate:${name}`;
  const lines = existing.replace(/\n$/, "").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === tag) {
      i++;
      continue;
    }
    if (lines[i] !== "" || out.length) out.push(lines[i]!);
  }
  out.push(tag, cronLine);
  return `${out.join("\n")}\n`;
}

export function removeFromCrontab(existing: string, name: string): string {
  const tag = `# opengate:${name}`;
  const lines = existing.replace(/\n$/, "").split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === tag) { i++; continue; }
    if (lines[i] !== "" || out.length) out.push(lines[i]!);
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

export function nextRun(spec: string, now = new Date()): Date {
  const parsed = parseScheduleSpec(spec);
  const next = new Date(now);
  next.setSeconds(0, 0);
  if (parsed.kind === "hourly") {
    next.setMinutes(0);
    next.setHours(next.getHours() + 1);
    return next;
  }
  next.setHours(parsed.hour, parsed.minute, 0, 0);
  if (parsed.kind === "daily") {
    if (next <= now) next.setDate(next.getDate() + 1);
    return next;
  }
  let days = (parsed.dow - next.getDay() + 7) % 7;
  if (days === 0 && next <= now) days = 7;
  next.setDate(next.getDate() + days);
  return next;
}

export class ScheduleStore {
  private db: DatabaseSync;
  constructor(ledger: Ledger) { this.db = ledger.database; }

  add(input: Omit<Schedule, "createdAt" | "sourceEventIds">): Schedule {
    if (!NAME.test(input.name)) throw new ScheduleError("Invalid schedule name.");
    parseScheduleSpec(input.spec);
    const createdAt = new Date().toISOString();
    const sourceEventIds = (this.db.prepare(
      "SELECT id FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?",
    ).all(input.sessionId, RECEIPT_WINDOW) as Array<{ id: number }>).map((row) => row.id).reverse();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO schedules (name, spec, argv_json, path, session_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET spec=excluded.spec, argv_json=excluded.argv_json,
          path=excluded.path, session_id=excluded.session_id, created_at=excluded.created_at`)
        .run(input.name, input.spec, JSON.stringify(input.argv), input.path, input.sessionId, createdAt);
      this.db.prepare("DELETE FROM schedule_sources WHERE schedule_name = ?").run(input.name);
      const link = this.db.prepare("INSERT INTO schedule_sources (schedule_name, event_id) VALUES (?, ?)");
      for (const id of sourceEventIds) link.run(input.name, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { ...input, createdAt, sourceEventIds };
  }

  all(): Schedule[] {
    const rows = this.db.prepare("SELECT name, spec, argv_json, path, session_id, created_at FROM schedules ORDER BY name").all() as Array<{
      name: string; spec: string; argv_json: string; path: string; session_id: string; created_at: string;
    }>;
    const sources = this.db.prepare("SELECT event_id FROM schedule_sources WHERE schedule_name = ? ORDER BY event_id");
    return rows.map((row) => ({
      name: row.name, spec: row.spec, argv: JSON.parse(row.argv_json) as string[], path: row.path,
      sessionId: row.session_id, createdAt: row.created_at,
      sourceEventIds: (sources.all(row.name) as Array<{ event_id: number }>).map((source) => source.event_id),
    }));
  }

  get(name: string): Schedule | null { return this.all().find((row) => row.name === name) ?? null; }
  remove(name: string): boolean { return this.db.prepare("DELETE FROM schedules WHERE name = ?").run(name).changes > 0; }
}

function currentCrontab(): string {
  try { return execFileSync("crontab", ["-l"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return ""; }
}

function writeCrontab(content: string): void {
  execFileSync("crontab", ["-"], { input: content, stdio: ["pipe", "ignore", "pipe"] });
}

/** Thin side-effect layer used only by the CLI. */
export function installSchedule(plan: SchedulePlan, name: string, platform: SchedulePlatform): void {
  if (platform === "linux") {
    writeCrontab(mergeCrontab(currentCrontab(), name, plan.content));
    return;
  }
  mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 });
  const encodedLog = plan.content.match(/<key>StandardOutPath<\/key>\s*<string>([^<]+)/)?.[1];
  if (encodedLog) mkdirSync(dirname(unxml(encodedLog)), { recursive: true, mode: 0o700 });
  writeFileSync(plan.path, plan.content, { mode: 0o600 });
  const domain = `gui/${process.getuid?.() ?? 0}`;
  try { execFileSync("launchctl", ["bootout", domain, plan.path], { stdio: "ignore" }); } catch { /* absent is expected */ }
  execFileSync("launchctl", ["bootstrap", domain, plan.path], { stdio: "pipe" });
}

export function uninstallSchedule(schedule: Schedule, platform: SchedulePlatform): void {
  if (platform === "linux") {
    writeCrontab(removeFromCrontab(currentCrontab(), schedule.name));
    return;
  }
  const domain = `gui/${process.getuid?.() ?? 0}`;
  try { execFileSync("launchctl", ["bootout", domain, schedule.path], { stdio: "ignore" }); } catch { /* already stopped */ }
  if (existsSync(schedule.path)) unlinkSync(schedule.path);
}

export function runSchedule(schedule: Schedule): number {
  return spawnSync(schedule.argv[0]!, schedule.argv.slice(1), { stdio: "inherit" }).status ?? 1;
}

export function crontabHas(name: string): boolean {
  return currentCrontab().split(/\r?\n/).includes(`# opengate:${name}`);
}

export type ScheduleState = { written: boolean; loaded: boolean };

export function inspectSchedule(schedule: Schedule, platform: SchedulePlatform): ScheduleState {
  if (platform === "linux") {
    const present = crontabHas(schedule.name);
    return { written: present, loaded: present };
  }
  const written = existsSync(schedule.path);
  let loaded = false;
  if (written) {
    try {
      execFileSync("launchctl", ["list", `com.opengate.${schedule.name}`], { stdio: "ignore" });
      loaded = true;
    } catch { /* a plist can exist without launchd loading it */ }
  }
  return { written, loaded };
}

export function renderSchedules(rows: Array<Schedule & ScheduleState>, now = new Date()): string {
  const header = ["name", "spec", "next run", "path", "written", "loaded"];
  const body = rows.map((row) => [
    redact(row.name), redact(row.spec), nextRun(row.spec, now).toISOString(), redact(row.path),
    row.written ? "yes" : "no", row.loaded ? "yes" : "no",
  ]);
  const widths = header.map((label, index) => Math.max(label.length, ...body.map((row) => row[index]!.length)));
  return [header, ...body].map((row) => row.map((cell, index) => index === row.length - 1 ? cell : cell.padEnd(widths[index]!)).join("  ")).join("\n");
}
