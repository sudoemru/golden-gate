/**
 * Hermes: an `ask` never blocks the agent's tools. The gate answers at once with a block that names the
 * approve command, records the request where `opengate approvals` lists it, and lets the identical call
 * through once after the operator approves.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { runGate } from "./gate.ts";
import { buildHermesOutput, parsePreToolUse } from "./gate-io.ts";
import { withBuiltins, type Policy } from "./policy.ts";
import { DeferredApprovals, DEFERRED_PENDING_MS } from "./deferred-approval.ts";
import { decideApproval, pendingApprovals } from "./approver-panel.ts";
import type { Approver } from "./approver.ts";
import { rmTree } from "./fs.testkit.ts";

const ASK_DEPLOY = { tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" };
const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [ASK_DEPLOY] });

/** Hermes sends no permission_mode. */
const call = (command: string, sessionId = "h1") => JSON.stringify({ session_id: sessionId, cwd: "/work/p", tool_name: "Bash", tool_input: { command } });

/** An approver that would wait for ever — the thing that used to freeze Hermes. */
const hanging: Approver = { available: () => true, ask: () => new Promise(() => {}) };

function fixture(now?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "og-deferred-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const deferredApprovals = new DeferredApprovals(ledger, now ? { now } : {});
  const gate = (command: string, extra: Record<string, unknown> = {}) => runGate(call(command), {
    policy, ledger, deferredApprovals, harness: "hermes",
    io: { parse: parsePreToolUse, render: buildHermesOutput },
    approver: hanging, panelApprover: hanging, deadlineMs: 60_000, ...extra,
  });
  return { ledger, gate, cleanup: () => { ledger.close(); rmTree(dir); } };
}

const idOf = (stdout: string): string => stdout.match(/opengate approve ([0-9a-f]{8})/)![1]!;

test("an ask returns at once with the approve command, even with an approver that never answers", async () => {
  const f = fixture();
  try {
    const t0 = Date.now();
    const out = await f.gate("make deploy");
    assert.ok(Date.now() - t0 < 2_000, "the gate did not wait for the approver");
    assert.equal(out.exitCode, 2);
    assert.match(out.stdout.split("\n")[0]!, /^opengate: needs the operator's approval — .*`opengate approve [0-9a-f]{8}`/, "command is on the first line, the only one Hermes keeps");
    const pending = pendingApprovals(f.ledger);
    assert.equal(pending.length, 1, "`opengate approvals` lists it without --watch");
    assert.ok(pending[0]!.nonce.startsWith(idOf(out.stdout)));
    const req = f.ledger.scanAll().find((e) => e.eventType === "ApprovalRequested")!;
    const p = JSON.parse(req.payload!);
    assert.equal(p.via, "panel");
    assert.equal(p.harness, "hermes");
    assert.match(p.fingerprint, /^[0-9a-f]{64}$/);
    const gd = JSON.parse(f.ledger.scanAll().filter((e) => e.eventType === "GateDecision").at(-1)!.payload!);
    assert.equal(gd.decision, "deny");
    assert.equal(gd.approver.via, "deferred-pending");
  } finally { f.cleanup(); }
});

test("the same call asked again reuses its request; after approval it passes exactly once", async () => {
  const f = fixture();
  try {
    const first = await f.gate("make deploy");
    const again = await f.gate("make deploy");
    assert.equal(idOf(again.stdout), idOf(first.stdout), "one live request per exact call");
    assert.equal(pendingApprovals(f.ledger).length, 1);

    const [p] = pendingApprovals(f.ledger);
    assert.equal(decideApproval(f.ledger, p!.nonce, "approve", Date.now(), "cli").ok, true);

    const passed = await f.gate("make deploy");
    assert.equal(passed.exitCode, 0);
    assert.equal(passed.stdout, "");
    const spent = await f.gate("make deploy");
    assert.equal(spent.exitCode, 2, "single use");
    assert.notEqual(idOf(spent.stdout), idOf(first.stdout), "a fresh request, not the spent one");
  } finally { f.cleanup(); }
});

test("a different call and a denial do not use the approval (another session is the same call, see deferred-retry.test.ts)", async () => {
  const f = fixture();
  try {
    await f.gate("make deploy");
    const [p] = pendingApprovals(f.ledger);
    decideApproval(f.ledger, p!.nonce, "approve", Date.now(), "cli");
    assert.equal((await f.gate("make deploy --prod")).exitCode, 2, "other command");
    const other = await runGate(JSON.stringify({ session_id: "h1", cwd: "/work/other", tool_name: "Bash", tool_input: { command: "make deploy" } }), { policy, ledger: f.ledger, deferredApprovals: new DeferredApprovals(f.ledger), harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000 });
    assert.equal(other.exitCode, 2, "other cwd");

    const g = fixture();
    try {
      await g.gate("make deploy");
      const [q] = pendingApprovals(g.ledger);
      decideApproval(g.ledger, q!.nonce, "deny", Date.now(), "cli");
      assert.equal((await g.gate("make deploy")).exitCode, 2, "denied stays blocked");
    } finally { g.cleanup(); }
  } finally { f.cleanup(); }
});

test("an approval lapses 2 minutes after it was given; a request stays answerable for 10 minutes", async () => {
  let skew = 0;
  const f = fixture(() => Date.now() + skew);
  try {
    await f.gate("make deploy");
    const [p] = pendingApprovals(f.ledger);
    assert.equal(pendingApprovals(f.ledger, Date.now() + 9 * 60_000).length, 1, "still listed after 9 minutes");
    assert.equal(pendingApprovals(f.ledger, Date.now() + DEFERRED_PENDING_MS + 1_000).length, 0, "gone after 10");
    decideApproval(f.ledger, p!.nonce, "approve", Date.now(), "cli");
    skew = 3 * 60_000;
    assert.equal((await f.gate("make deploy")).exitCode, 2, "approved but not used in time");
  } finally { f.cleanup(); }
});

test("two gates racing for one approval: exactly one passes", () => {
  const f = fixture();
  try {
    const store = new DeferredApprovals(f.ledger);
    const c = { agent: "a", sessionId: "h1", cwd: "/work/p", toolName: "Bash", toolInput: { command: "make deploy" } };
    const { nonce } = store.request(c, { summary: "x", reason: "y" });
    decideApproval(f.ledger, nonce, "approve", Date.now(), "cli");
    const results = [store.consume(c), new DeferredApprovals(f.ledger).consume(c)];
    assert.deepEqual(results.filter(Boolean).length, 1);
  } finally { f.cleanup(); }
});

test("a broken approval store denies, it does not wait or allow", async () => {
  const f = fixture();
  try {
    const out = await runGate(call("make deploy"), {
      policy, harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000,
      deferredApprovals: { request: () => { throw new Error("down"); }, consume: () => { throw new Error("down"); } },
      approver: hanging,
    });
    assert.equal(out.exitCode, 2);
    assert.match(out.stdout, /approval state is unavailable/);
  } finally { f.cleanup(); }
});

test("other harnesses keep waiting for their approver (unchanged)", async () => {
  const f = fixture();
  try {
    let asked = 0;
    const yes: Approver = { available: () => true, async ask() { asked++; return { approved: true, via: "telegram", detail: "" }; } };
    const out = await runGate(JSON.stringify({ session_id: "s", cwd: "/work/p", tool_name: "Bash", tool_input: { command: "make deploy" }, permission_mode: "auto" }), {
      policy, ledger: f.ledger, approver: yes, deferredApprovals: new DeferredApprovals(f.ledger), deadlineMs: 5_000,
    });
    assert.equal(asked, 1);
    assert.equal(JSON.parse(out.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalRequested").length, 0);
  } finally { f.cleanup(); }
});

test("under Hermes the receipts are filed as hermes and the ask is an ApprovalRequested, not a timeout deny", async () => {
  const f = fixture();
  try {
    const out = await f.gate("make deploy", { env: { OPENGATE_AGENT: "hermes" } });
    assert.equal(out.exitCode, 2);
    const evs = f.ledger.scanAll();
    const gd = evs.filter((e) => e.eventType === "GateDecision").at(-1)!;
    assert.equal(gd.agent, "hermes");
    assert.equal(JSON.parse(gd.payload!).approver.via, "deferred-pending");
    assert.equal(evs.filter((e) => e.eventType === "ApprovalRequested").length, 1);
    assert.equal(evs.some((e) => e.payload?.includes("no answer in")), false, "no timeout deny");
  } finally { f.cleanup(); }
});

test("a fresh deferred ask tells the phone exactly once; a re-ask does not; a failing phone never changes the deny", async () => {
  const f = fixture();
  try {
    const sent: Array<{ nonce: string; cmdHash: string; linkToken?: string }> = [];
    const notify = { wantLink: true, send: async (n: { nonce: string; cmdHash: string; linkToken?: string }) => { sent.push(n); return { sent: true, detail: "buttons" }; } };
    const first = await f.gate("make deploy", { deferredNotify: notify });
    assert.equal(first.exitCode, 2);
    assert.match(first.stdout, /also sent to the operator's phone/);
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.linkToken!, /^[0-9a-f]{32}$/);
    assert.match(sent[0]!.cmdHash, /^[0-9a-f]{64}$/);
    await f.gate("make deploy", { deferredNotify: notify });
    assert.equal(sent.length, 1, "the live request is reused, the phone is not nagged");
    const broken = { wantLink: false, send: async () => { throw new Error("telegram down"); } };
    const other = await f.gate("make deploy --other", { deferredNotify: broken, policy: withBuiltins({ version: 1, default: "allow", rules: [{ ...ASK_DEPLOY, argMatches: { command: "deploy" } }] }) });
    assert.equal(other.exitCode, 2);
    assert.doesNotMatch(other.stdout, /phone/);
  } finally { f.cleanup(); }
});

test("with a configured wait, a phone approval inside it lets the SAME call pass; without one the gate answers at once", async () => {
  const f = fixture();
  try {
    const instant = { wantLink: false, waitMs: 0, send: async () => ({ sent: true, detail: "" }) };
    const t0 = Date.now();
    assert.equal((await f.gate("make deploy", { deferredNotify: instant })).exitCode, 2);
    assert.ok(Date.now() - t0 < 1_000);

    // approve from "the phone" while the hook waits
    const waiting = f.gate("make ship deploy", { deferredNotify: { wantLink: false, waitMs: 3_000, send: async () => ({ sent: true, detail: "" }) } });
    await new Promise((r) => setTimeout(r, 300));
    const p = pendingApprovals(f.ledger).find((x) => /ship/.test(x.summary))!;
    assert.equal(decideApproval(f.ledger, p.nonce, "approve", Date.now(), "web").ok, true);
    const out = await waiting;
    assert.equal(out.exitCode, 0);
    assert.equal((await f.gate("make ship deploy")).exitCode, 2, "spent: single use");
  } finally { f.cleanup(); }
});

test("a configured use window shows in the block message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "og-deferred-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const out = await runGate(call("make deploy"), { policy, ledger, deferredApprovals: new DeferredApprovals(ledger, { useMs: 300_000 }), harness: "hermes", io: { parse: parsePreToolUse, render: buildHermesOutput }, approver: hanging, panelApprover: hanging, deadlineMs: 60_000 });
    assert.match(out.stdout, /within 5 minutes/);
  } finally { ledger.close(); rmTree(dir); }
});
