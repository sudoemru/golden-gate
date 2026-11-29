import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { PRESENCE_MS, decideApproval, markPresence, panelApprover, panelWatched, pendingApprovals } from "./approver-panel.ts";

const home = () => mkdtempSync(join(tmpdir(), "og-panel-appr-"));

test("presence: watched only while the page keeps polling, and only while the panel process lives", () => {
  const h = home();
  assert.equal(panelWatched(h), false, "no panel ever opened");
  markPresence(h, 1_000_000);
  assert.equal(panelWatched(h, 1_000_000 + 1_000), true);
  assert.equal(panelWatched(h, 1_000_000 + PRESENCE_MS + 1), false, "a tab that stopped polling is not watching");
});

test("ask → the request appears as pending → the panel's answer reaches the gate", async () => {
  const h = home();
  const dbPath = join(h, "ledger.db");
  markPresence(h);
  const appr = panelApprover({ dbPath, home: h, deadlineMs: 5_000, pollMs: 50 });
  assert.equal(appr.available(), true);
  const answer = appr.ask({ toolName: "Bash", summary: "make deploy sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz0123456789AA", reason: "Deploys" });
  await new Promise((r) => setTimeout(r, 120));
  const l = new Ledger(dbPath);
  const pending = pendingApprovals(l);
  assert.equal(pending.length, 1);
  assert.doesNotMatch(pending[0]!.summary, /sk-ant-api03-abcdefghij/, "the request is redacted before it is stored");
  assert.equal(decideApproval(l, pending[0]!.nonce, "approve").ok, true);
  assert.equal(decideApproval(l, pending[0]!.nonce, "deny").ok, false, "a request is answered once");
  l.close();
  const got = await answer;
  assert.equal(got.approved, true);
  assert.equal(got.via, "panel");
});

test("silence is a deny, and an expired request can no longer be answered", async () => {
  const h = home();
  const dbPath = join(h, "ledger.db");
  markPresence(h);
  const got = await panelApprover({ dbPath, home: h, deadlineMs: 200, pollMs: 40 }).ask({ toolName: "Bash", summary: "x", reason: "y" });
  assert.equal(got.approved, false);
  assert.equal(got.via, "timeout");
  const l = new Ledger(dbPath);
  assert.equal(pendingApprovals(l).length, 0);
  l.close();
});

test("the terminal answers the same request, and the gate is told it was the terminal", async () => {
  const h = home();
  const dbPath = join(h, "ledger.db");
  markPresence(h);
  const appr = panelApprover({ dbPath, home: h, deadlineMs: 5_000, pollMs: 50 });
  const answer = appr.ask({ toolName: "Bash", summary: "make deploy", reason: "Deploys" });
  await new Promise((r) => setTimeout(r, 120));
  const l = new Ledger(dbPath);
  const [p] = pendingApprovals(l);
  assert.equal(decideApproval(l, p!.nonce, "approve", Date.now(), "cli").ok, true);
  const got = await answer;
  assert.equal(got.approved, true);
  assert.equal(got.via, "cli");
  assert.match(got.detail, /in the terminal/);
  const decision = l.recent(1)[0]!;
  assert.equal(decision.eventType, "ApprovalDecision");
  assert.equal(JSON.parse(decision.payload!).via, "cli");
  l.close();
});

test("the poll reads only rows after the request: an older answer with the same nonce is not an answer", async () => {
  const { pollDecision } = await import("./approver-smtp.ts");
  const h = home();
  const l = new Ledger(join(h, "ledger.db"));
  l.append({ agent: "x", sessionId: "s", eventType: "ApprovalDecision", payload: { nonce: "abc123abc123", decision: "approve" } });
  const after = l.lastId();
  assert.equal(await pollDecision(l, "abc123abc123", Date.now() + 150, 30, after), null);
  l.append({ agent: "x", sessionId: "s", eventType: "ApprovalDecision", payload: { nonce: "abc123abc123", decision: "deny" } });
  assert.equal(await pollDecision(l, "abc123abc123", Date.now() + 150, 30, after), "deny");
  l.close();
});
