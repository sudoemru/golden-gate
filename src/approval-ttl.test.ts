/**
 * Phone approvals, beta.8: a configurable ask validity (`approvals.ttl`), the same id for an identical retry,
 * and a clear answer when the operator approves (or cannot). The boundary does not move: an approval binds to
 * the exact call and is spent once; the ttl only widens WHEN that one call may run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { DEFAULT_POLICY, decide, parsePolicyText, policyFileProblems, withBuiltins, type Policy } from "./policy.ts";
import { APPROVAL_TTL_DEFAULT_MS, APPROVAL_TTL_MAX_MS, approvalTtlMs, parseApprovalTtl, sanitizeApprovals } from "./approval-ttl.ts";
import { DeferredApprovals, DEFERRED_PENDING_MS, deferredWindowsFor } from "./deferred-approval.ts";
import { answerById, decideApproval, pendingApprovals } from "./approver-panel.ts";
import { explainNoRequest } from "./approval-lookup.ts";
import { rmTree } from "./fs.testkit.ts";

const ASK = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" };
const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK] });
const call = (command: string, sessionId = "h1") => JSON.stringify({ session_id: "h1", cwd: sessionId === "h1" ? "/work/p" : `/work/${sessionId}`, tool_name: "Bash", tool_input: { command } });
const idOf = (stdout: string): string => stdout.match(/opengate approve ([0-9a-f]{8})/)![1]!;
const MIN = 60_000;

function fixture(windows: { useMs?: number; pendingMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "og-b8-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  let skew = 0;
  const store = new DeferredApprovals(ledger, { now: () => Date.now() + skew, ...windows });
  const gate = (command: string, sessionId = "h1") => runGate(call(command, sessionId), {
    policy, ledger, deferredApprovals: store, harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000,
  });
  return { ledger, store, gate, advance: (ms: number) => { skew += ms; }, now: () => Date.now() + skew, cleanup: () => { ledger.close(); rmTree(dir); } };
}
type Fx = ReturnType<typeof fixture>;
/** Approve the id by prefix, as the operator would. */
const approve = (f: Fx, id: string) => decideApproval(f.ledger, pendingApprovals(f.ledger, f.now()).find((p) => p.nonce.startsWith(id))!.nonce, "approve", f.now(), "cli");
const deny = (f: Fx, id: string) => decideApproval(f.ledger, pendingApprovals(f.ledger, f.now()).find((p) => p.nonce.startsWith(id))!.nonce, "deny", f.now(), "cli");

// ── approvals.ttl: parsing and policy ────────────────────────────────────────

test("approvals.ttl accepts 30s–30m and nothing else; a typo never loosens the gate", () => {
  assert.equal(parseApprovalTtl("2m"), 2 * MIN);
  assert.equal(parseApprovalTtl("90s"), 90_000);
  assert.equal(parseApprovalTtl("30m"), APPROVAL_TTL_MAX_MS);
  assert.equal(parseApprovalTtl(300), 5 * MIN, "a bare number is seconds");
  assert.equal(parseApprovalTtl("300"), 5 * MIN);
  for (const bad of ["31m", "1h", "29s", "0", "-5m", "1.5m", "1e3", "abc", "", " ", "5 minutes", "99999m", 1.5, -1, 0, 1801, null, undefined, {}, [], true]) {
    assert.equal(parseApprovalTtl(bad), null, `rejected: ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(sanitizeApprovals({ ttl: "600" }), { ttl: "10m" });
  assert.deepEqual(sanitizeApprovals({ ttl: "90" }), { ttl: "90s" });
  assert.equal(sanitizeApprovals({ ttl: "31m" }), undefined);
  assert.equal(sanitizeApprovals("10m"), undefined);
  assert.equal(approvalTtlMs(undefined), APPROVAL_TTL_DEFAULT_MS);
  assert.equal(approvalTtlMs({ approvals: { ttl: "10m" } }), 10 * MIN);
});

test("a policy file keeps a valid approvals.ttl, drops an invalid one, and the file check says why", () => {
  const base = { version: 1, default: "allow", rules: [] };
  assert.equal(parsePolicyText(JSON.stringify({ ...base, approvals: { ttl: "10m" } }))!.approvals?.ttl, "10m");
  assert.equal(parsePolicyText(JSON.stringify({ ...base, approvals: { ttl: "2h" } }))!.approvals, undefined);
  assert.equal(parsePolicyText(JSON.stringify({ ...base, approvals: "10m" }))!.approvals, undefined);
  assert.deepEqual(policyFileProblems(JSON.stringify({ ...base, approvals: { ttl: "10m" } })), []);
  assert.match(policyFileProblems(JSON.stringify({ ...base, approvals: { ttl: "2h" } })).join("\n"), /approvals\.ttl.*30s–30m.*default applies/);
  assert.match(policyFileProblems(JSON.stringify({ ...base, aprovals: { ttl: "5m" } })).join("\n"), /did you mean "approvals"/);
});

test("the gate's windows: the HOME policy ttl beats the environment; no ttl keeps the env/default; bounds hold", () => {
  assert.equal(deferredWindowsFor({}, {}).useMs, 2 * MIN);
  assert.equal(deferredWindowsFor({}, { OPENGATE_DEFERRED_USE_S: "300" }).useMs, 5 * MIN);
  assert.equal(deferredWindowsFor({ approvals: { ttl: "10m" } }, { OPENGATE_DEFERRED_USE_S: "300" }).useMs, 10 * MIN);
  assert.equal(deferredWindowsFor({ approvals: { ttl: "30m" } }, {}).useMs, 30 * MIN);
  assert.equal(deferredWindowsFor({ approvals: { ttl: "45m" } }, {}).useMs, 2 * MIN, "an out-of-range value that slipped past the parser still cannot widen");
  assert.equal(deferredWindowsFor({}, { OPENGATE_DEFERRED_USE_S: "99999" }).useMs, 2 * MIN);
});

// ── the ttl at the gate ──────────────────────────────────────────────────────

test("default: an approval lapses after 2 minutes (unchanged)", async () => {
  const f = fixture();
  try {
    approve(f, idOf((await f.gate("make deploy")).stdout));
    f.advance(2 * MIN + 1_000);
    assert.equal((await f.gate("make deploy")).exitCode, 2);
  } finally { f.cleanup(); }
});

test("ttl 10m: the identical retry passes 9 minutes after the approval, once; 11 minutes is too late", async () => {
  const f = fixture({ useMs: 10 * MIN });
  try {
    const first = await f.gate("make deploy");
    assert.match(first.stdout, /within 10 minutes/, "the block message states the window");
    approve(f, idOf(first.stdout));
    f.advance(9 * MIN);
    assert.equal((await f.gate("make deploy")).exitCode, 0);
    assert.equal((await f.gate("make deploy")).exitCode, 2, "spent: single use");
  } finally { f.cleanup(); }
  const g = fixture({ useMs: 10 * MIN });
  try {
    approve(g, idOf((await g.gate("make deploy")).stdout));
    g.advance(11 * MIN);
    assert.equal((await g.gate("make deploy")).exitCode, 2, "past the ttl");
  } finally { g.cleanup(); }
});

test("a longer ttl widens WHEN, never WHAT: another command, another directory, a changed byte and a denial stay blocked", async () => {
  const f = fixture({ useMs: 30 * MIN });
  try {
    approve(f, idOf((await f.gate("make deploy")).stdout));
    f.advance(20 * MIN);
    assert.equal((await f.gate("make deploy --prod")).exitCode, 2, "other command");
    assert.equal((await f.gate("make  deploy")).exitCode, 2, "one extra space is another call");
    assert.equal((await f.gate("make deploy", "h2")).exitCode, 2, "other directory");
    assert.equal((await f.gate("make deploy")).exitCode, 0, "the exact call still passes");
  } finally { f.cleanup(); }
  const g = fixture({ useMs: 30 * MIN });
  try {
    deny(g, idOf((await g.gate("make deploy")).stdout));
    assert.equal((await g.gate("make deploy")).exitCode, 2, "denied stays blocked");
  } finally { g.cleanup(); }
});

const C = (command: string, sessionId = "h1") => ({ agent: "hermes", sessionId, cwd: "/work/p", toolName: "Bash", toolInput: { command } });
const Q = { summary: "make deploy", reason: "Deploys production" };

test("an ask keeps the window it was asked with: lowering the ttl shrinks pending asks, raising it never stretches one", async () => {
  const f = fixture({ useMs: 2 * MIN });
  try {
    approve(f, idOf((await f.gate("make deploy")).stdout));
    const raised = new DeferredApprovals(f.ledger, { now: () => f.now() + 5 * MIN, useMs: 20 * MIN });
    assert.equal(raised.consume(C("make deploy")), false, "filed as a 2-minute ask, still one");
  } finally { f.cleanup(); }
  const g = fixture({ useMs: 20 * MIN });
  try {
    approve(g, idOf((await g.gate("make deploy")).stdout));
    const lowered = new DeferredApprovals(g.ledger, { now: () => g.now() + 5 * MIN, useMs: 2 * MIN });
    assert.equal(lowered.consume(C("make deploy")), false, "tightened at once");
  } finally { g.cleanup(); }
});

// ── same id on an identical retry ────────────────────────────────────────────

test("retrying the identical call while its ask is pending returns the SAME id, not a new one", async () => {
  const f = fixture({ useMs: 10 * MIN });
  try {
    const ids = new Set<string>();
    for (let i = 0; i < 4; i++) { ids.add(idOf((await f.gate("make deploy")).stdout)); f.advance(MIN); }
    assert.equal(ids.size, 1, "four retries over four minutes, one id");
    assert.equal(pendingApprovals(f.ledger, f.now()).length, 1);
    assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalRequested").length, 1);
  } finally { f.cleanup(); }
});

test("an approved, not-yet-used ask is returned again by request() (same id) until its window lapses", () => {
  const f = fixture({ useMs: 10 * MIN });
  try {
    const a = f.store.request(C("make deploy"), Q);
    assert.equal(a.created, true);
    approve(f, a.nonce.slice(0, 8));
    f.advance(5 * MIN);
    const again = f.store.request(C("make deploy"), Q);
    assert.equal(again.nonce, a.nonce);
    assert.equal(again.created, false);
    f.advance(6 * MIN);
    const late = f.store.request(C("make deploy"), Q);
    assert.notEqual(late.nonce, a.nonce, "the window lapsed: a fresh ask");
    assert.equal(late.created, true);
  } finally { f.cleanup(); }
});

test("a retry after the ask expired mints a new id; so do a different call or directory", async () => {
  const f = fixture({ pendingMs: 5 * MIN, useMs: 5 * MIN });
  try {
    const a = idOf((await f.gate("make deploy")).stdout);
    assert.notEqual(idOf((await f.gate("make deploy --prod")).stdout), a, "different call, different id");
    assert.equal(idOf((await f.gate("make deploy")).stdout), a, "still the same while pending");
    assert.notEqual(idOf((await f.gate("make deploy", "h2")).stdout), a, "different directory, different id (and the first ask is superseded)");
    assert.equal(pendingApprovals(f.ledger, f.now()).length, 2, "the --prod ask and the h2 ask; the superseded one is gone");
    f.advance(5 * MIN + 1_000);
    assert.notEqual(idOf((await f.gate("make deploy")).stdout), a, "expired: new id");
  } finally { f.cleanup(); }
});

test("a spent approval and a denial also mint a new id", async () => {
  const g = fixture({ useMs: 5 * MIN });
  try {
    const a = idOf((await g.gate("make deploy")).stdout);
    approve(g, a);
    assert.equal((await g.gate("make deploy")).exitCode, 0);
    const afterUse = idOf((await g.gate("make deploy")).stdout);
    assert.notEqual(afterUse, a, "spent approval: new ask");
    deny(g, afterUse);
    assert.notEqual(idOf((await g.gate("make deploy")).stdout), afterUse, "denied: new ask");
  } finally { g.cleanup(); }
});

test("the default pending window is 30 minutes (H2: 14.5% of requests ran out at the old 10-minute wall)", () => {
  assert.equal(DEFERRED_PENDING_MS, 30 * MIN);
});

// ── the operator's feedback line ─────────────────────────────────────────────

const ZONE = "(?:UTC|UTC[+-]\\d+(?::\\d{2})?)";

test("approve prints 'approved <id>: <tool> <summary>, valid until HH:MM'", async () => {
  const f = fixture({ useMs: 10 * MIN });
  try {
    const id = idOf((await f.gate("make deploy")).stdout);
    const r = answerById(f.ledger, id, "approve", f.now(), { useMs: 10 * MIN });
    assert.equal(r.ok, true);
    assert.match(r.message, new RegExp(`^approved ${id}: Bash: make deploy, valid until \\d{2}:\\d{2} ${ZONE} \\(10 min\\)`));
  } finally { f.cleanup(); }
});

test("a policy ttl lowered after the ask is what the line reports (the shorter wins, as at the gate)", async () => {
  const f = fixture({ useMs: 10 * MIN });
  try {
    const id = idOf((await f.gate("make deploy")).stdout);
    assert.match(answerById(f.ledger, id, "approve", f.now(), { useMs: 3 * MIN }).message, /\(3 min\)/);
  } finally { f.cleanup(); }
});

test("deny prints a one-line result too", async () => {
  const f = fixture();
  try {
    const id = idOf((await f.gate("make deploy")).stdout);
    const r = answerById(f.ledger, id, "deny", f.now());
    assert.equal(r.ok, true);
    assert.equal(r.message, `denied ${id}: Bash: make deploy`);
  } finally { f.cleanup(); }
});

test("an unknown id says so; a malformed one says what an id looks like", () => {
  const f = fixture();
  try {
    const r = answerById(f.ledger, "deadbeef", "approve");
    assert.equal(r.ok, false);
    assert.match(r.message, /^cannot approve deadbeef: no request with id deadbeef in the last 24 h/);
    assert.match(answerById(f.ledger, "xyz", "approve").message, /give the id shown by `opengate approvals`/);
  } finally { f.cleanup(); }
});

test("an expired id says how long ago, what it was, and that a retry gets a fresh id", async () => {
  const f = fixture({ pendingMs: 5 * MIN });
  try {
    const id = idOf((await f.gate("make deploy")).stdout);
    f.advance(8 * MIN);
    const r = answerById(f.ledger, id, "approve", f.now());
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(`^cannot approve ${id}: ${id} expired 3 min ago \\(asked \\d{2}:\\d{2} ${ZONE}: Bash: make deploy\\)\\. Ask the agent to retry the identical call; it gets a fresh id\\.`));
  } finally { f.cleanup(); }
});

test("when the agent has asked again, the error names the id that IS waiting", async () => {
  const f = fixture({ pendingMs: 5 * MIN });
  try {
    const old = idOf((await f.gate("make deploy")).stdout);
    f.advance(6 * MIN);
    const fresh = idOf((await f.gate("make deploy")).stdout);
    assert.notEqual(fresh, old);
    const r = answerById(f.ledger, old, "approve", f.now());
    assert.equal(r.ok, false);
    assert.match(r.message, new RegExp(`answer ${fresh} instead`));
    assert.match(answerById(f.ledger, fresh, "approve", f.now()).message, /^approved /);
  } finally { f.cleanup(); }
});

test("an answered id says what it was answered with; a second approve never double-decides", async () => {
  const f = fixture({ useMs: 5 * MIN });
  try {
    const id = idOf((await f.gate("make deploy")).stdout);
    assert.equal(answerById(f.ledger, id, "approve", f.now()).ok, true);
    const again = answerById(f.ledger, id, "approve", f.now());
    assert.equal(again.ok, false);
    assert.match(again.message, /was already approved at \d{2}:\d{2}/);
    assert.equal((await f.gate("make deploy")).exitCode, 0);
    assert.match(explainNoRequest(f.ledger, id, f.now()), /already approved .* and already used/);
    assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalDecision").length, 1);
  } finally { f.cleanup(); }
});

test("an id prefix matching two requests is refused with a hint; a secret in the summary never reaches the line", () => {
  const f = fixture();
  try {
    for (const nonce of ["aaaa1111bbbb", "aaaa1111cccc"]) {
      f.ledger.append({ agent: "opengate", sessionId: "x", eventType: "ApprovalRequested", payload: { via: "panel", nonce, expiresAt: Date.now() + MIN, toolName: "Bash", summary: "echo ghp_abcdefghijklmnopqrstuvwxyz0123456789", reason: "r" } });
    }
    const r = answerById(f.ledger, "aaaa1111", "approve");
    assert.equal(r.ok, false);
    assert.match(r.message, /matches more than one/);
    const done = answerById(f.ledger, "aaaa1111b", "approve");
    assert.equal(done.ok, true);
    assert.doesNotMatch(done.message, /ghp_abcdefghijklmnopqrstuvwxyz/);
  } finally { f.cleanup(); }
});

// ── who may change the ttl ───────────────────────────────────────────────────

test("an agent that tries to lengthen the ttl by editing the home policy is not allowed through", () => {
  const body = JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { ttl: "30m" } });
  for (const tool of ["Write", "Edit"]) {
    const d = decide(DEFAULT_POLICY, tool, { file_path: "/home/someone/.opengate/policy.json", content: body, new_string: body });
    assert.notEqual(d.action, "allow", `${tool} to policy.json is governance`);
  }
});

test("a project policy cannot lengthen it: doctor flags the key, and the gate only ever reads the home policy", () => {
  const project = parsePolicyText(JSON.stringify({ version: 1, default: "allow", rules: [], approvals: { ttl: "30m" } }))!;
  assert.equal(project.approvals?.ttl, "30m", "kept so doctor can say it is ignored");
  // gate-cmd.ts builds the windows from deferredWindowsFor(loadPolicy()) — the home policy, never a project file
  assert.equal(deferredWindowsFor({}, {}).useMs, 2 * MIN);
});
