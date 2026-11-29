import { test } from "node:test";
import assert from "node:assert/strict";
import { agentSpecMatches, deviceLabel, formatAgentId, parseAgentId } from "./agent-id.ts";
import { agentIdentity, harnessFromEnv } from "./agents.ts";
import { decide, DEFAULT_POLICY, type Policy } from "./policy.ts";

test("kimlik biçimi: ad = harness ise kısa, değilse harness/ad@cihaz", () => {
  assert.equal(formatAgentId("codex", "codex", "laptop"), "codex@laptop");
  assert.equal(formatAgentId("claude-code", "reviewer", "laptop"), "claude-code/reviewer@laptop");
  assert.deepEqual(parseAgentId("claude-code/reviewer@laptop"), { name: "reviewer", harness: "claude-code", device: "laptop", id: "claude-code/reviewer@laptop" });
  assert.equal(parseAgentId("codex@box")?.name, "codex");
  assert.equal(parseAgentId("reviewer"), null);
  assert.equal(parseAgentId("a@B C"), null);
});

test("aygıt etiketi OPENGATE_DEVICE'ı kullanır, geçersizse ana makine adına düşer", () => {
  assert.equal(deviceLabel({ OPENGATE_DEVICE: "mac-mini" }), "mac-mini");
  assert.match(deviceLabel({ OPENGATE_DEVICE: "Bad Label!" }), /^[a-z0-9][a-z0-9-]*$/);
});

test("kimlik ortamdan türer: harness + cihaz + isteğe bağlı ad", () => {
  const a = agentIdentity({ OPENGATE_AGENT: "reviewer", OPENGATE_HARNESS: "codex", OPENGATE_DEVICE: "box" });
  assert.equal(a.id, "codex/reviewer@box");
  assert.equal(agentIdentity({ OPENGATE_DEVICE: "box" }).id, "claude-code@box");
  assert.equal(harnessFromEnv({ OPENGATE_AGENT: "gemini" }), "gemini");
  assert.equal(harnessFromEnv({ OPENGATE_AGENT: "x1", CODEX_HOME: "/h" }), "codex");
  assert.equal(harnessFromEnv({ OPENGATE_AGENT: "x1" }), "other");
});

test("politika özelliği: ad, tam kimlik, harness:, @cihaz eşleşir; düz ad eski çağıranlarla da çalışır", () => {
  const who = "codex/reviewer@box";
  assert.ok(agentSpecMatches("reviewer", who));
  assert.ok(agentSpecMatches("codex/reviewer@box", who));
  assert.ok(agentSpecMatches("harness:codex", who));
  assert.ok(agentSpecMatches("@box", who));
  assert.ok(!agentSpecMatches("harness:claude-code", who));
  assert.ok(!agentSpecMatches("@other", who));
  assert.ok(!agentSpecMatches("codex@box", who)); // farklı ad
  assert.ok(agentSpecMatches("reviewer", "reviewer")); // eski çağıran: yalnız ad
  assert.ok(!agentSpecMatches("harness:codex", "reviewer"));
  assert.ok(!agentSpecMatches("reviewer", undefined));
});

test("decide(): harness: kuralı yalnız o harness'e uygulanır", () => {
  const policy: Policy = { ...DEFAULT_POLICY, rules: [
    { tool: "Bash", argMatches: { command: "^echo hi$" }, action: "deny", reason: "codex konuşamaz", agent: "harness:codex" },
    ...DEFAULT_POLICY.rules,
  ] };
  const input = { command: "echo hi" };
  assert.equal(decide(policy, "Bash", input, undefined, "codex@box").action, "deny");
  assert.notEqual(decide(policy, "Bash", input, undefined, "claude-code@box").action, "deny");
  assert.notEqual(decide(policy, "Bash", input, undefined, "codex").action, "deny");
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { AgentStore, renderAgents, seenIdentities } from "./agents.ts";
import { parseClaudeHook } from "./hook.ts";
import { rmTree } from "./fs.testkit.ts";

test("SessionStart kimliği damgalar; agent/log/stats aynı kimliği gösterir", () => {
  const home = mkdtempSync(join(tmpdir(), "og-agent-id-"));
  const env = { OPENGATE_HOME: home, OPENGATE_AGENT: "codex", OPENGATE_DEVICE: "box", OPENGATE_HARNESS: "codex" };
  const event = parseClaudeHook(JSON.stringify({ hook_event_name: "SessionStart", session_id: "s1", cwd: "/p" }), env)!;
  assert.deepEqual(event.payload, { ident: "codex@box" });
  assert.equal(parseClaudeHook(JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s1" }), env)!.payload, undefined);
  const ledger = new Ledger(join(home, "ledger.db"));
  ledger.append(event);
  ledger.append({ agent: "codex", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", cwd: "/p" });
  assert.equal(seenIdentities(ledger.database).get("codex"), "codex@box");
  const seen = new AgentStore(ledger).seen(ledger.scanAll());
  assert.equal(seen[0]!.id, "codex@box");
  assert.match(renderAgents(seen), /name\s+id\s+harness/);
  ledger.close();
  const run = (...a: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...a], { encoding: "utf8", env: { ...process.env, OPENGATE_HOME: home } });
  assert.match(run("log").stdout, /codex@box/);
  assert.match(run("stats").stdout, /codex@box\s+2/);
  assert.match(run("log", "--agent", "codex@box").stdout, /codex@box/);
  rmTree(home);
});
