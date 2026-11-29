/**
 * Version skew in the hash chain: a long-running process on OLDER code (v1 hash rule, no hash_scheme column value) keeps
 * appending after a newer process has switched the chain to v2. Live ledger 2026-11-05: `verify` said "broken at event
 * 53408" — the first v1 row after the receipt, its prev_hash intact — and 10 456 such rows followed, each closed by its
 * own HashSchemeUpgraded receipt. Nothing was edited. verify() now accepts a v1 run only when the next receipt closes it
 * (hashed v1, legacy_events = id - 1, digest of every payload_bytes below it); a real edit is still caught.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GENESIS_HASH, Ledger, eventHash, truncatePayload, payloadSize } from "./ledger.ts";
import { rmTree } from "./fs.testkit.ts";

function tempHome(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "opengate-skew-"));
  return { path: join(dir, "ledger.db"), cleanup: () => rmTree(dir) };
}
const ev = (i: number) => ({ agent: "t", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", payload: { i, pad: "x".repeat(i) } });

/** An append as OLD code wrote it: v1 material, hash_scheme left NULL, straight into the table. */
function legacyAppend(path: string, i: number): number {
  const raw = new DatabaseSync(path);
  const last = raw.prepare("SELECT hash FROM events ORDER BY id DESC LIMIT 1").get() as { hash: string } | undefined;
  const prev = last?.hash ?? GENESIS_HASH;
  const e = ev(i);
  const payload = truncatePayload(e.payload);
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const hash = eventHash(prev, ts, { agent: e.agent, sessionId: e.sessionId, eventType: e.eventType, toolName: e.toolName, cwd: null }, payload);
  const info = raw.prepare("INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(ts, e.agent, e.sessionId, e.eventType, e.toolName, payload, payloadSize(e.payload), null, prev, hash);
  raw.close();
  return Number(info.lastInsertRowid);
}
const sql = (path: string, q: string, ...a: Array<string | number | null>) => { const d = new DatabaseSync(path); d.prepare(q).run(...a); d.close(); };

test("skew: a v1 event after the v2 switch, closed by the next receipt, verifies (born-v2 chain)", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  const late = legacyAppend(h.path, 4);       // older process
  l.append(ev(5));                            // newer process: writes a receipt, then the event
  assert.equal(l.recent(10).filter((e) => e.eventType === "HashSchemeUpgraded").length, 1);
  const v = l.verify();
  assert.equal(v.brokenAtId, null, `broke at ${v.brokenAtId} (late row ${late})`);
  assert.equal(v.ok, true);
  assert.equal(v.lateLegacy, 1);
  l.close(); h.cleanup();
});

test("skew: old and new writers alternating many times still verify (the live ledger's shape, v1 chain upgraded first)", () => {
  const h = tempHome();
  new Ledger(h.path).close();                 // schema only
  for (let i = 1; i <= 3; i++) legacyAppend(h.path, i);
  const l = new Ledger(h.path);
  l.append(ev(10));                           // first receipt: v1 -> v2
  for (let r = 0; r < 6; r++) { legacyAppend(h.path, 20 + r); legacyAppend(h.path, 30 + r); l.append(ev(40 + r)); }
  const v = l.verify();
  assert.equal(v.brokenAtId, null);
  assert.equal(v.ok, true);
  assert.equal(v.lateLegacy, 12);
  l.close(); h.cleanup();
});

test("skew: a trailing v1 run still waiting for its receipt verifies", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  l.append(ev(1)); l.append(ev(2));
  legacyAppend(h.path, 3); legacyAppend(h.path, 4);
  const v = l.verify();
  assert.equal(v.ok, true);
  assert.equal(v.lateLegacy, 2);
  l.close(); h.cleanup();
});

test("skew: editing payload_bytes of a late v1 row is caught by the closing receipt's digest", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  const late = legacyAppend(h.path, 4);
  l.append(ev(5));
  sql(h.path, "UPDATE events SET payload_bytes = 1 WHERE id = ?", late);
  const v = l.verify();
  assert.equal(v.ok, false);
  assert.ok(v.brokenAtId !== null);
  l.close(); h.cleanup();
});

test("skew: editing the payload of a late v1 row breaks the chain at that row", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  const late = legacyAppend(h.path, 4);
  l.append(ev(5));
  sql(h.path, "UPDATE events SET payload = ? WHERE id = ?", JSON.stringify({ i: 99 }), late);
  const v = l.verify();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAtId, late);
  l.close(); h.cleanup();
});

test("skew: a v1 run closed by NO receipt before a v2 row does not verify (cannot hide an edit behind skew)", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  const late = legacyAppend(h.path, 4);
  l.append(ev(5));
  const rcpt = (l.recent(10).find((e) => e.eventType === "HashSchemeUpgraded"))!;
  // Re-hash is impossible without breaking the link, so forge by relabelling: turn the receipt into an ordinary event type.
  sql(h.path, "UPDATE events SET event_type = 'PostToolUse' WHERE id = ?", rcpt.id);
  const v = l.verify();
  assert.equal(v.ok, false);
  assert.ok(v.brokenAtId === rcpt.id || v.brokenAtId === late);
  l.close(); h.cleanup();
});

test("skew: a late receipt that lies about legacy_events or its digest does not close a run", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  legacyAppend(h.path, 4);
  l.append(ev(5));
  const rcpt = (l.recent(10).find((e) => e.eventType === "HashSchemeUpgraded"))!;
  sql(h.path, "UPDATE events SET payload = REPLACE(payload, '\"legacy_events\":', '\"legacy_events\":9') WHERE id = ?", rcpt.id);
  const v = l.verify();
  assert.equal(v.ok, false);
  assert.equal(v.brokenAtId, rcpt.id);
  l.close(); h.cleanup();
});

test("skew: deleting the receipt breaks the chain link (existing guarantee kept)", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  legacyAppend(h.path, 4);
  l.append(ev(5));
  const rcpt = (l.recent(10).find((e) => e.eventType === "HashSchemeUpgraded"))!;
  sql(h.path, "DELETE FROM events WHERE id = ?", rcpt.id);
  const v = l.verify();
  assert.equal(v.ok, false);
  l.close(); h.cleanup();
});

test("skew: a chain with no skew reports no lateLegacy and is unchanged", () => {
  const h = tempHome();
  const l = new Ledger(h.path);
  for (let i = 1; i <= 4; i++) l.append(ev(i));
  const v = l.verify();
  assert.equal(v.ok, true);
  assert.equal(v.lateLegacy, undefined);
  l.close(); h.cleanup();
});
