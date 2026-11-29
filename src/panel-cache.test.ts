import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { commandHash } from "./approval-sign.ts";
import { tail, ledgerSeq, warmTailStep } from "./panel-cache.ts";
import { approvalsView, overviewGlance, overviewLate, overviewView, pendingView, warSnapshot, _resetCaches } from "./panel-web-data.ts";
import { liveApprovals } from "./approval-state.ts";
import { coverageByAgent, recentNonAllow } from "./live.ts";
import { listHandoffs } from "./handoff.ts";

const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "og-pcache-"));
  return { home, ledger: new Ledger(join(home, "ledger.db")) };
};
const gate = (l: Ledger, decision: string, sess = "s1", extra: Record<string, unknown> = {}) =>
  l.append({ agent: "claude-code", sessionId: sess, eventType: "GateDecision", toolName: "Bash", payload: { decision, reason: decision, summary: "Bash: ls", rule: null, ...extra } });
const post = (l: Ledger, sess = "s1", tuid?: string) =>
  l.append({ agent: "claude-code", sessionId: sess, eventType: "PostToolUse", toolName: "Bash", payload: { tool_input: { command: "ls" }, tool_response: { ok: true }, ...(tuid ? { tool_use_id: tuid } : {}) } });
const ask = (l: Ledger, summary = "Bash: terraform destroy") => {
  const nonce = [...Array(24)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  l.append({ agent: "opengate", sessionId: "s1", eventType: "ApprovalRequested", payload: { via: "telegram", nonce, expiresAt: Date.now() + 60_000, toolName: "Bash", summary, reason: "r", cmdHash: commandHash("Bash", summary) } });
  return nonce;
};

test("tail: reads once, then only rows above its watermark; new rows show up on the next call", () => {
  const { ledger } = fresh();
  for (let i = 0; i < 5; i++) gate(ledger, "allow");
  const spec = { name: "t", cols: "id, ts", where: "event_type = 'GateDecision'" };
  assert.equal(tail(ledger, spec).length, 5);
  const first = tail(ledger, spec);
  assert.equal(first, tail(ledger, spec), "nothing changed: the same array, no read");
  post(ledger); gate(ledger, "deny");
  assert.equal(tail(ledger, spec).length, 6, "the new GateDecision is there, the PostToolUse is not");
  assert.equal(ledgerSeq(ledger), 7);
});

test("tail: a cap keeps only the newest rows; a lower needTs reloads with the lower floor", () => {
  const { ledger } = fresh();
  for (let i = 0; i < 30; i++) gate(ledger, "allow");
  const capped = { name: "c", cols: "id", where: "event_type = 'GateDecision'", cap: 10 };
  assert.deepEqual(tail<{ id: number }>(ledger, capped).map((r) => r.id), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
  const spec = { name: "f", cols: "id, ts", where: "event_type = 'GateDecision'" };
  assert.equal(tail(ledger, spec, "2999-01-01T00:00:00.000Z").length, 0, "floor in the future: nothing qualifies");
  assert.equal(tail(ledger, spec, "2000-01-01T00:00:00.000Z").length, 30, "an older need reloads");
});

test("cached panel data equals the direct queries, before and after new events", () => {
  _resetCaches();
  const { home, ledger } = fresh();
  const now = () => Date.now() + 1000;
  for (let i = 0; i < 40; i++) {
    gate(ledger, i % 9 === 0 ? "deny" : i % 5 === 0 ? "ask" : "allow", `s${i % 3}`, { n: i });
    if (i % 2 === 0) post(ledger, `s${i % 3}`);
  }
  post(ledger, "orphan"); // a result with no decision: counts as uncovered
  ask(ledger);
  const check = () => {
    const n = now();
    assert.deepEqual(overviewLate(ledger, n).coverage.byAgent, coverageByAgent(ledger, 7, n));
    assert.deepEqual(pendingView(ledger, n).map((p) => p.id8), liveApprovals(ledger, n).map((a) => a.nonce.slice(0, 8)));
    assert.deepEqual(overviewGlance(ledger).decisions, recentNonAllow(ledger, 8).map((d) => JSON.parse(JSON.stringify(d))));
    assert.deepEqual(overviewGlance(ledger).handoffs, listHandoffs(ledger, { open: true }).slice(0, 8).map((h) => ({ id: h.id, ts: h.ts, from: h.from, to: h.to, task: h.task.slice(0, 200), status: h.status })));
    const direct = ledger.database.prepare("SELECT json_extract(payload,'$.decision') AS d, COUNT(*) AS c FROM events WHERE event_type='GateDecision' AND json_valid(payload) AND ts >= ? GROUP BY d").all(new Date(n - 7 * 86_400_000).toISOString()) as Array<{ d: string; c: number }>;
    const want = { allow: 0, ask: 0, deny: 0, route: 0 } as Record<string, number>;
    for (const r of direct) want[r.d] = r.c;
    assert.deepEqual(overviewView(ledger, home, n).gate7d, want);
  };
  check();
  for (let i = 0; i < 6; i++) gate(ledger, i % 2 ? "deny" : "ask", "s1");
  post(ledger, "s1"); ask(ledger, "Bash: drop table users");
  check();
  const a = approvalsView(ledger, home, now());
  assert.equal(a.pending.length, 2);
});

test("war snapshot: id-bounded walk returns the newest 600 of the window, newest lane items last", () => {
  _resetCaches();
  const { ledger } = fresh();
  for (let i = 0; i < 700; i++) i % 2 ? gate(ledger, "allow") : post(ledger);
  const snap = warSnapshot(ledger, { now: Date.now() + 1000 });
  assert.equal(snap.empty, false);
  assert.equal(snap.fallback, false);
  const items = snap.lanes!.flatMap((l) => l.items as Array<{ id: number }>);
  assert.equal(items.length, 25, "25 per lane");
  assert.equal(Math.max(...items.map((i) => i.id)), 700, "the newest event is shown");
});

test("warmTailStep: a tail loaded in slices equals one loaded in a single read; a plain read in between completes it", () => {
  const { ledger } = fresh();
  for (let i = 0; i < 95; i++) i % 3 ? gate(ledger, "allow") : post(ledger);
  const spec = { name: "w", cols: "id, ts", where: "event_type = 'GateDecision'" };
  const floor = "2000-01-01T00:00:00.000Z";
  let steps = 0;
  while (!warmTailStep(ledger, spec, floor, 10)) steps++;
  assert.ok(steps >= 8, "ninety-five ids in slices of ten");
  const sliced = tail<{ id: number }>(ledger, spec, floor).map((r) => r.id);
  const direct = (ledger.database.prepare("SELECT id FROM events WHERE event_type = 'GateDecision' ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);
  assert.deepEqual(sliced, direct);
  // half-warmed, then a reader: it must see everything
  const other = { ...spec, name: "w2" };
  warmTailStep(ledger, other, floor, 10);
  assert.deepEqual(tail<{ id: number }>(ledger, other, floor).map((r) => r.id), direct);
});
