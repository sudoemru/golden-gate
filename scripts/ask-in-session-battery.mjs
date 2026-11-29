import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "../src/ledger.ts";
import { runGate } from "../src/gate.ts";
import { APPROVAL_TTL_MS, SessionApprovalStore } from "../src/session-approval.ts";

const dir = mkdtempSync(join(tmpdir(), "og-ask-session-battery-"));
const ledger = new Ledger(join(dir, "ledger.db"));
let now = Date.now();
let nextCode = 1200;
const store = new SessionApprovalStore(ledger, { now: () => now, randomInt: () => nextCode++ });
const policy = {
  version: 1,
  default: "allow",
  rules: [{ tool: "Bash", argMatches: { command: "^make\\s+deploy" }, action: "ask", reason: "Deployment needs approval" }],
};

const raw = (session, command, mode = "auto") => JSON.stringify({
  session_id: session,
  hook_event_name: "PreToolUse",
  cwd: "/work/project",
  tool_name: "Bash",
  tool_input: { command },
  permission_mode: mode,
});
const call = (session, command = "make deploy") => ({ agent: "claude-code", sessionId: session, cwd: "/work/project", toolName: "Bash", toolInput: { command } });
const decision = (out) => JSON.parse(out.stdout).hookSpecificOutput.permissionDecision;
const codeOf = (out) => JSON.parse(out.stdout).systemMessage.match(/onay (\d{4})/i)?.[1];
const gate = (session, command = "make deploy", extra = {}) => runGate(raw(session, command), { policy, ledger, sessionApprovals: store, ...extra });
const cli = join(import.meta.dirname, "..", "src", "cli.ts");
const submit = (session, prompt) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "hook"], {
  env: { ...process.env, OPENGATE_HOME: dir },
  input: JSON.stringify({ session_id: session, hook_event_name: "UserPromptSubmit", cwd: "/work/project", prompt }),
  encoding: "utf8",
});

const results = [];
const check = (name, ok) => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}`); };
const percentile95 = (samples) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];

try {
  const first = await gate("identical");
  const firstCode = codeOf(first);
  const submitted = submit("identical", `onay ${firstCode}`);
  const once = await gate("identical");
  check("identical retry after onay <code> passes once (1/1)", submitted.status === 0 && /recorded one-time approval/.test(submitted.stdout) && decision(once) === "allow");
  check("second use blocked", decision(await gate("identical")) === "deny");

  const different = await gate("different");
  store.approvePrompt({ agent: "claude-code", sessionId: "different", cwd: "/work/project", prompt: `approve ${codeOf(different)}` });
  check("different call blocked", decision(await gate("different", "make deploy --staging")) === "deny");

  const other = await gate("owner");
  store.approvePrompt({ agent: "claude-code", sessionId: "stranger", cwd: "/work/project", prompt: `onay ${codeOf(other)}` });
  check("other session blocked", decision(await gate("owner")) === "deny");

  const expiring = await gate("expired");
  store.approvePrompt({ agent: "claude-code", sessionId: "expired", cwd: "/work/project", prompt: `onay ${codeOf(expiring)}` });
  now += APPROVAL_TTL_MS + 1;
  check("expired code blocked", decision(await gate("expired")) === "deny");

  const voided = await gate("voided");
  const voidedCode = codeOf(voided);
  store.approvePrompt({ agent: "claude-code", sessionId: "voided", cwd: "/work/project", prompt: "onay 9001" });
  store.approvePrompt({ agent: "claude-code", sessionId: "voided", cwd: "/work/project", prompt: "approve 9002" });
  store.approvePrompt({ agent: "claude-code", sessionId: "voided", cwd: "/work/project", prompt: "onay 9003" });
  store.approvePrompt({ agent: "claude-code", sessionId: "voided", cwd: "/work/project", prompt: `onay ${voidedCode}` });
  check("three wrong codes void", decision(await gate("voided")) === "deny");

  let remoteCalls = 0;
  const remote = { available: () => true, ask: async () => { remoteCalls++; return { approved: true, via: "telegram", detail: "battery" }; } };
  const nonClaude = await runGate(raw("codex", "make deploy"), { policy, ledger, harness: "codex", sessionApprovals: store, approver: remote });
  check("non-Claude-Code harness unchanged", decision(nonClaude) === "allow" && remoteCalls === 1);
  const dialog = await runGate(raw("dialog", "make deploy", "default"), { policy, ledger, sessionApprovals: store });
  check("dialog-capable modes unchanged", decision(dialog) === "ask");

  const oldTs = new Date(now - APPROVAL_TTL_MS * 3).toISOString();
  ledger.appendMany(Array.from({ length: 100_000 }, (_, i) => ({
    event: { agent: "battery", sessionId: `history-${i % 50}`, eventType: "PostToolUse", toolName: "Read", payload: { i } },
    ts: oldTs,
    sourceUuid: `ask-session-perf-${i}`,
  })));
  const timings = { pending: [], approve: [], consume: [] };
  for (let i = 0; i < 100; i++) {
    const perfCall = call(`perf-${i}`, `make deploy ${i}`);
    let started = performance.now();
    const pending = store.pending(perfCall);
    timings.pending.push(performance.now() - started);
    started = performance.now();
    store.approvePrompt({ agent: "claude-code", sessionId: perfCall.sessionId, cwd: perfCall.cwd, prompt: `onay ${pending.code}` });
    timings.approve.push(performance.now() - started);
    started = performance.now();
    store.consume(perfCall);
    timings.consume.push(performance.now() - started);
  }
  const latency = Object.fromEntries(Object.entries(timings).map(([name, samples]) => [name, percentile95(samples)]));
  console.log(`PERF  100000 events p95 pending=${latency.pending.toFixed(2)} ms approve=${latency.approve.toFixed(2)} ms consume=${latency.consume.toFixed(2)} ms`);
  const slow = Object.entries(latency).filter(([, ms]) => ms >= 5);

  const surprises = results.filter((x) => !x.ok).length;
  console.log(`${surprises} surprises`);
  if (surprises || slow.length) process.exitCode = 1;
} finally {
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
}
