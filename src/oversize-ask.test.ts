/**
 * beta.10 (audit follow-up, Medium): the decision on a huge input is BOUNDED. Beyond a size cap the gate does not
 * analyse at all: it answers `ask` at once (fail-closed - in a mode that cannot show the question it is a deny), so a
 * hostile or accidental 8 MB call costs milliseconds, not the seconds of regex work it used to.
 * All strings below are test DATA.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runGate, MAX_COMMAND_CHARS, MAX_BODY_CHARS } from "./gate.ts";
import { DEFAULT_POLICY } from "./policy.ts";
import { buildOutput, parsePreToolUse } from "./gate-io.ts";

const gate = (tool: string, input: unknown, mode = "default") =>
  runGate(JSON.stringify({ session_id: "s", cwd: "/tmp/p", hook_event_name: "PreToolUse", permission_mode: mode, tool_name: tool, tool_input: input }),
    { policy: DEFAULT_POLICY, io: { parse: parsePreToolUse, render: buildOutput }, env: { OPENGATE_AGENT: "oversize" } });
const dec = (o: { stdout: string }): string => JSON.parse(o.stdout).hookSpecificOutput?.permissionDecision ?? "allow";
const reason = (o: { stdout: string }): string => JSON.parse(o.stdout).hookSpecificOutput?.permissionDecisionReason ?? "";

const MB = 1024 * 1024;

test("caps are the documented values", () => {
  assert.equal(MAX_COMMAND_CHARS, 1024 * 1024);
  assert.equal(MAX_BODY_CHARS, 4 * MB);
});

test("an 8 MiB command / file body / edit is an ask decided in well under 200 ms, in every spelling", async () => {
  await gate("Bash", { command: "echo warm" }); // JIT + policy compile are not what is measured
  const cases: Array<[string, unknown]> = [
    ["Bash", { command: "echo " + "a".repeat(8 * MB) }],
    ["Bash", { command: "echo " + "ab cd; ".repeat(Math.floor((8 * MB) / 7)) }],
    ["Bash", "echo " + "a".repeat(8 * MB)],
    ["shell", { cmd: "echo " + "a".repeat(8 * MB) }],
    ["Bash", { command: ["echo", "a".repeat(8 * MB)] }],
    ["Write", { file_path: "/tmp/p/big.txt", content: "hello world\n".repeat(Math.floor((8 * MB) / 12)) }],
    ["Edit", { file_path: "/tmp/p/big.txt", old_string: "a", new_string: "b".repeat(8 * MB) }],
  ];
  for (const [tool, input] of cases) {
    // Best of three (#351): the suite runs files in parallel and one scheduling stall on a loaded host
    // read 259 ms for the same call. Analysing the input (seconds of regex work, the regression this
    // guards) is slow on every try; a stalled runner is slow on one.
    let ms = Infinity;
    for (let attempt = 0; attempt < 3 && ms >= 200; attempt++) {
      const t = performance.now();
      const o = await gate(tool, input);
      ms = Math.min(ms, performance.now() - t);
      assert.equal(dec(o), "ask", `${tool}: ${reason(o)}`);
      assert.match(reason(o), /too large to analyse/);
    }
    assert.ok(ms < 200, `${tool} took ${Math.round(ms)} ms (best of 3)`);
  }
});

test("fail-closed: where the harness cannot show the question, the oversize call is a deny", async () => {
  const o = await gate("Bash", { command: "echo " + "a".repeat(8 * MB) }, "dontAsk");
  assert.equal(dec(o), "deny");
  assert.match(reason(o), /too large to analyse/);
});

test("just under the caps the call is still analysed normally; just over is an ask", async () => {
  assert.equal(dec(await gate("Bash", { command: "echo " + "a".repeat(400_000) })), "allow", "the harness contract: 400 KB of padding is still analysed");
  assert.equal(dec(await gate("Bash", { command: "echo " + "a".repeat(MAX_COMMAND_CHARS - 100) })), "allow");
  assert.equal(dec(await gate("Bash", { command: "echo " + "a".repeat(MAX_COMMAND_CHARS + 1) })), "ask");
  assert.equal(dec(await gate("Write", { file_path: "/tmp/p/b.txt", content: "a".repeat(2 * MB) })), "allow", "a big file body below the body cap is judged normally");
  assert.equal(dec(await gate("Write", { file_path: "/tmp/p/b.txt", content: "a".repeat(MAX_BODY_CHARS + 1) })), "ask");
});

test("a small call is still judged by the rules, as before the cap", async () => {
  assert.equal(dec(await gate("Write", { file_path: "/tmp/p/.env", content: "X=1" })) !== "allow", true);
});
