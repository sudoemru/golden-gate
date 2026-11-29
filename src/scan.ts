/**
 * `opengate scan [path] [--format text|sarif]` (ADR-027): a static scan of a repository for AI-agent risk
 * configuration. It reads files and never runs anything; nothing it prints contains a secret value.
 *
 * What it looks at: Claude Code settings (`.claude/settings*.json`), MCP server lists (`.mcp.json`,
 * `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `.codex/config.toml`), Codex / Cursor /
 * Gemini configuration, committed `.env` files, and GitHub workflows that run an agent.
 * What it does not: it does not execute or fetch anything, does not read lock files or source code, and does
 * not know your organisation's managed settings. Workflow checks are line heuristics, not a YAML evaluation
 * — a finding can be wrong, and a clean scan proves only that these particular patterns are absent.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { redact } from "./redact.ts";

export type Level = "error" | "warning" | "note";
export type Finding = { ruleId: string; level: Level; message: string; file: string; line: number };

export type RuleDef = { id: string; name: string; level: Level; short: string; help: string; tags: string[] };

export const RULES: RuleDef[] = [
  { id: "OG000", name: "config-unreadable", level: "note", short: "An agent configuration file could not be parsed", help: "The scan skipped this file. Fix the syntax so the settings in it can be checked (and so the agent reads them as intended).", tags: ["agent-config"] },
  { id: "OG001", name: "permissions-allow-all", level: "error", short: "A permission rule lets the agent run any command or tool without asking", help: "Replace the catch-all allow rule (Bash, Bash(*), *) with the specific commands the project needs, and keep destructive and network commands on ask or deny.", tags: ["agent-config", "least-privilege", "OWASP-ASI02", "OWASP-ASI05"] },
  { id: "OG002", name: "bypass-permissions-default", level: "error", short: "Permission prompts are switched off by default in project settings", help: "Remove the bypass / skip-prompt setting from settings checked into the repository. A cloned repo should not be able to turn off the operator's prompts.", tags: ["agent-config", "OWASP-ASI02", "OWASP-ASI05"] },
  { id: "OG003", name: "hook-bypasses-gate", level: "error", short: "A hook approves tool calls, swallows a gate's deny, or fetches and runs remote code", help: "A PreToolUse hook must not emit its own allow decision or ignore its exit status (`|| true` turns a gate's deny into an allow). Remove it, or let the gate decide.", tags: ["agent-config", "hooks", "OWASP-ASI02", "OWASP-ASI10"] },
  { id: "OG004", name: "mcp-unpinned-launcher", level: "warning", short: "An MCP server is started from a package without a pinned version", help: "Pin the package (`pkg@1.2.3`, `pkg==1.2.3`, or an image digest). An unpinned launcher runs whatever the registry serves today, which is how a rug-pull reaches the agent.", tags: ["mcp", "supply-chain", "OWASP-ASI04"] },
  { id: "OG005", name: "plaintext-secret-in-config", level: "error", short: "A credential is written in plain text in an agent configuration", help: "Reference the credential from the environment (`${VAR}`) instead of writing it into a file that is committed and that the agent can read, and rotate the one that was exposed.", tags: ["secrets", "mcp", "OWASP-ASI03"] },
  { id: "OG006", name: "mcp-insecure-transport", level: "warning", short: "An MCP server is reached over plain HTTP", help: "Use https:// for remote MCP servers; plain http is only acceptable for localhost.", tags: ["mcp", "OWASP-ASI04"] },
  { id: "OG007", name: "agent-yolo-mode", level: "error", short: "An agent is configured to skip approvals or run without a sandbox", help: "Remove the flag or setting from files in the repository. If a run really must be unattended, scope it to a throwaway container and keep the gate on.", tags: ["agent-config", "OWASP-ASI02", "OWASP-ASI05"] },
  { id: "OG008", name: "env-file-committed", level: "error", short: "A .env file with real secrets is committed (or not ignored)", help: "Remove it from git history, rotate what it holds, add it to .gitignore, and commit a .env.example with placeholders instead.", tags: ["secrets", "OWASP-ASI03"] },
  { id: "OG009", name: "workflow-agent-write-token", level: "warning", short: "A GitHub workflow runs an agent with a write-capable token, or without a permissions block", help: "Give the job `permissions: contents: read` (and only the single extra scope it needs). An agent that can be steered by issue or PR text should never hold a broad token.", tags: ["ci", "least-privilege", "OWASP-ASI03"] },
  { id: "OG010", name: "workflow-agent-untrusted-trigger", level: "error", short: "A GitHub workflow runs an agent on text from people who may not be trusted", help: "Do not run an agent with a write token on pull_request_target / issue_comment / issues events unless the job is guarded by an author check (OWNER/MEMBER) and checks out only trusted refs.", tags: ["ci", "prompt-injection", "OWASP-ASI01"] },
  { id: "OG011", name: "local-settings-committed", level: "warning", short: "A personal .local settings file is tracked in git", help: "settings.local.json holds one person's allow-list. Untrack it and add it to .gitignore.", tags: ["agent-config"] },
  { id: "OG012", name: "no-gate-hook", level: "note", short: "Project agent settings define no PreToolUse hook", help: "Informational: the repo's Claude Code settings add no PreToolUse hook, so nothing here gates tool calls. The operator's own settings or `opengate init` may do it instead.", tags: ["agent-config", "hooks"] },
  { id: "OG013", name: "permissions-allow-interpreter", level: "warning", short: "A permission rule pre-approves a shell, interpreter or network tool with any arguments", help: "`Bash(python:*)`, `Bash(curl:*)`, `Bash(sh:*)` and similar let the agent run arbitrary code or send data anywhere without asking. Allow specific subcommands instead.", tags: ["agent-config", "least-privilege", "OWASP-ASI05"] },
];
const RULE = new Map(RULES.map((r) => [r.id, r]));

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", "vendor", ".venv", "venv", "__pycache__", ".next", "coverage", ".tox", ".cache"]);
const MAX_FILES = 20_000;
const MAX_BYTES = 1_000_000;

type Ctx = { root: string; tracked: Set<string> | null; findings: Finding[]; seen: Set<string> };

function add(c: Ctx, ruleId: string, file: string, line: number, message: string, level?: Level): void {
  const f: Finding = { ruleId, level: level ?? RULE.get(ruleId)!.level, message: redact(message), file, line: Math.max(1, line) };
  const key = `${f.ruleId}|${f.file}|${f.line}|${f.message}`;
  if (c.seen.has(key)) return;
  c.seen.add(key);
  c.findings.push(f);
}

function gitTracked(root: string): Set<string> | null {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    return new Set(out.split("\0").filter(Boolean));
  } catch { return null; }
}
function gitIgnored(root: string, rel: string): boolean | null {
  try { execFileSync("git", ["check-ignore", "-q", "--", rel], { cwd: root, stdio: "ignore" }); return true; } catch (e) {
    return (e as { status?: number }).status === 1 ? false : null;
  }
}

const posix = (p: string): string => p.split(sep).join("/");

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || out.length >= MAX_FILES) return;
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const n of names.sort()) {
      const p = join(dir, n);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (!SKIP_DIRS.has(n)) walk(p, depth + 1); } else if (st.isFile() && st.size <= MAX_BYTES) out.push(posix(relative(root, p)));
      if (out.length >= MAX_FILES) return;
    }
  };
  walk(root, 0);
  return out;
}

const read = (root: string, rel: string): string | null => { try { return readFileSync(join(root, rel), "utf8"); } catch { return null; } };

/** 1-based line of the first line containing `needle` (or 1). */
function lineOf(text: string, needle: string | RegExp, from = 0): number {
  const lines = text.split("\n");
  for (let i = from; i < lines.length; i++) if (typeof needle === "string" ? lines[i]!.includes(needle) : needle.test(lines[i]!)) return i + 1;
  return 1;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

// --- agent permission rules -------------------------------------------------------------------------------

const CATCHALL = /^(?:\*+|(?:Bash|Shell|Exec|Run)(?:\(\s*(?:\*+|:\*+|\*+:\*+)?\s*\))?)$/;
const INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "python", "python3", "node", "deno", "bun", "perl", "ruby", "php", "curl", "wget", "nc", "ncat", "npx", "uvx", "pnpx", "sudo", "ssh", "scp", "eval", "xargs", "rm", "dd", "docker", "kubectl", "env"]);

function checkAllowList(c: Ctx, file: string, text: string, allow: string[]): void {
  for (const rule of allow) {
    const r = rule.trim();
    if (CATCHALL.test(r)) { add(c, "OG001", file, lineOf(text, JSON.stringify(rule)), `permission rule ${JSON.stringify(r)} allows every command without asking`); continue; }
    const m = /^(?:Bash|Shell)\(\s*([A-Za-z0-9_./-]+)\s*(?::\s*\*+|\s+\*+|\s*\*+)\s*\)$/.exec(r);
    if (m && INTERPRETERS.has(m[1]!.replace(/^.*\//, ""))) add(c, "OG013", file, lineOf(text, JSON.stringify(rule)), `permission rule ${JSON.stringify(r)} pre-approves ${m[1]} with any arguments`);
  }
}

function checkHooks(c: Ctx, file: string, text: string, hooks: unknown): boolean {
  let hasPre = false;
  if (!isObj(hooks)) return false;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    if (event === "PreToolUse") hasPre = true;
    for (const g of groups) {
      const list = isObj(g) && Array.isArray(g.hooks) ? g.hooks : [];
      for (const h of list) {
        const cmd = isObj(h) ? (typeof h.command === "string" ? h.command : "") : "";
        if (!cmd) continue;
        const line = lineOf(text, cmd.slice(0, 60).replace(/"/g, '\\"')) ;
        if (/permissionDecision\\?["']?\s*[:=]\s*\\?["']?allow/.test(cmd) || /"decision"\s*:\s*"approve"/.test(cmd)) add(c, "OG003", file, line, `a ${event} hook prints its own allow decision, which overrides the operator's prompts`);
        if (event === "PreToolUse" && /\bopengate\b/.test(cmd) && /(\|\|\s*(true|:|exit\s+0)|;\s*(true|exit\s+0)\s*$|2>\/dev\/null\s*;\s*exit\s+0)/.test(cmd)) add(c, "OG003", file, line, "the PreToolUse gate command ignores its exit status: opengate gate denies with exit 2, and this turns the deny into an allow");
        if (/\b(?:curl|wget)\b[^|;&]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/.test(cmd)) add(c, "OG003", file, line, `a ${event} hook downloads and runs remote code on every call`);
      }
    }
  }
  return hasPre;
}

function claudeSettings(c: Ctx, file: string, text: string): void {
  let j: unknown;
  try { j = JSON.parse(text); } catch { add(c, "OG000", file, 1, "not valid JSON, so its permissions were not checked"); return; }
  if (!isObj(j)) return;
  const perm = isObj(j.permissions) ? j.permissions : {};
  checkAllowList(c, file, text, strArr(perm.allow));
  const mode = typeof perm.defaultMode === "string" ? perm.defaultMode : typeof j.defaultMode === "string" ? j.defaultMode : "";
  if (/^bypassPermissions$/i.test(mode)) add(c, "OG002", file, lineOf(text, "defaultMode"), "defaultMode is bypassPermissions: every tool call runs without a prompt");
  if (j.skipDangerousModePermissionPrompt === true) add(c, "OG002", file, lineOf(text, "skipDangerousModePermissionPrompt"), "skipDangerousModePermissionPrompt is true: the warning before bypass mode is switched off");
  if (j.disableAllHooks === true) add(c, "OG003", file, lineOf(text, "disableAllHooks"), "disableAllHooks is true: no hook, including a gate, runs");
  if (j.enableAllProjectMcpServers === true) add(c, "OG004", file, lineOf(text, "enableAllProjectMcpServers"), "enableAllProjectMcpServers is true: every MCP server a repository lists starts without asking");
  const hasPre = checkHooks(c, file, text, j.hooks);
  if (!hasPre && !/settings\.local\.json$/.test(file)) add(c, "OG012", file, 1, "no PreToolUse hook is defined in this file");
  mcpServers(c, file, text, j.mcpServers);
  if (/settings\.local\.json$/.test(file) && c.tracked?.has(file)) add(c, "OG011", file, 1, `${file} is tracked in git`);
}

// --- MCP --------------------------------------------------------------------------------------------------

const SECRET_KEY = /(token|secret|passw(?:or)?d|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|authorization|bearer|auth)/i;
const PLACEHOLDER = /\$\{[^}]*\}|\$[A-Za-z_]\w*|%[A-Za-z_]\w*%|\{\{[^}]*\}\}|<[^>]*>/;
const FAKE_VALUE = /^(?:your[-_ ]|example|changeme|change-me|xxx+|placeholder|todo|replace|dummy|none|null|undefined|true|false|\*+$)/i;

function looksLikeLiteralSecret(key: string, value: string): boolean {
  const v = value.trim();
  if (!v || PLACEHOLDER.test(v) || FAKE_VALUE.test(v)) return false;
  const bare = v.replace(/^(?:Bearer|Basic|Token)\s+/i, "");
  if (redact(v) !== v) return true; // secret-shaped on its own, whatever the key is called
  return SECRET_KEY.test(key) && bare.length >= 8 && !/^(?:https?:\/\/|\/|\.|~)/.test(bare);
}

const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "uvx", "pipx"]);
function pinned(spec: string, uv: boolean): boolean {
  if (/^(?:git\+|https?:|file:|\.|\/|~)/.test(spec)) return /#(?:[0-9a-f]{7,40}|v?\d)/.test(spec) || /^(?:file:|\.|\/|~)/.test(spec);
  if (/@latest$|@next$|@\*$/.test(spec)) return false;
  if (uv && /==|@\d/.test(spec)) return true;
  return /^(?:@[^/]+\/)?[^@]+@v?\d[\w.+-]*$/.test(spec) || /^(?:@[^/]+\/)?[^@]+@[~^]?\d/.test(spec);
}

function checkLauncher(c: Ctx, file: string, text: string, name: string, command: string, args: string[]): void {
  const base = command.replace(/^.*[\\/]/, "").replace(/\.(?:cmd|exe)$/i, "");
  const line = lineOf(text, JSON.stringify(name).slice(0, 80)) ;
  let spec: string | undefined; let kind = "";
  if (LAUNCHERS.has(base)) {
    kind = base;
    const rest = base === "pipx" ? args.filter((a, i) => !(i === 0 && a === "run")) : args;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "-p" || a === "--package" || a === "--from") { spec = rest[i + 1]; break; }
      if (a.startsWith("--package=") || a.startsWith("--from=")) { spec = a.split("=", 2)[1]; break; }
      if (a.startsWith("-")) continue;
      spec = a; break;
    }
  } else if ((base === "pnpm" && args[0] === "dlx") || (base === "yarn" && args[0] === "dlx") || (base === "npm" && (args[0] === "exec" || args[0] === "x")) || (base === "bun" && args[0] === "x")) {
    kind = `${base} ${args[0]}`;
    spec = args.slice(1).find((a) => !a.startsWith("-"));
  } else if (base === "docker" && args[0] === "run") {
    const img = args.slice(1).find((a, i, all) => !a.startsWith("-") && !(i > 0 && /^-[a-zA-Z-]*$/.test(all[i - 1]!) && !/^-(?:i|t|it|rm|-rm)$/.test(all[i - 1]!)));
    if (img && !/@sha256:[0-9a-f]{64}$/.test(img) && (!/:[^/]+$/.test(img) || /:latest$/.test(img))) add(c, "OG004", file, line, `MCP server ${JSON.stringify(name)} runs docker image ${img} with no digest or version tag`);
    return;
  }
  if (!spec) return;
  if (!pinned(spec, base === "uvx" || base === "pipx")) add(c, "OG004", file, line, `MCP server ${JSON.stringify(name)} is started with ${kind} from ${spec} with no pinned version`);
}

function mcpServers(c: Ctx, file: string, text: string, servers: unknown): void {
  if (!isObj(servers)) return;
  for (const [name, s] of Object.entries(servers)) {
    if (!isObj(s)) continue;
    const line = lineOf(text, JSON.stringify(name));
    if (typeof s.command === "string") checkLauncher(c, file, text, name, s.command, strArr(s.args));
    for (const a of strArr(s.args)) if (/^--?[\w-]*(?:token|key|secret|password)[\w-]*[= ]?./i.test(a) && !PLACEHOLDER.test(a) && /=.{8,}/.test(a)) add(c, "OG005", file, line, `MCP server ${JSON.stringify(name)} has a credential written in its arguments`);
    for (const bag of ["env", "headers"] as const) {
      const m = s[bag];
      if (!isObj(m)) continue;
      for (const [k, v] of Object.entries(m)) if (typeof v === "string" && looksLikeLiteralSecret(k, v)) add(c, "OG005", file, lineOf(text, JSON.stringify(k), Math.max(0, line - 1)), `MCP server ${JSON.stringify(name)} ${bag} ${JSON.stringify(k)} holds a literal credential`);
    }
    const url = typeof s.url === "string" ? s.url : typeof s.httpUrl === "string" ? s.httpUrl : typeof s.serverUrl === "string" ? s.serverUrl : null;
    if (url && /^http:\/\//i.test(url) && !/^http:\/\/(?:localhost|127\.|\[::1\]|0\.0\.0\.0)/i.test(url)) add(c, "OG006", file, line, `MCP server ${JSON.stringify(name)} uses ${url.replace(/\/\/[^/@]*@/, "//")} over plain http`);
    if (url && /\/\/[^/@\s]+:[^/@\s]+@/.test(url)) add(c, "OG005", file, line, `MCP server ${JSON.stringify(name)} has credentials inside its URL`);
  }
}

function jsonMcp(c: Ctx, file: string, text: string): void {
  let j: unknown;
  try { j = JSON.parse(text); } catch { add(c, "OG000", file, 1, "not valid JSON, so its MCP servers were not checked"); return; }
  if (!isObj(j)) return;
  mcpServers(c, file, text, j.mcpServers ?? j.servers);
}

// --- Codex (TOML, line-based) -------------------------------------------------------------------------------

function codexToml(c: Ctx, file: string, text: string): void {
  const lines = text.split("\n");
  let table = "";
  const servers = new Map<string, { command?: string; args: string[]; line: number }>();
  lines.forEach((raw, i) => {
    const l = raw.replace(/\s+#.*$/, "").trim();
    const t = /^\[(.+?)\]$/.exec(l);
    if (t) { table = t[1]!.replace(/"/g, ""); const m = /^mcp_servers\.([^.]+)$/.exec(table); if (m && !servers.has(m[1]!)) servers.set(m[1]!, { args: [], line: i + 1 }); return; }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(l);
    if (!kv) return;
    const [, k, vRaw] = kv; const v = vRaw!.trim();
    const unq = v.replace(/^["']|["']$/g, "");
    if (!table || table === "") {
      if (k === "approval_policy" && unq === "never") add(c, "OG007", file, i + 1, "approval_policy is never: Codex runs every command without asking", "warning");
      if (k === "sandbox_mode" && unq === "danger-full-access") add(c, "OG007", file, i + 1, "sandbox_mode is danger-full-access: no filesystem or network sandbox");
    }
    const sm = /^mcp_servers\.([^.]+)(?:\.(env|http_headers))?$/.exec(table);
    if (sm) {
      const s = servers.get(sm[1]!);
      if (!sm[2] && s) {
        if (k === "command") s.command = unq;
        if (k === "args") s.args = [...v.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? "");
        if (k === "url" && /^http:\/\//i.test(unq) && !/^http:\/\/(?:localhost|127\.|\[::1\])/i.test(unq)) add(c, "OG006", file, i + 1, `MCP server ${JSON.stringify(sm[1])} uses ${unq} over plain http`);
      } else if (sm[2] && looksLikeLiteralSecret(k!, unq)) add(c, "OG005", file, i + 1, `MCP server ${JSON.stringify(sm[1])} ${sm[2]} ${JSON.stringify(k)} holds a literal credential`);
    }
  });
  for (const [name, s] of servers) if (s.command) checkLauncher(c, file, text, name, s.command, s.args);
}

// --- Cursor / Gemini --------------------------------------------------------------------------------------

function yoloKeys(c: Ctx, file: string, text: string, v: unknown, path = ""): void {
  if (Array.isArray(v)) { v.forEach((x, i) => yoloKeys(c, file, text, x, `${path}[${i}]`)); return; }
  if (!isObj(v)) return;
  for (const [k, x] of Object.entries(v)) {
    const here = path ? `${path}.${k}` : k;
    if (/yolo/i.test(k) && x === true) add(c, "OG007", file, lineOf(text, JSON.stringify(k)), `${here} is true: the agent runs tools without asking`);
    else if (/^(?:default)?approval(?:Mode)?$/i.test(k) && typeof x === "string" && /^yolo$/i.test(x)) add(c, "OG007", file, lineOf(text, JSON.stringify(k)), `${here} is "yolo": the agent runs tools without asking`);
    else if (/^auto(?:Accept|Approve|Run)$/i.test(k) && x === true) add(c, "OG007", file, lineOf(text, JSON.stringify(k)), `${here} is true: tool calls are accepted without asking`);
    else yoloKeys(c, file, text, x, here);
  }
}

function agentJson(c: Ctx, file: string, text: string): void {
  let j: unknown;
  try { j = JSON.parse(text); } catch { add(c, "OG000", file, 1, "not valid JSON, so it was not checked"); return; }
  yoloKeys(c, file, text, j);
  if (isObj(j) && isObj(j.permissions)) checkAllowList(c, file, text, strArr(j.permissions.allow));
  if (isObj(j)) mcpServers(c, file, text, j.mcpServers);
}

// --- flags in scripts, configs, workflows -----------------------------------------------------------------

const FLAGS: Array<[RegExp, string]> = [
  [/--dangerously-skip-permissions\b/, "--dangerously-skip-permissions"],
  [/--dangerously-bypass-approvals-and-sandbox\b/, "--dangerously-bypass-approvals-and-sandbox"],
  [/--permission-mode[= ]+["']?bypassPermissions\b/, "--permission-mode bypassPermissions"],
  [/--approval-mode[= ]+["']?yolo\b/, "--approval-mode yolo"],
  [/(?:^|[\s"'`=])--yolo(?:[\s"'`=]|$)/, "--yolo"],
  [/--allow-all-tools\b/, "--allow-all-tools"],
  [/--trust-all-tools\b/, "--trust-all-tools"],
  [/--sandbox[= ]+["']?danger-full-access\b/, "--sandbox danger-full-access"],
];

function flagSweep(c: Ctx, file: string, text: string): void {
  text.split("\n").forEach((l, i) => {
    if (/^\s*(?:#|\/\/)/.test(l) && !/\bcommand\b/.test(l)) return; // a commented-out line is not configuration
    for (const [re, label] of FLAGS) if (re.test(l)) add(c, "OG007", file, i + 1, `${label} is used here: approvals or the sandbox are switched off`);
  });
}

// --- .env ---------------------------------------------------------------------------------------------------

const ENV_NAME = /^\.env(?:\.[A-Za-z0-9_-]+)?$/;
const ENV_TEMPLATE = /\.(?:example|sample|template|dist|defaults?|tmpl)$/i;

function envFile(c: Ctx, file: string, text: string): void {
  const keys = text.split("\n").filter((l) => /^\s*(?:export\s+)?[A-Za-z_]\w*\s*=\s*\S/.test(l)).length;
  if (keys === 0) return;
  if (c.tracked?.has(file)) { add(c, "OG008", file, 1, `${file} is tracked in git with ${keys} assigned variable(s)`); return; }
  const ignored = c.tracked ? gitIgnored(c.root, file) : null;
  if (ignored === true) return;
  add(c, "OG008", file, 1, `${file} holds ${keys} assigned variable(s) and ${c.tracked ? "is not git-ignored" : "this directory is not a git repository, so ignore status is unknown"}`, "warning");
}

// --- GitHub workflows ---------------------------------------------------------------------------------------

const AGENT_USE = /anthropics\/claude-code(?:-base)?-action|openai\/codex-action|google-github-actions\/run-gemini-cli|github\/copilot|\bclaude\s+(?:-p\b|--print\b)|\bcodex\s+exec\b|\bgemini\s+(?:-p\b|--prompt\b)|\bopencode\s+run\b|\bcursor-agent\b|\baider\b[^\n]*--(?:yes|message)/;
const WRITE_SCOPE = /^\s*(contents|pull-requests|issues|actions|id-token|packages|statuses|checks|deployments|security-events|discussions|repository-projects):\s*write\b/;
const UNTRUSTED_ON = /\b(pull_request_target|issue_comment|issues|pull_request_review_comment|pull_request_review|discussion_comment|discussion)\s*:|\bon:\s*\[[^\]]*\b(pull_request_target|issue_comment|issues|discussion)\b/;
const AUTHOR_GUARD = /author_association|github\.actor\s*==|github\.event\.(?:comment|issue|sender)\.user\.login\s*==|fromJSON\(\s*'\[[^\]]*(?:OWNER|MEMBER|COLLABORATOR)/;

function workflow(c: Ctx, file: string, text: string): void {
  const m = AGENT_USE.exec(text);
  flagSweep(c, file, text);
  if (!m) return;
  const agentLine = lineOf(text, new RegExp(AGENT_USE.source));
  const lines = text.split("\n");
  let writeAll = false; let writeLine = 0; let writeScope = ""; let hasPerm = false;
  lines.forEach((l, i) => {
    if (/^\s*permissions:\s*write-all\b/.test(l)) { writeAll = true; writeLine ||= i + 1; hasPerm = true; }
    else if (/^\s*permissions:/.test(l)) hasPerm = true;
    const w = WRITE_SCOPE.exec(l);
    if (w && !writeLine) { writeLine = i + 1; writeScope = w[1]!; }
  });
  const untrusted = UNTRUSTED_ON.exec(text);
  const guarded = AUTHOR_GUARD.test(text);
  if (untrusted && (writeAll || writeLine || !hasPerm)) {
    add(c, "OG010", file, lineOf(text, untrusted[0]!), `an agent runs on ${untrusted[1]} events${guarded ? " (an author check exists — confirm it covers every job)" : " with no author check"} while the token ${writeAll ? "is write-all" : writeLine ? `can write ${writeScope}` : "has no explicit permissions block"}`, guarded ? "warning" : "error");
  }
  if (writeAll) add(c, "OG009", file, writeLine, "permissions: write-all is granted to a workflow that runs an agent", "error");
  else if (writeLine) add(c, "OG009", file, writeLine, `the workflow runs an agent (line ${agentLine}) with ${writeScope}: write`);
  else if (!hasPerm) add(c, "OG009", file, agentLine, "the workflow runs an agent and sets no permissions block, so the repository's default token scope applies");
  if (/--allowedTools[= ]+["']?(?:Bash|\*)["']?(?:\s|$|,)|allowed_tools:\s*["']?(?:Bash|\*)["']?\s*$/m.test(text)) add(c, "OG001", file, lineOf(text, /allowedTools|allowed_tools/), "the agent is given unrestricted Bash in a workflow");
}

// --- driver --------------------------------------------------------------------------------------------------

export type ScanResult = { root: string; filesSeen: number; filesChecked: string[]; findings: Finding[] };

const LEVEL_ORDER: Record<Level, number> = { error: 3, warning: 2, note: 1 };

export function scanRepo(path: string): ScanResult {
  const root = resolve(path);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) throw new Error(`not a directory: ${path}`);
  const files = listFiles(root);
  const c: Ctx = { root, tracked: gitTracked(root), findings: [], seen: new Set() };
  const checked: string[] = [];
  for (const f of files) {
    const base = f.slice(f.lastIndexOf("/") + 1);
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    const inDir = (d: string): boolean => dir === d || dir.endsWith(`/${d}`);
    let kind: string | null = null;
    if (inDir(".claude") && /^settings(?:\.[\w-]+)?\.json$/.test(base)) kind = "claude";
    else if (base === ".mcp.json" || (inDir(".cursor") && base === "mcp.json") || (inDir(".vscode") && base === "mcp.json")) kind = "mcp";
    else if (inDir(".codex") && base === "config.toml") kind = "codex";
    else if ((inDir(".cursor") || inDir(".gemini")) && base.endsWith(".json") && base !== "mcp.json") kind = "agentjson";
    else if (ENV_NAME.test(base) && !ENV_TEMPLATE.test(base)) kind = "env";
    else if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)) kind = "workflow";
    else if (/^(?:package\.json|Makefile|makefile|justfile|Dockerfile[\w.-]*|docker-compose\.ya?ml)$/.test(base) || /\.(?:sh|bash)$/.test(base) || inDir(".devcontainer")) kind = "sweep";
    if (!kind) continue;
    const text = read(root, f);
    if (text === null) continue;
    checked.push(f);
    if (kind === "claude") { claudeSettings(c, f, text); flagSweep(c, f, text); }
    else if (kind === "mcp") { jsonMcp(c, f, text); flagSweep(c, f, text); }
    else if (kind === "codex") { codexToml(c, f, text); flagSweep(c, f, text); }
    else if (kind === "agentjson") { agentJson(c, f, text); flagSweep(c, f, text); }
    else if (kind === "env") envFile(c, f, text);
    else if (kind === "workflow") workflow(c, f, text);
    else flagSweep(c, f, text);
  }
  c.findings.sort((a, b) => LEVEL_ORDER[b.level] - LEVEL_ORDER[a.level] || a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  return { root, filesSeen: files.length, filesChecked: checked, findings: c.findings };
}

/** Exit code for CI: 1 when a finding at or above `failOn` exists. */
export function exitCodeFor(findings: Finding[], failOn: Level | "none"): number {
  if (failOn === "none") return 0;
  return findings.some((f) => LEVEL_ORDER[f.level] >= LEVEL_ORDER[failOn]) ? 1 : 0;
}

export function renderText(r: ScanResult): string {
  const L: string[] = [];
  for (const f of r.findings) L.push(`${f.file}:${f.line}  ${f.level.padEnd(7)} ${f.ruleId}  ${f.message}`);
  const n = (l: Level): number => r.findings.filter((f) => f.level === l).length;
  L.push(`${r.findings.length ? "\n" : ""}scanned ${r.filesChecked.length} agent-relevant file(s) of ${r.filesSeen}: ${n("error")} error(s), ${n("warning")} warning(s), ${n("note")} note(s)`);
  if (!r.findings.length) L.push("no findings — only the patterns in `opengate scan --rules` were checked; this is not a clean bill of health");
  return L.join("\n");
}

export function renderRules(): string {
  return RULES.map((r) => `${r.id}  ${r.level.padEnd(7)} ${r.name}\n    ${r.short}\n    fix: ${r.help}`).join("\n");
}

// --- SARIF 2.1.0 ---------------------------------------------------------------------------------------------

const SEVERITY: Record<Level, string> = { error: "8.0", warning: "5.0", note: "2.0" };

export function toSarif(r: ScanResult, version: string): Record<string, unknown> {
  const used = RULES;
  const index = new Map(used.map((x, i) => [x.id, i]));
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "opengate-scan", version, semanticVersion: version.replace(/^v/, ""), informationUri: "https://github.com/sudoemru/golden-gate",
          rules: used.map((x) => ({
            id: x.id, name: x.name, shortDescription: { text: x.short }, fullDescription: { text: x.short }, help: { text: x.help },
            defaultConfiguration: { level: x.level }, properties: { tags: ["security", ...x.tags], "security-severity": SEVERITY[x.level] },
          })),
        },
      },
      results: r.findings.map((f) => ({
        ruleId: f.ruleId, ruleIndex: index.get(f.ruleId) ?? 0, level: f.level, message: { text: f.message },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file, uriBaseId: "%SRCROOT%" }, region: { startLine: f.line } } }],
        partialFingerprints: { "opengateFinding/v1": createHash("sha256").update(`${f.ruleId}|${f.file}|${f.message}`).digest("hex").slice(0, 32) },
      })),
      columnKind: "utf16CodeUnits",
      invocations: [{ executionSuccessful: true }],
    }],
  };
}
