import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { closeoutDecision, closeoutHeadless, MIN_EVENTS_TO_OWE } from "./notes.ts";
import { rmTree } from "./fs.testkit.ts";

// Ledger note #286: the Stop-hook closeout must not hold unattended runs open.

test("closeoutHeadless reads the markers Claude Code puts in a hook's environment", () => {
  assert.equal(closeoutHeadless({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" }), true);
  assert.equal(closeoutHeadless({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), true);
  assert.equal(closeoutHeadless({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }), true);
  assert.equal(closeoutHeadless({ CLAUDE_CODE_SESSION_ATTENDED: "0" }), true);
  assert.equal(closeoutHeadless({ CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" }), false);
  assert.equal(closeoutHeadless({ CLAUDE_CODE_ENTRYPOINT: "cli" }), false);
  assert.equal(closeoutHeadless({}), false, "no marker = stays interactive, as before");
});

test("OPENGATE_CLOSEOUT=off always opts out, =on always forces the block", () => {
  assert.equal(closeoutHeadless({ OPENGATE_CLOSEOUT: "off" }), true);
  assert.equal(closeoutHeadless({ OPENGATE_CLOSEOUT: " OFF " }), true);
  assert.equal(closeoutHeadless({ OPENGATE_CLOSEOUT: "on", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), false);
});

test("closeoutDecision: a headless session with many events is not blocked", () => {
  const d = closeoutDecision({ sessionId: "s1", events: MIN_EVENTS_TO_OWE * 20, alreadyNoted: false, headless: true });
  assert.deepEqual(d, { block: false, reason: "headless" });
  assert.equal(closeoutDecision({ sessionId: "s1", events: MIN_EVENTS_TO_OWE * 20, alreadyNoted: false }).block, true);
});

// ── the hook as a real process ───────────────────────────────────────────────

const cli = join(import.meta.dirname, "cli.ts");

function session(opts: { prompted: boolean; events?: number }) {
  const home = mkdtempSync(join(tmpdir(), "og-closeout-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  if (opts.prompted) ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "UserPromptSubmit", payload: { prompt: "do it" } });
  for (let i = 0; i < (opts.events ?? 30); i++) {
    ledger.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Read", payload: { i } });
  }
  ledger.close();
  const stop = (extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, "closeout"], {
    input: JSON.stringify({ session_id: "s1", hook_event_name: "Stop" }),
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1", ...extra },
  });
  return { stop, cleanup: () => rmTree(home) };
}

test("process: an interactive session is blocked once, then released", () => {
  const s = session({ prompted: true });
  const first = s.stop({ CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_SESSION_ATTENDED: "1" });
  assert.equal(first.status, 2, first.stderr);
  assert.match(first.stderr, /opengate note friction/);
  assert.equal(s.stop({ CLAUDE_CODE_ENTRYPOINT: "cli" }).status, 0, "asks once per session");
  s.cleanup();
});

test("process: a print-mode session (sdk-cli, unattended) with many events is not blocked", () => {
  const s = session({ prompted: true });
  const r = s.stop({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli", CLAUDE_CODE_SESSION_ATTENDED: "0" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  s.cleanup();
});

test("process: OPENGATE_CLOSEOUT=off releases an interactive-looking session", () => {
  const s = session({ prompted: true });
  assert.equal(s.stop({ OPENGATE_CLOSEOUT: "off" }).status, 0);
  s.cleanup();
});

test("process: a session that never received a prompt (codex exec style) is not blocked", () => {
  const s = session({ prompted: false });
  assert.equal(s.stop({}).status, 0);
  s.cleanup();
});

test("process: OPENGATE_CLOSEOUT=on still blocks a headless-looking session", () => {
  const s = session({ prompted: false });
  assert.equal(s.stop({ OPENGATE_CLOSEOUT: "on", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }).status, 2);
  s.cleanup();
});
