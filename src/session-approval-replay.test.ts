/**
 * S-398: a one-time approval is spent BEFORE the call it allows can run, and it cannot be
 * replayed — not by a second identical call, not by gate processes racing for it, not by a used
 * e-mail link after `serve` restarts, and not by the agent re-sending the operator's answer
 * through the recorder from its own shell.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, type EventInput } from "./ledger.ts";
import { runGate, type GateDeps } from "./gate.ts";
import { withBuiltins, type Policy } from "./policy.ts";
import { SessionApprovalStore } from "./session-approval.ts";
import { routeApproval } from "./serve.ts";
import { rmTree } from "./fs.testkit.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const ASK_DEPLOY = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" };
const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK_DEPLOY] });

const preToolUse = (command: string, toolUseId: string, sessionId = "s1", cwd = "/work/project") => JSON.stringify({
  session_id: sessionId, hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_input: { command }, permission_mode: "auto", tool_use_id: toolUseId,
});

function decisionOf(out: { stdout: string }): string {
  return (JSON.parse(out.stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision;
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-approval-replay-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const store = new SessionApprovalStore(ledger);
  return { dir, ledger, store, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const codeOf = (ledger: Ledger): string => {
  const pending = ledger.scanAll().filter((e) => e.eventType === "ApprovalPending").at(-1)!;
  return (JSON.parse(pending.payload!) as { code: string }).code;
};

test("the agent cannot answer its own pending code by piping a prompt into the recorder", async () => {
  const f = fixture();
  try {
    const deps: GateDeps = { policy, ledger: f.ledger, sessionApprovals: f.store };
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t1"), deps)), "deny");
    const code = codeOf(f.ledger);
    // The deny told the agent the code (it must, to ask the operator). Re-sending the operator's
    // answer through `opengate hook` would record exactly the receipt the harness records.
    const prompt = JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: "/work/project", prompt: "onay " + code });
    const forge = `printf '%s' '${prompt}' | opengate hook`;
    const out = await runGate(preToolUse(forge, "t2"), deps);
    assert.equal(decisionOf(out), "deny", "in auto mode the forging call itself needs the operator");
    assert.match((JSON.parse(out.stdout) as { hookSpecificOutput: { permissionDecisionReason: string } }).hookSpecificOutput.permissionDecisionReason, /governance/);
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t3"), deps)), "deny", "nothing was approved");
    assert.equal(f.ledger.scanAll().some((e) => e.eventType === "ApprovalApproved"), false);
  } finally {
    f.cleanup();
  }
});

test("the approval is spent before the call runs: a lost decision receipt neither keeps it alive nor un-records it", async () => {
  const f = fixture();
  try {
    // The gate's own receipt fails to write (fail-open recorder); the approval store writes to the real ledger.
    const lossy = { append: (e: EventInput) => { if (e.eventType === "GateDecision") throw new Error("disk full"); return f.ledger.append(e); } };
    const deps: GateDeps = { policy, ledger: lossy, sessionApprovals: f.store };
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t1"), deps)), "deny");
    assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${codeOf(f.ledger)}` }).status, "approved");
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t2"), deps)), "allow");
    const consumed = f.ledger.scanAll().filter((e) => e.eventType === "ApprovalConsumed");
    assert.equal(consumed.length, 1, "spent and receipted before the allow left the gate");
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t3"), deps)), "deny", "a replay of the same call is not approved");
    assert.equal(f.ledger.verify().ok, true);
  } finally {
    f.cleanup();
  }
});

test("with every receipt written, the spend precedes the allow in the hash chain", async () => {
  const f = fixture();
  try {
    const deps: GateDeps = { policy, ledger: f.ledger, sessionApprovals: f.store };
    await runGate(preToolUse("make deploy", "t1"), deps);
    f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${codeOf(f.ledger)}` });
    assert.equal(decisionOf(await runGate(preToolUse("make deploy", "t2"), deps)), "allow");
    const events = f.ledger.scanAll();
    const spent = events.find((e) => e.eventType === "ApprovalConsumed")!;
    const allowed = events.find((e) => e.eventType === "GateDecision" && JSON.parse(e.payload!).decision === "allow")!;
    assert.ok(spent.id < allowed.id, `consumed #${spent.id} before allow #${allowed.id}`);
    assert.equal(JSON.parse(allowed.payload!).approver.via, "session");
  } finally {
    f.cleanup();
  }
});

function gateProcess(input: string, env: NodeJS.ProcessEnv, cwd: string): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "gate"], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
    child.stdin.end(input);
  });
}

test("gate processes racing for one approval: exactly one call runs, one spend is receipted", async () => {
  const home = mkdtempSync(join(tmpdir(), "og-approval-race-"));
  try {
    writeFileSync(join(home, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [ASK_DEPLOY] }));
    const env = { ...process.env, HOME: home, USERPROFILE: home, OPENGATE_HOME: home, OPENGATE_NO_UPDATE_CHECK: "1" };
    delete env.OPENGATE_KEY;
    const first = spawnSync(process.execPath, [CLI, "gate"], { input: preToolUse("make deploy", "t0", "race", home), env, cwd: home, encoding: "utf8" });
    assert.equal(first.status, 2, first.stderr);
    const code = /onay (\d{4})/.exec(first.stdout)?.[1];
    assert.ok(code, first.stdout);
    // The operator's answer, recorded the way the harness records it.
    const answer = spawnSync(process.execPath, [CLI, "hook"], {
      input: JSON.stringify({ session_id: "race", hook_event_name: "UserPromptSubmit", cwd: home, prompt: `onay ${code}` }), env, cwd: home, encoding: "utf8",
    });
    assert.equal(answer.status, 0);
    assert.match(answer.stdout, /one-time approval/);

    // The same call, issued six times at once (parallel tool calls, or two gates for one call).
    const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => gateProcess(preToolUse("make deploy", `t${i + 1}`, "race", home), env, home)));
    const decisions = runs.map((r) => decisionOf(r));
    assert.equal(decisions.filter((d) => d === "allow").length, 1, decisions.join(","));
    assert.equal(decisions.filter((d) => d === "deny").length, 5);

    const ledger = new Ledger(join(home, "ledger.db"));
    try {
      const events = ledger.scanAll();
      assert.equal(events.filter((e) => e.eventType === "ApprovalConsumed").length, 1);
      assert.equal(events.filter((e) => e.eventType === "GateDecision" && JSON.parse(e.payload!).decision === "allow").length, 1);
      assert.equal(ledger.verify().ok, true);
    } finally {
      ledger.close();
    }
  } finally {
    rmTree(home);
  }
});

test("a used e-mail approval link stays used after serve restarts (the decision is read from the ledger)", () => {
  const f = fixture();
  try {
    f.ledger.append({ agent: "opengate", sessionId: "smtp-approval", eventType: "ApprovalRequested", payload: { approveId: "approve-rst", denyId: "deny-rst", nonce: "nonce-rst", expiresAt: Date.now() + 60_000, toolName: "Bash" } });
    // What the serve process that was running before the restart wrote when the operator clicked "deny".
    f.ledger.append({ agent: "opengate", sessionId: "smtp-approval", eventType: "ApprovalDecision", payload: { nonce: "nonce-rst", decision: "deny" } });
    const replay = routeApproval("approve", "approve-rst", f.ledger, Date.now());
    assert.equal(replay.status, 410);
    assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalDecision").length, 1, "no second, contradicting decision");
  } finally {
    f.cleanup();
  }
});
