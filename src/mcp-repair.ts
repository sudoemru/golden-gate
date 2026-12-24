// Stale MCP registrations: the `opengate` MCP server entry of a harness points at a CLI script (or a node binary) that
// is gone — the package was renamed (`open-gate` → `@sudoemru/open-gate`) or moved. Same class as the Hermes plugin's
// stale `_BIN` (hermes-bin.ts, #118), and resolved the same way: `which opengate` → realpath, then the known install
// paths of both package names. `doctor` detects; `init` / `update` repair. Never reads or writes outside the harness
// config files named here, and only ever rewrites the path of OUR entry.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveHermesBin } from "./hermes-bin.ts";

export type McpEntry = { command?: string; args?: string[]; [k: string]: unknown };

const SCRIPT = /\.(?:c|m)?js$/;
/** Our own CLI script path inside an entry: `…/open-gate/dist/cli.js` or `…/@sudoemru/open-gate/dist/cli.js`. */
const OUR_CLI = /(?:[A-Za-z]:)?[^\s"'\[\],=]*[\\/]node_modules[\\/](?:@sudoemru[\\/])?open-gate[\\/]dist[\\/]cli\.js/g;

/** The script an MCP entry runs: the first `.js` argument (flags like `--disable-warning=…` come before it), if any. */
export function mcpScriptOf(entry: McpEntry): string | undefined {
  return entry.args?.find((a) => typeof a === "string" && SCRIPT.test(a));
}

/** Why the entry cannot start (a missing node binary or script), or null. A bare command is looked up by the caller's `exists`. */
export function mcpEntryProblem(entry: McpEntry, exists: (p: string) => boolean = existsSync): string | null {
  const cmd = entry.command;
  if (cmd && /[\\/]/.test(cmd) && !exists(cmd)) return `${cmd} does not exist`;
  const script = mcpScriptOf(entry);
  if (script && !exists(script)) return `${script} does not exist`;
  return null;
}

const realOr = (f: string): string => { try { return realpathSync(f); } catch { return f; } };

/** Which usable CLI script a stale registration should point at: the running install when known, else the #118 resolver. */
export function resolveMcpTarget(stalePath: string, running: string | null, env?: NodeJS.ProcessEnv, home?: string): string | null {
  if (running && existsSync(running) && !/[\\/]_npx[\\/]/.test(running)) return realOr(running);
  return resolveHermesBin(stalePath, env, home);
}

export type McpRepair = { harness: string; file: string; from: string; to: string };

export type RepairOpts = { home?: string; running?: string | null; execPath?: string; env?: NodeJS.ProcessEnv; dryRun?: boolean };

/** JSON `mcpServers.opengate` (Claude Code ~/.claude.json, Cursor mcp.json, Copilot mcp-config.json). */
function repairJson(harness: string, file: string, o: RepairOpts): McpRepair[] {
  let text: string;
  let j: { mcpServers?: Record<string, McpEntry> };
  try { text = readFileSync(file, "utf8"); j = JSON.parse(text); } catch { return []; }
  const e = j.mcpServers?.opengate;
  if (!e || typeof e !== "object" || !e.command) return [];
  const problem = mcpEntryProblem(e);
  if (!problem) return [];
  const stale = mcpScriptOf(e) ?? e.command;
  const target = resolveMcpTarget(stale, o.running ?? null, o.env, o.home);
  if (!target) return [];
  const before = `${e.command} ${(e.args ?? []).join(" ")}`.trim();
  const args = [...(e.args ?? [])];
  const at = args.findIndex((a) => SCRIPT.test(a));
  if (at >= 0) args[at] = target;
  else if (/[\\/]/.test(e.command) && !existsSync(e.command)) return []; // a missing non-node command we do not recognise: leave it
  const node = e.command && /[\\/]/.test(e.command) && !existsSync(e.command) ? (o.execPath ?? process.execPath) : e.command;
  const fixed: McpEntry = { ...e, command: node, args: at >= 0 ? args : e.args };
  if (!o.dryRun) {
    j.mcpServers!.opengate = fixed;
    writeFileSync(file, JSON.stringify(j, null, 2) + (text.endsWith("\n") ? "\n" : ""));
  }
  return [{ harness, file, from: before, to: `${fixed.command} ${(fixed.args ?? []).join(" ")}`.trim() }];
}

/** Codex `config.toml` / Hermes `config.yaml`: no (de)serialiser — replace only a dead `…/open-gate/dist/cli.js` string, in place. */
function repairText(harness: string, file: string, o: RepairOpts): McpRepair[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  if (!/opengate/.test(text)) return [];
  const out: McpRepair[] = [];
  const next = text.replace(OUR_CLI, (m) => {
    if (existsSync(m)) return m;
    const target = resolveMcpTarget(m, o.running ?? null, o.env, o.home);
    if (!target || target === m) return m;
    out.push({ harness, file, from: m, to: target });
    return target;
  });
  if (out.length && !o.dryRun) writeFileSync(file, next);
  return out;
}

/** The config files that can hold an `opengate` MCP server, per harness. */
export function mcpConfigFiles(home: string = homedir()): { harness: string; file: string; kind: "json" | "text" }[] {
  const copilot = process.env.COPILOT_HOME || join(home, ".copilot");
  return [
    { harness: "claude-code", file: join(home, ".claude.json"), kind: "json" },
    { harness: "cursor", file: join(home, ".cursor", "mcp.json"), kind: "json" },
    { harness: "copilot", file: join(copilot, "mcp-config.json"), kind: "json" },
    { harness: "codex", file: join(home, ".codex", "config.toml"), kind: "text" },
    { harness: "hermes", file: join(home, ".hermes", "config.yaml"), kind: "text" },
  ];
}

/** Repair (or, with `dryRun`, only list) every stale opengate MCP registration. Failures are silence: one bad file never blocks the rest. */
export function repairStaleMcp(o: RepairOpts = {}): McpRepair[] {
  const out: McpRepair[] = [];
  for (const c of mcpConfigFiles(o.home)) {
    if (!existsSync(c.file)) continue;
    try { out.push(...(c.kind === "json" ? repairJson(c.harness, c.file, o) : repairText(c.harness, c.file, o))); } catch { /* skip this file */ }
  }
  return out;
}

/** Stale registrations as `harness: path`, for doctor (read-only). */
export function staleMcpRegistrations(home?: string): { harness: string; file: string; path: string }[] {
  const out: { harness: string; file: string; path: string }[] = [];
  for (const c of mcpConfigFiles(home)) {
    if (!existsSync(c.file)) continue;
    try {
      const text = readFileSync(c.file, "utf8");
      if (c.kind === "json") {
        const e = (JSON.parse(text) as { mcpServers?: Record<string, McpEntry> }).mcpServers?.opengate;
        if (e?.command && mcpEntryProblem(e)) out.push({ harness: c.harness, file: c.file, path: mcpScriptOf(e) ?? e.command });
      } else if (/opengate/.test(text)) {
        for (const m of text.match(OUR_CLI) ?? []) if (!existsSync(m)) out.push({ harness: c.harness, file: c.file, path: m });
      }
    } catch { /* unreadable: not this check's business */ }
  }
  return out;
}

/** One output line per repair, for init / update. */
export function repairLines(rs: readonly McpRepair[]): string[] {
  return rs.map((r) => `mcp:     repaired stale ${r.harness} MCP registration (${r.file}): ${r.from} → ${r.to}`);
}
