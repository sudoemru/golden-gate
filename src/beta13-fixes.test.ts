/**
 * 0.9.0-beta.13 field findings (07.11): env-prefixed commands bypassed the self-governance asks (#213), the agent
 * identity could be forged with OPENGATE_AGENT, a rule without `tool` never matched, quoted note text triggered the
 * `opengate update` ask, a private-repo update said nothing about a token, and a Hermes request expired in 10 minutes
 * under `approvals.ttl: 30m`. Every command string here is test DATA, judged by decide(), never run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY, decide, parsePolicyText, policyFileProblems, withBuiltins, type Policy, type Rule } from "./policy.ts";
import { maskDataArguments } from "./command-code.ts";
import { agentIdentity, agentName, bindHarnessIdentity } from "./agents.ts";
import { agentSpecMatches } from "./agent-id.ts";
import { UpdateError, findRelease, privateRepoHint } from "./self-update.ts";
import { APPROVAL_PENDING_DEFAULT_MS, approvalPendingMs, parseApprovalPending, sanitizeApprovals, approvalsProblem } from "./approval-ttl.ts";
import { deferredWindowsFor } from "./deferred-approval.ts";

const bash = (command: string, policy: Policy = DEFAULT_POLICY) => decide(policy, "Bash", { command }).action;

// ── (1) #213: prefixes in front of a governance verb ─────────────────────────
const UPD = "opengate update --to 0.9.0-beta.13 --yes";
const PREFIXED = [
  `GH_TOKEN=$(gh auth token) ${UPD}`,
  `GH_TOKEN=\`gh auth token\` ${UPD}`,
  `GH_TOKEN="$(gh auth token)" ${UPD}`,
  `X="a b" ${UPD}`,
  `X='a b' ${UPD}`,
  `FOO=1 BAR=2 ${UPD}`,
  `FOO=1 BAR="x y" BAZ=$(echo z w) ${UPD}`,
  `env X=1 ${UPD}`,
  `env -i X=1 ${UPD}`,
  `env -u HOME ${UPD}`,
  `sudo -E ${UPD}`,
  `sudo -E -u root X=1 ${UPD}`,
  `command ${UPD}`,
  `command -p ${UPD}`,
  `exec ${UPD}`,
  `nohup ${UPD}`,
  `nohup env X=1 ${UPD} &`,
  `time ${UPD}`,
  `time -p ${UPD}`,
  `nice -n 5 ${UPD}`,
  `timeout 60 ${UPD}`,
  `X=1 env Y=2 sudo -E nohup time ${UPD}`,
  `a[0]=x ${UPD}`,
  `FOO+=x ${UPD}`,
  `echo hi; GH_TOKEN=$(gh auth token) ${UPD}`,
  `true && GH_TOKEN=$(gh auth token) ${UPD}`,
  `(GH_TOKEN=$(gh auth token) ${UPD})`,
  `if true; then GH_TOKEN=$(gh auth token) ${UPD}; fi`,
  `bash -c 'GH_TOKEN=$(gh auth token) ${UPD}'`,
  `>/dev/null GH_TOKEN=$(gh auth token) ${UPD}`,
  `npx --yes opengate update --yes`,
  `unbuffer ${UPD}`,
];

test("#213: every prefix form of a governance verb asks, like the bare form", () => {
  assert.equal(bash(UPD), "ask");
  for (const c of PREFIXED) assert.equal(bash(c), "ask", c);
});

test("#213: other governance verbs behind a spaced assignment ask too", () => {
  for (const verb of ["approve abcd1234", "deny abcd1234", "away off", "halt", "init --bin /tmp/x", "rule drop 3", "policy allow x"]) {
    assert.equal(bash(`TOKEN=$(gh auth token) opengate ${verb}`), "ask", verb);
  }
});

test("#213: a user rule written ^opengate … is applied behind the same prefixes (all Bash rules, not only built-ins)", () => {
  const user: Policy = withBuiltins({ version: 1, default: "allow", rules: [
    { tool: "Bash", argMatches: { command: "^opengate vault " }, action: "ask", reason: "vault" },
    { tool: "Bash", argMatches: { command: "^kubectl delete " }, action: "deny", reason: "k8s" },
  ] } as Policy);
  assert.equal(bash("opengate vault open", user), "ask");
  for (const c of [
    "GH=$(gh auth token) opengate vault open", "FOO=1 BAR=2 opengate vault open", "env X=1 opengate vault open",
    "sudo -E opengate vault open", "command opengate vault open", "exec opengate vault open", "nohup opengate vault open",
    "time opengate vault open", "X='a b' opengate vault open",
  ]) assert.equal(bash(c, user), "ask", c);
  for (const c of ["A=$(x y) kubectl delete ns prod", "env A=1 kubectl delete ns prod", "sudo kubectl delete ns prod"]) {
    assert.equal(bash(c, user), "deny", c);
  }
});

test("#213: harmless prefixed commands stay free", () => {
  for (const c of ["GH_TOKEN=$(gh auth token) gh pr list", "FOO=1 BAR=2 ls -la", "env X=1 node --version", "sudo -E apt list", "time make", "nohup sleep 1 &"]) {
    assert.equal(bash(c), "allow", c);
  }
});

test("#213: padding with many harmless prefixed commands cannot push the real one past the line cap", () => {
  const pad = Array.from({ length: 80 }, (_, i) => `A${i}=1 echo-${i}`).join("; ");
  assert.notEqual(bash(`${pad}; GH=$(x y) ${UPD}`), "allow");
});

test("#213: prefix resolution stays linear on 200 KB of hostile input", () => {
  const shapes: Record<string, string> = {
    assigns: "A=1 ".repeat(50_000) + "ls",
    envs: "env ".repeat(50_000) + "ls",
    subs: "A=$(x y) ".repeat(20_000) + "ls",
    sudo: "sudo -E ".repeat(25_000) + "ls",
    semis: "A=1;".repeat(50_000) + UPD,
    quotes: "echo '" + "a; ".repeat(60_000) + "'",
    quotesDq: 'echo "' + "a; ".repeat(60_000) + '"',
    noteMany: "opengate note x 'a;b' ; ".repeat(8_000),
    parens: "(".repeat(100_000),
    pipes: "|".repeat(100_000),
    mixed: "env A=1 time nohup ".repeat(10_000) + "ls",
  };
  for (const [name, command] of Object.entries(shapes)) {
    const t0 = performance.now();
    bash(command);
    const ms = performance.now() - t0;
    if (process.env.OG_TIMES) console.log(name, Math.round(ms));
    assert.ok(ms < 8_000, `${name}: ${Math.round(ms)} ms for ${command.length} chars`);
  }
});

// ── (4) quoted data of a data command is not a command ───────────────────────
test("#216: the text of a note, a commit message or an echo that NAMES a governance command is data", () => {
  for (const c of [
    "opengate note bug 'beta.12: `opengate update` bypassed (env prefix)'",
    'opengate note bug "see: opengate update; then x"',
    "opengate note bug 'a && opengate update --yes'",
    'opengate note bug "run (opengate update) soon"',
    "opengate todo add 'later: opengate approve abcd1234 | tee'",
    "opengate decide 'never run; opengate away off'",
    `git commit -m "fix: opengate update ask"`,
    "git commit -m 'a; opengate update b'",
    `git commit -am "x && opengate approve 1" 2>&1`,
    `echo "a && opengate update"`,
    "echo 'a | opengate halt'",
    `printf '%s\\n' 'x; opengate init'`,
    "GH=1 opengate note bug 'x; opengate update'",
    // an escaped quote inside a double-quoted string does not end it: all of this is one string
    `echo "a\\"; opengate update --yes; echo \\""`,
  ]) assert.equal(bash(c), "allow", c);
});

test("#216: real chained or substituted commands next to quoted data still ask", () => {
  for (const c of [
    "opengate note bug 'x' ; opengate update --yes",
    `git commit -m "ok" && opengate update --yes`,
    `echo "x" | opengate update --yes`,
    `echo "$(opengate update --yes)"`,
    "echo \"`opengate update --yes`\"",
    `opengate note bug "$(opengate update --yes)"`,
    `opengate note bug "x" $(opengate update --yes)`,
    `git commit -m "x" -m "$(opengate approve 1)"`,
    `echo 'x'; opengate update`,
    `echo 'x' & opengate update`,
    `echo "opengate update --yes" | sh`,
    `echo 'opengate update --yes' | bash`,
    `printf '%s' 'opengate update' | sh`,
    `echo "x" > /tmp/s.sh; opengate update`,
    // the comment hides an apostrophe; the next line is a real command
    "echo hi # it's\nopengate update --yes",
    "echo hi # \"x\nopengate update --yes",
    // an escaped quote does not open a string
    "echo \\'; opengate update --yes",
    // ANSI-C quoting is not read: from there on nothing is masked
    "echo $'a\\'; opengate update --yes'",
    // unterminated quote: not masked
    "echo 'x; opengate update --yes",
    // a data command whose output is piped or redirected is not masked
    `echo 'x; opengate update' | sh`,
    `echo 'x; opengate update' > run.sh`,
    // bash -c is not a data command
    `bash -c "opengate update --yes"`,
    `sh -c 'echo ok; opengate update --yes'`,
  ]) assert.equal(bash(c), "ask", c);
});

test("maskDataArguments only blanks quoted text of a data command and never changes the length", () => {
  const cases = [
    "opengate note bug 'a; opengate update' ; opengate update",
    `echo "a && b" && ls "c; d"`,
    "git commit -m 'x'; git push 'y; z'",
    "no quotes here; opengate update",
  ];
  for (const c of cases) assert.equal(maskDataArguments(c).length, c.length, c);
  assert.equal(maskDataArguments("echo 'ab' ; ls 'cd'"), "echo '__' ; ls 'cd'");
  assert.equal(maskDataArguments("no quotes"), "no quotes");
});

// ── (2) identity is bound to the harness that delivered the call ─────────────
test("identity: OPENGATE_AGENT naming another harness is a forgery; the delivering harness wins and the claim is kept", () => {
  const env: Record<string, string | undefined> = { OPENGATE_AGENT: "hermes", OPENGATE_HARNESS: "hermes" };
  const claimed = bindHarnessIdentity("claude-code", env);
  assert.equal(claimed, "hermes");
  assert.equal(agentName(env), "claude-code");
  assert.equal(env.OPENGATE_AGENT_CLAIMED, "hermes");
  const id = agentIdentity(env);
  assert.equal(id.harness, "claude-code");
  assert.equal(id.name, "claude-code");
  // a rule scoped to hermes does not apply to the forger…
  assert.equal(agentSpecMatches("hermes", id.id), false);
  assert.equal(agentSpecMatches("harness:hermes", id.id), false);
  // …and a rule scoped to the real delivering harness does
  assert.equal(agentSpecMatches("harness:claude-code", id.id), true);
});

test("identity: the harness flag overrides OPENGATE_HARNESS; an agreeing label and a persona label are kept", () => {
  const a: Record<string, string | undefined> = { OPENGATE_HARNESS: "codex" };
  assert.equal(bindHarnessIdentity("hermes", a), null);
  assert.equal(agentName(a), "hermes", "unset label: the harness name");
  assert.equal(agentIdentity(a).harness, "hermes");
  const b: Record<string, string | undefined> = { OPENGATE_AGENT: "hermes" };
  assert.equal(bindHarnessIdentity("hermes", b), null);
  assert.equal(agentName(b), "hermes");
  const c: Record<string, string | undefined> = { OPENGATE_AGENT: "emru-fable" };
  assert.equal(bindHarnessIdentity("hermes", c), null);
  assert.equal(agentName(c), "emru-fable");
  assert.equal(agentIdentity(c).harness, "hermes");
  assert.equal(c.OPENGATE_AGENT_CLAIMED, undefined);
  for (const forged of ["codex", "cursor", "mcp-proxy", "other", "gemini"]) {
    const e: Record<string, string | undefined> = { OPENGATE_AGENT: forged };
    assert.equal(bindHarnessIdentity("hermes", e), forged, forged);
    assert.equal(agentName(e), "hermes");
  }
  // a stale claim from an earlier call in a warm process is cleared
  const d: Record<string, string | undefined> = { OPENGATE_AGENT_CLAIMED: "codex" };
  bindHarnessIdentity("hermes", d);
  assert.equal(d.OPENGATE_AGENT_CLAIMED, undefined);
});

test("identity: a deny rule for agent hermes applies to hermes and cannot be dodged — nor aimed at others — by the variable", () => {
  const policy = withBuiltins({ version: 1, default: "allow", rules: [{ tool: "Bash", agent: "hermes", argMatches: { command: "^deploy" }, action: "deny" }] } as Policy);
  const asHermes: Record<string, string | undefined> = { OPENGATE_AGENT: "hermes" };
  bindHarnessIdentity("hermes", asHermes);
  const forger: Record<string, string | undefined> = { OPENGATE_AGENT: "hermes" };
  bindHarnessIdentity("claude-code", forger);
  const other: Record<string, string | undefined> = {};
  bindHarnessIdentity("claude-code", other);
  const d = (e: Record<string, string | undefined>) => decide(policy, "Bash", { command: "deploy prod" }, undefined, agentIdentity(e).id).action;
  assert.equal(d(asHermes), "deny");
  assert.equal(d(forger), "allow", "the forger is judged as the harness that delivered it");
  assert.equal(d(other), "allow");
  // the reverse: an allow scoped to hermes is not granted to a claude-code call claiming to be hermes
  const allowFor: Policy = withBuiltins({ version: 1, default: "ask", rules: [{ tool: "Bash", agent: "hermes", argMatches: { command: "^deploy" }, action: "allow" }] } as Policy);
  const da = (e: Record<string, string | undefined>) => decide(allowFor, "Bash", { command: "deploy prod" }, undefined, agentIdentity(e).id).action;
  assert.equal(da(asHermes), "allow");
  assert.equal(da(forger), "ask");
});

// ── (3) a rule without `tool` ────────────────────────────────────────────────
const file = (rules: unknown[]) => JSON.stringify({ version: 1, default: "allow", rules });

test("a rule without tool: ask/deny apply to every tool, allow/route are dropped, and the file check says so", () => {
  const text = file([
    { argMatches: { "": "vault" }, action: "ask", reason: "vault 1" },
    { argMatches: { command: "secret-thing" }, action: "deny", reason: "vault 2" },
    { argMatches: { command: ".*" }, action: "allow", reason: "everything" },
    { tool: "", argMatches: { command: "x" }, action: "ask" },
    { tool: 5, argMatches: { command: "numeric" }, action: "deny" },
  ]);
  const p = withBuiltins(parsePolicyText(text)!);
  assert.equal(decide(p, "Bash", { command: "mount vault" }).action, "ask");
  assert.equal(decide(p, "Read", { file_path: "/x/vault/a" }).action, "ask", "every tool, not only Bash — a tightening that is too wide costs a click");
  assert.equal(decide(p, "Bash", { command: "cat secret-thing" }).action, "deny");
  assert.equal(decide(p, "Bash", { command: "numeric" }).action, "deny");
  assert.equal(decide(p, "Bash", { command: "ls" }).action, "allow", "the toolless allow did NOT become an allow-everything rule: the default decides");
  const strict = withBuiltins(parsePolicyText(JSON.stringify({ version: 1, default: "ask", rules: [{ argMatches: { command: ".*" }, action: "allow" }] }))!);
  assert.equal(decide(strict, "Bash", { command: "ls" }).action, "ask", "a toolless allow is ignored, never a blanket loosening");
  const problems = policyFileProblems(text).join("\n");
  assert.match(problems, /5 rule\(s\) have no "tool"/);
  assert.match(problems, /4 ask\/deny read as "tool": "\*"/);
  assert.match(problems, /1 allow\/route\/other IGNORED/);
});

test("a rule with a tool reports nothing; an in-memory toolless ask still applies", () => {
  assert.deepEqual(policyFileProblems(file([{ tool: "Bash", argMatches: { command: "x" }, action: "ask" }])), []);
  const inMemory: Policy = { version: 1, default: "allow", rules: [{ argMatches: { command: "boom" }, action: "ask" } as unknown as Rule] } as Policy;
  assert.equal(decide(inMemory, "Bash", { command: "boom" }).action, "ask");
  const inMemoryAllow: Policy = { version: 1, default: "ask", rules: [{ argMatches: { command: "boom" }, action: "allow" } as unknown as Rule] } as Policy;
  assert.equal(decide(inMemoryAllow, "Bash", { command: "boom" }).action, "ask");
});

// ── (5) private repository, no token ─────────────────────────────────────────
const resp = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("update: GitHub 404 without a token names GH_TOKEN/GITHUB_TOKEN; with one it says the token cannot read", async () => {
  const f = (async (url: string | URL) => (String(url).includes("registry") ? resp(404) : resp(404))) as typeof fetch;
  const env = { OPENGATE_UPDATE_REGISTRY: "http://127.0.0.1:9/registry", OPENGATE_UPDATE_GITHUB_API: "http://127.0.0.1:9/repos/x/y" };
  for (const to of [undefined, "0.9.0-beta.13"]) {
    await assert.rejects(
      findRelease({ source: "auto", channel: "beta", ...(to ? { to } : {}) }, { fetch: f, env }),
      (e: unknown) => e instanceof UpdateError && /GH_TOKEN or GITHUB_TOKEN/.test(e.message) && /private/.test(e.message) && !/ghp_/.test(e.message),
    );
  }
  await assert.rejects(
    findRelease({ source: "github", channel: "beta", to: "0.9.0-beta.13" }, { fetch: f, env: { ...env, GH_TOKEN: "t" } }),
    (e: unknown) => e instanceof UpdateError && /token cannot read/.test(e.message) && !/GH_TOKEN or GITHUB_TOKEN/.test(e.message),
  );
  assert.match(privateRepoHint(404, false, {}), /GH_TOKEN or GITHUB_TOKEN/);
});

// ── (6) approval windows ─────────────────────────────────────────────────────
test("approvals.pending is the request window, separate from approvals.ttl; bounds and typos hold", () => {
  assert.equal(APPROVAL_PENDING_DEFAULT_MS, 10 * 60_000);
  assert.equal(parseApprovalPending("30m"), 30 * 60_000);
  assert.equal(parseApprovalPending("60m"), 60 * 60_000);
  assert.equal(parseApprovalPending("61m"), null);
  assert.equal(parseApprovalPending("10s"), null);
  assert.equal(parseApprovalPending("soon"), null);
  assert.deepEqual(sanitizeApprovals({ ttl: "30m", pending: "30m" }), { ttl: "30m", pending: "30m" });
  assert.deepEqual(sanitizeApprovals({ pending: "20m" }), { pending: "20m" });
  assert.equal(sanitizeApprovals({ pending: "2h" }), undefined);
  assert.equal(approvalPendingMs({}), 10 * 60_000);
  assert.equal(approvalPendingMs({ approvals: { pending: "25m" } }), 25 * 60_000);
  // the window the gate runs with: ttl alone does NOT move the request window (the 07.11 finding)
  const w = deferredWindowsFor({ approvals: { ttl: "30m" } }, {});
  assert.equal(w.useMs, 30 * 60_000);
  assert.equal(w.pendingMs, 10 * 60_000);
  const both = deferredWindowsFor({ approvals: { ttl: "30m", pending: "30m" } }, { OPENGATE_DEFERRED_PENDING_S: "60" });
  assert.equal(both.pendingMs, 30 * 60_000, "the home policy beats the environment");
  assert.match(approvalsProblem({ pending: "2h" }) ?? "", /approvals\.pending.*30s–60m/);
  assert.equal(parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { pending: "20m" } }))!.approvals?.pending, "20m");
});
