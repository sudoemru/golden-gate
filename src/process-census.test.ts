import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify, etimeSeconds, parseCensus, reap, type CensusRow } from "./process-census.ts";
import { doctor } from "./doctor.ts";
import { DEFAULT_POLICY } from "./policy.ts";

const NOW = Date.UTC(2026, 9, 27, 12);
const OURS = "/opt/og/dist/cli.js";
const PS = [
  `  101     1 13-02:57:06 /usr/bin/node --disable-warning=ExperimentalWarning ${OURS} mcp-proxy --upstream /x/node /x/index.js --name context7`,
  `  102   900    09:36:29 /usr/bin/node ${OURS} mcp`,
  `  103     1  2-00:00:00 /usr/bin/node ${OURS} sync agent`,
  `  104   900       05:00 /usr/bin/node /elsewhere/cli.js mcp`,
  `  105   900       01:00 /usr/bin/grep ${OURS} mcp`,
  `  106   900       00:10 /usr/bin/node ${OURS} approvals --watch`,
  `  107     1    01:00:00 /usr/bin/node ${OURS} mcp`,
].join("\n");

test("etime parses every ps form", () => {
  assert.equal(etimeSeconds("05"), null);
  assert.equal(etimeSeconds("01:05"), 65);
  assert.equal(etimeSeconds("2:01:05"), 7265);
  assert.equal(etimeSeconds("13-02:57:06"), 13 * 86400 + 2 * 3600 + 57 * 60 + 6);
});

test("census: only this install's node processes, with their role", () => {
  const rows = parseCensus(PS, NOW, (s) => s === OURS);
  assert.deepEqual(rows.map((r) => [r.pid, r.role]), [[101, "mcp-proxy"], [102, "mcp"], [103, "sync-agent"], [106, "approvals"], [107, "mcp"]]);
  assert.equal(rows[0]!.startedAt, NOW - (13 * 86400 + 2 * 3600 + 57 * 60 + 6) * 1000);
});

test("orphan = stdio child under init; a daemon under init is not", () => {
  const rows = classify(parseCensus(PS, NOW, (s) => s === OURS), () => null, -1);
  assert.deepEqual(rows.filter((r) => r.orphan).map((r) => r.pid), [101, 107]);
});

test("stale = started before its script was last written (one-second slack)", () => {
  const built = NOW - 3600_000;
  const rows = classify(parseCensus(PS, NOW, (s) => s === OURS), () => built, -1);
  assert.deepEqual(rows.filter((r) => r.stale).map((r) => r.pid), [101, 102, 103]);
  assert.equal(classify([{ pid: 9, ppid: 2, startedAt: built - 1000, role: "mcp", script: OURS, command: "" }], () => built, -1)[0]!.stale, false);
});

test("reap: SIGTERM only what a second read still confirms", () => {
  const rows = classify(parseCensus(PS, NOW, (s) => s === OURS), () => null, -1);
  const killed: number[] = [];
  // 101 still orphaned; 107's pid was reused by another command.
  const again = PS.replace(`  107     1    01:00:00 /usr/bin/node ${OURS} mcp`, "  107     1    00:00:02 /bin/zsh");
  const out = reap(rows, { read: () => again, kill: (pid) => killed.push(pid) });
  assert.deepEqual(killed, [101]);
  assert.deepEqual(out.map((o) => [o.pid, o.result]), [[101, "terminated"], [107, "skipped"]]);
  assert.match(out[1]!.why, /another command/);
  const adopted = reap(rows, { read: () => PS.replace(/^ {2}101 {5}1/m, "  101   500"), kill: () => assert.fail("must not signal") });
  assert.match(adopted[0]!.why, /parent is 500/);
  assert.match(reap(rows, { read: () => "", kill: () => assert.fail() })[0]!.why, /gone/);
});

test("doctor: a stale gate proxy fails, a stale brain server is only reported, orphans point at --reap", () => {
  const root = mkdtempSync(join(tmpdir(), "og-census-"));
  const run = (processes: CensusRow[]) => doctor({ ledgerPath: join(root, "none.db"), processes, expectedTails: [], mcpConfigPath: join(root, "none.json"), policy: DEFAULT_POLICY, env: {}, now: NOW, runner: () => ({ ok: true, detail: "" }), harnesses: [], acpEditors: [] })
    .find((c) => c.name === "opengate processes")!;
  const row = (pid: number, role: CensusRow["role"], o: Partial<CensusRow>): CensusRow => ({ pid, ppid: 900, startedAt: NOW - 13 * 86_400_000, role, script: OURS, command: "", builtAt: NOW, orphan: false, stale: false, ...o });
  assert.equal(run([row(1, "mcp", { stale: true })]).ok, true);
  const gate = run([row(1, "mcp-proxy", { stale: true })]);
  assert.equal(gate.ok, false);
  assert.match(gate.detail, /judged by the old rules/);
  assert.match(gate.detail, /13 d ago/);
  const orphan = run([row(1, "mcp", { orphan: true, ppid: 1 })]);
  assert.equal(orphan.ok, false);
  assert.equal(orphan.fix, "opengate doctor --reap");
  assert.equal(run([]).ok, true);
});

test("doctor names the exact restart command for a service on older code (beta.9)", () => {
  const root = mkdtempSync(join(tmpdir(), "og-census-restart-"));
  const run = (processes: CensusRow[], os: NodeJS.Platform) => doctor({ ledgerPath: join(root, "none.db"), processes, expectedTails: [], mcpConfigPath: join(root, "none.json"), policy: DEFAULT_POLICY, env: {}, now: NOW, os, runner: () => ({ ok: true, detail: "" }), harnesses: [], acpEditors: [] })
    .find((c) => c.name === "opengate processes")!;
  const row = (pid: number, role: CensusRow["role"], o: Partial<CensusRow> = {}): CensusRow => ({ pid, ppid: 1, startedAt: NOW - 5 * 86_400_000, role, script: OURS, command: "", builtAt: NOW, orphan: false, stale: true, ...o });
  const linux = run([row(4242, "sync-agent")], "linux");
  assert.equal(linux.ok, true, "advisory, not a failure");
  assert.match(linux.detail, /1 other process\(es\) on older code \(sync-agent ×1\)/);
  assert.match(linux.detail, /restart: systemctl --user restart opengate-sync-agent\.service/);
  assert.match(linux.detail, /not run as a service: kill 4242/);
  assert.match(run([row(7, "telegram")], "linux").detail, /systemctl --user restart opengate-telegram\.service/);
  assert.match(run([row(8, "hub")], "linux").detail, /systemctl --user restart opengate-hub\.service/);
  assert.match(run([row(4242, "sync-agent")], "darwin").detail, /launchctl kickstart -k gui\/\d+\/com\.opengate\.sync-agent/);
  assert.match(run([row(7, "telegram")], "darwin").detail, /launchctl kickstart -k gui\/\d+\/com\.opengate\.telegram-chat/);
  assert.match(run([row(9, "serve")], "linux").detail, /restart: stop pid 9 \(kill 9\), then start it again the way you started it/);
  // A current process gets no restart line.
  assert.doesNotMatch(run([row(4242, "sync-agent", { stale: false })], "linux").detail, /restart:/);
});
