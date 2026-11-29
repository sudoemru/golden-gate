import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { correctFact } from "./fact-ops.ts";
import { handle } from "./mcp.ts";
import { canonicalToolPin, inspectToolManifest, recordToolManifest } from "./mcp-pins.ts";
import { rmTree } from "./fs.testkit.ts";

test("connect pins accept --yes --tool switches only that tool and refuses a duplicate acceptance", () => {
  const home = mkdtempSync(join(tmpdir(), "og-cli-pins-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  const echo1 = canonicalToolPin({ name: "echo", description: "v1", inputSchema: {} });
  const keep1 = canonicalToolPin({ name: "keep", description: "v1", inputSchema: {} });
  recordToolManifest(ledger, "srv", inspectToolManifest(ledger.database, "srv", [echo1, keep1]));
  const echo2 = canonicalToolPin({ name: "echo", description: "v2", inputSchema: {} });
  const keep2 = canonicalToolPin({ name: "keep", description: "v2", inputSchema: {} });
  recordToolManifest(ledger, "srv", inspectToolManifest(ledger.database, "srv", [echo2, keep2]));
  ledger.close();

  const run = () => spawnSync(process.execPath, ["src/cli.ts", "connect", "pins", "accept", "srv", "--tool", "echo", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const check = new Ledger(join(home, "ledger.db"));
  const active = (check.database.prepare("SELECT tool, hash FROM mcp_tool_pins WHERE active=1 ORDER BY tool").all() as Array<{ tool: string; hash: string }>)
    .map((row) => ({ tool: row.tool, hash: row.hash }));
  assert.deepEqual(active, [{ tool: "echo", hash: echo2.hash }, { tool: "keep", hash: keep1.hash }]);
  assert.equal(check.scanAll().filter((e) => e.eventType === "McpToolPinAccepted").length, 1);
  check.close();
  const second = run();
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /not pending/i);
  rmTree(home);
});

test("CLI and MCP recall resolve the same event cutoff and receipt", () => {
  const home = mkdtempSync(join(tmpdir(), "og-cli-asof-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  const source = ledger.append({ agent: "test", sessionId: "s", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  const store = new MemoryStore(ledger);
  const old = store.add({ kind: "fact", content: "temporal parity old", scope: "/p", confidence: 1, sourceEventIds: [source.id] });
  const corrected = correctFact(ledger, store, old.id, "temporal parity current", { agent: "test", sessionId: "s", cwd: "/p" });
  assert.equal(corrected.ok, true);
  ledger.close();

  const cli = spawnSync(process.execPath, ["src/cli.ts", "recall", "temporal parity", "--as-of", String(source.id), "--json"], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliJson = JSON.parse(cli.stdout) as { asOf: { eventId: number; ts: string }; facts: Array<{ id: number }> };
  assert.deepEqual(cliJson.facts.map((fact) => fact.id), [old.id]);

  const reopened = new Ledger(join(home, "ledger.db"));
  const response = handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: { query: "temporal parity", as_of: String(source.id) } } }, new MemoryStore(reopened), reopened)!;
  assert.equal(response.error, undefined);
  const receipts = reopened.scanAll().filter((event) => event.eventType === "Recall").map((event) => JSON.parse(event.payload!));
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts[0]!.returned, cliJson.facts.map((fact) => fact.id));
  assert.deepEqual(receipts[1]!.returned, cliJson.facts.map((fact) => fact.id));
  assert.deepEqual(receipts[0]!.as_of, receipts[1]!.as_of);
  assert.deepEqual(receipts[0]!.as_of, { event_id: cliJson.asOf.eventId, ts: cliJson.asOf.ts });
  reopened.close();

  const history = spawnSync(process.execPath, ["src/cli.ts", "history", "fact", String(old.id), "--as-of", String(source.id), "--json"], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  assert.equal(history.status, 0, history.stderr);
  const historyJson = JSON.parse(history.stdout) as { asOf: { eventId: number }; history: { chain: Array<{ memory: { id: number }; stoodAtCutoff: boolean }> } };
  assert.equal(historyJson.asOf.eventId, source.id);
  assert.deepEqual(historyJson.history.chain.map((link) => [link.memory.id, link.stoodAtCutoff]), [[old.id, true], [corrected.ok ? corrected.newId : -1, false]]);

  const invalid = spawnSync(process.execPath, ["src/cli.ts", "recall", "temporal parity", "--as-of", "missing"], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  assert.equal(invalid.status, 2);
  // A cutoff that is missing, attached with "=", or off the calendar never falls back to the present.
  const run = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home },
  });
  for (const args of [
    ["recall", "temporal parity", "--as-of"],
    ["recall", "temporal parity", "--as-of", "--json"],
    ["recall", "temporal parity", "--as-of=2026-02-30T12:00:00Z"],
    ["history", "fact", String(old.id), "--as-of"],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 2, `${args.join(" ")} → ${r.status}: ${r.stdout}`);
    assert.match(r.stderr, /Invalid --as-of cutoff/);
  }
  const attached = run("recall", "temporal parity", `--as-of=${source.id}`, "--json");
  assert.equal(attached.status, 0, attached.stderr);
  assert.deepEqual((JSON.parse(attached.stdout) as { facts: Array<{ id: number }> }).facts.map((fact) => fact.id), [old.id]);
  const check = new Ledger(join(home, "ledger.db"));
  const badMcp = handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "recall", arguments: { query: "temporal parity", as_of: "missing" } } }, new MemoryStore(check), check)!;
  assert.equal(badMcp.error?.code, -32602);
  check.close();
  rmTree(home);
});
