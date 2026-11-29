/**
 * Adversarial pass over the skew acceptance (beta.12 review): a long-running process on OLDER code (v1 hash rule, no hash_scheme column value) keeps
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


const rowOf = (path: string, id: number) => { const d = new DatabaseSync(path); const r = d.prepare("SELECT * FROM events WHERE id = ?").get(id) as Record<string, any>; d.close(); return r; };

test("adversarial: editing payload_bytes of a v2 row is caught (v2 hash covers it)", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 4; i++) l.append(ev(i));
  sql(h.path, "UPDATE events SET payload_bytes = payload_bytes + 1 WHERE id = 3");
  const v = l.verify(); assert.equal(v.ok, false); assert.equal(v.brokenAtId, 3);
  l.close(); h.cleanup();
});

test("adversarial: the hash_scheme column is not trusted (flipping it changes nothing, neither way)", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 4; i++) l.append(ev(i));
  sql(h.path, "UPDATE events SET hash_scheme = NULL WHERE id = 2");
  assert.equal(l.verify().ok, true);
  sql(h.path, "UPDATE events SET payload_bytes = 0 WHERE id = 2");
  assert.equal(l.verify().ok, false);
  l.close(); h.cleanup();
});

test("adversarial: inserting a well-formed v1 row into a v2 stretch (prev link right, hash right) breaks the next row's link", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 4; i++) l.append(ev(i));
  const r3 = rowOf(h.path, 3);
  const ts = r3.ts as string;
  const forged = eventHash(r3.hash, ts, { agent: "t", sessionId: "s1", eventType: "PostToolUse", toolName: "Bash", cwd: null }, "{}");
  sql(h.path, "UPDATE events SET id = id + 1 WHERE id >= 4");
  sql(h.path, "INSERT INTO events (id, ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash) VALUES (4,?,?,?,?,?,?,?,?,?,?)", ts, "t", "s1", "PostToolUse", "Bash", "{}", 2, null, r3.hash, forged);
  const v = l.verify(); assert.equal(v.ok, false); assert.equal(v.brokenAtId, 5);
  l.close(); h.cleanup();
});

test("adversarial: a forged receipt with no v1 run before it (all links valid) is not accepted", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  const last = rowOf(h.path, 3);
  const ts = new Date().toISOString();
  const payload = JSON.stringify({ from: 1, to: 2, legacy_events: 3, legacy_payload_bytes_sha256: "00" });
  const hash = eventHash(last.hash, ts, { agent: "opengate", sessionId: "ledger", eventType: "HashSchemeUpgraded", toolName: null, cwd: null }, payload);
  sql(h.path, "INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, hash_scheme) VALUES (?,?,?,?,?,?,?,?,?,?,2)", ts, "opengate", "ledger", "HashSchemeUpgraded", null, payload, 1, null, last.hash, hash);
  const v = l.verify(); assert.equal(v.ok, false); assert.equal(v.brokenAtId, 4);
  l.close(); h.cleanup();
});

test("adversarial: a receipt closing a run cannot be replayed to close a second run", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  legacyAppend(h.path, 4); l.append(ev(5));
  legacyAppend(h.path, 6);
  // the second run is left open at the tail: fine. Now relabel the (valid) first receipt text onto a later receipt position by closing with a copy.
  const rc = (new DatabaseSync(h.path).prepare("SELECT * FROM events WHERE event_type = 'HashSchemeUpgraded'").get() as Record<string, any>);
  const last = rowOf(h.path, 6);
  const ts = new Date().toISOString();
  const hash = eventHash(last.hash, ts, { agent: rc.agent, sessionId: rc.session_id, eventType: rc.event_type, toolName: null, cwd: null }, rc.payload);
  sql(h.path, "INSERT INTO events (ts, agent, session_id, event_type, tool_name, payload, payload_bytes, cwd, prev_hash, hash, hash_scheme) VALUES (?,?,?,?,?,?,?,?,?,?,2)", ts, rc.agent, rc.session_id, rc.event_type, null, rc.payload, rc.payload_bytes, null, last.hash, hash);
  const v = l.verify(); assert.equal(v.ok, false); assert.equal(v.brokenAtId, 8);
  l.close(); h.cleanup();
});

test("adversarial (documented limits): the chain is unkeyed, so a writer who recomputes the hashes of the tail passes; an open tail run's payload_bytes is not yet pinned", () => {
  const h = tempHome(); const l = new Ledger(h.path);
  for (let i = 1; i <= 3; i++) l.append(ev(i));
  // (a) re-hash a tail row after editing its payload: indistinguishable without an anchor (unchanged from before beta.12)
  const r = rowOf(h.path, 3);
  const np = JSON.stringify({ i: 777 });
  const hh = eventHash(r.prev_hash, r.ts, { agent: r.agent, sessionId: r.session_id, eventType: r.event_type, toolName: r.tool_name, cwd: null }, np, np.length);
  sql(h.path, "UPDATE events SET payload = ?, payload_bytes = ?, hash = ? WHERE id = 3", np, np.length, hh);
  assert.equal(l.verify().ok, true);
  // (b) an open (tail) late run: its payload_bytes is only pinned once the next receipt is written
  const late = legacyAppend(h.path, 9);
  sql(h.path, "UPDATE events SET payload_bytes = 1 WHERE id = ?", late);
  assert.equal(l.verify().ok, true);
  l.close(); h.cleanup();
});
