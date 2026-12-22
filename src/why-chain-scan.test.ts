/**
 * #356(5): `opengate why <id>` read the ledger once per receipt type (about fifteen full passes, each parsing every payload) —
 * on a large ledger that was seconds per call. It now reads every type it can need in ONE pass, on the first lookup only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { receiptChain } from "./why-chain.ts";
import { rmTree } from "./fs.testkit.ts";

const ev = (l: Ledger, eventType: string, payload: Record<string, unknown>, sessionId = "s1") => l.append({ agent: "hermes", sessionId, eventType, toolName: null, payload });

function build() {
  const dir = mkdtempSync(join(tmpdir(), "og-whyscan-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  for (let i = 0; i < 3_000; i++) ev(ledger, "PostToolUse", { tool_input: { command: `echo ${i}` }, tool_use_id: `tu${i}` });
  for (let i = 0; i < 1_500; i++) ev(ledger, "StandingGrantUsed", { grant: `g-other-${i % 7}`, use: i });
  const req = ev(ledger, "ApprovalRequested", { nonce: "n-abc123", via: "telegram", summary: "deploy x", fingerprint: "fp1" });
  const dec = ev(ledger, "ApprovalDecision", { nonce: "n-abc123", decision: "allow", via: "telegram" });
  const grant = ev(ledger, "StandingGrantCreated", { nonce: "n-abc123", grant: "g-1", kind: "exact", via: "telegram", agent: "hermes", span: "1h", summary: "deploy x" });
  for (let i = 0; i < 40; i++) ev(ledger, "StandingGrantUsed", { grant: "g-1", use: i + 1 });
  const lone = ev(ledger, "PostToolUse", { tool_input: { command: "ls" }, tool_use_id: "alone" });
  return { dir, ledger, ids: { req: req.id, dec: dec.id, grant: grant.id, lone: lone.id }, cleanup: () => { ledger.close(); rmTree(dir); } };
}

test("a chain reads the ledger in one pass, an isolated receipt in none, and the chain is the same one", () => {
  const f = build();
  try {
    const calls = { many: 0, one: 0 };
    const many = f.ledger.ofTypesAfter.bind(f.ledger), one = f.ledger.ofTypeAfter.bind(f.ledger);
    f.ledger.ofTypesAfter = (t, a) => { calls.many++; return many(t, a); };
    f.ledger.ofTypeAfter = (t, a) => { calls.one++; return one(t, a); };

    const c = receiptChain(f.ledger, f.ids.req);
    const ids = c.nodes.map((n) => n.id);
    for (const id of [f.ids.req, f.ids.dec, f.ids.grant]) assert.ok(ids.includes(id), `#${id} in the chain`);
    // the grant's uses: first and newest only, never the other grants' uses
    const uses = c.nodes.filter((n) => n.type === "StandingGrantUsed");
    assert.ok(uses.length > 0 && uses.length <= 3, `uses shown: ${uses.length}`);
    assert.ok(uses.every((n) => n.text.includes("grant g-1")));
    assert.equal(calls.many, 1, "one pass for every type");
    assert.equal(calls.one, 0, "no per-type pass");

    calls.many = 0;
    const alone = receiptChain(f.ledger, f.ids.lone);
    assert.equal(alone.nodes.length, 1);
    assert.equal(calls.many + calls.one, 0, "an isolated receipt scans nothing");
  } finally { f.cleanup(); }
});

test("a value that needs JSON escaping is still found by the text test before the parse", () => {
  const dir = mkdtempSync(join(tmpdir(), "og-whyscan-"));
  const ledger = new Ledger(join(dir, "ledger.db"));
  try {
    const nonce = 'n-"quoted"-é-\\back';
    const a = ev(ledger, "ApprovalRequested", { nonce, via: "telegram", summary: "x" });
    const b = ev(ledger, "ApprovalDecision", { nonce, decision: "deny", via: "telegram" });
    assert.deepEqual(receiptChain(ledger, a.id).nodes.map((n) => n.id), [a.id, b.id]);
  } finally { ledger.close(); rmTree(dir); }
});
