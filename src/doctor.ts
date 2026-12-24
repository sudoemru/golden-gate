import { hermesConfigPathFor, hermesEnabledAt } from "./hermes-config.ts";
import { haltLine, type ActiveHalt } from "./halt.ts";
import type { ScopeRead } from "./engagement.ts";
import { scopeCheckLine } from "./scope-cmd.ts";
import { debtLine } from "./degraded-debt.ts";
import { redact } from "./redact.ts";
import { approvalPendingMs, parseApprovalTtl } from "./approval-ttl.ts";
import { blanketDoctorLine, doctorLine as standingDoctorLine, trustDoctorLine } from "./standing.ts";
import { diagnoseToken, tokenHint } from "./token-diagnostic.ts";
/**
 * Is it actually working?
 *
 * "Installed" and "working" are different states and this project has been
 * bitten by the gap four times — a compiler, a launchd job, a gate, a hook log.
 * The operator's own tooling then lost a weekly trigger to a directory move,
 * silently, for four days: the script was intact, the hook entry pointing at
 * its old path was not, and nothing noticed. That is the failure `doctor` is
 * for. Our hooks are wired with absolute paths on purpose (PATH is not stable
 * under fnm), which means a moved checkout or a new node version leaves every
 * hook entry pointing at nothing.
 *
 * So each check here goes past "the config mentions us" to "the thing it
 * mentions exists and runs". A hook is only reported healthy after its binary
 * has been executed and returned 0. Same rule the golden rule states:
 * verify the first run, and verify the verifier.
 *
 * Pure with respect to the process: everything that touches the machine comes
 * in through the input so the tests can stand it up without a real harness.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execFileSync, execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { compareVersions, isVersion } from "./update-check.ts";
import { LEGACY_PACKAGE_NAME, PACKAGE_NAME } from "./pkg-name.ts";
import { resumeSetting, resumeSettingLine } from "./sealed-resume.ts";
import { pluginBinStatus } from "./hermes-bin.ts";
import { HARNESSES, HERMES_TOOLS, detectHarnesses, mcpProxyStatus, ACP_EDITORS, acpProxyStatus, RECORDED_EVENTS, CLAUDE_ONLY_EVENTS, wireHermes, type Harness, type AcpEditor } from "./adapters.ts";
import { Ledger, TOOL_RESULT_SQL } from "./ledger.ts";
import { gateReport } from "./gate-report.ts";
import { ASK_WORKS_IN } from "./gate.ts";
import { MIRROR_DIR } from "./maintain.ts";
import { DEFAULT_POLICY, TIMED_ALLOW_MAX_MS, builtinCopies, policyFileProblemsAt, ruleExpiry, summarizeExpiries, type Policy, type Rule } from "./policy.ts";
import { activeLeases, describeLease, leaseState } from "./lease.ts";
import { recentPublicServe } from "./serve.ts";
import { smtpEnv } from "./approver-smtp.ts";
import { ScheduleStore, type SchedulePlatform } from "./schedule.ts";
import type { Judge } from "./judge.ts";
import { BRAIN_STALE_DAYS } from "./mcp.ts";
import { secretRef, vaultStatus, type VaultDeps } from "./vault.ts";
import { toolPinStatus } from "./mcp-pins.ts";
import { ANCHOR_MAX_AGE_DAYS, anchorAgeText } from "./anchor.ts";
import { BACKUP_STALE_DAYS, listBackups, witness } from "./backup.ts";
import { REMOTE_BACKUP_STALE_HOURS, type RemoteState } from "./backup-remote.ts";
import { describeTelegramFinding, scanTelegramEnvText, scanTelegramEnvVars, type TelegramEnvFinding } from "./telegram-env.ts";
import { mcpEntryProblem, mcpScriptOf, staleMcpRegistrations } from "./mcp-repair.ts";
import { GATING, restartCommand, type CensusRow } from "./process-census.ts";


/** Last non-empty line of a scheduler log, or null when there is no log yet. */
function lastLogLine(path: string): string | null {
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines[lines.length - 1]! : null;
  } catch {
    return null;
  }
}

export type Check = {
  name: string;
  ok: boolean;
  detail: string;
  /** What to run to fix it, when there is a single obvious answer. */
  fix?: string;
};

export type Runner = (argv: string[]) => { ok: boolean; detail: string };


export type DoctorInput = {
  /** Which approval channels are live and healthy (approval-health.ts). Absent: not checked. */
  approvalChannels?: ReadonlyArray<{ id: string; live: boolean; healthy: boolean; detail: string; fix?: string }>;
  /** A halt in force (halt.ts): reported as a failing check — the agents are stopped. */
  halt?: ActiveHalt | null;
  /** The engagement scope file (engagement.ts); only an existing file produces a line. */
  scope?: ScopeRead;
  /** Unacknowledged calls allowed while the gate ran degraded (degraded-debt.ts). */
  debt?: number;
  /** The pin state of this directory's repo policy (repo-policy-pin.ts `pinDoctorLine`); null = no repo policy. */
  repoPolicy?: { ok: boolean; detail: string; fix?: string } | null;
  /** Incident mode's status line (mode.ts) when it is on: a failing check — wide approvals are suspended until a person ends it. */
  incident?: string | null;
  /** The loop guard's line (loop-guard.ts `loopDoctorLine`): its thresholds and what it recorded in 7 days. Shadow: never a failing check. */
  loopGuard?: string | null;
  /** Home directory used for harness detection. */
  home?: string;
  /** The home policy file to read for problems the gate would silently swallow (S-020). Absent: not checked. */
  policyFile?: string;
  /** The command tails `init` wires: hook, session-hint, closeout, gate. */
  expectedTails: readonly string[];
  /**
   * The running CLI script (`<package>/dist/cli.js`, process.argv[1]). Present: a registered hook / MCP / plugin path that
   * resolves to ANOTHER install is named. Absent (tests): only the unmistakable case is reported — a path inside the
   * unscoped legacy package directory.
   */
  entry?: string;
  /** Test seam for Windows-only checks; defaults to process.platform. */
  os?: NodeJS.Platform;
  ledgerPath: string;
  /** Where MCP servers are registered (~/.claude.json). */
  mcpConfigPath: string;
  /** Home whose other harnesses' MCP configs (Cursor, Copilot, Codex, Hermes) are checked for stale binary paths; absent = skip (tests). */
  mcpHome?: string;
  policy: Policy;
  /** Test seam: the clock for timed-rule expiry (epoch ms). Defaults to now. */
  now?: number;
  /** The project's `.opengate/policy.json`, if any — read only so its
   * `approvers` field (never operational, ADR-005) can be flagged as
   * ignored rather than silently dropped. */
  projectPolicy?: Policy | null;
  /** How to execute a hook binary. Injectable so tests never spawn anything. */
  runner?: Runner;
  harnesses?: Harness[];
  /** Injectable so tests never depend on ACP_EDITORS' real detect(). */
  acpEditors?: AcpEditor[];
  platform?: SchedulePlatform;
  /** This install's running processes (NA-005, process-census.ts). Absent or null: not checked. */
  processes?: CensusRow[] | null;
  /** Where `opengate backup` keeps generations (NA-001). Absent: not checked. */
  backupDir?: string;
  /**
   * `<home>/backup-remote.json` (backup-remote.ts): the recorded schedule and the last successful off-machine backup.
   * Absent or without a schedule: not checked — a backup nobody scheduled cannot be late.
   */
  remoteBackup?: RemoteState | null;
  /** `ChainAnchored` receipts summarised (anchor.ts anchorFreshness). Absent/null or never anchored: not checked. */
  anchorFreshness?: { anyTs: string | null; externalTs: string | null; externalCount: number } | null;
  /** Freshness limit for the latest external anchor, in days (default ANCHOR_MAX_AGE_DAYS). */
  anchorMaxAgeDays?: number;
  /** Environment `OPENGATE_KEY` is read from. Injectable for tests; never
   * logged or printed — only "present/absent/malformed" ever leaves this file. */
  env?: Record<string, string | undefined>;
  /** Runtime selected from the home policy; used only for availability/locality checks. */
  judge?: Judge;
  /** Injectable so tests never spawn a real `security`/`secret-tool`. */
  vault?: VaultDeps;
  /** Semantic recall, probed by the caller (a network call to local Ollama cannot happen in this sync function). */
  semantic?: SemanticStatus;
  /** The running version and, when the cache knows one, a newer release. Being behind is not a failure. */
  version?: { current: string; latest?: string | null; off?: boolean };
  /**
   * The env files the Telegram listener reads (telegram-env.ts telegramEnvFiles). Present: doctor checks their OPENGATE_TG_* lines
   * and `env` for smart quotes, duplicates and masked values. Absent: silent (tests never touch a real home).
   */
  telegramEnv?: { files: string[] };
  /** Sync S1: only when this home has sync.json. The agent is optional, so never a failure. */
  syncAgent?: { running: boolean; pid: number | null };
};

export type SemanticStatus =
  | { on: false }
  | { on: true; model: string; reachable: boolean; embedded: number; total: number };

const OURS = /opengate|open-gate/i;

/** A hook's executable exists: a path on disk, or a bare command found on PATH (Windows wiring, npx). */
export function binExists(exe: string, onPath: (bin: string) => boolean = realOnPath): boolean {
  return /[/\\]/.test(exe) ? existsSync(exe) : exe !== "" && onPath(exe);
}
const realOnPath = (bin: string): boolean => {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [bin], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
};

const defaultRunner: Runner = (argv) => {
  try {
    // npm's Windows shims are .cmd files, which only start through the shell —
    // given as ONE quoted command line: args beside `shell: true` are merely
    // concatenated, and Node 24 warns about exactly that (DEP0190, seen 27.09).
    const viaShell = process.platform === "win32" && !/[/\\]/.test(argv[0]!);
    const quote = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
    const stdout = viaShell
      ? execSync(argv.map(quote).join(" "), { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      : execFileSync(argv[0]!, argv.slice(1), { timeout: 5000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, detail: stdout || "exit 0" };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message.split("\n")[0]! : String(err) };
  }
};

/**
 * `"/abs/node /abs/cli.js gate"` → executable + script + tail.
 *
 * The tail used to be blindly the last word, which broke the moment a command
 * carried trailing flags (`gate --harness gemini`) — the last word became
 * "gemini", matching nothing in `expectedTails`. It is now the first word
 * that IS one of the known verbs; everything before it is the binary
 * invocation (`argv`), and anything after it is irrelevant to "does the
 * binary run", which is all `argv` is used for. Falls back to the old
 * last-word behaviour when no known verb is found.
 */
/** Exec-form handlers ({command, args}) are joined with this, so a path's own spaces survive. */
const SEP = "\u001f";
export const hookCommandOf = (x: { command?: string; args?: string[] }): string => (x.args?.length ? [x.command ?? "", ...x.args].join(SEP) : x.command ?? "");

function partsOf(command: string, expectedTails: readonly string[]): { exe: string; script: string | null; tail: string; argv: string[] } {
  const tokens = command.includes(SEP) ? command.split(SEP) : command.trim().split(/\s+/);
  const foundAt = tokens.findIndex((t) => expectedTails.includes(t));
  const idx = foundAt === -1 ? tokens.length - 1 : foundAt;
  const tail = tokens[idx] ?? "";
  const head = tokens.slice(0, idx);
  const exe = head[0] ?? "";
  const script = head[1]?.endsWith(".js") ? head[1] : null;
  return { exe, script, tail, argv: head };
}

function hookCommands(config: unknown): string[] {
  const hooks = (config as { hooks?: Record<string, Array<{ command?: string; args?: string[]; hooks?: Array<{ command?: string; args?: string[] }> }>> })?.hooks ?? {};
  const out: string[] = [];
  for (const entries of Object.values(hooks)) {
    for (const e of entries ?? []) {
      // Claude Code and Codex nest handlers under `hooks`; Cursor's entries
      // ARE the handlers. Reading only the nested shape reported a freshly
      // wired Cursor as "missing: gate" (measured 19.09).
      if (typeof e.command === "string") out.push(hookCommandOf(e));
      for (const h of e.hooks ?? []) if (typeof h.command === "string") out.push(hookCommandOf(h));
    }
  }
  return out;
}

/** A dev build's script is `<checkout>/dist/cli.js` — its path need not contain "opengate" (`og-int/dist/cli.js`, #358). */
const CLI_SCRIPT = /[\\/]dist[\\/]cli\.js$/;

/**
 * Is this hook command ours? By name (`OURS`), or by shape: a `dist/cli.js` run
 * with one of our subcommands. A build whose package.json is readable and names
 * something else is not ours; an unreadable one (a deleted dev checkout, the
 * very case that hid #358) is assumed ours — the subcommand has to match too.
 */
export function isOurHook(command: string, tails: readonly string[]): boolean {
  if (OURS.test(command)) return true;
  const p = partsOf(command, tails);
  if (!tails.includes(p.tail)) return false;
  const script = p.argv.find((t) => t.endsWith(".js"));
  if (!script || !CLI_SCRIPT.test(script)) return false;
  try {
    const name = (JSON.parse(readFileSync(join(dirname(script), "..", "package.json"), "utf8")) as { name?: unknown }).name;
    return name === PACKAGE_NAME || name === LEGACY_PACKAGE_NAME || name === "opengate";
  } catch {
    return true;
  }
}

/** `permission` (away approvals) is wired by init but is not in the "must be wired" list; a second set's copy of it still has to be found. */
const withPermission = (tails: readonly string[]): readonly string[] => (tails.includes("permission") ? tails : [...tails, "permission"]);

export type HookEntry = { event: string; command: string; set: string };

/**
 * The distinct Opengate hook sets in a harness config (identity = executable +
 * script, the part before the subcommand) and any (event, subcommand) wired
 * more than once. `remove` is the exact list of entries to delete to keep one
 * set (`keep`): the set of `entry` (the running CLI) if present, else the one
 * whose files exist and that wires the most events. Pure but for those reads.
 */
export function duplicateHookSets(
  config: unknown,
  expectedTails: readonly string[],
  entry?: string,
): { sets: string[]; repeated: string[]; keep: string | null; remove: HookEntry[] } {
  const hooks = (config as { hooks?: Record<string, Array<{ command?: string; args?: string[]; hooks?: Array<{ command?: string; args?: string[] }> }>> })?.hooks ?? {};
  const all: HookEntry[] = [];
  const seen = new Map<string, number>();
  for (const [event, entries] of Object.entries(hooks)) {
    for (const e of entries ?? []) {
      const handlers: string[] = [];
      if (typeof e.command === "string") handlers.push(hookCommandOf(e));
      for (const x of e.hooks ?? []) if (typeof x.command === "string") handlers.push(hookCommandOf(x));
      for (const c of handlers) {
        if (!isOurHook(c, expectedTails)) continue;
        const p = partsOf(c, expectedTails);
        if (!expectedTails.includes(p.tail)) continue;
        const set = p.argv.join(" ");
        all.push({ event, command: c.split(SEP).join(" "), set });
        const k = `${event}\u0000${p.tail}\u0000${set}`;
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
    }
  }
  const sets = [...new Set(all.map((x) => x.set))];
  const repeated = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k.split("\u0000").slice(0, 2).join(" → "));
  let keep: string | null = null;
  if (sets.length > 1) {
    const real = (f: string): string => { try { return realpathSync(f); } catch { return f; } };
    const script = (set: string): string | undefined => set.split(" ").find((t) => t.endsWith(".js"));
    const alive = (set: string): boolean => { const sc = script(set); return sc != null && existsSync(sc); };
    const count = (set: string): number => all.filter((x) => x.set === set).length;
    const running = entry ? real(entry) : null;
    keep = sets.find((s) => running != null && script(s) != null && real(script(s)!) === running)
      ?? [...sets].sort((a, b) => Number(alive(b)) - Number(alive(a)) || count(b) - count(a))[0] ?? null;
  }
  const remove = keep == null ? [] : all.filter((x) => x.set !== keep);
  return { sets, repeated, keep, remove };
}

/**
 * One line for `opengate update`: names the duplicate-set problem across every
 * installed JSON-config harness, or null. Read-only; any failure is silence.
 */
export function duplicateHooksLine(harnesses: readonly Harness[], tails: readonly string[], home?: string, entry?: string): string | null {
  const bad: string[] = [];
  for (const h of harnesses) {
    try {
      const path = h.configPath(home);
      if (!existsSync(path)) continue;
      const d = duplicateHookSets(JSON.parse(readFileSync(path, "utf8")), withPermission(h.wiredTails ?? tails), entry);
      if (d.sets.length > 1) bad.push(`${h.name}: ${d.remove.length} entries of an older/other set`);
    } catch { /* unreadable config: not this hint's business */ }
  }
  return bad.length ? `Note: duplicate Opengate hook sets (${bad.join("; ")}) — every event runs both. \`opengate doctor\` lists the exact entries to remove.` : null;
}

// ── registered paths that are not this install ──────────────────────────────

/** `…/node_modules/open-gate/…` — the unscoped name used up to 0.9.0-beta.30 — and not `…/@sudoemru/open-gate/…`. */
function inLegacyDir(path: string): boolean {
  const parts = path.split(/[\\/]+/);
  return parts.some((seg, i) => seg === LEGACY_PACKAGE_NAME && parts[i - 1] === "node_modules" && i < parts.length - 1);
}
const realOr = (f: string): string => { try { return realpathSync(f); } catch { return f; } };
/** The package directory a registered path runs from: the real path of `<pkg>/dist/cli.js`, or of a bin symlink that points at one. */
function packageRootOf(path: string): string | null {
  const real = realOr(path);
  return CLI_SCRIPT.test(real) ? dirname(dirname(real)) : CLI_SCRIPT.test(path) ? dirname(dirname(path)) : null;
}

export type RegisteredPath = { where: string; path: string };
export type StrayPath = RegisteredPath & { why: "legacy" | "other-install"; /** `version` of the other install's package.json, when readable. */ version?: string };

/** The `version` in `<package root>/package.json`, or null (missing, unreadable, not a version). */
function versionAt(root: string | null): string | null {
  if (!root) return null;
  try { const v = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version; return isVersion(v) ? v : null; } catch { return null; }
}

/** Pure but for realpath: which registered paths run from the legacy `open-gate` directory, or (when `entry` is known) from another install. */
export function strayPaths(registered: readonly RegisteredPath[], entry?: string): StrayPath[] {
  const mine = entry ? packageRootOf(entry) : null;
  const out: StrayPath[] = [];
  const seen = new Set<string>();
  for (const r of registered) {
    const legacy = inLegacyDir(r.path) || inLegacyDir(realOr(r.path));
    const root = packageRootOf(r.path);
    const other = !legacy && mine !== null && root !== null && realOr(root) !== realOr(mine);
    if (!legacy && !other) continue;
    const k = `${r.where}\u0000${r.path}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const version = legacy ? null : versionAt(root);
    out.push({ ...r, why: legacy ? "legacy" : "other-install", ...(version ? { version } : {}) });
  }
  return out;
}

/** Every path our wiring registered: hook commands of each JSON-config harness, the Hermes / OpenClaw plugin's bin, the MCP server. */
function registeredPaths(input: DoctorInput): RegisteredPath[] {
  const out: RegisteredPath[] = [];
  const pathTokens = (command: string): string[] => (command.includes(SEP) ? command.split(SEP) : command.trim().split(/\s+/)).map((t) => t.replace(/^["']|["']$/g, "")).filter((t) => /[\\/]/.test(t) && !t.startsWith("-"));
  for (const h of input.harnesses ?? detectHarnesses(input.home)) {
    try {
      const path = h.configPath(input.home);
      if (!existsSync(path)) continue;
      const text = readFileSync(path, "utf8");
      if (h.name === "hermes" || h.name === "openclaw") {
        // In-process plugins: the generated module carries the bin it shells out to (`_BIN = "…"` in Python, `const BIN = "…";` in JS).
        const bin = /^_BIN = (".*")$/m.exec(text)?.[1] ?? /^const BIN = (".*");$/m.exec(text)?.[1];
        if (bin) for (const t of pathTokens(JSON.parse(bin) as string)) out.push({ where: `${h.name} plugin`, path: t });
        continue;
      }
      for (const c of hookCommands(JSON.parse(text))) {
        if (!isOurHook(c, withPermission(h.wiredTails ?? input.expectedTails))) continue;
        for (const t of pathTokens(c)) out.push({ where: `${h.name} hooks`, path: t });
      }
    } catch { /* an unreadable config is reported by its own check */ }
  }
  try {
    const j = JSON.parse(readFileSync(input.mcpConfigPath, "utf8")) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
    const e = j.mcpServers?.opengate;
    if (e?.command) for (const t of pathTokens(hookCommandOf(e))) out.push({ where: "MCP server", path: t });
  } catch { /* no MCP config: checkMcp says so */ }
  return out;
}

/**
 * The package was renamed (`open-gate` → `@sudoemru/open-gate`, beta.31) and `npm i -g` of the new name leaves the old
 * directory in place: hooks, the MCP server or the Hermes plugin registered before the rename keep running the OLD build
 * — old rules, old defaults — while `opengate --version` shows the new one. A path inside the legacy directory fails;
 * a path into any other install than the running one is named (not a failure: a dev checkout is a legitimate choice).
 */
function checkRegisteredPaths(input: DoctorInput, checks: Check[]): void {
  let stray: StrayPath[];
  try { stray = strayPaths(registeredPaths(input), input.entry); } catch { return; }
  const legacy = stray.filter((s) => s.why === "legacy"), other = stray.filter((s) => s.why === "other-install");
  const list = (xs: StrayPath[]): string => {
    const by = new Map<string, Set<string>>();
    for (const x of xs) { if (!by.has(x.where)) by.set(x.where, new Set()); by.get(x.where)!.add(x.path); }
    return [...by].map(([where, paths]) => `${where}: ${[...paths].slice(0, 3).join(", ")}${paths.size > 3 ? ` (+${paths.size - 3} more)` : ""}`).join("; ");
  };
  if (legacy.length) {
    checks.push({
      name: "registered paths", ok: false,
      detail: `registered paths run the LEGACY package directory (\`${LEGACY_PACKAGE_NAME}\`, renamed to \`${PACKAGE_NAME}\`): ${list(legacy)} — these keep running the old build (old rules, old defaults) whatever \`opengate --version\` says`,
      fix: `opengate init   (re-registers hooks, MCP and plugins to this install; restart open sessions), then: npm rm -g ${LEGACY_PACKAGE_NAME}`,
    });
  }
  // Another install that is an OLDER build than the one answering: the same failure as the legacy directory under another
  // name — every decision it makes and every event it records uses old rules and old defaults. A same-version or newer
  // install (a dev checkout) stays a note.
  const mineVersion = input.version?.current ?? (input.entry ? versionAt(packageRootOf(input.entry)) : null);
  const older = mineVersion && isVersion(mineVersion) ? other.filter((s) => s.version !== undefined && compareVersions(s.version, mineVersion) < 0) : [];
  const rest = other.filter((s) => !older.includes(s));
  if (older.length) {
    checks.push({
      name: "registered paths (older build)", ok: false,
      detail: `registered paths run an OLDER build (${[...new Set(older.map((s) => s.version))].join(", ")}) than the one answering now (${mineVersion}): ${list(older)} — the gate and the recorder judge and write with that build's rules and defaults`,
      fix: "opengate init   (re-registers hooks, MCP and plugins to this install; restart open sessions)",
    });
  }
  if (rest.length) {
    checks.push({
      name: "registered paths (other install)", ok: true,
      detail: `registered paths run another install than the one answering now${input.entry ? ` (${dirname(dirname(realOr(input.entry)))})` : ""}: ${list(rest)} — fine if deliberate (a dev checkout); otherwise the gate judges with that build's rules`,
      fix: "opengate init   (re-registers them to this install)",
    });
  }
}

export { hermesEnabled } from "./hermes-config.ts";

/**
 * After `opengate update` the plugin on disk can be older than this version's template (the update
 * never rewrites harness wiring). The bin path is read back from the file we generated, the template
 * is regenerated for it, and a difference is reported. Advisory (ok: true): the old plugin still works.
 */
function checkHermesCurrent(tag: string, modulePath: string, manifestPath: string, checks: Check[]): void {
  try {
    const module = readFileSync(modulePath, "utf8");
    const bin = /^_BIN = (".*")$/m.exec(module)?.[1];
    if (!bin) return; // not generated by us: do not judge it
    const want = wireHermes(JSON.parse(bin) as string);
    const stale = module !== want.module || readFileSync(manifestPath, "utf8") !== want.manifest;
    if (stale) {
      checks.push({
        name: `${tag} plugin version`, ok: true,
        detail: "the plugin on disk differs from this version's template (an `opengate update` does not rewrite harness wiring)",
        fix: `opengate init --harness ${tag.replace(/^harness:/, "")}`,
      });
    }
  } catch { /* unreadable: the plugin check above already ran */ }
}

/**
 * The plugin's registered CLI path goes stale when the package is renamed or reinstalled elsewhere (a hard-coded
 * `open-gate/dist/cli.js` denied every call after `npm i -g @sudoemru/open-gate`). Plugins from this version re-resolve the
 * path on each call; an older plugin does not, so a missing path is a failure there and an advisory here.
 */
function checkHermesBin(tag: string, name: string, modulePath: string, checks: Check[]): void {
  const s = pluginBinStatus(modulePath);
  if (!s || !s.stale) return;
  const selfResolving = readFileSync(modulePath, "utf8").includes("def _resolve_bin(");
  const detail = `registered CLI path is stale: ${s.registered}${s.resolvesTo ? ` (the plugin ${selfResolving ? "finds" : "would find, once rewritten,"} ${s.resolvesTo})` : " — no opengate install was found, every gated call is denied"}`;
  checks.push({ name: `${tag} plugin path`, ok: selfResolving && s.resolvesTo !== null, detail, fix: `opengate init --harness ${name}` });
}

function checkHermes(h: Harness, input: DoctorInput, checks: Check[]): void {
  const modulePath = h.configPath(input.home);
  const pluginDir = dirname(modulePath);
  const manifestPath = join(pluginDir, "plugin.yaml");
  const tag = `harness:${h.name}`;
  const missing = [manifestPath, modulePath].filter((path) => !existsSync(path));
  if (missing.length) {
    checks.push({
      name: `${tag} plugin`,
      ok: false,
      detail: `missing: ${missing.join(", ")}`,
      fix: `opengate init --harness ${h.name}`,
    });
    return;
  }
  checks.push({ name: `${tag} plugin`, ok: true, detail: pluginDir });
  checkHermesBin(tag, h.name, modulePath, checks);
  checkHermesCurrent(tag, modulePath, manifestPath, checks);
  const configPath = hermesConfigPathFor(modulePath, input.home);
  const enabled = hermesEnabledAt(configPath);
  const manualStep = h.manualStep ?? "add `opengate` under `plugins.enabled` in ~/.hermes/config.yaml";
  checks.push(enabled
    ? { name: `${tag} enabled`, ok: true, detail: `opengate listed under plugins.enabled in ${configPath}` }
    : { name: `${tag} enabled`, ok: false, detail: `written but not enabled — ${manualStep}`, fix: manualStep });
}

/**
 * Candidate names for OpenClaw's own config file — the one that would carry
 * `plugins.load.paths`. Undetermined per the docs fetched for this adapter:
 * neither the location nor the format of that file is shown anywhere, only
 * that the setting exists and its key name. So this checks every plausible
 * name under the OpenClaw home for the plugin's own path as a plain
 * substring — format-agnostic (works whether the file turns out to be JSON,
 * YAML, or a JS/TS module), and it is honest about the guess in its detail
 * text rather than implying a location it does not actually know.
 */
const OPENCLAW_CONFIG_CANDIDATES = ["config.json", "config.yaml", "config.yml", "config.ts", "config.js", "openclaw.config.json", "openclaw.config.ts", "openclaw.config.js"];

function openclawEnabled(openclawHome: string, modulePath: string): string | null {
  for (const name of OPENCLAW_CONFIG_CANDIDATES) {
    const path = join(openclawHome, name);
    if (!existsSync(path)) continue;
    try {
      if (readFileSync(path, "utf8").includes(modulePath)) return path;
    } catch {
      // Unreadable candidate — try the next one rather than fail the check.
    }
  }
  return null;
}

function checkOpenclaw(h: Harness, input: DoctorInput, checks: Check[]): void {
  const modulePath = h.configPath(input.home);
  const pluginDir = dirname(modulePath);
  const packagePath = join(pluginDir, "package.json");
  const tag = `harness:${h.name}`;
  const missing = [packagePath, modulePath].filter((path) => !existsSync(path));
  if (missing.length) {
    checks.push({
      name: `${tag} plugin`,
      ok: false,
      detail: `missing: ${missing.join(", ")}`,
      fix: `opengate init --harness ${h.name}`,
    });
    return;
  }
  checks.push({ name: `${tag} plugin`, ok: true, detail: pluginDir });

  const openclawHome = input.home ? join(input.home, ".openclaw") : dirname(dirname(pluginDir));
  const foundIn = openclawEnabled(openclawHome, modulePath);
  const manualStep = h.manualStep ?? "add the plugin's path under `plugins.load.paths` in your OpenClaw config";
  checks.push(foundIn
    ? { name: `${tag} enabled`, ok: true, detail: `plugin path found in ${foundIn} (config file name is undetermined per the docs — a broad scan was used)` }
    : { name: `${tag} enabled`, ok: false, detail: `written but not enabled — ${manualStep}`, fix: manualStep });

  // OpenClaw is not installed anywhere this project has been developed, so
  // neither its own load path nor its fail-open/fail-closed behaviour on a
  // plugin crash has ever been observed — say so every time, same rule the
  // Gemini/Copilot checks below follow.
  checks.push({
    name: `${tag} live-verified`,
    ok: true,
    detail: "written, not verified live — fail-open/fail-closed on a plugin crash is undocumented per its docs; our own before_tool_call fails closed and after_tool_call fails open regardless",
  });
}

function checkHarness(h: Harness, input: DoctorInput, run: Runner, checks: Check[]): void {
  const path = h.configPath(input.home);
  const tag = `harness:${h.name}`;
  if (!existsSync(path)) {
    checks.push({ name: `${tag} config`, ok: false, detail: `${path} does not exist`, fix: `opengate init --harness ${h.name}` });
    return;
  }
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    checks.push({ name: `${tag} config`, ok: false, detail: `${path} is not valid JSON` });
    return;
  }
  checks.push({ name: `${tag} config`, ok: true, detail: path });

  // A harness with its own `wiredTails` (Gemini, Copilot) only ever gets a
  // recorder and a gate — session-hint/closeout are Claude Code's own habit —
  // so the caller's full expected list would report two permanent, false
  // "missing" findings for it. Everyone else keeps the caller's list unchanged.
  const expected = h.wiredTails ?? input.expectedTails;

  const ours = hookCommands(config).filter((c) => OURS.test(c));
  const tails = new Set(ours.map((c) => partsOf(c, expected).tail));
  const missing = expected.filter((t) => !tails.has(t));
  checks.push({
    name: `${tag} hooks wired`,
    ok: missing.length === 0,
    detail: missing.length ? `missing: ${missing.join(", ")}` : `${expected.length} of ${expected.length}`,
    ...(missing.length ? { fix: `opengate init --harness ${h.name}` } : {}),
  });

  // A recorder wired by an older init misses events added since — measured
  // 26.09: failed calls (PostToolUseFailure) went unrecorded because the
  // wiring predated them, and every other check here said ok.
  if (h.name === "claude-code") {
    const byEvent = (config as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> })?.hooks ?? {};
    const recorded = (event: string): boolean =>
      (byEvent[event] ?? []).some((e) => (e.hooks ?? []).some((x) => OURS.test(hookCommandOf(x)) && partsOf(hookCommandOf(x), expected).tail === "hook"));
    const want = [...RECORDED_EVENTS, ...CLAUDE_ONLY_EVENTS];
    const absent = want.filter((e) => !recorded(e));
    checks.push({
      name: `${tag} recorder events`,
      ok: absent.length === 0,
      detail: absent.length ? `not recorded: ${absent.join(", ")}` : `${want.length} of ${want.length}`,
      ...(absent.length ? { fix: `opengate init --harness ${h.name}   (wires the events added since)` } : {}),
    });
    // Away mode answers through this hook; without it `opengate away on` does nothing.
    const away = (byEvent.PermissionRequest ?? []).some((e) => (e.hooks ?? []).some((x) => OURS.test(hookCommandOf(x)) && /[\s\u001f]permission$/.test(hookCommandOf(x))));
    checks.push({
      name: `${tag} away approvals wired`,
      ok: away,
      detail: away ? "PermissionRequest → opengate permission (prints nothing unless `opengate away on`)" : "not wired — `opengate away on` would have nothing to answer with",
      ...(away ? {} : { fix: `opengate init --harness ${h.name}` }),
    });
  }

  // Two Opengate hook sets side by side (an old dev-build path next to the
  // installed binary): every event is recorded and gated twice, and the older
  // set answers with the older rules. Read-only — doctor never edits the
  // harness config; it names both sets and the way to keep one.
  const dup = duplicateHookSets(config, withPermission(expected), process.argv[1]);
  const bad = dup.sets.length > 1 || dup.repeated.length > 0;
  checks.push({
    name: `${tag} no duplicate hook sets`,
    ok: !bad,
    detail: dup.sets.length > 1
      ? `${dup.sets.length} different Opengate hook sets in ${path}: ${dup.sets.map((s) => `[${s}]`).join(" vs ")} — each event runs them all`
      : dup.repeated.length
        ? `the same Opengate hook is wired more than once: ${dup.repeated.join(", ")}`
        : "one hook set",
    ...(bad
      ? {
          fix: dup.keep != null
            ? `doctor does not edit ${path}. Keep [${dup.keep}] and delete these ${dup.remove.length} entries (event: command):\n`
              + dup.remove.map((x) => `    ${x.event}: ${x.command}`).join("\n")
            : `open ${path} and delete the repeated entries (${dup.repeated.join(", ")}) — doctor does not edit this file`,
        }
      : {}),
  });

  // Windows: a hook that is a command line (not exec form) runs through Git
  // Bash or PowerShell with THEIR PATH — measured 27.09, the bare `opengate`
  // was not on it, so no hook started while "hook executes" (run here, through
  // our own shell) said ok. Only exec form (node.exe + script) is trusted there.
  if ((input.os ?? process.platform) === "win32" && h.name === "claude-code") {
    const shellForm = ours.filter((c) => !c.includes("\u001f"));
    checks.push({
      name: `${tag} windows exec form`,
      ok: shellForm.length === 0,
      detail: shellForm.length ? `${shellForm.length} hook(s) are shell command lines Claude Code may not be able to start on Windows` : "every hook is node.exe + script, no shell",
      ...(shellForm.length ? { fix: "opengate init   (rewires as node.exe + the script)" } : {}),
    });
  }

  // Dead entries: they look like ours, but point at nothing. This is the
  // moved-checkout case, and it is worse than "not wired" because every tool
  // call pays for a hook that fails.
  const dead = ours.filter((c) => {
    const { exe, script } = partsOf(c, expected);
    return !binExists(exe) || (script != null && !existsSync(script));
  });
  checks.push({
    name: `${tag} no dead hooks`,
    ok: dead.length === 0,
    detail: dead.length ? `${dead.length} hook(s) point at a path that does not exist` : "every hook's binary exists",
    ...(dead.length ? { fix: `opengate init --harness ${h.name}   (rewires with the current path)` } : {}),
  });

  // Existence is not execution. Run each distinct binary once.
  const bins = new Map<string, string[]>();
  for (const c of ours) {
    const { argv, exe, script } = partsOf(c, expected);
    if (!binExists(exe) || (script != null && !existsSync(script))) continue;
    bins.set(argv.join(" "), argv);
  }
  for (const [label, argv] of bins) {
    const r = run([...argv, "path"]);
    checks.push({ name: `${tag} hook executes`, ok: r.ok, detail: r.ok ? label : `${label}: ${r.detail}` });
  }

  // Neither Gemini CLI, Copilot CLI, nor Antigravity is installed anywhere
  // this project has been developed, so their fail-open/fail-closed
  // behaviour on a hook crash or timeout has never been observed, only read
  // about — say so every time this check runs rather than let "hooks wired:
  // ok" imply more than it does.
  // Codex writes hooks.json without complaint and then refuses to run any
  // hook it has not been told to trust. Trust is persisted as a
  // `trusted_hash` in the config.toml beside hooks.json; without one the
  // wiring above is inert. Measured 19.09: three codex runs, 0 events, and
  // every other codex check said ok.
  if (h.name === "codex") {
    // The hash material is Codex's own and was not reproducible here, so this
    // cannot prove the recorded trust matches today's commands. It can prove
    // two ways it does NOT: no hash at all, or a hooks.json rewritten after
    // the last time trust was written (init re-wired it; every changed
    // command is untrusted again until /hooks is run).
    const toml = join(dirname(path), "config.toml");
    let hashes = 0;
    let stale = false;
    try {
      hashes = (readFileSync(toml, "utf8").match(/\btrusted_hash\b/g) ?? []).length;
      stale = statSync(path).mtimeMs > statSync(toml).mtimeMs;
    } catch { /* no config.toml: nothing has been trusted */ }
    // A newer hooks.json is not by itself a broken trust: Codex hashes the
    // content, and init may rewrite the same bytes. Measured 23.09: after such
    // a rewrite the hooks still fired. The ledger settles it — a codex event
    // recorded AFTER the file changed means Codex ran the hooks as they are.
    let provenAfter = 0;
    if (stale) {
      try {
        const l = new Ledger(input.ledgerPath);
        try {
          const since = new Date(statSync(path).mtimeMs).toISOString();
          provenAfter = (l.database.prepare("SELECT COUNT(*) AS n FROM events WHERE agent = 'codex' AND ts > ?").get(since) as { n: number }).n;
        } finally { l.close(); }
      } catch { /* no ledger yet: the file's age stands as the evidence */ }
    }
    const ok = hashes > 0 && (!stale || provenAfter > 0);
    checks.push({
      name: `${tag} hooks trusted`,
      ok,
      detail: hashes === 0
        ? "no trusted hook hash in config.toml — codex will not run these hooks"
        : stale && provenAfter > 0
          ? `${hashes} trusted hook hash(es); hooks.json is newer than the trust record, but codex recorded ${provenAfter} event(s) after it — the hooks run`
          : stale
            ? "hooks.json was rewritten after trust was last recorded and no codex event has arrived since — changed hooks are inert until trusted again"
            : `${hashes} trusted hook hash(es) recorded — a codex event in \`opengate log --agent codex\` is the proof`,
      ...(ok ? {} : { fix: "open codex, run /hooks, trust the opengate hooks" }),
    });
  }

  if (h.name === "gemini" || h.name === "copilot" || h.name === "antigravity") {
    checks.push({
      name: `${tag} live-verified`,
      ok: true,
      detail: "written, not verified live — fail-open/fail-closed on a hook crash or timeout is undetermined per its docs",
    });
  }

  // Cursor documents `failClosed`, so the caveat is a different one: the wire
  // contract was exercised by running our own binary, never by a Cursor
  // session on this machine. No `agent=cursor` event has ever reached a ledger.
  if (h.name === "cursor") {
    checks.push({
      name: `${tag} live-verified`,
      ok: true,
      detail: "written, not verified live — the wire contract ran at process level only; an event in `opengate log --agent cursor` is the proof",
    });
  }
}

/**
 * NA-005: orphaned stdio children, and gate proxies still running the code of the day they started.
 * A stale `mcp` (brain server) is only reported; a stale proxy judges tool calls by old rules.
 */
function checkProcesses(input: DoctorInput, checks: Check[]): void {
  const rows = input.processes;
  if (!rows) return;
  const now = input.now ?? Date.now();
  const orphans = rows.filter((r) => r.orphan);
  const staleGate = rows.filter((r) => r.stale && GATING.has(r.role) && !r.orphan);
  const staleOther = rows.filter((r) => r.stale && !GATING.has(r.role) && !r.orphan);
  const count = (xs: CensusRow[]) => {
    const by = new Map<string, number>();
    for (const x of xs) by.set(x.role, (by.get(x.role) ?? 0) + 1);
    return [...by].map(([r, n]) => `${r} ×${n}`).join(", ");
  };
  const oldest = (xs: CensusRow[]) => `${Math.round((now - Math.min(...xs.map((x) => x.startedAt))) / 86_400_000)} d`;
  const parts = [`${rows.length} running${rows.length ? ` (${count(rows)})` : ""}`];
  if (orphans.length) parts.push(`${orphans.length} orphaned (parent gone): ${count(orphans)}`);
  if (staleGate.length) parts.push(`${staleGate.length} gate proxy process(es) run code from before the installed build, oldest started ${oldest(staleGate)} ago — their tool calls are judged by the old rules; restart those agent sessions`);
  if (staleOther.length) {
    const os = input.os ?? process.platform;
    parts.push(`${staleOther.length} other process(es) on older code (${count(staleOther)}) — restart: ${staleOther.map((x) => (staleOther.length > 1 ? `${x.role} pid ${x.pid}: ` : "") + restartCommand(x, os)).join(" · ")}`);
  }
  checks.push({
    name: "opengate processes",
    ok: !orphans.length && !staleGate.length,
    detail: parts.join(" · "),
    ...(orphans.length ? { fix: "opengate doctor --reap" } : {}),
  });
}

/**
 * The Telegram listener's env: OPENGATE_TG_* values that a phone keyboard wrapped in smart quotes, that were pasted twice, or
 * that are masked (***). The listener then runs and says "Listening" without a token. Names and line numbers only - no value.
 */
function checkTelegramEnv(input: DoctorInput, checks: Check[]): void {
  if (!input.telegramEnv) return;
  const problems: string[] = [];
  let seen = 0;
  const vars = scanTelegramEnvVars(input.env ?? {});
  seen += Object.entries(input.env ?? {}).filter(([k, v]) => k.startsWith("OPENGATE_TG_") && v).length;
  for (const f of vars) problems.push(describeTelegramFinding(f));
  const fileFixes: string[] = [];
  for (const file of input.telegramEnv.files) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    seen += (text.match(/^\s*(?:export\s+)?OPENGATE_TG_[A-Z0-9_]*\s*=/gm) ?? []).length;
    const found: TelegramEnvFinding[] = scanTelegramEnvText(text);
    for (const f of found) problems.push(`${file}: ${describeTelegramFinding(f)}`);
    if (found.length) fileFixes.push(file);
  }
  if (!problems.length && !seen) return;
  if (!problems.length) {
    checks.push({ name: "telegram env", ok: true, detail: `${seen} OPENGATE_TG_* value(s): plain ASCII, each set once` });
    return;
  }
  checks.push({
    name: "telegram env",
    ok: false,
    detail: problems.join("; "),
    fix: `opengate telegram fix-env${fileFixes[0] ? ` --file ${fileFixes[0]}` : ""}  (dry run; add --apply to repair; then restart the listener: systemctl --user restart opengate-telegram.service). A masked or empty value needs the real one: opengate telegram setup`,
  });
}

/**
 * NA-001/002: the newest verified backup — its age, and whether the live ledger still holds its head.
 * A live ledger that lost the head lost history the backup has: that is reported whatever the age.
 */
function checkBackup(input: DoctorInput, checks: Check[]): void {
  if (!input.backupDir || !existsSync(input.ledgerPath)) return;
  const newest = listBackups(input.backupDir).find((b) => b.sidecar);
  if (!newest?.sidecar) {
    checks.push({ name: "ledger backup", ok: false, detail: "no verified backup — the ledger is a single file", fix: "opengate backup" });
    return;
  }
  const sc = newest.sidecar;
  const days = ((input.now ?? Date.now()) - Date.parse(sc.at)) / 86_400_000;
  let w: ReturnType<typeof witness>;
  try { w = witness(sc, input.ledgerPath); } catch (err) { w = { ok: false, wouldLose: null, detail: `could not compare: ${err instanceof Error ? err.message : String(err)}` }; }
  const age = days < 1 ? `${Math.round(days * 24)} h` : `${Math.round(days)} d`;
  if (!w.ok) {
    checks.push({ name: "ledger backup", ok: false, detail: `${sc.file} (${age} old): ${w.detail}`, fix: `opengate backup --rehearse ${sc.file}` });
    return;
  }
  const stale = days > BACKUP_STALE_DAYS;
  checks.push({
    name: "ledger backup",
    ok: !stale,
    detail: `${sc.file}, ${age} old, ${sc.events} events${sc.unverifiable ? `, ${sc.unverifiable} unverifiable without the key` : ""}; ${w.wouldLose ?? 0} newer since`,
    ...(stale ? { fix: "opengate backup" } : {}),
  });
}

/**
 * A signed chain head is only as good as its age: an anchor months old says nothing about what was rewritten since.
 * Silent when nobody ever anchored; warns when the newest EXTERNAL anchor is older than the limit, or when only
 * home-directory copies exist (they sit beside the ledger and prove little against someone holding the machine).
 */
function checkAnchorAge(input: DoctorInput, checks: Check[]): void {
  const f = input.anchorFreshness;
  if (!f || !f.anyTs) return;
  const limit = input.anchorMaxAgeDays ?? ANCHOR_MAX_AGE_DAYS;
  const fix = "opengate anchor --git   (then push the tag; or --file <path on another host>)";
  if (!f.externalTs) {
    checks.push({ name: "chain anchor", ok: false, detail: `no external anchor: every anchor is a copy beside the ledger (newest ${f.anyTs})`, fix });
    return;
  }
  const ms = (input.now ?? Date.now()) - Date.parse(f.externalTs);
  const stale = ms > limit * 86_400_000;
  checks.push({ name: "chain anchor", ok: !stale, detail: `latest external anchor ${f.externalTs}, ${anchorAgeText(ms)} old (limit ${limit} d)`, ...(stale ? { fix } : {}) });
}

/**
 * #106: an off-machine backup that is scheduled must also be recent. Silent when no schedule was recorded
 * (`opengate backup schedule`); warns when the last success is older than REMOTE_BACKUP_STALE_HOURS or there is none.
 */
function checkRemoteBackup(input: DoctorInput, checks: Check[]): void {
  const s = input.remoteBackup;
  if (!s?.schedule) return;
  const to = s.lastTo ?? s.schedule.to;
  const fix = `opengate backup --to ${to}`;
  const last = s.lastOkAt ? Date.parse(s.lastOkAt) : NaN;
  if (!Number.isFinite(last)) {
    checks.push({ name: "remote backup", ok: false, detail: `scheduled for ${s.schedule.time} to ${s.schedule.to}, but it has never succeeded${s.lastFail ? ` (last error: ${s.lastFail})` : ""}`, fix });
    return;
  }
  const hours = Math.max(0, ((input.now ?? Date.now()) - last) / 3_600_000);
  const age = hours < 48 ? `${Math.round(hours)} h` : `${Math.round(hours / 24)} d`;
  const stale = hours > REMOTE_BACKUP_STALE_HOURS;
  checks.push({
    name: "remote backup",
    ok: !stale,
    detail: stale
      ? `last success ${age} ago (limit ${REMOTE_BACKUP_STALE_HOURS} h) to ${to} — the scheduled job is not running or failing${s.lastFail ? `; last error: ${s.lastFail}` : ""}`
      : `last success ${age} ago to ${to}, scheduled ${s.schedule.time}`,
    ...(stale ? { fix } : {}),
  });
}

function checkLedger(input: DoctorInput, run: Runner, checks: Check[]): void {
  if (!existsSync(input.ledgerPath)) {
    checks.push({ name: "ledger exists", ok: false, detail: input.ledgerPath, fix: "use your agent once; the first event creates it" });
    return;
  }
  let ledger: Ledger;
  try {
    ledger = new Ledger(input.ledgerPath, input.env ?? process.env);
  } catch (err) {
    checks.push({ name: "ledger opens", ok: false, detail: err instanceof Error ? err.message : String(err) });
    return;
  }
  try {
    checks.push({ name: "ledger opens", ok: true, detail: input.ledgerPath });
    checks.push(
      ledger.keyStatus === "malformed"
        ? { name: "encryption", ok: false, detail: `key malformed: ${ledger.keyError}`, fix: "OPENGATE_KEY must decode to 32 bytes — 64 hex characters or base64" }
        : ledger.keyStatus === "ok"
          ? { name: "encryption", ok: true, detail: "OPENGATE_KEY present — new events encrypted at rest" }
          : { name: "encryption", ok: true, detail: "OPENGATE_KEY absent — events written in the clear" },
    );
    const v = ledger.verify();
    const chainDetail = v.brokenAtId != null
      ? `broken at event ${v.brokenAtId}`
      : v.unverifiable > 0
        ? `${v.count} events · ${v.unverifiable} encrypted event(s) could not be verified: no key`
        : `${v.count} events${v.lateLegacy ? ` · ${v.lateLegacy} written by a process on older code after the chain moved to the new hash rule (each pinned by a receipt) — restart what runs the old build` : ""}`;
    checks.push({ name: "hash chain intact", ok: v.ok, detail: chainDetail });
    // T-18: `opengate serve --public` opened this machine to the internet.
    // Worth a nudge for the first 24 hours, the same window the panel's red
    // line uses — one definition of "still worth asking about".
    try {
      const tunnel = recentPublicServe(ledger.scanAll());
      if (tunnel.open) {
        checks.push({
          name: "public tunnel",
          ok: false,
          detail: `a public tunnel was opened at ${tunnel.ts}; is it still needed?`,
        });
      }
    } catch {
      // A ServeStarted row doctor cannot parse must not fail the rest of it.
    }
    // NA-009: how much of the last week the gate ran with nobody to ask. A measured count from the receipts,
    // not a warning: in auto/bypass an `ask` is refused, so the operator should know how often that happened.
    // Only an ask refused in a mode that CAN show a dialog is a fault (gate-report's anomaly).
    try {
      const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
      const from = (ledger.database.prepare("SELECT COALESCE(MIN(id), 0) AS id FROM events WHERE ts >= ?").get(cutoff) as { id: number }).id;
      const r = gateReport(from ? ledger.ofTypeAfter("GateDecision", from - 1) : [], { days: 7 });
      const byMode = new Map<string, number>();
      for (const o of r.byOutcome) if (!ASK_WORKS_IN.has(o.mode)) byMode.set(o.mode, (byMode.get(o.mode) ?? 0) + o.n);
      const unattended = [...byMode.values()].reduce((a, b) => a + b, 0);
      const anomalies = r.anomalies.reduce((a, x) => a + x.n, 0);
      const modes = [...byMode].sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m === "?" ? "mode not reported" : m} ${n}`).join(", ");
      checks.push({
        name: "unattended gate (7 d)",
        ok: anomalies === 0,
        detail: r.total === 0
          ? "no gated calls in the last 7 days"
          : `${unattended} of ${r.total} gated call(s) ran with no dialog to ask in${modes ? ` (${modes})` : ""}; ${r.silentDenies} ask(s) were refused there instead of shown`
            + (anomalies ? `; ${anomalies} ask(s) refused in a mode that CAN ask — a fault, see opengate gate --report` : ""),
        ...(r.silentDenies && !anomalies ? { fix: "opengate approvals --watch in your own terminal (or the panel) answers them while you work" } : anomalies ? { fix: "opengate gate --report" } : {}),
      });
    } catch {
      // Receipts doctor cannot read must not fail the rest of it.
    }
    // Installed is not fed. Distillation is a command someone has to run (or
    // schedule); measured 19.09, this operator's brain sat unfed for 11 days
    // while the ledger doubled, and nothing anywhere said so.
    try {
      const mem = ledger.database.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS newest FROM memories WHERE superseded_by IS NULL").get() as { n: number; newest: string | null };
      const ev = ledger.database.prepare("SELECT MIN(ts) AS oldest, MAX(ts) AS newest FROM events").get() as { oldest: string | null; newest: string | null };
      const newestEvent = Date.parse(ev.newest ?? "") || Date.now();
      const since = Date.parse(mem.newest ?? ev.oldest ?? "") || newestEvent;
      const gapDays = Math.floor((newestEvent - since) / 86_400_000);
      if (gapDays >= BRAIN_STALE_DAYS) {
        checks.push({
          name: "brain freshness",
          ok: false,
          detail: mem.n
            ? `${mem.n} fact(s), none newer than ${gapDays} day(s) of recorded work — agents asking it learn nothing recent`
            : `nothing distilled across ${gapDays} day(s) of recorded work`,
          fix: `opengate distill --days ${Math.min(gapDays + 1, 30)}   (then: opengate schedule add — so it does not depend on remembering)`,
        });
      } else {
        checks.push({ name: "brain freshness", ok: true, detail: mem.n ? `${mem.n} fact(s), fed within ${BRAIN_STALE_DAYS} days of the newest work` : "not distilled yet — opengate distill" });
      }
    } catch {
      checks.push({ name: "brain freshness", ok: true, detail: "unavailable (doctor continues)" });
    }
    try {
      const sources = ["memories", "notes", "reports", "events", "tasks"] as const;
      const kinds = ["memory", "note", "report", "event", "task"] as const;
      let behind = 0;
      for (let i = 0; i < sources.length; i++) {
        const maxId = (ledger.database.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM ${sources[i]}`).get() as { id: number }).id;
        const lastId = (ledger.database.prepare("SELECT last_id FROM search_state WHERE kind = ?").get(kinds[i]) as { last_id: number } | undefined)?.last_id ?? 0;
        behind += Math.max(0, maxId - lastId);
      }
      checks.push({ name: "search index", ok: true, detail: `${behind} behind (runs on next search)` });
    } catch {
      // Search is derived data. A broken or unavailable index is worth saying,
      // but it must never prevent doctor from checking the ledger and hooks.
      checks.push({ name: "search index", ok: true, detail: "unavailable (doctor continues)" });
    }
    try {
      const platform = input.platform ?? (process.platform === "linux" ? "linux" : "darwin");
      for (const schedule of new ScheduleStore(ledger).all()) {
        if (platform === "darwin" && !existsSync(schedule.path)) {
          checks.push({ name: `schedule:${schedule.name}`, ok: false, detail: "missing file" });
          continue;
        }
        const state = platform === "darwin"
          ? run(["launchctl", "list", `com.opengate.${schedule.name}`])
          : run(["crontab", "-l"]);
        const loaded = platform === "darwin" ? state.ok : state.ok && state.detail.split(/\r?\n/).includes(`# opengate:${schedule.name}`);
        if (!loaded) {
          checks.push({ name: `schedule:${schedule.name}`, ok: false, detail: "written-not-loaded" });
          continue;
        }
        // "loaded" is not "ran". Measured 17.09: launchd fired the entry and it
        // died on the first line (no node on launchd's PATH) while this line
        // still said "loaded". The log the entry writes is the only evidence
        // of what the OS actually did with it, so its tail is part of the check.
        // A distill run receipts itself (DistillRun). Measured 23.09: the first
        // nightly run failed every batch — the machine was asleep, launchd fired
        // in a nine-second dark wake — and this check still said "ok · last run:
        // cost …", because the log's last line is the cost line either way.
        const failedRun = schedule.argv.includes("distill") ? lastDistillFailure(ledger) : null;
        if (failedRun) {
          checks.push({
            name: `schedule:${schedule.name}`, ok: false, detail: `loaded · last run failed: ${failedRun}`,
            fix: schedule.argv.includes("--due")
              ? "it retries every hour until it completes once that day — check network and `claude` login if this persists"
              : `fire hourly and run once a day: opengate schedule remove ${schedule.name} && opengate schedule add ${schedule.name} --every hourly -- distill --days 1 --due 09:30`,
          });
          continue;
        }
        const last = lastLogLine(join(dirname(input.ledgerPath), "logs", `schedule-${schedule.name}.log`));
        if (last === null) {
          checks.push({ name: `schedule:${schedule.name}`, ok: true, detail: "loaded · never ran yet" });
        } else if (/no such file|not found|command not found|error|traceback|permission denied/i.test(last)) {
          checks.push({ name: `schedule:${schedule.name}`, ok: false, detail: `loaded · last run failed: ${redact(last).slice(0, 100)}` });
        } else {
          checks.push({ name: `schedule:${schedule.name}`, ok: true, detail: `loaded · last run: ${redact(last).slice(0, 100)}` });
        }
      }
    } catch {
      // Old or damaged derived tables must not prevent the ledger's integrity
      // and hook checks from completing.
    }
    try {
      const dir = join(dirname(input.ledgerPath), MIRROR_DIR);
      const state = ledger.database.prepare("SELECT last_id FROM mirror_state WHERE kind = 'events'").get() as { last_id: number | null } | undefined;
      if (!existsSync(dir) || !state) {
        checks.push({ name: "mirror", ok: true, detail: "not started — opengate maintain" });
      } else {
        const maxId = (ledger.database.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id;
        checks.push({ name: "mirror", ok: true, detail: `${Math.max(0, maxId - Number(state.last_id ?? 0))} behind` });
      }
    } catch {
      // The mirror is derived and optional. Its state can warn, never make the
      // installation unhealthy or stop the rest of doctor.
      checks.push({ name: "mirror", ok: true, detail: "not started — opengate maintain" });
    }
    // Live agent activity only. Measured 24.09 on a clean install: right after
    // `import`, the newest event was a nine-day-old transcript line and this said
    // "hooks are wired but nothing is arriving" to someone who had not yet opened
    // their agent. Imported rows carry a source_uuid; opengate's own receipts are
    // not an agent working.
    const live = ledger.database
      .prepare("SELECT ts FROM events WHERE source_uuid IS NULL AND agent != 'opengate' ORDER BY id DESC LIMIT 1")
      .get() as { ts: string } | undefined;
    const last = live;
    if (!last && ledger.recent(1)[0]) {
      checks.push({ name: "recording recently", ok: true, detail: "no live agent session yet — imported history does not count; use your agent once" });
    }
    if (last) {
      const ageH = (Date.now() - Date.parse(last.ts)) / 3_600_000;
      // Wired hooks but nothing arriving for a week means they are not firing.
      checks.push({
        name: "recording recently",
        ok: ageH < 24 * 7,
        detail: ageH < 1 ? "last event under an hour ago" : `last event ${Math.round(ageH)}h ago`,
        ...(ageH >= 24 * 7 ? { fix: "hooks are wired but nothing is arriving — check `harness hook executes` above" } : {}),
      });
    }
    try { gateCoverage(ledger, checks); } catch { /* coverage is advisory; never break doctor */ }
  } finally {
    ledger.close();
  }
}

/**
 * Gate coverage — "installed is not working", measured per agent.
 *
 * Among recorded calls to the tools the gate judges, what share was preceded by
 * a GateDecision in the same session for the same tool? Measured 26.09 on this
 * machine: 0% for claude-code on 05–07.09 (the gate was not yet wired in the
 * live settings), 91.7% on 08.09 (wired that day), 99.9–100% every day since;
 * codex 100%. A decision sits at most 37 events before its call, so the match
 * window is 50 events. The verdict uses the last 7 days (a wiring gap months ago
 * is history, not a fault); 30 days is shown for context. Numbers and event ids
 * only — never content.
 */
export const COVERAGE_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", ...Object.keys(HERMES_TOOLS), "execute_code"];
/**
 * MCP tool calls: Claude Code names them `mcp__<server>__<tool>`, Hermes `mcp_<server>_<tool>`. The proxy's own internal
 * rows (`mcp:<name>.<tool>`) are a different, self-paired record and do not match. The gate sees every tool, but only
 * the classes above plus MCP are counted: those are the ones whose decision and result are recorded under one name
 * (measured 04.11 on the live ledger: write_file 833 decisions / 791 results, patch 524/475, execute_code 449/448).
 * Vendor aliases of other harnesses (Cursor `Shell`, Gemini `run_shell_command`, ...) are NOT added: their decision
 * is recorded under the canonical name and the recorder's result under the vendor name, which would read as a gap.
 */
const MCP_SQL = "tool_name LIKE 'mcp\\_%' ESCAPE '\\'";
/** A Hermes tool and its canonical name are one tool: a plugin upgraded between a call's decision and its result. */
const coverageName = (tool: string): string => HERMES_TOOLS[tool] ?? tool;
export const COVERAGE_MIN = 0.99;
/**
 * "This result has its decision": a GateDecision of the same session and tool that precedes it and either carries the SAME
 * tool_use_id (however many events happened in between) or sits inside the 50-event window. Measured 04.11 on the live ledger:
 * Hermes read 96.6% because 243 of its 246 'ungated' results were long-running calls (a test run, `sleep 400`) whose own decision
 * was 50..357 events earlier - other agents keep writing meanwhile. Those were an accounting artefact, not a bypass.
 * json_valid guards a sealed or truncated payload: it falls back to the window, as before. Linear in the rows: decisions are
 * indexed once in memory (a correlated SQL lookup would rescan every earlier decision of a session for every result).
 */
export type CoverRow = { id: number; ts?: string; agent: string; session_id: string; tool_name: string; tuid: string | null; blocked?: number | null };
/**
 * The harness's OWN block message as the whole tool result: Hermes reports a pre_tool_call callback that timed out as
 * `{"error": "pre_tool_call plugin callback timed out or is still running"}` and a gate refusal as `{"error": "opengate: ..."}`.
 * The call never ran. A command that merely prints such text carries it inside its `"output"` field, so only a result
 * that IS the error object (text, short, no output field) counts - it cannot be forged by what a command prints.
 */
const BLOCKED_SQL = `CASE WHEN json_valid(payload) AND json_type(payload, '$.tool_response') = 'text' THEN (
  json_extract(payload, '$.tool_response') = '{"error": "pre_tool_call plugin callback timed out or is still running"}'
  OR (json_extract(payload, '$.tool_response') LIKE '{"error": "opengate: %"}' AND length(json_extract(payload, '$.tool_response')) < 400
      AND instr(json_extract(payload, '$.tool_response'), '"output"') = 0)) END`;
const TUID_SQL = "CASE WHEN json_valid(payload) THEN json_extract(payload, '$.tool_use_id') END";

/** The SQL both coverage readers share: a result row (with the decision key and the harness's own block marker) and a decision row. */
export const COVERAGE_RESULT_COLS = `id, ts, agent, session_id, tool_name, ${TUID_SQL} AS tuid, ${BLOCKED_SQL} AS blocked`;
export const COVERAGE_DECISION_COLS = `id, ts, agent, session_id, tool_name, ${TUID_SQL} AS tuid`;
export const coverageResultWhere = (tools: readonly string[]): string =>
  `event_type IN ${TOOL_RESULT_SQL} AND (tool_name IN (${tools.map(() => "?").join(",")}) OR ${MCP_SQL}) AND source_uuid IS NULL`;
export const coverageDecisionWhere = (tools: readonly string[]): string =>
  `event_type = 'GateDecision' AND (tool_name IN (${tools.map(() => "?").join(",")}) OR ${MCP_SQL})`;

export function coverage(ledger: Ledger, sinceIso: string, tools: readonly string[]): { rows: Array<CoverRow & { covered: boolean; viaId: boolean }> } {
  const results = ledger.database.prepare(
    `SELECT ${COVERAGE_RESULT_COLS} FROM events WHERE ${coverageResultWhere(tools)} AND ts >= ? ORDER BY id`,
  ).all(...tools, sinceIso) as CoverRow[];
  if (!results.length) return { rows: [] };
  // A decision may sit before the window of the results (a long call started yesterday): look one day further back.
  const from = new Date(Date.parse(sinceIso) - 86_400_000).toISOString();
  const decisions = ledger.database.prepare(
    `SELECT ${COVERAGE_DECISION_COLS} FROM events WHERE ${coverageDecisionWhere(tools)} AND ts >= ? ORDER BY id`,
  ).all(...tools, from) as CoverRow[];
  return pairCoverage(results, decisions);
}

/** The pairing itself, from rows already read (the web panel keeps them in memory and reads only the new ones). */
export function pairCoverage(results: readonly CoverRow[], decisions: readonly CoverRow[]): { rows: Array<CoverRow & { covered: boolean; viaId: boolean }> };
/** `lean`: only what a per-agent tally reads (agent, blocked, covered); no copy of the whole row. */
export function pairCoverage(results: readonly CoverRow[], decisions: readonly CoverRow[], lean: true): { rows: Array<Pick<CoverRow, "agent" | "blocked"> & { covered: boolean }> };
export function pairCoverage(results: readonly CoverRow[], decisions: readonly CoverRow[], lean = false): { rows: Array<Pick<CoverRow, "agent" | "blocked"> & { covered: boolean; viaId?: boolean }> } {
  if (!results.length) return { rows: [] };
  const ids = new Map<string, number[]>(); // session|tool -> decision ids, ascending
  const tuids = new Map<string, number>(); // session|tool|tool_use_id -> first decision id
  for (const d of decisions) {
    const key = `${d.session_id}\u0000${coverageName(d.tool_name)}`;
    (ids.get(key) ?? ids.set(key, []).get(key)!).push(d.id);
    if (d.tuid != null) { const k = `${key}\u0000${d.tuid}`; if (!tuids.has(k)) tuids.set(k, d.id); }
  }
  return {
    rows: results.map((r) => {
      const key = `${r.session_id}\u0000${coverageName(r.tool_name)}`;
      const list = ids.get(key) ?? [];
      // Greatest decision id below the result; inside the window if it is within 49 events.
      let lo = 0, hi = list.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid]! < r.id) lo = mid + 1; else hi = mid; }
      const inWindow = lo > 0 && list[lo - 1]! > r.id - 50;
      const own = r.tuid != null ? tuids.get(`${key}\u0000${r.tuid}`) : undefined;
      const viaId = own !== undefined && own < r.id;
      return lean ? { agent: r.agent, blocked: r.blocked, covered: inWindow || viaId } : { ...r, covered: inWindow || viaId, viaId: viaId && !inWindow };
    }),
  };
}

function gateCoverage(ledger: Ledger, checks: Check[]): void {
  const since = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const tally = (days: number): Map<string, { total: number; covered: number; long: number; blocked: number; missing: Array<{ id: number; tool: string }> }> => {
    const out = new Map<string, { total: number; covered: number; long: number; blocked: number; missing: Array<{ id: number; tool: string }> }>();
    for (const r of coverage(ledger, since(days), COVERAGE_TOOLS).rows) {
      const t = out.get(r.agent) ?? out.set(r.agent, { total: 0, covered: 0, long: 0, blocked: 0, missing: [] }).get(r.agent)!;
      if (!r.covered && r.blocked === 1) { t.blocked++; continue; } // the call never ran: not an execution, not a bypass
      t.total++;
      if (r.covered) { t.covered++; if (r.viaId) t.long++; } else t.missing.push({ id: r.id, tool: r.tool_name });
    }
    return out;
  };
  const week = [...tally(7).entries()].sort((a, b) => b[1].total - a[1].total);
  const month = tally(30);
  if (!week.length) {
    checks.push({ name: "gate coverage", ok: true, detail: "no gated tool calls in the last 7 days" });
    return;
  }
  for (const [agent, r] of week) {
    const pct = r.total ? r.covered / r.total : 1;
    const m = month.get(agent);
    const low = r.total >= 20 && pct < COVERAGE_MIN;
    const examples = low && r.missing.length ? ` · e.g. ${r.missing.slice(-3).reverse().map((m) => `#${m.id} (${m.tool})`).join(", ")}` : "";
    const blockedNote = r.blocked ? ` · ${r.blocked} blocked before running (the harness's gate callback timed out or refused; fail-closed)` : "";
    const longRunning = r.long ? ` · ${r.long} matched by tool_use_id beyond the 50-event window (long-running calls)` : "";
    checks.push({
      name: `gate coverage:${agent}`,
      ok: !low,
      detail: `${(pct * 100).toFixed(1)}% of ${r.total} gated calls in 7 days${m ? ` (30 days: ${(100 * m.covered / m.total).toFixed(1)}%)` : ""}${longRunning}${blockedNote}${examples}`,
      ...(low ? { fix: `calls ran without a gate decision of their own (one with the same tool_use_id, or one right before) — rewire: opengate init --harness ${agent}` } : {}),
    });
  }
}

function checkMcp(input: DoctorInput, checks: Check[]): void {
  if (!existsSync(input.mcpConfigPath)) {
    checks.push({ name: "mcp registered", ok: false, detail: `${input.mcpConfigPath} does not exist`, fix: "claude mcp add opengate -- <bin> mcp" });
    return;
  }
  let entry: { command?: string; args?: string[] } | undefined;
  try {
    const j = JSON.parse(readFileSync(input.mcpConfigPath, "utf8")) as { mcpServers?: Record<string, { command?: string; args?: string[] }> };
    entry = j.mcpServers?.opengate;
  } catch {
    checks.push({ name: "mcp registered", ok: false, detail: `${input.mcpConfigPath} is not valid JSON` });
    return;
  }
  if (!entry?.command) {
    checks.push({ name: "mcp registered", ok: false, detail: "no `opengate` server in mcpServers", fix: "claude mcp add opengate -- <bin> mcp" });
    return;
  }
  // Claude Code spawns an MCP server without a shell; on Windows a .cmd/.bat
  // shim (or a bare name that resolves to one) cannot start there — measured
  // 27.09: CONNECTION_CLOSED, while this check, run through a shell, said ok.
  if ((input.os ?? process.platform) === "win32" && (!/[/\\]/.test(entry.command) || /\.(cmd|bat)$/i.test(entry.command))) {
    checks.push({
      name: "mcp registered", ok: false,
      detail: `${entry.command} ${entry.args?.join(" ") ?? ""} — a shell shim Claude Code cannot start on Windows (CONNECTION_CLOSED)`,
      fix: "opengate init   (re-registers it as node.exe + the script)",
    });
    return;
  }
  // The script is the first `.js` argument, not args[0]: Claude Code wires `node --disable-warning=… <cli.js> mcp`
  // (beta.35 and older looked at args[0], the flag, and called a path that no longer exists "ok").
  // A bare `opengate` (Windows wiring) is looked up on PATH, not on disk —
  // measured 27.09: the first Windows install was registered correctly and
  // doctor still called it dead.
  const script = mcpScriptOf(entry);
  const dead = !binExists(entry.command) || (script != null && !existsSync(script));
  checks.push({
    name: "mcp registered",
    ok: !dead,
    detail: dead ? `points at a path that does not exist: ${entry.command} ${entry.args?.join(" ") ?? ""}` : `${entry.command} ${entry.args?.join(" ") ?? ""}`,
    ...(dead ? { fix: "opengate init   (repairs the registration to this install), or: claude mcp remove opengate && claude mcp add --scope user opengate -- <bin> mcp" } : {}),
  });
}

/** The other harnesses' MCP registrations (Cursor, Copilot, Codex, Hermes): a dead binary path is a failure with the fix named. */
function checkOtherMcp(input: DoctorInput, checks: Check[]): void {
  if (!input.mcpHome) return;
  let stale: ReturnType<typeof staleMcpRegistrations>;
  try { stale = staleMcpRegistrations(input.mcpHome).filter((s) => s.file !== input.mcpConfigPath); } catch { return; }
  for (const s of stale) {
    checks.push({
      name: `mcp registered:${s.harness}`, ok: false,
      detail: `${s.file} points at a path that does not exist: ${s.path}`,
      fix: `opengate init   (repairs it to this install; restart the harness)`,
    });
  }
}

/**
 * For every name in `policy.mcpUpstreams` (P4, `mcp-proxy.ts`), is the
 * harness's own MCP config actually routing that server through
 * `opengate mcp-proxy`, or has it drifted back to the direct entry
 * `init --mcp-proxy` rewrote? `mcpUpstreams` only ever gets a name via that
 * command, so anything less than `proxied` here is a real regression, not a
 * plan that was never acted on.
 */
function checkMcpProxy(input: DoctorInput, checks: Check[]): void {
  const names = Object.keys(input.policy.mcpUpstreams ?? {});
  if (!names.length) return;
  const harnesses = input.harnesses ?? detectHarnesses(input.home);
  let ledger: Ledger | null = null;
  try { ledger = new Ledger(input.ledgerPath, input.env); } catch { /* counts stay unavailable; config diagnosis still runs */ }
  for (const h of harnesses) {
    if (!h.mcpConfigPath) continue; // Codex: config.toml is never written, see adapters.ts
    const path = h.mcpConfigPath(input.home);
    let config: unknown = null;
    if (existsSync(path)) {
      try {
        config = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        config = null; // unreadable reads the same as absent: every name below is "not registered"
      }
    }
    for (const name of names) {
      const status = mcpProxyStatus(config, name);
      const pins = ledger ? toolPinStatus(ledger, name) : { pinned: 0, pending: 0, changed: 0, added: 0, missing: 0 };
      checks.push({
        name: `mcp-proxy:${h.name}:${name}`,
        ok: status === "proxied",
        detail: redact(`${status}; pins=${pins.pinned} pending=${pins.pending} changed=${pins.changed} added=${pins.added} missing=${pins.missing}`),
        ...(status !== "proxied" ? { fix: `opengate init --mcp-proxy ${name}` } : {}),
      });
    }
  }
  ledger?.close();
}

/**
 * For every name in `policy.acpAgents` (P4, `acp-proxy.ts`), is the editor's
 * own `agent_servers` entry actually routing that agent through
 * `opengate acp-proxy`, or has it drifted back to the direct entry
 * `init --acp` rewrote? Mirrors `checkMcpProxy` exactly, but over
 * `ACP_EDITORS` — a separate, non-hook list (see adapters.ts) — rather than
 * `detectHarnesses()`. An editor with `manualStep` set (JetBrains) has no
 * file for opengate to read, so it is skipped rather than probed.
 */
function checkAcpProxy(input: DoctorInput, checks: Check[]): void {
  const names = Object.keys(input.policy.acpAgents ?? {});
  if (!names.length) return;
  const editors = input.acpEditors ?? ACP_EDITORS.filter((e) => e.detect(input.home));
  for (const e of editors) {
    if (e.manualStep) continue; // no file to check — see ACP_EDITORS' own comment
    const path = e.configPath(input.home);
    let config: unknown = null;
    if (existsSync(path)) {
      try {
        config = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        config = null; // unreadable reads the same as absent: every name below is "not registered"
      }
    }
    for (const name of names) {
      const status = acpProxyStatus(config, name);
      checks.push({
        name: `acp-proxy:${e.name}:${name}`,
        ok: status === "proxied",
        detail: status,
        ...(status !== "proxied" ? { fix: `opengate init --acp ${name} --harness ${e.name}` } : {}),
      });
    }
  }
}

/** A rule whose regex does not compile is skipped silently by the matcher.
 * That is the right runtime behaviour and the wrong thing to leave unreported. */
function checkPolicy(input: DoctorInput, checks: Check[]): void {
  // S-020: a file the gate reads as "nothing" or bends must not look healthy.
  const fileProblems = input.policyFile ? policyFileProblemsAt(input.policyFile) : [];
  if (fileProblems.length) {
    checks.push({
      name: "policy file readable",
      ok: false,
      detail: fileProblems.join("; "),
      fix: "edit ~/.opengate/policy.json — until then the gate is not applying the file as written",
    });
  }
  // S-023: a Cedar rule compiled before `like` crossed line breaks still has `.*` in a positive match,
  // and a newline steps around it. Negated matches keep `.*` on purpose; strip them before looking.
  const staleCedar = (input.policy.rules ?? []).filter((r) => r.source === "cedar"
    && Object.values(r.argMatches ?? {}).some((pat) => pat.replace(/\(\?!\^.*?\$\)/g, "").includes(".*"))).length;
  if (staleCedar) {
    checks.push({
      name: "cedar rules current",
      ok: false,
      detail: `${staleCedar} rule(s) compiled from Cedar before \`like\` matched across line breaks — a command with a newline steps around them`,
      fix: "opengate policy compile (recompiles policy.cedar, packs included)",
    });
  }
  const dead: string[] = [];
  for (const r of input.policy.rules ?? []) {
    for (const [field, pattern] of Object.entries(r.argMatches ?? {})) {
      try {
        pattern.startsWith("(?i)") ? new RegExp(pattern.slice(4), "i") : new RegExp(pattern);
      } catch {
        dead.push(`${r.tool} ${field || "*"}~/${pattern}/`);
      }
    }
  }
  checks.push({
    name: "policy rules compile",
    ok: dead.length === 0,
    detail: dead.length ? `${dead.length} rule(s) silently skipped: ${dead.join("; ")}` : `${input.policy.rules.length} rule(s), default ${input.policy.default}`,
    ...(dead.length ? { fix: "fix the regex in ~/.opengate/policy.json — a skipped rule protects nothing" } : {}),
  });
  // An allow rule written as `^…$` matches the WHOLE command text. That is what makes a self-exemption safe (`vault-unlock open` for one
  // agent), and it also means `vault-unlock open 2>&1 | tail -2` is not covered and is asked (beta.17 field note). Saying so here beats a
  // surprise at the prompt. The pattern is never widened for you: a `| tail` suffix is where a second command would hide.
  const exact = (input.policy.rules ?? []).filter((r) => r.action === "allow" && r.agent && typeof r.argMatches?.["command"] === "string" && /^(?:\(\?i\))?\^.*\$$/s.test(r.argMatches["command"]!));
  if (exact.length) {
    checks.push({
      name: "agent allow rules match the bare command",
      ok: true,
      detail: `${exact.length} allow rule(s) for a named agent are anchored ^…$: ${exact.slice(0, 3).map((r) => `${r.agent}: ${r.argMatches!["command"]!.slice(0, 80)}`).join("; ")} — they cover exactly that command; any suffix (a pipe such as \`| tail -2\`, \`2>&1\`, \`;\`, \`&&\`) is asked`,
    });
  }
  // Timed rules (Rule.expires, or the top-level `timedAllows` key). Expired ones are inert — the report is
  // about the clutter and about an expiry that does NOT do what its author hoped: on a tightening rule it
  // is ignored (the rule keeps applying), on an allow inside `rules` an OLDER gate or sync peer ignores it
  // too and the allow becomes permanent there; and a live one further out than the CLI's own cap.
  const nowMs = input.now ?? Date.now();
  const timedKeep = input.policy.timedAllows ?? [];
  const inFile = new Set(timedKeep.map((r) => JSON.stringify(r)));
  const loose = (input.policy.rules ?? []).filter((r) => !inFile.has(JSON.stringify(r)));
  const legacy = loose.filter((r) => r.action === "allow" && "expires" in r && r.expires !== undefined).length;
  const t = summarizeExpiries([...loose, ...timedKeep], nowMs);
  const far = [...loose, ...timedKeep].filter((r) => { const e = ruleExpiry(r, nowMs); return e.state === "active" && (e.at ?? 0) > nowMs + TIMED_ALLOW_MAX_MS; }).length;
  const gone = t.expired + t.invalid;
  {
    // Leases (opengate lease grant): a live one is worth saying out loud — the gate is asking less than usual — and so is an expired one.
    const leases = input.policy.leases ?? [];
    const live = activeLeases(leases, nowMs, undefined);
    const dead = leases.filter((l) => leaseState(l, nowMs).state !== "active").length;
    if (live.length || dead) {
      // An expired lease is inert: the gate ignores it. It is housekeeping, said on the line, not a problem (plan v3 E23).
      checks.push({
        name: "lease",
        ok: true,
        detail: [...live.map((l) => `ACTIVE ${describeLease(l, nowMs)}`), ...(dead ? [`${dead} expired (inert) — tidy: opengate policy prune --expired`] : [])].join("; "),
      });
    }
  }
  if (t.active + gone + t.ignored > 0) {
    const parts = [
      `${t.active} live`,
      ...(gone ? [`${gone} expired (inert)${t.invalid ? `, ${t.invalid} of them with an unreadable expires` : ""}`] : []),
      ...(t.ignored ? [`${t.ignored} tightening rule(s) with an expiry — expiry ignored, the rule keeps applying`] : []),
      ...(legacy ? [`${legacy} allow rule(s) carry the expiry inside "rules" — an older opengate (or a sync peer on one) ignores it and treats the allow as permanent`] : []),
      ...(far ? [`${far} live allow(s) expire more than 30 days out (the CLI caps a timed allow at 30 days)`] : []),
    ];
    // What fails: an expiry the gate cannot read (a typo: the allow the operator meant is not in force), an expiry on a
    // tightening rule, an expiry older readers treat as permanent, an allow beyond the cap. A rule that simply ran out is
    // inert — the gate ignores it — so by itself it is a tidy-up note on a passing line, not a problem (plan v3 E23).
    const bad = t.invalid + t.ignored + legacy + far > 0;
    if (!bad && t.expired) parts.push("tidy: opengate policy prune --expired");
    const fixes = [
      ...(bad && gone ? ["opengate policy prune --expired   (dry run; add --apply to write it, with a backup)"] : []),
      ...(legacy ? ['move them to the top-level "timedAllows" key in ~/.opengate/policy.json (opengate policy allow writes it there)'] : []),
      ...(t.ignored ? ["remove the expires field from the tightening rule(s) in ~/.opengate/policy.json"] : []),
      ...(far ? ["shorten or remove the long-lived timed allow(s) — a permanent allow is a policy edit, not a timed one"] : []),
    ];
    checks.push({
      name: "timed policy rules",
      ok: !bad,
      detail: parts.join(", "),
      ...(bad ? { fix: fixes.join("; ") } : {}),
    });
  }
}

/**
 * A home policy file REPLACES the built-in rules; it does not extend them. The
 * easy way to write one is to copy the built-ins and add a key (factGrade,
 * judge, approvers) — and from that moment every built-in rule that later
 * changes stops reaching the gate, silently. Measured 24.09.2026 on the
 * author's machine: 52 rules copied on 22.09; two days later 7 current
 * built-ins were missing and an id_ed25519 exfiltration was `allow` live while
 * the test suite said `deny`. Only a file that copied built-ins is judged: an
 * operator-authored rule set copied nothing and has nothing to go stale.
 */
function checkFrozenDefaults(input: DoctorInput, checks: Check[]): void {
  if (input.policy === DEFAULT_POLICY) return; // no file — the built-ins are in force
  if (input.policy.extends !== "none") {
    // The built-ins run beneath the file (Policy.extends), but a copy in the
    // file still decides first: once its built-in changes, the copy keeps the
    // old behaviour (03.10: 50 current + 2 older copies here said "ok").
    const appended = input.policy.builtinCount ?? 0;
    const own = input.policy.rules.slice(0, input.policy.rules.length - appended);
    const copies = builtinCopies(own);
    const current = copies.filter((c) => c.kind === "current");
    const older = copies.filter((c) => c.kind === "older");
    const removable = current.filter((c) => c.removable).length;
    const base = `${own.length} rule(s) from your file, then ${appended} current built-in(s) beneath them`;
    if (older.length === 0 && removable === 0) {
      checks.push({
        name: "policy file vs built-ins",
        ok: true,
        detail: current.length ? `${base}; ${current.length} copied built-in(s) stay where they are, a looser rule of yours follows them` : base,
      });
      return;
    }
    const parts = [
      ...(current.length ? [`${current.length} copy today's built-ins`] : []),
      ...(older.length ? [`${older.length} look like older copies (${[...new Set(older.map((c) => c.reason))].slice(0, 3).join("; ")})`] : []),
    ];
    checks.push({
      name: "policy file vs built-ins",
      ok: false,
      detail: `${base}: ${parts.join(", ")} — the file decides first, so a copy holds its built-in at the version you copied and later fixes never reach the gate`,
      fix: `opengate policy prune${older.length ? " --include-older" : ""}   (dry run; add --apply to write it, with a backup)`,
    });
    return;
  }
  const key = (r: Rule) => JSON.stringify(r);
  const inFile = new Set((input.policy.rules ?? []).map(key));
  const copied = DEFAULT_POLICY.rules.filter((r) => inFile.has(key(r))).length;
  if (copied === 0) return;
  const missing = DEFAULT_POLICY.rules.filter((r) => !inFile.has(key(r)));
  const reasons = [...new Set(missing.map((r) => r.reason ?? `${r.action} rule for ${r.tool}`))].slice(0, 3).join("; ");
  checks.push({
    name: "policy file vs built-ins",
    ok: missing.length === 0,
    detail: missing.length
      ? `${copied} rule(s) copied from the built-ins, ${missing.length} current built-in(s) missing — a policy file replaces the built-ins, so these never reach the gate: ${reasons}`
      : `${copied} rule(s) copied from the built-ins, all current`,
    ...(missing.length ? { fix: "remove \"extends\": \"none\" from ~/.opengate/policy.json so the current built-ins run beneath your rules" } : {}),
  });
}

/**
 * The vault (K2.2): backend availability and a name count — never a name's
 * value, and no attempt to read one. `list()`/`status()` are names-only by
 * construction (vault.ts), so this cannot leak even if it tried to.
 */
function checkVault(input: DoctorInput, checks: Check[]): void {
  const status = vaultStatus(input.vault ?? {});
  // Windows uses DPAPI through PowerShell (S2); a Windows without PowerShell is
  // a fact of that machine, not a broken install — secrets come from the environment.
  const windows = (input.vault?.platform ?? process.platform) === "win32";
  // No keychain is a problem only when something was stored there: a headless
  // Linux box without `secret-tool` (the 0.8.0-beta.1 CI runner) keeps its
  // secrets in the environment, like a Windows without PowerShell.
  checks.push({
    name: "vault",
    ok: status.backend !== null || windows || status.count === 0,
    detail: status.backend
      ? `${status.backend}, ${status.count} name(s)`
      : windows
        ? "no PowerShell found for Windows DPAPI — set secrets as environment variables instead (e.g. OPENGATE_TG_TOKEN, OPENGATE_TG_CHAT, OPENGATE_SYNC_KEY)"
        : status.count === 0
          ? "no keychain on this machine (macOS `security` / Linux `secret-tool`) — secrets come from environment variables (OPENGATE_TG_TOKEN, OPENGATE_TG_CHAT); for a vault install libsecret-tools + a D-Bus session, or opt in to the encrypted-file vault with OPENGATE_VAULT_PASSPHRASE (docs/telefon-onayi.md)"
          : `no keychain available (need macOS \`security\`, Linux \`secret-tool\` or Windows PowerShell) — the ${status.count} name(s) stored in the vault cannot be read, and set/remove are refused`,
  });
}

/**
 * "configured"/"not configured" only — never a host, a user, or whether a
 * password happens to be set, per the brief's "hiçbir sır basılmaz" (nothing
 * secret is ever printed by doctor).
 */
/**
 * One line per approval channel (ADR-021). A channel that is configured but
 * broken — Telegram answering 409 because another process polls the same bot —
 * FAILS, with the fix; one that is simply off is informational. And when no
 * phone-reachable channel is live at all, say so: asks then wait for a terminal.
 */
function checkApprovalChannels(input: DoctorInput, checks: Check[]): void {
  const list = input.approvalChannels;
  if (!list) return;
  for (const c of list) {
    checks.push({ name: `approval:${c.id}`, ok: c.healthy, detail: `${c.live ? "live" : "off"} — ${c.detail}`, ...(c.fix && (!c.healthy || !c.live) ? { fix: c.fix } : {}) });
  }
  if (!list.some((c) => c.live && c.healthy && (c.id === "telegram" || c.id === "web" || c.id === "smtp"))) {
    checks.push({ name: "approval:phone", ok: true, detail: "no phone-reachable channel is live — asks wait for a terminal (opengate approve <id>)", fix: "see docs/telefon-onayi.md" });
  }
}

function checkSmtp(input: DoctorInput, checks: Check[]): void {
  const env = smtpEnv(input.env ?? process.env, input.vault ?? {});
  const ok = Boolean(env.host && env.port && env.from && env.to);
  checks.push({
    name: "smtp",
    ok: true,
    detail: ok ? "configured" : "not configured",
  });
}

/**
 * A configured approver scope (2.43) is worth checking the same way `smtp`
 * already is: "configured/not configured" — not the value. `via:"none"` is
 * deliberate and never checked; only `telegram`/`smtp` scopes name an env
 * var to read, and a missing one is a scope that will deny every `ask` it
 * matches, silently, until someone runs `opengate approvers` or hits it live.
 *
 * The project-side half is a different failure: a project cannot configure
 * approvers at all (ADR-005), and the code never reads `projectPolicy.approvers`
 * to decide anything — but a project author who wrote one and saw it work in
 * their own testing needs to be told it was ignored, not left to discover
 * that the hard way.
 */
function checkApproverScopes(input: DoctorInput, checks: Check[]): void {
  const env = input.env ?? process.env;
  const vaultDeps = { ...(input.vault ?? {}), env };
  for (const s of input.policy.approvers ?? []) {
    if (s.via === "none") continue;
    const name = `approver scope ${s.scope} (${s.via})`;
    if (!s.to) {
      checks.push({ name, ok: false, detail: "no `to` (env var name, or vault:NAME) configured — every ask here will deny" });
      continue;
    }
    const set = secretRef(s.to, vaultDeps) !== undefined;
    checks.push({
      name, ok: set,
      detail: set ? `${s.to} is set` : `${s.to} is not set — every ask here will deny`,
      ...(set ? {} : { fix: s.to.startsWith("vault:") ? `opengate secret set ${s.to.slice(6)}` : `export ${s.to}=...   (the value opengate never logs)` }),
    });
  }
  if (input.projectPolicy?.approvers?.length) {
    checks.push({
      name: "project policy approvers",
      ok: false,
      detail: `project policy declares ${input.projectPolicy.approvers.length} approver scope(s) — ignored; only the home policy may configure approvers (ADR-005)`,
    });
  }
}

/**
 * `OPENGATE_SERVE_TOKEN` (S-045): silent when unset (a fresh token is generated per run, that is
 * normal). When set, say why it cannot work (blank, `Bearer ` kept, quotes, an unexpanded
 * variable, a `vault:` reference serve does not resolve), never the value or any part of it.
 */
function checkServeToken(input: DoctorInput, checks: Check[]): void {
  const d = diagnoseToken((input.env ?? process.env)["OPENGATE_SERVE_TOKEN"]);
  if (d.state === "unset") return;
  const ok = d.state === "ok";
  checks.push({
    name: "serve token",
    ok,
    detail: `OPENGATE_SERVE_TOKEN ${tokenHint(d)}`,
    ...(ok ? {} : { fix: "export OPENGATE_SERVE_TOKEN=<the token only>   (or unset it and read the token `opengate serve` prints once)" }),
  });
}

function checkToolManifestPolicy(input: DoctorInput, checks: Check[]): void {
  if (input.projectPolicy?.toolManifestChange) {
    checks.push({
      name: "project policy toolManifestChange",
      ok: false,
      detail: "project policy declares toolManifestChange — ignored; only the home policy may decide MCP manifest drift (ADR-005)",
    });
  }
}

export function checkJudge(input: DoctorInput, checks: Check[]): void {
  const jc = input.policy.judge;
  checks.push({ name: "judge configured", ok: true, detail: jc ? `${jc.provider} · ${jc.mode}` : "not configured" });
  if (jc) {
    const env = input.env ?? process.env;
    const keyEnv = jc.keyEnv ?? (jc.provider === "jev" ? "OPENROUTER_API_KEY" : undefined);
    let keyMissing = false;
    let reachable = false;
    try { reachable = input.judge?.available() === true; } catch { /* reported below */ }
    if (keyEnv) {
      const set = secretRef(keyEnv, { ...(input.vault ?? {}), env }) !== undefined;
      keyMissing = !set;
      // One cause, one failing line: a provider that cannot be reached BECAUSE its key is missing is said here, not twice.
      checks.push({ name: "judge key", ok: set, detail: set ? `${keyEnv} is set` : `${keyEnv} is missing${reachable ? "" : ` — so ${jc.provider} is unavailable and the judge is idle`}` });
    }
    if (!keyMissing || reachable) checks.push({ name: "judge provider reachable", ok: reachable, detail: reachable ? `${input.judge!.name} available` : `${jc.provider} unavailable` });
    if (input.judge?.local === false || jc.provider === "jev") {
      checks.push({ name: "judge data boundary", ok: true, detail: "command text leaves this machine, redacted" });
    }
  }
  if (input.projectPolicy?.judge) {
    checks.push({ name: "project policy judge", ok: false, detail: "project policy declares judge — ignored; only the home policy may configure the judge (ADR-005)" });
  }
}

/**
 * The reranker is a consent of its own (recall-rerank.ts): the gate's judge sends redacted
 * command text out, this sends the brain's FACTS. So it gets its own plain sentence.
 */
export function checkRerank(input: DoctorInput, checks: Check[]): void {
  const rc = input.policy.rerank;
  if (rc) {
    checks.push({ name: "recall rerank", ok: true, detail: `${rc.provider}${rc.model ? ` (${rc.model})` : ""}, ${rc.timeoutMs} ms budget — a failure leaves the lexical order untouched` });
    if (rc.provider === "jev") {
      const keyEnv = rc.keyEnv ?? "OPENROUTER_API_KEY";
      const set = secretRef(keyEnv, { ...(input.vault ?? {}), env: input.env ?? process.env }) !== undefined;
      checks.push({ name: "recall rerank key", ok: set, detail: `${keyEnv} is ${set ? "set" : "missing"}`, ...(set ? {} : { fix: `export ${keyEnv}=…  (rerank stays off until it is set)` }) });
      checks.push({ name: "recall rerank data boundary", ok: true, detail: "recalled facts leave this machine, redacted" });
    }
  }
  if (input.projectPolicy?.rerank) {
    checks.push({ name: "project policy rerank", ok: false, detail: "project policy declares rerank — ignored; only the home policy may configure it (ADR-005)" });
  }
}

/**
 * Semantic recall (recall-hybrid.ts): off, or on with a model that answers and
 * a count of how much of the brain it has read. Local only — no data boundary
 * to report. Unreachable is a problem worth a non-zero exit: recall then quietly
 * falls back to words, which is safe but not what the operator turned on.
 */
export function checkSemantic(input: DoctorInput, checks: Check[]): void {
  const s = input.semantic;
  if (s) {
    if (!s.on) {
      checks.push({ name: "semantic search", ok: true, detail: "off — recall matches words only (turn on: policy.embed or OPENGATE_EMBED=ollama)" });
    } else if (!s.reachable) {
      checks.push({
        name: "semantic search", ok: false,
        detail: `${s.model} does not answer on Ollama — recall falls back to words; ${s.embedded} of ${s.total} facts embedded`,
        fix: `start Ollama and \`ollama pull ${s.model}\``,
      });
    } else {
      checks.push({
        name: "semantic search", ok: true,
        detail: `on: ${s.model} reachable, ${s.embedded} of ${s.total} facts embedded${s.embedded < s.total ? " — the rest are embedded a few per recall" : ""}`,
        ...(s.embedded < s.total ? { fix: "opengate embed --all" } : {}),
      });
    }
  }
  if (input.projectPolicy?.embed) {
    checks.push({ name: "project policy embed", ok: false, detail: "project policy declares embed — ignored; only the home policy may configure it (ADR-005)" });
  }
}

/**
 * Write-time fact grading is the third consent (fact-grade.ts): a new fact and the
 * events it cites go to the provider on every distillation. Shadow only — said so here.
 */
export function checkFactGrade(input: DoctorInput, checks: Check[]): void {
  const fg = input.policy.factGrade;
  if (fg) {
    checks.push({ name: "fact grade at write", ok: true, detail: `${fg.provider}${fg.model ? ` (${fg.model})` : ""}, ${fg.timeoutMs} ms per fact — shadow: it flags, it never refuses or retires a fact` });
    if (fg.provider === "jev") {
      const keyEnv = fg.keyEnv ?? "OPENROUTER_API_KEY";
      const set = secretRef(keyEnv, { ...(input.vault ?? {}), env: input.env ?? process.env }) !== undefined;
      checks.push({ name: "fact grade key", ok: set, detail: `${keyEnv} is ${set ? "set" : "missing"}`, ...(set ? {} : { fix: `export ${keyEnv}=…  (write-time grading stays off until it is set)` }) });
      checks.push({ name: "fact grade data boundary", ok: true, detail: "each new fact and the events it cites leave this machine, redacted" });
    }
  }
  if (input.projectPolicy?.factGrade) {
    checks.push({ name: "project policy factGrade", ok: false, detail: "project policy declares factGrade — ignored; only the home policy may configure it (ADR-005)" });
  }
  // Two clocks, always stated (they were confused in the field): the REQUEST window runs from the ask, the USE window from the approval.
  {
    const pend = input.policy.approvals?.pending, ttl = input.policy.approvals?.ttl;
    checks.push({ name: "approval request window", ok: true, detail: `a deferred (Hermes / parked) request stays answerable for ${pend ?? "30m"} (${pend ? "policy approvals.pending" : "the default"}; default 30m, max 60m), counted from the moment the agent asks. Unanswered by then it expires and the phone message offers "Yeniden iste" (re-ask the identical call). Separate from approvals.ttl, which starts once it is approved` });
    checks.push({ name: "approval validity", ok: true, detail: `an approved call stays usable for ${ttl ?? "2m"} (${ttl ? "policy approvals.ttl" : "the default"}; default 2m, max 30m), counted from the moment you approve — still bound to the exact call, spent once` });
  }
  if (input.policy.approvals?.handoff === true) {
    checks.push({ name: "approval hand-off", ok: true, detail: "ON (policy approvals.handoff): an approval you gave to another session of the same agent for the IDENTICAL call (tool, exact input, cwd) can be spent once in this one, inside the use window; each spend is an ApprovalConsumed receipt with a `handoff` field" });
  }
  // Sealed resume (sealed-resume.ts): on for Hermes by default — say what is stored, and whether the phone can run an approved call.
  try {
    const ogHome = dirname(input.ledgerPath);
    const setting = resumeSetting(ogHome);
    checks.push({ name: "sealed resume", ok: true, detail: `${resumeSettingLine(ogHome)}${setting === "off" ? "" : ` — the exact call of an ask is kept encrypted (AES-256-GCM, 0600, at most 2 h) under resume/, never in the ledger or a chat; an approval stays single-use and bound to that call. Phone button "Onayla ve çalıştır" (shell commands only): ${input.policy.approvals?.phoneRun === false ? "OFF (policy approvals.phoneRun: false)" : "on while the Telegram chat loop runs (approvals.phoneRun: false removes it)"}`}` });
  } catch { /* no home to look at: no line */ }
  // Standing approvals (standing.ts): how many grants are live right now, or that the feature is off.
  {
    let l: Ledger | null = null;
    try { l = existsSync(input.ledgerPath) ? new Ledger(input.ledgerPath) : null; } catch { l = null; /* an unreadable ledger is reported by its own checks */ }
    try {
      const d = standingDoctorLine(l, input.policy); checks.push({ name: "standing approvals", ok: d.ok, detail: d.detail });
      const b = blanketDoctorLine(l, input.policy); if (b) checks.push({ name: "blanket approval", ok: b.ok, detail: b.detail, fix: b.fix });
      const t = trustDoctorLine(l, input.policy); if (t) checks.push({ name: "trust-all (her şeye onay)", ok: t.ok, detail: t.detail, fix: t.fix });
    } catch { /* no grant list: no line */ } finally { l?.close(); }
  }
  // Two clocks, easily confused: `pending` runs from the moment the agent asks, `ttl` from the moment the operator approves.
  // A ttl longer than the pending window looks like "requests live 30 minutes" but they still expire after `pending` unanswered.
  const ttlMs = parseApprovalTtl(input.policy.approvals?.ttl);
  if (ttlMs !== null) {
    const pendingMs = approvalPendingMs(input.policy);
    if (pendingMs < ttlMs) {
      const shown = input.policy.approvals?.pending ?? "30m (the default)";
      checks.push({
        name: "approval pending shorter than ttl",
        ok: false,
        detail: `two separate clocks. REQUEST window = approvals.pending ${shown}: from the moment the agent asks, an unanswered request EXPIRES after ${shown}. USE window = approvals.ttl ${input.policy.approvals?.ttl}: it only starts once you approve, then the identical call passes that long. A ${input.policy.approvals?.ttl} ttl therefore does not keep requests open ${input.policy.approvals?.ttl}; it only matters after you answer`,
        fix: `set approvals.pending to at least ${input.policy.approvals?.ttl} in ~/.opengate/policy.json (max 60m) if requests should stay answerable that long`,
      });
    }
  }
  if (input.projectPolicy?.approvals) {
    checks.push({ name: "project policy approvals", ok: false, detail: "project policy declares approvals — ignored; only the home policy may lengthen how long an approval stays valid (ADR-005)" });
  }
}

/** The newest DistillRun that learned nothing and failed: "3 batch(es) failed — <reason>", or null. */
function lastDistillFailure(ledger: Ledger): string | null {
  try {
    const row = ledger.database.prepare("SELECT payload FROM events WHERE event_type = 'DistillRun' ORDER BY id DESC LIMIT 1").get() as { payload: string | null } | undefined;
    if (!row?.payload) return null;
    const p = JSON.parse(row.payload) as { accepted?: number; failed?: number; failureReason?: string };
    if (!p.failed || (p.accepted ?? 0) > 0) return null;
    return redact(`${p.failed} batch(es) failed — ${p.failureReason ?? "no reason recorded"}`).slice(0, 160);
  } catch {
    return null;
  }
}

export function doctor(input: DoctorInput): Check[] {
  const run = input.runner ?? defaultRunner;
  const checks: Check[] = [];
  const harnesses = input.harnesses ?? detectHarnesses(input.home);
  if (!harnesses.length) {
    // Say WHERE it looked. Running `init --settings <path>` in a container and
    // then `doctor` prints "wired 8 hooks" followed by "no supported harness",
    // which reads as a contradiction until you know the two are looking at
    // different files. A check that leaves the reader guessing is half a check.
    checks.push({
      name: "harness detected",
      ok: false,
      detail: `no supported harness found — looked for ${HARNESSES.map((x) => x.homeDir).join(" and ")}`,
      fix: "install Claude Code or Codex, or pass --settings <path> to wire a config elsewhere",
    });
  }
  for (const h of harnesses) {
    if (h.name === "hermes") checkHermes(h, input, checks);
    else if (h.name === "openclaw") checkOpenclaw(h, input, checks);
    else checkHarness(h, input, run, checks);
  }
  // A detected harness nobody wired is a problem only when NOTHING is wired.
  // Having Cursor installed is not a promise to gate it: on a machine where
  // another harness works, an unwired one is a choice, and a doctor that
  // calls a choice a problem teaches the operator to ignore "problem(s)".
  const unwired = checks.filter((c) => /^harness:[a-z-]+ config$/.test(c.name) && !c.ok && / does not exist$/.test(c.detail));
  const anyWired = checks.some((c) => /^harness:[a-z-]+ config$/.test(c.name) && c.ok);
  if (anyWired) {
    for (const c of unwired) {
      c.ok = true;
      c.detail = `detected, not wired — optional: ${c.fix ?? "opengate init --harness <name>"}`;
      delete c.fix;
    }
  }
  if (input.version) {
    const v = input.version;
    checks.push({
      name: "version",
      ok: true,
      detail: v.latest
        ? `${v.current} — ${v.latest} is available (run: opengate update)`
        : `${v.current}${v.off ? " (update notices are off)" : ""}`,
    });
  }
  if (input.syncAgent) {
    checks.push({
      name: "sync agent",
      ok: true,
      detail: input.syncAgent.running
        ? `running (pid ${input.syncAgent.pid}) — records land within seconds while no session runs`
        : "not running — devices sync at each turn's end and at session start; for live sync: opengate sync agent install",
    });
  }
  const scopeLine = input.scope ? scopeCheckLine(input.scope) : null;
  if (scopeLine) checks.push({ name: "engagement scope", ...scopeLine });
  if (input.debt) checks.push({ name: "degraded-mode audit debt", ok: false, detail: debtLine(input.debt)!, fix: "opengate debt review   (lists them; --ack in your own terminal acknowledges, receipted)" });
  if (input.repoPolicy) checks.push({ name: "repo policy pin", ...input.repoPolicy });
  if (input.halt) checks.push({ name: "halt", ok: false, detail: haltLine(input.halt)!, fix: "opengate resume   (in your own terminal; agents cannot)" });
  if (input.incident) checks.push({ name: "operating mode", ok: false, detail: input.incident, fix: "opengate mode normal   (in your own terminal; agents and the phone cannot)" });
  if (input.loopGuard) checks.push({ name: "loop guard", ok: true, detail: input.loopGuard });
  checkLedger(input, run, checks);
  checkBackup(input, checks);
  checkAnchorAge(input, checks);
  checkRemoteBackup(input, checks);
  checkProcesses(input, checks);
  checkTelegramEnv(input, checks);
  checkMcp(input, checks);
  checkOtherMcp(input, checks);
  checkRegisteredPaths(input, checks);
  checkMcpProxy(input, checks);
  checkAcpProxy(input, checks);
  checkPolicy(input, checks);
  checkFrozenDefaults(input, checks);
  checkSmtp(input, checks);
  checkApprovalChannels(input, checks);
  checkVault(input, checks);
  checkApproverScopes(input, checks);
  checkServeToken(input, checks);
  checkToolManifestPolicy(input, checks);
  checkSecretLockdown(input, checks);
  checkJudge(input, checks);
  checkRerank(input, checks);
  checkFactGrade(input, checks);
  checkSemantic(input, checks);
  return checks;
}

/**
 * The `opengate` arguments that fix a failing check by themselves, or null.
 *
 * Only what is safe to run unasked: re-wiring hooks and the MCP entry
 * (`init`, which replaces our own entries and never touches anyone else's) and
 * creating the ledger. Never the policy file, never a secret, never a paid
 * model call (distill), never an install of someone else's software — those
 * stay as the check's `fix` text, for a person to decide. Measured 27.09: the
 * first Windows install needed four rounds of "run this, send me the output";
 * every one of them was an `init` doctor could have run itself.
 */
export function autofixOf(check: Check): string[] | null {
  if (check.ok || !check.fix) return null;
  if (check.name === "ledger exists") return ["verify"]; // opening the ledger creates it
  if (/\bclaude mcp (add|remove)\b/.test(check.fix)) return ["init", "--harness", "claude-code"];
  const cmd = check.fix.split(/\s{2,}\(/)[0]!.trim(); // drop a trailing "  (why)" note
  const words = cmd.split(/\s+/);
  if (words[0] !== "opengate" || words[1] !== "init") return null;
  const args = words.slice(1);
  // Only the flags init takes for re-wiring; anything else is a person's call.
  for (let i = 1; i < args.length; i++) {
    if (!["--harness", "--mcp-proxy", "--acp"].includes(args[i]!) || !/^[a-z0-9._-]+$/i.test(args[i + 1] ?? "")) return null;
    i++;
  }
  return args;
}

/** The distinct fixes for everything failing, in first-seen order. */
export function fixPlan(checks: Check[]): string[][] {
  const seen = new Set<string>();
  const plan: string[][] = [];
  for (const c of checks) {
    const argv = autofixOf(c);
    if (!argv || seen.has(argv.join(" "))) continue;
    seen.add(argv.join(" "));
    plan.push(argv);
  }
  return plan;
}

/**
 * Failing checks that share one fix are one thing to do, so they render as one `!!` line (the first) followed by a `..`
 * line per further check — name and detail intact, nothing dropped — and the fix once. A check with no fix, or a fix of
 * its own, always keeps its own `!!`. `all` (doctor --all) turns the grouping off. The summary counts every failing
 * check either way, and `--json` is never grouped.
 */
export function renderDoctor(checks: Check[], opts: { all?: boolean } = {}): string {
  const out: string[] = [];
  const failed = checks.filter((c) => !c.ok);
  const line = (mark: string, c: Check): string => (c.name === "search index"
    ? `  ${mark} search index: ${c.detail}`
    : `  ${mark} ${c.name.padEnd(30)} ${c.detail}`);
  const followers = new Map<Check, Check[]>();
  const folded = new Set<Check>();
  if (!opts.all) {
    const lead = new Map<string, Check>();
    for (const c of failed) {
      if (!c.fix) continue;
      const first = lead.get(c.fix);
      if (!first) { lead.set(c.fix, c); continue; }
      followers.set(first, [...(followers.get(first) ?? []), c]);
      folded.add(c);
    }
  }
  for (const c of checks) {
    if (folded.has(c)) continue;
    out.push(line(c.ok ? "ok " : "!! ", c));
    for (const f of followers.get(c) ?? []) out.push(line(".. ", f));
    if (!c.ok && c.fix) out.push(`      fix: ${c.fix}${followers.has(c) ? `   (one fix for the ${followers.get(c)!.length + 1} lines above)` : ""}`);
  }
  out.push("");
  out.push(failed.length
    ? `${failed.length} problem(s). Installed is not the same as working; the checks above ran the binaries.`
    : "Everything checks out — and the hooks were executed, not just found.");
  return out.join("\n");
}

/** Hint for the opt-in secret-vector lockdown: never a failure — it is a choice, not a defect. */
function checkSecretLockdown(input: DoctorInput, checks: Check[]): void {
  const on = input.policy.secrets === "lockdown";
  checks.push({
    name: "secret lockdown",
    ok: true,
    detail: on
      ? "on — reading dotenv/MCP/cloud-credential/ssh-key files is denied through every file tool and shell reader"
      : "off (opt-in) — nothing stops an agent reading .env*, ~/.aws/credentials, ~/.netrc or ssh keys beyond the default asks; see README \"Secret lockdown\"",
    ...(on ? {} : { fix: "set \"secrets\": \"lockdown\" in ~/.opengate/policy.json (or export OPENGATE_SECRETS=lockdown)" }),
  });
}
