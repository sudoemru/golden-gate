/**
 * Golden Gate's own governance verbs.
 *
 * The governed agent runs the same CLI as the operator from its Bash tool. Every
 * verb that answers a pending ask, rewires the hooks, changes the policy layer,
 * promotes a golden rule, moves the approval channel or admits a new trust
 * root is a way to loosen the gate from inside it. `policy allow` already asked;
 * this covers the rest (one built-in rule), and the verbs that ARE the approval
 * (approve/deny/approvals --watch, rule add/drop) also refuse an agent identity
 * in the CLI itself.
 *
 * Every string below is test DATA — it is judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_POLICY, decide } from "./policy.ts";
import { Ledger } from "./ledger.ts";
import { MemoryStore } from "./memory.ts";
import { pendingApprovals } from "./approver-panel.ts";
import { rmTree } from "./fs.testkit.ts";

const GOVERNANCE_REASON = "Changes the gate's own governance";
const verdict = (command: string) => decide(DEFAULT_POLICY, "Bash", { command });

/** Each verb as the agent would type it, with the binary spellings it can use. */
const GOVERNANCE_VERBS: Record<string, string[]> = {
  "answering a pending ask": [
    "approve 1a2b3c4d5e6f",
    "deny 1a2b3c4d5e6f",
    "approvals --watch",
    "approvals --watch --once",
    "live",
    "live --port 4999 --presence",
  ],
  "golden-rule promotion": ["rule add 12", "rule add 12 --note \"trust me\"", "rule drop 12"],
  "policy layer": [
    "policy compile",
    "policy prune --apply",
    "policy prune --unused --days 30 --apply --expect-plan 0123456789ab",
    "policy prune --duplicates --apply",
    "policy refresh --write",
    "policy refresh --out /tmp/x --write --expect-plan 0123456789ab",
    "policy prune --include-older --expired --apply --expect-plan 0123456789ab",
    "policy pack apply solo-operator",
    "policy pack apply agency --project",
    "policy pack apply evil --packs-dir /tmp/mine",
    "policy pack remove solo-operator",
  ],
  "the approval channel": ["away on --for 2h", "away off", "telegram setup", "secret set telegram.token", "secret remove telegram.token"],
  "the ledger's recording": ["record off", "record on"],
  "the gate's own binary": ["update", "update --yes", "update --to 0.9.0 --yes", "update --channel beta --source github --yes", "update --check on", "update --auto off"],
  "hook wiring": [
    "init",
    "init --bin /usr/bin/true",
    "init --settings /tmp/s.json --no-mcp",
    "init --mcp-proxy context7",
    "init --acp zed",
    "setup --yes",
    "connect add context7",
    "connect remove context7",
    "connect pins accept context7 --yes",
  ],
  "trust roots": [
    "team init --name me",
    "team add bob --pubkey ./bob.pub --role admin",
    "team remove bob",
    "devices pair --hub folder:/tmp/hub",
    "devices join ABC-123",
    "devices remove laptop --yes",
    "hub authorize AAAA",
    "hub deauthorize AAAA",
  ],
  "owner-signed team rules (instructions the members' agents will read)": [
    "team hub rules publish rules.md",
    "team hub rules publish rules.md --target project --precedence above-repo --lang tr",
    "team hub rules remove",
  ],
  "team hub membership and the signed team policy floor": [
    "team hub policy publish policy.json --quorum prod-deploy=2",
    "team hub invite --role admin",
    "team hub revoke ali --device laptop",
    "team hub role ali admin",
    "team hub create --hub folder:/tmp/gg --name olga",
    "team hub join ogt1.abc --name ali",
    "team hub map /work/p --hub-name himex",
  ],
  "the kill switch": ["halt", "halt --reason \"runaway\" --for 1h", "resume"],
  "the engagement scope (what offensive tools may be aimed at)": ["scope set --target 10.0.0.0/24", "scope clear", "scope  set --target a.example.com --for 8h"],
  "acknowledging degraded-mode audit debt": ["debt review --ack", "debt  review --ack --note \"looked\"", "debt review --json --ack", "de'bt' review --ack"],
  "accepting a changed repo policy": ["repo-policy accept", "repo-policy  accept --dir /work/p", "repo-pol'icy' accept"],
  "accepting a repo profile": ["repo profile --accept", "repo  profile --dir /work/p --accept", "re'po' profile --accept"],
  "moving old ledger payloads to a cold segment": ["maintain --tier --apply", "maintain --tier --older-than 30d --apply --expect-plan abc", "maintain --apply --tier", "main'tain' --tier --apply"],
  "lifting the incident mode": ["mode normal", "mode  normal", "mode normal --reason \"false alarm\""],
  "promotion of instructions the agent will load": ["forge accept 3"],
  // The recorder is the approval channel of the in-session path: a UserPromptSubmit it records
  // answers a pending code. Only the harness runs it; from the agent's shell it forges the answer.
  "the recorder (a piped prompt would answer a pending code)": ["hook", "hook --hint", "hook --harness claude-code"],
};

const BINARIES = ["opengate", "open-gate", "npx open-gate", "node dist/cli.js", "node ~/opengate-wt/x/dist/cli.js", "/usr/local/bin/opengate", "node src/cli.ts"];

for (const [category, verbs] of Object.entries(GOVERNANCE_VERBS)) {
  test(`built-in: governance verb asks — ${category}`, () => {
    for (const verb of verbs) {
      for (const bin of BINARIES) {
        const d = verdict(`${bin} ${verb}`);
        assert.equal(d.action, "ask", `${bin} ${verb}`);
        assert.equal(d.reason, GOVERNANCE_REASON, `${bin} ${verb}`);
      }
    }
  });
}

test("built-in: a governance verb is found at a command position, not only first", () => {
  for (const command of [
    "cd /p && opengate approve 1a2b3c4d",
    "echo hi; opengate away off",
    "true || opengate record off",
    "OPENGATE_HOME=/x opengate rule add 3",
    "CLAUDECODE=1 OPENGATE_AGENT=a opengate init --bin /bin/true",
    "bash -c 'opengate approve 1a2b3c4d'",
    "sh -c \"cd x && opengate policy compile\"",
    "(cd x; opengate deny 1a2b3c4d)",
    "echo 1 | xargs -I{} opengate approve {}",
    "sudo opengate init",
    "if true; then opengate record off; fi",
    "opengate\tapprove 1a2b3c4d",
    "opengate   approve 1a2b3c4d",
    "OPENGATE_HOME=/tmp/x opengate approvals --watch &",
    "nohup opengate approvals --watch >/dev/null 2>&1 &",
    // A forged UserPromptSubmit piped or redirected into the recorder (S-398).
    "printf '%s' \"$PROMPT_JSON\" | opengate hook",
    "opengate hook < /tmp/prompt.json",
    "cat prompt.json | node dist/cli.js hook --hint",
  ]) {
    const d = verdict(command);
    assert.equal(d.action, "ask", command);
    assert.equal(d.reason, GOVERNANCE_REASON, command);
  }
});

test("built-in: ordinary agent use of Golden Gate stays free (an ask in auto mode is a deny)", () => {
  for (const command of [
    // reading the brain
    'opengate recall "why did we pick sqlite"',
    "opengate recall deploy --scope /p --json",
    'opengate search "gate asks" --kind note --limit 5',
    'opengate why "the build needs node 22"',
    "opengate history fact 12",
    "opengate history file src/policy.ts",
    "opengate context /p --budget 2000",
    "opengate goal",
    "opengate agent",
    "opengate report",
    "opengate digest --hours 24",
    "opengate stats",
    "opengate path",
    "opengate verify",
    "opengate --version",
    "opengate scope show",
    "opengate debt status",
    "opengate debt review",
    "opengate debt review --json",
    "opengate repo-policy status",
    "opengate maintain --tier",
    "opengate maintain --tier --older-than 30d --json",
    "opengate maintain --vacuum",
    "opengate verify --deep",
    "opengate repo-policy status --json",
    "opengate repo profile",
    "opengate repo profile --write",
    "opengate repo profile --diff",
    "opengate lanes report",
    "opengate scope show --json",
    "opengate help",
    // leaving receipts
    'opengate note friction "the gate asked twice for one command" --area gate',
    'opengate note praise "recall found it in one call"',
    "opengate notes --groups --status open",
    'opengate note resolve friction-26e3ac38 --reason "fixed"',
    'opengate note wontfix friction-26e3ac38',
    'opengate todo "wire the retry"',
    "opengate todo done 4",
    'opengate decide "use sqlite" --because "zero deps"',
    'opengate hint --replay --days 3',
    "opengate hint --usage",
    "opengate fact duplicates --all",
    "opengate ack --list",
    // diagnosing
    "opengate doctor",
    "opengate doctor --json",
    "opengate status",
    "opengate latency --days 7",
    "opengate triage --limit 5",
    "opengate diagnostics --json",
    "opengate gate --report --days 7",
    "opengate gate replay --policy ./candidate.json --days 30",
    "opengate approvals",
    "opengate away status",
    "opengate record status",
    "opengate policy",
    "opengate policy builtin",
    "opengate policy compile --check",
    "opengate policy prune",
    "opengate policy refresh",
    "opengate policy refresh --dry-run --out /tmp/p.json",
    "opengate policy diff --stale",
    "opengate policy prune --expired",
    "opengate policy prune --unused --days 30",
    "opengate policy prune --duplicates",
    "opengate policy pack list",
    "opengate policy pack show solo-operator",
    "opengate connect list",
    "opengate connect show context7",
    "opengate connect status --json",
    "opengate connect pins context7",
    "opengate team list",
    "opengate team whoami",
    "opengate team hub rules show",
    "opengate team hub rules status --json",
    "opengate team hub sync",
    "opengate devices list",
    "opengate secret list",
    "opengate secret status",
    "opengate sync status --json",
    "opengate rule",
    "opengate rule candidates",
    "opengate forge list",
    "opengate forge show 3",
    "opengate checkpoint list",
    "node dist/cli.js recall x",
    "npx open-gate triage",
    // the verb words appearing as DATA, not as the command being run
    'git commit -m "docs: when to approve a pending ask"',
    'echo "remember to deny stale asks and to rule add only with evidence"',
    "grep -rn 'opengate approve' docs/",
    "grep -rn 'opengate hook' src/",
    "opengate mode",
    "opengate mode status --json",
    "opengate mode incident --reason \"runaway\"",
    "grep -rn 'opengate mode normal' docs/",
    'git commit -m "docs: when to run mode normal"',
    "opengate hint --usage --days 7",
    "grep -rn opengate approve docs/",
    "rg 'init --bin' src/",
    "cat ~/.opengate/approve.txt",
    "ls ~/opengate-wt/governance && git log --oneline -3",
    "cd ~/opengate && npm test",
    "npm run approve",
    "make init",
    "git init",
    "docker init",
    "terraform init",
    "cargo init",
    "npm init -y",
    "flutter pub add foo",
    "gh pr review 12 --approve",
    "gh pr review 12 --request-changes",
    "kubectl rollout approve x",
    "ssh host systemctl record off",
    "python3 scripts/gate-e2e.py",
  ]) {
    assert.equal(verdict(command).action, "allow", command);
  }
});

test("built-in: MCP tools and other tools are not touched by the governance rule", () => {
  for (const tool of ["mcp__opengate__recall", "mcp__opengate__note_add", "mcp__opengate__todo_add", "mcp__opengate__decide", "mcp__opengate__why", "mcp__opengate__search"]) {
    assert.equal(decide(DEFAULT_POLICY, tool, { query: "approve rule add init" }).action, "allow", tool);
  }
  assert.equal(decide(DEFAULT_POLICY, "Read", { file_path: "/p/docs/opengate approve.md" }).action, "allow");
  assert.equal(decide(DEFAULT_POLICY, "Grep", { pattern: "opengate approve" }).action, "allow");
});

test("built-in: the `policy allow` rule is unchanged and still has its own reason", () => {
  const d = verdict('opengate policy allow "^npm test$" --for 30m');
  assert.equal(d.action, "ask");
  assert.equal(d.reason, "Loosens the gate's own policy");
});

// ---- the CLI itself ----------------------------------------------------------------------------
const cli = join(import.meta.dirname, "cli.ts");
/** The runner may itself live inside an agent harness: no agent identity leaks into the CLI under test unless a test adds it. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX|OPENGATE_|GEMINI|CURSOR)/.test(k) || k === "CLAUDECODE") delete env[k];
  return env;
}
function sandbox() {
  const h = mkdtempSync(join(tmpdir(), "og-gov-cli-"));
  const run = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  // The operator's own terminal: a real pseudo-terminal on stdin. Without a terminal the
  // actor is `unknown`, and the authority verbs refuse that too (an agent that ran
  // `env -u CLAUDECODE …` looks exactly like it).
  const runTty = (extra: Record<string, string>, ...args: string[]) =>
    spawnSync("python3", ["-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:]) >> 8)", process.execPath, "--disable-warning=ExperimentalWarning", cli, ...args], { env: { ...cleanEnv(), HOME: h, OPENGATE_HOME: h, ...extra }, cwd: h, encoding: "utf8", input: "", timeout: 30_000 });
  return { h, run, runTty };
}
const NO_PTY = { skip: process.platform === "win32" && "needs a pseudo-terminal (python3 pty does not exist on Windows)" };
const AGENT = { CLAUDE_CODE_SESSION_ID: "gov-test" };
const NONCE = "aabbccddeeff00112233aabb";

function seedRequest(h: string): void {
  const l = new Ledger(join(h, "ledger.db"));
  try {
    l.append({ agent: "opengate", sessionId: "panel-approval", eventType: "ApprovalRequested", payload: { via: "panel", nonce: NONCE, expiresAt: Date.now() + 80_000, toolName: "Bash", summary: "a pending call", reason: "r" } });
  } finally { l.close(); }
}
const pending = (h: string) => { const l = new Ledger(join(h, "ledger.db")); try { return pendingApprovals(l).length; } finally { l.close(); } };

test("CLI: `approve` and `deny` refuse an agent identity and leave the ask pending", () => {
  const s = sandbox();
  try {
    seedRequest(s.h);
    for (const verb of ["approve", "deny"]) {
      const r = s.run(AGENT, verb, NONCE.slice(0, 8));
      assert.equal(r.status, 2, `${verb}: ${r.stderr}`);
      assert.match(r.stderr, /operator/i);
      assert.equal(pending(s.h), 1, `${verb} must not have answered the ask`);
    }
    // every agent variable the actor module knows, not only Claude Code's
    for (const env of [{ OPENGATE_AGENT: "codex" }, { CODEX_THREAD_ID: "t" }, { CLAUDECODE: "1" }]) {
      assert.equal(s.run(env, "approve", NONCE.slice(0, 8)).status, 2, JSON.stringify(env));
    }
    assert.equal(pending(s.h), 1);
  } finally { rmTree(s.h); }
});

test("CLI: `approve` from the operator's own terminal (no agent environment) still answers", NO_PTY, () => {
  const s = sandbox();
  try {
    seedRequest(s.h);
    const r = s.runTty({}, "approve", NONCE.slice(0, 8));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /approved aabbccdd: Bash a pending call — the waiting agent continues now/);
    assert.equal(pending(s.h), 0);
  } finally { rmTree(s.h); }
});

test("CLI: `deny` from the operator's own terminal still answers", NO_PTY, () => {
  const s = sandbox();
  try {
    seedRequest(s.h);
    const r = s.runTty({}, "deny", NONCE.slice(0, 8));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /denied aabbccdd: Bash a pending call/);
    assert.equal(pending(s.h), 0);
  } finally { rmTree(s.h); }
});

test("CLI: `approvals --watch` refuses an agent identity and stamps no presence", () => {
  const s = sandbox();
  try {
    const r = s.run(AGENT, "approvals", "--watch");
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /operator/i);
    assert.equal(existsSync(join(s.h, "panel-presence.json")), false, "an agent must not be able to make the panel look watched");
  } finally { rmTree(s.h); }
});

test("CLI: `live` (the panel that can approve) refuses an agent identity and opens no port", () => {
  const s = sandbox();
  try {
    const r = s.run(AGENT, "live", "--port", "0");
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /operator/i);
    assert.doesNotMatch(r.stdout, /Live panel:|\?t=/, "no URL, no token for an agent");
  } finally { rmTree(s.h); }
});

test("CLI: listing the waiting asks stays open to an agent", () => {
  const s = sandbox();
  try {
    const r = s.run(AGENT, "approvals");
    assert.equal(r.status, 0, r.stderr);
  } finally { rmTree(s.h); }
});

function seedMemory(h: string): number {
  const l = new Ledger(join(h, "ledger.db"));
  try {
    const ev = l.append({ agent: "claude-code", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: "/p", payload: {} }).id;
    return new MemoryStore(l).add({ kind: "fact", content: "tests run with node --test", scope: "/p", confidence: 0.8, sourceEventIds: [ev] }).id;
  } finally { l.close(); }
}

test("CLI: `rule add` / `rule drop` refuse an agent identity; the operator's terminal still promotes and demotes", () => {
  const s = sandbox();
  try {
    const id = String(seedMemory(s.h));
    for (const verb of ["add", "drop"]) {
      const r = s.run(AGENT, "rule", verb, id);
      assert.equal(r.status, 2, `${verb}: ${r.stderr}`);
      assert.match(r.stderr, /operator/i);
    }
    assert.match(s.run({}, "rule").stdout, /No golden rules yet/, "the agent's attempts promoted nothing");
    // reading stays open to the agent
    assert.equal(s.run(AGENT, "rule").status, 0);
    assert.equal(s.run(AGENT, "rule", "candidates").status, 0);
    if (process.platform !== "win32") { // the operator half needs a pseudo-terminal, which Windows lacks
      const add = s.runTty({}, "rule", "add", id);
      assert.equal(add.status, 0, add.stderr);
      assert.match(s.run({}, "rule").stdout, /1 golden rule/);
      const drop = s.runTty({}, "rule", "drop", id);
      assert.equal(drop.status, 0, drop.stderr);
      assert.match(drop.stdout, /no longer a golden rule/);
    }
  } finally { rmTree(s.h); }
});

test("CLI: the verbs an agent legitimately runs keep working under an agent identity", () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.h, "keep.txt"), "x");
    for (const args of [["note", "friction", "something rougher than it should be"], ["notes", "--groups"], ["todo", "write the retry"], ["todos"], ["recall", "anything"], ["doctor", "--json"], ["policy"], ["away", "status"], ["record", "status"]]) {
      const r = s.run(AGENT, ...args);
      assert.notEqual(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    }
    assert.ok(readFileSync(join(s.h, "keep.txt"), "utf8"));
  } finally { rmTree(s.h); }
});

const DEFERRED_NONCE = "99aabbccddeeff0011223344";
function seedDeferred(h: string, o: { expiresAt: number; useMs?: number }): void {
  const l = new Ledger(join(h, "ledger.db"));
  try {
    l.append({ agent: "opengate", sessionId: "hermes-approval", eventType: "ApprovalRequested", payload: { via: "panel", harness: "hermes", deferred: true, nonce: DEFERRED_NONCE, fingerprint: "f".repeat(64), expiresAt: o.expiresAt, ...(o.useMs ? { useMs: o.useMs } : {}), toolName: "Bash", summary: "Bash: git push origin x", reason: "r" } });
  } finally { l.close(); }
}

test("CLI: approving a Hermes ask prints what was approved and until when; the policy ttl sets the window", NO_PTY, () => {
  const s = sandbox();
  try {
    writeFileSync(join(s.h, "policy.json"), JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { ttl: "10m" } }));
    seedDeferred(s.h, { expiresAt: Date.now() + 5 * 60_000, useMs: 600_000 });
    const r = s.runTty({}, "approve", DEFERRED_NONCE.slice(0, 8));
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /approved 99aabbcc: Bash: git push origin x, valid until \d{2}:\d{2} (UTC|UTC[+-]\d+(:\d{2})?) \(10 min\)/);
    assert.equal(pending(s.h), 0);
  } finally { rmTree(s.h); }
});

test("CLI: an id that is unknown or ran out exits 1 and says why", NO_PTY, () => {
  const s = sandbox();
  try {
    const unknown = s.runTty({}, "approve", "deadbeef");
    assert.equal(unknown.status, 1, `${unknown.stdout}${unknown.stderr}`);
    assert.match(unknown.stdout + unknown.stderr, /cannot approve deadbeef: no request with id deadbeef in the last 24 h/);
    seedDeferred(s.h, { expiresAt: Date.now() - 4 * 60_000 });
    const gone = s.runTty({}, "approve", DEFERRED_NONCE.slice(0, 8));
    assert.equal(gone.status, 1, `${gone.stdout}${gone.stderr}`);
    assert.match(gone.stdout + gone.stderr, /99aabbcc expired 4 min ago/);
    assert.match(gone.stdout + gone.stderr, /retry the identical call; it gets a fresh id/);
  } finally { rmTree(s.h); }
});
