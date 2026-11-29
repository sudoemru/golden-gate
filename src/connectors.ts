/**
 * The connector catalog (K2.1) — every well-known MCP server this project
 * knows how to route through the gate, as data. No network calls here: the
 * catalog is a fixed list, hand-maintained from each server's own published
 * launch instructions (cited per entry below), not discovered at runtime.
 *
 * `opengate connect add <name>` does two things, both reusing existing code
 * rather than duplicating it:
 *   1. registers the upstream in the home policy (`upsertMcpUpstream`, same
 *      function `init --mcp-proxy` calls);
 *   2. wires the harness's own MCP config through the gating proxy with
 *      `wireMcpProxy` (`adapters.ts`) — the exact function `init --mcp-proxy`
 *      calls, so a connector added this way is indistinguishable from one
 *      wired by hand.
 *
 * SECRETS: a catalog entry names the environment variable it needs, never a
 * value. `add` never writes an `env` object into the harness's MCP config —
 * the spawned proxy (and the upstream it launches) inherits whatever the
 * operator's own shell/harness process already has in its environment. This
 * is the same rule CLAUDE.md states once for the whole project (rule 4):
 * secrets are read from the environment only, never stored.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mcpProxyStatus, wireMcpProxy, type McpLaunch } from "./adapters.ts";
import { appendPolicyRules, removeMcpUpstream, upsertMcpUpstream, type Rule } from "./policy.ts";
import type { Ledger, LedgerEvent } from "./ledger.ts";
import { toolPinStatus, type ToolPinCounts } from "./mcp-pins.ts";
import { redact } from "./redact.ts";

/** The minimal shape `wireMcpProxy`/`mcpProxyStatus` already understand — not
 * exported by adapters.ts, so re-declared here structurally (JSON in, JSON
 * out; nothing behavioural is duplicated). */
type RawMcpConfig = {
  mcpServers?: Record<string, { command?: string; args?: string[]; env?: Record<string, string> }>;
  opengate_backup?: Record<string, unknown>;
};

export type ConnectorEntry = {
  name: string;
  description: string;
  /** The upstream's own launch argv — what `mcpServers[name]` would point at
   * directly, before `wireMcpProxy` rewrites it to run through the proxy. */
  argv: string[];
  /** One argv element that must be substituted before this connector can be
   * added — e.g. filesystem's allowed directory. Absent for every connector
   * that needs no runtime argument. */
  placeholder?: string;
  /** The `--flag` name that supplies `placeholder`'s value, shown in `show`
   * and in the error `add` gives when it is missing. */
  placeholderFlag?: string;
  /** Environment variable NAMES this server reads — never a value, per the
   * module doc comment above. Empty when the server needs none. */
  env: string[];
  /** One line: what this server can do and why that is worth knowing before
   * gating it. */
  risk: string;
  /** Starter policy rules `add --with-rules` may append to the home policy —
   * written against the exact tool name the proxy judges calls under
   * (`mcp:<name>.<tool>`, see mcp-proxy.ts's `prefix()`). These only take
   * effect for a PROXIED connector; a server still reached directly is judged
   * by the harness's own hook under a different name (`mcp__<name>__<tool>`)
   * that these rules do not target. Empty when the server is read-only, or
   * when (composio) its tool set is not fixed at catalog time. */
  suggestedRules: Rule[];
  /** Why `suggestedRules` is empty, or any other caveat about the starter
   * rules — shown in `show` and `add --with-rules`'s output. */
  rulesNote?: string;
  /** Where the launch form was published, so a stale catalog entry can be
   * checked against the source rather than trusted forever. */
  source: string;
};

export const CATALOG: ConnectorEntry[] = [
  {
    name: "context7",
    description: "Up-to-date library/framework docs on demand (Upstash's Context7).",
    argv: ["npx", "-y", "@upstash/context7-mcp"],
    env: [],
    risk: "Read-only docs lookup. Low risk: no filesystem, shell, or write-shaped tool.",
    suggestedRules: [],
    rulesNote: "resolve-library-id/get-library-docs are both reads — no starter rule needed.",
    source: "github.com/upstash/context7 — README launch command",
  },
  {
    name: "shadcn",
    description: "shadcn/ui component registry — search, view, and get the add command for a component.",
    argv: ["npx", "shadcn@latest", "mcp"],
    env: [],
    risk: "Read-only registry lookup; the returned 'add command' is advisory text, not something this server runs itself.",
    suggestedRules: [],
    rulesNote: "Every tool here reads a registry — no starter rule needed.",
    source: "ui.shadcn.com/docs/mcp",
  },
  {
    name: "github",
    description: "GitHub's official MCP server — issues, PRs, files, branches, releases over the GitHub API.",
    argv: ["docker", "run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"],
    env: ["GITHUB_PERSONAL_ACCESS_TOKEN"],
    risk: "Can write to real repos: open/merge PRs, push files, delete files, create releases. Token scope is the real ceiling — this only adds a receipt and an optional pause.",
    suggestedRules: [
      { tool: "mcp:github.create_or_update_file", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.push_files", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.delete_file", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.create_branch", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.create_issue", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.add_issue_comment", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.create_pull_request", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.merge_pull_request", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.create_repository", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.fork_repository", action: "ask", reason: "connect catalog: github write" },
      { tool: "mcp:github.create_release", action: "ask", reason: "connect catalog: github write" },
    ],
    rulesNote: "Tool names are github/github-mcp-server's own, current as of this catalog's last check — UNVERIFIED against a live install; run `opengate connect show github` after adding and confirm with the server's own tools/list before relying on these.",
    source: "github.com/github/github-mcp-server — README (Docker launch, GITHUB_PERSONAL_ACCESS_TOKEN)",
  },
  {
    name: "filesystem",
    description: "Read/write access to one directory tree on this machine (the reference filesystem server).",
    argv: ["npx", "-y", "@modelcontextprotocol/server-filesystem", "<allowed-dir>"],
    placeholder: "<allowed-dir>",
    placeholderFlag: "--dir",
    env: [],
    risk: "Direct filesystem write outside anything the harness's own Edit/Write tools would otherwise gate — the whole point of putting it behind the proxy.",
    suggestedRules: [
      { tool: "mcp:filesystem.write_file", action: "ask", reason: "connect catalog: filesystem write" },
      { tool: "mcp:filesystem.edit_file", action: "ask", reason: "connect catalog: filesystem write" },
      { tool: "mcp:filesystem.create_directory", action: "ask", reason: "connect catalog: filesystem write" },
      { tool: "mcp:filesystem.move_file", action: "ask", reason: "connect catalog: filesystem write" },
    ],
    rulesNote: "Tool names are @modelcontextprotocol/server-filesystem's own — UNVERIFIED against a live install.",
    source: "github.com/modelcontextprotocol/servers/tree/main/src/filesystem — README",
  },
  {
    name: "fetch",
    description: "Fetches a URL and returns it as markdown/text (the reference fetch server).",
    argv: ["uvx", "mcp-server-fetch"],
    env: [],
    risk: "Outbound network to an arbitrary URL the agent chooses — SSRF and data-exfiltration surface, not a write to anything local.",
    suggestedRules: [
      { tool: "mcp:fetch.fetch", action: "ask", reason: "connect catalog: fetch is arbitrary outbound network" },
    ],
    source: "github.com/modelcontextprotocol/servers/tree/main/src/fetch — README (uvx launch)",
  },
  {
    name: "playwright",
    description: "Browser automation over accessibility snapshots (Microsoft's official Playwright MCP server).",
    argv: ["npx", "@playwright/mcp@latest"],
    env: [],
    risk: "Drives a real browser: can submit forms, run page JavaScript, and upload local files to whatever site is open.",
    suggestedRules: [
      { tool: "mcp:playwright.browser_click", action: "ask", reason: "connect catalog: playwright form/submit-shaped action" },
      { tool: "mcp:playwright.browser_type", action: "ask", reason: "connect catalog: playwright form/submit-shaped action" },
      { tool: "mcp:playwright.browser_fill_form", action: "ask", reason: "connect catalog: playwright form/submit-shaped action" },
      { tool: "mcp:playwright.browser_press_key", action: "ask", reason: "connect catalog: playwright form/submit-shaped action" },
      { tool: "mcp:playwright.browser_file_upload", action: "ask", reason: "connect catalog: playwright form/submit-shaped action" },
      { tool: "mcp:playwright.browser_evaluate", action: "ask", reason: "connect catalog: playwright runs arbitrary page JS" },
    ],
    rulesNote: "Tool names are @playwright/mcp's own — UNVERIFIED against a live install; navigate/snapshot/screenshot are left at the policy default.",
    source: "github.com/microsoft/playwright-mcp — README",
  },
  {
    name: "composio",
    description: "Composio's own MCP server — third-party app actions (Gmail, Slack, Linear, …) behind one connector.",
    argv: ["npx", "-y", "@composio/mcp@latest", "start"],
    env: ["COMPOSIO_API_KEY"],
    risk: "requires COMPOSIO_API_KEY env — the key is read from env only, never stored. Its tool set is assigned per configured integration at connect time, not fixed at catalog time, so a single wide rule here would either miss real write tools or over-match unrelated ones.",
    suggestedRules: [],
    rulesNote: "No static per-tool starter rule is safe to ship: Composio's tool names depend on which app integrations the operator has connected. After adding, run the connector once, read its real tool names off `opengate connect show composio` / a live tools/list, and write rules for those specific `mcp:composio.<tool>` names by hand.",
    source: "docs.composio.dev — MCP server launch form as published; NOT verified against a live install (this catalog carries no network access).",
  },
];

export const connectorByName = (name: string, catalog: ConnectorEntry[] = CATALOG): ConnectorEntry | undefined =>
  catalog.find((c) => c.name === name);

// ── add / remove ─────────────────────────────────────────────────────────────

export type AddResult =
  | { ok: true; alreadyProxied: boolean; path: string; upstreamArgv: string[]; rulesAdded: number; envNeeded: string[] }
  | { ok: false; reason: string };

function readRawConfig(path: string): { config: RawMcpConfig; ok: true } | { ok: false; reason: string } {
  if (!existsSync(path)) return { ok: true, config: {} };
  try {
    return { ok: true, config: JSON.parse(readFileSync(path, "utf8")) as RawMcpConfig };
  } catch {
    return { ok: false, reason: `${path} is not valid JSON — refusing to overwrite it` };
  }
}

/**
 * Register `name` in the home policy AND wire it through the gating proxy —
 * the CLI's `opengate connect add`. Reuses `wireMcpProxy` (adapters.ts) and
 * `upsertMcpUpstream` (policy.ts) exactly as `init --mcp-proxy` does; the only
 * new behaviour here is synthesising the harness's `mcpServers[name]` entry
 * from the catalog's own argv when nothing is registered there yet, so `add`
 * works even for a connector the operator never manually configured.
 */
export function addConnector(opts: {
  name: string;
  bin: string | McpLaunch;
  configPath: string;
  home?: string;
  withRules?: boolean;
  catalog?: ConnectorEntry[];
  /** Placeholder substitutions, keyed by the literal placeholder token
   * (e.g. `{ "<allowed-dir>": "/Users/me/project" }`). */
  args?: Record<string, string>;
}): AddResult {
  const catalog = opts.catalog ?? CATALOG;
  const entry = connectorByName(opts.name, catalog);
  if (!entry) return { ok: false, reason: `unknown connector '${opts.name}' — see \`opengate connect list\`` };

  let argv = entry.argv;
  if (entry.placeholder) {
    const sub = opts.args?.[entry.placeholder];
    if (!sub) {
      return {
        ok: false,
        reason: `${opts.name} needs ${entry.placeholderFlag ?? "an argument"} (its launch command carries a ${entry.placeholder} placeholder)`,
      };
    }
    argv = argv.map((a) => (a === entry.placeholder ? sub : a));
  }

  const read = readRawConfig(opts.configPath);
  if (!read.ok) return { ok: false, reason: read.reason };
  const config = read.config;
  const servers = (config.mcpServers ??= {});
  // Only synthesise an entry when nothing is registered yet — an operator's
  // own pre-existing registration for this name is never overwritten.
  if (!servers[opts.name]) {
    servers[opts.name] = { command: argv[0]!, args: argv.slice(1) };
  }

  const { config: wired, result } = wireMcpProxy(config, opts.name, opts.bin);
  if (!result.ok) return { ok: false, reason: result.reason };

  mkdirSync(dirname(opts.configPath), { recursive: true });
  writeFileSync(opts.configPath, JSON.stringify(wired, null, 2) + "\n");

  // The single source of truth `doctor` and a bare `mcp-proxy --name` read —
  // see policy.ts's `mcpUpstreams` doc comment.
  upsertMcpUpstream(opts.home, opts.name, result.upstreamArgv);

  let rulesAdded = 0;
  if (opts.withRules && entry.suggestedRules.length) {
    rulesAdded = appendPolicyRules(opts.home, entry.suggestedRules).added;
  }

  return {
    ok: true,
    alreadyProxied: result.alreadyProxied,
    path: opts.configPath,
    upstreamArgv: result.upstreamArgv,
    rulesAdded,
    envNeeded: entry.env,
  };
}

export type RemoveResult =
  | { ok: true; removedFromConfig: boolean; removedFromPolicy: boolean; path: string }
  | { ok: false; reason: string };

/**
 * De-register `name`: drop `mcpServers[name]` (and its `opengate_backup`
 * entry, if any) from the harness config, and drop it out of the home
 * policy's `mcpUpstreams`. Deletes rather than restores the pre-proxy entry —
 * a removed connector should need re-adding, not quietly fall back to an
 * ungated direct connection.
 */
export function removeConnector(opts: { name: string; configPath: string; home?: string }): RemoveResult {
  let removedFromConfig = false;
  if (existsSync(opts.configPath)) {
    let config: RawMcpConfig;
    try {
      config = JSON.parse(readFileSync(opts.configPath, "utf8")) as RawMcpConfig;
    } catch {
      return { ok: false, reason: `${opts.configPath} is not valid JSON — refusing to touch it` };
    }
    if (config.mcpServers && opts.name in config.mcpServers) {
      delete config.mcpServers[opts.name];
      removedFromConfig = true;
    }
    if (config.opengate_backup && opts.name in config.opengate_backup) {
      delete config.opengate_backup[opts.name];
    }
    if (removedFromConfig) writeFileSync(opts.configPath, JSON.stringify(config, null, 2) + "\n");
  }
  const removedFromPolicy = removeMcpUpstream(opts.home, opts.name);
  return { ok: true, removedFromConfig, removedFromPolicy, path: opts.configPath };
}

// ── status ───────────────────────────────────────────────────────────────────

export type ConfigStatus = "proxied" | "direct" | "missing";

/**
 * Live, read-only check of the REAL harness config(s) — the ground truth for
 * "is this connector actually gated". `configs` is a list of `(harness
 * name, absolute path)` pairs the caller already resolved (real
 * `harness.mcpConfigPath()` in production, a temp path under `--settings` in
 * a test). The best status across every harness wins: proxied beats direct
 * beats missing, since a connector gated in even one harness is worth
 * reporting as gated.
 */
export function connectorConfigStatus(
  name: string,
  configs: Array<{ harness: string; path: string }>,
): { status: ConfigStatus; harness: string | null } {
  const rank: Record<ConfigStatus, number> = { missing: 0, direct: 1, proxied: 2 };
  let best: ConfigStatus = "missing";
  let bestHarness: string | null = null;
  for (const c of configs) {
    let parsed: unknown = null;
    if (existsSync(c.path)) {
      try {
        parsed = JSON.parse(readFileSync(c.path, "utf8"));
      } catch {
        parsed = null; // unreadable reads the same as absent
      }
    }
    const raw = mcpProxyStatus(parsed, name);
    const status: ConfigStatus = raw === "not registered" ? "missing" : raw;
    if (rank[status] > rank[best]) {
      best = status;
      bestHarness = c.harness;
    }
  }
  return { status: best, harness: bestHarness };
}

export type ConnectorLedgerStats = { calls: number; denies: number; lastUsed: string | null };

/**
 * Calls/denies/last-used for one connector, from `GateDecision`/`PostToolUse`
 * rows whose `toolName` starts with `mcp__<name>__` — the harness's OWN hook
 * naming for an MCP tool call (Claude Code's documented `mcp__<server>__<tool>`
 * convention), which is recorded whether the connector is proxied or reached
 * directly. This is deliberately NOT the proxy's own internal `mcp:<name>.`
 * naming (mcp-proxy.ts) — that only exists for proxied calls, and would miss
 * every direct-mode connector entirely.
 */
export function connectorLedgerStats(events: LedgerEvent[], name: string): ConnectorLedgerStats {
  const prefix = `mcp__${name}__`;
  let calls = 0;
  let denies = 0;
  let lastUsed: string | null = null;
  for (const e of events) {
    if (!e.toolName || !e.toolName.startsWith(prefix)) continue;
    if (e.eventType !== "PostToolUse" && e.eventType !== "GateDecision") continue;
    if (!lastUsed || e.ts > lastUsed) lastUsed = e.ts;
    if (e.eventType === "PostToolUse") {
      calls++;
    } else {
      try {
        const p = JSON.parse(e.payload ?? "{}") as { decision?: unknown };
        if (p.decision === "deny") denies++;
      } catch { /* an unreadable row still counted toward lastUsed above */ }
    }
  }
  return { calls, denies, lastUsed };
}

export type ConnectorStatusRow = {
  name: string;
  description: string;
  config: { status: ConfigStatus; harness: string | null };
  calls: number;
  denies: number;
  lastUsed: string | null;
  pins: ToolPinCounts;
};

/** The CLI's `opengate connect status` — every catalog connector, its real
 * config status, and its ledger activity. Requires real fs access (`configs`
 * carries real paths), which is why this stays out of panel.ts: the panel
 * route is ledger-only by design (see `panelConnectorsView` below). */
export function connectorsStatusReport(opts: {
  catalog?: ConnectorEntry[];
  configs: Array<{ harness: string; path: string }>;
  events: LedgerEvent[];
  ledger?: Ledger;
}): ConnectorStatusRow[] {
  const catalog = opts.catalog ?? CATALOG;
  return catalog.map((c) => {
    const config = connectorConfigStatus(c.name, opts.configs);
    const stats = connectorLedgerStats(opts.events, c.name);
    const pins = opts.ledger ? toolPinStatus(opts.ledger, c.name) : { pinned: 0, pending: 0, changed: 0, added: 0, missing: 0 };
    return { name: c.name, description: c.description, config, ...stats, pins };
  });
}

export function renderConnectorsStatus(rows: ConnectorStatusRow[]): string {
  const out: string[] = [];
  out.push("Connectors — catalog status (K2.1):", "");
  for (const r of rows) {
    const warn = r.config.status === "direct" ? "  ⚠ direct — reachable but UNGATED, no policy sees these calls" : "";
    const via = r.config.harness ? ` via ${r.config.harness}` : "";
    out.push(`${r.name.padEnd(12)} ${r.config.status.padEnd(8)}${via}${warn}`);
    out.push(`  ${redact(r.description)}`);
    out.push(`  calls=${r.calls} denies=${r.denies} lastUsed=${r.lastUsed ?? "never"}`);
    out.push(redact(`  pins=${r.pins.pinned} pending=${r.pins.pending} (changed=${r.pins.changed} added=${r.pins.added} missing=${r.pins.missing})`));
    out.push("");
  }
  return out.join("\n").trimEnd() + "\n";
}

// ── panel (ledger-only) ─────────────────────────────────────────────────────

export type PanelConnectorRow = {
  name: string;
  description: string;
  risk: string;
  /**
   * Inferred purely from ledger traffic — the panel route never touches the
   * filesystem (panel.ts's own rule: "pure apart from the ledger"). "proxied"
   * means a proxy-internal `mcp:<name>.` GateDecision/PostToolUse row was
   * seen (mcp-proxy.ts's own naming — only exists when calls actually went
   * through the proxy); "direct" means only harness-native `mcp__<name>__`
   * rows were seen, with no proxy-internal row alongside them; "not seen"
   * means neither — which could mean not registered, or registered but never
   * called. Use the CLI's `opengate connect status` for a config-based
   * ground truth instead of this inference.
   */
  status: "proxied" | "direct" | "not seen";
  calls: number;
  denies: number;
  lastUsed: string | null;
};

/** `GET /api/connectors` body (panel.ts's `route()` wires this in). */
export function panelConnectorsView(events: LedgerEvent[], catalog: ConnectorEntry[] = CATALOG): { connectors: PanelConnectorRow[] } {
  const connectors = catalog.map((c) => {
    const stats = connectorLedgerStats(events, c.name);
    const proxyPrefix = `mcp:${c.name}.`;
    const sawProxy = events.some((e) => e.toolName?.startsWith(proxyPrefix));
    const status: PanelConnectorRow["status"] = sawProxy ? "proxied" : stats.calls + stats.denies > 0 || stats.lastUsed ? "direct" : "not seen";
    return { name: c.name, description: redact(c.description), risk: redact(c.risk), status, ...stats };
  });
  return { connectors };
}
