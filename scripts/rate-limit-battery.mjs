import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/ledger.ts";

const SEED = 27092026;
let state = SEED;
const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const percentile = (xs, p) => xs.toSorted((a, b) => a - b)[Math.ceil(xs.length * p) - 1];
const dir = mkdtempSync(join(tmpdir(), "og-rate-battery-"));
const path = join(dir, "ledger.db");

try {
  const ledger = new Ledger(path);
  const rule = { ruleId: "battery-rule", windowS: 10, max: 3, layer: "home" };
  const oracle = new Map();
  let falseNegatives = 0;
  let falseDeniesAfterWindow = 0;
  let falseDenies = 0;
  const base = Date.parse("2026-09-27T00:00:00.000Z");
  for (let i = 0; i < 100; i++) {
    const agent = `agent-${i % 3}`;
    const cwd = i % 5 === 0 ? null : `/scope-${i % 4}`;
    const toolName = ["Bash", "Read", "mcp:x.echo"][i % 3];
    const now = new Date(base + i * 2200 + (i % 17 === 0 ? 11_000 : 0));
    const key = JSON.stringify([agent, cwd, toolName]);
    const queue = oracle.get(key) ?? [];
    const lower = now.getTime() - rule.windowS * 1000;
    const before = queue.length;
    while (queue.length && queue[0] <= lower) queue.shift();
    const expired = before > queue.length;
    const expected = queue.length < rule.max;
    const actual = ledger.reserveToolRates({ now, agent, sessionId: `s-${i}`, cwd, toolName, rules: [rule] }).ok;
    if (expected) queue.push(now.getTime());
    oracle.set(key, queue);
    if (!expected && actual) falseNegatives++;
    if (expected && !actual) {
      falseDenies++;
      if (expired) falseDeniesAfterWindow++;
    }
  }
  ledger.close();

  const fixture = new Ledger(path);
  const tools = ["Bash", "Read", "Edit", "Write", "mcp:docs.search"];
  const agents = ["claude-code", "codex", "omp"];
  const scopes = ["/repo", "/repo/packages/a", "/other", null];
  const start = Date.parse("2026-09-26T00:00:00.000Z");
  const batch = [];
  const distribution = Object.fromEntries(tools.map((x) => [x, 0]));
  for (let i = 0; i < 100_000; i++) {
    const toolName = tools[Math.floor(random() * tools.length)];
    distribution[toolName]++;
    batch.push({ event: { agent: agents[i % agents.length], sessionId: `session-${i % 400}`, eventType: i % 23 === 0 ? "GateDecision" : "PostToolUse", toolName, cwd: scopes[i % scopes.length], payload: { i, ok: true } }, ts: new Date(start + i * 800).toISOString() });
  }
  fixture.appendMany(batch);
  const perfNow = new Date("2026-09-27T12:00:00.000Z");
  const perfRule = { ruleId: "perf-rule", windowS: 60, max: 1_000_000, layer: "home" };
  const countQuery = { since: new Date(perfNow.getTime() - 60_000).toISOString(), agent: "codex", cwd: "/repo", toolName: "Bash", ruleId: "perf-rule" };
  for (let i = 0; i < 25; i++) fixture.toolCountSince(countQuery);
  const timings = [];
  for (let i = 0; i < 1_000; i++) {
    const t0 = performance.now();
    if (i % 5 === 0) fixture.reserveToolRates({ now: new Date(perfNow.getTime() + i), agent: "codex", sessionId: "perf", cwd: "/repo", toolName: "Bash", rules: [perfRule] });
    else fixture.toolCountSince(countQuery);
    timings.push(performance.now() - t0);
  }
  const sqlite = new DatabaseSync(":memory:").prepare("select sqlite_version() as v").get().v;
  fixture.close();
  const median = percentile(timings, 0.5);
  const p95 = percentile(timings, 0.95);
  console.log(JSON.stringify({ node: process.version, sqlite, seed: SEED, fixture: { events: 100_000, tools: distribution, agents: agents.length, scopes: scopes.length }, correctness: { attempts: 100, falseNegatives, falseDenies, falseDeniesAfterWindow }, performance: { decisions: 1_000, reservations: 200, medianMs: Number(median.toFixed(3)), p95Ms: Number(p95.toFixed(3)), targetP95Ms: 5 } }, null, 2));
  if (falseNegatives || falseDeniesAfterWindow || p95 >= 5) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
