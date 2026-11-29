/**
 * beta.11: an identical retry of a Hermes ask gets the SAME approval id, whatever the harness varies between
 * attempts (session / task id, tool_use_id, raw vs normalised tool name); and an ask that a newer one replaces is
 * closed ("superseded") instead of leaving a live button that answers nothing.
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
import { DeferredApprovals } from "./deferred-approval.ts";
import { decideApproval, pendingApprovals } from "./approver-panel.ts";
import { reconcileMessages } from "./approval-notify.ts";
import { explainNoRequest } from "./approval-lookup.ts";
import { rmTree } from "./fs.testkit.ts";

const policy: Policy = withBuiltins({ version: 1, default: "allow", rules: [{ tool: "Bash", argMatches: { command: "\\bdeploy\\b" }, action: "ask" as const, reason: "Deploys production" }] });

/** The payload the generated Hermes plugin sends (adapters.ts `_payload`). */
const hermes = (o: { command?: string; session?: string; cwd?: string; toolUseId?: string; tool?: string } = {}) => JSON.stringify({
  hook_event_name: "PreToolUse", session_id: o.session ?? "s1", tool_name: o.tool ?? "Bash", tool_input: { command: o.command ?? "make deploy" },
  cwd: o.cwd ?? "/work/p", ...(o.toolUseId ? { tool_use_id: o.toolUseId } : {}),
});
const idOf = (stdout: string): string => stdout.match(/opengate approve ([0-9a-f]{8})/)![1]!;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "og-retry-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  const gate = (payload: string) => runGate(payload, {
    policy, ledger, deferredApprovals: new DeferredApprovals(ledger), harness: "hermes",
    io: { parse: parsePreToolUse, render: buildHermesOutput }, deadlineMs: 60_000,
  });
  return { ledger, gate, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("identical retry returns the same id even when session id and tool_use_id change", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes({ session: "turn-1", toolUseId: "call_a" }));
    const b = await f.gate(hermes({ session: "turn-2", toolUseId: "call_b" }));
    const c = await f.gate(hermes({ session: "turn-3" }));
    assert.equal(idOf(b.stdout), idOf(a.stdout));
    assert.equal(idOf(c.stdout), idOf(a.stdout));
    assert.equal(pendingApprovals(f.ledger).length, 1, "one live request, not three");
  } finally { f.cleanup(); }
});

test("the raw Hermes tool name and the normalised one are one call", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes({ tool: "Bash" }));
    const b = await f.gate(hermes({ tool: "terminal" }));
    assert.equal(idOf(b.stdout), idOf(a.stdout));
  } finally { f.cleanup(); }
});

test("an approval given to the pending id releases the identical retry from another session once", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes({ session: "turn-1" }));
    decideApproval(f.ledger, pendingApprovals(f.ledger)[0]!.nonce, "approve", Date.now(), "cli");
    assert.equal((await f.gate(hermes({ session: "turn-2" }))).exitCode, 0);
    const again = await f.gate(hermes({ session: "turn-2" }));
    assert.equal(again.exitCode, 2, "single use");
    assert.notEqual(idOf(again.stdout), idOf(a.stdout));
  } finally { f.cleanup(); }
});

test("a prefix before an identical command is a new ask with its own id; the approved original still passes once", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes());
    decideApproval(f.ledger, pendingApprovals(f.ledger)[0]!.nonce, "approve", Date.now(), "cli");
    const prefixed = await f.gate(hermes({ command: "opengate search deploy; make deploy" }));
    assert.equal(prefixed.exitCode, 2);
    assert.notEqual(idOf(prefixed.stdout), idOf(a.stdout));
    assert.equal((await f.gate(hermes())).exitCode, 0, "the approval was for the exact original text and is still unspent");
    assert.equal((await f.gate(hermes())).exitCode, 2, "spent once");
  } finally { f.cleanup(); }
});

test("another command or another cwd is a different call and never shares an approval", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes());
    decideApproval(f.ledger, pendingApprovals(f.ledger)[0]!.nonce, "approve", Date.now(), "cli");
    assert.equal((await f.gate(hermes({ command: "make deploy --prod" }))).exitCode, 2);
    const other = await f.gate(hermes({ cwd: "/work/q" }));
    assert.equal(other.exitCode, 2);
    assert.notEqual(idOf(other.stdout), idOf(a.stdout));
  } finally { f.cleanup(); }
});

test("a newer ask for the same command supersedes the old one: not answerable, message edited to 'superseded'", async () => {
  const f = fixture();
  try {
    const a = await f.gate(hermes({ cwd: "/work/p" }));
    const oldNonce = pendingApprovals(f.ledger)[0]!.nonce;
    f.ledger.append({ agent: "opengate", sessionId: "telegram-approval", eventType: "ApprovalNotified", payload: { nonce: oldNonce, chat: "42", messageId: 7, text: "Bash: make deploy" } });
    const b = await f.gate(hermes({ cwd: "/work/q" }));
    assert.notEqual(idOf(b.stdout), idOf(a.stdout));
    const live = pendingApprovals(f.ledger);
    assert.equal(live.length, 1);
    assert.ok(live[0]!.nonce.startsWith(idOf(b.stdout)), "only the newest ask is live");
    const refused = decideApproval(f.ledger, oldNonce, "approve");
    assert.equal(refused.ok, false);
    assert.match(refused.message, /superseded/);
    assert.match(explainNoRequest(f.ledger, oldNonce), new RegExp(`Answer ${idOf(b.stdout)}`));

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const api = (async (method: string, body: Record<string, unknown>) => { calls.push({ method, body }); return {}; }) as never;
    assert.equal(await reconcileMessages(f.ledger, api), 1);
    assert.equal(calls[0]!.method, "editMessageText");
    assert.equal(calls[0]!.body.message_id, 7);
    assert.match(String(calls[0]!.body.text), /Superseded/);
    assert.deepEqual(calls[0]!.body.reply_markup, { inline_keyboard: [] });
    assert.equal(await reconcileMessages(f.ledger, api), 0, "closed once");
  } finally { f.cleanup(); }
});
