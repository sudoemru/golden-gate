import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Ledger } from "./ledger.ts";
import { APPROVAL_TTL_MS, SessionApprovalStore, callFingerprint } from "./session-approval.ts";
import { rmTree } from "./fs.testkit.ts";

const call = (sessionId = "s1", command = "make deploy") => ({
  agent: "claude-code",
  sessionId,
  cwd: "/work/project",
  toolName: "Bash",
  toolInput: { description: "Deploy", command },
});

function fixture(codes: number[] = [1234, 2345, 3456]) {
  const dir = mkdtempSync(join(tmpdir(), "og-session-approval-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  let now = Date.parse("2026-09-27T12:00:00.000Z");
  let at = 0;
  const store = new SessionApprovalStore(ledger, {
    now: () => now,
    randomInt: () => codes[Math.min(at++, codes.length - 1)]!,
  });
  return {
    ledger,
    store,
    advance: (ms: number) => { now += ms; },
    cleanup: () => { ledger.close(); rmTree(dir); },
  };
}

test("fingerprint binds canonical input, tool, session, and cwd", () => {
  const a = callFingerprint(call());
  assert.equal(a, callFingerprint({ ...call(), toolInput: { command: "make deploy", description: "Deploy" } }));
  assert.notEqual(a, callFingerprint(call("s2")));
  assert.notEqual(a, callFingerprint({ ...call(), cwd: "/work/other" }));
  assert.notEqual(a, callFingerprint({ ...call(), toolName: "Task" }));
  assert.notEqual(a, callFingerprint(call("s1", "make deploy --staging")));
});

test("a main-thread prompt approves one exact retry once and receipts every transition", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  assert.equal(pending.code, "1234");
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: "  ONAY 1234 please" }).status, "approved");
  assert.equal(f.store.consume(call()), true);
  assert.equal(f.store.consume(call()), false, "the approval is single use");
  assert.deepEqual(
    f.ledger.scanAll().map((e) => e.eventType),
    ["ApprovalPending", "ApprovalApproved", "ApprovalConsumed"],
  );
  assert.equal(f.ledger.verify().ok, true);
  assert.doesNotMatch(f.ledger.scanAll().map((e) => e.payload ?? "").join("\n"), /make deploy|Deploy/);
  f.cleanup();
});

test("a different call and another session cannot consume an approval", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `approve ${pending.code}` }).status, "approved");
  assert.equal(f.store.consume(call("s1", "make deploy --staging")), false);
  assert.equal(f.store.consume(call("s2")), false);
  assert.equal(f.store.consume(call()), true, "failed lookups do not consume the matching approval");
  f.cleanup();
});

test("an expired code is receipted and cannot approve or pass", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  f.advance(APPROVAL_TTL_MS + 1);
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code}` }).status, "expired");
  assert.equal(f.store.consume(call()), false);
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalExpired").length, 1);
  f.cleanup();
});

test("a code answered long after it expired is reported as expired, never as a wrong guess (03.10)", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  // Live: 03.10 the operator answered after 59 minutes — past the 20-minute state window.
  f.advance(59 * 60 * 1000);
  const answer = () => f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code} devam et` }).status;
  assert.equal(answer(), "expired");
  assert.equal(answer(), "expired", "asking again is still expired, and still not a guess");
  assert.equal(answer(), "expired");
  const types = f.ledger.scanAll().map((e) => e.eventType);
  assert.equal(types.filter((t) => t === "ApprovalCodeMissed").length, 0);
  assert.equal(types.filter((t) => t === "ApprovalsVoided").length, 0);
  assert.equal(types.filter((t) => t === "ApprovalExpired").length, 1, "one receipt, not one per answer");
  assert.equal(f.store.consume(call()), false);
  // A fresh code for the same call still works afterwards.
  const next = f.store.pending(call());
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${next.code}` }).status, "approved");
  f.cleanup();
});

test("three unmatched codes void every live pending ask in that session", () => {
  const f = fixture();
  const first = f.store.pending(call("s1", "make deploy"));
  f.store.pending(call("s1", "make release"));
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: "onay 9001" }).status, "missed");
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: "approve 9002" }).status, "missed");
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: "onay 9003" }).status, "voided");
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${first.code}` }).status, "missed");
  assert.equal(f.store.consume(call()), false);
  const voided = f.ledger.scanAll().find((e) => e.eventType === "ApprovalsVoided")!;
  assert.deepEqual(JSON.parse(voided.payload!), { pending: 2, reason: "three_wrong_codes" });
  f.cleanup();
});

test("subagent prompts and ordinary prompts never approve or count as guesses", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code}`, agentId: "agent-1" }).status, "ignored");
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: "please continue" }).status, "ignored");
  assert.equal(f.store.consume(call()), false);
  assert.deepEqual(f.ledger.scanAll().map((e) => e.eventType), ["ApprovalPending"]);
  f.cleanup();
});

test("a repeated pending request reuses its live code instead of creating approval spam", () => {
  const f = fixture();
  assert.equal(f.store.pending(call()).code, "1234");
  assert.equal(f.store.pending(call()).code, "1234");
  assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalPending").length, 1);
  f.cleanup();
});

test("the recorder stays fail-open when approval recording fails, and the retry remains unapproved", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-session-approval-fail-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  const store = new SessionApprovalStore(ledger, { randomInt: () => 1234 });
  store.pending(call());
  ledger.close();

  const cli = join(import.meta.dirname, "cli.ts");
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "hook"], {
    env: { ...process.env, OPENGATE_HOME: dir, OPENGATE_KEY: "malformed" },
    input: JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: "/work/project", prompt: "onay 1234" }),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, "a recorder failure must not break the session");
  assert.equal(result.stdout, "", "it must not claim the approval was recorded");

  const check = new Ledger(path);
  assert.equal(new SessionApprovalStore(check).consume(call()), false);
  assert.equal(check.scanAll().some((e) => e.eventType === "ApprovalApproved"), false);
  check.close();
  rmTree(dir);
});

test("the prompt hook tells the agent when a code expired or was never given (03.10)", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-session-approval-say-"));
  const path = join(dir, "ledger.db");
  const ledger = new Ledger(path);
  // A code given two hours ago, never answered.
  new SessionApprovalStore(ledger, { randomInt: () => 1234, now: () => Date.now() - 2 * 3600 * 1000 }).pending(call());
  ledger.close();
  const cli = join(import.meta.dirname, "cli.ts");
  const say = (prompt: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "hook"], {
    env: { ...process.env, OPENGATE_HOME: dir },
    input: JSON.stringify({ session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: "/work/project", prompt }),
    encoding: "utf8",
  });
  const late = say("onay 1234");
  assert.equal(late.status, 0);
  assert.match(late.stdout, /code 1234 has expired \(codes last 10 minutes\); nothing was approved/);
  const wrong = say("onay 9999");
  assert.match(wrong.stdout, /no pending code 9999 in this session; nothing was approved/);
  assert.equal(say("please continue").stdout, "", "an ordinary prompt says nothing");
  rmTree(dir);
});

// S-032: two lifetimes. The code waits up to APPROVAL_TTL_MS for an answer; once approved, the call must
// be used within APPROVAL_USE_MS (and never past the code's own expiry). Measured 15.10 on the real ledger:
// an approved call was used within 5 s (p50 4 s), yet an approval stayed live for the rest of the 10 min.
test("an approved call is usable only inside its short use window, receipted when it lapses", async () => {
  const { APPROVAL_USE_MS } = await import("./session-approval.ts");
  assert.ok(APPROVAL_USE_MS < APPROVAL_TTL_MS);
  const f = fixture();
  const pending = f.store.pending(call());
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code}` }).status, "approved");
  f.advance(APPROVAL_USE_MS + 1);
  assert.equal(f.store.consume(call()), false, "past the use window, though the code's TTL has not run out");
  const lapsed = f.ledger.scanAll().filter((e) => e.eventType === "ApprovalExpired");
  assert.equal(lapsed.length, 1);
  assert.match(lapsed[0]!.payload ?? "", /use window/);
  f.cleanup();
});

test("the use window never outlives the code: an approval near the end of the TTL ends with it", async () => {
  const { APPROVAL_USE_MS } = await import("./session-approval.ts");
  const f = fixture();
  const pending = f.store.pending(call());
  f.advance(APPROVAL_TTL_MS - 1000);
  assert.equal(f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code}` }).status, "approved");
  f.advance(1500);
  assert.ok(1500 < APPROVAL_USE_MS);
  assert.equal(f.store.consume(call()), false, "the code expired first");
  f.cleanup();
});

test("used promptly, an approval still passes once", () => {
  const f = fixture();
  const pending = f.store.pending(call());
  f.store.approvePrompt({ agent: "claude-code", sessionId: "s1", cwd: "/work/project", prompt: `onay ${pending.code}` });
  f.advance(5000);
  assert.equal(f.store.consume(call()), true);
  assert.equal(f.store.consume(call()), false);
  f.cleanup();
});

test("fingerprint: an own `__proto__` key is part of the call, and ordinary inputs keep their fingerprint", () => {
  const call = (toolInput: unknown) => ({ agent: "a", sessionId: "s", cwd: "/p", toolName: "T", toolInput });
  const one = JSON.parse('{"fixed":1,"__proto__":{"mode":"one"}}') as unknown;
  const two = JSON.parse('{"fixed":1,"__proto__":{"mode":"two"}}') as unknown;
  assert.notEqual(callFingerprint(call(one)), callFingerprint(call(two)));
  assert.notEqual(callFingerprint(call(one)), callFingerprint(call({ fixed: 1 })));
  // Unchanged for everything else: pending approvals recorded before this fix still match.
  // The pinned value was computed by the pre-fix build (dist c822f4a).
  assert.equal(callFingerprint(call({ command: "ls", b: [1, { y: 2, x: null }] })), "3b15295c8a4c7ec29e7d3244b35b8b56f262b88b8300ff705c86ab9d2b942a1a");
  assert.equal(callFingerprint(call({ b: [1, { x: null, y: 2 }], command: "ls" })), "3b15295c8a4c7ec29e7d3244b35b8b56f262b88b8300ff705c86ab9d2b942a1a");
});

test("Claude Code: an identical retry while the code is pending returns the SAME code and writes no second ask", () => {
  const f = fixture([1234, 2345, 3456]);
  try {
    const first = f.store.pending(call());
    const again = f.store.pending(call());
    const third = f.store.pending({ ...call(), toolInput: { command: "make deploy", description: "Deploy" } });
    assert.equal(again.code, first.code);
    assert.equal(third.code, first.code, "key order of the args does not matter");
    assert.equal(f.ledger.scanAll().filter((e) => e.eventType === "ApprovalPending").length, 1);
    assert.notEqual(f.store.pending(call("s1", "make deploy --staging")).code, first.code, "another command is another ask");
  } finally { f.cleanup(); }
});
