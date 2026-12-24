/**
 * `opengate update [--check] [--to <v>] [--channel beta|stable] [--source npm|github] [--yes]`
 * `opengate update schedule`
 * (older switches kept: `--check on|off` notices, `--auto off`, `--refresh`, `--if-newer`)
 *
 * Notify + one command, never a silent install (ADR-012). The notifier (update-check.ts) tells; this
 * command installs, only when a person runs it, only into the prefix this binary already lives in,
 * only after the download verified (self-update.ts), and it puts the old version back if the new
 * one does not start. Every version change leaves a `GateUpdated` receipt in the ledger.
 *
 * Why no `--auto on`: a gate that installs software on its own is a supply-chain target — whoever can
 * publish the package (or the GitHub release) would run code inside every agent session on every
 * opted-in machine, unattended. The checksum/integrity checks protect against corruption and swapped
 * files, not against a malicious release. `opengate update schedule` prints a timer for the CHECK only.
 *
 * A git checkout or an npx cache is told what to run instead of being modified. When an AGENT types
 * this command, the gate asks first (policy.ts, GOVERNANCE_VERBS): the update replaces the gate.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { PACKAGE_NAME } from "./pkg-name.ts";
import { Ledger, opengateHome } from "./ledger.ts";
import {
  channelOf, checkEnabled, compareVersions, currentVersion, isVersion, readUpdateState, refreshUpdate, writeUpdateState,
  type Channel, type RefreshOpts, type UpdateState, type UpdateVia,
} from "./update-check.ts";
import { ScheduleStore, uninstallSchedule, type SchedulePlatform } from "./schedule.ts";
import { redact } from "./redact.ts";
import { duplicateHooksLine } from "./doctor.ts";
import { stalePluginLine } from "./hermes-bin.ts";
import { repairLines, repairStaleMcp } from "./mcp-repair.ts";
import { HARNESSES } from "./adapters.ts";
import {
  UpdateError, applyUpdate, excerpt, findRelease, ghAuthWorks, ghRetryLine, layoutOf, npmInstaller, writableProblem,
  type Installer, type Net, type Release,
} from "./self-update.ts";

export type InstallKind = "npm" | "git" | "npx" | "unknown";

/** How this copy of opengate got here, from the real path of its entry file. */
export function detectInstall(entry: string, exists: (p: string) => boolean = existsSync): InstallKind {
  const norm = entry.replaceAll("\\", "/");
  if (/\/_npx\//.test(norm)) return "npx";
  const root = join(dirname(entry), "..");
  if (exists(join(root, ".git"))) return "git";
  if (/\/node_modules\//.test(norm)) return "npm";
  return "unknown";
}

export type UpdateDeps = {
  home?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  registry?: string;
  current: string;
  /** Real path of the running CLI entry file. */
  entry: string;
  isTTY: boolean;
  out: (s: string) => void;
  err: (s: string) => void;
  confirm: (question: string) => Promise<boolean>;
  /** A receipt in the ledger; fail-open. */
  record: (eventType: string, payload: Record<string, unknown>) => void;
  /** Removes the timer older versions installed for `--auto on`. */
  schedule: { remove: () => boolean };
  /** Override install detection (tests). */
  kind?: InstallKind;
  /** npm in production; a fake in tests. */
  installer?: Installer;
  /** One line when a harness config holds two Opengate hook sets (doctor.ts); null/absent = none. */
  duplicateHooks?: () => string | null;
  /** One line when the Hermes plugin's registered CLI path is stale (hermes-bin.ts); null/absent = fine. */
  stalePlugin?: () => string | null;
  /** Repairs MCP registrations whose binary is gone (mcp-repair.ts); returns the lines to print. */
  repairMcp?: () => string[];
  /** Node binary used in the printed schedule lines. */
  nodePath?: string;
  /** Does `gh auth token` work here? (tests inject it; production runs the real probe, only when a private repository is suspected.) */
  ghAuthWorks?: () => boolean;
};

export const AUTO_SCHEDULE_NAME = "update-auto";

const parseOnOff = (v: string | undefined): "on" | "off" | null => (v === "on" || v === "off" ? v : null);
const valueOf = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function patchState(deps: UpdateDeps, patch: Partial<UpdateState>): void {
  const next = { ...readUpdateState(deps.home), ...patch };
  for (const k of Object.keys(next) as Array<keyof UpdateState>) if (next[k] === undefined || next[k] === false && k === "auto") delete next[k];
  writeUpdateState(next, deps.home);
}

const shq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

/** `opengate update schedule`: lines for the CHECK (a notification), printed, never installed. */
export function scheduleLines(node: string, entry: string): string {
  const cmd = `${shq(node)} ${shq(entry)} update --check`;
  return [
    "These lines only RUN THE CHECK (`opengate update --check`: it reports a newer release and changes nothing).",
    "They are printed, not installed. Pick one, review it, add it yourself. Installing stays a command you type.",
    "",
    "# cron (crontab -e): every day at 09:17, output goes to the mail/log cron already uses",
    `17 9 * * * ${cmd}`,
    "",
    "# systemd user timer: ~/.config/systemd/user/opengate-update-check.{service,timer}",
    "[Unit]\nDescription=Golden Gate update check\n[Service]\nType=oneshot",
    `ExecStart=${cmd}`,
    "[Timer]\nOnCalendar=*-*-* 09:17:00\nPersistent=true\n[Install]\nWantedBy=timers.target",
    "",
    "# launchd: ~/Library/LaunchAgents/dev.opengate.update-check.plist (ProgramArguments, StartCalendarInterval)",
    `<array><string>${node}</string><string>${entry}</string><string>update</string><string>--check</string></array>`,
    "<key>StartCalendarInterval</key><dict><key>Hour</key><integer>9</integer><key>Minute</key><integer>17</integer></dict>",
    "",
    "# Windows Task Scheduler (one line, cmd.exe)",
    `schtasks /Create /SC DAILY /ST 09:17 /TN "Golden Gate update check" /TR "\\"${node}\\" \\"${entry}\\" update --check"`,
    "",
    "Remove it later with the tool that holds it (crontab -e, systemctl --user disable --now, launchctl bootout, schtasks /Delete).",
  ].join("\n");
}

/** Returns the process exit code. */
export async function runUpdate(args: string[], deps: UpdateDeps): Promise<number> {
  const env = deps.env ?? process.env;
  const kind = deps.kind ?? detectInstall(deps.entry);

  if (args[0] === "schedule") {
    deps.out(scheduleLines(deps.nodePath ?? process.execPath, deps.entry));
    return 0;
  }

  const quiet = args.includes("--if-newer") || args.includes("--refresh");
  const hasCheck = args.includes("--check");
  const checkVal = valueOf(args, "check");
  const switchValue = hasCheck ? parseOnOff(checkVal) : null;
  if (hasCheck && !switchValue && checkVal !== undefined && !checkVal.startsWith("-")) {
    deps.err("Usage: opengate update --check          (report only)\n       opengate update --check on|off  (notices)");
    return 1;
  }
  if (switchValue) {
    patchState(deps, { check: switchValue });
    deps.out(switchValue === "off"
      ? "Update notices are off. `opengate update --check on` turns them back on; `opengate update` still works."
      : "Update notices are on (the release source is asked at most once a day).");
    return 0;
  }
  const checkOnly = hasCheck || args.includes("--if-newer");

  if (args.includes("--auto")) {
    const v = parseOnOff(valueOf(args, "auto"));
    if (!v) { deps.err("Usage: opengate update --auto off"); return 1; }
    if (v === "on") {
      deps.err("Automatic installs were removed on purpose (a tool that installs itself trusts every future release). `opengate update schedule` prints a timer for the notification only.");
      return 1;
    }
    const removed = deps.schedule.remove();
    patchState(deps, { auto: false });
    deps.out(removed ? "Automatic updates are off (the old daily timer was removed)." : "Automatic updates are off.");
    return 0;
  }

  // ---- flags with values ----
  const chOpt = valueOf(args, "channel");
  if (args.includes("--channel") && chOpt !== "beta" && chOpt !== "stable") { deps.err("--channel must be beta or stable"); return 1; }
  const srcOpt = valueOf(args, "source");
  if (args.includes("--source") && srcOpt !== "npm" && srcOpt !== "github") { deps.err("--source must be npm or github"); return 1; }
  const to = valueOf(args, "to");
  if (args.includes("--to") && !isVersion(to)) { deps.err("--to needs a version such as 0.9.0 or 0.9.0-beta.3"); return 1; }
  const channel: Channel = (chOpt as Channel | undefined) ?? channelOf(deps.current);
  const envSource = env.OPENGATE_UPDATE_SOURCE === "npm" || env.OPENGATE_UPDATE_SOURCE === "github" ? env.OPENGATE_UPDATE_SOURCE : undefined;
  const source: UpdateVia | "auto" = (srcOpt as UpdateVia | undefined) ?? envSource ?? "auto";

  // ---- ask (an explicit `opengate update` asks even if notices are off) ----
  if (quiet && !checkEnabled({ home: deps.home, env: deps.env })) return 0;
  const opts: RefreshOpts = { home: deps.home, env: deps.env, fetch: deps.fetch, now: deps.now, registry: deps.registry, via: source, channel };
  const r = await refreshUpdate(deps.current, { ...opts, force: !args.includes("--refresh"), ignoreSwitch: !quiet });
  if (r.changed) deps.record("UpdateChecked", { current: deps.current, latest: r.offer?.latest ?? null });
  if (args.includes("--refresh")) return 0;
  if (r.status === "failed" && !r.offer && !to) {
    if (!quiet) deps.err("Could not reach the release source (offline, timeout or a bad answer). Nothing changed.");
    return quiet ? 0 : 1;
  }
  const target = to ?? r.offer?.latest;
  if (!target) {
    if (!quiet) deps.out(`Golden Gate ${deps.current} — nothing newer is published on the ${channel} channel.`);
    return 0;
  }
  const cmp = compareVersions(target, deps.current);
  if (cmp === 0) { if (!quiet) deps.out(`Golden Gate ${deps.current} is already installed.`); return 0; }
  if (cmp < 0 && !to) return 0;

  const net: Net = { fetch: deps.fetch, env: env as Record<string, string | undefined> };

  // ---- --check: report, change nothing ----
  if (checkOnly) {
    let rel: Release | null = null;
    try { rel = await findRelease({ source, channel, to: target }, net); } catch { /* the version line below still stands */ }
    deps.out(`Golden Gate ${deps.current} → ${target}  (${channel} channel${rel ? `, ${rel.source}` : ""})`);
    if (rel?.notes) deps.out(`\nWhat changed:\n${excerpt(rel.notes)}\n`);
    else deps.out("Release notes: the GitHub release page or CHANGELOG.md in the package.");
    deps.out(`Install it with: opengate update${to ? ` --to ${to}` : ""}`);
    return 0;
  }

  deps.out(`Golden Gate ${deps.current} → ${target}${cmp < 0 ? "  (DOWNGRADE, you asked with --to)" : ""}`);
  if (kind === "git") {
    deps.out("This is a git checkout; update it yourself:\n  git pull && npm run build");
    return 0;
  }
  if (kind === "npx") {
    deps.out(`This runs from an npx cache; use the newer one with:\n  npx ${PACKAGE_NAME}@${target} <command>`);
    return 0;
  }
  const layout = kind === "npm" ? layoutOf(deps.entry) : null;
  if (!layout) {
    deps.out("Could not tell how this copy was installed. Reinstall with the installer into a prefix you own:\n  sh install.sh --prefix <dir>   (scripts/install.sh in the release assets)");
    return 0;
  }
  const problem = writableProblem(layout);
  if (problem) { deps.err(`Not updating: ${problem}`); return 1; }

  let rel: Release | null;
  // No token in the environment but the GitHub CLI is logged in: say the exact line (printed, never run - the gate asks before it runs).
  const privateRepoLine = (): string => {
    if (net.env.GH_TOKEN || net.env.GITHUB_TOKEN) return "";
    return (deps.ghAuthWorks ?? ghAuthWorks)() ? `\nThe GitHub CLI is logged in here, so this one line should work (it lends your login's token for that single run; it was not run):\n  ${ghRetryLine(args)}` : "";
  };
  try { rel = await findRelease({ source, channel, to: target }, net); } catch (e) {
    const msg = e instanceof UpdateError ? e.message : String(e);
    deps.err(`Not updating: ${redact(msg)}${/GitHub answered (?:401|403|404)/.test(msg) ? privateRepoLine() : ""}`);
    return 1;
  }
  if (!rel) {
    deps.err("Not updating: no downloadable release found."
      + (net.env.GH_TOKEN || net.env.GITHUB_TOKEN ? "" : " If the GitHub repository is private, set GH_TOKEN or GITHUB_TOKEN (a token that can read its releases) and run again.")
      + privateRepoLine());
    return 1;
  }
  if (rel.notes) deps.out(`\nWhat changed:\n${excerpt(rel.notes)}\n`);

  const cacheDir = join(deps.home ?? opengateHome(), "update-cache");
  let needsYes = false;
  const res = await applyUpdate({
    from: deps.current, release: rel, layout, cacheDir, installer: deps.installer ?? npmInstaller(), net,
    proceed: async () => {
      if (args.includes("--yes")) return true;
      if (!deps.isTTY) { needsYes = true; return false; }
      return deps.confirm(`Install ${PACKAGE_NAME}@${rel!.version} (${rel!.source}, verified) into ${layout.prefix}?`);
    },
  });

  if (res.status === "refused") { deps.err(`Not updating: ${redact(res.reason)}`); return 1; }
  if (res.status === "declined") {
    if (needsYes) { deps.err(`Not a terminal: run \`opengate update --yes\` to install ${rel.version}.`); return 1; }
    deps.out("Not installed.");
    return 0;
  }
  if (res.status === "rolled-back") {
    deps.record("UpdateRolledBack", { from: deps.current, to: rel.version, source: rel.source, sha256: res.sha256, reason: redact(res.reason).slice(0, 300), restored: res.restoredOk });
    deps.err(redact(`The update to ${rel.version} failed (${res.reason}).`));
    deps.err(res.restoredOk
      ? `Rolled back: ${deps.current} is installed again and passed its self-test.`
      : `ROLLBACK ALSO FAILED. The previous version is saved at ${res.rollbackTgz}; reinstall it with: npm install -g --prefix ${layout.prefix} ${res.rollbackTgz}`);
    return 1;
  }
  deps.record("GateUpdated", { from: deps.current, to: rel.version, source: rel.source, sha256: res.sha256 });
  deps.out(`Installed ${PACKAGE_NAME}@${rel.version} from ${rel.source}.`);
  for (const c of res.checks) deps.out(`  ✓ ${c}`);
  deps.out("  ✓ self-test: the new binary runs (`opengate --version`, `help`)");
  deps.out(`  Previous version kept for rollback: ${res.rollbackTgz}`);
  deps.out("Next: an update does not rewrite hooks or plugins. If this release changed their format, re-run `opengate init` for your harness\n(`opengate doctor` flags a stale Hermes plugin).");
  const dup = (() => { try { return deps.duplicateHooks?.() ?? null; } catch { return null; } })();
  if (dup) deps.out(dup);
  const stale = (() => { try { return deps.stalePlugin?.() ?? null; } catch { return null; } })();
  if (stale) deps.out(stale);
  try { for (const l of deps.repairMcp?.() ?? []) deps.out(l); } catch { /* the update stands */ }
  return 0;
}

/** The real thing, wired for cli.ts. */
export function defaultUpdateDeps(): UpdateDeps {
  const entry = (() => { try { return realpathSync(process.argv[1]!); } catch { return process.argv[1] ?? ""; } })();
  const ledger = () => new Ledger();
  return {
    current: currentVersion(),
    entry,
    duplicateHooks: () => duplicateHooksLine(HARNESSES, ["hook", "session-hint", "closeout", "gate"], undefined, entry),
    stalePlugin: () => { const h = HARNESSES.find((x) => x.name === "hermes"); return h ? stalePluginLine(h.configPath()) : null; },
    repairMcp: () => repairLines(repairStaleMcp()),
    isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    confirm: async (q) => {
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { return /^y|^e/i.test((await rl.question(`${q} [y/N] `)).trim()); } finally { rl.close(); }
    },
    record: (eventType, payload) => {
      try {
        const l = ledger();
        try { l.append({ agent: "opengate", sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? "cli", eventType, payload }); } finally { l.close(); }
      } catch { /* the update stands without its receipt */ }
    },
    schedule: {
      remove: () => {
        const platform: SchedulePlatform | null = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : null;
        if (!platform) return false;
        const l = ledger();
        try {
          const store = new ScheduleStore(l);
          const s = store.get(AUTO_SCHEDULE_NAME);
          if (!s) return false;
          uninstallSchedule(s, platform);
          return store.remove(AUTO_SCHEDULE_NAME);
        } finally { l.close(); }
      },
    },
  };
}
