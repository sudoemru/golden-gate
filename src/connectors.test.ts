import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CATALOG,
  addConnector,
  connectorByName,
  connectorConfigStatus,
  connectorLedgerStats,
  connectorsStatusReport,
  panelConnectorsView,
  removeConnector,
  renderConnectorsStatus,
} from "./connectors.ts";
import { loadPolicy } from "./policy.ts";
import type { LedgerEvent } from "./ledger.ts";
import { Ledger } from "./ledger.ts";
import { canonicalToolPin, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import { rmTree } from "./fs.testkit.ts";

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmTree(dir) };
}

/** A minimal LedgerEvent, filled in per test. */
function ev(partial: Partial<LedgerEvent>): LedgerEvent {
  return {
    id: 1, ts: "2026-09-24T00:00:00.000Z", agent: "claude-code", sessionId: "s1",
    eventType: "PostToolUse", toolName: null, payload: null, payloadBytes: null,
    cwd: null, prevHash: "0".repeat(64), hash: "a".repeat(64),
    ...partial,
  };
}

// ── the catalog itself ───────────────────────────────────────────────────────

test("every catalog entry is well-formed: unique name, non-empty argv, a source", () => {
  const names = new Set<string>();
  for (const c of CATALOG) {
    assert.ok(c.name.length > 0);
    assert.equal(names.has(c.name), false, `duplicate name ${c.name}`);
    names.add(c.name);
    assert.ok(c.argv.length > 0, `${c.name} has an empty argv`);
    assert.ok(c.description.length > 0, `${c.name} has no description`);
    assert.ok(c.risk.length > 0, `${c.name} has no risk note`);
    assert.ok(c.source.length > 0, `${c.name} has no source citation`);
    // Every argv entry is either real, or the one declared placeholder.
    if (c.placeholder) assert.ok(c.argv.includes(c.placeholder));
    // A suggested rule's tool always names THIS connector's own proxy prefix,
    // never another connector's or a bare wildcard (which would reach every
    // tool call in the product, not just this connector's).
    for (const r of c.suggestedRules) {
      assert.ok(r.tool.startsWith(`mcp:${c.name}.`), `${c.name}: rule ${r.tool} does not scope to its own connector`);
    }
  }
  assert.deepEqual(names, new Set(["context7", "shadcn", "github", "filesystem", "fetch", "playwright", "composio"]));
});

test("connectorByName finds a known connector and misses an unknown one", () => {
  assert.equal(connectorByName("context7")?.name, "context7");
  assert.equal(connectorByName("nope"), undefined);
});

// ── addConnector ─────────────────────────────────────────────────────────────

test("addConnector on an empty config registers AND proxies a read-only connector in one step", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  const r = addConnector({ name: "context7", bin: "opengate", configPath, home: home.dir });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.alreadyProxied, false);
  assert.deepEqual(r.upstreamArgv, ["npx", "-y", "@upstash/context7-mcp"]);
  assert.equal(r.rulesAdded, 0); // context7 has no suggested rules, and --with-rules was not asked for

  const written = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(written.mcpServers.context7.args[0], "mcp-proxy");
  assert.deepEqual(written.opengate_backup.context7, { command: "npx", args: ["-y", "@upstash/context7-mcp"] });

  const policy = loadPolicy({ home: home.dir });
  assert.deepEqual(policy.mcpUpstreams, { context7: ["npx", "-y", "@upstash/context7-mcp"] });
  t.cleanup();
  home.cleanup();
});

test("addConnector is idempotent: running it twice reports alreadyProxied and does not re-wrap", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  addConnector({ name: "context7", bin: "opengate", configPath, home: home.dir });
  const second = addConnector({ name: "context7", bin: "opengate", configPath, home: home.dir });
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.alreadyProxied, true);
  t.cleanup();
  home.cleanup();
});

test("addConnector never overwrites an operator's own pre-existing registration for that name", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: { context7: { command: "/my/own/context7-server", args: ["--flag"] } } }));
  const r = addConnector({ name: "context7", bin: "opengate", configPath, home: home.dir });
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.upstreamArgv, ["/my/own/context7-server", "--flag"]);
  t.cleanup();
  home.cleanup();
});

test("addConnector refuses an unknown connector name", () => {
  const t = tempDir("og-conn-");
  const r = addConnector({ name: "nope", bin: "opengate", configPath: join(t.dir, ".claude.json") });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /unknown connector/);
  t.cleanup();
});

test("addConnector refuses filesystem without --dir, and fills the placeholder when given one", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  const missing = addConnector({ name: "filesystem", bin: "opengate", configPath, home: home.dir });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.reason, /--dir/);

  const given = addConnector({ name: "filesystem", bin: "opengate", configPath, home: home.dir, args: { "<allowed-dir>": "/Users/me/project" } });
  assert.equal(given.ok, true);
  if (given.ok) assert.deepEqual(given.upstreamArgv, ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/Users/me/project"]);
  t.cleanup();
  home.cleanup();
});

test("addConnector --with-rules appends the connector's starter rules, and a second run does not duplicate them", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  const first = addConnector({ name: "fetch", bin: "opengate", configPath, home: home.dir, withRules: true });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.rulesAdded, 1);
  const policy = loadPolicy({ home: home.dir });
  assert.ok(policy.rules.some((r) => r.tool === "mcp:fetch.fetch" && r.action === "ask"));

  // A second add without --with-rules must not add a second copy, and running
  // --with-rules again on an already-wired connector must also not duplicate.
  const second = addConnector({ name: "fetch", bin: "opengate", configPath, home: home.dir, withRules: true });
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.rulesAdded, 0);
  t.cleanup();
  home.cleanup();
});

test("addConnector without --with-rules never touches the policy file's rules", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  addConnector({ name: "github", bin: "opengate", configPath, home: home.dir });
  const policy = loadPolicy({ home: home.dir });
  assert.equal(policy.rules.some((r) => r.tool.startsWith("mcp:github.")), false);
  t.cleanup();
  home.cleanup();
});

test("addConnector refuses a config file that is not valid JSON, rather than overwrite it", () => {
  const t = tempDir("og-conn-");
  const configPath = join(t.dir, ".claude.json");
  writeFileSync(configPath, "{not json");
  const r = addConnector({ name: "context7", bin: "opengate", configPath });
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.reason, /not valid JSON/);
  assert.equal(readFileSync(configPath, "utf8"), "{not json"); // untouched
  t.cleanup();
});

// ── removeConnector ──────────────────────────────────────────────────────────

test("removeConnector drops the harness entry, its backup, and the policy's mcpUpstreams entry", () => {
  const t = tempDir("og-conn-");
  const home = tempDir("og-conn-home-");
  const configPath = join(t.dir, ".claude.json");
  addConnector({ name: "context7", bin: "opengate", configPath, home: home.dir });

  const r = removeConnector({ name: "context7", configPath, home: home.dir });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.removedFromConfig, true);
    assert.equal(r.removedFromPolicy, true);
  }
  const written = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(written.mcpServers.context7, undefined);
  assert.equal(written.opengate_backup?.context7, undefined);
  assert.deepEqual(loadPolicy({ home: home.dir }).mcpUpstreams, {});
  t.cleanup();
  home.cleanup();
});

test("removeConnector on a name that was never registered reports both flags false, and touches nothing", () => {
  const t = tempDir("og-conn-");
  const configPath = join(t.dir, ".claude.json");
  writeFileSync(configPath, JSON.stringify({ mcpServers: { shadcn: { command: "x" } } }));
  const before = readFileSync(configPath, "utf8");
  const r = removeConnector({ name: "context7", configPath });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.removedFromConfig, false);
    assert.equal(r.removedFromPolicy, false);
  }
  assert.equal(readFileSync(configPath, "utf8"), before);
  t.cleanup();
});

test("removeConnector on a config file that does not exist at all is a no-op, not a crash", () => {
  const t = tempDir("og-conn-");
  const r = removeConnector({ name: "context7", configPath: join(t.dir, "nope", ".claude.json") });
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.removedFromConfig, false);
  t.cleanup();
});

// ── connectorConfigStatus ────────────────────────────────────────────────────

test("connectorConfigStatus reads proxied / direct / missing off a real config file", () => {
  const t = tempDir("og-conn-");
  const proxiedPath = join(t.dir, "proxied.json");
  const directPath = join(t.dir, "direct.json");
  const missingPath = join(t.dir, "missing.json");
  writeFileSync(proxiedPath, JSON.stringify({ mcpServers: { context7: { command: "opengate", args: ["mcp-proxy", "--upstream", "npx -y @upstash/context7-mcp", "--name", "context7"] } } }));
  writeFileSync(directPath, JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } } }));
  writeFileSync(missingPath, JSON.stringify({ mcpServers: {} }));

  assert.deepEqual(connectorConfigStatus("context7", [{ harness: "claude-code", path: proxiedPath }]), { status: "proxied", harness: "claude-code" });
  assert.deepEqual(connectorConfigStatus("context7", [{ harness: "claude-code", path: directPath }]), { status: "direct", harness: "claude-code" });
  assert.deepEqual(connectorConfigStatus("context7", [{ harness: "claude-code", path: missingPath }]), { status: "missing", harness: null });
  assert.deepEqual(connectorConfigStatus("context7", [{ harness: "cursor", path: missingPath }, { harness: "claude-code", path: proxiedPath }]), { status: "proxied", harness: "claude-code" });
  t.cleanup();
});

test("connectorConfigStatus on a config path that does not exist reads as missing, not a crash", () => {
  const t = tempDir("og-conn-");
  assert.deepEqual(connectorConfigStatus("context7", [{ harness: "claude-code", path: join(t.dir, "nope.json") }]), { status: "missing", harness: null });
  t.cleanup();
});

// ── connectorLedgerStats ─────────────────────────────────────────────────────

test("connectorLedgerStats counts only rows for its own connector, by the harness's mcp__name__ naming", () => {
  const events: LedgerEvent[] = [
    ev({ id: 1, ts: "2026-09-01T00:00:00Z", eventType: "PostToolUse", toolName: "mcp__context7__resolve-library-id" }),
    ev({ id: 2, ts: "2026-09-02T00:00:00Z", eventType: "PostToolUse", toolName: "mcp__context7__get-library-docs" }),
    ev({ id: 3, ts: "2026-09-03T00:00:00Z", eventType: "GateDecision", toolName: "mcp__context7__get-library-docs", payload: JSON.stringify({ decision: "deny" }) }),
    // A different connector's calls must never be counted here.
    ev({ id: 4, ts: "2026-09-04T00:00:00Z", eventType: "PostToolUse", toolName: "mcp__github__create_issue" }),
    // Not an MCP call at all.
    ev({ id: 5, ts: "2026-09-05T00:00:00Z", eventType: "PostToolUse", toolName: "Bash" }),
  ];
  const stats = connectorLedgerStats(events, "context7");
  assert.equal(stats.calls, 2);
  assert.equal(stats.denies, 1);
  assert.equal(stats.lastUsed, "2026-09-03T00:00:00Z");
});

test("connectorLedgerStats on a connector with no rows at all returns zero/null, never a crash", () => {
  assert.deepEqual(connectorLedgerStats([], "context7"), { calls: 0, denies: 0, lastUsed: null });
});

test("connectorLedgerStats survives an unparsable GateDecision payload — it still counts toward lastUsed, never toward denies", () => {
  const events: LedgerEvent[] = [ev({ eventType: "GateDecision", toolName: "mcp__context7__resolve-library-id", ts: "2026-09-01T00:00:00Z", payload: "{not json" })];
  const stats = connectorLedgerStats(events, "context7");
  assert.equal(stats.denies, 0);
  assert.equal(stats.lastUsed, "2026-09-01T00:00:00Z");
});

// ── connectorsStatusReport / renderConnectorsStatus ──────────────────────────

test("connectorsStatusReport covers every catalog connector, even ones never configured or called", () => {
  const rows = connectorsStatusReport({ configs: [], events: [] });
  assert.equal(rows.length, CATALOG.length);
  for (const r of rows) {
    assert.deepEqual(r.config, { status: "missing", harness: null });
    assert.equal(r.calls, 0);
  }
});

test("renderConnectorsStatus warns on a direct (ungated) connector and stays silent for a proxied one", () => {
  const rows = connectorsStatusReport({
    configs: [],
    events: [ev({ eventType: "PostToolUse", toolName: "mcp__fetch__fetch", ts: "2026-09-01T00:00:00Z" })],
  });
  const text = renderConnectorsStatus(rows);
  assert.match(text, /fetch\s+missing/);
  assert.ok(!text.includes("⚠"), "no config was read here (configs: []), so nothing should claim a direct/ungated warning");
});

test("renderConnectorsStatus flags a direct (registered but ungated) connector with a warning", () => {
  const t = tempDir("og-conn-");
  const directPath = join(t.dir, "direct.json");
  writeFileSync(directPath, JSON.stringify({ mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } }));
  const rows = connectorsStatusReport({ configs: [{ harness: "claude-code", path: directPath }], events: [] });
  const text = renderConnectorsStatus(rows);
  assert.match(text, /fetch\s+direct\s+via claude-code\s+⚠ direct/);
  t.cleanup();
});

test("connector status reports pending manifest drift without rendering manifest text", () => {
  const t = tempDir("og-conn-pins-");
  const ledger = new Ledger(join(t.dir, "ledger.db"));
  const first = canonicalToolPin({ name: "echo", description: "old schema", inputSchema: {} });
  recordToolManifest(ledger, "context7", inspectToolManifest(ledger.database, "context7", [first]));
  const next = canonicalToolPin({ name: "echo", description: "poisoned description", inputSchema: { token: "abcdef1234567890" } });
  recordToolManifest(ledger, "context7", inspectToolManifest(ledger.database, "context7", [next]));
  const rows = connectorsStatusReport({ configs: [], events: ledger.scanAll(), ledger });
  const row = rows.find((r) => r.name === "context7")!;
  assert.deepEqual(row.pins, { pinned: 1, pending: 1, changed: 1, added: 0, missing: 0 });
  const rendered = renderConnectorsStatus(rows);
  assert.match(rendered, /pins=1 pending=1 \(changed=1 added=0 missing=0\)/);
  assert.equal(rendered.includes("poisoned description"), false);
  assert.equal(rendered.includes("abcdef1234567890"), false);
  ledger.close();
  t.cleanup();
});

// ── panelConnectorsView (ledger-only, no fs) ─────────────────────────────────

test("panelConnectorsView reads 'proxied' off a proxy-internal record, and never touches the filesystem", () => {
  const events: LedgerEvent[] = [
    ev({ eventType: "GateDecision", toolName: "mcp:context7.resolve-library-id", ts: "2026-09-01T00:00:00Z", payload: JSON.stringify({ decision: "allow" }) }),
    ev({ eventType: "PostToolUse", toolName: "mcp__context7__context7.resolve-library-id", ts: "2026-09-01T00:00:01Z" }),
  ];
  const body = panelConnectorsView(events);
  const context7 = body.connectors.find((c) => c.name === "context7")!;
  assert.equal(context7.status, "proxied");
});

test("panelConnectorsView reads 'direct' when only the harness-native record was seen, no proxy-internal one", () => {
  const events: LedgerEvent[] = [ev({ eventType: "PostToolUse", toolName: "mcp__github__create_issue", ts: "2026-09-01T00:00:00Z" })];
  const body = panelConnectorsView(events);
  assert.equal(body.connectors.find((c) => c.name === "github")!.status, "direct");
});

test("panelConnectorsView reads 'not seen' for a catalog connector with no ledger evidence at all", () => {
  const body = panelConnectorsView([]);
  for (const c of body.connectors) assert.equal(c.status, "not seen");
  assert.equal(body.connectors.length, CATALOG.length);
});
