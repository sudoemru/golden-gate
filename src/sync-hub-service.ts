import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { opengateHome } from "./ledger.ts";

/*
 * `opengate hub install` — keep `hub serve` running across reboots: a launchd
 * LaunchAgent (macOS), a systemd user unit (Linux) or a Task Scheduler task
 * (Windows). Mirrors `opengate telegram service install`, but dry by default:
 * it prints the file and the commands, and changes nothing without --apply.
 * Planning is pure; the side effects take an injected executor, so tests never
 * touch the real launchd, systemd or Task Scheduler.
 */

export type ServicePlatform = "darwin" | "linux" | "win32";
export type ServiceFile = { path: string; content: string; mode: number };
export type ServiceCommand = { argv: string[]; optional?: boolean };
export type ServicePlan = { platform: ServicePlatform; files: ServiceFile[]; dirs: string[]; commands: ServiceCommand[]; notes: string[] };

export type HubServiceInput = {
  platform: ServicePlatform;
  /** The user's home directory (where LaunchAgents / systemd user units live). */
  userHome: string;
  /** OPENGATE_HOME, for logs and the Windows wrapper. */
  ogHome: string;
  node: string;
  script: string;
  dir: string;
  host: string;
  port: number;
  uid?: number;
  user?: string;
};

export const HUB_SERVICE = { label: "com.opengate.hub", unit: "opengate-hub.service", task: "opengate-hub" } as const;

const xml = (v: string): string => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function refuseControl(values: string[]): void {
  if (values.some((v) => /[\r\n\0]/.test(v))) throw new Error("service paths must not contain line breaks");
}

// systemd unquotes "…" with C-style escapes; % starts a specifier and $ a variable.
const systemdArg = (v: string): string => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

function cmdArg(v: string): string {
  if (/["%]/.test(v)) throw new Error(`a Windows service path cannot contain " or %: ${v}`);
  return `"${v}"`;
}

export function hubServeArgs(input: Pick<HubServiceInput, "dir" | "host" | "port">): string[] {
  return ["hub", "serve", "--dir", input.dir, "--host", input.host, "--port", String(input.port)];
}

export function planHubService(input: HubServiceInput): ServicePlan {
  const argv = [input.node, input.script, ...hubServeArgs(input)];
  refuseControl([...argv, input.userHome, input.ogHome]);
  if (input.platform === "darwin") {
    const path = posix.join(input.userHome, "Library", "LaunchAgents", `${HUB_SERVICE.label}.plist`);
    const logs = posix.join(input.ogHome, "logs");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${HUB_SERVICE.label}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xml(posix.join(logs, "hub.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(posix.join(logs, "hub.err.log"))}</string>
</dict>
</plist>
`;
    const domain = `gui/${input.uid ?? 0}`;
    return {
      platform: "darwin",
      files: [{ path, content, mode: 0o600 }],
      dirs: [logs],
      commands: [
        { argv: ["launchctl", "bootout", domain, path], optional: true },
        { argv: ["launchctl", "bootstrap", domain, path] },
      ],
      notes: ["A LaunchAgent runs while this user is logged in. On a Mac without a logged-in user, enable automatic login, or run it as a LaunchDaemon (root)."],
    };
  }
  if (input.platform === "linux") {
    const path = posix.join(input.userHome, ".config", "systemd", "user", HUB_SERVICE.unit);
    const content = `[Unit]
Description=opengate sync hub (records are end-to-end encrypted; the hub holds no secret)
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${argv.map(systemdArg).join(" ")}
Restart=always
RestartSec=5
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
    return {
      platform: "linux",
      files: [{ path, content, mode: 0o644 }],
      dirs: [],
      commands: [
        { argv: ["systemctl", "--user", "daemon-reload"] },
        { argv: ["systemctl", "--user", "enable", "--now", HUB_SERVICE.unit] },
        // Without lingering a user unit starts only once that user logs in.
        { argv: ["loginctl", "enable-linger", input.user ?? "$USER"], optional: true },
      ],
      notes: ["`loginctl enable-linger` starts the user service at boot without a login session; if it is refused, ask an administrator to run it once for this user.", "Logs: journalctl --user -u opengate-hub"],
    };
  }
  const wrapper = win32.join(input.ogHome, "bin", "opengate-hub.cmd");
  const log = win32.join(input.ogHome, "logs", "hub.log");
  const content = [
    "@echo off",
    "rem Written by `opengate hub install`: runs the sync hub and restarts it if it exits.",
    ":loop",
    `${argv.map(cmdArg).join(" ")} >> ${cmdArg(log)} 2>&1`,
    "timeout /t 5 /nobreak >nul",
    "goto loop",
    "",
  ].join("\r\n");
  return {
    platform: "win32",
    files: [{ path: wrapper, content, mode: 0o600 }],
    dirs: [win32.dirname(log)],
    commands: [
      { argv: ["schtasks", "/Create", "/F", "/TN", HUB_SERVICE.task, "/SC", "ONLOGON", "/TR", `"${wrapper}"`] },
      { argv: ["schtasks", "/Run", "/TN", HUB_SERVICE.task] },
    ],
    notes: ["The task starts at this user's logon. On a server nobody logs on to, create it once as administrator with /SC ONSTART /RU SYSTEM instead.", "Written for Windows; not yet run on a Windows machine."],
  };
}

const shown = (argv: string[]): string => argv.map((a) => (/^[A-Za-z0-9_./:=@$-]+$/.test(a) ? a : `'${a.replaceAll("'", `'"'"'`)}'`)).join(" ");

export function renderServicePlan(plan: ServicePlan): string {
  const lines: string[] = [];
  for (const file of plan.files) lines.push(`# ${file.path}`, file.content.replace(/\r\n/g, "\n").trimEnd(), "");
  lines.push("Commands:");
  for (const command of plan.commands) lines.push(`  ${shown(command.argv)}${command.optional ? "   (may fail; not fatal)" : ""}`);
  for (const note of plan.notes) lines.push(`Note: ${note}`);
  return lines.join("\n");
}

export type ServiceDeps = {
  exec?: (argv: string[]) => void;
  write?: (path: string, content: string, mode: number) => void;
  mkdir?: (path: string) => void;
};

/** Writes the files and runs the commands. Returns warnings from optional commands; a required one throws. */
export function applyServicePlan(plan: ServicePlan, deps: ServiceDeps = {}): string[] {
  const mkdir = deps.mkdir ?? ((path: string) => mkdirSync(path, { recursive: true, mode: 0o700 }));
  const write = deps.write ?? ((path: string, content: string, mode: number) => writeFileSync(path, content, { mode }));
  const exec = deps.exec ?? ((argv: string[]) => { execFileSync(argv[0]!, argv.slice(1), { stdio: "pipe" }); });
  for (const dir of plan.dirs) mkdir(dir);
  for (const file of plan.files) {
    mkdir(plan.platform === "win32" ? win32.dirname(file.path) : dirname(file.path));
    write(file.path, file.content, file.mode);
  }
  const warnings: string[] = [];
  for (const command of plan.commands) {
    try { exec(command.argv); } catch (err) {
      if (!command.optional) throw new Error(`${shown(command.argv)} failed: ${(err as Error).message}`);
      if (command.argv[0] !== "launchctl") warnings.push(`${shown(command.argv)} failed: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  return warnings;
}

export function runHubInstall(
  options: { dir: string; host: string; port: number; apply: boolean },
  io: { log: (line: string) => void; err: (line: string) => void },
  deps: ServiceDeps & { platform?: NodeJS.Platform; userHome?: string; ogHome?: string; node?: string; script?: string; uid?: number; user?: string } = {},
): number {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    io.err(`opengate hub install supports macOS, Linux and Windows; on ${platform} run \`opengate hub serve\` under your own supervisor.`);
    return 1;
  }
  const plan = planHubService({
    platform,
    userHome: deps.userHome ?? homedir(),
    ogHome: deps.ogHome ?? opengateHome(),
    node: deps.node ?? process.execPath,
    script: deps.script ?? realpathSync(process.argv[1]!),
    dir: options.dir,
    host: options.host,
    port: options.port,
    uid: deps.uid ?? process.getuid?.() ?? 0,
    user: deps.user ?? safeUser(),
  });
  io.log(renderServicePlan(plan));
  if (!options.apply) {
    io.log("\nDry run: nothing was written. Run again with --apply to install and start it.");
    return 0;
  }
  const warnings = applyServicePlan(plan, deps);
  for (const warning of warnings) io.err(`warning: ${warning}`);
  io.log(`\nInstalled and started. The hub serves ${options.dir} on ${options.host}:${options.port}.`);
  return 0;
}

function safeUser(): string {
  try { return userInfo().username; } catch { return process.env.USER ?? process.env.USERNAME ?? "$USER"; }
}
