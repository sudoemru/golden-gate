/**
 * Harness adapters.
 *
 * The strongest claim others make is not being tied to one agent: running behind
 * Claude Code, Codex, and as a connector inside ChatGPT. One ledger, many
 * agents. That is worth matching, and the ledger has carried an `agent` column
 * since F0 for exactly this.
 *
 * The core knows nothing about any harness's field names (ADR-006). What varies
 * between harnesses is three things and only three: where the config file
 * lives, whether the harness can gate at all, and what the operator still has
 * to do by hand afterwards.
 *
 * VERIFIED, not assumed — checked against codex-cli 0.147.0 and 0.155.1 on this
 * machine and the published hook reference. Corrected live on 19.09 (0.155.1):
 * the STDIN matches Claude Code's, the PreToolUse REPLY does not — Codex accepts
 * only `deny` (see buildCodexOutput) — and a bare `hook` files Codex's events
 * under the default agent, so Codex is wired `--harness codex`.
 *  - Codex's hooks.json uses the SAME object shape as Claude Code's settings
 *    hooks block, so one wiring function serves both.
 *  - Its stdin carries the same session_id / cwd / hook_event_name /
 *    permission_mode fields, so parseClaudeHook already reads it.
 *  - exit 2 is the blocking code there too.
 *  - And a hook Codex has not been told to trust DOES NOT RUN. Writing the
 *    config is not installing it. That is surfaced, not glossed: an install
 *    that silently does nothing is worse than one that fails loudly.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Capabilities = {
  /** Can we record events from it? */
  record: boolean;
  /** Can we gate tool calls in it? */
  gate: boolean;
};

export type Harness = {
  name: string;
  /** The file we write hooks into. */
  configPath: (home?: string) => string;
  /** Is this harness installed for this user? */
  detect: (home?: string) => boolean;
  /** The directory whose presence means "installed", named so `doctor` can say where it looked. */
  homeDir: string;
  capabilities: Capabilities;
  /**
   * What the operator must still do by hand. A harness with a manual step is
   * not installed when we say it is, and pretending otherwise produces the
   * worst failure mode there is: a gate everyone believes is on.
   */
  manualStep?: string;
  /**
   * Which command tails this harness actually wires, when it is not the full
   * Claude Code set (hook, session-hint, closeout, gate). Gemini and Copilot
   * only get a recorder and a gate — session-hint/closeout are Claude Code's
   * own scratchpad-and-closeout habit, not part of either brief. `doctor`
   * falls back to its caller's full expected list when this is unset, so
   * claude-code/codex/cursor/hermes are unaffected.
   */
  wiredTails?: readonly string[];
  /**
   * Where MCP SERVERS (not hooks) are registered for this harness — the file
   * `init --mcp-proxy <name>` rewrites and `doctor` reads for its
   * `proxied`/`direct` check (P4, `mcp-proxy.ts`). Absent means this harness's
   * MCP config is not a file we can rewrite: Codex's `config.toml` is TOML,
   * same reasoning as `configPath` above — no serialiser we have or will add,
   * so it is `manualStep` only, never silently skipped.
   */
  mcpConfigPath?: (home?: string) => string;
};

const h = (home?: string) => home ?? homedir();

/**
 * Copilot's root, respecting `COPILOT_HOME` (docs.github.com/en/copilot/concepts/agents/hooks).
 * The env var relocates the whole `~/.copilot` tree, so it takes priority over
 * the `home` override tests use — the two are independent knobs.
 */
const copilotHome = (home?: string): string => process.env.COPILOT_HOME || join(h(home), ".copilot");

/** Relative to a user's home; exported so init and doctor share one location. */
export const HERMES_PLUGIN_DIR = join(".hermes", "plugins", "opengate");

/** Relative to a user's home; exported so init and doctor share one location. */
export const OPENCLAW_PLUGIN_DIR = join(".openclaw", "plugins", "opengate");

export const HARNESSES: Harness[] = [
  {
    name: "claude-code",
    configPath: (home) => join(h(home), ".claude", "settings.json"),
    detect: (home) => existsSync(join(h(home), ".claude")),
    homeDir: "~/.claude",
    capabilities: { record: true, gate: true },
    // Same file `doctor.ts`'s existing `checkMcp` already reads for the
    // opengate memory server itself — `mcpServers.<name>` inside it.
    mcpConfigPath: (home) => join(h(home), ".claude.json"),
  },
  {
    name: "codex",
    // Its own file rather than config.toml: config.toml is TOML, hooks.json is
    // the same JSON shape we already write, and both are documented locations.
    // Writing the format we can round-trip losslessly beats writing the one
    // that would need a TOML serialiser we do not have and will not add.
    configPath: (home) => join(h(home), ".codex", "hooks.json"),
    detect: (home) => existsSync(join(h(home), ".codex")),
    homeDir: "~/.codex",
    capabilities: { record: true, gate: true },
    manualStep:
      "Codex will not run a hook it has not been told to trust. Open codex and run /hooks " +
      "to review and trust these, or they are inert — the file is written either way.",
  },
  {
    name: "cursor",
    // Cursor's own file and shape (`{version, hooks: {event: [{command, failClosed}]}}`),
    // not settings.json's — see wireCursor below.
    configPath: (home) => join(h(home), ".cursor", "hooks.json"),
    detect: (home) => existsSync(join(h(home), ".cursor")),
    homeDir: "~/.cursor",
    capabilities: { record: true, gate: true },
    // wireCursor wires the gate onto two pre-events and nothing else; the
    // recorder, hint and closeout are not wired for Cursor, so doctor must
    // not report them missing.
    wiredTails: ["gate"],
    // Cursor's MCP servers live in their own file, same `mcpServers` shape
    // Claude Desktop/Code popularised — documented at cursor.com/docs/mcp.
    mcpConfigPath: (home) => join(h(home), ".cursor", "mcp.json"),
  },
  {
    name: "hermes",
    // Hermes plugins are directories. The module is the primary config target;
    // init writes its manifest beside it and never edits config.yaml itself.
    configPath: (home) => join(h(home), HERMES_PLUGIN_DIR, "__init__.py"),
    detect: (home) => existsSync(join(h(home), ".hermes")),
    homeDir: "~/.hermes",
    capabilities: { record: true, gate: true },
    manualStep:
      "Add `opengate` under `plugins.enabled` in ~/.hermes/config.yaml. " +
      "Hermes plugins are opt-in, so the written plugin is inert until enabled.",
  },
  {
    name: "gemini",
    // Gemini's settings.json uses the SAME hooks shape as Claude Code's
    // (matcher + hooks: [{type, command}] under an object keyed by event
    // name) — see wireGemini. Written, not verified live: neither the
    // binary nor ~/.gemini exists on this machine.
    configPath: (home) => join(h(home), ".gemini", "settings.json"),
    detect: (home) => existsSync(join(h(home), ".gemini")),
    homeDir: "~/.gemini",
    capabilities: { record: true, gate: true },
    wiredTails: ["hook", "gate"],
  },
  {
    name: "copilot",
    configPath: (home) => join(copilotHome(home), "hooks", "opengate.json"),
    detect: (home) => existsSync(copilotHome(home)),
    homeDir: "~/.copilot",
    capabilities: { record: true, gate: true },
    wiredTails: ["hook", "gate"],
    // Written, not verified live — same caveat as `configPath` above; the
    // `mcpServers` shape is the best-documented default across MCP hosts.
    mcpConfigPath: (home) => join(copilotHome(home), "mcp-config.json"),
  },
  {
    name: "openclaw",
    // OpenClaw plugins are directories too, not a JSON hooks file — same
    // shape as Hermes, not Gemini/Copilot. The module is the primary config
    // target; init never touches OpenClaw's own config file.
    configPath: (home) => join(h(home), OPENCLAW_PLUGIN_DIR, "index.mjs"),
    detect: (home) => existsSync(join(h(home), ".openclaw")),
    homeDir: "~/.openclaw",
    capabilities: { record: true, gate: true },
    manualStep:
      "Add the generated plugin's path under `plugins.load.paths` in your OpenClaw config. " +
      "OpenClaw plugins are opt-in, so the written plugin is inert until listed there — and the " +
      "location/format of that config file is undetermined per the docs fetched for this adapter, " +
      "so it cannot be named more precisely here.",
  },
  {
    name: "antigravity",
    // Measured (docs/plans/2026-09-17-p5-antigravity-contract.md §2): the
    // docs name a plugin-scoped `~/.gemini/antigravity-cli/plugins/<name>/hooks.json`
    // and a "Global: primary settings.json" — but never give that global
    // file's own directory a full path. `~/.antigravity` is the fallback: the
    // same per-harness-home pattern every other JSON-hook harness here already
    // uses (`~/.gemini`, `~/.cursor`, `~/.copilot`), not a location the docs
    // actually name. Written, not verified live — Antigravity is not
    // installed on this machine (checked: no binary, no `~/.antigravity`,
    // no `~/.gemini`, no app under Application Support).
    configPath: (home) => join(h(home), ".antigravity", "settings.json"),
    detect: (home) => existsSync(join(h(home), ".antigravity")),
    homeDir: "~/.antigravity",
    capabilities: { record: true, gate: true },
    // Stop IS wired here, unlike Gemini/Copilot: Antigravity's docs document a
    // Stop event ("Fires when the execution loop terminates"), so closeout's
    // scratchpad habit applies the same way it does for Claude Code — only
    // session-hint is skipped, since SessionStart is not among the five
    // documented events.
    wiredTails: ["hook", "gate", "closeout"],
  },
];

export const harnessByName = (name: string): Harness | undefined => HARNESSES.find((x) => x.name === name);

/** Which harnesses this machine actually has. */
export const detectHarnesses = (home?: string): Harness[] => HARNESSES.filter((x) => x.detect(home));

/** The hook events `init` wires. PostToolUse carries input AND response, so
 * recording it (not PreToolUse) gets the whole story with half the process
 * spawns and zero added latency before a tool runs. PreToolUse arrives in F1,
 * where the gate actually needs to stand in front of the call. */
export const RECORDED_EVENTS = [
  "PostToolUse",
  "UserPromptSubmit",
  "SessionStart",
  "Stop",
  // Each compaction is a whole context window being re-summarised — pure loss,
  // and invisible everywhere else. Wired from the start because a ledger cannot
  // be backfilled with events it never saw.
  "PreCompact",
] as const;

/**
 * Claude Code events Codex's hooks.json does not know, so they are wired for
 * Claude Code only. The first is the one that matters: a failed call arrives
 * as PostToolUseFailure, NOT PostToolUse. Measured 26.09 before wiring it:
 * 1.6–5.5% of the calls the gate allowed each day never got a result row,
 * and those were the failures friction and forge exist to learn from.
 */
export const CLAUDE_ONLY_EVENTS = [
  "PostToolUseFailure",
  // Auto mode's own classifier refusing a call: a gate decision we did not make.
  "PermissionDenied",
  // A subagent's closing message — the delegation's result, otherwise lost.
  "SubagentStop",
  "PostCompact",
] as const;

/** Events that carry a tool call, so they take the same `*` matcher. */
const TOOL_EVENTS = new Set(["PostToolUse", "PostToolUseFailure", "PermissionDenied"]);

/**
 * Wire our hooks into a settings object.
 *
 * Shared by every harness whose config uses this shape — currently Claude Code
 * and Codex, which is not a coincidence: Codex adopted the schema.
 *
 * Repairs rather than duplicates: our own previous entries are dropped first,
 * and somebody else's are never touched.
 */
export function wireInto(
  settings: Record<string, unknown>,
  bin: string,
  events: readonly string[],
  extras: Array<{ event: string; command: string; matcher?: string }>,
  isOurs: (command: string) => boolean,
  /** Appended to the recorder command, e.g. ` --harness codex`. */
  hookSuffix = "",
  /**
   * Exec form (Windows): each hook becomes `{command, args}`, which Claude Code
   * spawns directly — no shell, no PATH lookup. Its hooks page: on Windows exec
   * form needs a real executable, npm's .cmd shims "can't be spawned without a
   * shell", so invoke the script with node. Measured 27.09 on the first Windows
   * install: the bare `opengate` shim was not on the PATH Claude Code's shell
   * saw, so no hook could start (the gate fail-open).
   */
  exec?: { command: string; args: string[] },
): { settings: Record<string, unknown>; wired: number } {
  type Handler = { type: string; command: string; args?: string[] };
  const hooks = (settings.hooks ??= {}) as Record<string, Array<{ matcher?: string; hooks: Handler[] }>>;
  const full = (x: { command?: string; args?: string[] }) => [x.command ?? "", ...(x.args ?? [])].join(" ");

  for (const [event, entries] of Object.entries(hooks)) {
    const kept = entries.filter((e) => !(e.hooks ?? []).some((x) => isOurs(full(x))));
    if (kept.length !== entries.length) hooks[event] = kept;
  }

  let wired = 0;
  const add = (event: string, command: string, matcher?: string): void => {
    const entries = (hooks[event] ??= []);
    const handler: Handler = exec
      ? { type: "command", command: exec.command, args: [...exec.args, ...command.slice(bin.length).trim().split(/\s+/).filter(Boolean)] }
      : { type: "command", command };
    // Exact match, not substring: `og hook` must not look like `og session-hint`.
    if (entries.some((e) => e.hooks?.some((x) => full(x) === full(handler)))) return;
    const entry: { matcher?: string; hooks: Handler[] } = {
      hooks: [handler],
    };
    if (matcher) entry.matcher = matcher;
    entries.push(entry);
    wired++;
  };

  for (const event of events) add(event, `${bin} hook${hookSuffix}`, TOOL_EVENTS.has(event) ? "*" : undefined);
  for (const x of extras) add(x.event, x.command, x.matcher);
  return { settings, wired };
}

// ── Cursor ───────────────────────────────────────────────────────────────────

type CursorHook = { command: string; type?: string; failClosed?: boolean; timeout?: number; matcher?: string };
type CursorConfig = { version?: number; hooks?: Record<string, CursorHook[]> };

/**
 * Wire the gate into Cursor's `hooks.json`.
 *
 * Cursor is the one harness with a `failClosed` flag: with it on, a crash, a
 * timeout or invalid JSON from the hook BLOCKS the action instead of letting
 * it through (cursor.com/docs/hooks). Every other harness is fail-open at the
 * harness level and we can only be fail-closed inside our own process. So it
 * is set, on both gate events — leaving it off would make the gate fail-open
 * on the only harness that offers better.
 *
 * Only the two documented pre-events are wired. Recording waits for a
 * post-execution event Cursor documents; a hook name that is guessed is a
 * hook that silently never runs.
 */
export function wireCursor(existing: unknown, bin: string): { config: CursorConfig; wired: number } {
  const cfg: CursorConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as CursorConfig) : {};
  cfg.version = 1;
  cfg.hooks ??= {};
  const gate = `${bin} gate --harness cursor`;
  let wired = 0;
  for (const event of ["preToolUse", "beforeShellExecution"]) {
    const list = (cfg.hooks[event] ??= []);
    if (list.some((e) => e.command === gate)) continue;
    // 120 s: the gate's own deadline is 120 s and decides before this expires.
    list.push({ command: gate, type: "command", failClosed: true, timeout: 120 });
    wired++;
  }
  return { config: cfg, wired };
}

// ── Hermes ───────────────────────────────────────────────────────────────────

/**
 * Hermes's own tool names the plugin canonicalises before the gate sees them (the plugin template below is generated
 * from this table, and doctor's coverage metric reads it, so there is one list). Older plugins recorded these raw.
 */
export const HERMES_TOOLS: Readonly<Record<string, string>> = { terminal: "Bash", write_file: "Write", patch: "Edit" };

/**
 * Produce Hermes's in-process Python plugin without touching the filesystem.
 *
 * Hermes swallows callback exceptions. That is the recorder contract we want,
 * but it would make a gate fail open, so the pre hook catches every failure and
 * returns Hermes's explicit block shape. The operator environment is inherited
 * deliberately, including OPENGATE_AGENT.
 */
export function wireHermes(bin: string): { manifest: string; module: string } {
  const manifest = [
    "name: opengate",
    "version: 1.0.0",
    "description: Record Hermes events and gate risky tool calls through Opengate.",
    "hooks:",
    "  - pre_tool_call",
    "  - post_tool_call",
    "  - on_session_end",
    "",
  ].join("\n");

  // JSON string syntax is also a safe Python string literal and handles quotes,
  // backslashes, spaces and control characters without a second escaping rule.
  const binLiteral = JSON.stringify(bin);
  const module = `import json
import os
import shutil
import subprocess

# Path registered by \`opengate init\`. It goes stale when the package is renamed or reinstalled elsewhere, so every
# call re-resolves the CLI (see _resolve_bin) instead of trusting it blindly. Fails closed if nothing is found.
_BIN = ${binLiteral}
_PACKAGES = ("@sudoemru/open-gate", "open-gate")
_RESPONSE_LIMIT = 32768


def _usable(path):
    return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)


def _is_legacy(path):
    return (os.sep + "node_modules" + os.sep + "open-gate" + os.sep) in path


def _resolve_bin():
    candidates = []
    found = shutil.which("opengate")
    if found:
        candidates.append(os.path.realpath(found))
    marker = os.sep + "node_modules" + os.sep
    roots = []
    if marker in _BIN:
        roots.append(_BIN[:_BIN.index(marker) + len(marker) - 1])
    home = os.path.expanduser("~")
    roots += [os.path.join(home, ".npm-global", "lib", "node_modules"),
              os.path.join(home, ".local", "lib", "node_modules"),
              "/usr/local/lib/node_modules", "/usr/lib/node_modules", "/opt/homebrew/lib/node_modules"]
    for root in roots:
        for package in _PACKAGES:
            candidates.append(os.path.join(root, package, "dist", "cli.js"))
    # The registered path wins unless it sits in the legacy (pre-rename) directory, which is the OLD build.
    candidates = candidates + [_BIN] if _is_legacy(_BIN) else [_BIN] + candidates
    for path in candidates:
        if _usable(path):
            return path
    raise FileNotFoundError("opengate")


_TOOLS = {${Object.entries(HERMES_TOOLS).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}


def _tool_input(tool_name, args):
    # Hermes names the target of its file tools "path"; the gate file rules read "file_path".
    if tool_name in ("write_file", "patch") and isinstance(args, dict) and "file_path" not in args and "path" in args:
        return dict(args, file_path=args["path"])
    return args


def _payload(event_name, tool_name=None, args=None, result=None,
             task_id=None, session_id=None, tool_call_id=None):
    payload = {
        "hook_event_name": event_name,
        "session_id": session_id or task_id or "hermes",
        "tool_name": _TOOLS.get(tool_name, tool_name),
        "tool_input": _tool_input(tool_name, args),
        "cwd": os.getcwd(),
    }
    if tool_call_id:
        payload["tool_use_id"] = str(tool_call_id)
    if result is not None:
        payload["tool_response"] = result[:_RESPONSE_LIMIT] if isinstance(result, str) else result
    return payload


def _block(reason):
    clean = str(reason).splitlines()[0] if str(reason).splitlines() else "gate failed"
    if clean.startswith("opengate: "):
        clean = clean[len("opengate: "):]
    return {"action": "block", "message": "opengate: " + clean}


def pre_tool_call(tool_name=None, args=None, task_id=None, session_id=None,
                  tool_call_id=None, **kwargs):
    try:
        payload = _payload("PreToolUse", tool_name, args, None, task_id, session_id, tool_call_id)
        completed = subprocess.run(
            [_resolve_bin(), "gate", "--harness", "hermes"],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=130,
        )
    except subprocess.TimeoutExpired:
        return _block("gate timed out")
    except FileNotFoundError:
        return _block("gate executable was not found")
    except Exception as error:
        return _block("gate failed: " + str(error))
    if completed.returncode == 0:
        return None
    lines = completed.stdout.splitlines()
    reason = lines[0] if lines else "gate exited with status " + str(completed.returncode)
    return _block(reason)


def _record(payload):
    try:
        subprocess.run(
            [_resolve_bin(), "hook", "--harness", "hermes"],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=5,
        )
    except Exception:
        pass
    return None


def post_tool_call(tool_name=None, args=None, result=None, task_id=None,
                   session_id=None, tool_call_id=None, **kwargs):
    try:
        return _record(_payload("PostToolUse", tool_name, args, result, task_id, session_id, tool_call_id))
    except Exception:
        return None


def on_session_end(task_id=None, session_id=None, **kwargs):
    try:
        return _record(_payload("Stop", task_id=task_id, session_id=session_id))
    except Exception:
        return None


def register(ctx):
    ctx.register_hook("pre_tool_call", pre_tool_call)
    ctx.register_hook("post_tool_call", post_tool_call)
    ctx.register_hook("on_session_end", on_session_end)
`;

  return { manifest, module };
}

// ── Gemini CLI ───────────────────────────────────────────────────────────────

type GeminiHook = { type: string; command: string; timeout?: number };
type GeminiEntry = { matcher?: string; hooks: GeminiHook[] };
type GeminiConfig = { hooks?: Record<string, GeminiEntry[]> };

/**
 * Wire the gate and recorder into Gemini CLI's `settings.json`.
 *
 * Measured (docs/plans/2026-09-16-gemini-copilot-contracts.md): the base
 * stdin schema (`session_id`, `cwd`, `hook_event_name`, `tool_name`,
 * `tool_input`) is Claude Code's, field for field — only the event names
 * (`BeforeTool`/`AfterTool` instead of `PreToolUse`/`PostToolUse`) and the
 * gate's own block JSON differ. So `AfterTool` gets the bare `${bin} hook`
 * Claude Code already speaks, unchanged; only `BeforeTool` needs a harness
 * flag, to select `buildGeminiOutput`'s reply shape.
 *
 * `SessionStart`/`SessionEnd`/`PreCompress` are documented Gemini events too,
 * but session-hint/closeout are a Claude Code habit this brief does not ask
 * for — kept out rather than guessed in.
 */
export function wireGemini(existing: unknown, bin: string): { config: GeminiConfig; wired: number } {
  const cfg: GeminiConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as GeminiConfig) : {};
  cfg.hooks ??= {};
  const gate = `${bin} gate --harness gemini`;
  const hook = `${bin} hook`;
  let wired = 0;
  const add = (event: string, command: string, opts: { matcher?: string; timeout?: number } = {}): void => {
    const list = (cfg.hooks![event] ??= []);
    if (list.some((e) => e.hooks?.some((x) => x.command === command))) return;
    const entry: GeminiEntry = { hooks: [{ type: "command", command, ...(opts.timeout ? { timeout: opts.timeout } : {}) }] };
    if (opts.matcher) entry.matcher = opts.matcher;
    list.push(entry);
    wired++;
  };
  // 120000ms: the gate's own deadline is 120s. The documented default is
  // 60000ms, which would let Gemini's own timeout fire before ours decides.
  add("BeforeTool", gate, { matcher: "*", timeout: 120_000 });
  add("AfterTool", hook);
  return { config: cfg, wired };
}

// ── GitHub Copilot CLI ───────────────────────────────────────────────────────

type CopilotHook = { type: string; command: string; timeoutSec?: number };
type CopilotEntry = { hooks: CopilotHook[] };
type CopilotConfig = { hooks?: Record<string, CopilotEntry[]> };

/**
 * Wire the gate and recorder into Copilot CLI's personal hooks file.
 *
 * Measured (docs/plans/2026-09-16-gemini-copilot-contracts.md): only the
 * runtime stdin/stdout of each hook is documented (`{toolName, toolArgs}` in,
 * `{permissionDecision, permissionDecisionReason}` out) — the hook FILE's own
 * schema is not shown anywhere. This uses the same `hooks: {event: [{hooks:
 * [{type, command}]}]}` container our other JSON-hook harnesses already
 * speak, both because it is the most defensible default and because it lets
 * `doctor`'s shared config reader work unmodified. Written, not verified
 * live — say so, do not claim it.
 *
 * Both events need the harness flag: Copilot's field names (`toolName`,
 * `toolArgs`) differ from Claude Code's on both the gate and the recorder
 * side, unlike Gemini.
 */
export function wireCopilot(existing: unknown, bin: string): { config: CopilotConfig; wired: number } {
  const cfg: CopilotConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as CopilotConfig) : {};
  cfg.hooks ??= {};
  const gate = `${bin} gate --harness copilot`;
  const hook = `${bin} hook --harness copilot`;
  let wired = 0;
  const add = (event: string, command: string, timeoutSec?: number): void => {
    const list = (cfg.hooks![event] ??= []);
    if (list.some((e) => e.hooks?.some((x) => x.command === command))) return;
    list.push({ hooks: [{ type: "command", command, ...(timeoutSec ? { timeoutSec } : {}) }] });
    wired++;
  };
  // 120s: matches the gate's own deadline, well over the documented 30s default.
  add("preToolUse", gate, 120);
  add("postToolUse", hook);
  return { config: cfg, wired };
}

// ── Google Antigravity ───────────────────────────────────────────────────────

type AntigravityHook = { type: string; command: string; timeout?: number };
type AntigravityEntry = { matcher?: string; hooks: AntigravityHook[] };
type AntigravityConfig = { hooks?: Record<string, AntigravityEntry[]> };

/**
 * Wire the gate and recorder into Antigravity's global `settings.json`.
 *
 * Measured (docs/plans/2026-09-17-p5-antigravity-contract.md): the five
 * native hook events are `PreToolUse`, `PostToolUse`, `PreInvocation`,
 * `PostInvocation`, `Stop`; a hook entry carries an optional `timeout` in
 * seconds, documented default 30. No JSON container shape for the config
 * FILE itself is shown anywhere fetched — same gap Copilot's adapter hit —
 * so this reuses the `hooks: {event: [{hooks:[{type,command}]}]}` container
 * every other JSON-hook harness here already speaks, both because it is the
 * most defensible default and because it lets `doctor`'s shared config reader
 * (`hookCommands` in doctor.ts) work unmodified. Written, not verified live.
 *
 * `PreToolUse` gets the gate on `*`, timeout 120s (the gate's own deadline,
 * well over the documented 30s default — same reasoning as Cursor/Copilot).
 * `PostToolUse` gets the bare recorder, observe-only per the docs
 * ("returns `{}`"), no timeout override needed. `Stop` gets `closeout` —
 * unlike Gemini/Copilot, Antigravity's docs DO document a Stop event, so it
 * is wired rather than left out. `PreInvocation`/`PostInvocation` are
 * documented too, but neither the brief nor this contract asks opengate to
 * act on model-call-level hooks (`injectSteps`, `terminationBehavior`) — kept
 * out rather than guessed in, same rule Gemini's SessionStart/PreCompact
 * exclusion follows.
 */
export function wireAntigravity(existing: unknown, bin: string): { config: AntigravityConfig; wired: number } {
  const cfg: AntigravityConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as AntigravityConfig) : {};
  cfg.hooks ??= {};
  const gate = `${bin} gate --harness antigravity`;
  const hook = `${bin} hook --harness antigravity`;
  const closeout = `${bin} closeout`;
  let wired = 0;
  const add = (event: string, command: string, opts: { matcher?: string; timeout?: number } = {}): void => {
    const list = (cfg.hooks![event] ??= []);
    if (list.some((e) => e.hooks?.some((x) => x.command === command))) return;
    const entry: AntigravityEntry = { hooks: [{ type: "command", command, ...(opts.timeout ? { timeout: opts.timeout } : {}) }] };
    if (opts.matcher) entry.matcher = opts.matcher;
    list.push(entry);
    wired++;
  };
  add("PreToolUse", gate, { matcher: "*", timeout: 120 });
  add("PostToolUse", hook);
  add("Stop", closeout);
  return { config: cfg, wired };
}

// ── OpenClaw ─────────────────────────────────────────────────────────────────

/**
 * Produce OpenClaw's in-process plugin as a single-file ESM module, without
 * touching the filesystem.
 *
 * Measured (docs/plans/2026-09-17-p4-surfaces-contracts.md §OpenClaw,
 * docs.openclaw.ai/plugins/hooks): plugins register `before_tool_call` /
 * `after_tool_call` handlers that receive `(event, ctx)`. `event` carries
 * `toolName, params, toolKind, toolInputKind, derivedPaths, runId,
 * toolCallId`; `ctx` carries `agentId, sessionKey, sessionId, runId,
 * abortSignal, requester{...}`. A deny is the exact documented shape
 * `{ block: true, blockReason }`; returning nothing lets the call proceed —
 * the docs' own example is `if (...) return;`. `requireApproval` is
 * deliberately never used (see the brief): an `ask` from opengate's policy is
 * resolved inside the `gate` subprocess itself, through opengate's own
 * approver chain, and denies when none is configured — no OpenClaw-side code
 * is needed for that.
 *
 * UNDETERMINED per the docs fetched for this adapter, called out rather than
 * guessed:
 *  - the exact contract of the file `plugins.load.paths` loads (default
 *    export receiving `api` vs. some other shape) — the docs' own inline
 *    example calls `api.on(...)` directly and never shows the surrounding
 *    module. This uses the common plugin pattern (a default-exported
 *    function that receives `api`), written but not verified live;
 *  - `after_tool_call`'s payload fields beyond what `before_tool_call`
 *    already documents — no result/output field is shown anywhere fetched,
 *    so none is invented here;
 *  - `cwd` is not a documented field on either `event` or `ctx` —
 *    `process.cwd()` is the best-effort fill, same idea as Hermes's
 *    `os.getcwd()`;
 *  - fail-open vs fail-closed on a PLUGIN CRASH (as opposed to a policy
 *    block) is not stated anywhere fetched. This module never throws, so
 *    OpenClaw's own crash behaviour is never exercised by it; our own two
 *    hooks keep the same split every other adapter uses — `before_tool_call`
 *    fails CLOSED on any error reaching it, `after_tool_call` fails OPEN.
 */
export function wireOpenclaw(bin: string): { module: string; packageJson: string } {
  const binLiteral = JSON.stringify(bin);
  const module = `import { spawnSync } from "node:child_process";

const BIN = ${binLiteral};
// 130s: just over the gate's own 120s deadline, same margin Hermes uses.
const GATE_TIMEOUT_MS = 130_000;
// 5s: recording must never be felt by the agent loop.
const HOOK_TIMEOUT_MS = 5_000;

function toGateInput(event, ctx) {
  return {
    session_id: (ctx && (ctx.sessionId || ctx.sessionKey || ctx.runId)) || "openclaw",
    hook_event_name: "PreToolUse",
    // cwd is not a documented field on event or ctx — best effort only.
    cwd: process.cwd(),
    tool_name: event && event.toolName,
    tool_input: event && event.params,
    tool_use_id: (event && event.toolCallId) || null,
  };
}

function firstLine(text) {
  const line = String(text == null ? "" : text).split(/\\r?\\n/, 1)[0] || "";
  return line.replace(/^opengate:\\s*/i, "");
}

function runSubprocess(args, payload, timeoutMs) {
  let result;
  try {
    result = spawnSync(BIN, args, { input: JSON.stringify(payload), encoding: "utf8", timeout: timeoutMs });
  } catch (error) {
    return { crashed: true, message: String((error && error.message) || error) };
  }
  if (!result || result.error) {
    return { crashed: true, message: String((result && result.error && result.error.message) || "the opengate binary was not found") };
  }
  if (result.signal || result.status === null) {
    return { crashed: true, message: "opengate timed out" };
  }
  return { crashed: false, status: result.status, stdout: result.stdout || "" };
}

// before_tool_call: fail CLOSED. A crash on our side (missing binary, a
// timeout, any thrown error) must never let a call through unexamined —
// OpenClaw's own behaviour on a plugin crash is undocumented, so it is never
// exercised: this handler always resolves.
async function beforeToolCall(event, ctx) {
  const outcome = runSubprocess(["gate", "--harness", "openclaw"], toGateInput(event, ctx), GATE_TIMEOUT_MS);
  if (outcome.crashed) {
    return { block: true, blockReason: "opengate: gate failed, so the call was not allowed (" + outcome.message + ")" };
  }
  // Only exit 0 lets the call through: exit 2 is a verdict, any other status (1 = the gate itself crashed) is a failure.
  if (outcome.status !== 0) {
    const why = outcome.status === 2 ? firstLine(outcome.stdout) : "gate exited with status " + outcome.status;
    return { block: true, blockReason: "opengate: " + why };
  }
  return undefined;
}

// after_tool_call: fail OPEN, same contract as every other opengate recorder.
async function afterToolCall(event, ctx) {
  try {
    runSubprocess(["hook", "--harness", "openclaw"], {
      session_id: (ctx && (ctx.sessionId || ctx.sessionKey || ctx.runId)) || "openclaw",
      hook_event_name: "PostToolUse",
      cwd: process.cwd(),
      tool_name: event && event.toolName,
      tool_input: event && event.params,
    }, HOOK_TIMEOUT_MS);
  } catch {
    // fail-open: recording must never affect the agent's session
  }
  return undefined;
}

export default function opengatePlugin(api) {
  api.on("before_tool_call", beforeToolCall);
  api.on("after_tool_call", afterToolCall);
}

export { beforeToolCall, afterToolCall };
`;
  const packageJson = `${JSON.stringify({ name: "opengate-openclaw", type: "module" }, null, 2)}\n`;
  return { module, packageJson };
}

// ── MCP proxy (P4) ───────────────────────────────────────────────────────────

type McpServerEntry = { command?: string; args?: string[]; env?: Record<string, string> };
type McpServersConfig = { mcpServers?: Record<string, McpServerEntry>; opengate_backup?: Record<string, McpServerEntry> };

export type WireMcpProxyResult =
  | { ok: true; upstreamArgv: string[]; alreadyProxied: boolean }
  | { ok: false; reason: string };

/** The `--upstream "<joined argv>"` value an already-proxied entry carries, split
 * back into argv. `null` when the entry does not look like ours at all. */
function upstreamArgvOf(args: string[] | undefined): string[] | null {
  const i = args?.indexOf("--upstream") ?? -1;
  if (i === -1 || args![i + 1] === undefined) return null;
  return args![i + 1]!.trim().split(/\s+/);
}

/**
 * Rewrite `mcpServers[name]` to route through `opengate mcp-proxy`.
 *
 * Claude Code, Cursor and Copilot all register MCP servers under the same
 * `mcpServers: Record<name, {command, args, env?}>` shape (Codex's
 * `config.toml` does not — see `HARNESSES`'s `mcpConfigPath` comment — so it
 * never reaches this function; `cli.ts` gives it a `manualStep` instead).
 *
 * The original entry is backed up under `opengate_backup[name]` IN THE SAME
 * FILE, so it survives a later `rm -rf ~/.opengate` and can be restored by
 * hand. Idempotent: an entry whose `args` already carry `--upstream` is left
 * exactly as it is and reported `alreadyProxied`, rather than backed up over
 * its own already-rewritten self.
 */
/** How an MCP server is spawned: a program and its arguments, never a shell string — the harness
 * spawns `command` directly, so "node script.js" in `command` is a file that does not exist (ENOENT,
 * measured 30.09 with `connect add context7`). A plain string is one program with no arguments. */
export type McpLaunch = { command: string; args: string[] };

export function wireMcpProxy(existing: unknown, name: string, bin: string | McpLaunch): { config: McpServersConfig; result: WireMcpProxyResult } {
  const launch: McpLaunch = typeof bin === "string" ? { command: bin, args: [] } : bin;
  const cfg: McpServersConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as McpServersConfig) : {};
  const servers = (cfg.mcpServers ??= {});
  const entry = servers[name];

  if (!entry?.command) {
    return { config: cfg, result: { ok: false, reason: `no '${name}' server registered in mcpServers` } };
  }

  const already = upstreamArgvOf(entry.args);
  if (already) {
    return { config: cfg, result: { ok: true, upstreamArgv: already, alreadyProxied: true } };
  }

  const upstreamArgv = [entry.command, ...(entry.args ?? [])];
  const backups = (cfg.opengate_backup ??= {});
  backups[name] = { command: entry.command, ...(entry.args ? { args: entry.args } : {}), ...(entry.env ? { env: entry.env } : {}) };
  servers[name] = {
    command: launch.command,
    args: [...launch.args, "mcp-proxy", "--upstream", upstreamArgv.join(" "), "--name", name],
    ...(entry.env ? { env: entry.env } : {}),
  };
  return { config: cfg, result: { ok: true, upstreamArgv, alreadyProxied: false } };
}

/** `"proxied"` when `mcpServers[name]`'s args carry `--upstream` (written by
 * `wireMcpProxy` above), `"direct"` when the entry exists but does not,
 * `"not registered"` when there is no such entry at all. Read by `doctor`. */
export function mcpProxyStatus(config: unknown, name: string): "proxied" | "direct" | "not registered" {
  const servers = (config as McpServersConfig | null | undefined)?.mcpServers;
  const entry = servers?.[name];
  if (!entry?.command) return "not registered";
  return upstreamArgvOf(entry.args) ? "proxied" : "direct";
}

// ── ACP editors (P4) ─────────────────────────────────────────────────────────
//
// Deliberately NOT in `HARNESSES`/`detectHarnesses()`. Zed and JetBrains run
// no opengate hook at all — they are the EDITOR half of the Agent Client
// Protocol, and the only thing opengate ever rewrites for them is the
// `agent_servers` entry that routes through `opengate acp-proxy`. Putting them
// in the main harness list would make `doctor`'s generic `checkHarness`
// (which assumes our own hooks JSON shape) report a permanent, false "hooks
// missing" for every Zed install on this machine — a harness that never asked
// for a recorder or a gate would still get one demanded of it.

export type AcpEditor = {
  name: string;
  /** Where `agent_servers` (or its equivalent) lives. */
  configPath: (home?: string) => string;
  detect: (home?: string) => boolean;
  homeDir: string;
  /** Set when this editor's config location/shape is not one opengate can
   * rewrite yet — `init --acp` prints this instead of touching a file. */
  manualStep?: string;
};

export const ACP_EDITORS: AcpEditor[] = [
  {
    name: "zed",
    // agentclientprotocol.com / zed.dev/acp: Zed's own settings.json, keyed
    // `agent_servers`, on every platform — not a per-OS app-support path.
    // Written, not verified live: Zed is not installed on this machine.
    configPath: (home) => join(h(home), ".config", "zed", "settings.json"),
    detect: (home) => existsSync(join(h(home), ".config", "zed")),
    homeDir: "~/.config/zed",
  },
  {
    name: "jetbrains",
    // JetBrains's ACP configuration location/shape is not documented anywhere
    // fetched for this adapter — undetermined, not guessed. `configPath` is
    // never called for an editor with `manualStep` set (see cmdInitAcp).
    configPath: () => "",
    detect: () => false,
    homeDir: "~/.config/JetBrains",
    manualStep:
      "JetBrains's ACP settings file location is undetermined per the docs fetched for this adapter — " +
      "wire the agent by hand in your IDE's AI Assistant / agent settings.",
  },
];

export const acpEditorByName = (name: string): AcpEditor | undefined => ACP_EDITORS.find((x) => x.name === name);

type AcpServerEntry = { command?: string; args?: string[]; env?: Record<string, string> };
type AcpServersConfig = { agent_servers?: Record<string, AcpServerEntry>; opengate_backup?: Record<string, AcpServerEntry> };

export type WireAcpProxyResult =
  | { ok: true; agentArgv: string[]; alreadyProxied: boolean }
  | { ok: false; reason: string };

/** The `--agent "<joined argv>"` value an already-proxied entry carries, split
 * back into argv. `null` when the entry does not look like ours at all. */
function agentArgvOf(args: string[] | undefined): string[] | null {
  const i = args?.indexOf("--agent") ?? -1;
  if (i === -1 || args![i + 1] === undefined) return null;
  return args![i + 1]!.trim().split(/\s+/);
}

/**
 * Rewrite `agent_servers[name]` to route through `opengate acp-proxy`.
 *
 * Same shape and reasoning as `wireMcpProxy` above: the original entry is
 * backed up under `opengate_backup[name]` IN THE SAME FILE, and an entry
 * whose `args` already carry `--agent` is left exactly as it is
 * (`alreadyProxied`) rather than backed up over its own rewritten self.
 */
export function wireAcpProxy(existing: unknown, name: string, bin: string): { config: AcpServersConfig; result: WireAcpProxyResult } {
  const cfg: AcpServersConfig =
    existing && typeof existing === "object" && !Array.isArray(existing) ? structuredClone(existing as AcpServersConfig) : {};
  const servers = (cfg.agent_servers ??= {});
  const entry = servers[name];

  if (!entry?.command) {
    return { config: cfg, result: { ok: false, reason: `no '${name}' entry registered in agent_servers` } };
  }

  const already = agentArgvOf(entry.args);
  if (already) {
    return { config: cfg, result: { ok: true, agentArgv: already, alreadyProxied: true } };
  }

  const agentArgv = [entry.command, ...(entry.args ?? [])];
  const backups = (cfg.opengate_backup ??= {});
  backups[name] = { command: entry.command, ...(entry.args ? { args: entry.args } : {}), ...(entry.env ? { env: entry.env } : {}) };
  servers[name] = {
    command: bin,
    args: ["acp-proxy", "--agent", agentArgv.join(" "), "--name", name],
    ...(entry.env ? { env: entry.env } : {}),
  };
  return { config: cfg, result: { ok: true, agentArgv, alreadyProxied: false } };
}

/** `"proxied"` when `agent_servers[name]`'s args carry `--agent` (written by
 * `wireAcpProxy` above), `"direct"` when the entry exists but does not,
 * `"not registered"` when there is no such entry at all. Read by `doctor`. */
export function acpProxyStatus(config: unknown, name: string): "proxied" | "direct" | "not registered" {
  const servers = (config as AcpServersConfig | null | undefined)?.agent_servers;
  const entry = servers?.[name];
  if (!entry?.command) return "not registered";
  return agentArgvOf(entry.args) ? "proxied" : "direct";
}
