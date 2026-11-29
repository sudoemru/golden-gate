import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { RETRY_WINDOW, failed, friction, programOf, renderFriction } from "./friction.ts";
import { rmTree } from "./fs.testkit.ts";

function build(spec: Array<{ s?: string; tool?: string; input?: unknown; response?: unknown; ts?: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "og-fric-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  spec.forEach((x, i) =>
    ledger.append(
      {
        agent: "claude-code",
        sessionId: x.s ?? "s1",
        eventType: "PostToolUse",
        toolName: x.tool ?? "Bash",
        cwd: "/p",
        payload: { tool_input: x.input ?? { command: "npm test" }, tool_response: x.response },
      },
      { ts: x.ts ?? `2026-08-01T10:00:${String(i).padStart(2, "0")}.000Z`, sourceUuid: `u${i}` },
    ),
  );
  const events = ledger.scanAll();
  ledger.close();
  rmTree(dir);
  return events;
}

const one = (response: unknown) => build([{ response }])[0]!;

test("an error string in place of a result is a failure", () => {
  assert.equal(failed(one("Error: command not found: opengate")), true);
  assert.equal(failed(one("error: no such file")), true);
});

test("output that merely CONTAINS the word error is not a failure", () => {
  // Otherwise every grep for "error" and every passing test suite that prints
  // the word would be counted as a broken call.
  assert.equal(failed(one({ stdout: "0 errors, 12 warnings" })), false);
  assert.equal(failed(one("all good, no error found")), false);
});

test("stderr is deliberately NOT a failure signal", () => {
  // Measured on the real ledger: every successful shell call on this machine
  // writes "Shell cwd was reset to ..." to stderr. Using it would mark 656
  // successes as failures.
  assert.equal(failed(one({ stdout: "n=15 median=52ms", stderr: "\nShell cwd was reset to /Users/x" })), false);
});

test("explicit error and interrupt flags count", () => {
  assert.equal(failed(one({ is_error: true })), true);
  assert.equal(failed(one({ interrupted: true })), true);
});

test("a call with no response at all is not a failure", () => {
  assert.equal(failed(one(undefined)), false);
});

test("a failure followed soon by another go at the same thing counts as retried", () => {
  const r = friction(build([
    { tool: "Bash", input: { command: "npm test" }, response: "Error: nope" },
    { tool: "Bash", input: { command: "npm test" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.failures, 1);
  assert.equal(r.retried, 1);
});

test("a failure with no later attempt is a failure but not a retry", () => {
  // Giving up is different from struggling, and the report should not blur them.
  const r = friction(build([
    { tool: "Bash", input: { command: "npm test" }, response: "Error: nope" },
    { tool: "Read", input: { file_path: "/p/a.ts" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.failures, 1);
  assert.equal(r.retried, 0);
});

test("a later attempt in a DIFFERENT session is not a retry", () => {
  const r = friction(build([
    { s: "a", tool: "Bash", input: { command: "npm test" }, response: "Error: nope" },
    { s: "b", tool: "Bash", input: { command: "npm test" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.retried, 0);
});

test("a much later attempt is not a retry either", () => {
  // "Ever again in this session" scored 95% of failures as retried on real
  // data, which is a property of long sessions rather than a finding.
  const filler = Array.from({ length: RETRY_WINDOW + 2 }, () => ({ tool: "Read", input: { file_path: "/p/z.ts" }, response: { stdout: "ok" } }));
  const r = friction(build([
    { tool: "Bash", input: { command: "npm test" }, response: "Error: nope" },
    ...filler,
    { tool: "Bash", input: { command: "npm test" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.failures, 1);
  assert.equal(r.retried, 0);
});

test("the first nearby success records how the failure was resolved, redacted and clipped", () => {
  const key = "sk-proj-" + "abcdef1234567890abcdef";
  const r = friction(build([
    { tool: "Bash", input: { command: "mysql broken" }, response: "Error: nope" },
    { tool: "Read", input: { file_path: "/p/a.ts" }, response: { stdout: "ok" } },
    { tool: "Bash", input: { command: `mysql ${"x".repeat(90)} ${key} ${"y".repeat(80)}` }, response: { stdout: "ok" } },
    { tool: "Bash", input: { command: "mysql later-success" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.items[0]!.resolvedBy?.eventId, 3);
  assert.ok((r.items[0]!.resolvedBy?.example.length ?? 0) <= 110);
  assert.doesNotMatch(r.items[0]!.resolvedBy?.example ?? "", /abcdef1234567890/);
  assert.match(r.items[0]!.resolvedBy?.example ?? "", /\[redacted\]/);
  assert.match(renderFriction(r), /resolved by:/);
});

test("a success outside the retry window or in another session is not a resolution", () => {
  const filler = Array.from({ length: RETRY_WINDOW }, () => (
    { s: "a", tool: "Read", input: { file_path: "/p/z.ts" }, response: { stdout: "ok" } }
  ));
  const r = friction(build([
    { s: "a", tool: "Bash", input: { command: "mysql broken" }, response: "Error: nope" },
    ...filler,
    { s: "a", tool: "Bash", input: { command: "mysql too-late" }, response: { stdout: "ok" } },
    { s: "b", tool: "Bash", input: { command: "mysql other-session" }, response: { stdout: "ok" } },
  ]));
  assert.equal(r.items[0]!.resolvedBy, undefined);
});

test("unrelated shell failures do not collapse into one bucket", () => {
  // Measured: keying by tool name alone put 287 unrelated shell failures under
  // a single line, which reads as one thing failing 287 times.
  const r = friction(build([
    { input: { command: "npm test" }, response: "Error: a" },
    { input: { command: "git push" }, response: "Error: b" },
    { input: { command: "sqlite3 db .tables" }, response: "Error: c" },
  ]));
  assert.equal(r.items.length, 3, r.items.map((i) => i.key).join(", "));
});

test("the same program failing repeatedly DOES group", () => {
  const r = friction(build([
    { input: { command: "npm test -- --grep a" }, response: "Error: a" },
    { input: { command: "npm test -- --grep b" }, response: "Error: b" },
  ]));
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0]!.failures, 2);
});

test("an env prefix does not become the program name", () => {
  const r = friction(build([
    { input: { command: "NODE_ENV=test npm run build" }, response: "Error: a" },
    { input: { command: "npm run build" }, response: "Error: b" },
  ]));
  assert.equal(r.items.length, 1, r.items.map((i) => i.key).join(", "));
});

test("repeated failures of the same thing group together", () => {
  const r = friction(build([
    { input: { command: "cat /p/x.ts" }, response: "Error: no such file" },
    { input: { command: "cat /p/x.ts" }, response: "Error: no such file" },
    { input: { command: "cat /p/x.ts" }, response: { stdout: "content" } },
  ]));
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0]!.failures, 2);
  assert.equal(r.items[0]!.sessions, 1);
});

test("the example carries no secrets", () => {
  const r = friction(build([
    { input: { command: "curl -H 'Authorization: Bearer sk-ant-api03-" + "REALSECRETVALUE' https://x" }, response: "Error: 401" },
  ]));
  assert.doesNotMatch(r.items[0]!.example, /REALSECRETVALUE/);
});

test("the report explains why stderr is not used", () => {
  // If this reasoning ever disappears, someone will "improve" the detector by
  // adding stderr and quietly triple the failure count with successes.
  const out = renderFriction(friction(build([{ response: "Error: nope" }])));
  assert.match(out, /stderr is NOT used/);
});

test("a clean window says so instead of printing an empty table", () => {
  assert.match(renderFriction(friction(build([{ response: { stdout: "ok" } }]))), /Nothing failed/);
});

test("cd and env prefixes are not the program", () => {
  // Measured: keying by the literal first word put 129 unrelated chained
  // commands under `cd` — the same artefact, one level down.
  assert.equal(programOf('cd "/a/b" && grep -n x file'), "grep");
  assert.equal(programOf("NODE_ENV=test npm run build"), "npm");
  assert.equal(programOf("cd /a; sqlite3 db .tables"), "sqlite3");
  assert.equal(programOf("/usr/local/bin/node dist/cli.js"), "node");
  assert.equal(programOf("cd /a"), "", "a bare cd is not work");
});

test("commands that only share a cd prefix stay separate", () => {
  const r = friction(build([
    { input: { command: 'cd "/p" && npm test' }, response: "Error: a" },
    { input: { command: 'cd "/p" && git push' }, response: "Error: b" },
  ]));
  assert.equal(r.items.length, 2, r.items.map((i) => i.key).join(", "));
});

test("the example is a legible line, not a JSON dump", () => {
  // This text exists to jog the operator's memory in the closeout prompt.
  // Measured on a real session, dumping tool_input printed 160 characters of
  // escaped JavaScript, which jogs nothing.
  const r = friction(build([
    { tool: "mcp__Claude_Browser__javascript_tool",
      input: { action: "javascript_exec", text: "const input=document.querySelector('input')" },
      response: "Error: nope" },
  ]));
  const ex = r.items[0]!.example;
  assert.doesNotMatch(ex, /[{}]/, ex);
  assert.match(ex, /javascript_exec/);
  assert.ok(ex.length < 60, ex);
});

test("the example names the first step that is WORK, not the cd in front of it", () => {
  // The closeout's first live run printed three "roughest" lines and every one
  // of them was `cd ~/opengate`, which jogs nothing. programOf already skipped
  // cd when grouping; the example did not.
  const r = friction(build([
    { input: { command: 'cd "/p" && echo "=== audit ===" \n grep -rn x .' }, response: "Error: nope" },
  ]));
  assert.match(r.items[0]!.example, /^echo/);
  assert.doesNotMatch(r.items[0]!.example, /^cd /);
});

test("a command that is only a cd still shows something", () => {
  const r = friction(build([{ input: { command: "cd /nowhere" }, response: "Error: no such file" }]));
  assert.equal(r.items[0]!.example, "cd /nowhere");
});


test("a secret near the clip boundary is masked, not bisected into the report", () => {
  // Every pattern in redact.ts is length-gated: a provider key needs 16+
  // characters to look like one. Clipping first can cut a key below that
  // threshold, and its head then survives into `opengate friction` and into
  // the closeout prompt. Mask first, shorten the already-safe text.
  const key = "sk-ant-api03-" + "B".repeat(60);
  const r = friction(build([
    { input: { command: "echo " + "p".repeat(95) + " && curl -H 'Authorization: Bearer " + key + "' https://x" },
      response: "Error: 401" },
  ]));
  const ex = r.items[0].example;
  assert.doesNotMatch(ex, /sk-ant-api03-B/, ex);
  assert.doesNotMatch(ex, /BBBB/, ex);
});

test("programOf looks past scaffolding to the program doing the work, and falls back when there is none", () => {
  assert.equal(programOf('echo "== build"; npm run build'), "npm");
  assert.equal(programOf("set -e\nexport FOO=1\ncd ~/x && git status"), "git");
  assert.equal(programOf("m=0.5; S=/tmp/x node script.mjs"), "node");
  assert.equal(programOf('echo "only a heading"'), "echo");
  assert.equal(programOf("cd ~/x && export A=1"), "export");
  assert.equal(programOf("FOO=1 BAR=2 /usr/bin/rsync -a a b"), "rsync");
});

test("programOf reads through shell grammar: a loop is about what it runs", () => {
  assert.equal(programOf("for m in 0.5 0.6; do node src/cli.ts fact duplicates --min $m; done"), "node");
  assert.equal(programOf("if grep -q x file; then echo yes; fi"), "grep");
  assert.equal(programOf("while read l; do curl -s $l; done < urls.txt"), "read");
  assert.equal(programOf("! test -f x && touch x"), "test");
});

test("a PostToolUseFailure row is a failure, and friction counts it as a call", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-fric-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (let i = 0; i < 2; i++) {
    ledger.append({
      agent: "claude-code", sessionId: "s1", eventType: "PostToolUseFailure", toolName: "Bash", cwd: "/p",
      payload: { tool_input: { command: "npm test" }, tool_use_error: { type: "execution_error", message: "Command failed with exit code 1" } },
    }, { ts: `2026-08-01T10:00:0${i}.000Z`, sourceUuid: `f${i}` });
  }
  const events = ledger.scanAll();
  ledger.close();
  rmTree(dir);
  assert.equal(failed(events[0]!), true);
  const r = friction(events);
  assert.equal(r.calls, 2);
  assert.equal(r.failures, 2);
});
