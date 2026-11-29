import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rmTree } from "./fs.testkit.ts";

/**
 * The real `opengate mcp-proxy` / `opengate acp-proxy` processes honour OPENGATE_DECIDE_DEADLINE_MS the way
 * `opengate gate` does: a user rule that backtracks exponentially is cut at the shortened deadline, the call is
 * denied, and the receipt names that deadline. (The in-process behaviour is in mcp-proxy.test.ts / acp-proxy.test.ts.)
 */
const CLI = join(import.meta.dirname, "cli.ts");
// `(a+)+$`: exponential on `aaaa…b`. Built by concatenation so no scanner reads this file as carrying it.
const CATASTROPHIC = "(a" + "+)" + "+$";
const HOSTILE = "a".repeat(48) + "b";

const MCP_UPSTREAM = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ran" }] } }) + "\\n");
  }
});
`;

const ACP_AGENT = `
let buf = "";
let next = 1000;
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) handle(JSON.parse(line));
  }
});
function handle(m) {
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) { const r = waiting.get(m.id); if (r) { waiting.delete(m.id); r(m); } return; }
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "1", agentCapabilities: {} } });
  if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
  if (m.method === "session/prompt") {
    const id = next++;
    waiting.set(id, (r) => send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", permission: r.result || r.error || null } }));
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s1",
      toolCall: { toolCallId: "t1", kind: "execute", title: "run it", rawInput: { command: m.params.prompt } },
      options: [{ optionId: "allow-1", name: "Allow", kind: "allow_once" }, { optionId: "reject-1", name: "Reject", kind: "reject_once" }] } });
  }
}
`;

/** A proxy process speaking newline-delimited JSON-RPC on its stdio; `waitFor` resolves on the reply with that id. */
function startProxy(home: string, args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: { ...process.env, HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", OPENGATE_DECIDE_DEADLINE_MS: "1500" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const got: Array<Record<string, unknown>> = [];
  let buf = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (c: string) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) got.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c: string) => { stderr += c; });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  // Longer than the deadline plus its slack below: a loaded runner is slow, not wrong.
  const waitFor = (id: number, ms = 40_000) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const m = got.find((x) => x.id === id && (x.result !== undefined || x.error !== undefined));
      if (m) return resolve(m);
      if (Date.now() - t0 > ms) return reject(new Error(`no reply to ${id}; stderr: ${stderr}`));
      setTimeout(tick, 10);
    };
    tick();
  });
  const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
  const stop = async () => { child.stdin.end(); await exited; };
  return { send, waitFor, stop };
}

function lastGateDecision(home: string): Record<string, unknown> {
  const db = new DatabaseSync(join(home, "ledger.db"));
  try {
    const row = db.prepare("SELECT payload FROM events WHERE event_type = 'GateDecision' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    return JSON.parse(row.payload) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

test("opengate mcp-proxy cuts a catastrophic user rule at OPENGATE_DECIDE_DEADLINE_MS and denies", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-proxy-deadline-"));
  try {
    const upstream = join(home, "upstream.mjs");
    writeFileSync(upstream, MCP_UPSTREAM);
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow", toolManifestChange: "allow", mcpUpstreams: { up: [process.execPath, upstream] },
      rules: [{ tool: "mcp:up.echo", argMatches: { text: CATASTROPHIC }, action: "allow", reason: "user rule" }],
    }));
    const p = startProxy(home, ["mcp-proxy", "--name", "up"]);
    try {
      const t0 = performance.now();
      p.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "up.echo", arguments: { text: HOSTILE } } });
      const res = await p.waitFor(1);
      const took = performance.now() - t0;
      assert.equal((res.error as { code: number }).code, -32000);
      assert.match((res.error as { message: string }).message, /timed out after 1500 ms — denied to stay closed/);
      assert.ok(took < 1_500 + 20_000, `answered after ${Math.round(took)} ms`);
    } finally {
      await p.stop();
    }
    const receipt = lastGateDecision(home);
    assert.equal(receipt.decision, "deny");
    assert.equal((receipt.timeout as { ms: number }).ms, 1500);
  } finally {
    rmTree(home);
  }
});

test("opengate acp-proxy cuts a catastrophic user rule at OPENGATE_DECIDE_DEADLINE_MS and answers deny", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-proxy-deadline-"));
  try {
    const agent = join(home, "agent.mjs");
    writeFileSync(agent, ACP_AGENT);
    writeFileSync(join(home, "policy.json"), JSON.stringify({
      version: 1, default: "allow", acpAgents: { ed: [process.execPath, agent] },
      rules: [{ tool: "acp:execute", argMatches: { rawInput: CATASTROPHIC }, action: "allow", reason: "user rule" }],
    }));
    const p = startProxy(home, ["acp-proxy", "--name", "ed"]);
    try {
      p.send({ jsonrpc: "2.0", id: 1, method: "initialize" });
      await p.waitFor(1);
      p.send({ jsonrpc: "2.0", id: 2, method: "session/new" });
      await p.waitFor(2);
      const t0 = performance.now();
      p.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: HOSTILE } });
      const res = await p.waitFor(3);
      const took = performance.now() - t0;
      assert.deepEqual((res.result as { permission: { outcome: unknown } }).permission.outcome, { outcome: "selected", optionId: "reject-1" });
      assert.ok(took < 1_500 + 20_000, `answered after ${Math.round(took)} ms`);
    } finally {
      await p.stop();
    }
    const receipt = lastGateDecision(home);
    assert.equal(receipt.decision, "deny");
    assert.equal(receipt.relayed_to_editor, false);
    assert.equal((receipt.timeout as { ms: number }).ms, 1500);
  } finally {
    rmTree(home);
  }
});
