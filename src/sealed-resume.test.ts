import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { DeferredApprovals } from "./deferred-approval.ts";
import type { ApprovalCall } from "./session-approval.ts";
import { listReady, redeem, resumeStates, sealCall, setResumeEnabled, sweepSeals } from "./sealed-resume.ts";

const fresh = (enable = true) => {
  const home = mkdtempSync(join(tmpdir(), "og-sealed-"));
  const ledger = new Ledger(join(home, "ledger.db"));
  if (enable) setResumeEnabled(home, true);
  return { home, ledger };
};
const CALL: ApprovalCall = { agent: "hermes", sessionId: "s1", cwd: "/tmp/project", toolName: "terminal", toolInput: { command: "echo sealed-marker-17 > out.txt", timeout: 30 } };
/** A Hermes ask recorded the way the gate records it, with sealing wired as gate-cmd.ts wires it. */
const asked = (home: string, ledger: Ledger, call: ApprovalCall = CALL, summary = "terminal: echo sealed-marker-17 > out.txt") => {
  const da = new DeferredApprovals(ledger, { seal: (nonce, c) => { sealCall(home, nonce, c); } });
  const r = da.request(call, { summary, reason: "writes a file" });
  return { da, nonce: r.nonce };
};
const answer = (ledger: Ledger, nonce: string, decision: "approve" | "deny", via = "cli") =>
  ledger.append({ agent: "opengate", sessionId: "cli-approval", eventType: "ApprovalDecision", payload: { nonce, decision, via } });
const handleOf = (home: string, ledger: Ledger, nonce: string): string => {
  const h = listReady(ledger, home).find((r) => r.id8 === nonce.slice(0, 8))?.handle;
  assert.ok(h, "a ready handle");
  return h!;
};

test("off by default: nothing is stored unless the operator enabled sealed resume", () => {
  const { home, ledger } = fresh(false);
  const { nonce } = asked(home, ledger);
  assert.equal(existsSync(join(home, "resume", `${nonce}.seal`)), false);
});

test("the seal is encrypted at rest (0600), and neither the ledger nor the listing holds the input", () => {
  const { home, ledger } = fresh();
  const { nonce } = asked(home, ledger);
  const f = join(home, "resume", `${nonce}.seal`);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(readFileSync(f, "utf8").includes("sealed-marker-17"), false, "ciphertext only");
  const all = JSON.stringify(ledger.scanAll());
  assert.equal(all.includes("out.txt\""), false);
  assert.equal(JSON.stringify(ledger.database.prepare("SELECT payload FROM events").all()).includes("timeout"), false, "no raw input in any ledger row");
  const states = resumeStates(ledger, home);
  assert.equal(states.length, 1);
  assert.deepEqual(Object.keys(states[0]!).sort(), ["id8", "state", "summary", "tool", "useLeftSec"], "no handle and no input in the read-only view");
});

test("not approved → no resume; approved → the exact input comes back once", () => {
  const { home, ledger } = fresh();
  const { nonce } = asked(home, ledger);
  assert.equal(listReady(ledger, home)[0]!.state, "awaiting-approval");
  assert.equal(listReady(ledger, home)[0]!.handle, null);
  // an attacker-minted handle for an unanswered ask still fails
  const forged = `rs1:${nonce}:${"0".repeat(20)}`;
  assert.equal((redeem(ledger, home, forged) as { reason: string }).reason, "bad-handle");
  answer(ledger, nonce, "approve");
  const h = handleOf(home, ledger, nonce);
  const r = redeem(ledger, home, h);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.toolName, "terminal");
    assert.deepEqual(r.toolInput, { command: "echo sealed-marker-17 > out.txt", timeout: 30 });
    assert.equal(r.cwd, "/tmp/project");
  }
  assert.equal(existsSync(join(home, "resume", `${nonce}.seal`)), false, "the seal is deleted on use");
  assert.equal((redeem(ledger, home, h) as { reason: string }).reason, "spent", "spent once");
});

test("spent-once is shared with the agent's own retry, in both orders", () => {
  {
    const { home, ledger } = fresh();
    const { da, nonce } = asked(home, ledger);
    answer(ledger, nonce, "approve");
    const h = handleOf(home, ledger, nonce);
    assert.ok(redeem(ledger, home, h).ok);
    assert.equal(da.consume(CALL), false, "the retry cannot use an approval the resume already spent");
  }
  {
    const { home, ledger } = fresh();
    const { da, nonce } = asked(home, ledger);
    answer(ledger, nonce, "approve");
    const h = handleOf(home, ledger, nonce);
    assert.equal(da.consume(CALL), true, "the retry passes first");
    assert.equal((redeem(ledger, home, h) as { reason: string }).reason, "spent", "the resume cannot reuse it");
  }
});

test("a denial, a first-answer deny followed by an approve, and a lapsed window all refuse", () => {
  const a = fresh();
  const n1 = asked(a.home, a.ledger).nonce;
  answer(a.ledger, n1, "deny");
  assert.equal((redeem(a.ledger, a.home, `rs1:${n1}:${"0".repeat(20)}`) as { reason: string }).reason, "bad-handle");
  assert.equal(listReady(a.ledger, a.home)[0]!.state, "denied");

  const b = fresh();
  const n2 = asked(b.home, b.ledger).nonce;
  answer(b.ledger, n2, "deny");
  answer(b.ledger, n2, "approve", "web"); // a later approve must not turn a refusal into a release
  assert.equal(listReady(b.ledger, b.home)[0]!.state, "denied");

  const c = fresh();
  const n3 = asked(c.home, c.ledger).nonce;
  answer(c.ledger, n3, "approve");
  const h = handleOf(c.home, c.ledger, n3);
  assert.equal((redeem(c.ledger, c.home, h, { now: Date.now() + 10 * 60_000 }) as { reason: string }).reason, "expired");
});

test("a handle from another home (another secret) does not match", () => {
  const a = fresh(), b = fresh();
  const n = asked(a.home, a.ledger).nonce;
  answer(a.ledger, n, "approve");
  const h = handleOf(a.home, a.ledger, n);
  // present A's handle to a ledger/secret that did not mint it
  assert.equal((redeem(b.ledger, b.home, h) as { reason: string }).reason, "unknown");
  assert.equal((redeem(a.ledger, a.home, "not-a-handle") as { reason: string }).reason, "malformed");
});

test("a damaged or swapped seal is refused — and the approval is spent, not left open", () => {
  const { home, ledger } = fresh();
  const a = asked(home, ledger).nonce;
  const b = asked(home, ledger, { ...CALL, toolInput: { command: "echo other" } }, "terminal: echo other").nonce;
  answer(ledger, a, "approve");
  // swap B's seal into A's slot: AAD binds the nonce, so it cannot decrypt
  copyFileSync(join(home, "resume", `${b}.seal`), join(home, "resume", `${a}.seal`));
  const r = redeem(ledger, home, handleOf(home, ledger, a));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "unreadable");
  assert.equal(listReady(ledger, home).find((x) => x.id8 === a.slice(0, 8))?.state ?? "gone", "gone", "no longer listed: seal removed");
  const again = redeem(ledger, home, `rs1:${a}:${"0".repeat(20)}`);
  assert.equal(again.ok, false);
});

test("an input that is not the approved call is refused by the fingerprint check", () => {
  const { home, ledger } = fresh();
  const { nonce } = asked(home, ledger);
  answer(ledger, nonce, "approve");
  // overwrite the seal with a DIFFERENT call, validly encrypted under the same nonce
  sealCall(home, nonce, { ...CALL, toolInput: { command: "rm -rf ~" } });
  const r = redeem(ledger, home, handleOf(home, ledger, nonce));
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.reason, "mismatch");
});

test("seals older than their window are swept; oversized calls are not sealed", () => {
  const { home, ledger } = fresh();
  const { nonce } = asked(home, ledger);
  assert.equal(sweepSeals(home, Date.now() + 3 * 3600_000), 1);
  assert.equal(readdirSync(join(home, "resume")).filter((f) => f.endsWith(".seal")).length, 0);
  assert.equal(sealCall(home, nonce, { ...CALL, toolInput: { command: "x".repeat(300_000) } }), false);
  writeFileSync(join(home, "resume", "junk.seal"), "{}");
  assert.equal(resumeStates(ledger, home).length, 0, "files that are not nonces are ignored");
});
