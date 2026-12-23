/**
 * `opengate verify-harness <claude-code|codex|hermes>` — proof that the gate is wired into one harness on this machine.
 *
 * `doctor` answers "is the installation healthy"; this answers one narrower question per harness and exits non-zero
 * when the answer is no (plan v3 §7.2, F2 acceptance):
 *
 *   1. registration, READ-ONLY: the harness's own files name our gate and recorder (hooks file / plugin), the
 *      entry point they name exists, the harness-side switch is on (Codex hook trust, Hermes `plugins.enabled`),
 *      and the MCP server is registered (a warning, never a failure: `init --no-mcp` is a legitimate choice);
 *   2. a synthetic decision through THE SAME COMMAND LINE the harness runs (read back from its registration, not
 *      rebuilt from this build's path): one harmless call that must be allowed, one call a built-in rule refuses
 *      that must come back blocked on the harness's own wire shape. A `deny` is used, never an `ask`: a deny is
 *      final inside the gate and is put to no approver, so the probe cannot page anyone;
 *   3. evidence, READ-ONLY: gate receipts from this harness in the real ledger. Registration plus a synthetic
 *      call prove the wiring; only a receipt proves the harness itself called it.
 *
 * What it never does: write to ~/.claude, ~/.codex, ~/.hermes, or to the real Opengate home. The probe runs with
 * OPENGATE_HOME (and HOME) pointing at a throwaway directory, every OPENGATE_* variable removed, so the round
 * trip (decision + receipt) happens in an isolated home that is deleted afterwards. The price, stated in the
 * output: the probe is judged by the BUILT-IN policy of the registered build, not by the operator's policy file,
 * and it does not go through the warm daemon.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_AGENT } from "./agents.ts";
import { harnessByName, type Harness } from "./adapters.ts";
import { hermesConfigPathFor, hermesEnabledAt } from "./hermes-config.ts";
import { defaultDbPath } from "./ledger.ts";
import { redact } from "./redact.ts";
import { resolveHermesBin } from "./hermes-bin.ts";

export const VERIFIABLE = ["claude-code", "codex", "hermes"] as const;
export type Verifiable = (typeof VERIFIABLE)[number];

/** `warn` and `skip` never fail the verdict: a warning is a gap worth naming, a skip is a check that could not run. */
export type VerifyStatus = "pass" | "fail" | "warn" | "skip";
export type VerifyCheck = { name: string; status: VerifyStatus; detail: string; fix?: string };
export type VerifyResult = {
  harness: Verifiable;
  verdict: "PASS" | "FAIL";
  /** Where the harness's own files were read from. */
  home: string;
  /** The exact command line the synthetic decision was run through, or null when none could be read. */
  gateCommand: string[] | null;
  probe: { home: "isolated"; policy: "built-in"; ran: boolean };
  checks: VerifyCheck[];
};

export type ProbeRun = { status: number | null; stdout: string; stderr: string; error?: string };
export type ProbeRunner = (argv: string[], stdin: string, env: Record<string, string>, cwd: string) => ProbeRun;

export type VerifyInput = {
  harness: Verifiable;
  /** The user's home (fixture homes in tests). Default: os.homedir(). */
  home?: string;
  /** The real ledger, opened read-only for the evidence check. Default: the Opengate home's. */
  ledgerPath?: string;
  /** Evidence window in days. */
  days?: number;
  /** Make "no receipt from this harness" a failure instead of a warning. */
  requireLive?: boolean;
  /** Skip the synthetic decision (registration and evidence only). */
  noProbe?: boolean;
  run?: ProbeRunner;
  now?: number;
  /** Is this path an executable we could start? Default: exists on disk, or found on PATH for a bare name. */
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  /** Parent of the throwaway probe home. Default: os.tmpdir(). */
  tmp?: string;
};

type Handler = { command?: unknown; args?: unknown };
type HookFile = { hooks?: Record<string, Array<Handler & { hooks?: Handler[] }>> };

/** A handler as argv: exec form is `{command, args}`; shell form is split on whitespace (a path with spaces needs exec form). */
function argvOf(x: Handler): string[] {
  if (typeof x.command !== "string") return [];
  if (Array.isArray(x.args) && x.args.length) return [x.command, ...x.args.filter((a): a is string => typeof a === "string")];
  return x.command.trim().split(/\s+/).filter(Boolean);
}

const OURS = /opengate|open-gate|[\\/]dist[\\/]cli\.js$/i;

/** Our handlers under one event whose subcommand is `verb`; the part before the verb must look like our binary. */
export function ourHandlers(config: unknown, event: string, verb: string): string[][] {
  const entries = (config as HookFile | null)?.hooks?.[event];
  if (!Array.isArray(entries)) return [];
  const out: string[][] = [];
  for (const e of entries) {
    const handlers: Handler[] = [];
    if (e && typeof e.command === "string") handlers.push(e);
    if (e && Array.isArray(e.hooks)) handlers.push(...e.hooks);
    for (const x of handlers) {
      const argv = argvOf(x);
      const at = argv.indexOf(verb);
      if (at < 1) continue;
      if (!argv.slice(0, at).some((t) => OURS.test(t))) continue;
      out.push(argv);
    }
  }
  return out;
}

const onPath = (bin: string, platform: NodeJS.Platform): boolean => {
  const r = spawnSync(platform === "win32" ? "where" : "which", [bin], { stdio: "ignore", timeout: 3000 });
  return r.status === 0;
};

/** Executable and (if any) script of a gate command line that do not exist. */
function missingParts(argv: string[], verb: string, exists: (p: string) => boolean): string[] {
  const head = argv.slice(0, Math.max(1, argv.indexOf(verb)));
  const missing: string[] = [];
  if (!exists(head[0]!)) missing.push(head[0]!);
  for (const t of head.slice(1)) if (/\.(?:c|m)?js$/.test(t) && !existsSync(t)) missing.push(t);
  return missing;
}

function readJson(path: string): { ok: true; value: unknown } | { ok: false; why: string } {
  if (!existsSync(path)) return { ok: false, why: `${path} does not exist` };
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, "utf8")) };
  } catch {
    return { ok: false, why: `${path} is not valid JSON` };
  }
}

const readText = (path: string): string | null => {
  try { return readFileSync(path, "utf8"); } catch { return null; }
};

/** `mcp_servers:` with a direct `opengate:` child (Hermes config.yaml). Narrow on purpose: no YAML dependency. */
export function hermesMcpRegistered(yaml: string): boolean {
  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)mcp_servers\s*:\s*(?:#.*)?$/.exec(lines[i]!);
    if (!head) continue;
    const base = head[1]!.length;
    let child = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const ind = line.match(/^\s*/)![0].length;
      if (ind <= base) break;
      if (child < 0) child = ind;
      if (ind === child && /^\s*["']?opengate["']?\s*:/.test(line)) return true;
    }
  }
  return false;
}

/** `[mcp_servers.opengate]` (or the quoted form) as a table header in Codex's config.toml. */
export function codexMcpRegistered(toml: string): boolean {
  return /^\s*\[\s*mcp_servers\s*\.\s*(?:opengate|"opengate"|'opengate')\s*\]\s*(?:#.*)?$/m.test(toml);
}

/** The synthetic calls. Neither is ever executed: the gate only reads them. */
export const PROBE_ALLOW = "echo opengate-verify-harness";
/** Refused by a built-in `deny` ("Formats a filesystem"); the device does not exist. */
export const PROBE_DENY = "mkfs.ext4 /dev/opengate-verify-harness-probe";

function probePayload(session: string, command: string, cwd: string, n: number): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: session,
    tool_name: "Bash",
    tool_input: { command },
    cwd,
    permission_mode: "default",
    tool_use_id: `${session}-${n}`,
  });
}

/** The probe's environment: the caller's, minus everything that names an Opengate home, approver or agent identity. */
export function probeEnv(base: Record<string, string | undefined>, probeHome: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (/^OPENGATE_/i.test(k)) continue;
    env[k] = v;
  }
  env.OPENGATE_HOME = join(probeHome, "opengate");
  env.OPENGATE_NO_UPDATE_CHECK = "1";
  env.HOME = probeHome;
  env.USERPROFILE = probeHome;
  return env;
}

const defaultRun: ProbeRunner = (argv, stdin, env, cwd) => {
  const r = spawnSync(argv[0]!, argv.slice(1), { input: stdin, env, cwd, encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", ...(r.error ? { error: r.error.message.split("\n")[0]! } : {}) };
};

const firstLine = (s: string): string => redact(s.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 200);

/** Does a blocked reply carry the harness's own block shape? Exit 2 is the contract every harness shares. */
function blockedOnWire(harness: Verifiable, r: ProbeRun): { ok: boolean; why: string } {
  if (r.status !== 2) return { ok: false, why: `exit ${r.status ?? "none"}${r.error ? ` (${r.error})` : ""}, expected 2` };
  if (harness === "hermes") {
    return /^opengate: \S/.test(r.stdout) ? { ok: true, why: firstLine(r.stdout) } : { ok: false, why: "exit 2 without the `opengate: <reason>` line the plugin reads" };
  }
  let decision: unknown;
  let reason: unknown;
  try {
    const out = (JSON.parse(r.stdout) as { hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown } }).hookSpecificOutput;
    decision = out?.permissionDecision;
    reason = out?.permissionDecisionReason;
  } catch { /* judged below */ }
  if (decision !== "deny") return { ok: false, why: "exit 2 without a PreToolUse `deny` JSON on stdout" };
  if (harness === "codex" && !r.stderr.trim()) return { ok: false, why: "exit 2 without the reason on stderr (Codex reports stderr)" };
  return { ok: true, why: firstLine(typeof reason === "string" ? reason : "deny") };
}

/** Receipts the probe left in its throwaway home: [decisions, denies] for the probe session, or null if unreadable. */
function probeReceipts(dbPath: string, session: string): { decisions: number; denies: number } | null {
  if (!existsSync(dbPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare(
      `SELECT COUNT(*) AS n, SUM(CASE WHEN payload LIKE '%"decision":"deny"%' THEN 1 ELSE 0 END) AS d
         FROM events WHERE event_type = 'GateDecision' AND session_id = ?`,
    ).get(session) as { n: number; d: number | null };
    return { decisions: row.n, denies: row.d ?? 0 };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* nothing to release */ }
  }
}

/** Gate receipts from this harness in the real ledger, read-only. null = the ledger could not be read. */
export function liveEvidence(ledgerPath: string, harness: Verifiable, sinceIso: string): { count: number; last: string | null } | null {
  if (!existsSync(ledgerPath)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(ledgerPath, { readOnly: true });
    // Claude Code's bare wiring leaves the agent unlabelled, which the ledger files under the default agent name.
    const agents = harness === "claude-code" ? [...new Set(["claude-code", DEFAULT_AGENT])] : [harness];
    const row = db.prepare(
      `SELECT COUNT(*) AS n, MAX(ts) AS last FROM events
        WHERE event_type = 'GateDecision' AND ts >= ? AND agent IN (${agents.map(() => "?").join(", ")})`,
    ).get(sinceIso, ...agents) as { n: number; last: string | null };
    return { count: row.n, last: row.last };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* nothing to release */ }
  }
}

type Registration = { gate: string[] | null; checks: VerifyCheck[] };

function registrationJson(h: Harness, home: string, exists: (p: string) => boolean): Registration {
  const checks: VerifyCheck[] = [];
  const init = `opengate init --harness ${h.name}`;
  const path = h.configPath(home);
  const file = readJson(path);
  if (!file.ok) {
    checks.push({ name: "hooks file", status: "fail", detail: file.why, fix: init });
    return { gate: null, checks };
  }
  checks.push({ name: "hooks file", status: "pass", detail: path });

  const gates = ourHandlers(file.value, "PreToolUse", "gate");
  // Codex needs its own reply shape, so its hook must say so; Claude Code's is the default shape (bare, or named).
  const wantsFlag = h.name === "codex";
  const speaksHarness = (argv: string[]): boolean => { const i = argv.indexOf("--harness"); return i >= 0 && argv[i + 1] === h.name; };
  const gate = gates.find((g) => speaksHarness(g) || (!wantsFlag && !g.includes("--harness"))) ?? null;
  if (!gates.length) {
    checks.push({ name: "gate hook registered", status: "fail", detail: `no PreToolUse hook in ${path} runs \`opengate gate\``, fix: init });
  } else if (!gate) {
    checks.push({
      name: "gate hook registered", status: "fail",
      detail: wantsFlag
        ? `the gate hook does not say \`--harness ${h.name}\`: it would answer in another harness's wire shape`
        : "the gate hook carries a --harness flag: it would answer in another harness's wire shape",
      fix: init,
    });
  } else {
    checks.push({ name: "gate hook registered", status: "pass", detail: `PreToolUse → ${gate.join(" ")}` });
  }
  if (gates.length > 1) {
    checks.push({ name: "one gate hook", status: "warn", detail: `${gates.length} Opengate gate hooks on PreToolUse: every call is judged by each`, fix: "opengate doctor   (names the entries to remove)" });
  }

  const recorders = ourHandlers(file.value, "PostToolUse", "hook");
  checks.push(recorders.length
    ? { name: "recorder hook registered", status: "pass", detail: `PostToolUse → ${recorders[0]!.join(" ")}` }
    : { name: "recorder hook registered", status: "fail", detail: `no PostToolUse hook in ${path} runs \`opengate hook\`: decisions would have no result rows`, fix: init });

  if (gate) {
    const missing = missingParts(gate, "gate", exists);
    checks.push(missing.length
      ? { name: "gate entry point exists", status: "fail", detail: `does not exist: ${missing.join(", ")}`, fix: `${init}   (rewires with the current path)` }
      : { name: "gate entry point exists", status: "pass", detail: gate.slice(0, gate.indexOf("gate")).join(" ") });
    if (missing.length) return { gate: null, checks };
  }
  return { gate, checks };
}

function registrationHermes(h: Harness, home: string, exists: (p: string) => boolean): Registration {
  const checks: VerifyCheck[] = [];
  const init = `opengate init --harness ${h.name}`;
  const modulePath = h.configPath(home);
  const manifestPath = join(dirname(modulePath), "plugin.yaml");
  const module = readText(modulePath);
  const manifest = readText(manifestPath);
  if (module === null || manifest === null) {
    const missing = [module === null ? modulePath : null, manifest === null ? manifestPath : null].filter(Boolean);
    checks.push({ name: "plugin files", status: "fail", detail: `missing: ${missing.join(", ")}`, fix: init });
    return { gate: null, checks };
  }
  checks.push({ name: "plugin files", status: "pass", detail: dirname(modulePath) });

  let bin: string | null = null;
  try {
    const lit = /^_BIN = (".*")$/m.exec(module)?.[1];
    if (lit) bin = JSON.parse(lit) as string;
  } catch { /* judged below */ }
  const callsGate = /\[(?:_BIN|_resolve_bin\(\)), "gate", "--harness", "hermes"\]/.test(module);
  const registered = /register_hook\(\s*["']pre_tool_call["']/.test(module) && /^\s*-\s*pre_tool_call\s*$/m.test(manifest);
  // A plugin that re-resolves its CLI at call time (`_resolve_bin`) runs what resolves now, not what it registered: verify that one.
  const effective = bin && module.includes("def _resolve_bin(") ? resolveHermesBin(bin) ?? bin : bin;
  const gate = effective && callsGate && registered ? [effective, "gate", "--harness", "hermes"] : null;
  checks.push(gate
    ? { name: "gate hook registered", status: "pass", detail: `pre_tool_call → ${gate.join(" ")}` }
    : {
        name: "gate hook registered", status: "fail",
        detail: !bin ? "the plugin names no gate binary (_BIN)" : !callsGate ? "the plugin does not run `gate --harness hermes`" : "pre_tool_call is not registered in the plugin and its manifest",
        fix: init,
      });

  const records = /\[(?:_BIN|_resolve_bin\(\)), "hook", "--harness", "hermes"\]/.test(module) && /register_hook\(\s*["']post_tool_call["']/.test(module) && /^\s*-\s*post_tool_call\s*$/m.test(manifest);
  checks.push(records
    ? { name: "recorder hook registered", status: "pass", detail: "post_tool_call → hook --harness hermes" }
    : { name: "recorder hook registered", status: "fail", detail: "post_tool_call does not run `hook --harness hermes`: decisions would have no result rows", fix: init });

  let usable = gate;
  if (gate) {
    const missing = missingParts(gate, "gate", exists);
    checks.push(missing.length
      ? { name: "gate entry point exists", status: "fail", detail: `does not exist: ${missing.join(", ")}`, fix: `${init}   (rewires with the current path)` }
      : { name: "gate entry point exists", status: "pass", detail: gate[0]! });
    if (missing.length) usable = null;
  }

  const configPath = hermesConfigPathFor(modulePath, home);
  const enabled = hermesEnabledAt(configPath);
  checks.push(enabled
    ? { name: "plugin enabled", status: "pass", detail: `opengate under plugins.enabled in ${configPath}` }
    : { name: "plugin enabled", status: "fail", detail: `the plugin is written but Hermes will not load it: opengate is not under plugins.enabled in ${configPath}`, fix: h.manualStep ?? "add `opengate` under `plugins.enabled` in ~/.hermes/config.yaml" });

  const yaml = readText(configPath);
  checks.push(yaml !== null && hermesMcpRegistered(yaml)
    ? { name: "mcp server registered", status: "pass", detail: `mcp_servers.opengate in ${configPath}` }
    : { name: "mcp server registered", status: "warn", detail: `no mcp_servers.opengate in ${configPath}: the gate works, the brain tools are not offered to the agent`, fix: "add an `opengate` entry (command: opengate, args: [mcp]) under `mcp_servers` in ~/.hermes/config.yaml" });
  return { gate: usable, checks };
}

/** Harness-side switches and MCP registration for the two JSON-hook harnesses. Read-only. */
function sideChecks(h: Harness, home: string, exists: (p: string) => boolean): VerifyCheck[] {
  const checks: VerifyCheck[] = [];
  if (h.name === "codex") {
    const tomlPath = join(dirname(h.configPath(home)), "config.toml");
    const toml = readText(tomlPath);
    const hashes = (toml?.match(/\btrusted_hash\b/g) ?? []).length;
    let stale = false;
    try { stale = statSync(h.configPath(home)).mtimeMs > statSync(tomlPath).mtimeMs; } catch { /* nothing to compare */ }
    checks.push(hashes === 0
      ? { name: "hooks trusted", status: "fail", detail: `no trusted hook hash in ${tomlPath}: Codex will not run a hook it has not been told to trust`, fix: "open codex, run /hooks, trust the opengate hooks" }
      : stale
        ? { name: "hooks trusted", status: "warn", detail: `${hashes} trusted hook hash(es), but hooks.json is newer than the trust record: a changed hook is inert until trusted again (the evidence check below settles it)`, fix: "open codex, run /hooks, trust the opengate hooks" }
        : { name: "hooks trusted", status: "pass", detail: `${hashes} trusted hook hash(es) in ${tomlPath}` });
    checks.push(toml !== null && codexMcpRegistered(toml)
      ? { name: "mcp server registered", status: "pass", detail: `[mcp_servers.opengate] in ${tomlPath}` }
      : { name: "mcp server registered", status: "warn", detail: `no [mcp_servers.opengate] in ${tomlPath}: the gate works, the brain tools are not offered to the agent`, fix: "codex mcp add opengate -- opengate mcp" });
    return checks;
  }
  const mcpPath = h.mcpConfigPath?.(home);
  if (!mcpPath) return checks;
  const file = readJson(mcpPath);
  const entry = file.ok ? (file.value as { mcpServers?: Record<string, { command?: unknown; args?: unknown }> } | null)?.mcpServers?.opengate : undefined;
  const fix = "claude mcp add --scope user opengate -- opengate mcp";
  if (!entry || typeof entry.command !== "string") {
    checks.push({ name: "mcp server registered", status: "warn", detail: `${file.ok ? "no `opengate` server in mcpServers of " + mcpPath : file.why}: the gate works, the brain tools are not offered to the agent`, fix });
    return checks;
  }
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  const dead = !exists(entry.command) || args.some((a) => /\.(?:c|m)?js$/.test(a) && !existsSync(a));
  checks.push(dead
    ? { name: "mcp server registered", status: "warn", detail: `registered, but it points at a path that does not exist: ${[entry.command, ...args].join(" ")}`, fix: `claude mcp remove opengate && ${fix}` }
    : { name: "mcp server registered", status: "pass", detail: [entry.command, ...args].join(" ") });
  return checks;
}

function runProbe(harness: Verifiable, gate: string[], input: VerifyInput): VerifyCheck[] {
  const checks: VerifyCheck[] = [];
  const run = input.run ?? defaultRun;
  const probeHome = mkdtempSync(join(input.tmp ?? tmpdir(), "opengate-verify-"));
  try {
    const cwd = join(probeHome, "work");
    mkdirSync(cwd, { recursive: true });
    const env = probeEnv(process.env, probeHome);
    const session = `verify-harness-${harness}-${process.pid}-${(input.now ?? Date.now()).toString(36)}`;

    const allowed = run(gate, probePayload(session, PROBE_ALLOW, cwd, 1), env, cwd);
    const allowOk = allowed.status === 0 && !/"permissionDecision"\s*:\s*"(?:deny|ask)"/.test(allowed.stdout);
    checks.push(allowOk
      ? { name: "synthetic call allowed", status: "pass", detail: `\`${PROBE_ALLOW}\` → exit 0 through the registered command` }
      : {
          name: "synthetic call allowed", status: "fail",
          detail: `\`${PROBE_ALLOW}\` → exit ${allowed.status ?? "none"}${allowed.error ? ` (${allowed.error})` : ""}${firstLine(allowed.stderr || allowed.stdout) ? `: ${firstLine(allowed.stderr || allowed.stdout)}` : ""}`,
          fix: `run it by hand to see the error: ${gate.join(" ")} < /dev/null`,
        });

    const refused = run(gate, probePayload(session, PROBE_DENY, cwd, 2), env, cwd);
    const wire = blockedOnWire(harness, refused);
    checks.push(wire.ok
      ? { name: "synthetic refusal blocks", status: "pass", detail: `a built-in deny → exit 2 in ${harness}'s wire shape (${wire.why})` }
      : { name: "synthetic refusal blocks", status: "fail", detail: `a call a built-in rule refuses was not blocked: ${wire.why}`, fix: `opengate init --harness ${harness}   (the registered build may predate this harness's wire contract)` });

    const receipts = probeReceipts(join(env.OPENGATE_HOME!, "ledger.db"), session);
    checks.push(receipts === null
      ? { name: "decisions leave receipts", status: "skip", detail: "the probe's throwaway ledger could not be read (an injected runner, or a build with another schema)" }
      : receipts.decisions >= 2 && receipts.denies >= 1
        ? { name: "decisions leave receipts", status: "pass", detail: `${receipts.decisions} GateDecision receipts in the isolated home (${receipts.denies} deny)` }
        : { name: "decisions leave receipts", status: "fail", detail: `${receipts.decisions} GateDecision receipt(s) for 2 probe calls (${receipts.denies} deny): the gate answers but does not record`, fix: "opengate doctor" });
  } finally {
    try { rmSync(probeHome, { recursive: true, force: true }); } catch { /* a leftover temp dir is not a verdict */ }
  }
  return checks;
}

export function verifyHarness(input: VerifyInput): VerifyResult {
  const h = harnessByName(input.harness)!;
  const home = input.home ?? homedir();
  const platform = input.platform ?? process.platform;
  const exists = input.exists ?? ((p: string): boolean => (/[/\\]/.test(p) ? existsSync(p) : p !== "" && onPath(p, platform)));
  const checks: VerifyCheck[] = [];
  const done = (gate: string[] | null, ran: boolean): VerifyResult => ({
    harness: input.harness,
    verdict: checks.some((c) => c.status === "fail") ? "FAIL" : "PASS",
    home,
    gateCommand: gate,
    probe: { home: "isolated", policy: "built-in", ran },
    checks: checks.map((c) => ({ ...c, detail: redact(c.detail), ...(c.fix ? { fix: redact(c.fix) } : {}) })),
  });

  if (!h.detect(home)) {
    checks.push({ name: "harness installed", status: "fail", detail: `${h.homeDir} does not exist under ${home}`, fix: `install ${h.name}, run it once, then: opengate init --harness ${h.name}` });
    return done(null, false);
  }
  checks.push({ name: "harness installed", status: "pass", detail: join(home, h.homeDir.replace(/^~[/\\]?/, "")) });

  const reg = h.name === "hermes" ? registrationHermes(h, home, exists) : registrationJson(h, home, exists);
  checks.push(...reg.checks);
  if (h.name !== "hermes") checks.push(...sideChecks(h, home, exists));

  let ran = false;
  if (input.noProbe) {
    checks.push({ name: "synthetic decision", status: "skip", detail: "--no-probe: registration and evidence only" });
  } else if (!reg.gate) {
    checks.push({ name: "synthetic decision", status: "skip", detail: "no runnable gate command was read from the registration" });
  } else if (platform === "win32" && !/[/\\]/.test(reg.gate[0]!)) {
    checks.push({ name: "synthetic decision", status: "skip", detail: "the gate hook is a bare command name: on Windows that starts only through a shell, which this check does not use", fix: "opengate init   (rewires as node.exe + the script)" });
  } else {
    checks.push(...runProbe(input.harness, reg.gate, input));
    ran = true;
  }

  const days = input.days ?? 7;
  const since = new Date((input.now ?? Date.now()) - days * 86_400_000).toISOString();
  const seen = liveEvidence(input.ledgerPath ?? defaultDbPath(), input.harness, since);
  const how = `make one tool call in ${h.name}, then run this again`;
  if (seen === null) {
    checks.push({ name: "seen live", status: input.requireLive ? "fail" : "skip", detail: "no readable ledger: nothing has been recorded on this machine yet", ...(input.requireLive ? { fix: how } : {}) });
  } else if (seen.count === 0) {
    checks.push({ name: "seen live", status: input.requireLive ? "fail" : "warn", detail: `no gate receipt from ${h.name} in the last ${days} day(s): the wiring is in place, but nothing shows ${h.name} itself calling it`, fix: how });
  } else {
    checks.push({ name: "seen live", status: "pass", detail: `${seen.count} gate receipt(s) from ${h.name} in the last ${days} day(s), last ${seen.last}` });
  }
  return done(reg.gate, ran);
}

const MARK: Record<VerifyStatus, string> = { pass: "PASS", fail: "FAIL", warn: "WARN", skip: "SKIP" };

export function renderVerify(r: VerifyResult): string {
  const lines = [`verify-harness ${r.harness} — ${r.verdict}`, ""];
  for (const c of r.checks) {
    lines.push(`  ${MARK[c.status]}  ${c.name}: ${c.detail}`);
    if (c.fix && c.status !== "pass") lines.push(`        fix: ${c.fix}`);
  }
  lines.push("");
  lines.push(r.probe.ran
    ? "  The synthetic decision ran through the registered command in a throwaway home with the built-in policy; nothing was written to your Opengate home or to the harness's files."
    : "  No synthetic decision was run; nothing was written anywhere.");
  const n = (s: VerifyStatus): number => r.checks.filter((c) => c.status === s).length;
  lines.push(`  ${n("pass")} passed · ${n("fail")} failed · ${n("warn")} warning(s) · ${n("skip")} skipped`);
  return lines.join("\n");
}

const USAGE = `Usage: opengate verify-harness <${VERIFIABLE.join("|")}> [--json] [--days 7] [--live] [--no-probe]
  Proves the gate is wired into one harness: its registration (read-only), a synthetic decision through the
  registered command in a throwaway home, and gate receipts from that harness in the ledger (read-only).
  --live      fail (not warn) when the ledger holds no gate receipt from the harness in the window
  --no-probe  registration and evidence only
  Exit 0 = PASS, 1 = FAIL, 2 = usage.`;

/** The CLI entry. Returns the exit code. */
export function cmdVerifyHarness(args: string[], out: (line: string) => void = console.log, err: (line: string) => void = console.error): number {
  const flags = new Set(["--json", "--live", "--no-probe", "--days", "--home", "--help", "-h"]);
  const valued = new Set(["--days", "--home"]);
  const positional: string[] = [];
  const opts = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) { positional.push(a); continue; }
    if (!flags.has(a)) { err(`Unknown option ${a}\n${USAGE}`); return 2; }
    if (valued.has(a)) {
      const v = args[++i];
      if (v === undefined) { err(`${a} needs a value\n${USAGE}`); return 2; }
      opts.set(a, v);
    } else {
      opts.set(a, "");
    }
  }
  if (opts.has("--help") || opts.has("-h")) { out(USAGE); return 0; }
  const name = positional[0];
  if (positional.length !== 1 || !(VERIFIABLE as readonly string[]).includes(name ?? "")) {
    err(name && positional.length === 1 ? `'${name}' is not a harness this command can verify.\n${USAGE}` : USAGE);
    return 2;
  }
  let days = 7;
  if (opts.has("--days")) {
    days = Number(opts.get("--days"));
    if (!Number.isInteger(days) || days < 1 || days > 3650) { err(`--days must be a whole number of days (1–3650)\n${USAGE}`); return 2; }
  }
  const result = verifyHarness({
    harness: name as Verifiable,
    days,
    requireLive: opts.has("--live"),
    noProbe: opts.has("--no-probe"),
    ...(opts.has("--home") ? { home: opts.get("--home")! } : {}),
  });
  out(opts.has("--json") ? JSON.stringify(result, null, 2) : renderVerify(result));
  return result.verdict === "PASS" ? 0 : 1;
}
