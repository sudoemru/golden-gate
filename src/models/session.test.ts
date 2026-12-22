/**
 * What a "session" is for the per-session money ceiling (session.ts): one agent session, or one terminal — not a day
 * of terminal use. Temp OPENGATE_HOME only; no network; no key (the CLI calls here are refused before any socket).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger } from "../ledger.ts";
import { rmTree } from "../fs.testkit.ts";
import { reserveModelSpend } from "./budget.ts";
import { homeModelsPath, parseHomeModels, SUGGESTED_USD_LIMITS } from "./config.ts";
import { cliSessionId, mcpSessionId, processStart } from "./session.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const TODAY = new Date().toISOString().slice(0, 10);
const start = (pid: number): string | null => `9${pid}`;

test("a harness session id wins; an agent without one shares a session per agent; a plain terminal is its parent process", () => {
  assert.equal(cliSessionId({ CLAUDE_CODE_SESSION_ID: "abc" }, { ppid: 7, startOf: start }), "abc");
  assert.equal(cliSessionId({ CODEX_THREAD_ID: "t-1" }, { ppid: 7, startOf: start }), "t-1");
  // An agent environment with no session id: one bucket per agent, whatever process asks — a subshell is not a new session.
  const agentEnv = { OPENGATE_AGENT: "hermes" };
  assert.equal(cliSessionId(agentEnv, { ppid: 7, startOf: start }), "agent:hermes");
  assert.equal(cliSessionId(agentEnv, { ppid: 8, startOf: start }), "agent:hermes");
  // No agent environment: the process that ran us — the terminal's shell.
  assert.equal(cliSessionId({}, { ppid: 7, startOf: start }), "term:7.97");
  assert.notEqual(cliSessionId({}, { ppid: 7, startOf: start }), cliSessionId({}, { ppid: 8, startOf: start }), "another terminal is another session");
  assert.notEqual(cliSessionId({}, { ppid: 7, startOf: () => "1" }), cliSessionId({}, { ppid: 7, startOf: () => "2" }), "a recycled pid is not the same session");
  assert.equal(cliSessionId({}, { ppid: 7, startOf: () => null }), "term:7", "no start time on this platform: the pid alone (the strict direction)");
  assert.notEqual(cliSessionId({}, { ppid: 7, startOf: start }), "cli", "terminal calls no longer share one fixed session");
});

test("the MCP server's session is the harness's id, else the server process itself", () => {
  assert.equal(mcpSessionId({ CLAUDE_SESSION_ID: "s" }, { pid: 5, startOf: start }), "s");
  assert.equal(mcpSessionId({}, { pid: 5, startOf: start }), "mcp:5.95");
});

test("processStart: stable for a live process, null for one that is not there", { skip: process.platform !== "linux" }, () => {
  const a = processStart(process.pid);
  assert.match(a ?? "", /^\d+$/);
  assert.equal(processStart(process.pid), a);
  assert.equal(processStart(0), null);
  assert.equal(processStart(2 ** 22 + 12345), null);
});

test("budget: one terminal's session ceiling does not charge another terminal; the day ceiling covers both", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-session-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const caps = { perCallUsd: 0.02, perSessionUsd: 0.03, perDayUsd: 0.05 };
    const reserve = (ppid: number) => {
      const sessionId = cliSessionId({}, { ppid, startOf: start });
      return reserveModelSpend(ledger, { caps, callCap: 100, worstUsd: 0.02, priceAsOf: TODAY, sessionId, event: { agent: "t", sessionId, payload: {} } });
    };
    assert.equal(reserve(100).ok, true);
    const again = reserve(100);
    assert.ok(!again.ok && again.why === "usd-session", "the same terminal: its second call passes the session ceiling");
    assert.equal(reserve(200).ok, true, "another terminal has its own session ceiling");
    const third = reserve(300);
    assert.ok(!third.ok && third.why === "usd-day", "a third terminal is stopped by the day ceiling, which counts every session");
  } finally { ledger.close(); rmTree(dir); }
});

function run(cmd: string, args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stderr: string }> {
  return new Promise((done, fail) => {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPENGATE_|CLAUDE|CODEX|HERMES|ANTHROPIC|OPENAI|OPENROUTER|GEMINI|CURSOR)/.test(k) && !/proxy/i.test(k)) base[k] = v;
    const child = spawn(cmd, args, { cwd, env: { ...base, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? -1, stderr }));
  });
}

test("CLI: two asks from one parent process are one session; an ask from another parent is another; an agent environment shares one", { skip: process.platform === "win32" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-session-cli-"));
  try {
    const home = join(dir, "home"), cwd = join(dir, "proj");
    mkdirSync(home); mkdirSync(cwd);
    // A remote provider with no key stored: every ask is refused (code "key") before any socket, and leaves a receipt.
    writeFileSync(homeModelsPath(home), JSON.stringify({
      version: 1, providers: { claude: { kind: "anthropic", baseUrl: "https://api.anthropic.com", scope: ["*"], prices: { asOf: TODAY, perMTok: { "fake-claude": { in: 3, out: 15 } } } } },
      aliases: { smart: ["claude/fake-claude"] }, limits: { perCallUsd: 0.05, perSessionUsd: 0.1, perDayUsd: 0.2 },
    }), { mode: 0o600 });
    const env = { OPENGATE_HOME: home, OPENGATE_MODEL_KEY_STORE: "file", OPENGATE_NO_UPDATE_CHECK: "1" };
    const askArgs = [CLI, "ask", "--model", "smart", "2+2?"];
    for (let i = 0; i < 2; i++) { const r = await run(process.execPath, askArgs, env, cwd); assert.equal(r.code, 2, r.stderr); }
    // Through a shell that stays the parent (two commands, so it cannot exec the first in place).
    const viaShell = await run("/bin/sh", ["-c", '"$0" "$@"; exit $?', process.execPath, ...askArgs], env, cwd);
    assert.equal(viaShell.code, 2, viaShell.stderr);
    for (let i = 0; i < 2; i++) { const r = await run("/bin/sh", ["-c", '"$0" "$@"; exit $?', process.execPath, ...askArgs], { ...env, OPENGATE_AGENT: "hermes" }, cwd); assert.equal(r.code, 2, r.stderr); }
    const ledger = new Ledger(join(home, "ledger.db"));
    try {
      const ids = ledger.scanAll().filter((e) => e.eventType === "ModelCallRefused").map((e) => e.sessionId);
      assert.equal(ids.length, 5);
      assert.match(ids[0]!, new RegExp(`^term:${process.pid}(\\.\\d+)?$`), "the session is the process that ran opengate");
      assert.equal(ids[1], ids[0], "the same parent: the same session");
      assert.match(ids[2]!, /^term:\d+/);
      assert.notEqual(ids[2], ids[0], "another parent process: another session");
      assert.deepEqual(ids.slice(3), ["agent:hermes", "agent:hermes"], "an agent without a session id cannot get a new session from a new shell");
    } finally { ledger.close(); }
  } finally { rmTree(dir); }
});

test("models.json without money limits is refused, and the refusal carries a block that can be pasted as it is", () => {
  const remote = { kind: "anthropic", baseUrl: "https://api.anthropic.com", scope: ["*"], prices: { asOf: TODAY, perMTok: { m: { in: 3, out: 15 } } } };
  const without = parseHomeModels({ version: 1, providers: { p: remote } });
  assert.ok(!without.ok);
  const line = without.problems.find((p) => /money limits that YOU write/.test(p)) ?? "";
  assert.match(line, /no built-in default, so this file is refused/);
  const block = /"limits": (\{[^}]*\})/.exec(line)?.[1] ?? "";
  assert.deepEqual(JSON.parse(block), SUGGESTED_USD_LIMITS, "the block is valid JSON holding the suggestion");
  const pasted = parseHomeModels({ version: 1, providers: { p: remote }, limits: JSON.parse(block) as Record<string, number> });
  assert.ok(pasted.ok, "the file with the pasted block is accepted");
});
