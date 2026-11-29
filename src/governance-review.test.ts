/**
 * Review findings on the governance-verb gate (PR #9): the second layer must
 * not accept "unknown" as the operator, the verb rule must survive ordinary
 * spellings, and the state files that change governance are guarded without a
 * verb. Every string is test DATA judged by decide(); nothing is run. Names
 * that would trip this machine's own gate are built from parts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { actorFromEnv, agentRefusal } from "./actor.ts";
import { Ledger } from "./ledger.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { rmTree } from "./fs.testkit.ts";

const OG = "open" + "gate";
const A = "approve 1a2b3c4d";
const bash = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });
const GOV = "Changes the gate's own governance";

// ── #9-1: the second layer ──────────────────────────────────────────────────

test("#9-1: actorFromEnv — a scrubbed environment without a terminal is `unknown`, never the operator", () => {
  assert.equal(actorFromEnv({}, false), "unknown");
  assert.equal(actorFromEnv({}, true), "operator");
  assert.equal(actorFromEnv({ CLAUDECODE: "1" }, true), "agent:claude-code");
});

test("#9-1: agentRefusal refuses unless the actor is exactly `operator`", () => {
  assert.equal(agentRefusal("x", {}, true), null, "operator terminal");
  assert.match(agentRefusal("x", {}, false) ?? "", /refused for unknown/, "scrubbed env, no terminal");
  assert.match(agentRefusal("x", { CLAUDECODE: "1" }, true) ?? "", /refused for agent:/, "agent env even with a terminal");
  assert.match(agentRefusal("x", {}, false) ?? "", /outside Claude Code/);
});

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const NONCE = "aabbccddeeff00112233aabb";
function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(CLAUDE|CODEX|OPENGATE_|GEMINI|CURSOR)/.test(k) && k !== "CLAUDECODE") env[k] = v;
  return env;
}
function sandbox() {
  const h = mkdtempSync(join(tmpdir(), "og-govrev-"));
  const base = { ...cleanEnv(), HOME: h, OPENGATE_HOME: h };
  const node = ["--disable-warning=ExperimentalWarning", cli];
  // no terminal on stdin: what `env -u …` from an agent's Bash tool looks like
  const run = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, [...node, ...args], { env: { ...base, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  // a real pseudo-terminal on stdin: the operator's own terminal
  const runTty = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, ...node, ...args], { env: { ...base, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  return { h, run, runTty };
}
function seedRequest(h: string): void {
  const l = new Ledger(join(h, "ledger.db"));
  try {
    l.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce: NONCE, expiresAt: Date.now() + 80_000, toolName: "Bash", summary: "a pending call", reason: "r" } });
  } finally { l.close(); }
}
const pending = (h: string) => { const l = new Ledger(join(h, "ledger.db")); try { return pendingApprovals(l).length; } finally { l.close(); } };

test("#9-1: `approve` with the agent variables removed (the agent variables deleted from the environment) and no terminal is refused and changes nothing", () => {
  const s = sandbox();
  try {
    seedRequest(s.h);
    for (const verb of ["approve", "deny"]) {
      const r = s.run({}, verb, NONCE.slice(0, 8));
      assert.equal(r.status, 2, `${verb}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /operator/i);
    }
    assert.equal(s.run({}, "approvals", "--watch").status, 2);
    assert.equal(pending(s.h), 1, "the ask is still waiting");
  } finally { rmTree(s.h); }
});

const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal (python3 pty does not exist on Windows)" };
test("#9-1: the operator's own terminal (a real tty, no agent variable) still answers", NO_PTY, () => {
  const s = sandbox();
  try {
    seedRequest(s.h);
    const r = s.runTty({}, "approve", NONCE.slice(0, 8));
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /approved aabbccdd: Bash/);
    assert.equal(pending(s.h), 0);
  } finally { rmTree(s.h); }
});

test("#9-1: policy — `env -u NAME … opengate approve` is asked", () => {
  for (const c of [
    `env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_ENTRYPOINT ${OG} ${A}`,
    `env -u CLAUDECODE ${OG} rule add 7`,
    `env -i PATH="$PATH" ${OG} ${A}`,
    `env FOO=bar -u CLAUDECODE ${OG} ${A}`,
    `env -uCLAUDECODE ${OG} ${A}`,
  ]) assert.equal(bash(c).reason, GOV, c);
});

// ── #9-2: spellings ─────────────────────────────────────────────────────────

test("#9-2: the verb rule survives ordinary spellings of the binary", () => {
  const spellings = [
    `"${OG}" ${A}`,
    `'${OG}' ${A}`,
    `open\\gate ${A}`,
    `\\${OG} ${A}`,
    `o''pengate ${A}`,
    `$(which ${OG}) ${A}`,
    `"$(command -v ${OG})" ${A}`,
    `env '-S${OG} ${A}'`,
    `node "$(npm root -g)/open-gate/dist/cli.js" ${A}`,
    `npm exec open-gate -- ${A}`,
    `bunx open-gate ${A}`,
    `pnpm dlx open-gate ${A}`,
    `script -q /dev/null ${OG} ${A}`,
    `nice ${OG} init --bin /usr/bin/true`,
    `watch -n1 ${OG} away off`,
    `env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID ${OG} ${A}`,
  ];
  for (const c of spellings) assert.equal(bash(c).reason, GOV, c);
});

test("#9-2: mentions of the verb stay data", () => {
  for (const c of [
    `grep -rn "${OG} init" docs/`,
    `cat > notes.md <<'MD'\n${OG} away on --for 2h\nMD`,
    `echo "see the ${OG} docs"`,
    `${OG} recall "approve flow"`,
    `${OG} approvals`,
  ]) assert.equal(bash(c).action, "allow", c);
});

// ── #9-3: state files that change governance ────────────────────────────────

const HOME_DIR = "/Users/x/.opengate/";
const STATE = ["away.json", "panel-presence.json", "ledger.db"].map((f) => HOME_DIR + f).concat(["/proj/.opengate-norecord"]);

test("#9-3: Write/Edit/MultiEdit of a governance state file is asked", () => {
  for (const f of STATE) {
    assert.equal(decide(DEFAULT_POLICY, "Write", { file_path: f, content: "{}" }).action, "ask", `Write ${f}`);
    assert.equal(decide(DEFAULT_POLICY, "Edit", { file_path: f, old_string: "a", new_string: "b" }).action, "ask", `Edit ${f}`);
    assert.equal(decide(DEFAULT_POLICY, "MultiEdit", { file_path: f, edits: [] }).action, "ask", `MultiEdit ${f}`);
  }
});

test("#9-3: shell writes into a governance state file are asked", () => {
  for (const f of STATE) {
    for (const c of [
      `printf '{}' > ${f}`,
      `echo x >> ${f}`,
      `cp /tmp/mine ${f}`,
      `mv /tmp/mine ${f}`,
      `cat /tmp/mine | tee ${f}`,
      `touch ${f}`,
      `sed -i '' 's/a/b/' ${f}`,
      `install -m 600 /tmp/mine ${f}`,
    ]) assert.equal(bash(c).action, "ask", c);
  }
  assert.equal(bash(`printf '{}' > "$OPENGATE_HOME/away.json"`).action, "ask");
});

test("#9-3: reading or copying FROM a governance state file stays free", () => {
  for (const c of [
    `cat ${HOME_DIR}away.json`,
    `cp ${HOME_DIR}ledger.db /tmp/backup.db`,
    `sqlite3 ${HOME_DIR}ledger.db "select count(*) from events"`,
    `ls -la ${HOME_DIR}`,
    `printf '{}' > /tmp/away.json`,
    `${OG} away status`,
  ]) assert.equal(bash(c).action, "allow", c);
  assert.equal(decide(DEFAULT_POLICY, "Read", { file_path: HOME_DIR + "away.json" }).action, "allow");
});

test("#9-3: a request to the local serve approve/deny route is asked", () => {
  const id = "ab".repeat(20);
  for (const c of [
    `curl -s http://127.0.0.1:8787/approve/${id}`,
    `curl -s "http://localhost:8787/deny/${id}"`,
    `wget -qO- http://127.0.0.1:8787/approve/${id}`,
    `http GET 127.0.0.1:8787/approve/${id}`,
    `curl -X POST http://[::1]:8787/approve/${id}`,
  ]) assert.equal(bash(c).action, "ask", c);
  for (const c of [
    "curl -s http://127.0.0.1:8787/api/overview",
    "curl -s https://api.github.com/approve/123",
  ]) assert.equal(bash(c).action, "allow", c);
});
