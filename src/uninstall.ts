/**
 * `opengate uninstall` — undo what `init` registered, leave the data.
 *
 * `init` writes into files that belong to other programs: hook entries in each harness's config, the MCP server
 * registration, the Hermes / OpenClaw plugin directory, the skill file, the guidance block in Codex's AGENTS.md, and the
 * `mcp-proxy` / `acp-proxy` rewrites. Until now the only way back was editing those by hand. This module finds every one
 * of them (`uninstallPlan`, a pure read) and removes exactly those (`applyUninstall`), nothing else:
 *
 *  - the DRY RUN is the default; nothing is written without `--apply`;
 *  - every file is copied (0600) into `<opengate home>/uninstall-<stamp>/` before it is changed;
 *  - only entries that are ours are removed (doctor's `isOurHook`); the operator's own hooks, servers and text stay;
 *  - a path that does not resolve inside the given home is never touched (COPILOT_HOME, a symlinked config): it is listed
 *    with the reason and left for a person;
 *  - the ledger, the policy, the vault and the backups stay where they are — the receipts outlive the wiring.
 *
 * What it cannot do is said, not skipped: a YAML/TOML/JSONC config it has no serialiser for, schedules and services in
 * the OS, the global npm package. Those are `manual` lines and the `kept` list.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { ACP_EDITORS, HARNESSES, type AcpEditor, type Harness } from "./adapters.ts";
import { hookCommandOf, isOurHook } from "./doctor.ts";
import { hermesConfigPathFor, hermesEnabledAt } from "./hermes-config.ts";

export type UninstallKind = "hooks" | "mcp-server" | "mcp-proxy" | "acp-proxy" | "plugin" | "skill" | "guidance";

export type UninstallStep = {
  /** The harness or editor the registration lives in. */
  target: string;
  kind: UninstallKind;
  /** The file (or, for a plugin, the directory) that would change. */
  path: string;
  /** How many entries of ours are in it. */
  count: number;
  /** One plain line: what would be undone. */
  what: string;
  /** What stays for a person after `--apply`, when there is something. */
  manual?: string;
  /** The entries by name, where they have one (MCP servers, proxied servers). */
  names?: string[];
  /** Set when `--apply` will not touch this step, with the reason; `manual` then says what to do by hand. */
  skip?: string;
};

export type UninstallPlan = { home: string; steps: UninstallStep[]; kept: string[] };

export type UninstallOptions = {
  /** The user's home directory the harness configs live under. Always explicit: this module never calls homedir(). */
  home: string;
  /** The opengate data directory (kept; backups of changed files go under it). */
  dataDir: string;
  /** Hook subcommands that identify an entry as ours (`WIRED_TAILS`). */
  tails: readonly string[];
  harnesses?: readonly Harness[];
  acpEditors?: readonly AcpEditor[];
};

export type UninstallDeps = {
  /**
   * Removes a user-scope MCP server through Claude Code's own CLI (`claude mcp remove --scope user <name>`), true on
   * success. `~/.claude.json` is Claude Code's live state file, rewritten by every running session, so it is never edited
   * here. Absent (tests, no `claude` on PATH): the step stays a manual line.
   */
  claudeMcpRemove?: (name: string) => boolean;
  now?: Date;
};

export type UninstallResult = { step: UninstallStep; status: "done" | "manual" | "skipped" | "failed"; detail: string; backup?: string };

const CODEX_GUIDANCE_START = "<!-- opengate:start";
const CODEX_GUIDANCE_END = "<!-- opengate:end -->";
/** MCP server names `init` and `model mcp` register. */
const OUR_MCP_NAMES = ["opengate", "opengate-models"] as const;

type HookHandler = { command?: unknown; args?: unknown; hooks?: unknown };

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const readJson = (path: string): unknown | undefined => { try { return JSON.parse(readFileSync(path, "utf8")) as unknown; } catch { return undefined; } };
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

/** Is `path` (as the filesystem resolves it, through its nearest existing ancestor) inside `home`? */
export function insideHome(path: string, home: string): boolean {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const resolved = join(real(at), path.slice(at.length));
  const root = real(home);
  return resolved === root || resolved.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Pure: `config` without the hook handlers that are ours. Both shapes are read — Claude Code / Codex / Gemini / Copilot /
 * Antigravity nest handlers under `hooks`, Cursor's entries are the handlers. An entry left with no handler is dropped,
 * an event left with no entry is dropped, an emptied `hooks` object is dropped; everything else is returned as it was.
 */
export function unwireHooks(config: unknown, ours: (command: string) => boolean): { config: unknown; removed: number } {
  if (!isObj(config) || !isObj(config.hooks)) return { config, removed: 0 };
  let removed = 0;
  const mine = (h: unknown): boolean => isObj(h) && typeof h.command === "string" && ours(hookCommandOf(h as { command?: string; args?: string[] }));
  const hooks: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(config.hooks)) {
    if (!Array.isArray(entries)) { hooks[event] = entries; continue; }
    const next: unknown[] = [];
    for (const e of entries as HookHandler[]) {
      if (mine(e)) { removed++; continue; }
      if (isObj(e) && Array.isArray(e.hooks)) {
        const keep = e.hooks.filter((h) => !mine(h));
        removed += e.hooks.length - keep.length;
        if (!keep.length && e.hooks.length) continue;
        next.push(keep.length === e.hooks.length ? e : { ...e, hooks: keep });
        continue;
      }
      next.push(e);
    }
    if (next.length) hooks[event] = next;
  }
  if (!removed) return { config, removed: 0 };
  const out: Record<string, unknown> = { ...config };
  if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  return { config: out, removed };
}

const serverCommand = (e: unknown): string => (isObj(e) && typeof e.command === "string" ? hookCommandOf(e as { command?: string; args?: string[] }) : "");
const MCP_TAILS = ["mcp", "mcp-models", "mcp-proxy", "acp-proxy"] as const;

/** Pure: our own MCP servers under `mcpServers` (by name AND by command), removed. */
export function unwireMcpServers(config: unknown): { config: unknown; removed: string[] } {
  if (!isObj(config) || !isObj(config.mcpServers)) return { config, removed: [] };
  const servers = { ...config.mcpServers };
  const removed: string[] = [];
  for (const name of OUR_MCP_NAMES) {
    if (name in servers && isOurHook(serverCommand(servers[name]), MCP_TAILS)) { delete servers[name]; removed.push(name); }
  }
  return removed.length ? { config: { ...config, mcpServers: servers }, removed } : { config, removed };
}

/**
 * Pure: every entry `init --mcp-proxy` / `init --acp` rewrote, put back from `opengate_backup`. `key` is `mcpServers` or
 * `agent_servers`. A backup whose live entry no longer routes through us is left alone (the operator changed it since).
 */
export function unwireProxies(config: unknown, key: "mcpServers" | "agent_servers"): { config: unknown; restored: string[] } {
  if (!isObj(config) || !isObj(config.opengate_backup)) return { config, restored: [] };
  const live = isObj(config[key]) ? { ...config[key] } : {};
  const backup = { ...config.opengate_backup };
  const restored: string[] = [];
  for (const [name, original] of Object.entries(backup)) {
    if (!(name in live) || !isOurHook(serverCommand(live[name]), MCP_TAILS)) continue;
    live[name] = original;
    delete backup[name];
    restored.push(name);
  }
  if (!restored.length) return { config, restored };
  const out: Record<string, unknown> = { ...config, [key]: live };
  if (Object.keys(backup).length) out.opengate_backup = backup; else delete out.opengate_backup;
  return { config: out, restored };
}

/** Pure: Codex's AGENTS.md without the one marked block `init --harness codex` manages; text around it untouched. */
export function withoutCodexGuidance(text: string): string | null {
  const start = text.indexOf(CODEX_GUIDANCE_START);
  const end = text.indexOf(CODEX_GUIDANCE_END);
  if (start < 0 || end <= start) return null;
  const before = text.slice(0, start).replace(/\s+$/, "");
  const after = text.slice(end + CODEX_GUIDANCE_END.length).replace(/^\s+/, "");
  return before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after;
}

const pluginFiles = (h: Harness, home: string): string[] => {
  const mod = h.configPath(home);
  const dir = dirname(mod);
  return [mod, join(dir, h.name === "hermes" ? "plugin.yaml" : "package.json")].filter((f) => existsSync(f));
};

/** Everything `init` registered under `home`, read-only. The same list `--apply` acts on. */
export function uninstallPlan(o: UninstallOptions): UninstallPlan {
  const steps: UninstallStep[] = [];
  const outside = (path: string): Pick<UninstallStep, "skip" | "manual"> | null =>
    insideHome(path, o.home) ? null : { skip: `resolves outside ${o.home}`, manual: `remove the Golden Gate entries from ${path} by hand` };
  const ours = (tails: readonly string[]) => (command: string): boolean => isOurHook(command, tails);
  for (const h of o.harnesses ?? HARNESSES) {
    const path = h.configPath(o.home);
    if (h.name === "hermes" || h.name === "openclaw") {
      const files = pluginFiles(h, o.home);
      if (files.length) {
        const dir = dirname(path);
        const enabled = h.name === "hermes" && hermesEnabledAt(hermesConfigPathFor(path, o.home));
        steps.push({
          target: h.name, kind: "plugin", path: dir, count: files.length,
          what: `remove the generated plugin (${files.map((f) => basename(f)).join(", ")}) from ${dir}`,
          ...(enabled ? { manual: `remove \`opengate\` from plugins.enabled in ${hermesConfigPathFor(path, o.home)} (a YAML file this tool does not rewrite), then restart Hermes` }
            : h.name === "openclaw" ? { manual: `remove ${dir} from plugins.load.paths in OpenClaw's config` } : {}),
          ...(outside(dir) ?? {}),
        });
      }
    } else if (existsSync(path)) {
      const config = readJson(path);
      if (config === undefined) {
        if (/opengate|open-gate/i.test((() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })())) {
          steps.push({ target: h.name, kind: "hooks", path, count: 0, what: `${path} mentions Golden Gate but is not valid JSON`, skip: "not valid JSON — rewriting it could lose your settings", manual: `remove the Golden Gate hook entries from ${path} by hand` });
        }
      } else {
        const { removed } = unwireHooks(config, ours([...(h.wiredTails ?? o.tails), "permission"]));
        if (removed) steps.push({ target: h.name, kind: "hooks", path, count: removed, what: `remove ${removed} hook entr${removed === 1 ? "y" : "ies"} from ${path}`, ...(outside(path) ?? {}) });
      }
    }
    const mcpPath = h.mcpConfigPath?.(o.home);
    if (mcpPath && existsSync(mcpPath)) {
      const config = readJson(mcpPath);
      if (config !== undefined) {
        const { restored } = unwireProxies(config, "mcpServers");
        if (restored.length) steps.push({ target: h.name, kind: "mcp-proxy", path: mcpPath, count: restored.length, names: restored, what: `route ${restored.join(", ")} directly again in ${mcpPath} (the original entr${restored.length === 1 ? "y" : "ies"} from opengate_backup)`, ...(outside(mcpPath) ?? {}) });
        const { removed } = unwireMcpServers(config);
        if (removed.length) {
          steps.push({
            target: h.name, kind: "mcp-server", path: mcpPath, count: removed.length, names: removed,
            what: `unregister the MCP server${removed.length === 1 ? "" : "s"} ${removed.join(", ")} from ${mcpPath}`,
            ...(h.name === "claude-code" ? { manual: removed.map((n) => `claude mcp remove --scope user ${n}`).join(" && ") } : {}),
            ...(outside(mcpPath) ?? {}),
          });
        }
      }
    }
    if (h.name === "claude-code") {
      const skill = join(o.home, ".claude", "skills", "opengate", "SKILL.md");
      if (existsSync(skill)) steps.push({ target: h.name, kind: "skill", path: skill, count: 1, what: `remove the skill file ${skill}`, ...(outside(skill) ?? {}) });
    }
    if (h.name === "codex") {
      const agents = join(o.home, ".codex", "AGENTS.md");
      let text: string | null = null;
      try { text = readFileSync(agents, "utf8"); } catch { /* none */ }
      if (text !== null && withoutCodexGuidance(text) !== null) steps.push({ target: h.name, kind: "guidance", path: agents, count: 1, what: `remove the marked Golden Gate block from ${agents} (your own text around it stays)`, ...(outside(agents) ?? {}) });
    }
  }
  for (const e of o.acpEditors ?? ACP_EDITORS) {
    if (e.manualStep) continue;
    const path = e.configPath(o.home);
    if (!path || !existsSync(path)) continue;
    const config = readJson(path);
    if (config === undefined) {
      if (/opengate_backup/.test((() => { try { return readFileSync(path, "utf8"); } catch { return ""; } })())) {
        steps.push({ target: e.name, kind: "acp-proxy", path, count: 0, what: `${path} carries an opengate_backup but is not plain JSON (comments?)`, skip: "not plain JSON — rewriting it could lose your settings", manual: `put the agent_servers entries back from opengate_backup in ${path} by hand` });
      }
      continue;
    }
    const { restored } = unwireProxies(config, "agent_servers");
    if (restored.length) steps.push({ target: e.name, kind: "acp-proxy", path, count: restored.length, names: restored, what: `start ${restored.join(", ")} directly again in ${path} (the original entr${restored.length === 1 ? "y" : "ies"} from opengate_backup)`, ...(outside(path) ?? {}) });
  }
  const kept = [
    `${o.dataDir} — the ledger, policy, vault, backups and every receipt (delete it yourself if you mean to; nothing here does)`,
    "OS timers and services you installed: opengate schedule list / remove, opengate telegram service remove, opengate sync agent remove, opengate gated stop",
    "skills promoted to agents (opengate skills retire <name>) and working-rules blocks in projects (opengate rules remove, per project)",
    "project-level registrations (.mcp.json, .claude/settings.json inside a repository) — this looks at your home only",
    "the package itself: npm rm -g @sudoemru/open-gate",
  ];
  return { home: o.home, steps, kept };
}

const stampOf = (d: Date): string => d.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

/**
 * Carries the plan out. Each step re-reads its file and recomputes the change (the plan may be seconds old), copies the
 * file into the backup directory, then writes. One failing step does not stop the others; nothing is retried.
 */
export function applyUninstall(o: UninstallOptions, deps: UninstallDeps = {}): { results: UninstallResult[]; backupDir: string | null } {
  const plan = uninstallPlan(o);
  const results: UninstallResult[] = [];
  const backupDir = join(o.dataDir, `uninstall-${stampOf(deps.now ?? new Date())}`);
  let made = false;
  const backup = (file: string): string => {
    if (!made) { mkdirSync(backupDir, { recursive: true, mode: 0o700 }); chmodSync(backupDir, 0o700); made = true; }
    const rel = file.startsWith(real(o.home)) ? file.slice(real(o.home).length) : file.startsWith(o.home) ? file.slice(o.home.length) : file;
    const to = join(backupDir, rel.split(/[\\/]+/).filter(Boolean).join("__"));
    copyFileSync(file, to);
    chmodSync(to, 0o600);
    return to;
  };
  const writeJson = (path: string, config: unknown): void => writeFileSync(path, JSON.stringify(config, null, 2) + "\n", { mode: statSync(path).mode & 0o777 });
  for (const step of plan.steps) {
    if (step.skip) { results.push({ step, status: "skipped", detail: `${step.skip}${step.manual ? ` — ${step.manual}` : ""}` }); continue; }
    // Checked again at the moment of writing: a path swapped for a symlink since the plan was made is not followed out of the home.
    if (!insideHome(step.path, o.home)) { results.push({ step, status: "skipped", detail: `resolves outside ${o.home}` }); continue; }
    try {
      if (step.kind === "hooks") {
        const h = (o.harnesses ?? HARNESSES).find((x) => x.name === step.target)!;
        const tails = [...(h.wiredTails ?? o.tails), "permission"];
        const { config, removed } = unwireHooks(readJson(step.path), (c) => isOurHook(c, tails));
        if (!removed) { results.push({ step, status: "skipped", detail: "nothing of ours left in it" }); continue; }
        const b = backup(step.path);
        writeJson(step.path, config);
        results.push({ step, status: "done", detail: `removed ${removed} hook entr${removed === 1 ? "y" : "ies"}`, backup: b });
      } else if (step.kind === "mcp-proxy" || step.kind === "acp-proxy") {
        const { config, restored } = unwireProxies(readJson(step.path), step.kind === "mcp-proxy" ? "mcpServers" : "agent_servers");
        if (!restored.length) { results.push({ step, status: "skipped", detail: "nothing of ours left in it" }); continue; }
        const b = backup(step.path);
        writeJson(step.path, config);
        results.push({ step, status: "done", detail: `restored ${restored.join(", ")}`, backup: b });
      } else if (step.kind === "mcp-server") {
        if (step.target === "claude-code") {
          // Claude Code's own state file: only through its CLI.
          const names = step.names ?? [];
          if (!deps.claudeMcpRemove) { results.push({ step, status: "manual", detail: step.manual ?? "claude mcp remove --scope user opengate" }); continue; }
          const failed = names.filter((n) => !deps.claudeMcpRemove!(n));
          results.push(failed.length ? { step, status: "failed", detail: `claude mcp remove did not succeed for ${failed.join(", ")} — run: ${failed.map((n) => `claude mcp remove --scope user ${n}`).join(" && ")}` } : { step, status: "done", detail: `unregistered ${names.join(", ")} through the claude CLI` });
          continue;
        }
        const { config, removed } = unwireMcpServers(readJson(step.path));
        if (!removed.length) { results.push({ step, status: "skipped", detail: "nothing of ours left in it" }); continue; }
        const b = backup(step.path);
        writeJson(step.path, config);
        results.push({ step, status: "done", detail: `unregistered ${removed.join(", ")}`, backup: b });
      } else if (step.kind === "plugin") {
        const h = (o.harnesses ?? HARNESSES).find((x) => x.name === step.target)!;
        const files = pluginFiles(h, o.home);
        const backups = files.map((f) => backup(f));
        for (const f of files) rmSync(f);
        results.push({ step, status: step.manual ? "manual" : "done", detail: `removed ${files.length} generated file(s)${step.manual ? ` — still yours: ${step.manual}` : ""}`, backup: backups[0] });
      } else if (step.kind === "skill") {
        const b = backup(step.path);
        rmSync(step.path);
        results.push({ step, status: "done", detail: "removed", backup: b });
      } else {
        const text = readFileSync(step.path, "utf8");
        const next = withoutCodexGuidance(text);
        if (next === null) { results.push({ step, status: "skipped", detail: "the block is gone already" }); continue; }
        const b = backup(step.path);
        writeFileSync(step.path, next);
        results.push({ step, status: "done", detail: "removed the marked block", backup: b });
      }
    } catch (err) {
      results.push({ step, status: "failed", detail: err instanceof Error ? err.message : String(err) });
    }
  }
  return { results, backupDir: made ? backupDir : null };
}

/** The home folded to `~` so a pasted plan does not carry the account name. */
const fold = (text: string, home: string): string => (home && home !== "/" ? text.split(home).join("~") : text);

export function renderUninstallPlan(plan: UninstallPlan): string {
  const out: string[] = [];
  if (!plan.steps.length) {
    out.push(`Nothing registered under ${fold(plan.home, plan.home)}: no hook, MCP server, plugin, skill or proxy entry of Golden Gate was found.`);
  } else {
    out.push(`Dry run — nothing was changed. \`opengate uninstall --apply\` would undo ${plan.steps.length} registration(s):`, "");
    for (const s of plan.steps) {
      out.push(`  ${s.skip ? "skip  " : "undo  "}${`${s.target} ${s.kind}`.padEnd(26)} ${fold(s.what, plan.home)}`);
      if (s.skip) out.push(`        not touched: ${fold(s.skip, plan.home)}`);
      if (s.manual) out.push(`        ${s.skip ? "by hand" : "then, by hand"}: ${fold(s.manual, plan.home)}`);
    }
    out.push("", "Each changed file is copied first (0600) into an uninstall-<time>/ directory under the data directory.");
  }
  out.push("", "Left in place, on purpose:");
  for (const k of plan.kept) out.push(`  - ${fold(k, plan.home)}`);
  return out.join("\n");
}

export function renderUninstallResults(r: { results: UninstallResult[]; backupDir: string | null }, home: string): string {
  const out: string[] = [];
  for (const x of r.results) out.push(`  ${x.status.padEnd(8)}${`${x.step.target} ${x.step.kind}`.padEnd(26)} ${fold(x.detail, home)}`);
  const by = (s: UninstallResult["status"]): number => r.results.filter((x) => x.status === s).length;
  out.push("", `${by("done")} undone, ${by("manual")} left for you, ${by("skipped")} skipped, ${by("failed")} failed.${r.backupDir ? ` Originals: ${fold(r.backupDir, home)}` : ""}`);
  if (by("done") + by("manual")) out.push("Restart open agent sessions: a running session keeps the hooks it started with.");
  return out.join("\n");
}
